use super::realtime;
use grooviq_engine::rt_workers::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicU64, Ordering};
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
    // Observed microseconds are offset by one so zero means unobserved.
    worker_entry_us: AtomicU64,
    callback_wait_us: AtomicU64,
}

struct Fixture {
    gates: Arc<Gates>,
    origin: Instant,
    force_fault: bool,
}

// SAFETY: accesses only atomics. The bounded delays force specific scheduling paths in tests.
unsafe impl Jobs for Fixture {
    fn run(&self, job: JobId, slot: WorkerSlot) {
        let gates = &self.gates;
        gates.slots.fetch_or(1 << slot, Ordering::Relaxed);
        let start = Instant::now();
        if job == 1 && slot != 0 {
            let since_origin = start.duration_since(self.origin);
            gates
                .worker_entry_us
                .store(since_origin.as_micros() as u64 + 1, Ordering::Relaxed);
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
            gates
                .callback_wait_us
                .store(start.elapsed().as_micros() as u64 + 1, Ordering::Relaxed);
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
        let origin = Instant::now();
        let generation = pool
            .admit(
                Schedule::build(4, &[(2, 1), (3, 2)], &config).unwrap(),
                Fixture {
                    gates: gates.clone(),
                    origin,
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
        let block_started = Instant::now();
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
        let block_elapsed = block_started.elapsed();
        gates.release.store(true, Ordering::Release);
        // Worker observations can still be partial. Only the forced-fault
        // iteration runs a hold. Worker entry uses the same origin as block start.
        let context = || {
            format!(
                "iteration={iteration} expected={expected} slots_now={:#04b} worker_entry_seen={} block_started_us={} block_elapsed_us={} worker_entry_us={:?} callback_wait_us={:?} callback_wait_end={:?} worker_hold_end={:?}",
                gates.slots.load(Ordering::Relaxed),
                gates.worker_entered.load(Ordering::Acquire),
                block_started.duration_since(origin).as_micros(),
                block_elapsed.as_micros(),
                gates.worker_entry_us.load(Ordering::Relaxed).checked_sub(1),
                gates
                    .callback_wait_us
                    .load(Ordering::Relaxed)
                    .checked_sub(1),
                WaitEnd::observed(&gates.callback_wait_end),
                force_fault.then(|| WaitEnd::observed(&gates.worker_hold_end)),
            )
        };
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
