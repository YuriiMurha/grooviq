use crate::music::{Section, stretch};
use crate::warp::{Resampler, Stereo, check, pitch};
use crate::{RenderError, StereoView};
use std::sync::atomic::AtomicBool;

// Continue the last few milliseconds from the closest matching waveform.
// Mirroring alone reverses phase and can cancel a sustained bass at the cut.
pub(crate) fn tail_period(
    input: StereoView<'_>,
    range: &std::ops::Range<usize>,
    cancel: &AtomicBool,
) -> Result<Option<usize>, RenderError> {
    let len = input.rate as usize / 200;
    if range.len() < 3 * len {
        return Ok(None);
    }
    let stride = (len / 32).max(1);
    let mut energy = 0.;
    for ch in [input.left, input.right] {
        for i in (range.end - len..range.end).step_by(stride) {
            let v = f64::from(ch[i]);
            energy += v * v;
        }
    }
    // Mirror unless the repeat error is at least 30 dB below the tail.
    let mut best = None;
    let mut min = 0.001 * energy;
    for lag in len..=(8 * len).min(range.len() - 2 * len) {
        if lag % 32 == 0 {
            check(cancel)?;
        }
        let mut diff = 0.;
        for ch in [input.left, input.right] {
            for i in (range.end - len..range.end).step_by(stride) {
                let v = f64::from(ch[i]) - f64::from(ch[i - lag]);
                diff += v * v;
            }
        }
        if diff < min {
            min = diff;
            best = Some(lag);
        }
    }
    Ok(best)
}

fn anchor(
    input: StereoView<'_>,
    section: &Section,
    matched: bool,
    out: &mut Stereo,
    cancel: &AtomicBool,
) -> Result<usize, RenderError> {
    let rate = input.rate as usize;
    let n = section.dest.len();
    let speed = pitch(section.cents);
    let room = n.min((section.source.len() as f64 / speed).ceil() as usize);
    let join = (rate / 200).min(room / 5);
    let dry = (rate / 25).min(room - join);
    let filter = (speed != 1.).then(|| Resampler::new(speed));
    let source = StereoView {
        left: &input.left[section.source.clone()],
        right: &input.right[section.source.clone()],
        rate: input.rate,
    };
    let mut attack = Vec::with_capacity(dry + join);
    for i in 0..dry + join {
        if i % 1024 == 0 {
            check(cancel)?;
        }
        attack.push(if let Some(filter) = &filter {
            filter.sample(source, i as f64 * speed)
        } else {
            [source.left[i], source.right[i]]
        });
    }
    crate::music::blend(
        out,
        section.dest.start..section.dest.end + 1,
        &attack,
        dry,
        // A mirrored continuation reverses phase. Keep its join in place.
        if matched {
            dry - join..=dry + join
        } else {
            dry..=dry
        },
        cancel,
    )?;
    Ok(n - dry)
}

pub(crate) fn drums(
    input: StereoView<'_>,
    sections: &[Section],
    out: &mut Stereo,
    cancel: &AtomicBool,
) -> Result<(), RenderError> {
    let mut cache = crate::music::PitchCache::default();
    let mut tail = None;
    for section in sections {
        let start = section.dest.start;
        let incoming = tail.take();
        if section.tempo == 1. && section.cents == 0 && section.source.len() == section.dest.len() {
            for block in section.source.clone().step_by(1024) {
                check(cancel)?;
                let end = (block + 1024).min(section.source.end);
                out.left.extend_from_slice(&input.left[block..end]);
                out.right.extend_from_slice(&input.right[block..end]);
            }
        } else {
            // Keep the first continuation sample even at the largest shift.
            let matched = stretch(
                input,
                section,
                input.rate as usize / 200 + 1,
                None,
                &mut cache,
                cancel,
                out,
            )?;
            let stretched = anchor(input, section, matched, out, cancel)?;
            tail = Some((
                [out.left.pop().unwrap(), out.right.pop().unwrap()],
                stretched.min(section.dest.len() / 2),
            ));
        }
        if let Some((next, previous)) = incoming {
            for (ch, samples) in [&mut out.left, &mut out.right].into_iter().enumerate() {
                if section.protected {
                    // Match the source just before the hit. Correcting the
                    // attack itself would flatten an impulse or boost a peak.
                    let length = (input.rate as usize / 1000).min(previous);
                    let delta = [input.left, input.right][ch][section.source.start - 1]
                        - samples[start - 1];
                    let fade = (5 * length).min(previous);
                    let slope = samples[start - fade..start]
                        .windows(2)
                        .map(|w| (w[1] - w[0]).abs())
                        .fold(0., f32::max);
                    // Spread steep corrections over up to 5 ms, without touching the dry attack.
                    let needed =
                        (delta.abs() / (1.5 * slope).max(f32::MIN_POSITIVE)).ceil() as usize;
                    let length = needed.clamp(length, fade);
                    for i in 0..length {
                        samples[start - 1 - i] += delta * (1. - i as f32 / length as f32);
                    }
                } else {
                    let length = (input.rate as usize / 200).min(section.dest.len());
                    let delta = next[ch] - samples[start];
                    for i in 0..length {
                        samples[start + i] += delta * (1. - i as f32 / length as f32);
                    }
                }
            }
        }
    }
    Ok(())
}
