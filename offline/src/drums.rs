use crate::music::{Section, stretch};
use crate::warp::{Resampler, Stereo, check, pitch};
use crate::{RenderError, StereoView};
use std::sync::atomic::AtomicBool;

fn short(frames: usize, rate: u32) -> bool {
    frames < (rate as usize * 30).div_ceil(1000)
}

// Continue the last few milliseconds from the closest matching waveform.
// Mirroring alone reverses phase and can cancel a sustained bass at the cut.
pub(crate) fn tail_period(
    input: StereoView<'_>,
    range: &std::ops::Range<usize>,
    cancel: &AtomicBool,
) -> Result<Option<usize>, RenderError> {
    let len = input.rate as usize / 200;
    // Short tails may not contain a full bass cycle. An unmatched repeat
    // can leak through the stretcher even with no shift at the join.
    if short(range.len(), input.rate) {
        return Ok(None);
    }
    let mut best = None;
    let mut min = f64::INFINITY;
    for lag in len..=(6 * len).min(range.len().saturating_sub(2 * len)) {
        if lag % 32 == 0 {
            check(cancel)?;
        }
        let mut diff = 0.;
        for ch in [input.left, input.right] {
            for i in (range.end - len..range.end).step_by((len / 32).max(1)) {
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
        // An advance can pull the repeated continuation's seam into the tail.
        if short(section.source.len(), input.rate) {
            dry..=dry
        } else {
            dry - join..=dry + join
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
            stretch(
                input,
                section,
                input.rate as usize / 200 + 1,
                None,
                &mut cache,
                cancel,
                out,
            )?;
            let stretched = anchor(input, section, out, cancel)?;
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
