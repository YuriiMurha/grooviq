use crate::music::{Section, fade, stretch};
use crate::warp::{Resampler, Stereo, check, pitch};
use crate::{RenderError, StereoView};
use std::sync::atomic::AtomicBool;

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

fn align(channel: &mut [f32], shift: isize, cancel: &AtomicBool) -> Result<(), RenderError> {
    if shift == 0 {
        return Ok(());
    }
    let n = channel.len();
    for j in 0..n {
        if j % 1024 == 0 {
            check(cancel)?;
        }
        let i = if shift > 0 { j } else { n - 1 - j };
        channel[i] = channel
            .get(i.wrapping_add_signed(shift))
            .copied()
            .unwrap_or(0.);
    }
    Ok(())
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
    let available = n.min((section.source.len() as f64 / speed).ceil() as usize);
    let release = (rate / 500).min(n / 8);
    let room = available.min(n - release);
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
    let left = &mut out.left[section.dest.clone()];
    let right = &mut out.right[section.dest.clone()];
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
        align(samples, shift, cancel)?;
        for (i, pair) in attack.iter().enumerate() {
            let mix = if i < dry { 0. } else { fade(i - dry, join) };
            samples[i] = pair[ch] * (1. - mix) + samples[i] * mix;
        }
        for i in 0..release {
            samples[n - 1 - i] *= i as f32 / release as f32;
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
    sections: Vec<Section>,
    out: &mut Stereo,
    cancel: &AtomicBool,
) -> Result<(), RenderError> {
    for section in sections {
        stretch(input, &section, 0, true, cancel, |_, [l, r]| {
            out.left.push(l);
            out.right.push(r);
        })?;
        anchor(input, &section, out, cancel)?;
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
