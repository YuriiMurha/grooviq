use super::*;
use std::io::{Read, Write};

const VERSION: &[u8] = b"GQSI\x01";
const HEADER: usize = VERSION.len() + 32 + 3 * 4 + 1;
const DIGEST: usize = 32;
// UTF-16 takes at most twice the encoded OS string length.
const MAX_CACHE: usize = HEADER + MAX_SOUNDS * 2 + MAX_TEXT_BYTES * 2 + DIGEST;
const LIMITS: [Limit; 6] = [
    Limit::Visits,
    Limit::Sounds,
    Limit::Depth,
    Limit::Name,
    Limit::Path,
    Limit::Memory,
];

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

    /// Cache hits do not touch the selected disk. On a miss or damage, build
    /// a replacement. The job owner saves only an accepted scan.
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
        let file = platform::child(&parent, path.file_name().ok_or_else(invalid)?, false)?;
        let meta = file.metadata()?;
        if meta.len() > MAX_CACHE as u64 {
            return Err(invalid());
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        file.take(MAX_CACHE as u64 + 1).read_to_end(&mut bytes)?;
        if bytes.len() < HEADER + DIGEST || bytes.len() > MAX_CACHE {
            return Err(invalid());
        }
        let (body, digest) = bytes.split_at(bytes.len() - DIGEST);
        if &Sha256::digest(body)[..] != digest {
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
        let first_limit = match take(&mut data, 1)?[0] {
            0 => None,
            n => Some(*LIMITS.get(n as usize - 1).ok_or_else(invalid)?),
        };
        let mut index = Self::new(&self.root)?;
        index.progress = Progress {
            visited,
            unreadable,
            first_limit,
            sounds: 0,
        };
        index.entries.reserve_exact(count);
        for _ in 0..count {
            cancel.check().map_err(|_| io::ErrorKind::Interrupted)?;
            let length = u16::from_le_bytes(take(&mut data, 2)?.try_into().unwrap()) as usize;
            if length > MAX_PATH_BYTES * 2 {
                return Err(invalid());
            }
            let native = take(&mut data, length)?;
            let relative = platform::decode(native)?;
            validate(&relative)?;
            index
                .insert(relative, index.id(native))
                .map_err(|_| invalid())?;
        }
        if !data.is_empty() {
            return Err(invalid());
        }
        Ok(index)
    }

    /// Write only from the native owner, once it accepted this snapshot.
    pub fn save(&self, storage: &Path) -> io::Result<()> {
        self.replace(storage, |file| file.write_all(&self.serialize()))
    }

    fn replace(
        &self,
        storage: &Path,
        write: impl FnOnce(&mut File) -> io::Result<()>,
    ) -> io::Result<()> {
        let destination = self.cache_path(storage)?;
        let _parent = platform::root(storage)?;
        let mut tmp = tempfile::NamedTempFile::new_in(storage)?;
        write(tmp.as_file_mut())?;
        tmp.as_file().sync_all()?;
        tmp.persist(destination).map_err(|e| e.error)?;
        #[cfg(unix)]
        _parent.sync_all()?;
        Ok(())
    }

    fn serialize(&self) -> Vec<u8> {
        let mut data =
            Vec::with_capacity(HEADER + self.text_bytes + self.entries.len() * 2 + DIGEST);
        data.extend_from_slice(VERSION);
        data.extend_from_slice(&self.folder_key);
        for n in [
            self.entries.len(),
            self.progress.visited,
            self.progress.unreadable,
        ] {
            data.extend_from_slice(&(n as u32).to_le_bytes());
        }
        data.push(self.progress.first_limit.map_or(0, |l| l as u8 + 1));
        for entry in &self.entries {
            let bytes = platform::encode(&entry.relative);
            data.extend_from_slice(&(bytes.len() as u16).to_le_bytes());
            data.extend_from_slice(bytes.as_ref());
        }
        data.extend_from_slice(&Sha256::digest(&data));
        data
    }
}

fn take<'a>(input: &mut &'a [u8], n: usize) -> io::Result<&'a [u8]> {
    input.split_off(..n).ok_or_else(invalid)
}

fn number(input: &mut &[u8]) -> io::Result<usize> {
    Ok(u32::from_le_bytes(take(input, 4)?.try_into().unwrap()) as usize)
}

fn validate(path: &Path) -> io::Result<()> {
    if path.as_os_str().len() > MAX_PATH_BYTES || !path.file_name().is_some_and(names::audio) {
        return Err(invalid());
    }
    let mut parts = path.components().enumerate().peekable();
    while let Some((depth, part)) = parts.next() {
        let Component::Normal(name) = part else {
            return Err(invalid());
        };
        if depth > MAX_DEPTH
            || name.len() > MAX_NAME_BYTES
            || !names::visible(name)
            || (parts.peek().is_some() && names::package(name))
        {
            return Err(invalid());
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
            bytes.extend_from_slice(&Sha256::digest(&bytes));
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
