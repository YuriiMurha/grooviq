use super::realtime;
use grooviq_engine::rt_workers::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, Ordering};
use std::time::{Duration, Instant};

#[derive(Debug)]
#[repr(u8)]
enum WaitEnd {
    Unobserved = 0,
    Signal = 1,
    Deadline = 2,
}

impl WaitEnd {
    fn observed(field: &AtomicU8) -> Self {
        match field.load(Ordering::Relaxed) {
            1 => Self::Signal,
            2 => Self::Deadline,
            _ => Self::Unobserved,
        }
    }
}

#[derive(Default)]
struct Gates {
    worker_entered: AtomicBool,
    release: AtomicBool,
    slots: AtomicU32,
    callback_wait_end: AtomicU8,
    worker_hold_end: AtomicU8,
}

struct Fixture {
    gates: Arc<Gates>,
    force_fault: bool,
}

// SAFETY: accesses only atomics. The bounded delays force specific scheduling paths in tests.
unsafe impl Jobs for Fixture {
    fn run(&self, job: JobId, slot: WorkerSlot) {
        let gates = &self.gates;
        gates.slots.fetch_or(1 << slot, Ordering::Relaxed);
        let start = Instant::now();
        if job == 1 && slot != 0 {
            gates.worker_entered.store(true, Ordering::Release);
            if self.force_fault {
                let end = loop {
                    if gates.release.load(Ordering::Acquire) {
                        break WaitEnd::Signal;
                    }
                    if start.elapsed() >= Duration::from_secs(2) {
                        break WaitEnd::Deadline;
                    }
                    std::hint::spin_loop();
                };
                gates.worker_hold_end.store(end as u8, Ordering::Relaxed);
            }
        }
        if job == 0 {
            let end = loop {
                if gates.worker_entered.load(Ordering::Acquire) {
                    break WaitEnd::Signal;
                }
                if start.elapsed() >= Duration::from_millis(500) {
                    break WaitEnd::Deadline;
                }
                std::hint::spin_loop();
            };
            gates.callback_wait_end.store(end as u8, Ordering::Relaxed);
        }
    }
}

#[test]
fn callback_and_worker_pool_are_realtime_on_first_use_fault_and_recovery() {
    let config = PoolConfig {
        workers: 1,
        test_normal_priority: true,
        test_worker_context: Some(|poll| realtime(poll)),
        ..PoolConfig::default()
    };
    let mut pool = WorkerPool::start(config.clone()).unwrap();
    let mut runner = pool.take_runner().unwrap();
    for (index, force_fault) in [false, true].into_iter().enumerate() {
        let iteration = index + 1;
        let expected = if force_fault {
            "Faulted(job=1)"
        } else {
            "Complete"
        };
        let gates = Arc::new(Gates::default());
        // These observations can be partial while the worker is still running.
        // Signal means worker entry for the callback and release for the worker.
        let context = || {
            format!(
                "iteration={iteration} expected={expected} slots_now={:#04b} worker_entry_seen={} callback_wait_end={:?} worker_hold_end={:?}",
                gates.slots.load(Ordering::Relaxed),
                gates.worker_entered.load(Ordering::Acquire),
                WaitEnd::observed(&gates.callback_wait_end),
                WaitEnd::observed(&gates.worker_hold_end),
            )
        };
        let generation = pool
            .admit(
                Schedule::build(4, &[(2, 1), (3, 2)], &config).unwrap(),
                Fixture {
                    gates: gates.clone(),
                    force_fault,
                },
            )
            .unwrap();
        let mut phase = "pre-block";
        let mut actual = "MissingAdmission";
        let mut reported_job = None;
        // Jobs 1, 2 and 3 in predicate order. None means the check was skipped.
        let mut not_run_paths = [None; 3];
        let mut post_fault_mutable_available = None;
        let received = realtime(|| {
            let Some(mut admitted) = runner.admitted(generation) else {
                return false;
            };
            if admitted.jobs_mut().is_none() {
                actual = "MutableUnavailable";
                return false;
            }
            phase = "outcome";
            match admitted.run_block(Mode::Pool, Duration::from_millis(75)) {
                BlockOutcome::Faulted { job, not_run } => {
                    actual = "Faulted";
                    reported_job = Some(job);
                    job == 1
                        && force_fault
                        && not_run_paths
                            .iter_mut()
                            .zip([1, 2, 3])
                            .all(|(observed, id)| {
                                let refused = not_run.contains(id);
                                *observed = Some(refused);
                                refused
                            })
                        && {
                            phase = "post-fault";
                            let available = admitted.jobs_mut().is_some();
                            post_fault_mutable_available = Some(available);
                            !available
                        }
                }
                BlockOutcome::Complete => {
                    actual = "Complete";
                    !force_fault
                }
                BlockOutcome::Recovered { job } => {
                    actual = "Recovered";
                    reported_job = Some(job);
                    false
                }
                BlockOutcome::Inactive => {
                    actual = "Inactive";
                    false
                }
            }
        });
        gates.release.store(true, Ordering::Release);
        assert!(
            received,
            "phase={phase} actual={actual} reported_job={reported_job:?} not_run_1_2_3={not_run_paths:?} post_fault_mutable_available={post_fault_mutable_available:?} {}",
            context()
        );
        assert_eq!(
            gates.slots.load(Ordering::Relaxed),
            0b11,
            "phase=slots {}",
            context()
        );
        if force_fault {
            let until = Instant::now() + Duration::from_secs(2);
            loop {
                match realtime(|| runner.run_block(generation, Mode::Serial, Duration::ZERO)) {
                    BlockOutcome::Recovered { job: 1 } => break,
                    BlockOutcome::Faulted { job: 1, .. } if Instant::now() < until => {
                        std::thread::yield_now();
                    }
                    actual => panic!(
                        "phase=recovery expected_recovery=Recovered(job=1) actual={actual:?} {}",
                        context()
                    ),
                }
            }
        }
    }
}
