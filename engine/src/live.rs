//! Live state shared from the audio thread with any reader (the UI stream, the controller):
//! atomics only, so neither side ever waits on the other.

use std::sync::atomic::{
    AtomicBool, AtomicU32, AtomicU64,
    Ordering::{Relaxed, SeqCst},
};

/// One reading of the live state. Meters and counters may come from neighbouring blocks.
/// A nonzero seek ID always belongs to the same observation as the position.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct LiveSnapshot {
    /// Master peak meter per channel (linear): instant attack, about 300 ms exponential release.
    pub peak: [f32; 2],
    /// The transport is running.
    pub playing: bool,
    /// The test tone is switched on.
    pub tone: bool,
    /// Frames the engine has rendered since it started (its sample clock, in 64-frame steps).
    pub frames: u64,
    /// Graph faults and dropped mixer worker blocks since the engine started.
    pub faults: u32,
    /// Node blocks the NaN guard silenced since the engine started.
    pub guard_hits: u32,
    /// Output latency in frames, as the output layer reports it.
    pub output_latency_frames: u32,
    /// Whole transport ticks at the start of the latest block.
    pub position_ticks: u64,
    /// Latest applied Song seek, or 0 when there is no coherent acknowledgement.
    pub applied_seek_id: u64,
}

/// The latest worker-loss mute. The frame count grows until the fade-in starts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorkerFault {
    /// Public fault count at the first dropped block of this mute.
    pub first_fault: u32,
    /// Frames at zero gain, including the zero endpoints of the two ramps.
    /// Saturates at `u32::MAX` if a faulted graph stays silent for longer.
    pub muted_frames: u32,
}

/// The atomics behind [`LiveSnapshot`]. The processor writes them once per block; the output
/// layer writes the latency.
#[derive(Debug, Default)]
pub struct LiveShared {
    recovery: AtomicU64,
    worker_fault: AtomicU64,
    #[cfg(target_os = "macos")]
    worker_workgroup: AtomicU64,
    pub(crate) insert_meter: crate::insert_meter::InsertMeterShared,
    pub(crate) mixer_meter: crate::mixer_meter::MixerMeterShared,
    pub(crate) synth: crate::synth_meter::SynthMeterShared,
    pub(crate) automation: crate::automation_meter::AutomationMeterShared,
    peak_l: AtomicU32,
    peak_r: AtomicU32,
    playing: AtomicBool,
    tone: AtomicBool,
    frames: AtomicU64,
    faults: AtomicU32,
    guard_hits: AtomicU32,
    output_latency_frames: AtomicU32,
    transport_stamp: AtomicU64,
    position_ticks: AtomicU64,
    applied_seek_id: AtomicU64,
    /// Recorded events the full recording queue dropped. Not in the snapshot or the wire
    /// format: [`crate::Controller::record_dropped`] reads it.
    record_dropped: AtomicU32,
}

impl LiveShared {
    pub(crate) fn publish_recovery(&self, faults: u32, blocks: u32) {
        self.recovery
            .store((u64::from(faults) << 32) | u64::from(blocks), Relaxed);
    }

    pub(crate) fn recovery(&self) -> (u32, u32) {
        let word = self.recovery.load(Relaxed);
        ((word >> 32) as u32, word as u32)
    }

    pub(crate) fn publish_worker_fault(&self, first_fault: u32, muted_frames: u64) {
        let muted_frames = u32::try_from(muted_frames).unwrap_or(u32::MAX);
        self.worker_fault.store(
            (u64::from(first_fault) << 32) | u64::from(muted_frames),
            Relaxed,
        );
    }

    /// Reads the latest worker-loss mute as one coherent record.
    pub fn last_worker_fault(&self) -> Option<WorkerFault> {
        let word = self.worker_fault.load(Relaxed);
        let muted_frames = word as u32;
        (muted_frames != 0).then_some(WorkerFault {
            first_fault: (word >> 32) as u32,
            muted_frames,
        })
    }

    /// Membership reported by the latest macOS Pool callback. While the output
    /// is parked, read the current handoff through the controller instead.
    #[cfg(target_os = "macos")]
    pub fn worker_workgroup(&self) -> crate::rt_workers::WorkgroupStatus {
        crate::rt_workers::WorkgroupStatus::decode(self.worker_workgroup.load(Relaxed))
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn publish_worker_workgroup(&self, status: crate::rt_workers::WorkgroupStatus) {
        self.worker_workgroup.store(status.encode(), Relaxed);
    }

    /// Renews a bounded display lease and reads only this channel instance.
    pub fn synth_meter(&self, instance: u64) -> Option<crate::SynthMeter> {
        self.synth
            .request(instance, self.frames.load(Relaxed).saturating_add(24000));
        self.synth.read(instance)
    }

    /// Renew the display lease. Discard readings from before a seek, stop or expired lease.
    pub fn automation_meter(&self, instance: u64) -> Option<crate::AutomationMeter> {
        let now = self.frame_clock();
        self.automation.request(instance, now);
        let capture = self.automation.read(instance)?;
        // The clock and capture are published separately at each meter boundary.
        if now.saturating_sub(capture.frames) > crate::automation_meter::INTERVAL
            || !self.playing.load(SeqCst)
        {
            return None;
        }
        Some(capture)
    }

    pub(crate) fn frame_clock(&self) -> u64 {
        self.frames.load(Relaxed)
    }

    /// Reads every field. Never blocks; safe from any thread at any rate.
    pub fn snapshot(&self) -> LiveSnapshot {
        let stamp = self.transport_stamp.load(SeqCst);
        let position_ticks = self.position_ticks.load(SeqCst);
        let seek_id = self.applied_seek_id.load(SeqCst);
        let applied_seek_id =
            if stamp.is_multiple_of(2) && self.transport_stamp.load(SeqCst) == stamp {
                seek_id
            } else {
                0
            };
        LiveSnapshot {
            peak: [
                f32::from_bits(self.peak_l.load(Relaxed)),
                f32::from_bits(self.peak_r.load(Relaxed)),
            ],
            playing: self.playing.load(Relaxed),
            tone: self.tone.load(Relaxed),
            frames: self.frames.load(Relaxed),
            faults: self.faults.load(Relaxed),
            guard_hits: self.guard_hits.load(Relaxed),
            output_latency_frames: self.output_latency_frames.load(Relaxed),
            position_ticks,
            applied_seek_id,
        }
    }

    /// Records the output latency (written by the output layer, not the processor).
    pub fn set_output_latency_frames(&self, frames: u32) {
        self.output_latency_frames.store(frames, Relaxed);
    }

    /// The output latency the output layer last reported.
    pub(crate) fn output_latency_frames(&self) -> u64 {
        u64::from(self.output_latency_frames.load(Relaxed))
    }

    /// Counts a recorded event dropped by a full queue. Real-time safe (wraps).
    pub(crate) fn count_record_drop(&self) {
        self.record_dropped.fetch_add(1, Relaxed);
    }

    pub(crate) fn record_dropped(&self) -> u32 {
        self.record_dropped.load(Relaxed)
    }

    /// The processor is the single writer. A reader racing this update can still use
    /// the tick but must skip its acknowledgement. Neither side retries.
    pub(crate) fn publish_transport(
        &self,
        playing: bool,
        position_ticks: u64,
        applied_seek_id: u64,
    ) {
        self.playing.store(playing, Relaxed);
        let odd = self.transport_stamp.load(SeqCst).wrapping_add(1);
        self.transport_stamp.store(odd, SeqCst);
        self.position_ticks.store(position_ticks, SeqCst);
        self.applied_seek_id.store(applied_seek_id, SeqCst);
        self.transport_stamp.store(odd.wrapping_add(1), SeqCst);
    }

    /// Everything else the processor owns, once per block. Real-time safe: plain atomic
    /// stores.
    pub(crate) fn publish(
        &self,
        peak: [f32; 2],
        tone: bool,
        frames: u64,
        faults: u32,
        guard_hits: u32,
    ) {
        self.peak_l.store(peak[0].to_bits(), Relaxed);
        self.peak_r.store(peak[1].to_bits(), Relaxed);
        self.tone.store(tone, Relaxed);
        self.frames.store(frames, Relaxed);
        self.faults.store(faults, Relaxed);
        self.guard_hits.store(guard_hits, Relaxed);
    }
}

/// Version byte of the live-state wire format.
pub const LIVE_VERSION: u8 = 3;
/// Bytes in one encoded live-state frame.
pub const LIVE_LEN: usize = 48;

const FLAG_PLAYING: u8 = 1;
const FLAG_TONE: u8 = 1 << 1;

/// Encodes a snapshot as one 48-byte little-endian frame (the stream's wire format, v3):
/// `[0]` version, `[1]` flags (bit 0 playing, bit 1 tone), `[2..4]` zero, `[4..8]` peak L f32,
/// `[8..12]` peak R f32, `[12..20]` frames u64, `[20..24]` faults u32, `[24..28]` guard hits
/// u32, `[28..32]` output latency frames u32, `[32..40]` position ticks u64,
/// `[40..48]` applied seek ID u64 (0 when absent, omitted in v2).
pub fn encode_live(s: &LiveSnapshot) -> [u8; LIVE_LEN] {
    let mut b = [0u8; LIVE_LEN];
    b[0] = LIVE_VERSION;
    b[1] = (u8::from(s.playing) * FLAG_PLAYING) | (u8::from(s.tone) * FLAG_TONE);
    b[4..8].copy_from_slice(&s.peak[0].to_le_bytes());
    b[8..12].copy_from_slice(&s.peak[1].to_le_bytes());
    b[12..20].copy_from_slice(&s.frames.to_le_bytes());
    b[20..24].copy_from_slice(&s.faults.to_le_bytes());
    b[24..28].copy_from_slice(&s.guard_hits.to_le_bytes());
    b[28..32].copy_from_slice(&s.output_latency_frames.to_le_bytes());
    b[32..40].copy_from_slice(&s.position_ticks.to_le_bytes());
    b[40..48].copy_from_slice(&s.applied_seek_id.to_le_bytes());
    b
}

/// Decodes a frame; `None` for a wrong length or an unknown version.
pub fn decode_live(b: &[u8]) -> Option<LiveSnapshot> {
    match (b.first().copied(), b.len()) {
        (Some(2), 40) | (Some(LIVE_VERSION), LIVE_LEN) => {}
        _ => return None,
    }
    let f32_at = |i: usize| f32::from_le_bytes(b[i..i + 4].try_into().unwrap());
    let u32_at = |i: usize| u32::from_le_bytes(b[i..i + 4].try_into().unwrap());
    let u64_at = |i: usize| u64::from_le_bytes(b[i..i + 8].try_into().unwrap());
    Some(LiveSnapshot {
        peak: [f32_at(4), f32_at(8)],
        playing: b[1] & FLAG_PLAYING != 0,
        tone: b[1] & FLAG_TONE != 0,
        frames: u64_at(12),
        faults: u32_at(20),
        guard_hits: u32_at(24),
        output_latency_frames: u32_at(28),
        position_ticks: u64_at(32),
        applied_seek_id: if b[0] == LIVE_VERSION { u64_at(40) } else { 0 },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automation_read_tolerates_either_publication_order_at_the_capture_boundary() {
        let shared = LiveShared::default();
        shared.publish_transport(true, 0, 0);
        assert!(shared.automation_meter(1).is_none());
        let interval = crate::automation_meter::INTERVAL;
        shared.automation.publish(
            1,
            interval,
            0,
            crate::InstrumentKind::Synth,
            &[1.0],
            &[true],
        );
        // A read started just before the new capture, or just after the next clock update.
        for now in [interval - 64, interval * 2] {
            shared.publish([0.; 2], false, now, 0, 0);
            assert_eq!(shared.automation_meter(1).unwrap().frames, interval);
        }
        shared.publish([0.; 2], false, interval * 2 + 64, 0, 0);
        assert!(shared.automation_meter(1).is_none());
    }

    #[test]
    fn seek_receipts_match_transport_positions_during_publication() {
        const LAST_ID: u64 = 100_000;
        let shared = LiveShared::default();
        let first = std::sync::Barrier::new(2);
        std::thread::scope(|threads| {
            threads.spawn(|| {
                shared.publish_transport(false, 2, 1);
                first.wait();
                first.wait();
                for id in 2..=LAST_ID {
                    shared.publish_transport(false, id * 2, id);
                }
            });
            first.wait();
            let initial = shared.snapshot();
            first.wait();
            assert_eq!((initial.applied_seek_id, initial.position_ticks), (1, 2));
            for _ in 0..LAST_ID {
                let live = shared.snapshot();
                if live.applied_seek_id != 0 {
                    assert_eq!(live.position_ticks, live.applied_seek_id * 2);
                }
            }
        });
        let last = shared.snapshot();
        assert_eq!(
            (last.applied_seek_id, last.position_ticks),
            (LAST_ID, LAST_ID * 2)
        );
    }

    #[test]
    fn seek_receipt_requires_a_complete_transport_publication() {
        let shared = LiveShared::default();
        shared.publish_transport(false, u64::MAX - 1, 41);
        assert_eq!(shared.snapshot().applied_seek_id, 41);
        shared.transport_stamp.store(3, SeqCst);
        shared.applied_seek_id.store(42, SeqCst);
        let racing = shared.snapshot();
        assert_eq!(
            (racing.applied_seek_id, racing.position_ticks),
            (0, u64::MAX - 1)
        );
        shared.position_ticks.store(u64::MAX, SeqCst);
        shared.transport_stamp.store(4, SeqCst);
        let complete = shared.snapshot();
        assert_eq!(
            (complete.applied_seek_id, complete.position_ticks),
            (42, u64::MAX)
        );
    }
}
