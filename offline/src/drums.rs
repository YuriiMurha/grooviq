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
) -> Result<(), RenderError> {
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
        section.dest.clone(),
        &attack,
        dry,
        dry - join..=dry + join,
        cancel,
    )
}

pub(crate) fn drums(
    input: StereoView<'_>,
    sections: &[Section],
    out: &mut Stereo,
    cancel: &AtomicBool,
) -> Result<(), RenderError> {
    let mut cache = crate::music::PitchCache::default();
    for section in sections {
        if section.tempo == 1. && section.cents == 0 && section.source.len() == section.dest.len() {
            for block in section.source.clone().step_by(1024) {
                check(cancel)?;
                let end = (block + 1024).min(section.source.end);
                out.left.extend_from_slice(&input.left[block..end]);
                out.right.extend_from_slice(&input.right[block..end]);
            }
            continue;
        }
        stretch(
            input,
            section,
            input.rate as usize / 200,
            None,
            &mut cache,
            cancel,
            out,
        )?;
        anchor(input, section, out, cancel)?;
    }
    Ok(())
}
