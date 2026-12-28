use super::*;
use std::ffi::OsString;
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Debug, PartialEq, Eq)]
pub enum ScanError {
    NotThere,
    Unreadable,
    Cancelled,
}

/// One per job. A cancelled job never publishes a replacement. A blocking
/// filesystem call can outlive the job, so never join it on the UI thread.
#[derive(Default, Clone)]
pub struct Cancel(Arc<AtomicU8>);

const PENDING: u8 = 0;
const CANCELLED: u8 = 1;
const ACCEPTED: u8 = 2;

/// A worker result has no access to the live list or cache. Only accept it
/// from the folder owner after checking that this job is still current.
pub struct Pending {
    pub(super) index: Index,
    pub(super) cancel: Cancel,
}

impl Pending {
    pub fn accept(self) -> Result<Index, ScanError> {
        self.cancel
            .0
            .compare_exchange(PENDING, ACCEPTED, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| ScanError::Cancelled)?;
        Ok(self.index)
    }
}

impl Cancel {
    /// True if this call revoked the job before the owner accepted it.
    pub fn cancel(&self) -> bool {
        self.0
            .compare_exchange(PENDING, CANCELLED, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    pub fn check(&self) -> Result<(), ScanError> {
        if self.0.load(Ordering::Acquire) != PENDING {
            Err(ScanError::Cancelled)
        } else {
            Ok(())
        }
    }
}

pub(crate) enum Kind {
    Directory,
    SoundCandidate,
    #[cfg(unix)]
    Unreadable,
    Skip,
}

pub(crate) type Item = io::Result<(OsString, Kind)>;

impl Index {
    /// Build a separate snapshot. Only the owner of the current job may
    /// accept the result and save it. A missing root never means an empty list.
    pub fn scan(
        &self,
        cancel: &Cancel,
        report: impl FnMut(Progress),
    ) -> Result<Pending, ScanError> {
        self.scan_bounded::<MAX_VISITS, MAX_PATH_BYTES>(cancel, report)
    }

    pub(super) fn scan_bounded<const VISITS: usize, const PATH: usize>(
        &self,
        cancel: &Cancel,
        mut report: impl FnMut(Progress),
    ) -> Result<Pending, ScanError> {
        cancel.check()?;
        let open_root = || {
            platform::root(&self.root).map_err(|e| match e.kind() {
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => ScanError::NotThere,
                _ => ScanError::Unreadable,
            })
        };
        let root = open_root()?;
        let mut next = Self::new(&self.root).map_err(|_| ScanError::Unreadable)?;
        next.walk::<VISITS, PATH>(&root, Path::new(""), 0, cancel, &mut report)?;
        cancel.check()?;
        report(next.progress);
        cancel.check()?;
        next.entries.sort_unstable_by(|a, b| {
            names::compare(&next.text[a.key.clone()], &next.text[b.key.clone()]).then_with(|| {
                a.path(&next.text)
                    .as_os_str()
                    .cmp(b.path(&next.text).as_os_str())
            })
        });
        cancel.check()?;
        // A removed volume may end enumeration as if the folder were empty.
        open_root()?;
        cancel.check()?;
        Ok(Pending {
            index: next,
            cancel: cancel.clone(),
        })
    }

    // Depth-first traversal holds at most MAX_DEPTH directory iterators and
    // short prefixes. Never collect a whole directory before checking limits.
    fn walk<const VISITS: usize, const PATH: usize>(
        &mut self,
        dir: &File,
        prefix: &Path,
        depth: usize,
        cancel: &Cancel,
        report: &mut impl FnMut(Progress),
    ) -> Result<bool, ScanError> {
        cancel.check()?;
        let entries = match platform::entries(dir) {
            Ok(entries) => entries,
            Err(_) if depth == 0 => return Err(ScanError::Unreadable),
            Err(_) => {
                self.progress.unreadable += 1;
                return Ok(true);
            }
        };
        for item in entries {
            cancel.check()?;
            if self.progress.visited == VISITS {
                self.progress.limits.insert(Limit::Visits);
                return Ok(false);
            }
            self.progress.visited += 1;
            if self.progress.visited.is_multiple_of(128) {
                report(self.progress);
                cancel.check()?;
            }
            let (name, kind) = match item {
                #[cfg(unix)]
                Ok((_, Kind::Unreadable)) => {
                    self.progress.unreadable += 1;
                    continue;
                }
                Ok(pair) => pair,
                Err(_) if depth == 0 => return Err(ScanError::Unreadable),
                Err(_) => {
                    self.progress.unreadable += 1;
                    continue;
                }
            };
            if matches!(kind, Kind::Skip) || !names::visible(&name) {
                continue;
            }
            if name.len() > MAX_NAME_BYTES {
                self.progress.limits.insert(Limit::Name);
                continue;
            }
            let path = prefix.join(&name);
            if path.as_os_str().len() > PATH {
                self.progress.limits.insert(Limit::Path);
                continue;
            }
            match kind {
                Kind::Directory if !names::package(&name) => {
                    if depth == MAX_DEPTH {
                        self.progress.limits.insert(Limit::Depth);
                        continue;
                    }
                    match platform::child(dir, &name, true) {
                        Ok(child) => {
                            if !self.walk::<VISITS, PATH>(
                                &child,
                                &path,
                                depth + 1,
                                cancel,
                                report,
                            )? {
                                return Ok(false);
                            }
                        }
                        Err(_) => self.progress.unreadable += 1,
                    }
                }
                Kind::SoundCandidate if names::audio(&name) => {
                    if let Err(limit) = self.push(path) {
                        self.progress.limits.insert(limit);
                        return Ok(false);
                    }
                }
                _ => {}
            }
        }
        Ok(true)
    }
}
