//! The native library owns this table under its state lock. Nothing here
//! waits for a worker or performs disk I/O.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

const MAX_ANSWERING: usize = 4;
const MAX_WORKERS: usize = 8;
#[cfg(not(test))]
pub(super) const SILENT_AFTER: Duration = Duration::from_secs(5);
#[cfg(test)]
pub(super) const SILENT_AFTER: Duration = Duration::from_millis(250);

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Busy {
    Folder,
    AllWorkers,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Activity {
    Idle,
    Working,
    Waiting,
    NotAnswering,
}

#[derive(Default)]
pub(super) struct Workers(Vec<Slot>);

struct Slot {
    owner: Weak<PathBuf>,
    last_report: Instant,
    cancelled: bool,
    waiting: bool,
}

// Only the running worker holds this strong reference. In particular,
// cancellation does not free capacity while a system call is still blocked.
pub(super) struct Worker(Arc<PathBuf>);

impl Workers {
    pub(super) fn start(&mut self, root: &Path, now: Instant) -> Result<Worker, Busy> {
        self.0.retain(|slot| slot.owner.strong_count() > 0);
        if self.slot(root).is_some() {
            return Err(Busy::Folder);
        }
        if self.0.len() >= MAX_WORKERS || self.answering(now) >= MAX_ANSWERING {
            return Err(Busy::AllWorkers);
        }
        let worker = Worker(Arc::new(root.to_owned()));
        self.0.push(Slot {
            owner: Arc::downgrade(&worker.0),
            last_report: now,
            cancelled: false,
            waiting: false,
        });
        Ok(worker)
    }

    fn answering(&self, now: Instant) -> usize {
        self.0
            .iter()
            .filter(|slot| {
                slot.owner.strong_count() > 0
                    && !slot.cancelled
                    && now.saturating_duration_since(slot.last_report) < SILENT_AFTER
            })
            .count()
    }

    // A drive returning while all four replacement jobs are busy must
    // reacquire capacity at its next progress or completion boundary.
    pub(super) fn must_wait(&mut self, worker: &Worker, now: Instant) -> bool {
        let full = self.answering(now) >= MAX_ANSWERING;
        let Some(slot) = self.lease(worker) else {
            return false;
        };
        slot.waiting = full
            && !slot.cancelled
            && now.saturating_duration_since(slot.last_report) >= SILENT_AFTER;
        slot.waiting
    }

    fn lease(&mut self, worker: &Worker) -> Option<&mut Slot> {
        let lease = Arc::downgrade(&worker.0);
        self.0.iter_mut().find(|slot| slot.owner.ptr_eq(&lease))
    }

    pub(super) fn needs_timer(&self, now: Instant) -> bool {
        self.0.len() < MAX_WORKERS && self.answering(now) >= MAX_ANSWERING
    }

    fn slot(&self, root: &Path) -> Option<&Slot> {
        self.0
            .iter()
            .find(|slot| slot.owner.upgrade().is_some_and(|p| p.as_path() == root))
    }

    pub(super) fn activity(&self, root: &Path, now: Instant) -> Activity {
        match self.slot(root) {
            Some(slot) if !slot.cancelled && slot.waiting => Activity::Waiting,
            Some(slot) if !slot.cancelled => {
                if now.saturating_duration_since(slot.last_report) >= SILENT_AFTER {
                    Activity::NotAnswering
                } else {
                    Activity::Working
                }
            }
            _ => Activity::Idle,
        }
    }

    pub(super) fn cancel(&mut self, root: &Path) {
        for slot in &mut self.0 {
            if slot.owner.upgrade().is_some_and(|p| p.as_path() == root) {
                slot.cancelled = true;
            }
        }
    }

    /// Check under the same lock as installing progress or a result. Removing
    /// and re-adding a folder cannot make an earlier job current again.
    pub(super) fn report(&mut self, worker: &Worker, now: Instant) -> bool {
        let Some(slot) = self.lease(worker) else {
            return false;
        };
        if slot.cancelled {
            return false;
        }
        slot.waiting = false;
        slot.last_report = now;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_silent_drive_does_not_stall_a_second() {
        let a = Path::new("one");
        let b = Path::new("two");
        let mut jobs = Workers::default();
        let now = Instant::now();
        let first = jobs.start(a, now).unwrap();
        let second = jobs.start(b, now).unwrap();
        let later = now + SILENT_AFTER;
        assert!(jobs.report(&second, later));
        assert_eq!(jobs.activity(a, later), Activity::NotAnswering);
        assert_eq!(jobs.activity(b, later), Activity::Working);
        assert!(jobs.report(&first, later));
        assert_eq!(jobs.activity(a, later), Activity::Working);
        drop(first);
        assert_eq!(jobs.activity(a, later), Activity::Idle);
    }

    #[test]
    fn four_stalled_scans_keep_their_leases_but_yield_capacity() {
        let mut jobs = Workers::default();
        let now = Instant::now();
        let mut leases = Vec::new();
        for n in 0..4 {
            leases.push(jobs.start(Path::new(&n.to_string()), now).unwrap());
        }
        assert!(matches!(
            jobs.start(Path::new("other"), now),
            Err(Busy::AllWorkers)
        ));
        let later = now + SILENT_AFTER;
        for n in 4..8 {
            leases.push(jobs.start(Path::new(&n.to_string()), later).unwrap());
        }
        assert!(jobs.must_wait(&leases[0], later));
        assert!(!jobs.must_wait(&leases[4], later));
        assert!(matches!(
            jobs.start(Path::new("1"), later),
            Err(Busy::Folder)
        ));
        assert!(matches!(
            jobs.start(Path::new("other"), later + SILENT_AFTER),
            Err(Busy::AllWorkers)
        ));
        leases.pop();
        assert!(!jobs.must_wait(&leases[0], later));
    }

    #[test]
    fn cancelled_work_cannot_publish_or_grow_the_pool_while_blocked() {
        let mut jobs = Workers::default();
        let now = Instant::now();
        let mut blocked = Vec::new();
        for n in 0..MAX_WORKERS {
            let path = PathBuf::from(n.to_string());
            let job = jobs.start(&path, now).unwrap();
            jobs.cancel(&path);
            assert!(!jobs.report(&job, now));
            assert_eq!(jobs.activity(&path, now), Activity::Idle);
            assert!(matches!(jobs.start(&path, now), Err(Busy::Folder)));
            blocked.push(job);
        }
        let other = Path::new("new");
        assert!(matches!(jobs.start(other, now), Err(Busy::AllWorkers)));
        blocked.pop();
        let next = jobs.start(other, now).unwrap();
        assert!(jobs.report(&next, now));
    }
}
