use crate::music::Section;
use std::ops::Range;
use std::sync::atomic::{AtomicBool, Ordering};

pub const WARP_VERSION: u32 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WarpMode {
    Tape,
    Music,
    Drums,
}

#[derive(Clone, Copy)]
pub struct StereoView<'a> {
    pub left: &'a [f32],
    pub right: &'a [f32],
    pub rate: u32,
}

#[derive(Clone, Debug)]
pub struct RenderPlan {
    pub version: u32,
    pub mode: WarpMode,
    /// Absolute frame boundaries at the input rate, including zero and the end.
    pub source: Vec<u64>,
    pub destination: Vec<u64>,
    /// Source trim, before any timing or pitch adjustment.
    pub trim: Range<u64>,
    /// One pitch in cents per interval.
    pub cents: Vec<i16>,
    /// Sorted protected attacks in source frames. Frame zero is implicit.
    pub hits: Vec<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RenderError {
    InvalidInput,
    InvalidPlan { interval: usize },
    UnsupportedVersion,
    Cancelled,
    NonFinite,
    Processor,
}

pub(crate) fn check(cancel: &AtomicBool) -> Result<(), RenderError> {
    if cancel.load(Ordering::Relaxed) {
        Err(RenderError::Cancelled)
    } else {
        Ok(())
    }
}

#[derive(Debug)]
pub(crate) struct Stereo {
    pub left: Vec<f32>,
    pub right: Vec<f32>,
}

impl Stereo {
    pub fn new(frames: usize) -> Self {
        Self {
            left: Vec::with_capacity(frames),
            right: Vec::with_capacity(frames),
        }
    }
    pub fn view(&self, rate: u32) -> StereoView<'_> {
        StereoView {
            left: &self.left,
            right: &self.right,
            rate,
        }
    }
}

#[derive(Debug)]
pub struct PreparedAudio {
    version: u32,
    pcm: Stereo,
    rate: u32,
    boundaries: Vec<u64>,
    trim: Range<u64>,
}

impl PreparedAudio {
    pub fn into_planes(self) -> (Vec<f32>, Vec<f32>) {
        (self.pcm.left, self.pcm.right)
    }
    pub fn version(&self) -> u32 {
        self.version
    }
    pub fn rate(&self) -> u32 {
        self.rate
    }
    pub fn frames(&self) -> usize {
        self.pcm.left.len()
    }
    pub fn left(&self) -> &[f32] {
        &self.pcm.left
    }
    pub fn right(&self) -> &[f32] {
        &self.pcm.right
    }
    pub fn boundaries(&self) -> &[u64] {
        &self.boundaries
    }
    pub fn trim(&self) -> Range<u64> {
        self.trim.clone()
    }
}

pub(crate) fn pitch(cents: i16) -> f64 {
    libm::exp2(f64::from(cents) / 1200.)
}

fn finite(
    input: StereoView<'_>,
    cancel: &AtomicBool,
    error: RenderError,
) -> Result<(), RenderError> {
    for channel in [input.left, input.right] {
        for block in channel.chunks(1024) {
            check(cancel)?;
            if block.iter().any(|s| !s.is_finite()) {
                return Err(error);
            }
        }
    }
    Ok(())
}

const BOUNDARIES: usize = 65;
const HITS: usize = 63;
const CUTS: usize = BOUNDARIES + HITS;

/// No heap allocation until admission. The original PCM is owned by the caller.
#[derive(Debug)]
pub struct ResolvedWarp {
    version: u32,
    mode: WarpMode,
    input_frames: usize,
    input_rate: u32,
    converted_frames: usize,
    rate: u32,
    dest: [u64; BOUNDARIES],
    count: usize,
    trim: Range<u64>,
    sections: [Section; CUTS - 1],
    section_count: usize,
}

impl ResolvedWarp {
    pub fn version(&self) -> u32 {
        self.version
    }
    pub fn rate(&self) -> u32 {
        self.rate
    }
    pub fn frames(&self) -> usize {
        self.dest[self.count - 1] as usize
    }
    pub fn boundaries(&self) -> &[u64] {
        &self.dest[..self.count]
    }
    pub fn trim(&self) -> Range<u64> {
        self.trim.clone()
    }
    fn capacity(&self) -> usize {
        self.frames()
            + match self.mode {
                WarpMode::Music => 3 * (self.rate as usize / 200),
                WarpMode::Drums => self.rate as usize / 200 + 1,
                WarpMode::Tape => 0,
            }
    }
    /// Retained heap bytes, including any spare samples at the end of the vectors.
    pub fn result_bytes(&self) -> usize {
        self.capacity() * size_of::<[f32; 2]>() + size_of_val(self.boundaries())
    }
    /// Peak temporary heap bytes. Sessions and phase tables are used serially.
    pub fn scratch_bytes(&self) -> usize {
        let conversion = if self.rate == self.input_rate {
            0
        } else {
            self.converted_frames * size_of::<[f32; 2]>()
        };
        // A 96 kHz portable session including FFT plans uses <17.5 MB.
        let session = if self.mode == WarpMode::Tape {
            0
        } else {
            18 * 1024 * 1024
        };
        // Rounding can leave a single output frame for just under 1.5
        // nominal frames at 8:1. Even the shortest Tape slot stays below 12:1.
        let table = 2 * 12 * 12 * PHASES * size_of::<f64>();
        // Attack, overlap, pitch choices, transfer blocks and gap list.
        conversion + session + table + 256 * 1024
    }
}

impl RenderPlan {
    pub fn resolve(&self, frames: usize, input_rate: u32) -> Result<ResolvedWarp, RenderError> {
        let n = frames as u64;
        let limit = u64::from(input_rate) * 600;
        if !(8000..=384000).contains(&input_rate) || n == 0 || n > limit {
            return Err(RenderError::InvalidInput);
        }
        if self.version != WARP_VERSION {
            return Err(RenderError::UnsupportedVersion);
        }
        let invalid = |interval| RenderError::InvalidPlan { interval };
        let count = self.source.len();
        if !(2..=BOUNDARIES).contains(&count)
            || self.destination.len() != count
            || self.cents.len() != count - 1
            || self.source[0] != 0
            || self.destination[0] != 0
        {
            return Err(invalid(0));
        }
        let rate = if (32000..=192000).contains(&input_rate) {
            input_rate
        } else {
            48000
        };
        let convert =
            |f: u64| (f * u64::from(rate) + u64::from(input_rate) / 2) / u64::from(input_rate);
        let mut source = [0; BOUNDARIES];
        let mut dest = [0; BOUNDARIES];
        for i in 1..count {
            let s = self.source[i];
            let d = self.destination[i];
            if s <= self.source[i - 1]
                || s > n
                || d <= self.destination[i - 1]
                || d > limit
                || !(-1200..=1200).contains(&self.cents[i - 1])
            {
                return Err(invalid(i - 1));
            }
            let len = s - self.source[i - 1];
            source[i] = convert(s);
            dest[i] = convert(d);
            if !(len.div_ceil(2)..=2 * len).contains(&(d - self.destination[i - 1]))
                || source[i] <= source[i - 1]
                || dest[i] <= dest[i - 1]
            {
                return Err(invalid(i - 1));
            }
        }
        if self.source[count - 1] != n {
            return Err(invalid(count - 2));
        }
        let interval = |f| (self.source.partition_point(|&x| x <= f) - 1).min(count - 2);
        if self.trim.is_empty() || self.trim.end > n {
            return Err(invalid(interval(self.trim.start)));
        }
        // Map in the original interval, rounding only the final output frame.
        let project = |f: u64| {
            let i = self.source.partition_point(|&x| x < f).max(1);
            let len = self.source[i] - self.source[i - 1];
            let pos = self.destination[i - 1] * len
                + (f - self.source[i - 1]) * (self.destination[i] - self.destination[i - 1]);
            let den = u128::from(len) * u128::from(input_rate);
            ((u128::from(pos) * u128::from(rate) + den / 2) / den) as u64
        };
        // Keep a subframe selection inside its last source interval, even
        // when both ends round onto the following cut.
        let limit = dest[interval(self.trim.end - 1) + 1];
        let start = project(self.trim.start).min(limit - 1);
        let trim = start..project(self.trim.end).max(start + 1);
        let mut cuts = [(0, 0, false); CUTS];
        for i in 0..count {
            cuts[i] = (source[i], dest[i], false);
        }
        let mut used = count;
        if self.mode == WarpMode::Drums {
            for (i, &hit) in self.hits.iter().enumerate() {
                if i >= HITS || hit >= n || (i > 0 && hit < self.hits[i - 1]) {
                    return Err(invalid(interval(hit)));
                }
                let (s, d) = (convert(hit), project(hit));
                if let Some(cut) = cuts[..used].iter_mut().find(|c| c.0 == s || c.1 == d) {
                    cut.2 = true;
                } else {
                    cuts[used] = (s, d, true);
                    used += 1;
                }
            }
            cuts[..used].sort_unstable();
        }
        let mut sections: [Section; CUTS - 1] = std::array::from_fn(|_| Section::default());
        let mut section_count = 0;
        for pair in cuts[..used].windows(2) {
            let (s, d, protected) = pair[0];
            let i = source[..count].partition_point(|&x| x <= s) - 1;
            let section = Section {
                source: s as usize..pair[1].0 as usize,
                dest: d as usize..pair[1].1 as usize,
                protected,
                cents: self.cents[i],
                tempo: (self.source[i + 1] - self.source[i]) as f64
                    / (self.destination[i + 1] - self.destination[i]) as f64,
            };
            if let Some(last) = sections[..section_count].last_mut()
                && self.mode != WarpMode::Tape
                && !protected
                && last.cents == section.cents
                && last.tempo == section.tempo
            {
                last.source.end = section.source.end;
                last.dest.end = section.dest.end;
            } else {
                sections[section_count] = section;
                section_count += 1;
            }
        }
        Ok(ResolvedWarp {
            version: self.version,
            mode: self.mode,
            input_frames: frames,
            input_rate,
            converted_frames: source[count - 1] as usize,
            rate,
            dest,
            count,
            trim,
            sections,
            section_count,
        })
    }
}

// A shared phase table keeps both channels on the same sampling clock.
// Widen the low-pass kernel when decimating, including 384 kHz → 48 kHz.
const PHASES: usize = 512;
pub(crate) struct Resampler {
    radius: usize,
    weights: Vec<f64>,
}

impl Resampler {
    pub fn new(step: f64) -> Self {
        let scale = step.max(1.);
        let radius = (12. * scale).ceil() as usize;
        let mut weights = Vec::with_capacity(2 * radius * PHASES);
        let sinc = |x: f64| if x == 0. { 1. } else { libm::sin(x) / x };
        for phase in 0..PHASES {
            let start = weights.len();
            for tap in 0..2 * radius {
                let t = tap as f64 + 1. - radius as f64 - phase as f64 / PHASES as f64;
                let x = std::f64::consts::PI * t;
                weights.push(sinc(x / scale) * sinc(x / radius as f64));
            }
            let sum: f64 = weights[start..].iter().sum();
            for w in &mut weights[start..] {
                *w /= sum;
            }
        }
        Self { radius, weights }
    }

    pub fn sample(&self, input: StereoView<'_>, at: f64) -> [f32; 2] {
        let pos = (at * PHASES as f64).round() as usize;
        let start = pos / PHASES + 1;
        let offset = (pos % PHASES) * 2 * self.radius;
        let mut l = 0.;
        let mut r = 0.;
        for (tap, &w) in self.weights[offset..offset + 2 * self.radius]
            .iter()
            .enumerate()
        {
            let i = (start + tap)
                .saturating_sub(self.radius)
                .min(input.left.len() - 1);
            l += w * f64::from(input.left[i]);
            r += w * f64::from(input.right[i]);
        }
        [l as f32, r as f32]
    }
}

fn resample(
    input: StereoView<'_>,
    from: Range<u64>,
    to: usize,
    out: &mut Stereo,
    cancel: &AtomicBool,
) -> Result<(), RenderError> {
    let step = (from.end - from.start) as f64 / to as f64;
    let filter = (step != 1.).then(|| Resampler::new(step));
    for i in 0..to {
        if i % 1024 == 0 {
            check(cancel)?;
        }
        let [l, r] = if let Some(filter) = &filter {
            filter.sample(input, from.start as f64 + i as f64 * step)
        } else {
            let j = from.start as usize + i;
            [input.left[j], input.right[j]]
        };
        out.left.push(l);
        out.right.push(r);
    }
    Ok(())
}

fn tape(
    input: StereoView<'_>,
    sections: &[Section],
    out: &mut Stereo,
    cancel: &AtomicBool,
) -> Result<(), RenderError> {
    let release = (input.rate as f32 * 0.002).round() as usize;
    let mut gaps = Vec::with_capacity(sections.len());
    for section in sections {
        let span = section.source.clone();
        let slot = section.dest.len();
        let pitch_cents = section.cents;
        let speed = span.len() as f64 / slot as f64 * libm::pow(2., f64::from(pitch_cents) / 1200.);
        let filter = (speed != 1.).then(|| Resampler::new(speed));
        let audio = StereoView {
            left: &input.left[span.clone()],
            right: &input.right[span.clone()],
            rate: input.rate,
        };
        let mut written = 0;
        for j in 0..slot {
            if j % 1024 == 0 {
                check(cancel)?;
            }
            let at = j as f64 * speed;
            let [l, r] = if at < span.len() as f64 {
                written += 1;
                if let Some(filter) = &filter {
                    filter.sample(audio, at)
                } else {
                    [audio.left[j], audio.right[j]]
                }
            } else {
                [0., 0.]
            };
            let gain = if pitch_cents < 0 && slot > 1 {
                ((slot - 1 - j) as f32 / release.min(slot - 1) as f32).min(1.)
            } else {
                1.
            };
            out.left.push(l * gain);
            out.right.push(r * gain);
        }
        if written < slot || pitch_cents < 0 {
            gaps.push(section.dest.start + written..section.dest.end);
        }
    }
    // As in the continuous sampler, measure unmodified endpoints in reverse.
    // Even a one-frame gap gets the whole release, overlapping the next slot.
    for gap in gaps.into_iter().rev() {
        for channel in [&mut out.left, &mut out.right] {
            if let Some(&first) = channel.get(gap.end) {
                for (i, x) in channel[gap.end..].iter_mut().take(release).enumerate() {
                    *x -= first * (1. - i as f32 / release as f32);
                }
            }
            let last = channel[gap.start - 1];
            let n = release.min(channel.len() - gap.start);
            for (i, x) in channel[gap.start..].iter_mut().take(n).enumerate() {
                *x += last * (1. - (i + 1) as f32 / n as f32);
            }
        }
    }
    Ok(())
}

pub fn prepare_warp(
    input: StereoView<'_>,
    geo: ResolvedWarp,
    cancel: &AtomicBool,
) -> Result<PreparedAudio, RenderError> {
    check(cancel)?;
    if input.left.len() != geo.input_frames
        || input.right.len() != geo.input_frames
        || input.rate != geo.input_rate
    {
        return Err(RenderError::InvalidInput);
    }
    finite(input, cancel, RenderError::InvalidInput)?;
    let converted;
    let input = if input.rate == geo.rate {
        input
    } else {
        let frames = geo.converted_frames;
        let mut buf = Stereo::new(frames);
        resample(input, 0..input.left.len() as u64, frames, &mut buf, cancel)?;
        converted = buf;
        converted.view(geo.rate)
    };
    let mut pcm = Stereo::new(geo.capacity());
    let sections = &geo.sections[..geo.section_count];
    match geo.mode {
        WarpMode::Drums => crate::drums::drums(input, sections, &mut pcm, cancel)?,
        WarpMode::Music => crate::music::music(input, sections, &mut pcm, cancel)?,
        WarpMode::Tape => tape(input, sections, &mut pcm, cancel)?,
    }
    finite(pcm.view(geo.rate), cancel, RenderError::NonFinite)?;
    check(cancel)?;
    Ok(PreparedAudio {
        pcm,
        rate: geo.rate,
        boundaries: geo.boundaries().to_vec(),
        version: geo.version,
        trim: geo.trim,
    })
}
