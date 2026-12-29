//! One leased, read-only capture from the instrument that rendered the block.
//! The audio writer never waits. A racing reader discards an incomplete capture.
use crate::InstrumentKind;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering::SeqCst};

const CAPACITY: usize = grooviq_dsp::synth::PARAM_IDS.len();
const _: () = assert!(grooviq_dsp::sampler::PARAM_IDS.len() <= CAPACITY && CAPACITY <= 64);
pub(crate) const INTERVAL: u64 = 1024;

/// Instrument targets after device clamping and stepping. Only automated slots are present.
#[derive(Clone, Debug, PartialEq)]
pub struct AutomationMeter {
    pub instance: u64,
    pub frames: u64,
    pub applied_seek_id: u64,
    pub kind: InstrumentKind,
    pub values: [Option<f32>; CAPACITY],
}

impl AutomationMeter {
    /// Automation writes only a subset of the device's parameters.
    pub fn parameters(&self) -> impl Iterator<Item = (&'static str, f32)> + '_ {
        let ids: &[&str] = match self.kind {
            InstrumentKind::Sampler => &grooviq_dsp::sampler::PARAM_IDS,
            InstrumentKind::Synth => &grooviq_dsp::synth::PARAM_IDS,
        };
        ids.iter()
            .zip(&self.values)
            .filter_map(|(&id, value)| value.map(|v| (id, v)))
    }
}

#[derive(Debug)]
pub(crate) struct AutomationMeterShared {
    requested: AtomicU64,
    until: AtomicU64,
    sequence: AtomicU64,
    instance: AtomicU64,
    frames: AtomicU64,
    seek: AtomicU64,
    synth: AtomicU32,
    active: AtomicU64,
    values: [AtomicU32; CAPACITY],
}

impl Default for AutomationMeterShared {
    fn default() -> Self {
        Self {
            requested: AtomicU64::new(0),
            until: AtomicU64::new(0),
            sequence: AtomicU64::new(0),
            instance: AtomicU64::new(0),
            frames: AtomicU64::new(0),
            seek: AtomicU64::new(0),
            synth: AtomicU32::new(0),
            active: AtomicU64::new(0),
            values: std::array::from_fn(|_| AtomicU32::new(0)),
        }
    }
}

impl AutomationMeterShared {
    pub(crate) fn selected(&self, clock: u64) -> u64 {
        if clock >= self.until.load(SeqCst) {
            0
        } else {
            self.requested.load(SeqCst)
        }
    }

    pub(crate) fn clear(&self) {
        self.instance.store(0, SeqCst);
    }

    pub(crate) fn publish(
        &self,
        instance: u64,
        frames: u64,
        seek: u64,
        kind: InstrumentKind,
        targets: &[f32],
        automated: &[bool],
    ) {
        self.sequence.fetch_add(1, SeqCst);
        self.instance.store(instance, SeqCst);
        self.frames.store(frames, SeqCst);
        self.seek.store(seek, SeqCst);
        self.synth
            .store(u32::from(kind == InstrumentKind::Synth), SeqCst);
        let mut active = 0;
        for (i, ((dst, &value), &enabled)) in
            self.values.iter().zip(targets).zip(automated).enumerate()
        {
            if enabled {
                active |= 1u64 << i;
                dst.store(value.to_bits(), SeqCst);
            }
        }
        self.active.store(active, SeqCst);
        self.sequence.fetch_add(1, SeqCst);
    }

    pub(crate) fn request(&self, instance: u64, clock: u64) {
        self.until.store(clock.saturating_add(24_000), SeqCst);
        self.requested.store(instance, SeqCst);
    }

    pub(crate) fn read(&self, expected: u64) -> Option<AutomationMeter> {
        let before = self.sequence.load(SeqCst);
        if !before.is_multiple_of(2) || expected == 0 || self.instance.load(SeqCst) != expected {
            return None;
        }
        let active = self.active.load(SeqCst);
        let meter = AutomationMeter {
            instance: expected,
            frames: self.frames.load(SeqCst),
            applied_seek_id: self.seek.load(SeqCst),
            kind: if self.synth.load(SeqCst) == 1 {
                InstrumentKind::Synth
            } else {
                InstrumentKind::Sampler
            },
            values: std::array::from_fn(|i| {
                (active & (1u64 << i) != 0).then(|| f32::from_bits(self.values[i].load(SeqCst)))
            }),
        };
        (self.sequence.load(SeqCst) == before && self.instance.load(SeqCst) == expected)
            .then_some(meter)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_lease_expires_and_a_racing_reader_never_sees_a_mixed_capture() {
        let shared = AutomationMeterShared::default();
        shared.request(1, 0);
        shared.request(2, 1);
        assert_eq!(shared.selected(24000), 2);
        assert_eq!(shared.selected(24001), 0);
        let write = |n: u64| {
            shared.publish(
                2,
                n,
                n + 4,
                InstrumentKind::Synth,
                &[n as f32, 1.0],
                &[true, n.is_multiple_of(2)],
            )
        };
        write(0);
        std::thread::scope(|scope| {
            let writer = scope.spawn(|| {
                for n in 1..=10000 {
                    write(n)
                }
            });
            let check = |m: AutomationMeter| {
                assert_eq!(m.applied_seek_id, m.frames + 4);
                assert_eq!(m.values[0], Some(m.frames as f32));
                assert_eq!(m.values[1], m.frames.is_multiple_of(2).then_some(1.0));
            };
            while !writer.is_finished() {
                if let Some(m) = shared.read(2) {
                    check(m);
                }
            }
            writer.join().unwrap();
            let last = shared.read(2).expect("completed capture");
            assert_eq!(last.frames, 10000);
            check(last);
        });
        assert!(shared.read(1).is_none());
        shared.clear();
        assert!(shared.read(2).is_none());
    }
}
