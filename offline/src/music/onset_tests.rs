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
fn steady_sources_and_slow_swells_hold_their_phase_search() {
    let mut failures = Vec::new();
    let mut check = |name: String, signal: Vec<f32>| {
        if has_onset(
            view(&signal, &signal),
            &(4800..24000),
            &AtomicBool::new(false),
            false,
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
            has_onset(input, &(4800..12000), &AtomicBool::new(false), false).unwrap(),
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
            has_onset(
                view(&signal, &signal),
                &(4800 - offset..9600),
                &cancel,
                false
            )
            .unwrap(),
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
    assert!(!has_onset(view(&signal, &signal), &(2400..9600), &cancel, false).unwrap());
    // A constant offset raises only the signal floor, leaving a tiny
    // difference burst detectable when there was no louder noise.
    signal[..9360].fill(0.);
    for x in &mut signal {
        *x += 0.5;
    }
    assert!(has_onset(view(&signal, &signal), &(2400..9600), &cancel, false).unwrap());
}

const ROWS: [(i16, usize); 6] = [
    (-600, 70),
    (-300, 85),
    (300, 100),
    (500, 120),
    (700, 140),
    (0, 110),
];

#[test]
fn pad_before_hit() {
    let mut random = noise();
    let cancel = AtomicBool::new(false);
    let mut worst = 0f64;
    let mut latest = 0;
    let mut residual = 0f32;
    for kind in ["click", "kick", "snare"] {
        let mut hit = vec![0.; 31200];
        for (i, x) in hit[24000..].iter_mut().enumerate() {
            let t = i as f64 / 48000.;
            let kick = 0.7 * libm::cos(TAU * 130. * t) * libm::exp(-110. * t);
            *x = match kind {
                "click" => kick + if i == 0 { 0.25 } else { 0. },
                "kick" => kick,
                _ => (0.35 * random() + 0.4 * libm::cos(TAU * 180. * t)) * libm::exp(-t / 0.03),
            } as f32;
        }
        // Keep the pad on the left and the hit on the right. The stereo
        // join uses both, but the pad cannot hide a missing attack in the meter.
        let mut chord = vec![0.; hit.len()];
        for (i, x) in chord[..24000].iter_mut().enumerate() {
            *x = ([220., 277., 330.]
                .iter()
                .map(|f| 0.08 * libm::sin(TAU * f * i as f64 / 48000.))
                .sum::<f64>()) as f32;
        }
        let silent = vec![0.; hit.len()];
        for (cents, percent) in ROWS {
            let cut = 12000 + 120 * percent;
            let sections = [
                Section {
                    source: 0..12000,
                    dest: 0..12000,
                    tempo: 1.,
                    ..Default::default()
                },
                Section {
                    source: 12000..24000,
                    dest: 12000..cut,
                    tempo: 100. / percent as f64,
                    cents,
                    ..Default::default()
                },
                Section {
                    source: 24000..31200,
                    dest: cut..cut + 7200,
                    tempo: 1.,
                    ..Default::default()
                },
            ];
            let run = |pad: &[f32]| {
                let mut out = Stereo::new(cut + 8000);
                music(view(pad, &hit), &sections, &mut out, &cancel).unwrap();
                out.right
            };
            let reference = run(&silent);
            let actual = run(&chord);
            let rms = |x: &[f32]| {
                x.iter()
                    .map(|v| f64::from(*v) * f64::from(*v))
                    .sum::<f64>()
                    .sqrt()
            };
            let peak = |x: &[f32]| x.iter().map(|v| v.abs()).fold(0f32, f32::max);
            let range = cut..cut + 96;
            let db =
                20. * libm::log10(rms(&actual[range.clone()]) / rms(&reference[range.clone()]));
            let threshold = 0.25 * peak(&reference[range.clone()]);
            assert!(threshold > 0.);
            let onset = |signal: &[f32]| {
                signal[cut..cut + 720]
                    .iter()
                    .position(|v| v.abs() >= threshold)
                    .unwrap_or(720)
            };
            let delay = onset(&actual).abs_diff(onset(&reference));
            // An extra delayed copy also changes samples after the attack.
            let error = (cut..cut + 720)
                .map(|i| (actual[i] - reference[i]).abs())
                .fold(0f32, f32::max);
            eprintln!("pad {kind} {cents} {percent} dB {db:.5} delay {delay} residual {error}");
            worst = worst.min(db);
            latest = latest.max(delay);
            residual = residual.max(error);
        }
    }
    assert!(worst >= -1. && latest <= 48, "{worst} {latest}");
    assert!(residual < 0.001, "{residual}");
}

#[test]
fn hats_over_bass_keep_cut_and_midpoint_timing() {
    let mut failures = 0;
    for (rate, limited) in [
        (48000, false),
        (32000, true),
        (44100, true),
        (48000, true),
        (96000, true),
        (192000, true),
    ] {
        let ms = rate as usize / 1000;
        let fade = rate as usize / 200;
        let search = 3 * fade;
        let mut worst = 0;
        let mut missed = 0;
        let mut late_count = 0;
        let cancel = AtomicBool::new(false);
        let mut sections = Vec::new();
        let mut bursts = Vec::new();
        let (mut src, mut dest) = (0, 0);
        for i in 0..64 {
            let n = (rate as usize * (40 + 11 * i % 21) + 500) / 1000;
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
            .map(|i| (0.5 * libm::sin(TAU * 55. * i as f64 / f64::from(rate))) as f32)
            .collect();
        let mut random = noise();
        // 120 seeded partials in 4–16 kHz. Match the white burst's 1/3 mean square.
        let mut band = vec![0.; rate as usize / 100];
        if limited {
            for hz in (4000..16000).step_by(100) {
                let phase = TAU * random();
                for (j, x) in band.iter_mut().enumerate() {
                    *x += libm::sin(TAU * f64::from(hz) * j as f64 / f64::from(rate) + phase)
                        / libm::sqrt(180.);
                }
            }
        }
        for &(i, offset) in &bursts {
            for (j, v) in data[sections[i].source.start + offset..]
                .iter_mut()
                .take(search * 5)
                .enumerate()
            {
                *v +=
                    (0.1 * if limited {
                        band[(j + 17 * i) % band.len()]
                    } else {
                        random()
                    } * libm::exp(-(j as f64) / (0.015 * f64::from(rate))))
                        as f32;
            }
        }
        let input = StereoView {
            left: &data,
            right: &data,
            rate,
        };
        let mut out = Stereo::new(dest + search);
        music(input, &sections, &mut out, &cancel).unwrap();
        let mut cache = PitchCache::default();

        for (i, section) in sections.iter().enumerate() {
            let mut reference = Stereo::new(section.dest.len() + fade);
            let overlap = if i == 63 { 0 } else { fade };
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
                let at = ((offset as f64 / section.tempo).round() as usize).max(fade);
                let delay = (0..=search.min(slot.len() - at - 97))
                    .find(|&d| {
                        (at..at + 96).all(|k| {
                            slot[k + d + 1] - slot[k + d]
                                == reference.left[k + 1] - reference.left[k]
                        })
                    })
                    .unwrap_or_else(|| {
                        panic!("no match at {rate} Hz, section {i}, offset {offset}")
                    });
                worst = worst.max(delay);
                late_count += usize::from(delay > ms);
            }
            if i > 0 && !has_onset(input, &section.source, &cancel, false).unwrap() {
                missed += 1;
            }
        }
        eprintln!("band {rate} limited {limited} missed {missed} late {late_count} worst {worst}");
        failures += missed + late_count;
    }
    assert_eq!(failures, 0);
}

#[test]
fn late_cuts() {
    let mut random = noise();
    for kind in ["kick", "snare"] {
        let mut s = vec![0.; 9600];
        for (i, x) in s[4800..].iter_mut().enumerate() {
            let t = i as f64 / 48000.;
            *x = if kind == "kick" {
                0.7 * libm::cos(TAU * 130. * t) * libm::exp(-110. * t)
            } else {
                (0.35 * random() + 0.4 * libm::cos(TAU * 180. * t)) * libm::exp(-t / 0.03)
            } as f32;
        }
        for ms in 0..=4 {
            let yes = has_onset(
                view(&s, &s),
                &(4800 + 48 * ms..9600),
                &AtomicBool::new(false),
                false,
            )
            .unwrap();
            assert!(yes, "missed {kind} cut {ms} ms late");
        }
        assert!(
            has_onset(view(&s, &s), &(4800..4992), &AtomicBool::new(false), false).unwrap(),
            "4 ms {kind}"
        );
    }
}

#[test]
fn attack_can_keep_growing() {
    let mut x = vec![0.1; 9600];
    x[4800..5040].fill(0.3);
    x[5040..].fill(0.33);
    assert!(has_onset(view(&x, &x), &(4800..9600), &AtomicBool::new(false), false).unwrap());
}

#[test]
fn compare_nonoverlapping_windows() {
    let mut x = vec![0.5; 9600];
    x[4800..].fill(1.);
    assert!(has_onset(view(&x, &x), &(4800..9600), &AtomicBool::new(false), false).unwrap());
}

#[test]
fn detuned_saws_are_steady() {
    let x: Vec<_> = (0..24000)
        .map(|i| {
            let t = i as f64 / 48000.;
            ((t * 55.).fract() + (t * 55.1).fract() - 1.) as f32
        })
        .collect();
    assert!(!has_onset(view(&x, &x), &(4800..24000), &AtomicBool::new(false), false).unwrap());
}

#[test]
fn isolated_hat_before_cut_stays_in_the_first_render() {
    let cancel = AtomicBool::new(false);
    let mut random = noise();
    let mut changed = 0;
    for gap in [24, 48, 96, 144, 192] {
        let mut data = vec![0.; 19200];
        for v in &mut data[12000 - gap - 24..12000 - gap] {
            *v = random() as f32 * 0.4;
        }
        let input = view(&data, &data);
        for (cents, percent) in ROWS {
            let cut = 120 * percent;
            let sections = [
                Section {
                    source: 0..12000,
                    dest: 0..cut,
                    cents,
                    tempo: 100. / percent as f64,
                    ..Default::default()
                },
                Section {
                    source: 12000..19200,
                    dest: cut..cut + 7200,
                    tempo: 1.,
                    ..Default::default()
                },
            ];
            let mut reference = Stereo::new(cut + 240);
            stretch(
                input,
                &sections[0],
                240,
                Some(0),
                &mut PitchCache::default(),
                &cancel,
                &mut reference,
            )
            .unwrap();
            let mut joined = Stereo::new(cut + 8000);
            music(input, &sections, &mut joined, &cancel).unwrap();
            let range = cut - 240..cut;
            changed += usize::from(
                joined.left[range.clone()]
                    .iter()
                    .zip(&reference.left[range])
                    .any(|(x, y)| x.to_bits() != y.to_bits()),
            );
        }
    }
    assert_eq!(changed, 0, "changed hat tails");
}

#[test]
fn search_range_depends_on_where_the_attack_lands() {
    let cancel = AtomicBool::new(false);
    let mut shifts = [Vec::new(), Vec::new()];
    for (row, at) in [21600, 24000].into_iter().enumerate() {
        let mut data: Vec<_> = (0..31200)
            .map(|i| (0.15 * libm::sin(TAU * 55. * i as f64 / 48000.)) as f32)
            .collect();
        for (j, x) in data[at..].iter_mut().enumerate() {
            let t = j as f64 / 48000.;
            *x += (0.7 * libm::cos(TAU * 130. * t) * libm::exp(-110. * t)) as f32;
        }
        let input = view(&data, &data);
        for cents in [-1200, -600, 300, 700, 1200] {
            let sections = [
                Section {
                    source: 0..12000,
                    dest: 0..12000,
                    tempo: 1.,
                    cents,
                    ..Default::default()
                },
                Section {
                    source: 12000..24000,
                    dest: 12000..24000,
                    tempo: 1.,
                    ..Default::default()
                },
                Section {
                    source: 24000..31200,
                    dest: 24000..31200,
                    tempo: 1.,
                    cents: 300,
                    ..Default::default()
                },
            ];
            let mut reference = Stereo::new(12240);
            stretch(
                input,
                &sections[1],
                240,
                Some(0),
                &mut PitchCache::default(),
                &cancel,
                &mut reference,
            )
            .unwrap();
            let mut joined = Stereo::new(32000);
            music(input, &sections, &mut joined, &cancel).unwrap();
            let shift = (0..=720)
                .find(|&d| joined.left[12480 + d..12720 + d] == reference.left[480..720])
                .unwrap();
            shifts[row].push(shift);
        }
    }
    eprintln!("search shifts {shifts:?}");
    assert!(shifts[0].iter().any(|&x| x > 0));
    assert!(shifts.iter().flatten().all(|&x| x <= 48));
}

#[test]
fn c1_bass_finds_its_full_period() {
    let bass: Vec<_> = (0..5760)
        .map(|i| (0.5 * libm::sin(TAU * 32.7 * i as f64 / 48000.)) as f32)
        .collect();
    let lag = crate::drums::tail_period(
        view(&bass, &bass),
        &(0..bass.len()),
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(lag, Some(1468));
}
