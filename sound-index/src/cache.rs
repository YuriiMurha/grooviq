use super::*;
use std::collections::HashSet;
use std::io::{Read, Write};
use std::time::{Duration, SystemTime};

const STALE_AFTER: Duration = Duration::from_secs(3600);

const VERSION: &[u8] = b"GQSI\x02";
const HEADER: usize = VERSION.len() + 32 + 3 * 4 + 1;
const DIGEST: usize = 4;
const RECORD_HEADER: usize = 16 + 1 + 1 + 2 + 2;
// UTF-16 takes at most twice the encoded OS string length.
const MAX_CACHE: usize = HEADER + MAX_SOUNDS * RECORD_HEADER + MAX_TEXT_BYTES * 2 + DIGEST;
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

    /// Startup reads local storage only. A miss never scans the selected
    /// disk. Only the instance holding the library writer lock may clean up.
    pub fn load_cached(&self, storage: &Path, cleanup: bool) -> io::Result<Self> {
        self.read_cache(storage, &Cancel::default(), cleanup)
    }

    /// The host must own the library writer lock and have a valid selection.
    /// Never infer ownership from a partial filename or follow links.
    pub fn retain_caches<'a>(
        storage: &Path,
        chosen: impl Iterator<Item = &'a Index>,
    ) -> io::Result<()> {
        let _parent = platform::root(storage)?;
        let keep = chosen
            .map(|index| index.cache_path(storage))
            .collect::<io::Result<HashSet<_>>>()?;
        for entry in std::fs::read_dir(storage)?.take(MAX_VISITS) {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let Some(key) = name.strip_suffix(".gqsi") else {
                continue;
            };
            if key.len() == 64
                && key
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                && !keep.contains(&entry.path())
                && entry.file_type()?.is_file()
            {
                std::fs::remove_file(entry.path())?;
            }
        }
        Ok(())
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
        let cache = self.read_cache(storage, cancel, true);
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

    fn read_cache(&self, storage: &Path, cancel: &Cancel, cleanup: bool) -> io::Result<Self> {
        let path = self.cache_path(storage)?;
        let parent = platform::root(storage)?;
        // A locked orphan must not hide a valid cache when its drive is away.
        // Another instance may still be writing a sibling of this cache.
        if cleanup && let Some(cutoff) = SystemTime::now().checked_sub(STALE_AFTER) {
            let _ = Self::clean_temps(storage, &path, Some(cutoff));
        }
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
        let payload = data
            .len()
            .checked_sub(count * RECORD_HEADER)
            .ok_or_else(invalid)?;
        index.text.reserve_exact(payload.min(MAX_TEXT_BYTES));
        index.entries.reserve_exact(count);
        let mut parents = HashSet::new();
        for _ in 0..count {
            cancel.check().map_err(|_| io::ErrorKind::Interrupted)?;
            let id = SoundId(take(&mut data, 16)?.try_into().unwrap());
            let categories = take(&mut data, 1)?[0];
            let native = take(&mut data, 1)?[0];
            let path = field(&mut data)?;
            let decoded;
            let relative = match native {
                0 => {
                    let text = std::str::from_utf8(path).map_err(|_| invalid())?;
                    let relative = Path::new(text);
                    validate(relative, &mut parents)?;
                    relative
                }
                1 => {
                    decoded = platform::decode(path)?;
                    validate(&decoded, &mut HashSet::new())?;
                    &decoded
                }
                _ => return Err(invalid()),
            };
            let key = std::str::from_utf8(field(&mut data)?).map_err(|_| invalid())?;
            if key.len() > MAX_PATH_BYTES * 12 || categories & !31 != 0 {
                return Err(invalid());
            }
            index
                .insert(relative, id, key, categories)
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
        Self::clean_temps(storage, &path, None)
    }

    fn temp_prefix(path: &Path) -> String {
        format!("{}.tmp-", path.file_name().unwrap().to_string_lossy())
    }

    fn clean_temps(storage: &Path, path: &Path, older_than: Option<SystemTime>) -> io::Result<()> {
        let prefix = Self::temp_prefix(path);
        for entry in std::fs::read_dir(storage)?.take(MAX_VISITS) {
            let entry = entry?;
            if entry
                .file_name()
                .as_encoded_bytes()
                .starts_with(prefix.as_bytes())
                && entry.file_type()?.is_file()
                && older_than.is_none_or(|cutoff| {
                    entry
                        .metadata()
                        .and_then(|m| m.modified())
                        .is_ok_and(|mtime| mtime < cutoff)
                })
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
        let mut data = Vec::with_capacity(
            HEADER + self.text_bytes + self.entries.len() * RECORD_HEADER + DIGEST,
        );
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
            let relative = entry.path(&self.text);
            if let Some(path) = relative.to_str() {
                data.push(0);
                write_field(&mut data, path.as_bytes());
            } else {
                data.push(1);
                write_field(&mut data, platform::encode(relative));
            }
            write_field(&mut data, &self.text.as_bytes()[entry.key.clone()]);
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
        // Preserve the invalid part and force the native cache branch even
        // for absolute names, drive prefixes and overlong final components.
        #[cfg(unix)]
        let suffix = platform::decode(&[0x80]).unwrap();
        #[cfg(windows)]
        let suffix = platform::decode(&0xd800_u16.to_le_bytes()).unwrap();
        let native: Vec<_> = bad
            .iter()
            .map(|path| {
                let mut raw = path.as_os_str().to_owned();
                raw.push(&suffix);
                raw.push(if names::audio(path.as_os_str()) {
                    ".wav"
                } else {
                    ".txt"
                });
                let path = PathBuf::from(raw);
                assert!(path.to_str().is_none());
                path
            })
            .collect();
        for path in bad.into_iter().chain(native) {
            let mut index = Index::new(&folder).unwrap();
            index.push(path).unwrap();
            index.progress.visited = 1;
            index.save(&storage).unwrap();
            assert!(index.load_cached(&storage, true).is_err());
        }
    }

    #[test]
    fn valid_crc_cannot_assign_a_sound_id_to_a_different_file() {
        let temp = tempfile::tempdir().unwrap();
        let storage = temp.path().canonicalize().unwrap();
        let folder = storage.join("chosen");
        fs::create_dir(&folder).unwrap();
        for name in ["one.wav", "two.wav"] {
            fs::write(folder.join(name), []).unwrap();
        }
        let mut index = Index::new(&folder).unwrap();
        index.push("one.wav".into()).unwrap();
        index.progress.visited = 1;
        let id = index.entries[0].id;
        assert!(index.open(id).is_ok());
        index.entries.clear();
        index.push("two.wav".into()).unwrap();
        index.entries[0].id = id;
        index.save(&storage).unwrap();
        let cached = index.load_cached(&storage, true).unwrap();
        assert_eq!(cached.entries[0].id, id);
        assert!(cached.open(id).is_err());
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
                old.load_cached(&storage, true).unwrap().progress(),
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
                index.load_cached(&storage, true).unwrap().progress().sounds,
                0
            );
        }
        index.save(&storage).unwrap();
        assert_eq!(
            index.load_cached(&storage, true).unwrap().progress().sounds,
            1
        );
    }
}

#[cfg(test)]
mod cleanup_tests {
    use super::*;

    #[test]
    fn a_concurrent_load_leaves_an_unpublished_save_alone() {
        let temp = tempfile::tempdir().unwrap();
        let storage = temp.path().canonicalize().unwrap();
        let root = storage.join("absent");
        let reader = Index::new(&root).unwrap();
        reader.save(&storage).unwrap();
        let mut writer = Index::new(&root).unwrap();
        writer.push("new.wav".into()).unwrap();
        writer.progress.visited = 1;
        writer
            .replace(&storage, |file| {
                file.write_all(&writer.serialize())?;
                let (pending, source) = reader
                    .load_or_scan(&storage, &Cancel::default(), |_| {})
                    .unwrap();
                assert_eq!(source, Source::Cache);
                assert_eq!(pending.accept().unwrap().progress().sounds, 0);
                Ok(())
            })
            .unwrap();
        let latest = reader.load_cached(&storage, true).unwrap();
        assert_eq!(latest.progress().sounds, 1);
    }

    #[test]
    fn load_removes_only_its_own_abandoned_writes_and_forget_works_offline() {
        let temp = tempfile::tempdir().unwrap();
        let storage = temp.path().canonicalize().unwrap();
        let a = Index::new(&storage.join("absent")).unwrap();
        let b = Index::new(&storage.join("other")).unwrap();
        a.save(&storage).unwrap();
        b.save(&storage).unwrap();
        let abandoned = |index: &Index, suffix: &str, modified| {
            let prefix = Index::temp_prefix(&index.cache_path(&storage).unwrap());
            let file = storage.join(format!("{prefix}{suffix}"));
            File::create(&file).unwrap().set_modified(modified).unwrap();
            file
        };
        let now = SystemTime::now();
        let old = now - STALE_AFTER - Duration::from_secs(60);
        let other = abandoned(&b, "123456", old);
        let stale = abandoned(&a, "123456", old);
        let young = abandoned(&a, "654321", now - Duration::from_secs(3500));
        let future = abandoned(&a, "111111", now + STALE_AFTER);
        a.load_or_scan(&storage, &Cancel::default(), |_| {})
            .unwrap();
        assert!(!stale.exists());
        assert!(other.exists());
        assert!(young.exists() && future.exists());
        a.forget(&storage).unwrap();
        a.forget(&storage).unwrap();
        assert!(!a.cache_path(&storage).unwrap().exists());
        assert!(!young.exists() && !future.exists());
        assert!(b.cache_path(&storage).unwrap().exists());
        assert!(other.exists());
    }
}
