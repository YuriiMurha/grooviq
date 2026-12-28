const MAX_CUTS: usize = 63;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Hit {
    pub frame: u64,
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

    fn rank(&mut self, hit: Hit) {
        // Candidates arrive in time order, so earlier equal-strength hits win.
        let index = self
            .hits
            .partition_point(|prev| prev.strength >= hit.strength);
        if self.hits.len() == MAX_CUTS {
            self.omitted += 1;
            if index == MAX_CUTS {
                return;
            }
            self.hits.pop();
        }
        self.hits.insert(index, hit);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnalysisError {
    ChannelLength,
    InvalidRate,
    InvalidAmount,
    NonFinite,
}

/// Analyse full planar channels offline. For mono, pass the same slice twice.
/// Amount 0..=100 increases sensitivity. At 50 the threshold is five times
/// the smoothed first-difference energy, with a noise floor of 1e-5.
pub fn detect_hits(
    left: &[f32],
    right: &[f32],
    rate: u32,
    amount: u8,
) -> Result<HitSuggestions, AnalysisError> {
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
    let mut next_allowed = 0;
    let mut result = HitSuggestions::default();
    let mut smooth = 0.0;
    let mut previous = (0.0, 0.0);
    // Absolute millisecond boundaries keep the windows aligned at 44.1 kHz.
    let mut ms = 0u64;
    let mut start = 0;
    while start < left.len() {
        ms += 1;
        let end = (((ms * u64::from(rate) + 500) / 1000) as usize).min(left.len());
        let threshold = factor * (5.0_f64 * smooth).max(1e-5);
        let mut energy = 0.;
        let mut onset = None;
        for i in start..end {
            let l = f64::from(left[i]);
            let r = f64::from(right[i]);
            if !l.is_finite() || !r.is_finite() {
                return Err(AnalysisError::NonFinite);
            }
            // Square before combining channels so an inverted right side cannot cancel the attack.
            let dl = l - previous.0;
            let dr = r - previous.1;
            previous = (l, r);
            let power = (dl * dl + dr * dr) * 0.5;
            energy += power;
            if onset.is_none() && power > threshold {
                onset = Some(i);
            }
        }
        energy /= (end - start) as f64;
        if energy > threshold
            && let Some(frame) = onset
            && frame >= next_allowed
        {
            next_allowed = frame + separation;
            if frame != 0 {
                result.rank(Hit {
                    frame: frame as u64,
                    strength: energy.min(f64::from(f32::MAX)) as f32,
                });
            }
        }
        smooth = 0.94 * smooth + 0.06 * energy;
        start = end;
    }
    result.hits.sort_unstable_by_key(|hit| hit.frame);
    Ok(result)
}
