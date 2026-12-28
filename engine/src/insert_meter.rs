//! One serialized controller selects the insert and claims published peak intervals.
//! The processor remains the only writer of the payload.

use crate::meter_interval::MeterInterval;
use crate::mixer::{InsertId, MixerTrackId};
use crate::mixer_meter::MeterGraph;
use std::num::NonZeroU64;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InsertMeterTarget {
    pub track: MixerTrackId,
    pub insert: InsertId,
}

/// Independent channel maxima since the last completed read, over at most
/// half a second of rendered audio. Input alignment precedes accumulation.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct InsertMeter {
    pub target: InsertMeterTarget,
    /// The installed mix revision.
    pub mix_revision: u64,
    /// End of the last block in the interval on the engine's sample clock.
    pub frames: u64,
    /// Linear stereo peaks of the aligned main input.
    pub before: [f32; 2],
    /// Linear stereo peaks of the effective output, including any bypass blend.
    pub after: [f32; 2],
}

#[derive(Debug, Default)]
pub(crate) struct InsertMeterShared {
    stamp: AtomicU64,
    token: AtomicU64,
    until: AtomicU64,
    lease_frames: AtomicU64,
    revision: AtomicU64,
    epoch: AtomicU64,
    track: AtomicU64,
    insert: AtomicU64,
    result: ResultSlot,
}

impl InsertMeterShared {
    pub(crate) fn poll(
        &self,
        target: InsertMeterTarget,
        token: NonZeroU64,
        graph: MeterGraph,
        clock: u64,
        lease_frames: u64,
    ) -> Option<InsertMeter> {
        let prior = self.token.load(SeqCst);
        let until = self.until.load(SeqCst);
        if token.get() < prior || (token.get() == prior && (until == 0 || self.target() != target))
        {
            return None;
        }
        let deadline = clock.saturating_add(lease_frames);
        if token.get() == prior && clock < until && self.matches(graph) {
            // Ordinary renewal keeps the stamp of completed and in-flight captures.
            self.until.store(deadline, SeqCst);
            return self.result.read(self.stamp.load(SeqCst), graph, target);
        }

        let stamp = begin_write(&self.stamp);
        self.token.store(token.get(), SeqCst);
        self.lease_frames.store(lease_frames, SeqCst);
        self.track.store(target.track.0, SeqCst);
        self.insert.store(target.insert.0, SeqCst);
        self.revision.store(graph.revision, SeqCst);
        self.epoch.store(graph.epoch, SeqCst);
        self.until.store(deadline, SeqCst);
        self.stamp.store(stamp, SeqCst);
        None
    }

    pub(crate) fn cancel(&self, target: InsertMeterTarget, token: NonZeroU64) {
        if self.token.load(SeqCst) == token.get()
            && self.target() == target
            && self.until.load(SeqCst) != 0
        {
            let stamp = begin_write(&self.stamp);
            self.until.store(0, SeqCst);
            self.stamp.store(stamp, SeqCst);
        }
    }

    fn matches(&self, graph: MeterGraph) -> bool {
        self.revision.load(SeqCst) == graph.revision && self.epoch.load(SeqCst) == graph.epoch
    }

    fn target(&self) -> InsertMeterTarget {
        InsertMeterTarget {
            track: MixerTrackId(self.track.load(SeqCst)),
            insert: InsertId(self.insert.load(SeqCst)),
        }
    }

    pub(crate) fn selected(
        &self,
        graph: MeterGraph,
        start: u64,
    ) -> Option<(u64, InsertMeterTarget)> {
        let stamp = self.stamp.load(SeqCst);
        if stamp == 0
            || !stamp.is_multiple_of(2)
            || start >= self.until.load(SeqCst)
            || !self.matches(graph)
        {
            return None;
        }
        let target = self.target();
        (self.stamp.load(SeqCst) == stamp).then_some((stamp, target))
    }

    pub(crate) fn publish(&self, selection: u64, frames: u64, peaks: Option<InsertPeaks>) {
        let Some(peaks) = peaks else {
            self.clear();
            return;
        };
        let result = &self.result;
        result
            .interval
            .publish(selection, frames, self.lease_frames.load(SeqCst), |fold| {
                for (slot, mut pair) in
                    [(&result.before, peaks.before), (&result.after, peaks.after)]
                {
                    if fold {
                        let previous = unpack(slot.load(SeqCst));
                        pair[0] = pair[0].max(previous[0]);
                        pair[1] = pair[1].max(previous[1]);
                    }
                    slot.store(pack(pair), SeqCst);
                }
            });
    }

    pub(crate) fn clear(&self) {
        self.result.interval.clear();
    }
}

fn begin_write(stamp: &AtomicU64) -> u64 {
    let odd = stamp.load(SeqCst).wrapping_add(1);
    stamp.store(odd, SeqCst);
    odd.wrapping_add(1)
}

#[derive(Debug, Default)]
struct ResultSlot {
    interval: MeterInterval,
    before: AtomicU64,
    after: AtomicU64,
}

impl ResultSlot {
    fn read(
        &self,
        selection: u64,
        graph: MeterGraph,
        target: InsertMeterTarget,
    ) -> Option<InsertMeter> {
        self.interval.read(selection, |frames| {
            Some(InsertMeter {
                target,
                mix_revision: graph.revision,
                frames,
                before: unpack(self.before.load(SeqCst)),
                after: unpack(self.after.load(SeqCst)),
            })
        })
    }
}

fn pack([left, right]: [f32; 2]) -> u64 {
    u64::from(left.to_bits()) | (u64::from(right.to_bits()) << 32)
}

fn unpack(bits: u64) -> [f32; 2] {
    [
        f32::from_bits(bits as u32),
        f32::from_bits((bits >> 32) as u32),
    ]
}

pub(crate) struct InsertCapture {
    pub(crate) target: InsertMeterTarget,
    pub(crate) peaks: Option<InsertPeaks>,
}

pub(crate) struct InsertPeaks {
    pub(crate) before: [f32; 2],
    pub(crate) after: [f32; 2],
}

pub(crate) fn stereo_peaks(left: &[f32], right: &[f32]) -> Option<[f32; 2]> {
    let mut peak = [0.0f32; 2];
    for (&l, &r) in left.iter().zip(right) {
        #[cfg(test)]
        SAMPLE_READS.with(|reads| reads.set(reads.get() + 2));
        if !l.is_finite() || !r.is_finite() {
            return None;
        }
        peak[0] = peak[0].max(l.abs());
        peak[1] = peak[1].max(r.abs());
    }
    Some(peak)
}

#[cfg(test)]
thread_local! {
    pub(crate) static SAMPLE_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn insert_meter_keeps_four_independent_maxima_until_the_read() {
        let shared = InsertMeterShared::default();
        let graph = MeterGraph {
            revision: 1,
            epoch: 2,
        };
        let target = InsertMeterTarget {
            track: MixerTrackId(3),
            insert: InsertId(4),
        };
        let poll = |frame| shared.poll(target, NonZeroU64::MIN, graph, frame, 24_000);
        assert!(poll(0).is_none());
        let (lease, _) = shared.selected(graph, 0).unwrap();
        let push =
            |end, before, after| shared.publish(lease, end, Some(InsertPeaks { before, after }));
        push(64, [0.8, 0.1], [0.0, 0.2]);
        push(128, [0.3, 0.7], [0.1, 0.0]);
        push(192, [0.0; 2], [0.9, 0.1]);
        push(256, [0.0; 2], [0.1, 0.6]);
        push(320, [0.0; 2], [0.0; 2]);
        let meter = poll(320).unwrap();
        assert_eq!(meter.frames, 320);
        assert_eq!(meter.before, [0.8, 0.7]);
        assert_eq!(meter.after, [0.9, 0.6]);
        assert_eq!(poll(320), Some(meter));
        push(384, [0.0; 2], [0.0; 2]);
        let quiet = poll(384).unwrap();
        assert_eq!((quiet.before, quiet.after), ([0.0; 2], [0.0; 2]));
        push(448, [1.0; 2], [1.0; 2]);
        shared.publish(lease, 512, None);
        assert!(poll(512).is_none());
        push(576, [0.0; 2], [0.0; 2]);
        assert_eq!(poll(576).unwrap().before, [0.0; 2]);
    }

    #[test]
    fn insert_meter_bounds_unread_peaks_even_before_the_reader_sees_expiry() {
        let graph = MeterGraph {
            revision: 1,
            epoch: 2,
        };
        let target = InsertMeterTarget {
            track: MixerTrackId(3),
            insert: InsertId(4),
        };
        // Hold the selection fixed to exercise the publication bound independently
        // of the request deadline and the reader's clock.
        let hit = [0.8, 0.6];
        for (frames, expected) in [(256, hit), (320, [0.0; 2])] {
            let shared = InsertMeterShared::default();
            let poll = |clock| shared.poll(target, NonZeroU64::MIN, graph, clock, 256);
            assert!(poll(0).is_none());
            let (lease, _) = shared.selected(graph, 0).unwrap();
            for end in (64..=frames).step_by(64) {
                let peak = if end == 64 { hit } else { [0.0; 2] };
                shared.publish(
                    lease,
                    end,
                    Some(InsertPeaks {
                        before: peak,
                        after: peak,
                    }),
                );
            }
            let meter = poll(200).unwrap();
            assert_eq!(meter.frames, frames);
            assert_eq!((meter.before, meter.after), (expected, expected));
        }
    }

    #[test]
    fn insert_meter_expired_lease_drops_unread_peaks() {
        let shared = InsertMeterShared::default();
        let graph = MeterGraph {
            revision: 1,
            epoch: 2,
        };
        let target = InsertMeterTarget {
            track: MixerTrackId(3),
            insert: InsertId(4),
        };
        let poll = |frame| shared.poll(target, NonZeroU64::MIN, graph, frame, 24_000);
        assert!(poll(0).is_none());
        let (old, _) = shared.selected(graph, 0).unwrap();
        shared.publish(
            old,
            64,
            Some(InsertPeaks {
                before: [1.0; 2],
                after: [2.0; 2],
            }),
        );
        assert!(poll(24_000).is_none());
        let (new, _) = shared.selected(graph, 24_000).unwrap();
        assert_ne!(old, new);
        shared.publish(
            new,
            24_064,
            Some(InsertPeaks {
                before: [0.0; 2],
                after: [0.0; 2],
            }),
        );
        let meter = poll(24_064).unwrap();
        assert_eq!((meter.before, meter.after), ([0.0; 2], [0.0; 2]));
    }

    #[test]
    fn late_publication_and_contended_snapshots_fail_closed() {
        let shared = InsertMeterShared::default();
        let graph = MeterGraph {
            revision: 4,
            epoch: 3,
        };
        let target = InsertMeterTarget {
            track: MixerTrackId(1),
            insert: InsertId(2),
        };
        let first = NonZeroU64::MIN;
        let second = first.checked_add(1).unwrap();
        let peaks = || {
            Some(InsertPeaks {
                before: [0.25, 0.5],
                after: [0.75, 1.0],
            })
        };
        assert!(shared.poll(target, first, graph, 0, 100).is_none());
        let (old, _) = shared.selected(graph, 0).unwrap();
        shared.cancel(target, first);
        assert!(shared.poll(target, second, graph, 0, 100).is_none());
        let (new, _) = shared.selected(graph, 0).unwrap();
        assert_ne!(old, new);

        shared.publish(old, 64, peaks());
        assert!(shared.poll(target, second, graph, 64, 100).is_none());
        shared.publish(new, 128, peaks());
        let meter = shared.poll(target, second, graph, 128, 100).unwrap();
        assert_eq!(
            (meter.frames, meter.before, meter.after),
            (128, [0.25, 0.5], [0.75, 1.0])
        );

        shared.result.interval.publish(new, 192, 100, |_| {
            assert!(shared.poll(target, second, graph, 128, 100).is_none());
        });
        let request_stamp = begin_write(&shared.stamp);
        assert!(shared.selected(graph, 128).is_none());
        shared.stamp.store(request_stamp, SeqCst);
    }
}
