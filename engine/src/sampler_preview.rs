//! A private live player. Only the channel's output path is shared with the song.
use crate::{BLOCK, ChannelId, ControlError, Instrument};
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

struct Schedule {
    hits: Vec<Hit>,
    length: u64,
}

impl Schedule {
    fn new(sound: &Sound, rate: f32, mode: SamplerPreview) -> Self {
        let bank = sound.bank.as_deref();
        if let Some(bank) = bank.filter(|b| b.mode() == KeyMode::Slices) {
            let scale = f64::from(rate) / f64::from(bank.audio().rate);
            let trim = Self::trim(sound);
            // Map the two trim edges with the same Off rule as the editor.
            // Quantize absolute offsets only once, preserving muted gaps.
            let mut start = 0;
            let mut hits = Vec::with_capacity(bank.regions().len());
            let mut origin = None;
            let mut length = 1;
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
                let base = *origin.get_or_insert_with(|| boundary(lo));
                let at = ((boundary(lo) - base) as f64 * scale).round() as u64;
                let end = ((boundary(hi) - base) as f64 * scale).round() as u64;
                length = length.max(end);
                if end > at && !r.muted && r.gain > 0. {
                    hits.push(Hit {
                        at,
                        end,
                        key: r.key,
                    });
                }
            }
            return Self { hits, length };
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
        let scale = f64::from(rate) / f64::from(audio.rate);
        let trim = Self::trim(sound);
        let mut pitch = f64::from(p[1]) + f64::from(p[2]) / 100.;
        if let SamplerPreview::OriginalKey(k) = mode {
            pitch = f64::from(k) - 60.;
        }
        let mut frames = trim.len();
        if let Some(region) = bank.and_then(|b| b.lookup(key)) {
            frames = trim
                .end
                .min(region.source.end)
                .saturating_sub(trim.start.max(region.source.start));
            pitch += f64::from(region.cents) / 100.;
            if region.timing == sampler::Timing::Tape {
                frames = (frames as f64 * region.slot_frames as f64 / region.source.len() as f64)
                    .round() as usize;
            }
        }
        let length = ((frames as f64 * scale / libm::pow(2., pitch / 12.)).ceil() as u64).max(1);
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
    ) -> Box<Self> {
        Self::prepare(Sound::new(pcm, bank, params), rate, SamplerPreview::Edited)
    }

    fn prepare(sound: Sound, rate: f32, mode: SamplerPreview) -> Box<Self> {
        let mut device = Sampler::new(rate);
        device.set_sample(Some(sound.pcm.clone()));
        if let Some(bank) = &sound.bank {
            device.set_revision(bank.clone());
        }
        for (i, &v) in sound.params.iter().enumerate() {
            device.set_param(i as u32, v);
        }
        let schedule = Schedule::new(&sound, rate, mode);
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
            self.sound.params[index as usize] = value;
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
    waiting: bool,
}

impl Player {
    pub fn new(
        ticket: Ticket,
        instrument: &Instrument,
        rate: f32,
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
        let current = Pass::prepare(sound, rate, ticket.mode);
        Ok(Box::new(Self {
            ticket,
            current,
            next: None,
            waiting: false,
        }))
    }

    pub fn param(&mut self, index: u32, value: f32) {
        self.current.param(index, value);
        if self.waiting
            && let Some(next) = &mut self.next
        {
            next.param(index, value);
        }
    }

    pub fn stage(&mut self, next: &mut Option<Box<Pass>>) {
        if next.is_some() {
            std::mem::swap(&mut self.next, next);
            self.waiting = true;
        }
    }

    // With the device parked, queued parameter changes and bank updates are
    // folded into the mirror. Keep this pass pinned and refresh the next one.
    pub fn rebuild(&mut self, rate: f32, instrument: &Instrument) {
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
                    Pass::edited(sample.clone(), latest.cloned(), instrument.params(), rate)
                });
                self.waiting = self.next.is_some();
            }
        }
        if rate != self.current.rate {
            self.current = Pass::prepare(self.current.sound.clone(), rate, self.ticket.mode);
            self.ticket.advance(0.);
        }
    }

    pub fn retired(&mut self) -> Option<Box<Pass>> {
        if self.waiting { None } else { self.next.take() }
    }

    pub fn render(&mut self, l: &mut [f32; BLOCK], r: &mut [f32; BLOCK]) {
        let mut left = [0.; BLOCK];
        let mut right = [0.; BLOCK];
        let mut at = 0;
        while at < BLOCK {
            if self.ticket.repeat && self.current.frame == self.current.schedule.length {
                if self.waiting {
                    std::mem::swap(&mut self.current, self.next.as_mut().unwrap());
                    self.waiting = false;
                }
                self.current.retrigger();
            } else if self.current.frame == 0 && self.current.refresh {
                self.current.retrigger();
            }
            let pass = &mut self.current;
            let n = if self.ticket.repeat {
                (pass.schedule.length - pass.frame).min((BLOCK - at) as u64) as usize
            } else {
                BLOCK - at
            };
            pass.render(&mut left[at..at + n], &mut right[at..at + n]);
            at += n;
        }
        for i in 0..BLOCK {
            l[i] += left[i];
            r[i] += right[i];
        }
        let pass = &self.current;
        if !self.ticket.repeat
            && pass.frame >= pass.schedule.length
            && pass.device.active_voices() == 0
        {
            self.ticket.finish();
        } else {
            self.ticket
                .advance((pass.frame as f64 / pass.schedule.length as f64).min(1.) as f32);
        }
    }
}
