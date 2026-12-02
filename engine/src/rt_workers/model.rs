//! Run the production atomics and mailbox cell with Loom's checked primitives.

use super::*;
use ::loom::cell::UnsafeCell;
use ::loom::{model, thread};

struct Payload {
    input: UnsafeCell<u32>,
    result: UnsafeCell<u32>,
}

// SAFETY: The callback writes input before the offer. Its sole claimant writes result;
// the callback reads that result only after collecting completion with acquire ordering.
unsafe impl Sync for Payload {}
unsafe impl Jobs for Payload {
    fn run(&self, _: JobId, _: WorkerSlot) {
        let input = self.input.with(|value| unsafe { *value });
        self.result.with_mut(|value| unsafe { *value = input });
    }
}

impl Payload {
    fn new() -> Self {
        Self {
            input: UnsafeCell::new(0),
            result: UnsafeCell::new(0),
        }
    }
}

#[test]
fn production_mailbox_publication_claim_and_settlement() {
    model(|| {
        let config = PoolConfig {
            workers: 1,
            max_jobs: 1,
            ..PoolConfig::default()
        };
        let mut pool = WorkerPool::prepare(config.clone()).unwrap();
        let id = pool
            .admit(Schedule::build(1, &[], &config).unwrap(), Payload::new())
            .unwrap();
        let shared = Arc::clone(&pool.shared);
        let worker = thread::spawn(move || poll_worker(&shared.workers[0]));

        let pin = CallbackPin::new(&pool.shared, id).unwrap();
        let admitted = pin.state();
        // SAFETY: one model callback, and no job has been offered.
        let payload = unsafe { &*admitted.jobs.get() };
        payload.input.with_mut(|value| unsafe { *value = 42 });
        let block = unsafe { &mut *admitted.block.get() };
        offer_job(&pool.shared.workers[0], admitted, 0);
        settle_timeout(&pool.shared, &mut [Some(0)], admitted, block);

        if block.late.is_empty() {
            // A canceled job ran inline, or settlement acquired the worker's completion.
            // Read before joining, which would mask a weakened completion store.
            assert_eq!(payload.result.with(|value| unsafe { *value }), 42);
            payload.input.with_mut(|value| unsafe { *value = 43 });
        }
        worker.join().unwrap();
        assert_eq!(admitted.outstanding.load(Ordering::Acquire), 0);
    });
}

#[test]
fn production_callback_pin_excludes_reclamation() {
    model(|| {
        let config = PoolConfig {
            workers: 0,
            max_jobs: 1,
            ..PoolConfig::default()
        };
        let mut pool = WorkerPool::prepare(config.clone()).unwrap();
        let id = pool
            .admit(Schedule::build(1, &[], &config).unwrap(), Payload::new())
            .unwrap();
        // Keep the storage mapped so a mutant reports a Loom race instead of actually
        // freeing bytes under a raw pointer. Only quiescence permits the control write below.
        let retired = Arc::clone(&pool.admitted[&id]);
        let mut callback = pool.take_runner().unwrap();
        let callback = thread::spawn(move || {
            if let Some(mut admitted) = callback.admitted(id) {
                assert!(matches!(
                    admitted.run_block(Mode::Serial, Duration::ZERO),
                    BlockOutcome::Complete
                ));
            }
        });

        pool.admit(Schedule::build(0, &[], &config).unwrap(), Payload::new())
            .unwrap();
        if pool.quiescent(id) {
            let payload = unsafe { &*retired.jobs.get() };
            payload.result.with_mut(|value| unsafe { *value = 99 });
        }
        callback.join().unwrap();
    });
}

#[test]
fn production_level_barrier_acquires_worker_results() {
    model(|| {
        struct Level {
            written: AtomicBool,
            result: UnsafeCell<u32>,
        }

        // SAFETY: only job 1 writes result. The callback reads it after run_level
        // collects job 1's completion. The relaxed flag only arranges the claim.
        unsafe impl Sync for Level {}
        unsafe impl Jobs for Level {
            fn run(&self, job: JobId, _: WorkerSlot) {
                if job == 0 {
                    while !self.written.load(Ordering::Relaxed) {
                        thread::yield_now();
                    }
                } else {
                    self.result.with_mut(|value| unsafe { *value = 42 });
                    self.written.store(true, Ordering::Relaxed);
                }
            }
        }

        let config = PoolConfig {
            workers: 1,
            max_jobs: 2,
            ..PoolConfig::default()
        };
        let mut pool = WorkerPool::prepare(config.clone()).unwrap();
        let id = pool
            .admit(
                Schedule::build(2, &[], &config).unwrap(),
                Level {
                    written: AtomicBool::new(false),
                    result: UnsafeCell::new(0),
                },
            )
            .unwrap();
        let shared = Arc::clone(&pool.shared);
        let worker = thread::spawn(move || {
            while !poll_worker(&shared.workers[0]) {
                thread::yield_now();
            }
        });

        let pin = CallbackPin::new(&pool.shared, id).unwrap();
        let admitted = pin.state();
        // SAFETY: this thread owns the callback pin and is the only block-state accessor.
        let block = unsafe { &mut *admitted.block.get() };
        assert!(run_level(
            &pool.shared,
            &mut [None],
            admitted,
            block,
            &[0, 1],
            Instant::now(),
            Duration::MAX,
        ));
        // Read before joining, which would hide a weakened acquire load.
        let payload = unsafe { &*admitted.jobs.get() };
        assert_eq!(payload.result.with(|value| unsafe { *value }), 42);
        worker.join().unwrap();
    });
}

#[test]
fn production_level_early_cancel_races_worker_claim() {
    struct Level {
        runs: [AtomicUsize; 2],
        slots: [UnsafeCell<Option<WorkerSlot>>; 2],
    }

    // SAFETY: Each job's first entry writes only its own slot result. The callback
    // reads those results after run_level completes the level.
    unsafe impl Sync for Level {}
    unsafe impl Jobs for Level {
        fn run(&self, job: JobId, slot: WorkerSlot) {
            let job = job as usize;
            assert_eq!(
                self.runs[job].fetch_add(1, Ordering::Relaxed),
                0,
                "job {job} ran more than once",
            );
            self.slots[job].with_mut(|value| unsafe { *value = Some(slot) });
        }
    }

    // Coverage spans model executions. This counter is outside Loom and is updated
    // only after the per-execution checks and join, so it cannot order job results.
    let outcomes = Arc::new(std::sync::atomic::AtomicU8::new(0));
    let observed = Arc::clone(&outcomes);
    model(move || {
        let config = PoolConfig {
            workers: 1,
            max_jobs: 2,
            ..PoolConfig::default()
        };
        let mut pool = WorkerPool::prepare(config.clone()).unwrap();
        let id = pool
            .admit(
                Schedule::build(2, &[], &config).unwrap(),
                Level {
                    runs: std::array::from_fn(|_| AtomicUsize::new(0)),
                    slots: std::array::from_fn(|_| UnsafeCell::new(None)),
                },
            )
            .unwrap();
        let shared = Arc::clone(&pool.shared);
        // A poll can claim the offer, miss it, or lose the CAS to early cancellation.
        let worker = thread::spawn(move || poll_worker(&shared.workers[0]));

        let pin = CallbackPin::new(&pool.shared, id).unwrap();
        let admitted = pin.state();
        // SAFETY: The sole callback owns the pin and is the only block-state accessor.
        let block = unsafe { &mut *admitted.block.get() };
        assert!(run_level(
            &pool.shared,
            &mut [None],
            admitted,
            block,
            &[0, 1],
            Instant::now(),
            Duration::MAX,
        ));
        // Collect both results before joining, which would mask a weakened acquire.
        let payload = unsafe { &*admitted.jobs.get() };
        assert_eq!(payload.slots[0].with(|value| unsafe { *value }), Some(0));
        let offered_slot = payload.slots[1].with(|value| unsafe { *value });
        let claimed = worker.join().unwrap();
        assert_eq!(admitted.outstanding.load(Ordering::Acquire), 0);
        let expected_slot = usize::from(claimed);
        assert_eq!(offered_slot, Some(expected_slot));
        observed.fetch_or(1 << expected_slot, Ordering::Relaxed);
    });
    assert_eq!(
        outcomes.load(Ordering::Relaxed),
        0b11,
        "both owners must run"
    );
}

#[test]
fn production_level_reoffer_requires_fresh_completion() {
    model(|| {
        struct Level {
            entered: AtomicBool,
            result: UnsafeCell<u32>,
        }

        // SAFETY: Only job 1 writes result, once per offer. The callback reads it
        // after collecting that offer's completion. The relaxed flag only witnesses entry.
        unsafe impl Sync for Level {}
        unsafe impl Jobs for Level {
            fn run(&self, job: JobId, slot: WorkerSlot) {
                if job == 0 {
                    while !self.entered.load(Ordering::Relaxed) {
                        thread::yield_now();
                    }
                } else {
                    assert_eq!(slot, 1, "job 1 must be claimed by the worker");
                    self.entered.store(true, Ordering::Relaxed);
                    self.result.with_mut(|value| unsafe { *value += 1 });
                }
            }
        }

        let config = PoolConfig {
            workers: 1,
            max_jobs: 2,
            ..PoolConfig::default()
        };
        let mut pool = WorkerPool::prepare(config.clone()).unwrap();
        let id = pool
            .admit(
                Schedule::build(2, &[], &config).unwrap(),
                Level {
                    entered: AtomicBool::new(false),
                    result: UnsafeCell::new(0),
                },
            )
            .unwrap();

        // Complete the first offer before starting the next block. The mailbox
        // is idle, but this generation still holds the first offer's done bit.
        {
            let pin = CallbackPin::new(&pool.shared, id).unwrap();
            let admitted = pin.state();
            let mailbox = &pool.shared.workers[0];
            offer_job(mailbox, admitted, 1);
            assert!(poll_worker(mailbox));
            assert!(mailbox.is_idle());
            assert!(admitted.done[1].load(Ordering::Acquire));
        }

        let mut runner = pool.take_runner().unwrap();
        let mut admitted = runner.admitted(id).unwrap();
        assert_eq!(admitted.jobs().result.with(|value| unsafe { *value }), 1);
        admitted.jobs().entered.store(false, Ordering::Relaxed);

        let shared = Arc::clone(&pool.shared);
        let worker = thread::spawn(move || {
            while !poll_worker(&shared.workers[0]) {
                thread::yield_now();
            }
        });
        assert!(matches!(
            admitted.run_block(Mode::Pool, Duration::MAX),
            BlockOutcome::Complete
        ));
        // While the worker still holds the claim, only the fresh done load
        // can order this read with the worker's write.
        assert_eq!(
            admitted.jobs().result.with(|value| unsafe { *value }),
            2,
            "the second offer must publish a fresh result"
        );
        worker.join().unwrap();
    });
}

#[test]
fn production_idle_acquire_protects_mailbox_reuse_after_swap() {
    model(|| {
        let config = PoolConfig {
            workers: 1,
            max_jobs: 1,
            ..PoolConfig::default()
        };
        let mut pool = WorkerPool::prepare(config.clone()).unwrap();
        let old = pool
            .admit(Schedule::build(1, &[], &config).unwrap(), Payload::new())
            .unwrap();
        {
            let pin = CallbackPin::new(&pool.shared, old).unwrap();
            offer_job(&pool.shared.workers[0], pin.state(), 0);
        }
        let shared = Arc::clone(&pool.shared);
        let worker = thread::spawn(move || {
            assert!(poll_worker(&shared.workers[0]));
            while !poll_worker(&shared.workers[0]) {
                thread::yield_now();
            }
        });

        let new = pool
            .admit(Schedule::build(1, &[], &config).unwrap(), Payload::new())
            .unwrap();
        let pin = CallbackPin::new(&pool.shared, new).unwrap();
        let mailbox = &pool.shared.workers[0];
        // The old generation may still own the slot. There is no read of its done
        // flag: the mailbox's idle handoff alone must order its read before reuse.
        while !mailbox.is_idle() {
            thread::yield_now();
        }
        offer_job(mailbox, pin.state(), 0);
        worker.join().unwrap();
        assert!(pin.state().done[0].load(Ordering::Acquire));
    });
}

fn poll_worker<J: Jobs>(worker: &Worker<J>) -> bool {
    worker.poll(
        1,
        #[cfg(feature = "profiling")]
        None,
    )
}

#[test]
fn production_retirement_excludes_a_held_worker_claim() {
    model(|| {
        struct HeldClaim {
            entered: AtomicBool,
            released: AtomicBool,
        }

        // SAFETY: The job only accesses atomic flags.
        unsafe impl Jobs for HeldClaim {
            fn run(&self, job: JobId, slot: WorkerSlot) {
                assert_eq!((job, slot), (0, 1));
                self.entered.store(true, Ordering::Release);
                while !self.released.load(Ordering::Acquire) {
                    thread::yield_now();
                }
            }
        }

        let config = PoolConfig {
            workers: 1,
            max_jobs: 1,
            ..PoolConfig::default()
        };
        let job = || HeldClaim {
            entered: AtomicBool::new(false),
            released: AtomicBool::new(false),
        };
        let mut pool = WorkerPool::prepare(config.clone()).unwrap();
        let old = pool
            .admit(Schedule::build(1, &[], &config).unwrap(), job())
            .unwrap();
        // Keep the address valid if a regression removes the registry's reference.
        // Immediate publication does not consult the reference count in quiescent().
        let retired = Arc::clone(&pool.admitted[&old]);
        let shared = Arc::clone(&pool.shared);
        let pin = CallbackPin::new(&shared, old).unwrap();
        let admitted = pin.state();
        offer_job(&shared.workers[0], admitted, 0);
        let successor = pool
            .admit(Schedule::build(0, &[], &config).unwrap(), job())
            .unwrap();

        // The real loop acknowledges the successor before polling the old offer.
        let worker_shared = Arc::clone(&shared);
        let worker = thread::spawn(move || worker::work_for_model(&worker_shared, config));
        // SAFETY: The retained generation keeps the atomic job payload alive.
        let payload = unsafe { &*retired.jobs.get() };
        while !payload.entered.load(Ordering::Acquire) {
            thread::yield_now();
        }
        assert_eq!(shared.workers[0].acknowledged(), successor.number);
        // SAFETY: Only this model callback writes the block state.
        let block = unsafe { &mut *admitted.block.get() };
        settle_timeout(&shared, &mut [Some(0)], admitted, block);
        assert_eq!(block.late.as_slice(), [0]);
        drop(pin);

        assert!(shared.callback.load(Ordering::Acquire).is_null());
        assert!(!pool.quiescent(old), "the worker still holds the old claim");
        assert!(pool.reclaim(old).is_none());
        assert!(pool.admitted.contains_key(&old));

        shared.stop.store(true, Ordering::Release);
        payload.released.store(true, Ordering::Release);
        // Quiescence must acquire the worker's completion even before the join.
        if pool.quiescent(old) {
            assert!(
                retired.done[0].load(Ordering::Relaxed),
                "quiescent before the worker published completion"
            );
        }
        worker.join().unwrap();
        drop(retired);

        let (schedule, reclaimed) = pool.reclaim(old).unwrap();
        assert_eq!(schedule.jobs(), 1);
        assert!(reclaimed.entered.into_inner());
        assert!(reclaimed.released.into_inner());
    });
}

#[test]
fn staged_publication_cannot_reopen_after_shutdown() {
    model(|| {
        let config = PoolConfig {
            workers: 0,
            max_jobs: 1,
            ..PoolConfig::default()
        };
        let mut pool = WorkerPool::prepare(config.clone()).unwrap();
        let mut runner = pool
            .take_staged_runner(NonZeroUsize::new(2).unwrap())
            .unwrap();
        let mut stage = || {
            pool.stage(Schedule::build(1, &[], &config).unwrap(), Payload::new())
                .unwrap()
        };
        let racing = stage();
        let later = stage();
        let later_id = later.id();

        let callback = thread::spawn(move || {
            let result = runner.activate(racing);
            (runner, result)
        });
        pool.shutdown();
        let (mut runner, _racing_result) = callback.join().unwrap();
        assert!(runner.shared.active.load(Ordering::Acquire).is_null());
        assert_eq!(runner.activate(later).unwrap_err().id(), later_id);
        assert!(!runner.deactivate());
    });
}

#[test]
fn staged_retirement_hands_callback_writes_to_control() {
    model(|| {
        let config = PoolConfig {
            workers: 0,
            max_jobs: 1,
            ..PoolConfig::default()
        };
        let mut pool = WorkerPool::prepare(config.clone()).unwrap();
        let mut runner = pool
            .take_staged_runner(NonZeroUsize::new(2).unwrap())
            .unwrap();
        let mut stage = || {
            pool.stage(Schedule::build(1, &[], &config).unwrap(), Payload::new())
                .unwrap()
        };
        let old = runner.activate(stage()).unwrap();
        let new = stage();
        let callback = thread::spawn(move || {
            {
                let mut pin = runner.admitted(old).unwrap();
                pin.jobs_mut()
                    .unwrap()
                    .input
                    .with_mut(|value| unsafe { *value = 42 });
                assert!(matches!(
                    pin.run_block(Mode::Serial, Duration::ZERO),
                    BlockOutcome::Complete
                ));
            }
            runner.activate(new).unwrap();
        });
        let reclaimed = if let Some((_, jobs)) = pool.reclaim(old) {
            assert_eq!(jobs.result.with(|value| unsafe { *value }), 42);
            true
        } else {
            false
        };
        callback.join().unwrap();
        if !reclaimed {
            let (_, jobs) = pool.reclaim(old).unwrap();
            assert_eq!(jobs.result.with(|value| unsafe { *value }), 42);
        }
    });
}
