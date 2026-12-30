//! A private live player. Only the channel's output path is shared with the song.
use crate::{
    BLOCK, ChannelId, ControlError, EngineState, Instrument, PPQ, STEP_TICKS,
    graph::{Ramp, ramp_len},
    ticks_to_frames,
};
use grooviq_dsp::{
    Device, NoteEvent,
    sampler::{self, KeyMode, RegionBank, SampleBuf, Sampler, map_off_frame},
};
use std::{
    num::NonZeroU64,
    sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    },
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SamplerPreview {
    /// Audition the selected channel at root, or trigger each mapped slice.
    Edited,
    /// Play the untrimmed original at its native pitch and speed.
    Original,
    /// Play the original sample relative to middle C.
    OriginalKey(u8),
}

const FINISHED: u32 = u32::MAX;

#[derive(Clone)]
pub(crate) struct Ticket {
    pub id: NonZeroU64,
    pub channel: ChannelId,
    pub instance: u64,
    pub mode: SamplerPreview,
    pub repeat: bool,
    position: Arc<AtomicU32>,
}

impl Ticket {
    pub fn new(
        id: NonZeroU64,
        channel: ChannelId,
        instance: u64,
        mode: SamplerPreview,
        repeat: bool,
    ) -> Self {
        Self {
            id,
            channel,
            instance,
            mode,
            repeat,
            position: Arc::new(AtomicU32::new(0)),
        }
    }

    pub fn position(&self) -> Option<f32> {
        let bits = self.position.load(Ordering::Acquire);
        (bits != FINISHED).then(|| f32::from_bits(bits))
    }

    pub fn finish(&self) {
        self.position.store(FINISHED, Ordering::Release);
    }

    fn advance(&self, position: f32) {
        // A release can race this block. Never revive a stopped token.
        let old = self.position.load(Ordering::Relaxed);
        if old != FINISHED {
            let _ = self.position.compare_exchange(
                old,
                position.to_bits(),
                Ordering::Release,
                Ordering::Relaxed,
            );
        }
    }

    pub fn follows(&self, channel: ChannelId) -> bool {
        self.channel == channel
            && self.repeat
            && self.mode == SamplerPreview::Edited
            && self.position().is_some()
    }
}

#[derive(Clone)]
struct Sound {
    pcm: Arc<SampleBuf>,
    bank: Option<Arc<RegionBank>>,
    params: [f32; sampler::SPEC.len()],
}

pub(crate) fn valid_source(pcm: &SampleBuf) -> bool {
    !pcm.is_empty()
        && pcm.l.len() == pcm.r.len()
        && (crate::RATE_RANGE.0..=crate::RATE_RANGE.1).contains(&pcm.rate)
}

impl Sound {
    fn new(pcm: Arc<SampleBuf>, bank: Option<Arc<RegionBank>>, params: &[f32]) -> Self {
        let params = std::array::from_fn(|i| params.get(i).copied().unwrap_or(sampler::SPEC[i].2));
        Self { pcm, bank, params }
    }
}

#[derive(Clone, Copy)]
struct Hit {
    at: u64,
    end: u64,
    key: u8,
}

/// The same absolute tick grid for Write Notes, Steps and live slice playback.
pub struct SliceGrid {
    numerator: u128,
    denominator: u128,
}

impl SliceGrid {
    pub fn new(source_rate: u32, bpm: f32) -> Option<Self> {
        if !(8000..=384000).contains(&source_rate)
            || !(crate::BPM_RANGE.0..=crate::BPM_RANGE.1).contains(&bpm)
        {
            return None;
        }
        // Every f32 tempo in the accepted range is a multiple of 2^-19 BPM.
        const SCALE: u128 = 1 << 19;
        Some(Self {
            numerator: (f64::from(bpm) * SCALE as f64) as u128 * u128::from(PPQ / 60),
            denominator: u128::from(source_rate) * SCALE,
        })
    }

    /// Round once to the target grid. Rounding to ticks first could move
    /// a hit just before the midpoint onto the next sixteenth.
    pub fn tick(&self, frame: u64, snap: bool) -> u64 {
        let grid = if snap { u128::from(STEP_TICKS) } else { 1 };
        let denominator = self.denominator * grid;
        let result = (u128::from(frame) * self.numerator + denominator / 2) / denominator;
        u64::try_from(result * grid).unwrap_or(u64::MAX)
    }

    /// A small overrun shouldn't add a whole bar. Never extend a shorter
    /// note through silence, or cut off a new hit on or beyond the line.
    pub fn last_end(start: u64, end: u64, bar: u32, length: u32) -> u64 {
        if bar != 0 && end > u64::from(length) {
            let over = end % u64::from(bar);
            let line = end - over;
            if over < u64::from(STEP_TICKS / 2) && start < line {
                return line;
            }
        }
        end
    }
}

struct Schedule {
    hits: Vec<Hit>,
    length: u64,
}

impl Schedule {
    fn slices(
        bank: &RegionBank,
        trim: std::ops::Range<usize>,
        rate: f32,
        state: &EngineState,
    ) -> Self {
        let grid = SliceGrid::new(
            bank.audio().rate as u32,
            bank.preview_bpm().unwrap_or(state.bpm),
        )
        .expect("validated bank and project tempo");
        let (beats, unit) = state.time_signature;
        let bar = u32::from(beats) * 4 * PPQ / u32::from(unit);
        let mut start = 0;
        let mut hits = Vec::with_capacity(bank.regions().len());
        let mut origin = None;
        let mut length = 0;
        for r in bank.regions() {
            let slot = start..start + r.slot_frames as u64;
            start = slot.end;
            let lo = trim.start.max(r.source.start);
            let hi = trim.end.min(r.source.end);
            if lo >= hi {
                continue;
            }
            let boundary = |f| {
                map_off_frame(
                    f as u64,
                    r.source.start as u64..r.source.end as u64,
                    slot.clone(),
                    r.cents,
                )
            };
            let (lo, hi) = (boundary(lo), boundary(hi));
            let base = *origin.get_or_insert(lo);
            let at = grid.tick(lo - base, false);
            let end = grid.tick(hi - base, false);
            length = end;
            if (lo > slot.start || hi < slot.end) && grid.tick(hi - lo, false) == 0 {
                continue;
            }
            if end > at && !r.muted && r.gain > 0. {
                hits.push(Hit {
                    at,
                    end,
                    key: r.key,
                });
            }
        }
        if let Some(last) = hits.last_mut() {
            let end = SliceGrid::last_end(last.at, last.end, bar, state.pattern.length);
            if last.end == length {
                length = end;
            }
            last.end = end;
        }
        let frame = |tick| ticks_to_frames(tick as f64, state.bpm, rate);
        for hit in &mut hits {
            hit.at = frame(hit.at);
            hit.end = frame(hit.end);
        }
        Self {
            hits,
            length: frame(length).max(1),
        }
    }

    fn new(sound: &Sound, rate: f32, mode: SamplerPreview, state: &EngineState) -> Self {
        if let Some(bank) = sound
            .bank
            .as_deref()
            .filter(|b| b.mode() == KeyMode::Slices)
        {
            return Self::slices(bank, Self::trim(sound), rate, state);
        }
        let hit = Self::single(sound, rate, mode);
        Self {
            hits: vec![hit],
            length: hit.end,
        }
    }

    fn trim(sound: &Sound) -> std::ops::Range<usize> {
        let bank = sound.bank.as_deref();
        let audio = bank.map_or(&sound.pcm, RegionBank::audio);
        let p = &sound.params;
        bank.and_then(RegionBank::trim).unwrap_or_else(|| {
            let frame = |i: usize| (f64::from(p[i]) * audio.len() as f64).round() as usize;
            let (a, b) = (frame(sampler::START), frame(sampler::END));
            let start = a.min(b).min(audio.len() - 1);
            start..a.max(b).max(start + 1)
        })
    }

    fn single(sound: &Sound, rate: f32, mode: SamplerPreview) -> Hit {
        let p = &sound.params;
        let key = match mode {
            SamplerPreview::OriginalKey(key) => key,
            _ => p[0].round() as u8,
        };
        let bank = sound.bank.as_deref();
        let audio = bank.map_or(&sound.pcm, RegionBank::audio);
        let mut step = f64::from(audio.rate) / f64::from(rate);
        let trim = Self::trim(sound);
        let mut pitch = f64::from(p[1]) + f64::from(p[2]) / 100.;
        if let SamplerPreview::OriginalKey(k) = mode {
            pitch = f64::from(k) - 60.;
        }
        let mut frames = trim.len();
        if let Some((region, ratio)) = bank.and_then(|b| b.playback(key)) {
            frames = trim
                .end
                .min(region.source.end)
                .saturating_sub(trim.start.max(region.source.start));
            // Match the device's prepared Tape and cents ratio before applying Tune.
            step *= ratio;
        }
        step *= libm::pow(2., pitch / 12.);
        let length = ((frames as f64 / step).ceil() as u64).max(1);
        Hit {
            at: 0,
            end: length,
            key,
        }
    }
}

pub(crate) struct Pass {
    sound: Sound,
    device: Sampler,
    schedule: Schedule,
    rate: f32,
    mode: SamplerPreview,
    frame: u64,
    cycle: u64,
    refresh: bool,
    events: Vec<NoteEvent>,
}

impl Pass {
    pub fn edited(
        pcm: Arc<SampleBuf>,
        bank: Option<Arc<RegionBank>>,
        params: &[f32],
        rate: f32,
        state: &EngineState,
    ) -> Box<Self> {
        Self::prepare(
            Sound::new(pcm, bank, params),
            rate,
            SamplerPreview::Edited,
            state,
        )
    }

    fn prepare(sound: Sound, rate: f32, mode: SamplerPreview, state: &EngineState) -> Box<Self> {
        let mut device = Sampler::new(rate);
        device.set_sample(Some(sound.pcm.clone()));
        if let Some(bank) = &sound.bank {
            device.set_revision(bank.clone());
        }
        for (i, &v) in sound.params.iter().enumerate() {
            device.set_param(i as u32, v);
        }
        let schedule = Schedule::new(&sound, rate, mode, state);
        // Two edges per hit and the preceding pass's last release.
        let events = Vec::with_capacity(2 * schedule.hits.len() + 1);
        Box::new(Self {
            sound,
            device,
            schedule,
            rate,
            mode,
            frame: 0,
            cycle: 0,
            refresh: false,
            events,
        })
    }

    pub fn param(&mut self, index: u32, value: f32) {
        if self.mode == SamplerPreview::Edited {
            let Some(param) = self.sound.params.get_mut(index as usize) else {
                return;
            };
            *param = value;
            self.device.set_param(index, value);
            self.refresh |= index as usize <= sampler::END
                && !self
                    .sound
                    .bank
                    .as_ref()
                    .is_some_and(|b| b.mode() == KeyMode::Slices);
        }
    }

    // A knob change can move the next root or end. Release the old key
    // first and update the single trigger in place, without rebuilding a bank.
    fn retrigger(&mut self) {
        if self.frame != 0 {
            if let Some(last) = self.schedule.hits.last()
                && last.end == self.schedule.length
            {
                self.events.push(NoteEvent {
                    offset: 0,
                    key: last.key,
                    velocity: 0.,
                    on: false,
                    slide: false,
                    id: self
                        .cycle
                        .wrapping_mul(64)
                        .wrapping_add(self.schedule.hits.len() as u64 - 1),
                });
            }
            self.frame = 0;
            self.cycle = self.cycle.wrapping_add(1);
        }
        if self.refresh {
            let hit = Schedule::single(&self.sound, self.rate, self.mode);
            self.schedule.hits[0] = hit;
            self.schedule.length = hit.end;
            self.refresh = false;
        }
    }

    // A block can span many periods, even while the pass is fading out.
    fn render_span(&mut self, repeat: bool, l: &mut [f32], r: &mut [f32]) {
        let mut at = 0;
        while at < l.len() {
            if (repeat && self.frame == self.schedule.length) || (self.frame == 0 && self.refresh) {
                self.retrigger();
            }
            let n = if repeat {
                (self.schedule.length - self.frame).min((l.len() - at) as u64) as usize
            } else {
                l.len() - at
            };
            self.render(&mut l[at..at + n], &mut r[at..at + n]);
            at += n;
        }
    }

    fn render(&mut self, l: &mut [f32], r: &mut [f32]) {
        let end = self.frame + l.len() as u64;
        // Slices mirrors Write Notes. A standalone audition plays at unity.
        let velocity = if self
            .sound
            .bank
            .as_ref()
            .is_some_and(|b| b.mode() == KeyMode::Slices)
        {
            0.8
        } else {
            1.
        };
        // Within a pass the slots never overlap. At equal offsets release
        // before retrigger, just like the sequencer.
        for (i, hit) in self.schedule.hits.iter().enumerate() {
            let id = self.cycle.wrapping_mul(64).wrapping_add(i as u64);
            for (at, on) in [(hit.at, true), (hit.end, false)] {
                if at >= self.frame && at < end {
                    self.events.push(NoteEvent {
                        offset: (at - self.frame) as u32,
                        key: hit.key,
                        velocity,
                        on,
                        slide: false,
                        id,
                    });
                }
            }
        }
        self.device.process(l, r, None, &self.events);
        self.events.clear();
        self.frame = end;
    }
}

pub(crate) struct Player {
    pub ticket: Ticket,
    current: Box<Pass>,
    next: Option<Box<Pass>>,
    fading: Option<Box<Pass>>,
    blend: Ramp,
    gain: Ramp,
    sounding: bool,
}

impl Player {
    pub fn new(
        ticket: Ticket,
        instrument: &Instrument,
        rate: f32,
        state: &EngineState,
    ) -> Result<Box<Self>, ControlError> {
        let pcm = instrument.sample().ok_or(ControlError::Rejected)?;
        if !valid_source(pcm) || matches!(ticket.mode, SamplerPreview::OriginalKey(128..)) {
            return Err(ControlError::Rejected);
        }
        let sound = if ticket.mode == SamplerPreview::Edited {
            Sound::new(
                pcm.clone(),
                instrument.sampler_revision().cloned(),
                instrument.params(),
            )
        } else {
            let mut dry = Sound::new(pcm.clone(), None, &[]);
            dry.params[14] = 0.; // Original bypasses Declick too.
            dry
        };
        let current = Pass::prepare(sound, rate, ticket.mode, state);
        Ok(Box::new(Self {
            ticket,
            current,
            next: None,
            fading: None,
            blend: Ramp::at(0.),
            gain: Ramp::at(1.),
            sounding: false,
        }))
    }

    pub fn param(&mut self, index: u32, value: f32) {
        self.current.param(index, value);
        if let Some(next) = &mut self.next {
            next.param(index, value);
        }
    }

    pub fn stage(&mut self, next: &mut Option<Box<Pass>>) {
        if next.is_some() {
            std::mem::swap(&mut self.next, next);
        }
    }

    // With the device parked, queued parameter changes and bank updates are
    // folded into the mirror. Keep this pass pinned and refresh the next one.
    pub fn rebuild(&mut self, rate: f32, instrument: &Instrument, state: &EngineState) {
        if self.ticket.mode == SamplerPreview::Edited {
            for (i, &v) in instrument.params().iter().enumerate() {
                if self.current.sound.params[i] != v {
                    self.current.param(i as u32, v);
                }
            }
            if self.ticket.repeat
                && let Some(sample) = instrument.sample()
            {
                let latest = instrument.sampler_revision();
                let same = match (self.current.sound.bank.as_ref(), latest) {
                    (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                    (None, None) => Arc::ptr_eq(&self.current.sound.pcm, sample),
                    _ => false,
                };
                self.next = (!same).then(|| {
                    Pass::edited(
                        sample.clone(),
                        latest.cloned(),
                        instrument.params(),
                        rate,
                        state,
                    )
                });
            }
        }
        if rate != self.current.rate {
            self.current = Pass::prepare(self.current.sound.clone(), rate, self.ticket.mode, state);
            self.fading = None;
            self.blend = Ramp::at(0.);
            self.gain = Ramp::at(1.);
            self.sounding = false;
            self.ticket.advance(0.);
        }
    }

    pub fn retired(&mut self) -> Option<Box<Pass>> {
        if self.blend.done() {
            self.fading.take()
        } else {
            None
        }
    }

    pub fn silent(&self) -> bool {
        self.ticket.position().is_none() && !self.sounding
    }

    pub fn abort(&mut self) {
        self.ticket.finish();
        self.sounding = false;
    }

    pub fn fade_in(&mut self) {
        self.gain = Ramp::at(0.);
        self.gain.start(1., ramp_len(self.current.rate));
    }

    pub fn render(&mut self, l: &mut [f32; BLOCK], r: &mut [f32; BLOCK]) {
        let releasing = self.ticket.position().is_none();
        if releasing {
            if !self.sounding {
                return;
            }
            if self.gain.target() != 0. {
                self.gain.start(0., ramp_len(self.current.rate));
            }
        }
        let mut left = [0.; BLOCK];
        let mut right = [0.; BLOCK];
        let repeat = self.ticket.repeat;
        if self.current.frame == 0 && self.current.refresh {
            self.current.retrigger();
        }
        // Only one old pass may be sounding or awaiting off-thread disposal.
        // For very short loops keep the latest edit queued until that slot frees.
        let mut at = 0;
        if repeat
            && !releasing
            && self.fading.is_none()
            && self.current.schedule.length - self.current.frame < BLOCK as u64
            && let Some(next) = self.next.take()
        {
            at = (self.current.schedule.length - self.current.frame) as usize;
            self.current
                .render_span(true, &mut left[..at], &mut right[..at]);
            self.fading = Some(std::mem::replace(&mut self.current, next));
            self.blend = Ramp::at(1.);
            self.blend.start(0., ramp_len(self.current.rate));
        }
        self.current
            .render_span(repeat, &mut left[at..], &mut right[at..]);
        self.crossfade(&mut left[at..], &mut right[at..]);
        for i in 0..BLOCK {
            let gain = self.gain.tick();
            l[i] += left[i] * gain;
            r[i] += right[i] * gain;
        }
        self.sounding = !releasing || !self.gain.done();
        if releasing {
            return;
        }
        let pass = &self.current;
        if !self.ticket.repeat
            && pass.frame >= pass.schedule.length
            && pass.device.active_voices() == 0
        {
            // A natural end already followed the sampler envelope.
            self.abort();
        } else {
            self.ticket
                .advance((pass.frame as f64 / pass.schedule.length as f64).min(1.) as f32);
        }
    }

    fn crossfade(&mut self, left: &mut [f32], right: &mut [f32]) {
        let n = left.len().min(self.blend.remaining() as usize);
        if n == 0 {
            return;
        }
        let mut old_l = [0.; BLOCK];
        let mut old_r = [0.; BLOCK];
        self.fading
            .as_mut()
            .unwrap()
            .render_span(true, &mut old_l[..n], &mut old_r[..n]);
        for i in 0..n {
            let old = self.blend.tick();
            left[i] = left[i] * (1. - old) + old_l[i] * old;
            right[i] = right[i] * (1. - old) + old_r[i] * old;
        }
    }
}

#[cfg(feature = "test-hooks")]
impl SamplerPreview {
    #[doc(hidden)]
    pub fn slice_hits_for_test(
        state: &EngineState,
        channel: ChannelId,
        rate: f32,
    ) -> Vec<(u8, u64, u64)> {
        let instrument = &state.channel(channel).unwrap().instrument;
        let pass = Pass::edited(
            instrument.sample().unwrap().clone(),
            instrument.sampler_revision().cloned(),
            instrument.params(),
            rate,
            state,
        );
        pass.schedule
            .hits
            .iter()
            .map(|h| (h.key, h.at, h.end))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn foreign_parameter_indices_cannot_change_a_pass() {
        let audio = Arc::new(SampleBuf {
            rate: 48000.,
            l: vec![0.1; 128],
            r: vec![0.1; 128],
        });
        let mut pass = Pass::edited(audio, None, &[], 48000., &EngineState::default());
        let before = pass.sound.params;
        pass.param(sampler::SPEC.len() as u32, 0.5);
        pass.param(u32::MAX, 0.5);
        assert_eq!(pass.sound.params, before);
    }

    #[test]
    fn finished_ticket_cannot_be_revived_by_the_last_rendered_block() {
        let ticket = Ticket::new(
            NonZeroU64::MIN,
            ChannelId(1),
            1,
            SamplerPreview::Edited,
            true,
        );
        ticket.advance(0.5);
        assert_eq!(ticket.position(), Some(0.5));
        ticket.finish();
        ticket.advance(0.75);
        assert_eq!(ticket.position(), None);
    }
}
