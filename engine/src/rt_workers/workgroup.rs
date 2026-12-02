//! Device membership changes requested by the parked output control path.

use super::WorkgroupStatus;
use std::io;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// A retained output workgroup and the recommendation queried for it.
#[doc(hidden)]
#[derive(Clone)]
pub struct AudioWorkgroup(Arc<Group>);

struct Group {
    recommended_workers: usize,
    join: Box<dyn Fn() -> io::Result<Membership> + Send + Sync>,
}

impl AudioWorkgroup {
    pub(crate) fn new(
        recommended_workers: usize,
        join: impl Fn() -> io::Result<Membership> + Send + Sync + 'static,
    ) -> Self {
        Self(Arc::new(Group {
            recommended_workers,
            join: Box::new(join),
        }))
    }
}

/// The leave operation stays on the thread that joined.
pub(crate) struct Membership(Option<Box<dyn FnOnce()>>);

impl Membership {
    pub(crate) fn new(leave: impl FnOnce() + 'static) -> Self {
        Self(Some(Box::new(leave)))
    }
}

impl Drop for Membership {
    fn drop(&mut self) {
        if let Some(leave) = self.0.take() {
            leave();
        }
    }
}

pub(super) struct WorkgroupState {
    workers: u16,
    request: Mutex<Request>,
    epoch: AtomicU64,
    status: AtomicU64,
}

#[derive(Default)]
struct Request {
    epoch: u64,
    group: Option<AudioWorkgroup>,
    limit: u16,
    remaining: u16,
    joined: u16,
    failures: u16,
    error: Option<io::Error>,
}

impl WorkgroupState {
    pub(super) fn new(workers: u16) -> Self {
        Self {
            workers,
            request: Mutex::new(Request::default()),
            epoch: AtomicU64::new(0),
            status: AtomicU64::new(
                WorkgroupStatus {
                    active_workers: workers,
                    ..WorkgroupStatus::default()
                }
                .encode(),
            ),
        }
    }

    pub(super) fn set(&self, group: Option<AudioWorkgroup>) {
        let mut request = self.request.lock().unwrap();
        match (&request.group, &group) {
            (None, None) => return,
            (Some(old), Some(new)) if Arc::ptr_eq(&old.0, &new.0) => return,
            _ => {}
        }
        let limit = group.as_ref().map_or(self.workers, |group| {
            usize::from(self.workers).min(group.0.recommended_workers) as u16
        });
        *request = Request {
            epoch: request.epoch.wrapping_add(1),
            group,
            limit,
            remaining: self.workers,
            ..Request::default()
        };
        // The output slot is parked. Disable new offers before publishing the new target.
        self.publish(&request);
        self.epoch.store(request.epoch, Ordering::Release);
    }

    pub(super) fn status(&self) -> WorkgroupStatus {
        WorkgroupStatus::decode(self.status.load(Ordering::Acquire))
    }

    pub(super) fn take_error(&self) -> Option<io::Error> {
        self.request.lock().unwrap().error.take()
    }

    fn acknowledge(&self, epoch: u64, joined: bool, error: Option<io::Error>) {
        let mut request = self.request.lock().unwrap();
        if request.epoch != epoch {
            return;
        }
        request.remaining -= 1;
        request.joined += u16::from(joined);
        request.failures += u16::from(error.is_some());
        if request.error.is_none() {
            request.error = error;
        }
        self.publish(&request);
    }

    fn publish(&self, request: &Request) {
        let ready = request.remaining == 0;
        self.status.store(
            WorkgroupStatus {
                selected: request.group.is_some(),
                pending: !ready,
                active_workers: if ready { request.limit } else { 0 },
                joined_workers: request.joined,
                join_failures: request.failures,
            }
            .encode(),
            Ordering::Release,
        );
    }
}

#[derive(Default)]
pub(super) struct WorkerMembership {
    epoch: u64,
    joined: Option<Membership>,
}

impl WorkerMembership {
    pub(super) fn refresh(&mut self, workgroup: &WorkgroupState, index: usize) {
        if self.epoch == workgroup.epoch.load(Ordering::Acquire) {
            return;
        }
        let (epoch, target) = {
            let request = workgroup.request.lock().unwrap();
            let target = request
                .group
                .as_ref()
                .filter(|_| index < usize::from(request.limit));
            (request.epoch, target.cloned())
        };
        self.joined = None;
        let result = target.map(|group| (group.0.join)()).transpose();
        let error = match result {
            Ok(joined) => {
                self.joined = joined;
                None
            }
            Err(error) => Some(error),
        };
        self.epoch = epoch;
        workgroup.acknowledge(epoch, self.joined.is_some(), error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rt_workers::{
        BlockOutcome, JobId, Jobs, Mode, PoolConfig, Schedule, Shared, WorkerPool, WorkerSlot,
    };
    use std::sync::Weak;
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    use std::time::Duration;

    #[derive(Clone, Default)]
    struct Counts {
        joins: Arc<AtomicUsize>,
        leaves: Arc<AtomicUsize>,
    }

    impl Counts {
        fn group(&self, recommended_workers: usize) -> AudioWorkgroup {
            let counts = self.clone();
            AudioWorkgroup::new(recommended_workers, move || {
                counts.joins.fetch_add(1, Ordering::Relaxed);
                let leaves = Arc::clone(&counts.leaves);
                Ok(Membership::new(move || {
                    leaves.fetch_add(1, Ordering::Relaxed);
                }))
            })
        }

        fn counts(&self) -> (usize, usize) {
            (
                self.joins.load(Ordering::Relaxed),
                self.leaves.load(Ordering::Relaxed),
            )
        }
    }

    #[test]
    fn changes_groups_and_clamps_workers_until_all_acknowledge() {
        // Two workers were admitted by the CPU-minus-one limit.
        let state = WorkgroupState::new(2);
        let mut first = WorkerMembership::default();
        let mut second = WorkerMembership::default();
        let a = Counts::default();
        let b = Counts::default();
        assert_eq!(state.status().active_workers, 2);

        state.set(Some(a.group(1)));
        assert_eq!(state.status().active_workers, 0);
        assert!(state.status().pending);
        first.refresh(&state, 0);
        assert_eq!(state.status().active_workers, 0);
        second.refresh(&state, 1);
        assert_eq!(state.status().active_workers, 1);
        assert_eq!(state.status().joined_workers, 1);
        assert_eq!(a.counts(), (1, 0));

        state.set(Some(b.group(8)));
        assert_eq!(state.status().active_workers, 0);
        second.refresh(&state, 1);
        first.refresh(&state, 0);
        assert_eq!(a.counts(), (1, 1));
        assert_eq!(b.counts(), (2, 0));
        assert_eq!(state.status().active_workers, 2);
        assert_eq!(state.status().joined_workers, 2);

        state.set(Some(a.group(0)));
        first.refresh(&state, 0);
        second.refresh(&state, 1);
        assert_eq!(b.counts(), (2, 2));
        assert_eq!(a.counts(), (1, 1));
        assert!(!state.status().pending);
        assert_eq!(state.status().active_workers, 0);

        state.set(None);
        first.refresh(&state, 0);
        second.refresh(&state, 1);
        assert_eq!(b.counts(), (2, 2));
        assert_eq!(state.status().active_workers, 2);
        assert!(!state.status().selected);
    }

    #[test]
    fn join_failure_is_visible_and_unjoined_work_can_resume() {
        let state = WorkgroupState::new(1);
        let mut worker = WorkerMembership::default();
        state.set(Some(AudioWorkgroup::new(1, || {
            Err(io::Error::other("join failure"))
        })));
        worker.refresh(&state, 0);
        assert!(!state.status().pending);
        assert_eq!(state.status().active_workers, 1);
        assert_eq!(state.status().joined_workers, 0);
        assert_eq!(state.status().join_failures, 1);
        assert_eq!(state.take_error().unwrap().to_string(), "join failure");
        assert!(state.take_error().is_none());
    }

    #[test]
    fn switching_directly_between_groups_leaves_before_joining() {
        let state = WorkgroupState::new(1);
        let mut worker = WorkerMembership::default();
        let member = Arc::new(AtomicBool::new(false));
        let group = || {
            let member = Arc::clone(&member);
            AudioWorkgroup::new(1, move || {
                if member.swap(true, Ordering::Relaxed) {
                    return Err(io::Error::other("worker already joined a workgroup"));
                }
                let member = Arc::clone(&member);
                Ok(Membership::new(move || {
                    assert!(member.swap(false, Ordering::Relaxed));
                }))
            })
        };

        for target in [group(), group()] {
            state.set(Some(target));
            worker.refresh(&state, 0);
            assert!(!state.status().pending);
            assert_eq!(state.status().joined_workers, 1);
            assert_eq!(state.status().join_failures, 0);
            assert!(member.load(Ordering::Relaxed));
        }
        drop(worker);
        assert!(!member.load(Ordering::Relaxed));
    }

    #[test]
    fn pending_membership_and_clamp_limit_actual_mailbox_offers() {
        struct Observe {
            shared: Weak<Shared<Observe>>,
            expected_offers: AtomicUsize,
        }

        // SAFETY: This fixture has no running workers. Its state is read only
        // by the single callback, and each slot inspected belongs to this pool.
        unsafe impl Jobs for Observe {
            fn run(&self, job: JobId, slot: WorkerSlot) {
                assert_eq!(slot, 0);
                if job == 0 {
                    let shared = self.shared.upgrade().unwrap();
                    let offers = shared
                        .workers
                        .iter()
                        .filter(|worker| !worker.is_idle())
                        .count();
                    assert_eq!(offers, self.expected_offers.load(Ordering::Relaxed));
                }
            }
        }

        let config = PoolConfig {
            workers: 2,
            max_jobs: 3,
            ..PoolConfig::default()
        };
        let mut pool = WorkerPool::<Observe>::prepare(config.clone()).unwrap();
        let shared = Arc::clone(&pool.shared);
        let state = shared
            .output_workgroup
            .get_or_init(|| WorkgroupState::new(2));
        let generation = pool
            .admit(
                Schedule::build(3, &[], &config).unwrap(),
                Observe {
                    shared: Arc::downgrade(&shared),
                    expected_offers: AtomicUsize::new(0),
                },
            )
            .unwrap();
        let mut runner = pool.take_runner().unwrap();
        let mut first = WorkerMembership::default();
        let mut second = WorkerMembership::default();
        let group = Counts::default();
        for limit in [1, 8] {
            state.set(Some(group.group(limit)));
            let mut admitted = runner.admitted(generation).unwrap();
            admitted.jobs().expected_offers.store(0, Ordering::Relaxed);
            assert!(matches!(
                admitted.run_block(Mode::Pool, Duration::MAX),
                BlockOutcome::Complete
            ));
            first.refresh(state, 0);
            second.refresh(state, 1);
            admitted
                .jobs()
                .expected_offers
                .store(limit.min(2), Ordering::Relaxed);
            assert!(matches!(
                admitted.run_block(Mode::Pool, Duration::MAX),
                BlockOutcome::Complete
            ));
        }
    }

    #[test]
    fn superseded_join_cannot_enable_offers_for_a_new_group() {
        let state = Arc::new(WorkgroupState::new(1));
        let mut worker = WorkerMembership::default();
        let next = Counts::default();
        let next_group = next.group(1);
        let weak = Arc::downgrade(&state);
        state.set(Some(AudioWorkgroup::new(1, move || {
            weak.upgrade().unwrap().set(Some(next_group.clone()));
            Ok(Membership::new(|| {}))
        })));

        worker.refresh(&state, 0);
        assert!(state.status().pending);
        assert_eq!(state.status().active_workers, 0);
        assert_eq!(state.status().joined_workers, 0);
        worker.refresh(&state, 0);
        assert!(!state.status().pending);
        assert_eq!(state.status().active_workers, 1);
        assert_eq!(next.counts(), (1, 0));
    }
}
