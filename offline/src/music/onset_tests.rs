use super::*;
use std::f64::consts::TAU;

const RATE: u32 = 48000;

fn noise() -> impl FnMut() -> f64 {
    let mut seed = 413u32;
    move || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        f64::from(seed) / f64::from(u32::MAX) * 2. - 1.
    }
}

fn view<'a>(left: &'a [f32], right: &'a [f32]) -> StereoView<'a> {
    StereoView {
        left,
        right,
        rate: RATE,
    }
}

#[test]
fn hats_over_bass_keep_cut_and_midpoint_timing() {
    let cancel = AtomicBool::new(false);
    let mut sections = Vec::new();
    let mut bursts = Vec::new();
    let (mut src, mut dest) = (0, 0);
    for i in 0..64 {
        let n = 48 * (40 + 11 * i % 21);
        let len = (n * (7 + i % 8) + 5) / 10;
        bursts.push((i, 0));
        if i % 4 == 3 {
            bursts.push((i, n / 2));
        }
        sections.push(Section {
            source: src..src + n,
            dest: dest..dest + len,
            cents: (i as i16 % 14 - 6) * 100,
            tempo: n as f64 / len as f64,
            protected: false,
        });
        src += n;
        dest += len;
    }
    let mut data: Vec<_> = (0..src)
        .map(|i| (0.5 * libm::sin(TAU * 55. * i as f64 / f64::from(RATE))) as f32)
        .collect();
    let mut random = noise();
    for &(i, offset) in &bursts {
        for (j, v) in data[sections[i].source.start + offset..]
            .iter_mut()
            .take(3600)
            .enumerate()
        {
            *v += (0.1 * random() * libm::exp(-(j as f64) / 720.)) as f32;
        }
    }
    let input = view(&data, &data);
    let mut out = Stereo::new(dest + 720);
    music(input, &sections, &mut out, &cancel).unwrap();
    let mut cache = PitchCache::default();
    let mut late = Vec::new();
    for (i, section) in sections.iter().enumerate() {
        let mut reference = Stereo::new(section.dest.len() + 240);
        let overlap = if i == 63 { 0 } else { 240 };
        stretch(
            input,
            section,
            overlap,
            Some(0),
            &mut cache,
            &cancel,
            &mut reference,
        )
        .unwrap();
        let slot = &out.left[section.dest.clone()];
        for &(_, offset) in bursts.iter().filter(|&&(index, _)| index == i) {
            // Compare first differences with an unjoined stretch of this same
            // burst. At the cut, start just beyond the 5 ms overlap.
            let at = ((offset as f64 / section.tempo).round() as usize).max(240);
            let delay = (0..=720.min(slot.len() - at - 97))
                .find(|&d| {
                    (at..at + 96).all(|k| {
                        slot[k + d + 1] - slot[k + d] == reference.left[k + 1] - reference.left[k]
                    })
                })
                .unwrap();
            eprintln!("hat {i} {offset} delay {delay}");
            if delay > 48 {
                late.push((i, offset, delay));
            }
        }
    }
    assert!(late.is_empty(), "late hats {late:?}");
    for (i, section) in sections.iter().enumerate().skip(1) {
        assert!(
            has_onset(input, &section.source, &cancel).unwrap(),
            "missed cut {i}"
        );
    }
}

#[test]
fn steady_sources_and_slow_swells_hold_their_phase_search() {
    let mut failures = Vec::new();
    let mut check = |name: String, signal: Vec<f32>| {
        if has_onset(
            view(&signal, &signal),
            &(4800..24000),
            &AtomicBool::new(false),
        )
        .unwrap()
        {
            failures.push(name);
        }
    };
    fn samples(mut f: impl FnMut(f64) -> f64) -> Vec<f32> {
        (0..24000)
            .map(|i| f(i as f64 / f64::from(RATE)) as f32)
            .collect()
    }
    for hz in [40., 55., 80.] {
        check(
            format!("saw {hz}"),
            samples(move |t| (t * hz).fract() * 2. - 1.),
        );
        check(
            format!("pulse {hz}"),
            samples(move |t| if (t * hz).fract() < 0.05 { 1. } else { 0. }),
        );
    }
    let mut random = noise();
    check("noise".into(), samples(move |_| random()));
    check(
        "beating".into(),
        samples(|t| libm::sin(TAU * 220. * t) + libm::sin(TAU * 224. * t)),
    );
    check(
        "pad".into(),
        samples(|t| ((t - 0.1) * 10.).clamp(0., 1.) * libm::sin(TAU * 220. * t)),
    );
    assert!(failures.is_empty(), "unexpected onsets {failures:?}");
}

#[test]
fn percussion_over_sustained_audio_triggers_on_either_channel() {
    let mut random = noise();
    let bass: Vec<_> = (0..12000)
        .map(|i| (0.5 * libm::sin(TAU * 55. * i as f64 / 48000.)) as f32)
        .collect();
    let mut snare = bass.clone();
    let mut hat = bass.clone();
    let mut open: Vec<_> = (0..12000)
        .map(|i| (0.18 * random() * libm::exp(-(i as f64) / 9600.)) as f32)
        .collect();
    for i in 4800..12000 {
        let t = (i - 4800) as f64 / 48000.;
        hat[i] += (0.1 * random() * libm::exp(-t / 0.015)) as f32;
        snare[i] +=
            ((0.15 * random() + 0.2 * libm::sin(TAU * 180. * t)) * libm::exp(-t / 0.03)) as f32;
        open[i] += (0.7 * libm::cos(TAU * 130. * t) * libm::exp(-t / 0.055)) as f32;
    }
    for (name, input) in [
        ("hat", view(&bass, &hat)),
        ("snare", view(&snare, &bass)),
        ("kick", view(&open, &open)),
    ] {
        assert!(
            has_onset(input, &(4800..12000), &AtomicBool::new(false)).unwrap(),
            "missed {name}"
        );
    }
}

#[test]
fn burst_position_and_difference_floor() {
    let mut random = noise();
    let mut signal: Vec<_> = (0..9600)
        .map(|i| {
            let t = (i as f64 - 4800.) / 48000.;
            let hat = if i >= 4800 {
                0.1 * random() * libm::exp(-t / 0.015)
            } else {
                0.
            };
            (0.5 * libm::sin(TAU * 55. * t) + hat) as f32
        })
        .collect();
    let cancel = AtomicBool::new(false);
    for offset in 0..240 {
        assert!(
            has_onset(view(&signal, &signal), &(4800 - offset..9600), &cancel).unwrap(),
            "missed hat at offset {offset}"
        );
    }
    for (i, x) in signal.iter_mut().enumerate() {
        *x = match i {
            ..4800 => random() as f32,
            9360.. => (0.001 * random()) as f32,
            _ => 0.,
        };
    }
    assert!(!has_onset(view(&signal, &signal), &(2400..9600), &cancel).unwrap());
    // A constant offset raises only the signal floor, leaving a tiny
    // difference burst detectable when there was no louder noise.
    signal[..9360].fill(0.);
    for x in &mut signal {
        *x += 0.5;
    }
    assert!(has_onset(view(&signal, &signal), &(2400..9600), &cancel).unwrap());
}
