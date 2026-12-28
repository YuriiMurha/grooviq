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

use sha2::{Digest, Sha256};
use std::fs::File;
use std::io;
use std::path::{Component, Path, PathBuf};

pub use cache::Source;
pub use names::Category;
pub use scan::{Cancel, Pending, ScanError};

pub const MAX_SOUNDS: usize = 100_000;
pub const MAX_VISITS: usize = 500_000;
pub const MAX_DEPTH: usize = 32;
pub const MAX_NAME_BYTES: usize = 1024;
pub const MAX_PATH_BYTES: usize = 4096;
pub const MAX_TEXT_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_PAGE: usize = 128;
pub const MAX_QUERY_BYTES: usize = 256;

/// The only input accepted by Index::open. Encode as hex at the IPC boundary.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub struct SoundId(pub [u8; 16]);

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
    pub first_limit: Option<Limit>,
}

struct Entry {
    id: SoundId,
    relative: PathBuf,
    key: String,
    categories: u8,
}

pub struct Hit<'a> {
    pub id: SoundId,
    pub name: std::borrow::Cow<'a, str>,
}

pub struct Page<'a> {
    pub hits: Vec<Hit<'a>>,
    pub next: Option<usize>,
}

pub struct Index {
    root: PathBuf,
    folder_key: [u8; 32],
    folder_categories: u8,
    entries: Vec<Entry>,
    text_bytes: usize,
    progress: Progress,
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

impl Index {
    /// Supply the absolute, physical path from the native picker or its saved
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
            folder_categories: root.file_name().map_or(0, |name| {
                names::categories(&name.to_string_lossy().to_lowercase())
            }),
            entries: Vec::new(),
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
        self.insert(relative, id)
    }

    fn insert(&mut self, relative: PathBuf, id: SoundId) -> Result<(), Limit> {
        if self.entries.len() >= MAX_SOUNDS {
            return Err(Limit::Sounds);
        }
        let key = relative.to_string_lossy().to_lowercase();
        let size = relative.as_os_str().len() + key.len();
        if self.text_bytes + size > MAX_TEXT_BYTES {
            return Err(Limit::Memory);
        }
        let categories = names::categories(&key) | self.folder_categories;
        self.entries.push(Entry {
            id,
            relative,
            key,
            categories,
        });
        self.text_bytes += size;
        self.progress.sounds += 1;
        Ok(())
    }

    /// The cursor belongs to this snapshot and filter. Only materialize a
    /// bounded page of display strings, even for an empty query.
    pub fn search(
        &self,
        query: &str,
        category: Option<Category>,
        start: usize,
    ) -> io::Result<Page<'_>> {
        if query.len() > MAX_QUERY_BYTES || start > self.entries.len() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let query = query.trim().to_lowercase();
        let mut hits = Vec::new();
        for (i, entry) in self.entries.iter().enumerate().skip(start) {
            if category.is_some_and(|c| entry.categories & (1 << c as u8) == 0)
                || !entry.key.contains(&query)
            {
                continue;
            }
            if hits.len() == MAX_PAGE {
                return Ok(Page {
                    hits,
                    next: Some(i),
                });
            }
            hits.push(Hit {
                id: entry.id,
                name: entry
                    .relative
                    .file_name()
                    .ok_or_else(invalid)?
                    .to_string_lossy(),
            });
        }
        Ok(Page { hits, next: None })
    }

    /// Rewalk from a directory handle, even on a cache hit. Do not turn the
    /// result back into a path and reopen it in a decoder.
    pub fn open(&self, id: SoundId) -> io::Result<File> {
        let entry = self
            .entries
            .iter()
            .find(|e| e.id == id)
            .ok_or(io::ErrorKind::NotFound)?;
        let mut parent = platform::root(&self.root)?;
        let mut parts = entry.relative.components().peekable();
        while let Some(part) = parts.next() {
            let Component::Normal(name) = part else {
                return Err(invalid());
            };
            if !names::visible(name) {
                return Err(invalid());
            }
            if parts.peek().is_none() {
                if !names::audio(name) {
                    return Err(invalid());
                }
                return platform::child(&parent, name, false);
            }
            if names::package(name) {
                return Err(invalid());
            }
            parent = platform::child(&parent, name, true)?;
        }
        Err(invalid())
    }
}

#[cfg(test)]
mod tests;
