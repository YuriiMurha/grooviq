use super::*;
use std::num::NonZeroUsize;

fn staged_config(workers: usize) -> PoolConfig {
    PoolConfig {
        max_jobs: 2,
        ..config(workers)
    }
}

fn slots(count: usize) -> NonZeroUsize {
    NonZeroUsize::new(count).unwrap()
}

fn jobs() -> GatedJobs {
    GatedJobs {
        calls: Arc::new(std::array::from_fn(|_| AtomicUsize::new(0))),
        gate: None,
    }
}

fn activate(
    runner: &mut BlockRunner<GatedJobs>,
    staged: StagedGeneration<GatedJobs>,
) -> Generation {
    match runner.activate(staged) {
        Ok(id) => id,
        Err(_) => panic!("expected activation"),
    }
}

#[test]
fn stage_preserves_active_jobs_until_exact_acceptance() {
    let config = staged_config(0);
    let schedule = || Schedule::build(1, &[], &config).unwrap();
    let mut pool = WorkerPool::start(config.clone()).unwrap();
    let mut runner = pool.take_staged_runner(slots(3)).unwrap();

    let old = pool.stage(schedule(), jobs()).unwrap();
    let old_id = old.id();
    assert!(runner.admitted(old_id).is_none());
    assert!(pool.reclaim(old_id).is_none());
    assert_eq!(activate(&mut runner, old), old_id);
    assert!(pool.reclaim(old_id).is_none());
    let mut pin = runner.admitted(old_id).unwrap();
    let old_calls = pin.jobs().calls.clone();

    let queued = pool.stage(schedule(), jobs()).unwrap();
    let queued_id = queued.id();
    let next_jobs = jobs();
    let next_calls = next_jobs.calls.clone();
    let next = pool.stage(schedule(), next_jobs).unwrap();
    let next_id = next.id();
    assert!(matches!(
        pin.run_block(Mode::Serial, Duration::ZERO),
        BlockOutcome::Complete
    ));
    assert!(pool.reclaim(old_id).is_none());
    drop(pin);
    assert!(!pool.quiescent(old_id));

    // Simulate a refused graph install returning its unconsumed token to control.
    assert!(runner.admitted(queued_id).is_none());
    assert!(runner.admitted(next_id).is_none());
    drop(queued);
    assert!(pool.reclaim(queued_id).is_some());
    assert!(runner.admitted(old_id).is_some());

    assert_eq!(activate(&mut runner, next), next_id);
    assert!(runner.admitted(old_id).is_none());
    let mut pin = runner.admitted(next_id).unwrap();
    assert!(Arc::ptr_eq(&pin.jobs().calls, &next_calls));
    assert!(matches!(
        pin.run_block(Mode::Serial, Duration::ZERO),
        BlockOutcome::Complete
    ));
    let (_, old_jobs) = pool.reclaim(old_id).unwrap();
    assert!(Arc::ptr_eq(&old_jobs.calls, &old_calls));
    assert_eq!(old_calls[0].load(Ordering::Relaxed), 1);
    assert_eq!(next_calls[0].load(Ordering::Relaxed), 1);
    assert!(pool.reclaim(old_id).is_none());
}

#[test]
fn staged_jobs_receive_old_state_after_the_claim_ends_and_before_activation() {
    let config = staged_config(1);
    let schedule = |count| Schedule::build(count, &[], &config).unwrap();
    let mut pool = WorkerPool::start(config.clone()).unwrap();
    let mut runner = pool.take_staged_runner(slots(2)).unwrap();
    let gate = Arc::new(Gate::traced(Instant::now()));
    let mut old_jobs = jobs();
    old_jobs.gate = Some(gate.clone());
    let old_calls = old_jobs.calls.clone();
    old_calls[0].store(7, Ordering::Relaxed);
    let old_id = activate(&mut runner, pool.stage(schedule(2), old_jobs).unwrap());

    let next_jobs = jobs();
    let next_calls = next_jobs.calls.clone();
    next_calls[0].store(19, Ordering::Relaxed);
    let mut next = pool.stage(schedule(1), next_jobs).unwrap();
    let next_id = next.id();
    assert!(runner.can_activate(&next));
    assert!(runner.admitted(next_id).is_none());

    let mut pin = claim_late_job(&mut runner, old_id, &gate);
    assert!(pin.jobs_mut().is_none());
    assert!(Arc::ptr_eq(&next.jobs_mut().calls, &next_calls));
    assert_eq!(next_calls[0].load(Ordering::Relaxed), 19);
    assert!(pool.reclaim(next_id).is_none());
    drop(pin);
    assert!(runner.admitted(next_id).is_none());

    assert!(runner.can_activate(&next));
    let mut pin = runner.admitted(old_id).unwrap();
    gate.release();
    wait_for_with_trace(
        || pin.pin.state().done[1].load(Ordering::Acquire),
        gate.trace.as_ref(),
    );
    let old = pin.jobs_mut().expect("the worker has released its borrow");
    std::mem::swap(&mut old.calls, &mut next.jobs_mut().calls);
    drop(pin);

    assert!(runner.admitted(next_id).is_none());
    assert!(Arc::ptr_eq(
        &runner.admitted(old_id).unwrap().jobs().calls,
        &next_calls
    ));
    assert_eq!(activate(&mut runner, next), next_id);
    assert!(runner.admitted(old_id).is_none());
    let mut pin = runner.admitted(next_id).unwrap();
    assert!(Arc::ptr_eq(&pin.jobs().calls, &old_calls));
    assert!(matches!(
        pin.run_block(Mode::Serial, Duration::ZERO),
        BlockOutcome::Complete
    ));
    assert_eq!(old_calls[0].load(Ordering::Relaxed), 8);
    assert_eq!(old_calls[1].load(Ordering::Relaxed), 1);
    assert_eq!(next_calls[0].load(Ordering::Relaxed), 19);
}

#[test]
fn foreign_and_old_tokens_return_to_control_without_regressing_publication() {
    let config = staged_config(0);
    let schedule = || Schedule::build(0, &[], &config).unwrap();
    let mut pool = WorkerPool::start(config.clone()).unwrap();
    let mut runner = pool.take_staged_runner(slots(2)).unwrap();
    let mut foreign_pool = WorkerPool::start(config.clone()).unwrap();
    let mut foreign_runner = foreign_pool.take_staged_runner(slots(1)).unwrap();

    let old = pool.stage(schedule(), jobs()).unwrap();
    let old_id = old.id();
    let fresh = pool.stage(schedule(), jobs()).unwrap();
    let foreign = foreign_pool.stage(schedule(), jobs()).unwrap();
    let foreign_id = foreign.id();
    let fresh_id = activate(&mut runner, fresh);

    let foreign = runner.activate(foreign).err().unwrap();
    assert_eq!(foreign.id(), foreign_id);
    let foreign = pool.discard_staged(foreign).err().unwrap();
    assert_eq!(activate(&mut foreign_runner, foreign), foreign_id);
    assert!(
        pool.reclaim(old_id).is_none(),
        "queued token still owns the job state"
    );
    let old = runner.activate(old).err().unwrap();
    assert_eq!(old.id(), old_id);
    assert!(runner.admitted(fresh_id).is_some());
    assert!(runner.deactivate());
    let old = runner.activate(old).err().unwrap();
    assert!(pool.discard_staged(old).is_ok());
    assert!(pool.reclaim(old_id).is_none());
    assert!(runner.admitted(fresh_id).is_none());
}

#[test]
fn staged_mode_is_exclusive_and_capacity_reopens_after_reclaim() {
    let config = staged_config(0);
    let schedule = || Schedule::build(0, &[], &config).unwrap();
    let mut pool = WorkerPool::start(config.clone()).unwrap();
    assert!(pool.stage(schedule(), jobs()).is_err());
    let mut runner = pool.take_staged_runner(slots(1)).unwrap();
    assert!(pool.take_runner().is_none());
    assert!(pool.take_staged_runner(slots(1)).is_none());
    assert!(pool.admit(schedule(), jobs()).is_err());

    let queued = pool.stage(schedule(), jobs()).unwrap();
    assert!(matches!(
        pool.stage(schedule(), jobs()),
        Err(CapacityError::RegistryFull)
    ));
    assert!(pool.discard_staged(queued).is_ok());
    let staged = pool.stage(schedule(), jobs()).unwrap();
    let active = activate(&mut runner, staged);
    assert!(matches!(
        pool.stage(schedule(), jobs()),
        Err(CapacityError::RegistryFull)
    ));
    assert!(runner.deactivate());
    assert!(runner.deactivate());
    assert!(runner.admitted(active).is_none());
    assert!(pool.reclaim(active).is_some());
    let staged = pool.stage(schedule(), jobs()).unwrap();
    let newest = activate(&mut runner, staged);
    assert!(runner.admitted(newest).is_some());

    let mut immediate = WorkerPool::start(config.clone()).unwrap();
    let id = immediate.admit(schedule(), jobs()).unwrap();
    assert!(immediate.take_staged_runner(slots(1)).is_none());
    let mut immediate_runner = immediate.take_runner().unwrap();
    assert!(immediate_runner.admitted(id).is_some());
    assert!(!immediate_runner.deactivate());
}

#[test]
fn deactivated_generation_waits_for_a_late_job_then_can_be_reused() {
    let config = staged_config(1);
    let mut pool = WorkerPool::start(config.clone()).unwrap();
    let mut runner = pool.take_staged_runner(slots(2)).unwrap();
    let gate = Arc::new(Gate::traced(Instant::now()));
    let mut old_jobs = jobs();
    let calls = old_jobs.calls.clone();
    old_jobs.gate = Some(gate.clone());
    let old = pool
        .stage(Schedule::build(2, &[], &config).unwrap(), old_jobs)
        .unwrap();
    let old_id = activate(&mut runner, old);
    let mut pin = claim_late_job(&mut runner, old_id, &gate);
    assert!(pin.jobs_mut().is_none());
    drop(pin);
    assert!(runner.deactivate());
    assert!(pool.reclaim(old_id).is_none());

    let next = pool
        .stage(Schedule::build(1, &[], &config).unwrap(), jobs())
        .unwrap();
    let next_id = activate(&mut runner, next);
    assert!(matches!(
        runner.run_block(next_id, Mode::Serial, Duration::ZERO),
        BlockOutcome::Complete
    ));
    assert!(pool.reclaim(old_id).is_none());
    gate.release();
    wait_for_with_trace(|| pool.quiescent(old_id), gate.trace.as_ref());
    let (_, released) = pool.reclaim(old_id).unwrap();
    assert!(Arc::ptr_eq(&released.calls, &calls));
    assert_eq!(calls[1].load(Ordering::Relaxed), 1);
    assert!(pool.reclaim(old_id).is_none());

    assert!(runner.deactivate());
    wait_for_with_trace(|| pool.quiescent(next_id), gate.trace.as_ref());
    assert!(pool.reclaim(next_id).is_some());
}

#[test]
fn shutdown_waits_for_callback_pin_and_worker_then_rejects_publication() {
    let config = staged_config(1);
    let mut pool = WorkerPool::start(config.clone()).unwrap();
    let mut runner = pool.take_staged_runner(slots(2)).unwrap();
    let gate = Arc::new(Gate::traced(Instant::now()));
    let mut old_jobs = jobs();
    let calls = old_jobs.calls.clone();
    old_jobs.gate = Some(gate.clone());
    let old = pool
        .stage(Schedule::build(2, &[], &config).unwrap(), old_jobs)
        .unwrap();
    let old_id = activate(&mut runner, old);
    let next_jobs = jobs();
    let next_calls = next_jobs.calls.clone();
    let mut next = pool
        .stage(Schedule::build(1, &[], &config).unwrap(), next_jobs)
        .unwrap();
    let unpublished_jobs = next.jobs_mut();
    let shared = pool.shared.clone();
    let pin = claim_late_job(&mut runner, old_id, &gate);

    thread::scope(|scope| {
        let shutdown = scope.spawn(move || pool.shutdown());
        wait_for(|| shared.active.load(Ordering::Acquire).is_null());
        assert!(Arc::ptr_eq(&pin.jobs().calls, &calls));
        assert!(!shared.stop.load(Ordering::Acquire));
        drop(pin);
        wait_for(|| shared.stop.load(Ordering::Acquire));
        assert_eq!(
            Arc::strong_count(&calls),
            2,
            "the worker still owns a claim"
        );
        gate.release();
        shutdown.join().unwrap();
    });
    assert_eq!(Arc::strong_count(&calls), 1);
    assert_eq!(calls[1].load(Ordering::Relaxed), 1);
    unpublished_jobs.calls[0].store(23, Ordering::Relaxed);
    let next_id = next.id();
    assert!(!runner.can_activate(&next));
    let mut refused = runner.activate(next).unwrap_err();
    assert_eq!(refused.id(), next_id);
    assert!(Arc::ptr_eq(&refused.jobs_mut().calls, &next_calls));
    assert_eq!(next_calls[0].load(Ordering::Relaxed), 23);
    assert!(runner.admitted(next_id).is_none());
    assert!(!runner.deactivate());
}

fn claim_late_job<'a>(
    runner: &'a mut BlockRunner<GatedJobs>,
    id: Generation,
    gate: &Gate,
) -> Admitted<'a, GatedJobs> {
    // Offer directly so the test schedules the claim by its gate, without relying
    // on a deadline for the worker to see a fresh offer on a contended host.
    let pin = runner.admitted(id).unwrap();
    let shared = pin.pin.shared;
    let generation = pin.pin.state();
    offer_job(&shared.workers[0], generation, 1);
    gate.wait();
    // SAFETY: this pin holds the only callback access to block scratch.
    let block = unsafe { &mut *generation.block.get() };
    block.progress.fill(Progress::Done);
    settle_timeout(shared, &mut [Some(1)], generation, block);
    pin
}
