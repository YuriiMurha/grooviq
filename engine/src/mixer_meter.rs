//! One visible-track lease. The controller writes the request and claims complete
//! intervals. The processor alone publishes the rows and invalidates them.

use crate::BLOCK;
use crate::meter_interval::MeterInterval;
use crate::mixer::{MASTER, MixerTrackId};
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};

/// Maximum number of visible tracks in a single meter lease.
pub const MIXER_METER_MAX_TRACKS: usize = 64;

#[derive(Clone, Debug, PartialEq)]
pub struct MixerMeter {
    /// The revision installed on the audio thread for the interval.
    pub mix_revision: u64,
    /// End of the last block in the interval on the engine's sample clock.
    pub frames: u64,
    /// In track ID order. Master has its own meter in the live stream.
    pub tracks: Vec<MixerTrackMeter>,
}

/// Independent post-fader channel maxima since the last completed read,
/// over at most half a second of rendered audio.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MixerTrackMeter {
    pub track: MixerTrackId,
    /// Peak magnitude of each guarded post-fader channel.
    pub peak: [f32; 2],
    /// End frame of the latest block that reached full scale on either channel in this lease.
    pub clip_frame: Option<u64>,
}

#[derive(Clone, Copy)]
pub(crate) struct MeterGraph {
    pub(crate) revision: u64,
    pub(crate) epoch: u64,
}

#[derive(Debug, Default)]
pub(crate) struct MixerMeterShared {
    request: Request,
    result: ResultSlot,
}

#[derive(Debug)]
struct Request {
    stamp: AtomicU64,
    until: AtomicU64,
    lease_frames: AtomicU64,
    revision: AtomicU64,
    epoch: AtomicU64,
    count: AtomicU64,
    ids: [AtomicU64; MIXER_METER_MAX_TRACKS],
}

impl Default for Request {
    fn default() -> Self {
        Self {
            stamp: AtomicU64::new(0),
            until: AtomicU64::new(0),
            lease_frames: AtomicU64::new(0),
            revision: AtomicU64::new(0),
            epoch: AtomicU64::new(0),
            count: AtomicU64::new(0),
            ids: std::array::from_fn(|_| AtomicU64::new(0)),
        }
    }
}

impl MixerMeterShared {
    pub(crate) fn poll(
        &self,
        graph: MeterGraph,
        clock: u64,
        lease_frames: u64,
        tracks: &[MixerTrackId],
    ) -> Option<MixerMeter> {
        let stamp = self.request.renew(graph, clock, lease_frames, tracks);
        if tracks.is_empty() {
            return None;
        }
        self.result.read(stamp, graph.revision)
    }
}

impl Request {
    fn matches(&self, graph: MeterGraph) -> bool {
        self.revision.load(SeqCst) == graph.revision && self.epoch.load(SeqCst) == graph.epoch
    }

    fn renew(
        &self,
        graph: MeterGraph,
        clock: u64,
        lease_frames: u64,
        tracks: &[MixerTrackId],
    ) -> u64 {
        let until = if tracks.is_empty() {
            0
        } else {
            clock.saturating_add(lease_frames)
        };
        let stamp = self.stamp.load(SeqCst);
        let count = self.count.load(SeqCst) as usize;
        if tracks.is_empty() && count == 0 {
            return stamp;
        }
        // The controller is serialized. A renewal updates only the deadline, keeping the
        // selection stamp valid for captures and clip events since the previous display poll.
        if count == tracks.len()
            && clock < self.until.load(SeqCst)
            && self.matches(graph)
            && self
                .ids
                .iter()
                .zip(tracks)
                .all(|(a, b)| a.load(SeqCst) == b.0)
        {
            self.until.store(until, SeqCst);
            return stamp;
        }

        let odd = stamp.wrapping_add(1);
        self.stamp.store(odd, SeqCst);
        self.until.store(until, SeqCst);
        self.lease_frames.store(lease_frames, SeqCst);
        self.revision.store(graph.revision, SeqCst);
        self.epoch.store(graph.epoch, SeqCst);
        for (dst, id) in self.ids.iter().zip(tracks) {
            dst.store(id.0, SeqCst);
        }
        self.count.store(tracks.len() as u64, SeqCst);
        let even = odd.wrapping_add(1);
        self.stamp.store(even, SeqCst);
        even
    }

    fn selected(&self, graph: MeterGraph, clock: u64) -> Option<Selection> {
        let stamp = self.stamp.load(SeqCst);
        if stamp == 0 || !stamp.is_multiple_of(2) || clock >= self.until.load(SeqCst) {
            return None;
        }
        let count = self.count.load(SeqCst) as usize;
        if count == 0 || !self.matches(graph) {
            return None;
        }
        let mut ids = [MASTER; MIXER_METER_MAX_TRACKS];
        for (id, src) in ids[..count].iter_mut().zip(&self.ids) {
            *id = MixerTrackId(src.load(SeqCst));
        }
        (self.stamp.load(SeqCst) == stamp).then_some(Selection { stamp, count, ids })
    }
}

struct Selection {
    stamp: u64,
    count: usize,
    ids: [MixerTrackId; MIXER_METER_MAX_TRACKS],
}

#[derive(Debug, Default)]
struct Row {
    id: AtomicU64,
    peak: AtomicU64,
    clip: AtomicU64,
}

#[derive(Debug)]
struct ResultSlot {
    interval: MeterInterval,
    revision: AtomicU64,
    count: AtomicU64,
    rows: [Row; MIXER_METER_MAX_TRACKS],
}

impl Default for ResultSlot {
    fn default() -> Self {
        Self {
            interval: MeterInterval::default(),
            revision: AtomicU64::new(0),
            count: AtomicU64::new(0),
            rows: std::array::from_fn(|_| Row::default()),
        }
    }
}

impl ResultSlot {
    fn read(&self, lease: u64, revision: u64) -> Option<MixerMeter> {
        self.interval.read(lease, |frames| {
            let count = self.count.load(SeqCst) as usize;
            if count == 0 || self.revision.load(SeqCst) != revision {
                return None;
            }
            let tracks = self.rows[..count]
                .iter()
                .map(|row| {
                    let peak = row.peak.load(SeqCst);
                    let clip = row.clip.load(SeqCst);
                    MixerTrackMeter {
                        track: MixerTrackId(row.id.load(SeqCst)),
                        peak: [
                            f32::from_bits(peak as u32),
                            f32::from_bits((peak >> 32) as u32),
                        ],
                        clip_frame: (clip != 0).then_some(clip),
                    }
                })
                .collect();
            Some(MixerMeter {
                mix_revision: revision,
                frames,
                tracks,
            })
        })
    }
}

/// Callback-owned peak and clip history indexed by the canonical request rows.
pub(crate) struct MixerMeterObserver {
    lease: u64,
    clips: [u64; MIXER_METER_MAX_TRACKS],
    peaks: [[f32; 2]; MIXER_METER_MAX_TRACKS],
}

impl Default for MixerMeterObserver {
    fn default() -> Self {
        Self {
            lease: 0,
            clips: [0; MIXER_METER_MAX_TRACKS],
            peaks: [[0.0; 2]; MIXER_METER_MAX_TRACKS],
        }
    }
}

impl MixerMeterObserver {
    pub(crate) fn observe(
        &mut self,
        shared: &MixerMeterShared,
        graph: MeterGraph,
        start: u64,
        mut tap: impl FnMut(MixerTrackId) -> Option<[f32; 2]>,
    ) {
        let Some(selection) = shared.request.selected(graph, start) else {
            return;
        };
        if self.lease != selection.stamp {
            self.clips[..selection.count].fill(0);
            self.lease = selection.stamp;
        }
        let frames = start + BLOCK as u64;
        let result = &shared.result;
        result.interval.publish(
            selection.stamp,
            frames,
            shared.request.lease_frames.load(SeqCst),
            |fold| {
                let mut count = 0;
                for (i, &id) in selection.ids[..selection.count].iter().enumerate() {
                    let Some(mut peak) = tap(id) else {
                        self.peaks[i] = [0.0; 2];
                        continue;
                    };
                    if peak[0] >= 1.0 || peak[1] >= 1.0 {
                        self.clips[i] = frames;
                    }
                    if fold {
                        peak[0] = peak[0].max(self.peaks[i][0]);
                        peak[1] = peak[1].max(self.peaks[i][1]);
                    }
                    self.peaks[i] = peak;
                    let row = &result.rows[count];
                    row.id.store(id.0, SeqCst);
                    row.peak.store(
                        u64::from(peak[0].to_bits()) | (u64::from(peak[1].to_bits()) << 32),
                        SeqCst,
                    );
                    row.clip.store(self.clips[i], SeqCst);
                    count += 1;
                }
                result.revision.store(graph.revision, SeqCst);
                result.count.store(count as u64, SeqCst);
            },
        );
    }

    pub(crate) fn clear(&mut self, shared: &MixerMeterShared) {
        if self.lease != 0 {
            self.lease = 0;
            shared.result.interval.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GRAPH: MeterGraph = MeterGraph {
        revision: 1,
        epoch: 2,
    };

    #[test]
    fn mixer_meter_unread_peaks_follow_the_track_across_missing_taps() {
        let shared = MixerMeterShared::default();
        let mut observer = MixerMeterObserver::default();
        let a = MixerTrackId(1);
        let b = MixerTrackId(7);
        let poll = |end| shared.poll(GRAPH, end, 24_000, &[a, b]);
        assert!(poll(0).is_none());
        observer.observe(&shared, GRAPH, 0, |id| {
            Some(if id == a { [0.99; 2] } else { [1.2, 0.0] })
        });
        observer.observe(&shared, GRAPH, 64, |id| (id == b).then_some([0.0, 0.8]));
        observer.observe(&shared, GRAPH, 128, |_| Some([0.0; 2]));
        let first = poll(192).unwrap();
        assert_eq!(first.frames, 192);
        assert_eq!(first.tracks[0].peak, [0.0; 2]);
        assert_eq!(first.tracks[1].peak, [1.2, 0.8]);
        assert_eq!(first.tracks[1].clip_frame, Some(64));
        observer.observe(&shared, GRAPH, 192, |_| Some([0.0; 2]));
        let second = poll(256).unwrap();
        assert_eq!(second.tracks[1].peak, [0.0; 2]);
        assert_eq!(second.tracks[1].clip_frame, Some(64));
    }

    #[test]
    fn mixer_meter_continuous_reads_keep_short_hits_across_many_renewals() {
        let shared = MixerMeterShared::default();
        let mut observer = MixerMeterObserver::default();
        let poll = |clock| shared.poll(GRAPH, clock, 24_000, &[MixerTrackId(1)]);
        assert!(poll(0).is_none());
        // 65,536 frames, well past two lease lengths. Each hit is quieter than the
        // last and followed by 31 silent blocks before the reader claims it.
        let mut start = 0;
        for hit in (1..=32).rev() {
            let peak = [hit as f32 / 64.0, 0.0];
            observer.observe(&shared, GRAPH, start, |_| Some(peak));
            start += BLOCK as u64;
            for _ in 1..32 {
                observer.observe(&shared, GRAPH, start, |_| Some([0.0; 2]));
                start += BLOCK as u64;
            }
            let meter = poll(start).unwrap();
            assert_eq!(meter.frames, start);
            assert_eq!(meter.tracks[0].peak, peak, "read at frame {start}");
        }
    }

    #[test]
    fn mixer_meter_bounds_unread_peaks_while_the_request_is_still_active() {
        // The deadline at frame 356 covers all five blocks. The accumulation
        // window only covers four, even though the same request remains active.
        let hit = [0.8, 0.6];
        for (frames, expected) in [(256, hit), (320, [0.0; 2])] {
            let shared = MixerMeterShared::default();
            let mut observer = MixerMeterObserver::default();
            let poll = |clock| shared.poll(GRAPH, clock, 256, &[MixerTrackId(1)]);
            assert!(poll(100).is_none());
            observer.observe(&shared, GRAPH, 0, |_| Some(hit));
            for start in (64..frames).step_by(64) {
                observer.observe(&shared, GRAPH, start, |_| Some([0.0; 2]));
            }
            let meter = poll(200).unwrap();
            assert_eq!(meter.frames, frames);
            assert_eq!(meter.tracks[0].peak, expected);
        }
    }

    #[test]
    fn mixer_meter_attempts_only_leased_taps_and_skips_stale_or_contended_requests() {
        let shared = MixerMeterShared::default();
        let mut meter = MixerMeterObserver::default();
        let tracks =
            std::array::from_fn::<_, MIXER_METER_MAX_TRACKS, _>(|i| MixerTrackId(i as u64 + 1));
        let check = |meter: &mut MixerMeterObserver, graph, start, expected_calls| {
            let mut calls = 0;
            meter.observe(&shared, graph, start, |track| {
                assert_eq!(track, tracks[calls]);
                calls += 1;
                Some([0.0; 2])
            });
            assert_eq!(calls, expected_calls);
        };

        check(&mut meter, GRAPH, 0, 0);
        assert!(shared.poll(GRAPH, 0, 256, &tracks).is_none());
        check(
            &mut meter,
            MeterGraph {
                revision: 0,
                ..GRAPH
            },
            0,
            0,
        );
        check(&mut meter, MeterGraph { epoch: 1, ..GRAPH }, 0, 0);
        check(&mut meter, GRAPH, 0, MIXER_METER_MAX_TRACKS);
        check(&mut meter, GRAPH, 256, 0);
        assert!(shared.poll(GRAPH, 256, 256, &tracks).is_none());
        check(&mut meter, GRAPH, 256, MIXER_METER_MAX_TRACKS);
        let committed = shared.request.stamp.load(SeqCst);
        shared.request.stamp.store(committed + 1, SeqCst);
        check(&mut meter, GRAPH, 320, 0);
        shared.request.stamp.store(committed, SeqCst);
        assert!(shared.poll(GRAPH, 320, 256, &[]).is_none());
        check(&mut meter, GRAPH, 320, 0);
    }

    #[test]
    fn mixer_meter_concurrent_reads_keep_stereo_and_clip_with_capture_frame() {
        let shared = MixerMeterShared::default();
        let tracks = [MixerTrackId(2), MixerTrackId(9)];
        let lease = shared.request.renew(GRAPH, 0, 1_000_000, &tracks);
        let first = std::sync::Barrier::new(2);
        let check = |meter: MixerMeter| {
            assert_eq!(meter.tracks.len(), tracks.len());
            for (row, track) in meter.tracks.iter().zip(tracks) {
                assert_eq!(row.track, track);
                assert_eq!(row.peak, [meter.frames as f32, track.0 as f32]);
                assert_eq!(row.clip_frame, Some(meter.frames));
            }
        };
        std::thread::scope(|threads| {
            threads.spawn(|| {
                let mut observer = MixerMeterObserver::default();
                for block in 0..6000 {
                    let start = block * BLOCK as u64;
                    let end = start + BLOCK as u64;
                    observer.observe(&shared, GRAPH, start, |id| Some([end as f32, id.0 as f32]));
                    if block == 0 {
                        first.wait();
                        first.wait();
                    }
                }
            });
            first.wait();
            let initial = shared.result.read(lease, GRAPH.revision);
            first.wait();
            check(initial.unwrap());
            for _ in 0..6000 {
                if let Some(meter) = shared.result.read(lease, GRAPH.revision) {
                    check(meter);
                }
            }
        });
    }
}
