use super::InsertId;
use super::clock::StageSources;
use super::delay::{DelayIndex, Ring};
use super::runtime::FaderGain;
use grooviq_dsp::{Device, HostTransport};

/// What makes two prepared devices interchangeable for a survivor transfer: the same
/// built-in kind (an index the caller assigns) and the same seed. Sample rate is the
/// kernel's own and is compared separately.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct InsertIdentity {
    pub kind: u32,
    pub seed: u64,
}

/// A built-in device the caller constructed, preset, seeded and prepared for the mixer's
/// sample rate off-thread. Compensated preparation checks its reported latency against the insert's bound.
pub struct PreparedInsert {
    pub id: InsertId,
    pub device: Box<dyn Device>,
    pub identity: InsertIdentity,
}

impl PreparedInsert {
    /// A device with no transfer identity: it only survives into a kernel whose matching
    /// insert also has the default identity.
    pub fn new(id: InsertId, device: Box<dyn Device>) -> Self {
        Self::with_identity(id, device, InsertIdentity::default())
    }

    pub fn with_identity(id: InsertId, device: Box<dyn Device>, identity: InsertIdentity) -> Self {
        Self {
            id,
            device,
            identity,
        }
    }
}

/// One stage of a track's serial chain. `detector` indexes the prepared detector feeds;
/// an empty range means the device receives `None`, never a silent buffer.
pub(super) struct InsertSlot {
    pub(super) id: InsertId,
    pub(super) device: Box<dyn Device>,
    pub(super) identity: InsertIdentity,
    pub(super) detector: (u32, u32),
    pub(super) delay: DelayIndex,
    pub(super) latency: u32,
    /// Omitted input reported by the Pool once it has reattached this device.
    pub(super) missed_input: u64,
    /// Actual aligned input arrival, before this insert's own processing latency.
    pub(super) stage_arrival: Option<u64>,
    pub(super) clock_index: usize,
    pub(super) stage_clock: StageClock,
}

#[derive(Clone, Copy, Default)]
pub(super) struct StageClock {
    end: Option<u64>,
    generation: u64,
    first: u64,
    restart: bool,
}

impl InsertSlot {
    pub(super) fn carry_stage_clock(&mut self, old: &Self) {
        if self.stage_arrival.is_some() && self.stage_arrival == old.stage_arrival {
            self.stage_clock = old.stage_clock;
        }
    }

    pub(super) fn restart_stage_clock(&mut self) {
        if self.stage_arrival.is_some() {
            self.stage_clock = StageClock {
                restart: true,
                ..StageClock::default()
            };
        }
    }

    fn restart_if_needed(&mut self) {
        if std::mem::take(&mut self.stage_clock.restart) {
            self.device.reset();
        }
    }

    pub(super) fn advance_missed_input(&mut self) {
        if self.missed_input != 0 {
            self.device
                .advance_input_gap(std::mem::take(&mut self.missed_input));
        }
    }

    /// Keep the original calls (including their order around bypass capture) for
    /// devices that don't need a different source interval.
    pub(super) fn set_block_clock(&mut self, transport: &HostTransport) {
        self.advance_missed_input();
        if !matches!(self.stage_arrival, Some(1..)) {
            self.restart_if_needed();
            self.device.set_transport(transport);
            self.device.set_tempo(transport.bpm);
        }
    }

    pub(super) fn process_stage(
        &mut self,
        transport: &HostTransport,
        sources: StageSources<'_>,
        wet: (&mut [f32], &mut [f32]),
        detector: Option<(&[f32], &[f32])>,
    ) {
        let (l, r) = wet;
        let Some(arrival @ 1..) = self.stage_arrival else {
            self.device.process(l, r, detector, &[]);
            return;
        };
        if l.is_empty() {
            return;
        }
        // A held worker can advance this stage once while the producer continues
        // to record source blocks. Missing input samples invalidate FIFO provenance.
        let discontinuous = self.stage_clock.end != Some(transport.frame)
            || self.stage_clock.generation != transport.stream_generation;
        if discontinuous && self.stage_clock.end.is_some() {
            self.restart_stage_clock();
        }
        let state = &mut self.stage_clock;
        if discontinuous {
            state.first = transport.frame;
            state.generation = transport.stream_generation;
        }
        state.end = transport.frame.checked_add(l.len() as u64);
        let ready = state.first.saturating_add(arrival);
        // A fresh zero-latency slot can pass the actual dry input (including FIR
        // pre-ring). After a gap or incompatible transfer, mute unproven wet
        // input until the owned history has advanced through the new interval.
        let mute_cold = self.latency != 0 || state.restart;
        let mut start = ready.saturating_sub(transport.frame).min(l.len() as u64) as usize;
        if mute_cold {
            l[..start].fill(0.0);
            r[..start].fill(0.0);
        }
        while start < l.len() {
            let Some(frame) = transport
                .frame
                .checked_add(start as u64)
                .and_then(|frame| frame.checked_sub(arrival))
            else {
                break;
            };
            let Some(record) = sources.at_or_after(self.clock_index, frame) else {
                break;
            };
            if record.frame > frame {
                let gap = (record.frame - frame).min((l.len() - start) as u64) as usize;
                if mute_cold {
                    l[start..start + gap].fill(0.0);
                    r[start..start + gap].fill(0.0);
                }
                start += gap;
                continue;
            }
            let offset = (frame - record.frame) as u32;
            let count = (record.frames - offset).min((l.len() - start) as u32);
            let span = record
                .span(offset, count)
                .expect("stage span is in a source record");
            let end = start + count as usize;
            self.restart_if_needed();
            self.device.set_transport(&span);
            self.device.set_tempo(span.bpm);
            self.device.process(
                &mut l[start..end],
                &mut r[start..end],
                detector.map(|(l, r)| (&l[start..end], &r[start..end])),
                &[],
            );
            start = end;
        }
        if mute_cold {
            l[start..].fill(0.0);
            r[start..].fill(0.0);
        }
    }

    pub(super) fn reset(&mut self) {
        self.device.reset();
        self.stage_clock = StageClock::default();
        self.missed_input = 0;
    }
}

pub(super) struct BypassState {
    pub(super) slot: usize,
    pub(super) history: Option<Ring>,
    pub(super) blend: FaderGain,
}

impl BypassState {
    pub(super) fn capture(&mut self, wet_l: &[f32], wet_r: &[f32], l: &mut [f32], r: &mut [f32]) {
        if let Some(history) = &mut self.history {
            for i in 0..l.len() {
                [l[i], r[i]] = history.exchange(wet_l[i], wet_r[i]);
            }
        } else {
            l.copy_from_slice(wet_l);
            r.copy_from_slice(wet_r);
        }
    }

    /// A wet fault still trips the node guard when bypass hides the wet output.
    pub(super) fn mix(
        &mut self,
        samples: u32,
        wet_l: &mut [f32],
        wet_r: &mut [f32],
        l: &[f32],
        r: &[f32],
    ) -> bool {
        let mut wet_fault = false;
        for i in 0..l.len() {
            let dry = self.blend.next(samples);
            if dry == 0.0 {
                continue;
            }
            wet_fault |= !wet_l[i].is_finite() || !wet_r[i].is_finite();
            if dry == 1.0 {
                [wet_l[i], wet_r[i]] = [l[i], r[i]];
            } else {
                let dry = f64::from(dry);
                let wet = 1.0 - dry;
                wet_l[i] = (f64::from(wet_l[i]) * wet + f64::from(l[i]) * dry) as f32;
                wet_r[i] = (f64::from(wet_r[i]) * wet + f64::from(r[i]) * dry) as f32;
            }
        }
        wet_fault
    }

    pub(super) fn transfer_from(&mut self, old: &mut Self, samples: u32) {
        match (&mut self.history, &mut old.history) {
            (Some(new), Some(old)) => {
                if !new.swap_compatible(old) {
                    return;
                }
            }
            (None, None) => {}
            _ => return,
        }
        let target = self.blend.target;
        self.blend = old.blend;
        self.blend.retarget(target, samples);
    }

    pub(super) fn reset(&mut self) {
        if let Some(history) = &mut self.history {
            history.clear();
        }
        self.blend = FaderGain::at(self.blend.target);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ParamError {
    UnknownInsert(InsertId),
    RequiresPreparedInstall,
}

/// Sorted insert identity to chain slot, built off-thread; lookups are a binary search.
pub(super) fn find(keys: &[(InsertId, u32)], id: InsertId) -> Result<usize, ParamError> {
    keys.binary_search_by_key(&id, |(key, _)| *key)
        .map(|at| keys[at].1 as usize)
        .map_err(|_| ParamError::UnknownInsert(id))
}
