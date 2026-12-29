use super::{SampleBuf, Voice, resample};
use std::{ops::Range, sync::Arc};

/// Maximum stored Full level gain (+80 dB), independent of the decoder.
pub const MAX_LEVEL: f32 = 10_000.0;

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

fn pitch_ratio(cents: i16) -> f64 {
    libm::pow(2.0, f64::from(cents) / 1200.0)
}

/// Map an Off boundary to the first output frame at or beyond it. A cut
/// belongs to the next trigger. Reverse changes play order inside the trim.
pub fn map_off_frame(frame: u64, source: Range<u64>, slot: Range<u64>, cents: i16) -> u64 {
    if frame >= source.end {
        return slot.end;
    }
    let distance = frame.saturating_sub(source.start);
    let elapsed = (distance as f64 / pitch_ratio(cents)).ceil() as u64;
    slot.start.saturating_add(elapsed).min(slot.end)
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
        tape * pitch_ratio(self.cents)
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
    Cancelled,
}

/// Prepared on the control side. One and Slices share the original PCM. Whole
/// uses one continuous buffer so joins never restart the instrument or its envelopes.
#[derive(Debug, PartialEq)]
pub struct RegionBank {
    audio: Arc<SampleBuf>,
    slots: Box<[(Region, f64)]>,
    by_key: [u8; MAX_REGIONS],
    pub(super) mode: KeyMode,
    preview_bpm: Option<f32>,
    one: Option<usize>,
    pub(super) trim: Option<Range<usize>>,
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
            peak.recip().min(MAX_LEVEL)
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
        Self::prepare_trimmed(source, slots, mode, fade_in, fade_out, level, None)
    }

    /// The saved trim always refers to original PCM, before timing and pitch.
    pub fn prepare_trimmed(
        source: Arc<SampleBuf>,
        slots: &[Region],
        mode: KeyMode,
        fade_in: usize,
        fade_out: usize,
        level: f32,
        trim: Option<Range<usize>>,
    ) -> Result<Self, RegionError> {
        Self::prepare_trimmed_cancellable(
            source,
            slots,
            mode,
            fade_in,
            fade_out,
            level,
            trim,
            &|| false,
        )
    }

    /// Control-side preparation. A superseded render releases its partial buffer.
    #[allow(clippy::too_many_arguments)]
    pub fn prepare_trimmed_cancellable(
        source: Arc<SampleBuf>,
        slots: &[Region],
        mode: KeyMode,
        fade_in: usize,
        fade_out: usize,
        level: f32,
        trim: Option<Range<usize>>,
        cancelled: &dyn Fn() -> bool,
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
        if !level.is_finite() || level <= 0. || level > MAX_LEVEL {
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
        if trim
            .as_ref()
            .is_some_and(|r| r.is_empty() || r.end > source.len())
        {
            return Err(RegionError::Range);
        }
        let playback_trim = if mode == KeyMode::Whole {
            trim.as_ref().map(|r| {
                let map = |frame: usize| {
                    let mut base = 0;
                    for s in slots {
                        let end = base + s.slot_frames;
                        if frame <= s.source.end {
                            return map_off_frame(
                                frame as u64,
                                s.source.start as u64..s.source.end as u64,
                                base as u64..end as u64,
                                s.cents,
                            ) as usize;
                        }
                        base = end;
                    }
                    total
                };
                map(r.start)..map(r.end)
            })
        } else {
            trim.clone()
        };
        let audio = if mode == KeyMode::Whole
            && (slots[0].source.start != 0
                || next != source.len()
                || slots.iter().any(|s| !s.unchanged()))
        {
            Arc::new(continuous(
                &source,
                slots,
                total,
                trim.as_ref(),
                playback_trim.clone().unwrap_or(0..total),
                cancelled,
            )?)
        } else {
            source
        };
        Ok(Self {
            audio,
            slots: slots.iter().map(|s| (s.clone(), s.rate())).collect(),
            by_key,
            mode,
            preview_bpm: None,
            one,
            // A fully discarded source tail still has a one-frame silent voice.
            trim: playback_trim.map(|r| {
                if r.is_empty() {
                    let start = r.start.min(total - 1);
                    start..start + 1
                } else {
                    r
                }
            }),
            level,
            fade_in,
            fade_out,
        })
    }

    /// Accepted sample tempo for scheduling preview notes. Voice rates are unchanged.
    pub fn with_preview_bpm(mut self, bpm: f32) -> Result<Self, RegionError> {
        if !(20.0..=400.0).contains(&bpm) {
            return Err(RegionError::Settings);
        }
        self.preview_bpm = Some(bpm);
        Ok(self)
    }

    pub fn preview_bpm(&self) -> Option<f32> {
        self.preview_bpm
    }

    pub fn mode(&self) -> KeyMode {
        self.mode
    }

    /// Source order, independent of the assigned MIDI keys.
    pub fn regions(&self) -> impl ExactSizeIterator<Item = &Region> {
        self.slots.iter().map(|(region, _)| region)
    }

    pub fn trim(&self) -> Option<Range<usize>> {
        self.trim.clone()
    }

    pub fn lookup(&self, key: u8) -> Option<&Region> {
        self.playback(key).map(|(slot, _)| slot)
    }

    /// The timing and cents ratio was computed when the bank was prepared.
    pub fn playback(&self, key: u8) -> Option<(&Region, f64)> {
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
    trim: Option<&Range<usize>>,
    output: Range<usize>,
    cancelled: &dyn Fn() -> bool,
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
        while channel.len() < total {
            if cancelled() {
                return Err(RegionError::Cancelled);
            }
            channel.resize((channel.len() + 262144).min(total), 0.);
        }
    }
    let release = (source.rate * 0.002).round() as usize;
    let mut gaps: Vec<Range<usize>> = Vec::new();
    let mut base = 0;
    for s in slots {
        if cancelled() {
            return Err(RegionError::Cancelled);
        }
        let trigger = base;
        base += s.slot_frames;
        let begin = trigger.max(output.start);
        let end = base.min(output.end);
        if begin >= end {
            continue;
        }
        let visible = match trim {
            Some(r) => s.source.start.max(r.start)..s.source.end.min(r.end),
            None => s.source.clone(),
        };
        let available = end - begin;
        let mut written = 0;
        if s.unchanged() && visible.len() == available {
            written = available;
            l[begin..end].copy_from_slice(&source.l[visible.clone()]);
            r[begin..end].copy_from_slice(&source.r[visible]);
        } else if !visible.is_empty() && !s.muted && s.gain > 0. {
            let speed = s.rate();
            let start = visible.start as f64;
            let limit = visible.end as f64;
            let mut voice = Voice {
                start,
                end: limit,
                step: if s.reverse { -speed } else { speed },
                bounded: true,
                ..Voice::OFF
            };
            let truncated = match s.timing {
                Timing::Off => end == base && speed * (available as f64) < visible.len() as f64,
                // Avoid a false tail fade from rounding the exact fit ratio.
                Timing::Tape => s.cents < 0,
            };
            for i in 0..available {
                if i.is_multiple_of(16384) && cancelled() {
                    return Err(RegionError::Cancelled);
                }
                let distance = i as f64 * speed;
                if distance >= visible.len() as f64 {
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
                if truncated && available > 1 {
                    gain *= fade(available - 1 - i, release.min(available - 1));
                }
                l[begin + i] = x * gain;
                r[begin + i] = y * gain;
                written += 1;
            }
            if truncated && written == available {
                // A cut tail ends at zero. Correct the next attack even without padding.
                gaps.push(end..end);
            }
        }
        if written < available {
            let at = begin + written;
            if let Some(last) = gaps.last_mut()
                && last.end == at
            {
                last.end = end;
            } else {
                gaps.push(at..end);
            }
        }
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
            if gap.start > output.start {
                let last = channel[gap.start - 1];
                let n = release.min(output.end - gap.start);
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
