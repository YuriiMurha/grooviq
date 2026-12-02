use super::realtime;
use grooviq_engine::rt_workers::{JobId, Jobs, PoolConfig, Schedule, WorkerPool, WorkerSlot};
use std::num::NonZeroUsize;

struct Payload(u8);

// SAFETY: this fixture's job leaves its immutable payload untouched.
unsafe impl Jobs for Payload {
    fn run(&self, _: JobId, _: WorkerSlot) {}
}

#[test]
fn staged_worker_publication_is_realtime() {
    let config = PoolConfig {
        workers: 0,
        max_jobs: 1,
        max_deps: 0,
        ..PoolConfig::default()
    };
    let schedule = || Schedule::build(1, &[], &config).unwrap();
    let mut pool = WorkerPool::start(config.clone()).unwrap();
    let mut runner = pool
        .take_staged_runner(NonZeroUsize::new(3).unwrap())
        .unwrap();
    let mut foreign_pool = WorkerPool::start(config.clone()).unwrap();
    let _foreign_runner = foreign_pool.take_staged_runner(NonZeroUsize::MIN).unwrap();
    // Give the foreign token a newer epoch so only the pool identity rejects it.
    for _ in 0..2 {
        let token = foreign_pool.stage(schedule(), Payload(0)).unwrap();
        foreign_pool.discard_staged(token).unwrap();
    }

    let older = pool.stage(schedule(), Payload(1)).unwrap();
    let mut current = pool.stage(schedule(), Payload(2)).unwrap();
    let foreign = foreign_pool.stage(schedule(), Payload(3)).unwrap();
    let closed = pool.stage(schedule(), Payload(4)).unwrap();
    let (older_id, current_id, foreign_id, closed_id) =
        (older.id(), current.id(), foreign.id(), closed.id());

    assert!(realtime(|| runner.can_activate(&current)));
    assert!(!realtime(|| runner.can_activate(&foreign)));
    let activated = realtime(|| {
        current.jobs_mut().0 = 5;
        runner.activate(current)
    });
    assert_eq!(activated.unwrap(), current_id);
    assert!(!realtime(|| runner.can_activate(&older)));
    let older = realtime(|| runner.activate(older)).unwrap_err();
    let foreign = realtime(|| runner.activate(foreign)).unwrap_err();
    assert_eq!(older.id(), older_id);
    assert_eq!(foreign.id(), foreign_id);
    assert_eq!(runner.admitted(current_id).unwrap().jobs().0, 5);
    let (_, older) = pool.discard_staged(older).unwrap();
    let (_, foreign) = foreign_pool.discard_staged(foreign).unwrap();
    assert_eq!((older.0, foreign.0), (1, 3));

    assert!(realtime(|| runner.deactivate()));
    assert!(realtime(|| runner.deactivate()));
    assert!(runner.admitted(current_id).is_none());
    let (_, retired) = pool.reclaim(current_id).unwrap();
    assert_eq!(retired.0, 5);
    pool.shutdown();
    assert!(!realtime(|| runner.can_activate(&closed)));
    let closed = realtime(|| runner.activate(closed)).unwrap_err();
    assert_eq!(closed.id(), closed_id);
    assert!(!realtime(|| runner.deactivate()));
    drop(closed);
}
