use crate::warp::{Stereo, check, pitch};
use crate::{RenderError, StereoView};
use std::ops::Range;
use std::sync::atomic::AtomicBool;
use timestretch::{
    Backend, Parameters, PitchRatio, PreparedSession, ProcessStatus, RatioConstraint,
    SessionConfig, SessionError, SourceAccess, TempoRate,
};

impl From<SessionError> for RenderError {
    fn from(_: SessionError) -> Self {
        Self::Processor
    }
}

#[derive(Debug, Default)]
pub(crate) struct Section {
    pub source: Range<usize>,
    pub dest: Range<usize>,
    pub cents: i16,
    pub tempo: f64,
    pub protected: bool,
}

#[derive(Default)]
pub(crate) struct PitchCache(Vec<(i16, f64, u32, f64)>);

impl PitchCache {
    fn settings(&mut self, section: &Section, rate: u32) -> (u32, f64) {
        let Section { cents, tempo, .. } = *section;
        if let Some(&(_, _, clock, control)) = self
            .0
            .iter()
            .find(|&&(c, t, _, _)| c == cents && t == tempo)
        {
            return (clock, control);
        }
        let desired = pitch(cents);
        let combined = desired / tempo;
        // The portable scheduler truncates its synthesis hop to a whole
        // frame. Select the nearer of its two pitches in log frequency.
        let nearest = |clock| {
            let fft = if clock == 96000 { 8192 } else { 4096 };
            let mut best = 1.;
            let mut error = f64::INFINITY;
            for (shift, lower, upper) in [(3, 0.25, 2.2), (4, 2.2, 3.2), (5, 3.2, 4.)] {
                let hop = f64::from(fft >> shift);
                let steps = combined * hop;
                for k in [steps.floor(), steps.ceil()] {
                    let actual = (k.clamp((lower * hop).ceil(), (upper * hop).floor())) / hop;
                    let delta = libm::log2(actual / combined).abs();
                    if delta < error {
                        best = actual;
                        error = delta;
                    }
                }
            }
            best * tempo
        };
        // At large expansions the short analysis window can split a
        // sustained fundamental into sidebands. A 96 kHz clock selects 8192
        // samples without rate conversion. Above 96 kHz this can be shorter
        // in real time than the usual 4096 samples converted to 48 kHz.
        let clock = if combined > 3.2 || (1200. * libm::log2(nearest(rate) / desired)).abs() > 3. {
            96000
        } else {
            rate
        };
        // Stay just inside the selected bin through both f32 conversions.
        // At its exact lower edge multiplication can lose an entire hop frame.
        let control = nearest(clock) * (1. + 2. * f64::from(f32::EPSILON));
        self.0.push((cents, tempo, clock, control));
        (clock, control)
    }
}

// The hybrid scheduler feeds the splitter in FFT/8 blocks. Above 2.2x
// the spectral hop shrinks, but the session discards the splitter delay
// in pitch-scaled frames. Correct the difference on the output clock.
fn alignment(clock: u32, native: u32, stretch: f64, pitch: f64) -> f64 {
    let combined = stretch * pitch;
    let block = if native == 96000 { 1024. } else { 512. };
    let hop = if combined <= 2.2 {
        block
    } else if combined <= 3.2 {
        block / 2.
    } else {
        block / 4.
    };
    let extra = if hop < block { block } else { 0. };
    let delay = (block - hop) * (stretch - 1. + 1. / pitch) - extra * stretch / pitch;
    (delay + 2. / pitch - 2.) * f64::from(clock) / f64::from(native)
}

// Read the original planar channels on demand. No full-size interleaved
// copy or extra output allocation for a ten-minute source.
pub(crate) fn stretch(
    input: StereoView<'_>,
    section: &Section,
    overlap: usize,
    preroll: Option<usize>,
    cache: &mut PitchCache,
    cancel: &AtomicBool,
    out: &mut Stereo,
) -> Result<(), RenderError> {
    check(cancel)?;
    let isolated = preroll.is_none();
    let early = preroll.unwrap_or(0);
    let period = if isolated {
        crate::drums::tail_period(input, &section.source, cancel)?
    } else {
        None
    };
    let tempo = section.tempo;
    // At 192 kHz the extended search can exceed 4096 source frames
    // at double speed. Leave room for the pitch resampler's delay too.
    let lead = 4096usize.max((early as f64 * tempo).ceil() as usize + 16);
    let length = section.dest.len() + overlap + early;
    let total = lead + section.source.len() + (overlap as f64 * tempo).ceil() as usize + lead;
    let (clock, control) = cache.settings(section, input.rate);
    let config = SessionConfig {
        backend: Backend::Portable,
        channels: 2,
        source_sample_rate: clock,
        output_sample_rate: clock,
        source_access: SourceAccess::Seekable,
        source_frames: Some(total as u64),
        parameters: Parameters {
            tempo: TempoRate::new(tempo)?,
            pitch: PitchRatio::new(control)?,
            constraint: RatioConstraint::PreserveDuration,
        },
        ..Default::default()
    };
    let mut session = PreparedSession::new(config)?.activate();
    let applied = session.applied_parameters();
    let correction = if isolated {
        0.
    } else {
        alignment(
            clock,
            session.timing().native_sample_rate,
            applied.achieved_stretch,
            applied.achieved_pitch,
        )
    };
    let skip = (lead as f64 * applied.achieved_stretch + correction).round() as usize - early;
    let mut buffer = vec![0.; 2048];
    let mut written = 0;
    while !session.finished() && written < length {
        check(cancel)?;
        match session.advance(32).status {
            ProcessStatus::Fault | ProcessStatus::Paused | ProcessStatus::NeedAcknowledgement => {
                return Err(RenderError::Processor);
            }
            ProcessStatus::NeedSource => {
                let request = session.source_request().ok_or(RenderError::Processor)?;
                let n = request.frames.min(buffer.len() / 2);
                for (j, pair) in buffer[..2 * n]
                    .as_chunks_mut::<2>()
                    .0
                    .iter_mut()
                    .enumerate()
                {
                    let pos = request.start_frame as usize + j;
                    let index = if isolated {
                        let n = section.source.len();
                        if (lead..lead + n).contains(&pos) {
                            Some(section.source.start + pos - lead)
                        } else if pos >= lead + n
                            && let Some(lag) = period
                        {
                            Some(section.source.end - lag + (pos - lead - n) % lag)
                        } else {
                            let k =
                                (pos as isize - lead as isize).rem_euclid(2 * n as isize) as usize;
                            Some(section.source.start + k.min(2 * n - 1 - k))
                        }
                    } else {
                        (section.source.start + pos)
                            .checked_sub(lead)
                            .filter(|&i| i < input.left.len())
                    };
                    if let Some(i) = index {
                        pair.copy_from_slice(&[input.left[i], input.right[i]]);
                    } else {
                        pair.fill(0.);
                    }
                }
                session.supply(request, &buffer[..2 * n])?;
            }
            _ => {}
        }
        let stamp = session.read_output(&mut buffer)?;
        for (i, pair) in buffer[..2 * stamp.frames]
            .as_chunks::<2>()
            .0
            .iter()
            .enumerate()
        {
            if stamp.start_frame as usize + i >= skip && written < length {
                out.left.push(pair[0]);
                out.right.push(pair[1]);
                written += 1;
            }
        }
        session.acknowledge(stamp.consumed(stamp.frames)?)?;
    }
    if written != length {
        return Err(RenderError::Processor);
    }
    Ok(())
}

fn fade(i: usize, frames: usize) -> f32 {
    if frames <= 1 {
        return 1.;
    }
    (0.5 - 0.5 * libm::cos(std::f64::consts::PI * i as f64 / (frames - 1) as f64)) as f32
}

// Choose one stereo offset, then keep exactly the requested part of the tail.
// Music searches its preroll. Drums can move either side of the dry attack.
pub(crate) fn blend(
    out: &mut Stereo,
    dest: Range<usize>,
    attack: &[[f32; 2]],
    dry: usize,
    candidates: std::ops::RangeInclusive<usize>,
    cancel: &AtomicBool,
) -> Result<(), RenderError> {
    let n = dest.len();
    let left = &mut out.left[dest.start..];
    let right = &mut out.right[dest.start..];
    let join = attack.len() - dry;
    let nominal = if dry == 0 { *candidates.end() } else { dry };
    let mut best = nominal;
    let mut score = f64::NEG_INFINITY;
    // Squaring the fade product keeps fast beating at the edges from
    // outweighing the center. Attack energy is constant across offsets.
    let weights: Vec<_> = (0..join)
        .map(|i| {
            let mix = f64::from(fade(i, join));
            let weight = mix * (1. - mix);
            weight * weight
        })
        .collect();
    let first = *candidates.start();
    let near = if dry == 0 {
        nominal.saturating_sub(join)
    } else {
        first
    };
    for start in (near..=*candidates.end()).chain((first..near).rev()) {
        // Prefer at most one fade of delay. Extend only while the waves
        // still oppose each other, stopping at the first safe position.
        if dry == 0 && nominal - start > join && score >= 0. {
            break;
        }
        if start % 16 == 0 {
            check(cancel)?;
        }
        let mut dot = 0.;
        let mut energy = 0.;
        for (k, (&[l, r], &weight)) in attack[dry..].iter().zip(&weights).enumerate() {
            let a = f64::from(left[start + k]);
            let b = f64::from(right[start + k]);
            dot += weight * (f64::from(l) * a + f64::from(r) * b);
            energy += weight * (a * a + b * b);
        }
        let similarity = dot / libm::sqrt(energy + 1e-20);
        if similarity > score
            || (similarity == score && start.abs_diff(nominal) < best.abs_diff(nominal))
        {
            score = similarity;
            best = start;
        }
    }
    for (ch, samples) in [left, right].into_iter().enumerate() {
        if best != dry {
            for k in 0..n - dry {
                if k % 1024 == 0 {
                    check(cancel)?;
                }
                let i = if best > dry { dry + k } else { n - 1 - k };
                samples[i] = samples[i - dry + best];
            }
        }
        for (i, pair) in attack.iter().enumerate() {
            let mix = if i < dry { 0. } else { fade(i - dry, join) };
            samples[i] = pair[ch] * (1. - mix) + samples[i] * mix;
        }
    }
    out.left.truncate(dest.end);
    out.right.truncate(dest.end);
    Ok(())
}

// Moving a narrow transient to improve the phase of its quiet tail can
// replay the attack. Keep the nominal offset for a crest above 12 dB.
fn transient(frames: &[[f32; 2]]) -> bool {
    let mut peak = 0f64;
    let mut sum = 0.;
    for &[l, r] in frames {
        let power = f64::from(l) * f64::from(l) + f64::from(r) * f64::from(r);
        peak = peak.max(power);
        sum += power;
    }
    peak * frames.len() as f64 > 16. * sum
}

pub(crate) fn music(
    input: StereoView<'_>,
    sections: &[Section],
    out: &mut Stereo,
    cancel: &AtomicBool,
) -> Result<(), RenderError> {
    let mut cache = PitchCache::default();
    for (i, section) in sections.iter().enumerate() {
        let previous = out.left.len() - section.dest.start;
        let overlap = sections.get(i + 1).map_or(0, |next| {
            (input.rate as usize / 200)
                .min(next.dest.len() / 2)
                .min(section.dest.len() / 2)
        });
        let start = section.dest.start;
        let attack: Vec<_> = (start..out.left.len())
            .map(|k| [out.left[k], out.right[k]])
            .collect();
        let preroll = if transient(&attack) {
            0
        } else {
            (3 * previous).min(section.dest.len() / 2)
        };
        out.left.truncate(start);
        out.right.truncate(start);
        stretch(
            input,
            section,
            overlap,
            Some(preroll),
            &mut cache,
            cancel,
            out,
        )?;
        if previous > 0 {
            blend(
                out,
                start..section.dest.end + overlap,
                &attack,
                0,
                0..=preroll,
                cancel,
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pitch_choices_match_portable_scheduler_across_hop_changes() {
        for rate in [48000, 96000] {
            let mut cache = PitchCache::default();
            for cents in [-1200, -37, 100, 160, 300, 600, 800, 950, 1200] {
                for tempo in [0.5, 0.62, 0.9, 1., 1.37, 2.] {
                    let section = Section {
                        cents,
                        tempo,
                        ..Default::default()
                    };
                    let (clock, control) = cache.settings(&section, rate);
                    let reported = |ratio| {
                        PreparedSession::new(SessionConfig {
                            backend: Backend::Portable,
                            source_sample_rate: clock,
                            output_sample_rate: clock,
                            parameters: Parameters {
                                tempo: TempoRate::new(tempo).unwrap(),
                                pitch: PitchRatio::new(ratio).unwrap(),
                                constraint: RatioConstraint::PreserveDuration,
                            },
                            ..Default::default()
                        })
                        .unwrap()
                        .activate()
                        .applied_parameters()
                        .achieved_pitch
                    };
                    let actual = reported(control);
                    let desired = pitch(cents);
                    let error = |v| libm::log2(v / desired).abs();
                    assert!((actual - control).abs() < 1e-6, "{clock} {tempo} {cents}");
                    assert!(
                        error(actual) <= error(reported(desired)) + 1e-7,
                        "{clock} {tempo} {cents}"
                    );
                }
            }
        }
    }
}
