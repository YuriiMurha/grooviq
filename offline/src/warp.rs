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
    InvalidPlan,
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
    pcm: Stereo,
    rate: u32,
    boundaries: Vec<u64>,
    trim: Range<u64>,
}

impl PreparedAudio {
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

fn finite(input: StereoView<'_>, cancel: &AtomicBool) -> Result<(), RenderError> {
    for channel in [input.left, input.right] {
        for block in channel.chunks(1024) {
            check(cancel)?;
            if block.iter().any(|s| !s.is_finite()) {
                return Err(RenderError::NonFinite);
            }
        }
    }
    Ok(())
}

fn valid_spans(source: &[u64], dest: &[u64]) -> bool {
    source.windows(2).zip(dest.windows(2)).all(|(s, d)| {
        s[0] < s[1]
            && d[0] < d[1]
            && ((s[1] - s[0]).div_ceil(2)..=2 * (s[1] - s[0])).contains(&(d[1] - d[0]))
    })
}

fn map(frame: u64, source: &[u64], dest: &[u64]) -> u64 {
    match source.binary_search(&frame) {
        Ok(i) => dest[i],
        Err(i) => {
            let len = source[i] - source[i - 1];
            dest[i - 1] + ((frame - source[i - 1]) * (dest[i] - dest[i - 1]) + len / 2) / len
        }
    }
}

struct Geometry {
    rate: u32,
    source: Vec<u64>,
    dest: Vec<u64>,
    trim: Range<u64>,
    hits: Vec<u64>,
}

impl Geometry {
    fn sections(&self, plan: &RenderPlan) -> Vec<Section> {
        let mut cuts = self.source.clone();
        let drums = plan.mode == WarpMode::Drums;
        if drums {
            cuts.extend_from_slice(&self.hits);
            cuts.sort_unstable();
            cuts.dedup();
        }
        let mut sections: Vec<Section> = Vec::new();
        for pair in cuts.windows(2) {
            let i = self.source.partition_point(|&f| f <= pair[0]) - 1;
            let at = |f| map(f, &self.source, &self.dest) as usize;
            // A protected hit splits an already validated interval. Both pieces
            // inherit its speed even when rounding gives one a half-frame less.
            let section = Section {
                source: pair[0] as usize..pair[1] as usize,
                dest: at(pair[0])..at(pair[1]),
                cents: plan.cents[i],
                tempo: (self.source[i + 1] - self.source[i]) as f64
                    / (self.dest[i + 1] - self.dest[i]) as f64,
            };
            let protected = drums && self.hits.binary_search(&pair[0]).is_ok();
            if let Some(last) = sections.last_mut()
                && !protected
                && last.cents == section.cents
                && last.tempo == section.tempo
            {
                last.source.end = section.source.end;
                last.dest.end = section.dest.end;
            } else {
                sections.push(section);
            }
        }
        sections
    }
}

impl RenderPlan {
    fn resolve(&self, input: StereoView<'_>) -> Result<Geometry, RenderError> {
        let n = input.left.len() as u64;
        let limit = u64::from(input.rate) * 600;
        if !(8000..=384000).contains(&input.rate)
            || n == 0
            || n > limit
            || input.left.len() != input.right.len()
        {
            return Err(RenderError::InvalidInput);
        }
        if self.version != WARP_VERSION {
            return Err(RenderError::UnsupportedVersion);
        }
        if !(2..=65).contains(&self.source.len())
            || self.source.len() != self.destination.len()
            || self.cents.len() != self.source.len() - 1
            || self.cents.iter().any(|c| !(-1200..=1200).contains(c))
            || self.source[0] != 0
            || self.destination[0] != 0
            || self.source.last() != Some(&n)
            || self.source.iter().any(|&v| v > n)
            || self.destination.iter().any(|&v| v > limit)
            || !valid_spans(&self.source, &self.destination)
            || self.trim.is_empty()
            || self.trim.end > n
            || self.hits.len() > 63
            || self.hits.iter().any(|&h| h == 0 || h >= n)
            || !self.hits.is_sorted_by(|a, b| a < b)
        {
            return Err(RenderError::InvalidPlan);
        }
        let rate = if (32000..=192000).contains(&input.rate) {
            input.rate
        } else {
            48000
        };
        let convert =
            |f: u64| (f * u64::from(rate) + u64::from(input.rate) / 2) / u64::from(input.rate);
        let source: Vec<_> = self.source.iter().copied().map(convert).collect();
        let mut dest = vec![0];
        let mut end = 0.;
        for (pair, &cents) in self.destination.windows(2).zip(&self.cents) {
            let ratio = match self.mode {
                WarpMode::Tape => pitch(cents),
                WarpMode::Music | WarpMode::Drums => 1.,
            };
            end += (pair[1] - pair[0]) as f64 / ratio;
            dest.push((end * f64::from(rate) / f64::from(input.rate)).round() as u64);
        }
        if !valid_spans(&source, &dest) || dest.last().unwrap() > &(u64::from(rate) * 600) {
            return Err(RenderError::InvalidPlan);
        }
        let project = |f| map(convert(f), &source, &dest);
        let trim = project(self.trim.start)..project(self.trim.end);
        if trim.is_empty() {
            return Err(RenderError::InvalidPlan);
        }
        let mut last = 0;
        for &hit in &self.hits {
            let at = project(hit);
            let distinct = self.source.binary_search(&hit).is_err();
            if at <= last
                || at >= *dest.last().unwrap()
                || distinct
                    && (source.binary_search(&convert(hit)).is_ok()
                        || dest.binary_search(&at).is_ok())
            {
                return Err(RenderError::InvalidPlan);
            }
            last = at;
        }
        Ok(Geometry {
            rate,
            source,
            dest,
            trim,
            hits: self.hits.iter().copied().map(convert).collect(),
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

pub fn prepare_warp(
    input: StereoView<'_>,
    plan: &RenderPlan,
    cancel: &AtomicBool,
) -> Result<PreparedAudio, RenderError> {
    check(cancel)?;
    let geo = plan.resolve(input)?;
    finite(input, cancel)?;
    let converted;
    let input = if input.rate == geo.rate {
        input
    } else {
        let frames = *geo.source.last().unwrap() as usize;
        let mut buf = Stereo::new(frames);
        resample(input, 0..input.left.len() as u64, frames, &mut buf, cancel)?;
        converted = buf;
        converted.view(geo.rate)
    };
    let extra = if plan.mode == WarpMode::Drums {
        geo.rate as usize / 200
    } else {
        0
    };
    let mut pcm = Stereo::new(*geo.dest.last().unwrap() as usize + extra);
    match plan.mode {
        WarpMode::Drums => crate::drums::drums(input, geo.sections(plan), &mut pcm, cancel)?,
        WarpMode::Music => crate::music::music(input, geo.sections(plan), &mut pcm, cancel)?,
        WarpMode::Tape => {
            for (s, d) in geo.source.windows(2).zip(geo.dest.windows(2)) {
                resample(input, s[0]..s[1], (d[1] - d[0]) as usize, &mut pcm, cancel)?;
            }
        }
    }
    finite(pcm.view(geo.rate), cancel)?;
    check(cancel)?;
    Ok(PreparedAudio {
        pcm,
        rate: geo.rate,
        boundaries: geo.dest,
        trim: geo.trim,
    })
}
