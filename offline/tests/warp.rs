use grooviq_offline::{RenderError, RenderPlan, StereoView, WARP_VERSION, WarpMode, prepare_warp};
use std::sync::atomic::AtomicBool;

fn plan(n: u64, out: u64, mode: WarpMode) -> RenderPlan {
    RenderPlan {
        version: WARP_VERSION,
        mode,
        source: vec![0, n],
        destination: vec![0, out],
        trim: 0..n,
        cents: vec![0],
        hits: vec![],
    }
}

fn tone(n: usize, rate: u32, hz: f64) -> Vec<f32> {
    (0..n)
        .map(|i| (0.25 * libm::sin(std::f64::consts::TAU * hz * i as f64 / rate as f64)) as f32)
        .collect()
}

fn frequency(samples: &[f32], rate: u32) -> f64 {
    let crossings: Vec<_> = samples
        .windows(2)
        .enumerate()
        .filter(|(_, s)| s[0] <= 0. && s[1] > 0.)
        .map(|(i, s)| i as f64 - f64::from(s[0]) / f64::from(s[1] - s[0]))
        .collect();
    assert!(crossings.len() > 10);
    f64::from(rate) * (crossings.len() - 1) as f64 / (crossings.last().unwrap() - crossings[0])
}

fn render<'a>(
    left: &'a [f32],
    right: &'a [f32],
    rate: u32,
    plan: &RenderPlan,
) -> Result<grooviq_offline::PreparedAudio, RenderError> {
    prepare_warp(
        StereoView { left, right, rate },
        plan.resolve(left.len(), rate)?,
        &AtomicBool::new(false),
    )
}

#[test]
fn tape_keeps_fixed_slots_and_couples_pitch_to_speed() {
    let l = tone(48000, 48000, 330.);
    let r = tone(48000, 48000, 490.);
    for (out, cents, n, ratio) in [
        (24000, 0, 24000, 2.),
        (96000, 0, 96000, 0.5),
        (96000, 1200, 48000, 1.),
        (48000, -1200, 48000, 0.5),
        (96000, -1200, 96000, 0.25),
    ] {
        let mut p = plan(48000, out, WarpMode::Tape);
        p.cents[0] = cents;
        let audio = render(&l, &r, 48000, &p).unwrap();
        assert_eq!(
            (audio.frames(), audio.left().len(), audio.right().len()),
            (out as usize, out as usize, out as usize)
        );
        for (samples, hz) in [(audio.left(), 330.), (audio.right(), 490.)] {
            assert!((frequency(&samples[200..n - 200], 48000) - hz * ratio).abs() < 0.01);
        }
    }
}

#[test]
fn absolute_tape_endpoints_and_converted_trim() {
    let mut p = plan(15, 15, WarpMode::Tape);
    p.source = vec![0, 5, 10, 15];
    p.destination = vec![0, 7, 14, 21];
    p.cents = vec![1200; 3];
    p.trim = 5..10;
    let a = render(&[0.; 15], &[0.; 15], 44100, &p).unwrap();
    assert_eq!(a.boundaries(), [0, 7, 14, 21]);
    assert_eq!(a.trim(), 7..14);
    assert_eq!(a.frames(), 21);
    p.cents.fill(0);
    for (rate, actual, bounds) in [
        (8000, 48000, [0, 42, 84, 126]),
        (32000, 32000, [0, 7, 14, 21]),
        (192000, 192000, [0, 7, 14, 21]),
        (240000, 48000, [0, 1, 3, 4]),
    ] {
        let a = render(&[0.; 15], &[0.; 15], rate, &p).unwrap();
        assert_eq!(a.rate(), actual);
        assert_eq!(a.boundaries(), bounds);
        assert_eq!(a.trim(), bounds[1]..bounds[2]);
    }
    assert!(render(&[0.; 15], &[0.; 15], 384000, &p).is_err());
}

#[test]
fn reject_invalid_plan_before_publishing_audio() {
    let mut p = plan(10, 10, WarpMode::Tape);
    let s = &[0.; 10];
    let bad = |p: &RenderPlan| assert!(render(s, s, 48000, p).is_err());
    p.version += 1;
    bad(&p);
    p.version = WARP_VERSION;
    p.cents[0] = 1201;
    bad(&p);
    p.cents[0] = 0;
    p.mode = WarpMode::Drums;
    p.hits = vec![8, 2];
    bad(&p);
    p.hits.clear();
    p.trim = 4..4;
    bad(&p);
    p.trim = 0..10;
    p.destination[1] = u64::MAX;
    bad(&p);
    p.destination[1] = 4;
    bad(&p);
    p.destination[1] = 20;
    assert!(render(s, s, 7999, &p).is_err());
    assert!(render(s, &s[1..], 48000, &p).is_err());
    assert_eq!(
        render(&[f32::NAN; 10], s, 48000, &p).unwrap_err(),
        RenderError::InvalidInput
    );
    assert!(matches!(
        prepare_warp(
            StereoView {
                left: s,
                right: s,
                rate: 48000
            },
            p.resolve(s.len(), 48000).unwrap(),
            &AtomicBool::new(true)
        ),
        Err(RenderError::Cancelled)
    ));
}

#[test]
fn converted_tape_filters_out_of_band_audio_and_keeps_stereo() {
    let l = tone(48000, 384000, 1100.);
    let r = tone(48000, 384000, 70000.);
    let a = render(&l, &r, 384000, &plan(48000, 48000, WarpMode::Tape)).unwrap();
    assert_eq!(a.rate(), 48000);
    assert_eq!(a.frames(), 6000);
    assert!((frequency(&a.left()[100..5900], 48000) - 1100.).abs() < 0.1);
    assert!(a.right()[100..5900].iter().all(|v| v.abs() < 0.001));
}

#[test]
fn unchanged_cuts_preserve_the_entire_stereo_signal() {
    let l = tone(975, 44100, 800.);
    let r = tone(975, 44100, 440.);
    let mut p = plan(975, 975, WarpMode::Tape);
    p.source = vec![0, 1, 77, 974, 975];
    p.destination = p.source.clone();
    p.cents = vec![0; 4];
    let a = render(&l, &r, 44100, &p).unwrap();
    assert_eq!(a.left(), l);
    assert_eq!(a.right(), r);
}

// Locate the strongest Hann-windowed FFT bin, then refine the peak
// with fractional-bin Goertzel power on the same samples.
fn spectrum_peak(samples: &[f32], rate: u32) -> f64 {
    use rustfft::{FftDirection, Radix4, num_complex::Complex};
    const N: usize = 8192;
    let n = samples.len().min(N);
    let start = (samples.len() - n) / 2;
    let angle = std::f64::consts::TAU / n as f64;
    let window: Vec<_> = samples[start..start + n]
        .iter()
        .enumerate()
        .map(|(i, &s)| f64::from(s) * (1. - libm::cos(angle * i as f64)))
        .collect();
    let mut bins = vec![Complex::default(); N];
    for (bin, &sample) in bins.iter_mut().zip(&window) {
        bin.re = sample;
    }
    Radix4::new(N, FftDirection::Forward)
        .unwrap()
        .process_with_scratch(&mut bins, &mut vec![Complex::default(); N]);
    let center = (0..=N / 2)
        .max_by(|&a, &b| bins[a].norm_sqr().total_cmp(&bins[b].norm_sqr()))
        .unwrap() as f64;
    let power = |bin: f64| {
        let c = 2. * libm::cos(std::f64::consts::TAU * bin / N as f64);
        let (mut a, mut b) = (0., 0.);
        for &s in &window {
            (a, b) = (s + c * a - b, a);
        }
        a * a + b * b - c * a * b
    };
    let (mut lo, mut hi) = (center - 1., center + 1.);
    for _ in 0..28 {
        let delta = (hi - lo) / 3.;
        if power(lo + delta) > power(hi - delta) {
            hi -= delta;
        } else {
            lo += delta;
        }
    }
    (lo + hi) * 0.5 * f64::from(rate) / N as f64
}

#[test]
fn music_corrects_measured_pitch_and_keeps_length() {
    for (rate, cents, factor) in [
        (48000, 1200, 2.),
        (44100, 1200, 2.),
        (32000, 1200, 2.),
        (48000, 50, 0.5),
        (48000, 0, 24008. / 48000.),
        (44100, -500, 0.5),
        (48000, 700, 2.),
        (96000, 0, 0.5),
        (48000, -1200, 0.8),
    ] {
        let n = rate as usize;
        let l = tone(n, rate, 440.);
        let right_hz = if cents == 1200 { 440. } else { 665. };
        let r = tone(n, rate, right_hz);
        let frames = (n as f64 * factor) as usize;
        let mut p = plan(n as u64, frames as u64, WarpMode::Music);
        p.cents[0] = cents;
        let a = render(&l, &r, rate, &p).unwrap();
        assert_eq!((a.frames(), a.right().len()), (frames, frames));
        for (samples, hz) in [(a.left(), 440.), (a.right(), right_hz)] {
            let actual = spectrum_peak(&samples[frames / 4..frames * 3 / 4], rate);
            let error = 1200. * libm::log2(actual / hz) - f64::from(cents);
            eprintln!(
                "{rate} Hz, {factor} duration, {cents} cents, {hz} Hz tone: {actual:.4} Hz, error {error:.3} cents"
            );
            assert!(error.abs() <= 3.);
        }
    }
}

#[test]
fn music_groups_equal_intervals_and_crossfades_speed_changes() {
    let l = tone(48000, 48000, 220.);
    let r = tone(48000, 48000, 330.);
    let mut p = plan(48000, 60000, WarpMode::Music);
    let whole = render(&l, &r, 48000, &p).unwrap();
    p.source = vec![0, 19200, 48000];
    p.destination = vec![0, 24000, 60000];
    p.cents.push(0);
    let split = render(&l, &r, 48000, &p).unwrap();
    assert!(split.left() == whole.left());
    assert!(split.right() == whole.right());
    p.destination[1] = 17003;
    p.cents[1] = 700;
    p.trim = 19200..48000;
    let edited = render(&l, &r, 48000, &p).unwrap();
    assert_eq!(edited.trim(), 17003..60000);
    assert_eq!(edited.frames(), 60000);
    for channel in [edited.left(), edited.right()] {
        let join = &channel[16900..17400];
        assert!(join.windows(2).all(|s| (s[1] - s[0]).abs() < 0.1));
        assert!(join.iter().any(|s| s.abs() > 0.05));
    }
}

fn rms(l: &[f32], r: &[f32]) -> f64 {
    libm::sqrt(
        l.iter()
            .chain(r)
            .map(|&s| f64::from(s) * f64::from(s))
            .sum::<f64>()
            / (2 * l.len()) as f64,
    )
}

#[test]
fn anchored_attacks_keep_their_source_peaks() {
    let n = 48000;
    let hits = [2400usize, 4080, 14160, 24000, 25680, 39120];
    let mut l = vec![0.; n];
    let mut r = vec![0.; n];
    for (j, &hit) in hits.iter().enumerate() {
        let until = hits.get(j + 1).copied().unwrap_or(n);
        for i in hit..until {
            let time = (i - hit) as f64 / 48000.;
            let s = (0.24 * libm::exp(-time * 55.) * libm::cos(std::f64::consts::TAU * 150. * time))
                as f32;
            l[i] = if j % 2 == 0 { s } else { s * 0.3 };
            r[i] = if j % 2 == 0 { -s * 0.3 } else { -s };
        }
    }
    for frames in [24000, 36000, 48000, 72000, 96000] {
        let mut p = plan(n as u64, frames, WarpMode::Drums);
        p.hits = hits.iter().map(|&i| i as u64).collect();
        let a = render(&l, &r, 48000, &p).unwrap();
        assert_eq!(
            (a.frames(), a.right().len()),
            (frames as usize, frames as usize)
        );
        let mut detected = Vec::new();
        for i in 1..a.frames() {
            let dl = (a.left()[i] - a.left()[i - 1]).abs();
            let dr = (a.right()[i] - a.right()[i - 1]).abs();
            if dl.max(dr) > 0.08 && detected.last().is_none_or(|&prev| i - prev > 480) {
                detected.push(i);
            }
        }
        assert_eq!(detected.len(), hits.len(), "{detected:?}");
        let mut worst = 0;
        for (j, (&actual, &src)) in detected.iter().zip(&hits).enumerate() {
            let expected = src * frames as usize / n;
            worst = worst.max(actual.abs_diff(expected));
            let original = l[src].abs().max(r[src].abs());
            let peak = a.left()[actual..actual + 240]
                .iter()
                .chain(&a.right()[actual..actual + 240])
                .fold(0f32, |p, x| p.max(x.abs()));
            let change = 20. * libm::log10(f64::from(peak / original));
            assert!(change.abs() <= 0.5, "{frames} hit {j} peak {change:.4} dB");
            assert_eq!(a.left()[actual].abs() > a.right()[actual].abs(), j % 2 == 0);
            // The previous hit is still decaying for the 35 ms pairs.
            if j == 0 || src - hits[j - 1] > 4800 {
                assert!(
                    rms(
                        &a.left()[expected - 24..expected],
                        &a.right()[expected - 24..expected]
                    ) < 0.015
                );
            }
        }
        let change = 20. * libm::log10(rms(a.left(), a.right()) / rms(&l, &r));
        eprintln!(
            "{frames} frames: {} hits, max error {worst} frames, {change:.4} dB",
            detected.len()
        );
        assert!(worst <= 48);
    }
}

#[test]
fn tiny_and_silent_audio_remain_finite_and_exact() {
    for mode in [WarpMode::Tape, WarpMode::Music, WarpMode::Drums] {
        let single = render(&[0.2], &[-0.4], 48000, &plan(1, 1, mode)).unwrap();
        assert_eq!(single.frames(), 1);
        assert!(single.left()[0].is_finite() && single.right()[0].is_finite());
        let silence = render(&[0.; 2048], &[0.; 2048], 32000, &plan(2048, 4096, mode)).unwrap();
        assert_eq!(silence.frames(), 4096);
        assert!(
            silence
                .left()
                .iter()
                .chain(silence.right())
                .all(|&s| s == 0.)
        );
    }
}

#[test]
fn repitched_drums_keep_full_level() {
    let source: Vec<_> = tone(12000, 48000, 440.)
        .into_iter()
        .map(|s| s * 4.)
        .collect();
    let unity = render(
        &source,
        &source,
        48000,
        &plan(12000, 12000, WarpMode::Drums),
    )
    .unwrap();
    assert!(unity.left() == source);
    let ptrs = (unity.left().as_ptr(), unity.right().as_ptr());
    let (left, right) = unity.into_planes();
    assert_eq!((left.as_ptr(), right.as_ptr()), ptrs);
    let mut p = plan(12000, 15000, WarpMode::Drums);
    p.cents[0] = 1200;
    let a = render(&source, &source, 48000, &p).unwrap();
    let peak = a
        .left()
        .iter()
        .chain(a.right())
        .fold(0f32, |peak, s| peak.max(s.abs()));
    assert!(peak >= 0.99);
    assert!((frequency(&a.left()[100..1900], 48000) - 880.).abs() < 0.1);
    assert_eq!(a.frames(), 15000);
}

#[test]
fn prepared_pcm_matches_fixed_stereo_digests() {
    use sha2::{Digest, Sha256};
    let left = tone(18000, 48000, 233.);
    let right = tone(18000, 48000, 349.);
    let mut actual = Vec::new();
    for mode in [WarpMode::Tape, WarpMode::Music, WarpMode::Drums] {
        let mut p = plan(18000, 20000, mode);
        p.source = vec![0, 7001, 18000];
        p.destination = vec![0, 9051, 20000];
        p.cents = vec![300, -200];
        p.hits = vec![7001];
        let a = render(&left, &right, 48000, &p).unwrap();
        let mut hash = Sha256::new();
        for (l, r) in a.left().iter().zip(a.right()) {
            hash.update(l.to_le_bytes());
            hash.update(r.to_le_bytes());
        }
        let digest = format!("{:x}", hash.finalize());
        eprintln!("{mode:?} {} {digest}", a.frames());
        actual.push((a.frames(), digest));
    }
    assert_eq!(
        actual,
        vec![
            (
                20000,
                "c42141fa931b99256d8491e2955c7aed180752e4b4f14ee3eef0cd8c922f57cc".into()
            ),
            (
                20000,
                "823bef4d65ed2cdb170ba046cf135388e22c371f578f99cf3f93e43e03324da1".into()
            ),
            (
                20000,
                "1b5a43ef1bc057587490daa78869383e9f7ad72300649ff2597d09418f00af48".into()
            )
        ]
    );
}

#[test]
fn odd_attack_does_not_invalidate_double_speed() {
    // At 44.1 kHz half of a 1,543-frame gap ends on a half frame.
    // Rounding its endpoint up takes half a frame from the following gap.
    let mut samples = vec![0.; 44100];
    samples[1543] = 0.5;
    let mut p = plan(44100, 22050, WarpMode::Drums);
    p.hits = vec![1543];
    let a = render(&samples, &samples, 44100, &p).unwrap();
    assert_eq!(a.frames(), 22050);
    assert!(a.left()[772] > 0.1);
}

#[test]
fn tape_matches_continuous_region_cuts_and_gap_decays() {
    // The continuous sampler uses a 96-frame release at 48 kHz, even
    // when the gap ends inside that release.
    let mut p = plan(3000, 3000, WarpMode::Tape);
    p.source = vec![0, 1000, 2000, 3000];
    p.destination = p.source.clone();
    p.cents = vec![-1200, 1200, 0];
    let a = render(&[1.; 3000], &[1.; 3000], 48000, &p).unwrap();
    assert_eq!(a.boundaries(), [0, 1000, 2000, 3000]);
    for (i, expected) in [
        (903, 1.),
        (951, 0.5),
        (999, 0.),
        (1000, 0.),
        (1048, 0.5),
        (1499, 1.),
        (1547, 0.5),
        (1595, 0.),
        (1999, 0.),
        (2000, 0.),
        (2048, 0.5),
        (2096, 1.),
    ] {
        assert!((a.left()[i] - expected).abs() < 1e-6, "frame {i}");
    }
}

#[test]
fn rounding_does_not_invalidate_exact_speed_limits() {
    for rate in [11025, 22050, 352800, 384000] {
        for slot in [101, 404] {
            for mode in [WarpMode::Tape, WarpMode::Music, WarpMode::Drums] {
                let mut p = plan(1616, 8 * slot, mode);
                p.source = (0..=8).map(|i| i * 202).collect();
                p.destination = (0..=8).map(|i| i * slot).collect();
                p.cents = vec![0; 8];
                let a = render(&[0.; 1616], &[0.; 1616], rate, &p).unwrap();
                assert_eq!(
                    a.frames(),
                    ((8 * slot * 48000 + u64::from(rate) / 2) / u64::from(rate)) as usize
                );
            }
        }
    }
}

#[test]
fn only_drums_considers_hits_and_merges_collisions() {
    let l = tone(320, 384000, 440.);
    for mode in [WarpMode::Tape, WarpMode::Music, WarpMode::Drums] {
        let mut p = plan(320, 160, mode);
        p.source = vec![0, 160, 320];
        p.destination = vec![0, 80, 160];
        p.cents.push(0);
        p.hits = vec![1, 64, 65, 152, 161, 319];
        let merged = render(&l, &l, 384000, &p).unwrap();
        p.hits = if mode == WarpMode::Drums {
            vec![64, 160]
        } else {
            vec![]
        };
        let expected = render(&l, &l, 384000, &p).unwrap();
        assert_eq!(merged.left(), expected.left());
    }
}

#[test]
fn drums_keep_the_bass_under_and_between_hits() {
    let n = 96000;
    let mut l = tone(n, 48000, 55.);
    let r: Vec<_> = (0..n)
        .map(|i| (0.25 * libm::cos(std::f64::consts::TAU * 55. * i as f64 / 48000.)) as f32)
        .collect();
    for i in (0..n).step_by(12000) {
        l[i] += 0.4;
    }
    for frames in [48000, 192000] {
        let mut p = plan(n as u64, frames, WarpMode::Drums);
        p.hits = (12000..n as u64).step_by(12000).collect();
        let a = render(&l, &r, 48000, &p).unwrap();
        assert!(
            a.left()
                .iter()
                .zip(a.right())
                .all(|(&x, &y)| x != 0. || y != 0.)
        );
        let slot = frames as usize / 8;
        let mut worst = 0f64;
        let mut step = 0f32;
        let mut boundary = 0f32;
        for start in (0..a.frames()).step_by(slot) {
            if start > 0 {
                // Remove the intentional impulse before measuring the bass step.
                boundary = boundary.max((a.left()[start] - 0.4 - a.left()[start - 1]).abs());
                boundary = boundary.max((a.right()[start] - a.right()[start - 1]).abs());
            }
            for j in (2160..4320).step_by(240).chain([slot - 240]) {
                let w = start + j..start + j + 240;
                let level = rms(&a.left()[w.clone()], &a.right()[w.clone()]);
                // Quadrature makes the reference independent of the window's phase.
                let db = 20. * libm::log10(level * std::f64::consts::SQRT_2 / 0.25);
                worst = worst.max(db.abs());
                for channel in [a.left(), a.right()] {
                    for pair in channel[w.clone()].windows(2) {
                        step = step.max((pair[1] - pair[0]).abs());
                    }
                }
            }
        }
        eprintln!(
            "{frames} frames: bass {worst:.3} dB, max step {step:.5}, boundary {boundary:.5}"
        );
        assert!(worst <= 1. && step < 0.008);
        assert!(boundary <= 3. * 0.25 * std::f32::consts::TAU * 55. / 48000.);
    }
}

#[test]
fn preflight_names_bad_intervals_and_binds_the_input() {
    let mut p = plan(4800, 4800, WarpMode::Tape);
    p.source = vec![0, 2400, 4800];
    p.destination = vec![0, 2400, 7201];
    p.cents.push(0);
    assert_eq!(
        p.resolve(4800, 48000).unwrap_err(),
        RenderError::InvalidPlan { interval: 1 }
    );
    p.destination[2] = 4800;
    for (n, rate) in [(4799, 48000), (4800, 44100)] {
        let s = vec![0.; n];
        let input = StereoView {
            left: &s,
            right: &s,
            rate,
        };
        assert_eq!(
            prepare_warp(
                input,
                p.resolve(4800, 48000).unwrap(),
                &AtomicBool::new(false)
            )
            .unwrap_err(),
            RenderError::InvalidInput
        );
    }
    let mut data = vec![f32::MAX; 4800];
    data[2400] = -f32::MAX;
    p.cents[0] = -1200;
    assert_eq!(
        render(&data, &data, 48000, &p).unwrap_err(),
        RenderError::NonFinite
    );
}

#[test]
fn music_joins_are_phase_aligned() {
    let l = tone(48000, 48000, 220.);
    let r: Vec<_> = l.iter().map(|s| -s).collect();
    for at in [12000, 24000, 27131] {
        let mut p = plan(48000, 48000, WarpMode::Music);
        p.source = vec![0, at, 48000];
        p.destination = p.source.clone();
        p.cents.push(300);
        let a = render(&l, &r, 48000, &p).unwrap();
        let k = at as usize;
        let reference = rms(&l[k - 4800..k], &r[k - 4800..k]);
        let worst = (k - 96..=k + 240)
            .map(|i| rms(&a.left()[i..i + 96], &a.right()[i..i + 96]))
            .fold(f64::INFINITY, f64::min);
        let db = 20. * libm::log10(worst / reference);
        eprintln!("join {at}: {db:.3} dB");
        assert!(db >= -3.);
        assert!(
            a.left()[k..k + 240]
                .iter()
                .zip(&a.right()[k..k + 240])
                .all(|(l, r)| (l + r).abs() < 0.0001)
        );
    }
}

#[test]
fn short_final_music_section_limits_the_overlap() {
    let s = tone(24003, 48000, 220.);
    let mut p = plan(24003, 24003, WarpMode::Music);
    p.source = vec![0, 24000, 24003];
    p.destination = p.source.clone();
    p.cents.push(100);
    assert_eq!(render(&s, &s, 48000, &p).unwrap().frames(), 24003);
}

#[test]
fn close_drums_protect_four_fifths_of_the_slot() {
    let s = tone(2000, 48000, 220.);
    let a = render(&s, &s, 48000, &plan(2000, 1000, WarpMode::Drums)).unwrap();
    assert!(a.left()[..800] == s[..800]);
}

#[test]
fn drums_merge_neighbors_on_a_destination_frame_or_cut() {
    let l = tone(4800, 48000, 220.);
    let mut p = plan(4800, 2400, WarpMode::Drums);
    p.source = vec![0, 2400, 4800];
    p.destination = vec![0, 1200, 2400];
    p.cents.push(0);
    for (hits, expected) in [(vec![1199, 1200], 1199), (vec![2399], 2400)] {
        p.hits = hits;
        let a = render(&l, &l, 48000, &p).unwrap();
        p.hits = vec![expected];
        let b = render(&l, &l, 48000, &p).unwrap();
        assert!(a.left() == b.left());
    }
}

#[test]
fn converted_tape_rejects_collapsed_slots_but_keeps_subframe_trims() {
    let mut p = plan(32, 16, WarpMode::Tape);
    p.source.insert(1, 6);
    p.destination.insert(1, 3);
    p.cents.push(0);
    assert_eq!(
        p.resolve(32, 384000).unwrap_err(),
        RenderError::InvalidPlan { interval: 0 }
    );
    p.source[1] = 3;
    p.destination = vec![0, 5, 32];
    assert_eq!(
        p.resolve(32, 384000).unwrap_err(),
        RenderError::InvalidPlan { interval: 0 }
    );
    let mut p = plan(32, 16, WarpMode::Tape);
    for (trim, expected) in [(0..1, 0..1), (16..17, 1..2), (31..32, 1..2)] {
        p.trim = trim;
        assert_eq!(p.resolve(32, 384000).unwrap().trim(), expected);
    }
    p.source.insert(1, 16);
    p.destination.insert(1, 8);
    p.cents.push(0);
    p.trim = 15..16;
    assert_eq!(p.resolve(32, 384000).unwrap().trim(), 0..1);
}

#[test]
fn equal_tape_slots_restart_at_the_cut() {
    let mut p = plan(960, 960, WarpMode::Tape);
    p.source.insert(1, 480);
    p.destination = p.source.clone();
    p.cents = vec![1200; 2];
    let mut s = [0.; 960];
    s[720] = 1.;
    let a = render(&s, &s, 48000, &p).unwrap();
    assert!(a.left()[..480].iter().all(|&v| v == 0.));
    assert!(a.left()[600] > 0.4);
    let mut p = plan(5, 5, WarpMode::Tape);
    p.cents[0] = -1200;
    let a = render(&[1.; 5], &[1.; 5], 48000, &p).unwrap();
    for (&v, y) in a.left().iter().zip([1., 0.75, 0.5, 0.25, 0.]) {
        assert!((v - y).abs() < 1e-6);
    }
}

#[test]
fn music_pitch_at_the_low_ratio_corner() {
    let s = tone(96000, 96000, 3520.);
    let mut p = plan(96000, 59520, WarpMode::Music);
    p.cents[0] = -1200;
    let a = render(&s, &s, 96000, &p).unwrap();
    let error = 1200. * libm::log2(spectrum_peak(a.left(), 96000) / 1760.);
    eprintln!("corner {error:.4} cents");
    assert!(error.abs() <= 4.);
}

#[test]
fn music_joins_preserve_stereo_power_across_pitch_and_speed_changes() {
    for (hz, cents, factor) in [
        (220., 1200, 1.),
        (440., 700, 1.5),
        (440., 1200, 1.),
        (220., 1200, 2.),
        (55., -1200, 1.),
        (35., 300, 1.),
    ] {
        let l = tone(48000, 48000, hz);
        let r: Vec<_> = (0..48000)
            .map(|i| (0.25 * libm::cos(std::f64::consts::TAU * hz * i as f64 / 48000.)) as f32)
            .collect();
        let mut worst = 0f64;
        for at in [12000, 24000, 27131] {
            let mut p = plan(
                48000,
                at + ((48000 - at) as f64 * factor) as u64,
                WarpMode::Music,
            );
            p.source.insert(1, at);
            p.destination.insert(1, at);
            p.cents.push(cents);
            let a = render(&l, &r, 48000, &p).unwrap();
            let k = at as usize;
            for i in k - 96..=k + 240 {
                let level = rms(&a.left()[i..i + 96], &a.right()[i..i + 96]);
                worst = worst.min(20. * libm::log10(level * std::f64::consts::SQRT_2 / 0.25));
            }
        }
        eprintln!("{hz} Hz {cents} x{factor} join {worst:.3} dB");
        assert!(worst >= -3.);
    }
}

#[test]
fn drums_bridge_stretched_tails_into_stretched_and_copied_attacks() {
    let l = tone(48000, 48000, 55.);
    let r: Vec<_> = (0..48000)
        .map(|i| (0.25 * libm::cos(std::f64::consts::TAU * 55. * i as f64 / 48000.)) as f32)
        .collect();
    for (first, second) in [
        (12000, 48000),
        (48000, 12000),
        (12000, 24000),
        (48000, 24000),
    ] {
        let mut p = plan(48000, first + second, WarpMode::Drums);
        p.source.insert(1, 24000);
        p.destination.insert(1, first);
        p.cents.push(0);
        let a = render(&l, &r, 48000, &p).unwrap();
        let k = first as usize;
        let step = [a.left(), a.right()]
            .into_iter()
            .map(|ch| (ch[k] - ch[k - 1]).abs())
            .fold(0f32, f32::max);
        eprintln!("Drums {first} → {second} step {step:.6}");
        assert!(step <= 3. * 0.25 * std::f32::consts::TAU * 55. / 48000.);
    }
}

#[test]
fn music_after_silence_keeps_its_nominal_position() {
    let mut s = vec![0.; 48000];
    s[36000] = 1.;
    let mut p = plan(48000, 48000, WarpMode::Music);
    p.source.insert(1, 24000);
    p.destination = p.source.clone();
    p.cents = vec![300, 0];
    let a = render(&s, &s, 48000, &p).unwrap();
    assert!(a.left()[36000] > 0.5);
}

#[test]
fn music_click_timing_tracks_the_plan_at_both_clocks() {
    for rate in [32000, 48000, 96000, 192000] {
        let n = rate as usize / 2;
        let mut s = vec![0.; n];
        s[n / 2] = 1.;
        for (cents, percent) in [
            (600, 200),
            (1200, 137),
            (1200, 200),
            (-1200, 50),
            (-700, 150),
        ] {
            let boundary = n / 2 * percent / 100;
            let mut p = plan(n as u64, (boundary + n / 2) as u64, WarpMode::Music);
            p.source.insert(1, n as u64 / 2);
            p.destination.insert(1, boundary as u64);
            p.cents = vec![cents, 0];
            let a = render(&s, &s, rate, &p).unwrap();
            let (index, peak) = a
                .left()
                .iter()
                .enumerate()
                .max_by(|a, b| a.1.abs().total_cmp(&b.1.abs()))
                .unwrap();
            let error = index.abs_diff(boundary);
            eprintln!("{rate} Hz {cents} x{percent}% click error {error} frames");
            assert!(peak.abs() > 0.1 && error <= rate as usize / 1000);
        }
    }
}

#[test]
fn drums_keep_a_sharp_hit_after_a_loud_tail() {
    let mut s = tone(24000, 48000, 55.);
    s[12000..].fill(0.);
    s[12000] = 0.8;
    for frames in [12000, 24000, 36000, 48000] {
        let mut p = plan(24000, frames, WarpMode::Drums);
        p.hits = vec![12000];
        let a = render(&s, &s, 48000, &p).unwrap();
        let k = frames as usize / 2;
        assert_eq!(a.left()[k], s[12000]);
        assert!((a.left()[k - 1] - s[11999]).abs() < 1e-6);
    }
}

#[test]
fn music_kick_inside_a_held_note_stays_on_time() {
    let mut s = tone(48000, 48000, 55.);
    // Measure the join in quadrature so a bass zero crossing isn't counted as a dip.
    let right: Vec<_> = (0..48000)
        .map(|i| (0.15 * libm::cos(std::f64::consts::TAU * 55. * i as f64 / 48000.)) as f32)
        .collect();
    for v in &mut s {
        *v *= 0.6;
    }
    let at = 24000;
    for (i, x) in s[at + 9600..].iter_mut().enumerate() {
        let t = i as f64 / 48000.;
        *x += (0.7 * libm::exp(-t * 110.) * libm::cos(std::f64::consts::TAU * 130. * t)) as f32;
    }
    let mut p = plan(48000, 48000, WarpMode::Music);
    p.source.insert(1, at as u64);
    p.destination = p.source.clone();
    for cents in [-1200, -600, 300, 700, 1200] {
        p.cents = vec![cents, 0];
        let a = render(&s, &right, 48000, &p).unwrap();
        let (pos, step) = a
            .left()
            .windows(2)
            .enumerate()
            .max_by(|(_, x), (_, y)| (x[1] - x[0]).abs().total_cmp(&(y[1] - y[0]).abs()))
            .unwrap();
        let dip = (at..at + 240)
            .map(|k| rms(&a.left()[k..k + 96], &a.right()[k..k + 96]))
            .fold(f64::INFINITY, f64::min);
        eprintln!(
            "{cents} interior kick at {} dip {:.3} dB",
            pos + 1,
            20. * libm::log10(dip * std::f64::consts::SQRT_2 / 0.15)
        );
        assert!((pos + 1).abs_diff(at + 9600) <= 48 && (step[1] - step[0]).abs() > 0.3);
    }
}

#[test]
fn drums_short_sections_keep_bass_steps_small() {
    let s: Vec<_> = tone(10000, 48000, 55.)
        .into_iter()
        .map(|x| x * 2.)
        .collect();
    let normal = 0.5 * std::f32::consts::TAU * 55. / 48000.;
    for ms in [10, 20, 29] {
        let end = ms * 48;
        let cut = end * 7 / 5;
        let mut p = plan(10000, cut + 10000 - end, WarpMode::Drums);
        p.source.insert(1, end);
        p.destination.insert(1, cut);
        p.cents.push(0);
        for protected in [false, true] {
            if protected {
                p.hits.push(end);
            }
            let a = render(&s, &s, 48000, &p).unwrap();
            let mut hit = s.clone();
            hit[end as usize] += 0.4;
            let b = render(&hit, &hit, 48000, &p).unwrap();
            let actual = a
                .left()
                .iter()
                .zip(b.left())
                .position(|(x, y)| (x - y).abs() > 0.2)
                .unwrap();
            eprintln!("hit lateness {} frames", actual.abs_diff(cut as usize));
            let step = a
                .left()
                .windows(2)
                .map(|w| (w[1] - w[0]).abs())
                .fold(0f32, f32::max);
            eprintln!(
                "{ms} ms protected {protected}: step {step:.6} = {:.2}x",
                step / normal
            );
            assert!(step <= 3. * normal);
            assert!(actual.abs_diff(cut as usize) <= 48);
            if protected {
                assert_eq!(b.left()[cut as usize], hit[end as usize]);
            }
        }
    }
}

#[test]
fn drums_close_hits_leave_the_dry_attack_intact() {
    let s = tone(4800, 48000, 440.);
    let mut p = plan(4800, 3360, WarpMode::Drums);
    p.hits = vec![96];
    let a = render(&s, &s, 48000, &p).unwrap();
    assert_eq!(&a.left()[..54], &s[..54]);
}

#[test]
fn music_double_speed_has_full_preroll_at_192khz() {
    let s = tone(96000, 192000, 55.);
    let mut p = plan(96000, 72000, WarpMode::Music);
    p.source.insert(1, 48000);
    p.destination.insert(1, 48000);
    p.cents.push(0);
    let a = render(&s, &s, 192000, &p).unwrap();
    assert_eq!(a.frames(), 72000);
    assert!(rms(&a.left()[50000..], &a.right()[50000..]) > 0.1);
}

#[test]
fn drums_low_bass_steps() {
    let mut worst = 0f32;
    for hz in [31., 32.7, 41., 49.] {
        let s: Vec<_> = tone(10000, 48000, hz).into_iter().map(|x| x * 2.).collect();
        let normal = 0.5 * std::f32::consts::TAU * hz as f32 / 48000.;
        for ms in [30, 36, 45, 60, 120] {
            let end = ms * 48;
            let cut = end * 7 / 5;
            let mut p = plan(10000, cut + 10000 - end, WarpMode::Drums);
            p.source.insert(1, end);
            p.destination.insert(1, cut);
            p.cents.push(0);
            for protected in [false, true] {
                if protected {
                    p.hits.push(end);
                }
                let a = render(&s, &s, 48000, &p).unwrap();
                let (at, step) = a
                    .left()
                    .windows(2)
                    .map(|w| (w[1] - w[0]).abs() / normal)
                    .enumerate()
                    .max_by(|a, b| a.1.total_cmp(&b.1))
                    .unwrap();
                worst = worst.max(step);
                eprintln!("low {hz} {ms} {protected} {step:.4} at {at} cut {cut}");
            }
        }
    }
    assert!(worst <= 3., "worst {worst}");
}

#[test]
fn sustained_before_hit() {
    for (hz, cents, factor) in [
        (220., 1200, 1.),
        (440., 700, 1.5),
        (440., 1200, 1.),
        (220., 1200, 2.),
        (55., -1200, 1.),
        (35., 300, 1.),
    ] {
        let mut worst = 0f64;
        for at in [12000, 24000, 27131] {
            let mut l = tone(55200, 48000, hz);
            let mut r: Vec<_> = (0..55200)
                .map(|i| (0.25 * libm::cos(std::f64::consts::TAU * hz * i as f64 / 48000.)) as f32)
                .collect();
            for (i, v) in l[48000..].iter_mut().enumerate() {
                let t = i as f64 / 48000.;
                *v = (0.7 * libm::cos(std::f64::consts::TAU * 130. * t) * libm::exp(-110. * t))
                    as f32;
            }
            r[48000..].fill(0.);
            let end = at + ((48000 - at) as f64 * factor) as u64;
            let mut p = plan(55200, end + 7200, WarpMode::Music);
            p.source = vec![0, at, 48000, 55200];
            p.destination = vec![0, at, end, end + 7200];
            p.cents = vec![0, cents, 0];
            let a = render(&l, &r, 48000, &p).unwrap();
            for k in at as usize - 96..=at as usize + 240 {
                worst = worst.min(
                    20. * libm::log10(
                        rms(&a.left()[k..k + 96], &a.right()[k..k + 96]) * std::f64::consts::SQRT_2
                            / 0.25,
                    ),
                );
            }
        }
        assert!(worst >= -2.65, "{hz} Hz {cents} x{factor} {worst:.3} dB");
        eprintln!("sustained before hit {hz} {cents} {factor} {worst:.3}");
    }
}

#[test]
fn cut_attack_and_protected_bass_digest() {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    let mut music = tone(19200, 48000, 220.);
    for (i, x) in music[12000..].iter_mut().enumerate() {
        let t = i as f64 / 48000.;
        *x = (0.8 * libm::cos(std::f64::consts::TAU * 130. * t) * libm::exp(-110. * t)) as f32;
    }
    let mut p = plan(19200, 15600, WarpMode::Music);
    p.source.insert(1, 12000);
    p.destination.insert(1, 8400);
    p.cents = vec![-600, 0];
    let a = render(&music, &music, 48000, &p).unwrap();
    let bass: Vec<_> = tone(10000, 48000, 31.)
        .into_iter()
        .map(|x| 2. * x)
        .collect();
    let mut p = plan(10000, 10691, WarpMode::Drums);
    p.source.insert(1, 1728);
    p.destination.insert(1, 2419);
    p.cents.push(0);
    p.hits.push(1728);
    let b = render(&bass, &bass, 48000, &p).unwrap();
    for audio in [a, b] {
        for (l, r) in audio.left().iter().zip(audio.right()) {
            hash.update(l.to_le_bytes());
            hash.update(r.to_le_bytes());
        }
    }
    let digest = format!("{:x}", hash.finalize());
    eprintln!("Attack and bass {digest}");
    // Disabling the pre-cut fade, accepting an unmatched repeat, or forcing
    // a 1 ms correction changed this digest to 480e43ea, 7f1ac3f2, 36ff376e.
    assert_eq!(
        digest,
        "c557077e5d87fea645607488811b83e23ca2758158a2f044444781e6f5b2f885"
    );
}
