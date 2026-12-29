use super::*;
use std::collections::BTreeSet;
use std::io::Read;

impl Index {
    /// The manifest filters a normal no-follow scan. It never supplies a path to open.
    pub fn starter(resources: &Path) -> io::Result<Option<(u64, Self)>> {
        let path = resources.join("starter-sounds");
        let root = match platform::root(&path) {
            Ok(dir) => dir,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        // One format header, a positive pack revision, then one portable WAV path per line.
        const MANIFEST_LIMIT: u64 = 64 * 1024;
        let mut text = String::new();
        platform::sound(&root, OsStr::new("manifest.txt"))
            .map_err(|_| invalid())?
            .take(MANIFEST_LIMIT + 1)
            .read_to_string(&mut text)?;
        let mut lines = text.lines();
        if text.len() as u64 > MANIFEST_LIMIT || lines.next() != Some("Grooviq starter sounds v1") {
            return Err(invalid());
        }
        let revision = lines
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|&n| n != 0)
            .ok_or_else(invalid)?;
        let mut files = BTreeSet::new();
        for line in lines {
            if line.contains(['\\', ':'])
                || line
                    .split('/')
                    .any(|p| p.is_empty() || p == "." || p == "..")
                || !line.to_ascii_lowercase().ends_with(".wav")
                || !files.insert(PathBuf::from(line))
            {
                return Err(invalid());
            }
        }
        if files.is_empty() {
            return Err(invalid());
        }
        let mut index = Self::new(&path)?
            .scan(&Cancel::default(), |_| {})
            .and_then(Pending::accept)
            .map_err(|_| invalid())?;
        index
            .entries
            .retain(|entry| files.remove(entry.path(&index.text)));
        if !files.is_empty() {
            return Err(invalid());
        }
        index.progress.sounds = index.entries.len();
        Ok(Some((revision, index)))
    }
}
