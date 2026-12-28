//! The native selection lives outside the disposable indexes. Read only the
//! local settings file at startup, even when a chosen drive is unavailable.

use super::folders::{FolderError, Folders};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

const MAX_SETTINGS: u64 = 256 * 1024;
pub(super) const NAME: &str = "folders-v1.json";

#[cfg(unix)]
type Unit = u8;
#[cfg(windows)]
type Unit = u16;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Saved {
    issued: u32,
    roots: Vec<(u32, Vec<Unit>)>,
}

#[cfg(unix)]
fn encode(root: &Path) -> Vec<Unit> {
    use std::os::unix::ffi::OsStrExt;
    root.as_os_str().as_bytes().to_vec()
}

#[cfg(unix)]
fn decode(units: Vec<Unit>) -> PathBuf {
    use std::os::unix::ffi::OsStringExt;
    std::ffi::OsString::from_vec(units).into()
}

#[cfg(windows)]
fn encode(root: &Path) -> Vec<Unit> {
    use std::os::windows::ffi::OsStrExt;
    root.as_os_str().encode_wide().collect()
}

#[cfg(windows)]
fn decode(units: Vec<Unit>) -> PathBuf {
    use std::os::windows::ffi::OsStringExt;
    std::ffi::OsString::from_wide(&units).into()
}

pub(super) struct Storage {
    directory: PathBuf,
    writer: Option<File>,
    pub(super) cache: PathBuf,
}

impl Storage {
    pub(super) fn new(private: &Path) -> io::Result<Self> {
        fs::create_dir_all(private)?;
        if !private.symlink_metadata()?.is_dir() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let directory = private.canonicalize()?;
        let cache = directory.join("indexes");
        fs::create_dir_all(&cache)?;
        let cache = cache.canonicalize()?;
        if cache.parent() != Some(&directory) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let file = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(directory.join("folders.lock"))?;
        let writer = match file.try_lock() {
            Ok(()) => Some(file),
            Err(std::fs::TryLockError::WouldBlock) => None,
            Err(std::fs::TryLockError::Error(error)) => return Err(error),
        };
        Ok(Self {
            directory,
            cache,
            writer,
        })
    }

    pub(super) fn writable(&self) -> bool {
        self.writer.is_some()
    }

    fn check(&self, root: &Path) -> Result<(), FolderError> {
        if root.starts_with(&self.directory) || self.directory.starts_with(root) {
            return Err(FolderError::BadSelection);
        }
        Ok(())
    }

    pub(super) fn selection(&self, path: PathBuf) -> Result<PathBuf, FolderError> {
        let root = path.canonicalize().map_err(|_| FolderError::BadSelection)?;
        if !root.is_dir() {
            return Err(FolderError::BadSelection);
        }
        self.check(&root)?;
        Ok(root)
    }

    pub(super) fn load(&self) -> io::Result<Folders> {
        let path = self.directory.join(NAME);
        match path.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Folders::default()),
            Err(e) => return Err(e),
            Ok(meta) if !meta.is_file() || meta.len() > MAX_SETTINGS => {
                return Err(io::ErrorKind::InvalidData.into());
            }
            Ok(_) => {}
        }
        let mut bytes = vec![];
        File::open(path)?
            .take(MAX_SETTINGS + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_SETTINGS {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let saved: Saved = serde_json::from_slice(&bytes)?;
        let entries = saved
            .roots
            .into_iter()
            .map(|(id, units)| (id, decode(units)));
        let folders =
            Folders::restore(saved.issued, entries).map_err(|_| io::ErrorKind::InvalidData)?;
        for (_, root) in folders.entries() {
            self.check(root).map_err(|_| io::ErrorKind::InvalidData)?;
        }
        Ok(folders)
    }

    pub(super) fn save(&self, folders: &Folders, damaged: bool) -> io::Result<()> {
        if !self.writable() {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let saved = Saved {
            issued: folders.issued(),
            roots: folders
                .entries()
                .map(|(id, root)| (id, encode(root)))
                .collect(),
        };
        let bytes = serde_json::to_vec(&saved)?;
        if bytes.len() as u64 > MAX_SETTINGS {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut tmp = tempfile::NamedTempFile::new_in(&self.directory)?;
        tmp.write_all(&bytes)?;
        tmp.as_file().sync_all()?;
        let path = self.directory.join(NAME);
        let backup = self.directory.join("folders-v1.damaged.json");
        if damaged {
            fs::rename(&path, &backup)?;
        }
        if let Err(failure) = tmp.persist(&path) {
            if damaged {
                let _ = fs::rename(backup, &path);
            }
            return Err(failure.error);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn damaged_grants_are_never_replaced_with_an_empty_list() {
        let temp = tempfile::tempdir().unwrap();
        let store = Storage::new(temp.path()).unwrap();
        let path = store.directory.join(NAME);
        for damaged in [b"{".to_vec(), vec![0; MAX_SETTINGS as usize + 1]] {
            fs::write(&path, &damaged).unwrap();
            assert!(store.load().is_err());
            assert_eq!(fs::read(&path).unwrap(), damaged);
        }
    }

    #[test]
    fn native_units_round_trip_without_opening_a_missing_folder() {
        let temp = tempfile::tempdir().unwrap();
        let store = Storage::new(&temp.path().join("private")).unwrap();
        #[cfg(unix)]
        let name = decode(vec![0x80]);
        #[cfg(windows)]
        let name = decode(vec![0xd800]);
        let missing = temp.path().canonicalize().unwrap().join(name);
        let folders = Folders::restore(9, [(9, missing)]).unwrap();
        store.save(&folders, false).unwrap();
        assert_eq!(store.load().unwrap(), folders);
    }
}
