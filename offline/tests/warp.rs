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
        plan,
        &AtomicBool::new(false),
    )
}

#[test]
fn tape_couples_measured_pitch_and_duration() {
    let l = tone(48000, 48000, 330.);
    let r = tone(48000, 48000, 490.);
    for (out, cents, n, ratio) in [
        (24000, 0, 24000, 2.),
        (96000, 0, 96000, 0.5),
        (96000, 1200, 48000, 1.),
        (48000, -1200, 96000, 0.5),
    ] {
        let mut p = plan(48000, out, WarpMode::Tape);
        p.cents[0] = cents;
        let audio = render(&l, &r, 48000, &p).unwrap();
        assert_eq!(
            (audio.frames(), audio.left().len(), audio.right().len()),
            (n, n, n)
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
    assert_eq!(a.boundaries(), [0, 4, 7, 11]);
    assert_eq!(a.trim(), 4..7);
    assert_eq!(a.frames(), 11);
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
    p.cents[0] = -1200;
    bad(&p);
    p.cents[0] = 0;
    assert!(render(s, s, 7999, &p).is_err());
    assert!(render(s, &s[1..], 48000, &p).is_err());
    assert!(render(&[f32::NAN; 10], s, 48000, &p).is_err());
    assert!(matches!(
        prepare_warp(
            StereoView {
                left: s,
                right: s,
                rate: 48000
            },
            &p,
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
