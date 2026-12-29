//! One immutable sound list per native folder selection. Build replacements on a
//! worker. Keep the prior list on cancellation or when a drive is unavailable.

mod cache;
mod names;
#[cfg(unix)]
#[path = "unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;
mod scan;
mod starter;

use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::File;
use std::io;
use std::ops::Range;
use std::path::{Component, Path, PathBuf};

pub use cache::Source;
pub use names::Category;
pub use scan::{Cancel, Pending, ScanError};

pub const MAX_SOUNDS: usize = 100_000;
pub const MAX_VISITS: usize = 500_000;
pub const MAX_DEPTH: usize = 32;
pub const MAX_NAME_BYTES: usize = 1024;
pub const MAX_PATH_BYTES: usize = 4096;
pub const MAX_TEXT_BYTES: usize = 48 * 1024 * 1024;
pub const MAX_PAGE: usize = 128;
pub const MAX_QUERY_BYTES: usize = 256;

/// The only input accepted by Index::open. Encode as hex at the IPC boundary.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub struct SoundId(pub [u8; 16]);

/// The original basename and the read-only handle come from one resolved entry.
pub struct Opened<'a> {
    pub file: File,
    pub name: &'a OsStr,
}

/// Online-only entries remain searchable. The host can offer a download
/// separately without treating a placeholder as an empty audio file.
#[derive(Debug)]
pub enum OpenError {
    MissingRoot,
    OnlineOnly,
    Io(io::Error),
}

fn root_error(error: io::Error) -> OpenError {
    match error.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => OpenError::MissingRoot,
        _ => OpenError::Io(error),
    }
}

impl From<io::Error> for OpenError {
    fn from(error: io::Error) -> Self {
        #[cfg(windows)]
        if error.raw_os_error() == Some(windows_sys::Win32::Foundation::ERROR_FILE_OFFLINE as i32) {
            return Self::OnlineOnly;
        }
        Self::Io(error)
    }
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MissingRoot => f.write_str("The sound folder is unavailable."),
            Self::OnlineOnly => f.write_str("This sound is only in the cloud. Download it first."),
            Self::Io(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for OpenError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit {
    Visits,
    Sounds,
    Depth,
    Name,
    Path,
    Memory,
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    pub visited: usize,
    pub sounds: usize,
    pub unreadable: usize,
    pub limits: Limits,
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits(u8);

impl Limits {
    fn insert(&mut self, limit: Limit) {
        self.0 |= 1 << limit as u8;
    }

    pub fn contains(self, limit: Limit) -> bool {
        self.0 & (1 << limit as u8) != 0
    }

    pub fn iter(self) -> impl Iterator<Item = Limit> {
        [
            Limit::Visits,
            Limit::Sounds,
            Limit::Depth,
            Limit::Name,
            Limit::Path,
            Limit::Memory,
        ]
        .into_iter()
        .filter(move |&limit| self.contains(limit))
    }
}

// One allocation for text on cache load, even for 100,000 sounds. Only
// non-text native spellings need their own platform-specific storage.
enum Relative {
    Text(Range<usize>),
    Native(PathBuf),
}

struct Entry {
    id: SoundId,
    relative: Relative,
    key: Range<usize>,
    categories: u8,
}

impl Entry {
    fn path<'a>(&'a self, text: &'a str) -> &'a Path {
        match &self.relative {
            Relative::Text(range) => Path::new(&text[range.clone()]),
            Relative::Native(path) => path,
        }
    }
}

pub struct Hit<'a> {
    pub id: SoundId,
    pub name: std::borrow::Cow<'a, str>,
    /// Display only, relative to the selected folder.
    pub folder: std::borrow::Cow<'a, str>,
}

pub struct Page<'a> {
    pub hits: Vec<Hit<'a>>,
    pub next: Option<usize>,
}

pub struct Index {
    root: PathBuf,
    folder_key: [u8; 32],
    entries: Vec<Entry>,
    text: String,
    text_bytes: usize,
    progress: Progress,
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

impl Pending {
    /// Compare the ordered, searchable rows, independent of how many other
    /// directory entries the scanner visited or how the text was packed.
    pub fn matches(&self, old: &Index) -> bool {
        let new = &self.index;
        new.progress.limits == old.progress.limits
            && new.progress.unreadable == old.progress.unreadable
            && new.entries.len() == old.entries.len()
            && new.entries.iter().zip(&old.entries).all(|(a, b)| {
                a.id == b.id
                    && a.categories == b.categories
                    && a.path(&new.text).as_os_str() == b.path(&old.text).as_os_str()
                    && new.text[a.key.clone()] == old.text[b.key.clone()]
            })
    }
}

impl Index {
    /// The host supplies the canonical path from the native picker or its saved
    /// settings. Construction does no I/O, even when the disk has gone away.
    pub fn new(root: &Path) -> io::Result<Self> {
        if !root.is_absolute()
            || root.as_os_str().len() > MAX_PATH_BYTES
            || root
                .components()
                .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
        {
            return Err(invalid());
        }
        Ok(Self {
            root: root.into(),
            folder_key: Sha256::digest(platform::encode(root)).into(),
            entries: Vec::new(),
            text: String::new(),
            text_bytes: 0,
            progress: Progress::default(),
        })
    }

    pub fn progress(&self) -> Progress {
        self.progress
    }

    fn id(&self, native: impl AsRef<[u8]>) -> SoundId {
        let hash = Sha256::new()
            .chain_update(self.folder_key)
            .chain_update(native)
            .finalize();
        SoundId(hash[..16].try_into().unwrap())
    }

    fn push(&mut self, relative: PathBuf) -> Result<(), Limit> {
        let id = self.id(platform::encode(&relative));
        let key = names::key(&relative.to_string_lossy());
        let categories = names::categories(&key);
        self.insert(&relative, id, &key, categories)
    }

    fn insert(
        &mut self,
        relative: &Path,
        id: SoundId,
        key: &str,
        categories: u8,
    ) -> Result<(), Limit> {
        if self.entries.len() >= MAX_SOUNDS {
            return Err(Limit::Sounds);
        }
        let size = relative.as_os_str().len() + key.len();
        if self.text_bytes + size > MAX_TEXT_BYTES {
            return Err(Limit::Memory);
        }
        let mut append = |value: &str| {
            let start = self.text.len();
            self.text.push_str(value);
            start..self.text.len()
        };
        let relative = match relative.to_str() {
            Some(path) => Relative::Text(append(path)),
            None => Relative::Native(relative.to_owned()),
        };
        self.entries.push(Entry {
            relative,
            id,
            key: append(key),
            categories,
        });
        self.text_bytes += size;
        self.progress.sounds += 1;
        Ok(())
    }

    /// The cursor belongs to this snapshot and filter. The host checks the
    /// folder revision before and after each search, as it does for listening.
    /// Only materialize a bounded page, even for an empty query.
    pub fn search(
        &self,
        query: &str,
        category: Option<Category>,
        start: usize,
    ) -> io::Result<Page<'_>> {
        if query.len() > MAX_QUERY_BYTES || start > self.entries.len() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let query = names::key(query);
        let mut words: Vec<_> = query
            .split_whitespace()
            .map(memchr::memmem::Finder::new)
            .collect();
        words.sort_unstable_by_key(|word| std::cmp::Reverse(word.needle().len()));
        let mut hits = Vec::new();
        for (i, entry) in self.entries.iter().enumerate().skip(start) {
            if category.is_some_and(|c| entry.categories & (1 << c as u8) == 0)
                || words.iter().any(|word| {
                    word.find(&self.text.as_bytes()[entry.key.clone()])
                        .is_none()
                })
            {
                continue;
            }
            if hits.len() == MAX_PAGE {
                return Ok(Page {
                    hits,
                    next: Some(i),
                });
            }
            let relative = entry.path(&self.text);
            hits.push(Hit {
                id: entry.id,
                folder: relative.parent().ok_or_else(invalid)?.to_string_lossy(),
                name: relative.file_name().ok_or_else(invalid)?.to_string_lossy(),
            });
        }
        Ok(Page { hits, next: None })
    }

    fn resolve(&self, id: SoundId) -> io::Result<(&Path, &OsStr)> {
        let entry = self
            .entries
            .iter()
            .find(|e| e.id == id)
            .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
        // A cached ID is a lookup hint. Bind it to the native spelling again.
        let relative = entry.path(&self.text);
        if self.id(platform::encode(relative)) != id {
            return Err(invalid());
        }
        Ok((relative, relative.file_name().ok_or_else(invalid)?))
    }

    /// Check the published list even when the drive is disconnected.
    pub fn contains(&self, id: SoundId) -> bool {
        self.resolve(id).is_ok()
    }

    /// Rewalk from a directory handle, even on a cache hit. Do not turn the
    /// result back into a path and reopen it in a decoder.
    pub fn open(&self, id: SoundId) -> Result<File, OpenError> {
        Ok(self.open_named(id)?.file)
    }

    pub fn open_named(&self, id: SoundId) -> Result<Opened<'_>, OpenError> {
        self.open_with(id, platform::root)
    }

    fn open_with(
        &self,
        id: SoundId,
        mut root: impl FnMut(&Path) -> io::Result<File>,
    ) -> Result<Opened<'_>, OpenError> {
        let (relative, name) = self.resolve(id)?;
        let parent = root(&self.root).map_err(root_error)?;
        let result = Self::open_relative(parent, relative);
        if matches!(&result, Err(OpenError::Io(e)) if e.kind() == io::ErrorKind::NotFound)
            && let Err(error) = root(&self.root)
        {
            return Err(root_error(error));
        }
        Ok(Opened {
            file: result?,
            name,
        })
    }

    fn open_relative(mut parent: File, relative: &Path) -> Result<File, OpenError> {
        let mut parts = relative.components().peekable();
        while let Some(part) = parts.next() {
            let Component::Normal(name) = part else {
                return Err(invalid().into());
            };
            if !names::visible(name) {
                return Err(invalid().into());
            }
            if parts.peek().is_none() {
                if !names::audio(name) {
                    return Err(invalid().into());
                }
                return platform::sound(&parent, name);
            }
            if names::package(name) {
                return Err(invalid().into());
            }
            parent = platform::child(&parent, name, true)?;
        }
        Err(invalid().into())
    }
}

#[cfg(test)]
mod tests;
