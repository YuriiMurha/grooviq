use super::SliceMap;
use std::ops::Range;

// All accepted f32 tempos (20..=400) are exact multiples of 2^-19 BPM.
// Keep the integer ratio until each absolute boundary is rounded once.
const SCALE: u128 = 1 << 19;
const TICKS_PER_SECOND_PER_BPM: u128 = 960 / 60;
const GRID: u64 = 240;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TimingMode {
    Off,
    Prepared,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Fit {
    source_bpm: Option<f32>,
    mode: TimingMode,
}
impl Fit {
    pub fn linked(source_bpm: f32, mode: TimingMode) -> Self {
        Self {
            source_bpm: Some(source_bpm),
            mode,
        }
    }
    pub fn unlinked(mode: TimingMode) -> Self {
        Self {
            source_bpm: None,
            mode,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TimingError {
    Tempo,
    Rate,
    Boundary,
    /// Zero-based index of the interval beginning at the offending slice.
    Collision {
        interval: usize,
    },
    Stretch {
        interval: usize,
    },
    NoCuts,
    TooLong,
    Unresolved,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedTiming {
    source: Vec<u64>,
    source_trim: Range<u64>,
    cents: Vec<i16>,
    ticks: Option<Vec<u64>>,
    frames: Vec<u64>,
    mode: TimingMode,
    rate: u32,
    bpm: f32,
    unresolved: Option<(f32, TimingError)>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TightenResult {
    pub timing: ResolvedTiming,
    pub skipped: usize,
}

fn tempo(bpm: f32) -> Result<u128, TimingError> {
    if !(20.0..=400.0).contains(&bpm) {
        return Err(TimingError::Tempo);
    }
    Ok((f64::from(bpm) * SCALE as f64) as u128 * TICKS_PER_SECOND_PER_BPM)
}

fn nearest(value: u64, numerator: u128, denominator: u128) -> u64 {
    let result = (u128::from(value) * numerator + denominator / 2) / denominator;
    u64::try_from(result).unwrap_or(u64::MAX)
}

pub fn resolve_timing<S>(
    map: &SliceMap<S>,
    fit: &Fit,
    bpm: f32,
    rate: u32,
) -> Result<ResolvedTiming, TimingError> {
    if !(8000..=384000).contains(&rate) {
        return Err(TimingError::Rate);
    }
    if map.frames() > u64::from(rate) * 600 {
        return Err(TimingError::TooLong);
    }
    let source: Vec<_> = map
        .slices()
        .iter()
        .map(|s| s.start)
        .chain([map.frames()])
        .collect();
    let ticks = if let Some(source_bpm) = fit.source_bpm {
        let units = tempo(source_bpm)?;
        let ticks: Vec<_> = source
            .iter()
            .map(|&f| nearest(f, units, SCALE * u128::from(rate)))
            .collect();
        if let Some(interval) = ticks.windows(2).position(|p| p[0] >= p[1]) {
            return Err(TimingError::Collision { interval });
        }
        Some(ticks)
    } else {
        None
    };
    let mut result = ResolvedTiming {
        frames: source.clone(),
        source,
        source_trim: map.trim_range(),
        cents: Vec::new(),
        ticks,
        mode: fit.mode,
        rate,
        bpm,
        unresolved: None,
    };
    result.resolve(bpm)?;
    Ok(result)
}

impl super::SamplerEdit {
    /// Saved Off placements are already resolved in frames, including dragged flags.
    pub fn off_timing(&self, bpm: f32) -> Result<ResolvedTiming, TimingError> {
        let mut timing = resolve_timing(
            &self.map,
            &Fit::unlinked(TimingMode::Off),
            bpm,
            self.source.rate,
        )?;
        let mut frames = self.map.triggers().map_err(|_| TimingError::Boundary)?;
        frames.push(self.map.frames());
        timing.frames = frames;
        timing.cents = self.map.slices().iter().map(|s| s.settings.cents).collect();
        Ok(timing)
    }
}

impl ResolvedTiming {
    pub fn boundaries(&self) -> &[u64] {
        &self.frames
    }
    pub fn source_boundaries(&self) -> &[u64] {
        &self.source
    }
    pub fn destination_ticks(&self) -> Option<&[u64]> {
        self.ticks.as_deref()
    }
    pub fn durations(&self) -> impl Iterator<Item = u64> + '_ {
        self.frames.windows(2).map(|p| p[1] - p[0])
    }
    pub fn unresolved_bpm(&self) -> Option<f32> {
        self.unresolved.map(|(bpm, _)| bpm)
    }
    pub fn unresolved_cause(&self) -> Option<TimingError> {
        self.unresolved.map(|(_, cause)| cause)
    }
    pub fn resolved_bpm(&self) -> f32 {
        self.bpm
    }

    fn resolve(&mut self, bpm: f32) -> Result<(), TimingError> {
        let units = tempo(bpm)?;
        if let Some(ticks) = &self.ticks {
            for (f, &tick) in self.frames.iter_mut().zip(ticks) {
                *f = nearest(tick, u128::from(self.rate) * SCALE, units);
            }
        }
        if *self.frames.last().unwrap() > u64::from(self.rate) * 600 {
            return Err(TimingError::TooLong);
        }
        for (interval, (src, out)) in self
            .source
            .windows(2)
            .zip(self.frames.windows(2))
            .enumerate()
        {
            if out[0] >= out[1] {
                return Err(TimingError::Collision { interval });
            }
            let n = src[1] - src[0];
            if self.mode == TimingMode::Prepared
                && !(n.div_ceil(2)..=2 * n).contains(&(out[1] - out[0]))
            {
                return Err(TimingError::Stretch { interval });
            }
        }
        if self.mode == TimingMode::Prepared && self.trim().is_empty() {
            let interval = self
                .source
                .partition_point(|&f| f <= self.source_trim.start)
                - 1;
            return Err(TimingError::Collision { interval });
        }
        self.bpm = bpm;
        self.unresolved = None;
        Ok(())
    }

    /// Keep a later impossible song tempo separate from the last playable map.
    pub fn at_tempo(&self, bpm: f32) -> Result<Self, TimingError> {
        let mut next = self.clone();
        match next.resolve(bpm) {
            Ok(()) => Ok(next),
            Err(TimingError::Tempo) => Err(TimingError::Tempo),
            Err(cause) => Ok(Self {
                unresolved: Some((bpm, cause)),
                ..self.clone()
            }),
        }
    }

    pub fn unlink(&self) -> Self {
        Self {
            ticks: None,
            bpm: self.unresolved_bpm().unwrap_or(self.bpm),
            unresolved: None,
            ..self.clone()
        }
    }

    pub fn map_frame(&self, frame: u64) -> Result<u64, TimingError> {
        match self.source.binary_search(&frame) {
            Ok(i) => Ok(self.frames[i]),
            Err(i) if i > 0 && i < self.frames.len() => {
                let start = self.source[i - 1];
                let destination = self.frames[i - 1];
                if self.mode == TimingMode::Off {
                    return Ok(grooviq_dsp::sampler::map_off_frame(
                        frame,
                        start..self.source[i],
                        destination..self.frames[i],
                        self.cents.get(i - 1).copied().unwrap_or(0),
                    ));
                }
                Ok(destination
                    + nearest(
                        frame - start,
                        u128::from(self.frames[i] - destination),
                        u128::from(self.source[i] - start),
                    ))
            }
            _ => Err(TimingError::Boundary),
        }
    }

    /// Off follows the pitch of each slice up to the next trigger. A trim
    /// entirely inside a discarded tail maps to an empty, silent range.
    pub fn trim(&self) -> Range<u64> {
        // SliceMap checked both stored endpoints at construction.
        self.map_frame(self.source_trim.start).unwrap()
            ..self.map_frame(self.source_trim.end).unwrap()
    }

    // Round directly to the target grid. Rounding to ticks first could move
    // a hit just before the midpoint onto the next sixteenth.
    pub(crate) fn pattern_tick(&self, frame: u64, snap: bool) -> u64 {
        let grid = if snap { GRID } else { 1 };
        nearest(
            frame,
            tempo(self.bpm).unwrap(),
            SCALE * u128::from(self.rate) * u128::from(grid),
        ) * grid
    }

    fn frame_at_tick(&self, tick: u64) -> u64 {
        nearest(
            tick,
            u128::from(self.rate) * SCALE,
            tempo(self.bpm).unwrap(),
        )
    }

    fn bounds(&self, i: usize) -> Range<u64> {
        let left = self.frames[i - 1];
        let right = self.frames[i + 1];
        if self.mode == TimingMode::Off {
            return left + 1..right;
        }
        let a = self.source[i] - self.source[i - 1];
        let b = self.source[i + 1] - self.source[i];
        let low = (left + a.div_ceil(2)).max(right.saturating_sub(2 * b));
        let high = (left + 2 * a).min(right - b.div_ceil(2));
        low..high + 1
    }

    /// The cursor uses project ticks. Unlinked flags store the resulting frame
    /// instead, so a later tempo change cannot move them.
    pub fn drag(&self, i: usize, tick: u64, snap: bool) -> Result<Self, TimingError> {
        if self.unresolved.is_some() {
            return Err(TimingError::Unresolved);
        }
        if i == 0 || i >= self.frames.len() - 1 {
            return Err(TimingError::Boundary);
        }
        let target = if snap { grid(tick) } else { tick };
        let legal = self.bounds(i);
        let mut next = self.clone();
        if let Some(positions) = &mut next.ticks {
            // Invert the rounded mapping, using the current valid tick as a witness.
            let (mut low, mut high) = (positions[i - 1] + 1, positions[i + 1] - 1);
            while low < high {
                let mid = low + (high - low) / 2;
                if self.frame_at_tick(mid) < legal.start {
                    low = mid + 1;
                } else {
                    high = mid;
                }
            }
            let first = low;
            high = positions[i + 1] - 1;
            while low < high {
                let mid = low + (high - low).div_ceil(2);
                if self.frame_at_tick(mid) >= legal.end {
                    high = mid - 1;
                } else {
                    low = mid;
                }
            }
            positions[i] = target.clamp(first, low);
        } else {
            next.frames[i] = self.frame_at_tick(target).clamp(legal.start, legal.end - 1);
        }
        next.resolve(self.bpm)?;
        Ok(next)
    }
}

fn grid(tick: u64) -> u64 {
    (tick.saturating_add(GRID / 2) / GRID) * GRID
}

pub fn tighten(timing: &ResolvedTiming) -> Result<TightenResult, TimingError> {
    if timing.unresolved.is_some() {
        return Err(TimingError::Unresolved);
    }
    if timing.frames.len() <= 2 {
        return Err(TimingError::NoCuts);
    }
    let mut next = timing.clone();
    let units = tempo(timing.bpm)?;
    let targets: Vec<_> = (1..timing.frames.len() - 1)
        .map(|i| {
            if let Some(ticks) = &timing.ticks {
                grid(ticks[i])
            } else {
                let beat = nearest(
                    timing.frames[i],
                    units,
                    u128::from(timing.rate) * SCALE * u128::from(GRID),
                );
                timing.frame_at_tick(beat * GRID)
            }
        })
        .collect();
    // Pick the closest original flag before trying any moves. Equal distances
    // are resolved by the lower source index, independent of traversal order.
    let original = timing.ticks.as_ref().unwrap_or(&timing.frames);
    let mut winners = std::collections::BTreeMap::new();
    for (i, &target) in (1..).zip(&targets) {
        let candidate = (original[i].abs_diff(target), i);
        let best = winners.entry(target).or_insert(candidate);
        *best = (*best).min(candidate);
    }
    // A move can free a neighbour that was blocked earlier in the pass.
    // Every successful move reaches its fixed target and never moves again.
    for _ in 0..winners.len() {
        let mut changed = false;
        for (&target, &(_, i)) in &winners {
            if next.ticks.as_ref().unwrap_or(&next.frames)[i] == target {
                continue;
            }
            let mut attempt = next.clone();
            attempt.ticks.as_mut().unwrap_or(&mut attempt.frames)[i] = target;
            if attempt.resolve(timing.bpm).is_ok() {
                next = attempt;
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
    let positions = next.ticks.as_ref().unwrap_or(&next.frames);
    let skipped = positions[1..positions.len() - 1]
        .iter()
        .zip(&targets)
        .filter(|(actual, target)| actual != target)
        .count();
    Ok(TightenResult {
        timing: next,
        skipped,
    })
}
