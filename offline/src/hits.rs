const MAX_CUTS: usize = 63;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Hit {
    pub frame: u64,
    /// Summed stereo difference power over the first millisecond of this attack.
    pub strength: f32,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct HitSuggestions {
    /// Internal cuts only. Frame zero belongs to the source even in silence.
    pub hits: Vec<Hit>,
    pub omitted: usize,
}

impl HitSuggestions {
    pub fn starts(&self) -> impl Iterator<Item = u64> + '_ {
        std::iter::once(0).chain(self.hits.iter().map(|hit| hit.frame))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnalysisError {
    ChannelLength,
    InvalidRate,
    InvalidAmount,
    NonFinite,
    Cancelled,
}

fn power(left: &[f32], right: &[f32], i: usize) -> f64 {
    let difference = |x: &[f32]| f64::from(x[i]) - if i == 0 { 0.0 } else { f64::from(x[i - 1]) };
    let dl = difference(left);
    let dr = difference(right);
    // Opposite polarities must not cancel an attack.
    (dl * dl + dr * dr) * 0.5
}

/// Analyse full planar channels offline. For mono, pass the same slice twice.
/// Amount 0..=100 increases sensitivity. At 50 the threshold is five times
/// the smoothed first-difference energy, with a noise floor of 1e-5 at 48 kHz.
pub fn detect_hits(
    left: &[f32],
    right: &[f32],
    rate: u32,
    amount: u8,
) -> Result<HitSuggestions, AnalysisError> {
    Ok(rank(onsets(left, right, rate, amount, &|| false)?))
}

pub(crate) fn onsets(
    left: &[f32],
    right: &[f32],
    rate: u32,
    amount: u8,
    cancelled: &impl Fn() -> bool,
) -> Result<Vec<Hit>, AnalysisError> {
    if left.is_empty() || left.len() != right.len() {
        return Err(AnalysisError::ChannelLength);
    }
    if !(8000..=384000).contains(&rate) {
        return Err(AnalysisError::InvalidRate);
    }
    if amount > 100 {
        return Err(AnalysisError::InvalidAmount);
    }
    let factor = 1.0 + (50.0 - f64::from(amount)) * 0.012;
    let separation = (rate as usize).div_ceil(50);
    let span = (rate as usize).div_ceil(1000);
    let max_gap = span / 8;
    // At higher rates the same slope has smaller per-frame differences.
    // Keep the 48 kHz floor for lower rates so quiet clicks still register.
    let scale = (48000.0 / f64::from(rate)).min(1.0);
    let floor = 1e-5 * scale * scale;
    let mut next_allowed = separation;
    let mut hits = Vec::new();
    let mut smooth = 0.0;
    let mut above = false;
    let mut lead: Option<(usize, usize)> = None;
    // Absolute millisecond boundaries keep the windows aligned at 44.1 kHz.
    let mut ms = 0u64;
    let mut start = 0;
    while start < left.len() {
        if ms.is_multiple_of(64) && cancelled() {
            return Err(AnalysisError::Cancelled);
        }
        ms += 1;
        let end = (((ms * u64::from(rate) + 500) / 1000) as usize).min(left.len());
        let threshold = factor * (5.0_f64 * smooth).max(floor);
        let mut energy = 0.;
        let mut onset = None;
        let mut run: Option<(usize, usize)> = None;
        for i in start..end {
            let value = power(left, right, i);
            if !value.is_finite() {
                return Err(AnalysisError::NonFinite);
            }
            energy += value;
            if value > threshold {
                onset.get_or_insert(i);
                let first = match run {
                    Some((first, last)) if i - last <= max_gap => first,
                    _ => i,
                };
                run = Some((first, i));
            }
        }
        energy /= (end - start) as f64;
        let rising = !above && energy > threshold;
        above = energy > threshold;
        // Carry only a run that straddles the boundary. An isolated noise
        // spike earlier in a quiet window is not the start of this attack.
        let frame = onset.map(|i| match lead {
            Some((first, last)) if i - last <= max_gap => first,
            _ => i,
        });
        if rising && let Some(frame) = frame.filter(|&i| i >= next_allowed) {
            // Score from the attack, independent of where the analysis grid splits it.
            let stop = (frame + span).min(left.len());
            let strength: f64 = (frame..stop).map(|i| power(left, right, i)).sum();
            hits.push(Hit {
                frame: frame as u64,
                strength: strength.min(f64::from(f32::MAX)) as f32,
            });
            next_allowed = frame + separation;
        }
        // Apply the hold-off only once the true start of the attack is known.
        lead = run;
        smooth = 0.94 * smooth + 0.06 * energy;
        start = end;
    }
    Ok(hits)
}

pub(crate) fn rank(mut hits: Vec<Hit>) -> HitSuggestions {
    hits.sort_unstable_by(|a, b| {
        b.strength
            .total_cmp(&a.strength)
            .then(a.frame.cmp(&b.frame))
    });
    let omitted = hits.len().saturating_sub(MAX_CUTS);
    hits.truncate(MAX_CUTS);
    hits.sort_unstable_by_key(|hit| hit.frame);
    HitSuggestions { hits, omitted }
}
