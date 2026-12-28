use super::{Device, NoteEvent, SampleBuf, Sampler, Voice, resample};
use std::{ops::Range, sync::Arc};

const FIRST_KEY: u8 = 60;
const MAX_REGIONS: usize = 64;
const UNMAPPED: u8 = u8::MAX;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyMode {
    Slices,
    One(u64),
    Whole,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Timing {
    Off,
    Tape,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Region {
    pub id: u64,
    pub key: u8,
    /// Half-open range in the untrimmed original. Start and End apply at note-on.
    pub source: Range<usize>,
    /// Continuous duration in frames at the source rate.
    pub slot_frames: usize,
    pub timing: Timing,
    pub cents: i16,
    /// Linear amplitude, 0 to +6 dB.
    pub gain: f32,
    pub muted: bool,
    pub reverse: bool,
    /// Source frames measured back from the end in play order.
    pub fade_out: usize,
}

impl Region {
    pub fn new(id: u64, key: u8, source: Range<usize>) -> Self {
        Self {
            id,
            key,
            slot_frames: source.len(),
            source,
            timing: Timing::Off,
            cents: 0,
            gain: 1.0,
            muted: false,
            reverse: false,
            fade_out: 0,
        }
    }

    fn rate(&self) -> f64 {
        let tape = match self.timing {
            Timing::Off => 1.0,
            Timing::Tape => self.source.len() as f64 / self.slot_frames as f64,
        };
        tape * libm::pow(2.0, f64::from(self.cents) / 1200.0)
    }

    fn unchanged(&self) -> bool {
        !self.reverse
            && !self.muted
            && self.gain == 1.0
            && self.cents == 0
            && self.source.len() == self.slot_frames
            && self.fade_out == 0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegionError {
    Source,
    Count,
    Range,
    Identity,
    Settings,
    MissingSlice,
    Capacity,
}

/// Prepared on the control side. One and Slices share the original PCM. Whole
/// uses one continuous buffer so joins never restart the instrument or its envelopes.
#[derive(Debug, PartialEq)]
pub struct RegionBank {
    audio: Arc<SampleBuf>,
    slots: Box<[(Region, f64)]>,
    by_key: [u8; MAX_REGIONS],
    pub(super) mode: KeyMode,
    one: Option<usize>,
    pub(super) level: f32,
    pub(super) fade_in: usize,
    pub(super) fade_out: usize,
}

impl SampleBuf {
    /// Measure once on the control side when enabling Full level.
    pub fn peak(&self) -> f32 {
        self.l
            .iter()
            .chain(&self.r)
            .fold(0.0f32, |peak, x| peak.max(x.abs()))
    }

    pub fn full_level(&self) -> f32 {
        let peak = self.peak();
        if peak == 0.0 {
            1.0
        } else {
            peak.recip().min(f32::MAX)
        }
    }
}

impl RegionBank {
    pub fn new(
        source: Arc<SampleBuf>,
        slots: &[Region],
        mode: KeyMode,
    ) -> Result<Self, RegionError> {
        Self::prepare(source, slots, mode, 0, 0, 1.0)
    }

    pub fn prepare(
        source: Arc<SampleBuf>,
        slots: &[Region],
        mode: KeyMode,
        fade_in: usize,
        fade_out: usize,
        level: f32,
    ) -> Result<Self, RegionError> {
        if slots.is_empty() || slots.len() > MAX_REGIONS {
            return Err(RegionError::Count);
        }
        let max_frames = (source.rate * 600.) as usize;
        if !(8000.0..=384000.0).contains(&source.rate)
            || source.is_empty()
            || source.len() != source.r.len()
            || source.len() > max_frames
            || !source.l.iter().chain(&source.r).all(|s| s.is_finite())
        {
            return Err(RegionError::Source);
        }
        let mut by_key = [UNMAPPED; MAX_REGIONS];
        let mut total = 0usize;
        let mut next = slots[0].source.start;
        for (i, s) in slots.iter().enumerate() {
            if s.source.is_empty()
                || s.source.start != next
                || s.source.end > source.len()
                || s.slot_frames == 0
                || s.fade_out > s.source.len()
                || (s.timing == Timing::Tape
                    && !(0.5..=2.0).contains(&(s.slot_frames as f64 / s.source.len() as f64)))
            {
                return Err(RegionError::Range);
            }
            next = s.source.end;
            total = total
                .checked_add(s.slot_frames)
                .filter(|&n| n <= max_frames)
                .ok_or(RegionError::Capacity)?;
            if !(-1200..=1200).contains(&s.cents)
                || !(0.0..=crate::db_to_gain(6.0)).contains(&s.gain)
            {
                return Err(RegionError::Settings);
            }
            let index = s.key.wrapping_sub(FIRST_KEY) as usize;
            if index >= MAX_REGIONS
                || by_key[index] != UNMAPPED
                || slots[..i].iter().any(|r| r.id == s.id)
            {
                return Err(RegionError::Identity);
            }
            by_key[index] = i as u8;
        }
        let one = match mode {
            KeyMode::One(id) => Some(
                slots
                    .iter()
                    .position(|s| s.id == id)
                    .ok_or(RegionError::MissingSlice)?,
            ),
            _ => None,
        };
        if !level.is_finite() || level <= 0. || slots.iter().any(|s| !(level * s.gain).is_finite())
        {
            return Err(RegionError::Settings);
        }
        let length = if mode == KeyMode::Whole {
            total
        } else {
            source.len()
        };
        if fade_in > length || fade_out > length {
            return Err(RegionError::Range);
        }
        let audio = if mode == KeyMode::Whole
            && (slots[0].source.start != 0
                || next != source.len()
                || slots.iter().any(|s| !s.unchanged()))
        {
            Arc::new(continuous(&source, slots, total)?)
        } else {
            source
        };
        Ok(Self {
            audio,
            slots: slots.iter().map(|s| (s.clone(), s.rate())).collect(),
            by_key,
            mode,
            one,
            level,
            fade_in,
            fade_out,
        })
    }

    pub fn lookup(&self, key: u8) -> Option<&Region> {
        self.playback(key).map(|(slot, _)| slot)
    }

    /// The timing and cents ratio was computed when the bank was prepared.
    pub(super) fn playback(&self, key: u8) -> Option<(&Region, f64)> {
        let index = match self.mode {
            KeyMode::Slices => *self.by_key.get(key.checked_sub(FIRST_KEY)? as usize)? as usize,
            KeyMode::One(_) => self.one?,
            KeyMode::Whole => return None,
        };
        self.slots.get(index).map(|(slot, rate)| (slot, *rate))
    }

    pub fn audio(&self) -> &Arc<SampleBuf> {
        &self.audio
    }
}

fn fade(distance: usize, length: usize) -> f32 {
    if distance >= length {
        1.0
    } else {
        distance as f32 / length as f32
    }
}

fn continuous(
    source: &SampleBuf,
    slots: &[Region],
    total: usize,
) -> Result<SampleBuf, RegionError> {
    const MAX_FRAMES: usize = 512 * 1024 * 1024 / size_of::<[f32; 2]>();
    if total > MAX_FRAMES {
        return Err(RegionError::Capacity);
    }
    let mut l = Vec::new();
    let mut r = Vec::new();
    for channel in [&mut l, &mut r] {
        channel
            .try_reserve_exact(total)
            .map_err(|_| RegionError::Capacity)?;
        channel.resize(total, 0.);
    }
    let release = (source.rate * 0.002).round() as usize;
    let mut gaps: Vec<Range<usize>> = Vec::new();
    let mut base = 0;
    for s in slots {
        let end = base + s.slot_frames;
        let mut written = 0;
        if s.unchanged() {
            written = s.slot_frames;
            l[base..end].copy_from_slice(&source.l[s.source.clone()]);
            r[base..end].copy_from_slice(&source.r[s.source.clone()]);
        } else if !s.muted && s.gain > 0. {
            let speed = s.rate();
            let start = s.source.start as f64;
            let limit = s.source.end as f64;
            let mut voice = Voice {
                start,
                end: limit,
                step: if s.reverse { -speed } else { speed },
                bounded: true,
                ..Voice::OFF
            };
            let truncated = match s.timing {
                Timing::Off => speed * (s.slot_frames as f64) < s.source.len() as f64,
                // Avoid a false tail fade from rounding the exact fit ratio.
                Timing::Tape => s.cents < 0,
            };
            for i in 0..s.slot_frames {
                let distance = i as f64 * speed;
                if distance >= s.source.len() as f64 {
                    break;
                }
                voice.pos = if s.reverse {
                    limit - 1. - distance
                } else {
                    start + distance
                };
                let (x, y) = resample::read_voice::<true>(source, &voice);
                let mut gain = s.gain;
                if s.fade_out > 0 {
                    gain *= (voice.distance_to_edge() / s.fade_out as f64).clamp(0.0, 1.0) as f32;
                }
                if truncated && s.slot_frames > 1 {
                    gain *= fade(s.slot_frames - 1 - i, release.min(s.slot_frames - 1));
                }
                l[base + i] = x * gain;
                r[base + i] = y * gain;
                written += 1;
            }
            if truncated && written == s.slot_frames {
                // A cut tail ends at zero. Correct the next attack even without padding.
                gaps.push(end..end);
            }
        }
        if written < s.slot_frames {
            let at = base + written;
            if let Some(last) = gaps.last_mut()
                && last.end == at
            {
                last.end = end;
            } else {
                gaps.push(at..end);
            }
        }
        base = end;
    }
    // Work backwards so overlapping corrections always measure the unmodified
    // endpoints. Even a one-frame gap gets the full two milliseconds of decay.
    for gap in gaps.into_iter().rev() {
        for channel in [&mut l, &mut r] {
            if let Some(&first) = channel.get(gap.end)
                && first != 0.0
            {
                for (i, x) in channel[gap.end..].iter_mut().take(release).enumerate() {
                    *x -= first * (1.0 - fade(i, release));
                }
            }
            if gap.start > 0 {
                let last = channel[gap.start - 1];
                let n = release.min(channel.len() - gap.start);
                for (i, x) in channel[gap.start..].iter_mut().take(n).enumerate() {
                    *x += last * (1.0 - fade(i + 1, n));
                }
            }
        }
    }
    if !l.iter().chain(&r).all(|s| s.is_finite()) {
        return Err(RegionError::Source);
    }
    Ok(SampleBuf {
        rate: source.rate,
        l,
        r,
    })
}

pub struct RegionSampler {
    sampler: Sampler,
    bank: Arc<RegionBank>,
}

impl RegionSampler {
    pub fn new(sample_rate: f32, bank: Arc<RegionBank>) -> Self {
        let mut sampler = Sampler::new(sample_rate);
        sampler.set_sample(Some(Arc::clone(bank.audio())));
        Self { sampler, bank }
    }

    pub fn active_voices(&self) -> usize {
        self.sampler.active_voices()
    }
}

impl Device for RegionSampler {
    fn set_param(&mut self, index: u32, value: f32) {
        self.sampler.set_param(index, value);
    }
    fn process(
        &mut self,
        l: &mut [f32],
        r: &mut [f32],
        _: Option<(&[f32], &[f32])>,
        events: &[NoteEvent],
    ) {
        self.sampler
            .render_bank::<false, true>(l, r, events, Some(&self.bank));
    }
    fn reset(&mut self) {
        self.sampler.reset();
    }
    fn choke(&mut self) {
        self.sampler.choke();
    }
}
