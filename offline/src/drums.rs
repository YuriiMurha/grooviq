use crate::music::{Section, fade, stretch};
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

fn offset(
    attack: &[[f32; 2]],
    tail: StereoView<'_>,
    dry: usize,
    join: usize,
    cancel: &AtomicBool,
) -> Result<isize, RenderError> {
    let radius = join.min(dry).min(tail.left.len() - dry - join);
    let mut best = 0;
    let mut score = 0.;
    for i in 0..=2 * radius {
        if i % 16 == 0 {
            check(cancel)?;
        }
        let start = dry + i - radius;
        let mut dot = 0.;
        let mut energy = 0.;
        for (k, &[l, r]) in attack[dry..].iter().enumerate() {
            let a = f64::from(tail.left[start + k]);
            let b = f64::from(tail.right[start + k]);
            dot += f64::from(l) * a + f64::from(r) * b;
            energy += a * a + b * b;
        }
        // The attack norm is constant over this search. Use one shift for stereo.
        let similarity = dot / libm::sqrt(energy + 1e-20);
        if similarity > score {
            score = similarity;
            best = i as isize - radius as isize;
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
    let left = &mut out.left[section.dest.start..];
    let right = &mut out.right[section.dest.start..];
    let shift = offset(
        &attack,
        StereoView {
            left,
            right,
            rate: input.rate,
        },
        dry,
        join,
        cancel,
    )?;
    for (ch, samples) in [left, right].into_iter().enumerate() {
        if shift != 0 {
            for k in 0..n - dry {
                if k % 1024 == 0 {
                    check(cancel)?;
                }
                let i = if shift > 0 { dry + k } else { n - 1 - k };
                samples[i] = samples[i.checked_add_signed(shift).unwrap()];
            }
        }
        for (i, pair) in attack.iter().enumerate() {
            let mix = if i < dry { 0. } else { fade(i - dry, join) };
            samples[i] = pair[ch] * (1. - mix) + samples[i] * mix;
        }
    }
    Ok(())
}

fn energy(input: StereoView<'_>, cancel: &AtomicBool) -> Result<(f64, f64), RenderError> {
    let mut sum = 0.;
    let mut peak = 0f64;
    for channel in [input.left, input.right] {
        for block in channel.chunks(1024) {
            check(cancel)?;
            for &sample in block {
                let v = f64::from(sample);
                peak = peak.max(v.abs());
                sum += v * v;
            }
        }
    }
    Ok((sum / input.left.len() as f64, peak))
}

pub(crate) fn drums(
    input: StereoView<'_>,
    sections: &[Section],
    out: &mut Stereo,
    cancel: &AtomicBool,
) -> Result<(), RenderError> {
    let mut cache = crate::music::PitchCache::default();
    for section in sections {
        stretch(
            input,
            section,
            input.rate as usize / 200,
            true,
            &mut cache,
            cancel,
            |_, [l, r]| {
                out.left.push(l);
                out.right.push(r);
            },
        )?;
        anchor(input, section, out, cancel)?;
        out.left.truncate(section.dest.end);
        out.right.truncate(section.dest.end);
    }
    let (before, _) = energy(input, cancel)?;
    let (after, peak) = energy(out.view(input.rate), cancel)?;
    if peak > 0. {
        let gain = libm::sqrt(before / after).min(libm::pow(10., -3. / 20.) / peak);
        for channel in [&mut out.left, &mut out.right] {
            for block in channel.chunks_mut(1024) {
                check(cancel)?;
                for sample in block {
                    *sample = (f64::from(*sample) * gain) as f32;
                }
            }
        }
    }
    Ok(())
}
