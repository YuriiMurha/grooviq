//! One processor writer at a time, one serialized control reader. The reader claims
//! the publication it copied, never individual channels. All payload fields are atomic.
//! Restart and drop can clear from the control thread after the processor handoff.
use crate::BLOCK;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};

const WRITING: u64 = 1;
const TAKEN: u64 = 2;

#[derive(Debug, Default)]
pub(crate) struct MeterInterval {
    stamp: AtomicU64,
    lease: AtomicU64,
    start: AtomicU64,
    end: AtomicU64,
}

impl MeterInterval {
    /// The exchange orders a racing claim before this block or makes it fail.
    /// No waiting or retrying on the audio thread.
    pub(crate) fn publish(&self, lease: u64, end: u64, limit: u64, write: impl FnOnce(bool)) {
        let previous = self.stamp.swap(WRITING, SeqCst);
        let start = end.saturating_sub(BLOCK as u64);
        let fold = previous & TAKEN == 0
            && lease != 0
            && self.lease.load(SeqCst) == lease
            && self.end.load(SeqCst) == start
            && end.saturating_sub(self.start.load(SeqCst)) <= limit;
        if !fold {
            self.start.store(start, SeqCst);
        }
        write(fold);
        self.lease.store(lease, SeqCst);
        self.end.store(end, SeqCst);
        self.stamp
            .store((previous & !TAKEN).wrapping_add(4), SeqCst);
    }

    pub(crate) fn clear(&self) {
        self.publish(0, 0, 0, |_| {});
    }

    /// A duplicate read before the next block returns the identical stamped
    /// result. It cannot consume a newer interval or extend the old one.
    pub(crate) fn read<T>(&self, lease: u64, mut copy: impl FnMut(u64) -> Option<T>) -> Option<T> {
        if lease == 0 {
            return None;
        }
        for _ in 0..3 {
            let stamp = self.stamp.load(SeqCst);
            if stamp == WRITING || self.lease.load(SeqCst) != lease {
                continue;
            }
            if let Some(value) = copy(self.end.load(SeqCst))
                && self
                    .stamp
                    .compare_exchange(stamp, stamp | TAKEN, SeqCst, SeqCst)
                    .is_ok()
            {
                return Some(value);
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn meter_interval_retries_a_racing_copy_without_claiming_the_new_block() {
        let slot = MeterInterval::default();
        slot.publish(1, 64, 512, |fold| assert!(!fold));
        let mut copies = 0;
        let result = slot.read(1, |end| {
            copies += 1;
            if copies < 3 {
                slot.publish(1, end + 64, 512, |fold| assert!(fold));
            }
            Some(end)
        });
        assert_eq!((copies, result), (3, Some(192)));
        slot.publish(1, 256, 512, |fold| assert!(!fold));
        assert_eq!(slot.read(2, Some), None);
        let mut collisions = 0;
        let missed = slot.read(1, |end| {
            collisions += 1;
            slot.publish(1, end + 64, 512, |fold| assert!(fold));
            Some(end)
        });
        assert_eq!((collisions, missed), (3, None));
        slot.publish(1, 512, 512, |fold| assert!(fold));
        assert_eq!(slot.read(1, Some), Some(512));
    }

    #[test]
    fn meter_interval_restarts_after_a_gap_in_the_same_lease() {
        let slot = MeterInterval::default();
        slot.publish(1, 64, 512, |fold| assert!(!fold));
        slot.publish(1, 192, 512, |fold| assert!(!fold));
    }

    #[test]
    fn meter_interval_never_folds_past_a_lease_even_if_renewals_keep_racing() {
        let slot = MeterInterval::default();
        for i in 1..=375 {
            slot.publish(1, i * 64, 24_000, |fold| assert_eq!(fold, i != 1));
        }
        slot.publish(1, 24_064, 24_000, |fold| assert!(!fold));
        slot.publish(1, 24_128, 24_000, |fold| assert!(fold));
        slot.publish(2, 24_192, 24_000, |fold| assert!(!fold));
        assert_eq!(slot.read(1, Some), None);
        assert_eq!(slot.read(2, Some), Some(24_192));
        slot.clear();
        assert_eq!(slot.read(2, Some), None);
    }
}
