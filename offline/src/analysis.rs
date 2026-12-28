use crate::{AnalysisError, Hit, detect_hits};

/// Signal evidence only. The caller knows the meter, filenames and loop tags.
pub struct Analysis {
    pub audible: bool,
    pub pulse_bpm: Option<f32>,
    /// Stable monophonic pitch classes, C = 0. No forced classification for noise.
    pub pitches: [u32; 12],
}

pub fn analyse(left: &[f32], right: &[f32], rate: u32) -> Result<Analysis, AnalysisError> {
    let attacks = detect_hits(left, right, rate, 50)?;
    let pulse_bpm = pulse(&attacks.hits, rate);
    let mut pitches = [0; 12];
    let mut audible = false;
    let size = (rate as usize).div_ceil(10);
    for (l, r) in left.chunks(size).zip(right.chunks(size)) {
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
        pulse_bpm,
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
    (steady * 4 >= periods.len() * 3).then(|| (60. * f64::from(rate) / median as f64) as f32)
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
    (0..12).min_by(|&a, &b| (NOTES[a] - hz).abs().total_cmp(&(NOTES[b] - hz).abs()))
}
