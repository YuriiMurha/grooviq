use crate::{AnalysisError, Hit, HitSuggestions, hits};

/// Signal evidence only. The caller knows the meter, filenames and loop tags.
pub struct Analysis {
    pub audible: bool,
    pub cuts: HitSuggestions,
    pub pulse_bpm: Option<f32>,
    pub accented_threes: bool,
    /// Stable monophonic pitch classes, C = 0. No forced classification for noise.
    pub pitches: [u32; 12],
}

pub fn analyse(left: &[f32], right: &[f32], rate: u32) -> Result<Analysis, AnalysisError> {
    analyse_cancellable(left, right, rate, || false)
}

pub fn analyse_cancellable(
    left: &[f32],
    right: &[f32],
    rate: u32,
    cancelled: impl Fn() -> bool,
) -> Result<Analysis, AnalysisError> {
    // Rank only after estimating the pulse. Dropping quiet beats changes the rhythm.
    let attacks = hits::onsets(left, right, rate, 50, &cancelled)?;
    let pulse_bpm = pulse(&attacks, rate);
    let accented_threes = pulse_bpm.is_some() && accented_threes(&attacks);
    let mut pitches = [0; 12];
    let mut audible = false;
    let size = (rate as usize).div_ceil(10);
    for (l, r) in left.chunks(size).zip(right.chunks(size)) {
        if cancelled() {
            return Err(AnalysisError::Cancelled);
        }
        let peak = |x: &[f32]| x.iter().fold(0f32, |a, b| a.max(b.abs()));
        let (lp, rp) = (peak(l), peak(r));
        if lp.max(rp) < 1e-5 {
            continue;
        }
        audible = true;
        // Never mix an inverted pair to silence.
        if let Some(class) = pitch_class(if lp >= rp { l } else { r }, rate) {
            pitches[class] += 1;
        }
    }
    Ok(Analysis {
        audible,
        cuts: hits::rank(attacks),
        pulse_bpm,
        accented_threes,
        pitches,
    })
}

fn pulse(hits: &[Hit], rate: u32) -> Option<f32> {
    if hits.len() < 3 {
        return None;
    }
    let mut periods: Vec<_> = hits.windows(2).map(|p| p[1].frame - p[0].frame).collect();
    periods.sort_unstable();
    let median = periods[periods.len() / 2];
    let steady = periods
        .iter()
        .filter(|&&n| n.abs_diff(median) * 100 <= median * 3)
        .count();
    if steady * 4 < periods.len() * 3 {
        return None;
    }
    Some((60. * f64::from(rate) / median as f64) as f32)
}

// Ignore incomplete groups so the last few attacks cannot bias the sums.
fn accented_threes(hits: &[Hit]) -> bool {
    if hits.len() < 9 {
        return false;
    }
    let mut energy = [0.; 3];
    for group in hits.as_chunks::<3>().0 {
        for (sum, hit) in energy.iter_mut().zip(group) {
            *sum += f64::from(hit.strength);
        }
    }
    let peak = energy.iter().copied().fold(0., f64::max);
    energy.iter().filter(|&&e| e * 2. >= peak).count() == 1
}

/// Reject transients and noise before naming a note. Count positive crossings
/// around the mean, then verify the waveform repeats at the measured period.
fn pitch_class(x: &[f32], rate: u32) -> Option<usize> {
    if x.len() < rate as usize / 20 {
        return None;
    }
    let mean = x.iter().map(|&s| f64::from(s)).sum::<f64>() / x.len() as f64;
    let mut crossings = x.windows(2).enumerate().filter_map(|(i, w)| {
        let (a, b) = (f64::from(w[0]), f64::from(w[1]));
        (a <= mean && b > mean).then(|| i as f64 + (mean - a) / (b - a))
    });
    let first = crossings.next()?;
    let mut last = first;
    let mut cycles = 0;
    for at in crossings {
        last = at;
        cycles += 1;
    }
    if cycles < 3 || last - first < 0.6 * x.len() as f64 {
        return None;
    }
    let period = (last - first) / f64::from(cycles);
    let mut hz = f64::from(rate) / period;
    if !(35.0..=1800.).contains(&hz) {
        return None;
    }
    let lag = period.round() as usize;
    let mut power = 0.;
    let mut error = 0.;
    for (&a, &b) in x.iter().zip(&x[lag..]) {
        let signal = f64::from(a) - mean;
        let delta = f64::from(a) - f64::from(b);
        power += signal * signal;
        error += delta * delta;
    }
    if power == 0. || error > 0.1 * power {
        return None;
    }
    // One octave of equal temperament at A4 = 440 Hz, starting at C4.
    const NOTES: [f64; 12] = [
        261.626, 277.183, 293.665, 311.127, 329.628, 349.228, 369.994, 391.995, 415.305, 440.,
        466.164, 493.883,
    ];
    while hz < 254.18 {
        hz *= 2.;
    }
    while hz >= 508.36 {
        hz *= 0.5;
    }
    let class = (0..12).min_by(|&a, &b| (NOTES[a] - hz).abs().total_cmp(&(NOTES[b] - hz).abs()))?;
    // 2^(35/1200). Leave notes between pitch classes unnamed.
    const LIMIT: f64 = 1.020422532745685;
    let ratio = hz / NOTES[class];
    (1. / LIMIT..=LIMIT).contains(&ratio).then_some(class)
}
