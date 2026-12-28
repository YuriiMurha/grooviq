use super::*;
use std::collections::HashSet;
use std::io::{Read, Write};

const VERSION: &[u8] = b"GQSI\x02";
const HEADER: usize = VERSION.len() + 32 + 3 * 4 + 1;
const DIGEST: usize = 4;
// UTF-16 takes at most twice the encoded OS string length.
const MAX_CACHE: usize = HEADER + MAX_SOUNDS * 22 + MAX_TEXT_BYTES * 2 + DIGEST;
#[derive(Debug, Eq, PartialEq)]
pub enum Source {
    Cache,
    Scan,
}

impl Index {
    // The directory is private app storage supplied by the native host. A
    // cache never supplies a root, a destination or a picker grant.
    fn cache_path(&self, storage: &Path) -> io::Result<PathBuf> {
        if !storage.is_absolute()
            || storage.starts_with(&self.root)
            || storage
                .components()
                .any(|c| matches!(c, Component::ParentDir))
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let key = self.folder_key.map(|b| format!("{b:02x}")).concat();
        Ok(storage.join(format!("{key}.gqsi")))
    }

    /// The host passes canonical private storage, outside selected folders.
    /// A cache hit never probes the selected disk or refreshes the list. The
    /// host starts a separate scan for that. Serialize loads, saves and forget
    /// per folder, with saves in acceptance order.
    pub fn load_or_scan(
        &self,
        storage: &Path,
        cancel: &Cancel,
        report: impl FnMut(Progress),
    ) -> Result<(Pending, Source), ScanError> {
        cancel.check()?;
        let cache = self.read_cache(storage, cancel);
        cancel.check()?;
        match cache {
            Ok(index) => Ok((
                Pending {
                    index,
                    cancel: cancel.clone(),
                },
                Source::Cache,
            )),
            Err(_) => self.scan(cancel, report).map(|index| (index, Source::Scan)),
        }
    }

    fn read_cache(&self, storage: &Path, cancel: &Cancel) -> io::Result<Self> {
        let path = self.cache_path(storage)?;
        let parent = platform::root(storage)?;
        // A locked orphan must not hide a valid cache when its drive is away.
        let _ = self.clean_temps(storage, &path);
        let file = platform::child(&parent, path.file_name().ok_or_else(invalid)?, false)?;
        let meta = file.metadata()?;
        if meta.len() > MAX_CACHE as u64 {
            return Err(invalid());
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize + 1);
        file.take(meta.len() + 1).read_to_end(&mut bytes)?;
        if bytes.len() < HEADER + DIGEST || bytes.len() as u64 != meta.len() {
            return Err(invalid());
        }
        let (body, digest) = bytes.split_at(bytes.len() - DIGEST);
        if crc32fast::hash(body).to_le_bytes() != digest {
            return Err(invalid());
        }
        let mut data = body;
        if take(&mut data, VERSION.len())? != VERSION || take(&mut data, 32)? != self.folder_key {
            return Err(invalid());
        }
        let count = number(&mut data)?;
        let visited = number(&mut data)?;
        let unreadable = number(&mut data)?;
        if count > MAX_SOUNDS || visited > MAX_VISITS || count > visited || unreadable > visited {
            return Err(invalid());
        }
        let limits = Limits(take(&mut data, 1)?[0]);
        if limits.0 & !0x3f != 0 {
            return Err(invalid());
        }
        let mut index = Self::new(&self.root)?;
        index.progress = Progress {
            visited,
            unreadable,
            limits,
            sounds: 0,
        };
        index.entries.reserve_exact(count);
        let mut parents = HashSet::new();
        for _ in 0..count {
            cancel.check().map_err(|_| io::ErrorKind::Interrupted)?;
            let id = SoundId(take(&mut data, 16)?.try_into().unwrap());
            let categories = take(&mut data, 1)?[0];
            let native = take(&mut data, 1)?[0];
            let path = field(&mut data)?;
            let relative = match native {
                0 => {
                    let text = std::str::from_utf8(path).map_err(|_| invalid())?;
                    let relative = Path::new(text);
                    validate(relative, &mut parents)?;
                    relative.to_owned()
                }
                1 => {
                    let relative = platform::decode(path)?;
                    validate(&relative, &mut HashSet::new())?;
                    relative
                }
                _ => return Err(invalid()),
            };
            let key = std::str::from_utf8(field(&mut data)?).map_err(|_| invalid())?;
            if key.len() > MAX_PATH_BYTES * 12 || categories & !31 != 0 {
                return Err(invalid());
            }
            index
                .insert(Entry {
                    id,
                    relative,
                    key: key.to_owned(),
                    categories,
                })
                .map_err(|_| invalid())?;
        }
        if !data.is_empty() {
            return Err(invalid());
        }
        Ok(index)
    }

    /// The host passes canonical private storage and serializes saves per
    /// folder in order of acceptance. A saved list changes only on a new scan.
    pub fn save(&self, storage: &Path) -> io::Result<()> {
        self.replace(storage, |file| file.write_all(&self.serialize()))
    }

    /// Forget one selected folder after its last writer has stopped. No
    /// access to the selected disk is needed, even if it is disconnected.
    pub fn forget(&self, storage: &Path) -> io::Result<()> {
        let path = self.cache_path(storage)?;
        let _parent = platform::root(storage)?;
        match std::fs::remove_file(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            other => other?,
        }
        self.clean_temps(storage, &path)
    }

    fn temp_prefix(path: &Path) -> String {
        format!("{}.tmp-", path.file_name().unwrap().to_string_lossy())
    }

    fn clean_temps(&self, storage: &Path, path: &Path) -> io::Result<()> {
        let prefix = Self::temp_prefix(path);
        for entry in std::fs::read_dir(storage)?.take(MAX_VISITS) {
            let entry = entry?;
            if entry
                .file_name()
                .as_encoded_bytes()
                .starts_with(prefix.as_bytes())
                && entry.file_type()?.is_file()
            {
                std::fs::remove_file(entry.path())?;
            }
        }
        Ok(())
    }

    fn replace(
        &self,
        storage: &Path,
        write: impl FnOnce(&mut File) -> io::Result<()>,
    ) -> io::Result<()> {
        let destination = self.cache_path(storage)?;
        let _parent = platform::root(storage)?;
        let mut tmp = tempfile::Builder::new()
            .prefix(&Self::temp_prefix(&destination))
            .tempfile_in(storage)?;
        write(tmp.as_file_mut())?;
        tmp.as_file().sync_all()?;
        tmp.persist(destination).map_err(|e| e.error)?;
        #[cfg(unix)]
        _parent.sync_all()?;
        Ok(())
    }

    fn serialize(&self) -> Vec<u8> {
        let mut data =
            Vec::with_capacity(HEADER + self.text_bytes + self.entries.len() * 22 + DIGEST);
        data.extend_from_slice(VERSION);
        data.extend_from_slice(&self.folder_key);
        for n in [
            self.entries.len(),
            self.progress.visited,
            self.progress.unreadable,
        ] {
            data.extend_from_slice(&(n as u32).to_le_bytes());
        }
        data.push(self.progress.limits.0);
        // Keep normalized search text with the native name so a cache hit
        // does not repeat Unicode normalization for the whole library.
        for entry in &self.entries {
            data.extend_from_slice(&entry.id.0);
            data.push(entry.categories);
            if let Some(path) = entry.relative.to_str() {
                data.push(0);
                write_field(&mut data, path.as_bytes());
            } else {
                data.push(1);
                write_field(&mut data, platform::encode(&entry.relative));
            }
            write_field(&mut data, entry.key.as_bytes());
        }
        data.extend_from_slice(&crc32fast::hash(&data).to_le_bytes());
        data
    }
}

fn write_field(data: &mut Vec<u8>, field: impl AsRef<[u8]>) {
    let field = field.as_ref();
    data.extend_from_slice(&u16::try_from(field.len()).unwrap().to_le_bytes());
    data.extend_from_slice(field);
}

fn field<'a>(input: &mut &'a [u8]) -> io::Result<&'a [u8]> {
    let n = u16::from_le_bytes(take(input, 2)?.try_into().unwrap());
    take(input, n as usize)
}

fn take<'a>(input: &mut &'a [u8], n: usize) -> io::Result<&'a [u8]> {
    input.split_off(..n).ok_or_else(invalid)
}

fn number(input: &mut &[u8]) -> io::Result<usize> {
    Ok(u32::from_le_bytes(take(input, 4)?.try_into().unwrap()) as usize)
}

// A pack often has thousands of files under the same prefix. Check each
// distinct native parent once per load. The set borrows the cache buffer.
fn validate<'a>(path: &'a Path, parents: &mut HashSet<&'a std::ffi::OsStr>) -> io::Result<()> {
    let name = path.file_name().ok_or_else(invalid)?;
    if path.as_os_str().len() > MAX_PATH_BYTES
        || name.len() > MAX_NAME_BYTES
        || !names::visible(name)
        || !names::audio(name)
    {
        return Err(invalid());
    }
    let parent = path.parent().ok_or_else(invalid)?;
    if parents.insert(parent.as_os_str()) {
        for (depth, part) in parent.components().enumerate() {
            let Component::Normal(name) = part else {
                return Err(invalid());
            };
            if depth >= MAX_DEPTH
                || name.len() > MAX_NAME_BYTES
                || !names::visible(name)
                || names::package(name)
            {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn rejects_escape_package_and_oversize_records_even_with_valid_checksum() {
        let temp = tempfile::tempdir().unwrap();
        let storage = temp.path().canonicalize().unwrap();
        let folder = storage.join("chosen");
        let mut bad = vec![
            PathBuf::from("../other.wav"),
            folder.join("inside.wav"),
            PathBuf::from("a/../../other.wav"),
            PathBuf::from(".private/a.wav"),
            PathBuf::from("x.bundle/a.wav"),
            PathBuf::from("bad.txt"),
            PathBuf::from(format!("{}.wav", "a".repeat(MAX_NAME_BYTES))),
        ];
        #[cfg(windows)]
        bad.extend([
            PathBuf::from(r"C:\escape.wav"),
            PathBuf::from(r"\\host\share\other.wav"),
            PathBuf::from("ok.wav:stream.wav"),
            PathBuf::from(r"C:relative.wav"),
        ]);
        bad.push(PathBuf::from("d/".repeat(MAX_DEPTH + 1)).join("a.wav"));
        for path in bad {
            let mut index = Index::new(&folder).unwrap();
            index.push(path).unwrap();
            index.progress.visited = 1;
            index.save(&storage).unwrap();
            assert!(index.read_cache(&storage, &Cancel::default()).is_err());
        }
    }

    #[test]
    fn bad_checksum_version_count_or_truncation_rebuilds() {
        let temp = tempfile::tempdir().unwrap();
        let storage = temp.path().canonicalize().unwrap();
        let folder = storage.join("chosen");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("new.wav"), []).unwrap();
        let old = Index::new(&folder).unwrap();
        let path = old.cache_path(&storage).unwrap();
        let original = old.serialize();
        let mut bad_digest = original.clone();
        bad_digest[HEADER] ^= 1;
        let mut cases = vec![vec![], original[..HEADER].to_vec(), bad_digest];
        for at in [
            VERSION.len() - 1,
            VERSION.len(),
            VERSION.len() + 32,
            HEADER - 1,
        ] {
            let mut bytes = original[..HEADER].to_vec();
            bytes[at] ^= 255;
            bytes.extend_from_slice(&crc32fast::hash(&bytes).to_le_bytes());
            cases.push(bytes);
        }
        for bytes in cases {
            fs::write(&path, bytes).unwrap();
            let (new, source) = old
                .load_or_scan(&storage, &Cancel::default(), |_| {})
                .unwrap();
            assert_eq!(source, Source::Scan);
            let new = new.accept().unwrap();
            assert_eq!(new.progress().sounds, 1);
            new.save(&storage).unwrap();
            assert_eq!(
                old.read_cache(&storage, &Cancel::default())
                    .unwrap()
                    .progress(),
                new.progress()
            );
        }
        assert!(old.save(&folder).is_err());
    }

    #[test]
    fn interrupted_replacement_never_exposes_partial_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let storage = temp.path().canonicalize().unwrap();
        let mut index = Index::new(&storage.join("chosen")).unwrap();
        index.save(&storage).unwrap();
        index.push("new.wav".into()).unwrap();
        index.progress.visited = 1;
        let bytes = index.serialize();
        for n in [0, HEADER, bytes.len() - 1, bytes.len()] {
            let interrupted = index.replace(&storage, |file| {
                file.write_all(&bytes[..n])?;
                file.sync_all()?;
                Err(io::ErrorKind::Interrupted.into())
            });
            assert_eq!(interrupted.unwrap_err().kind(), io::ErrorKind::Interrupted);
            assert_eq!(
                index
                    .read_cache(&storage, &Cancel::default())
                    .unwrap()
                    .progress()
                    .sounds,
                0
            );
        }
        index.save(&storage).unwrap();
        assert_eq!(
            index
                .read_cache(&storage, &Cancel::default())
                .unwrap()
                .progress()
                .sounds,
            1
        );
    }
}

#[cfg(test)]
mod cleanup_tests {
    use super::*;
    use std::fs;

    #[test]
    fn load_removes_only_its_own_abandoned_writes_and_forget_works_offline() {
        let temp = tempfile::tempdir().unwrap();
        let storage = temp.path().canonicalize().unwrap();
        let a = Index::new(&storage.join("absent")).unwrap();
        let b = Index::new(&storage.join("other")).unwrap();
        a.save(&storage).unwrap();
        b.save(&storage).unwrap();
        let abandoned = |index: &Index| {
            let prefix = Index::temp_prefix(&index.cache_path(&storage).unwrap());
            let file = storage.join(format!("{prefix}123456"));
            fs::write(&file, b"partial").unwrap();
            file
        };
        let other = abandoned(&b);
        let stale = abandoned(&a);
        a.load_or_scan(&storage, &Cancel::default(), |_| {})
            .unwrap();
        assert!(!stale.exists());
        assert!(other.exists());
        let stale = abandoned(&a);
        a.forget(&storage).unwrap();
        a.forget(&storage).unwrap();
        assert!(!a.cache_path(&storage).unwrap().exists());
        assert!(!stale.exists());
        assert!(b.cache_path(&storage).unwrap().exists());
        assert!(other.exists());
    }
}
