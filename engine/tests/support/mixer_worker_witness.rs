use std::fmt;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

pub const RENDEZVOUS_TIMEOUT: Duration = Duration::from_secs(5);

pub struct Witness {
    before_chunk: AtomicUsize,
    claims: AtomicUsize,
    settled: AtomicUsize,
}

impl Witness {
    pub const fn new() -> Self {
        Self {
            before_chunk: AtomicUsize::new(0),
            claims: AtomicUsize::new(0),
            settled: AtomicUsize::new(0),
        }
    }

    pub fn claims(&self) -> usize {
        self.claims.load(Ordering::Acquire)
    }

    pub fn poll(&self, poll: &mut dyn FnMut() -> bool) -> bool {
        let worked = poll();
        if worked {
            // A successful poll returns after publishing IDLE, which can lag
            // the job result the callback collected in the previous block.
            self.settled.store(self.claims(), Ordering::Release);
        }
        worked
    }

    pub fn before_chunk(&self, case: fmt::Arguments<'_>, timeout: Duration) {
        let entry = self.claims();
        let start = Instant::now();
        while self.settled.load(Ordering::Acquire) < entry {
            assert!(
                start.elapsed() < timeout,
                "worker readiness before {case}: previous entry {entry} has not settled"
            );
            std::thread::yield_now();
        }
        self.before_chunk.store(entry, Ordering::Release);
    }

    pub fn job(&self, job: usize, slot: usize) {
        if slot != 0 {
            self.claims.fetch_add(1, Ordering::Release);
        } else if job == 0 {
            let before = self.before_chunk.load(Ordering::Acquire);
            let start = Instant::now();
            while self.claims() == before {
                assert!(
                    start.elapsed() < RENDEZVOUS_TIMEOUT,
                    "worker rendezvous: no new entry after the mailbox settled entry {before}"
                );
                std::hint::spin_loop();
            }
        }
    }
}
