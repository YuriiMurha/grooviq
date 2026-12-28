use super::{RATE, Samples};
use grooviq_dsp::{
    Device, MAX_BLOCK, NoteEvent, drive::Drive, drum_shaper::DrumShaper, reverb::Reverb,
    synth::Synth,
};
use libm::{exp, exp2, sin};
use std::f64::consts::TAU;

const SR: f32 = RATE as f32;
pub fn ramp(t: f64) -> f64 {
    let x = t.clamp(0., 1.);
    x * x * (3. - 2. * x)
}
fn hz(note: u8) -> f64 {
    440. * exp2((note as f64 - 69.) / 12.)
}
fn tone(cycles: f64) -> f64 {
    sin(TAU * cycles)
}
fn decay(t: f64, time: f64) -> f64 {
    exp(-t / time)
}
// Integral of an exponential frequency offset, in cycles.
fn bend(t: f64, offset: f64, time: f64) -> f64 {
    offset * time * (1. - decay(t, time))
}
fn signal(ms: usize, mut f: impl FnMut(f64) -> f64) -> Samples {
    (0..ms * 48)
        .map(|i| f(i as f64 / RATE as f64) as f32)
        .collect()
}

// Two smoothed copies of one seeded noise source define the band edges.
fn band(mut seed: u32, low: f64, high: f64) -> impl FnMut() -> f64 {
    let (mut bottom, mut top) = (0., 0.);
    let coefficient = |cut| 1. - exp(-TAU * cut / RATE as f64);
    let (a, b) = (coefficient(low), coefficient(high));
    move || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        let white = seed as i32 as f64 / 2147483648.;
        top += b * (white - top);
        bottom += a * (white - bottom);
        top - bottom
    }
}

fn process(
    mut data: Samples,
    mut device: impl Device,
    params: &[(u32, f32)],
    notes: &[NoteEvent],
) -> Samples {
    for &(id, value) in params {
        device.set_param(id, value);
    }
    device.reset();
    let latency = device.latency_frames() as usize;
    data.resize(data.len() + latency, 0.);
    for (i, left) in data.chunks_mut(MAX_BLOCK).enumerate() {
        let mut right = [0.; MAX_BLOCK];
        let right = &mut right[..left.len()];
        right.copy_from_slice(left);
        device.process(left, right, None, if i == 0 { notes } else { &[] });
        for (l, r) in left.iter_mut().zip(right) {
            *l = (*l + *r) * 0.5;
        }
    }
    data.drain(..latency);
    data
}

fn room(data: Samples, mix: f32, seconds: f32) -> Samples {
    process(
        data,
        Reverb::new(SR),
        &[
            (0, 0.26),
            (1, seconds),
            (2, 8.),
            (4, 0.),
            (5, 320.),
            (7, mix),
        ],
        &[],
    )
}

pub fn kick(ms: usize, base: f64, sweep: f64, mode: f32, gain: f32) -> Samples {
    let mut click = band(4532, 980., 7000.);
    let mut beater = band(237, 500., 4900.);
    let body = signal(ms, |t| {
        let p = base * t + bend(t, 145., sweep) + bend(t, 410., 0.0014) + bend(t, 8., 0.034);
        let skin =
            tone(p) + 0.23 * tone(2. * p) * decay(t, 0.085) + 0.14 * tone(3. * p) * decay(t, 0.064);
        let knock = if mode == 0. {
            beater() * 0.8 * decay((t - 0.007).abs(), 0.002)
        } else {
            0.
        };
        let air = if mode == 2. { 0.36 } else { 0.85 };
        skin * decay(t, ms as f64 / 4900.) + air * click() * decay(t, 0.003) + knock
    });
    process(
        body,
        Drive::new(SR),
        &[(0, mode), (1, gain), (3, 0.78), (5, 2.)],
        &[],
    )
}

pub fn glide(ms: usize, note: u8, offset: f64, time: f64, bite: f64) -> Samples {
    let freq = hz(note);
    signal(ms, |t| {
        let p = freq * t + bend(t, freq * offset, time);
        let edge = decay(t, 0.23);
        let wave =
            tone(p) + (0.08 + bite * edge) * tone(2. * p) + bite * 0.68 * tone(3. * p) * edge;
        let wave = if bite > 0.4 {
            wave + edge * (libm::tanh(2.4 * wave) - wave) * 0.63
        } else {
            wave
        };
        wave * decay(t, ms as f64 / 2200.) * ramp((ms as f64 * 0.001 - t) / (ms as f64 * 0.00042))
    })
}

pub fn snare(ms: usize, skin: f64, ring: f64, cut: f64, seed: u32) -> Samples {
    let mut wire = band(seed, cut, 10500.);
    let mut sand = band(seed + 23, 420., 3900.);
    let data = signal(ms, |t| {
        let p = t * skin + bend(t, 102., 0.006);
        (tone(p) + 0.5 * tone(1.63 * p)) * decay(t, ring)
            + ((0.72 + cut / 2300.) * wire() + 1.1 * sand()) * decay(t, ms as f64 / 5200.)
            + 0.6 * tone(1850. * t) * decay(t, 0.0017)
    });
    let shaped = process(
        data,
        DrumShaper::new(SR),
        &[(0, 1.7), (1, -0.5), (4, 0.31)],
        &[],
    );
    if ms > 400 {
        room(shaped, 0.22, 0.37)
    } else {
        shaped
    }
}

pub fn hat(ms: usize, center: f64, seed: u32) -> Samples {
    let mut air = band(seed, center * 0.71, center * 1.95);
    let mut grain = band(seed + 33, center * 0.46, center * 1.28);
    let mut damped = 0.;
    signal(ms, |t| {
        let metal = [0.78, 0.94, 1.037, 1.21, 1.47, 1.65]
            .into_iter()
            .map(|ratio| tone(center * ratio * t + 0.38 * tone(731. * ratio * t)))
            .sum::<f64>();
        let raw = air() + 0.54 * grain() + 0.027 * metal * decay(t, 0.031);
        damped += (raw - damped) * (0.22 + center / 29000.);
        damped * decay(t, ms as f64 / 4800.)
    })
}

fn bursts(t: f64, taps: &[u32], width: f64) -> f64 {
    taps.iter()
        .enumerate()
        .map(|(i, &ms)| {
            let dt = t - ms as f64 / 1000.;
            if dt < 0. {
                0.
            } else {
                ramp(dt / 0.00035) * decay(dt, width) / (1. + 0.14 * i as f64)
            }
        })
        .sum()
}

pub fn clap(ms: usize, taps: &[u32], cut: f64, wet: f32) -> Samples {
    let mut palms = band(518, cut * 0.52, cut * 2.7);
    let mut air = band(831, 1850., 10300.);
    let mut shell = 0.;
    let data = signal(ms, |t| {
        let hit = bursts(t, taps, 0.005);
        let tail = bursts(t, &taps[taps.len() - 1..], ms as f64 / 6400.);
        shell += 0.37 * (palms() - shell);
        (3.4 * shell + 0.58 * air()) * (hit + tail * 0.95) + tone(cut * 0.61 * t) * hit * 0.23
    });
    room(data, wet, 0.38)
}

pub fn strike(ms: usize, f: f64, ratios: &[f64], ring: f64) -> Samples {
    let mut tap = band(8904, 900., 5900.);
    signal(ms, |t| {
        let modes = ratios
            .iter()
            .map(|r| tone(f * r * t) * decay(t, ring / (0.7 + 0.3 * r)) / libm::sqrt(*r))
            .sum::<f64>();
        modes + tap() * decay(t, 0.0028) * 1.3
    })
}

pub fn seeds(ms: usize, taps: &[u32], cut: f64) -> Samples {
    let mut grain = band(978, cut * 0.45, cut * 1.65);
    let mut last = 0.;
    signal(ms, |t| {
        last += 0.43 * (grain() - last);
        let width = if taps.len() == 2 { 0.028 } else { 0.009 };
        last * bursts(t, taps, width) * (0.76 + 0.24 * tone(113. * t))
    })
}

pub fn skin(ms: usize, f: f64, fall: f64) -> Samples {
    let mut hand = band(1193, 460., 4700.);
    signal(ms, |t| {
        let p = f * t + bend(t, fall, 0.018);
        (tone(p) + 0.4 * tone(1.56 * p) * decay(t, 0.033) + 0.22 * tone(2.07 * p) * decay(t, 0.013))
            * decay(t, ms as f64 / 5300.)
            + 1.24 * hand() * decay(t, 0.008)
    })
}

pub fn jingles(ms: usize) -> Samples {
    let mut hiss = band(794, 3200., 11000.);
    let mut damped = 0.;
    signal(ms, |t| {
        let rattle = [4172., 4361., 5871., 6030., 7723., 7908.]
            .iter()
            .map(|f| tone(t * f + 0.48 * tone(t * f * 0.16)))
            .sum::<f64>();
        damped += 0.41 * (hiss() + 0.059 * rattle - damped);
        damped * bursts(t, &[0, 12, 35, 49], 0.044)
    })
}

#[derive(Clone, Copy)]
pub enum Patch {
    Glass,
    Haze,
    Plink,
    Chime,
    Pluck,
    Round,
    Pulse,
    Bounce,
    Keys,
    Lift,
    Brass,
    Organ,
}

pub fn keys(ms: usize, root: u8, intervals: &[u8], patch: Patch) -> Samples {
    use Patch::*;
    // Oscillator morph, second oscillator octave and level, cutoff, envelope,
    // attack, room mix. The amplitude envelope decays to zero while held.
    let (shape, oct, level, cut, amount, attack, wet) = match patch {
        Glass => (0.8, 1., 0.23, 920., 0.43, 4., 0.18),
        Haze => (1.65, 0., 0.39, 510., 0.36, 39., 0.29),
        Plink => (2.47, 1., 0.24, 860., 0.68, 0.65, 0.11),
        Chime => (0.23, 2., 0.41, 1250., 0.44, 1., 0.25),
        Pluck => (1.83, 0., 0.27, 161., 0.61, 0.7, 0.),
        Round => (0.13, 0., 0., 328., 0.15, 3., 0.),
        Pulse => (3., 1., 0.08, 285., 0.45, 0.9, 0.),
        Bounce => (2.18, 0., 0.36, 203., 0.54, 1., 0.),
        Keys => (1.9, 0., 0.36, 680., 0.49, 2., 0.12),
        Lift => (1.31, 1., 0.19, 765., 0.33, 24., 0.22),
        Brass => (2., 0., 0.47, 1190., 0.34, 16., 0.09),
        Organ => (0.37, 1., 0.62, 2220., 0.11, 2., 0.08),
    };
    let notes: Vec<_> = intervals
        .iter()
        .map(|&step| NoteEvent {
            key: root + step,
            id: step as u64 + 1,
            on: true,
            offset: 0,
            velocity: if step == 0 { 1. } else { 0.68 },
            slide: false,
        })
        .collect();
    let bass = intervals.len() == 1;
    let resonance = if matches!(patch, Bounce) { 0.49 } else { 0.21 };
    let mut data = process(
        vec![0.; ms * 48],
        Synth::new(SR),
        &[
            (0, shape),
            (5, if bass { 1. } else { 2. }),
            (6, 0.11),
            (7, 0.),
            (8, 1.),
            (9, oct),
            (11, -5.),
            (12, level),
            (20, cut),
            (21, resonance),
            (23, amount),
            (25, attack),
            (26, ms as f32 * 0.84),
            (27, 0.),
            (29, attack * 1.5),
            (30, ms as f32 * 0.47),
            (31, 0.),
            (34, 3.8),
            (35, 0.05),
        ],
        &notes,
    );
    if bass {
        // Anchor the pitch even when the detuned oscillator phases oppose.
        for (i, s) in data.iter_mut().enumerate() {
            let t = i as f64 / RATE as f64;
            let p = hz(root) * t;
            let colour = match patch {
                Pluck => {
                    (0.53 * tone(2. * p) + 0.31 * tone(4. * p) + 0.2 * tone(7. * p))
                        * decay(t, 0.043)
                }
                Pulse => (0.31 * tone(3. * p) + 0.16 * tone(5. * p)) * decay(t, 0.13),
                Bounce => 0.4 * tone(2. * p + 0.38 * tone(6. * t)) * decay(t, 0.091),
                _ => 0.09 * tone(3. * p),
            };
            *s += ((tone(p) + colour) * decay(t, ms as f64 / 3400.) * 0.34) as f32;
        }
        data
    } else {
        room(data, wet, ms as f32 * 0.0006)
    }
}
