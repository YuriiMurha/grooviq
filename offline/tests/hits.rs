use grooviq_offline::{AnalysisError, detect_hits};

const RATE: u32 = 48_000;

// The two #1192 rhythms, including the 35 ms and 40 ms pairs.
const REGULAR: &[usize] = &[100, 320, 550, 780, 1000, 1240, 1520, 1790];
const CLOSE: &[usize] = &[100, 300, 335, 415, 680, 1000, 1180, 1500, 1540, 1800];

fn drums(times: &[usize]) -> Vec<f32> {
    let mut audio = vec![0.; 2 * RATE as usize];
    let mut seed = 413u32;
    for (i, &ms) in times.iter().enumerate() {
        let hz = 122. + (i % 3) as f64 * 31.;
        let level = if i % 3 == 2 { 0.45 } else { 1. };
        for (frame, sample) in audio[ms * 48..].iter_mut().enumerate() {
            let t = frame as f64 / f64::from(RATE);
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let noise = f64::from(seed) / f64::from(u32::MAX) * 2. - 1.;
            let body = libm::sin(std::f64::consts::TAU * hz * t) * libm::exp(-t / 0.055);
            let click = noise * 0.9 * libm::exp(-t / 0.003);
            *sample += (level * (body + click)) as f32;
        }
    }
    audio
}

#[test]
fn close_pairs_and_silence() {
    for times in [REGULAR, CLOSE] {
        let mono = drums(times);
        let detected = detect_hits(&mono, &mono, RATE, 50).unwrap();
        assert_eq!(detected.hits.len(), times.len());
        for (hit, &ms) in detected.hits.iter().zip(times) {
            assert!(hit.frame.abs_diff((ms * 48) as u64) < 48);
            assert!(hit.strength.is_finite() && hit.strength > 0.);
        }
        let opposite: Vec<_> = mono.iter().map(|x| -x).collect();
        assert_eq!(detect_hits(&mono, &opposite, RATE, 50).unwrap(), detected);
        assert_eq!(detected.omitted, 0);
    }
    let silence = [0.; 4096];
    let empty = detect_hits(&silence, &silence, RATE, 100).unwrap();
    assert!(empty.hits.is_empty());
    assert_eq!(empty.starts().collect::<Vec<_>>(), [0]);
}

#[test]
fn keeps_zero_separate_and_locates_off_grid_hits_in_either_channel() {
    for rate in [8000, 44100, 48000, 96000, 384000] {
        let mut left = vec![0.; rate as usize];
        let mut right = left.clone();
        let at = left.len() / 3 + 3;
        let last = left.len() - 1;
        left[0] = 1.;
        left[at] = 0.5;
        right[at + 2] = 0.5;
        right[last] = 1.;
        let found = detect_hits(&left, &right, rate, 50).unwrap();
        assert_eq!(
            found.starts().collect::<Vec<_>>(),
            [0, at as u64, last as u64]
        );
        assert_eq!(found.omitted, 0);
    }
}

#[test]
fn strongest_63_win_then_return_in_time_order_with_earlier_ties_first() {
    let mut mono = vec![0.; 48 * 30 * 68];
    for i in 1..=66 {
        mono[i * 48 * 30] = 0.25;
    }
    mono[66 * 48 * 30] = 1.;
    let found = detect_hits(&mono, &mono, RATE, 50).unwrap();
    let expected: Vec<_> = (0..=62).chain([66]).map(|i| i * 48 * 30).collect();
    assert_eq!(found.starts().collect::<Vec<_>>(), expected);
    assert_eq!(found.omitted, 3);
    assert!(found.hits[62].strength > found.hits[0].strength);
    assert_eq!(detect_hits(&mono, &mono, RATE, 50).unwrap(), found);
}

#[test]
fn invalid_inputs_never_publish_partial_suggestions() {
    assert_eq!(
        detect_hits(&[0.], &[], RATE, 50),
        Err(AnalysisError::ChannelLength)
    );
    for rate in [0, 7999, 384001, u32::MAX] {
        assert_eq!(
            detect_hits(&[0.], &[0.], rate, 50),
            Err(AnalysisError::InvalidRate)
        );
    }
    for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        let mut mono = vec![0.; 4801];
        mono[2400] = 1.;
        mono[4800] = bad;
        let silent = vec![0.; mono.len()];
        assert_eq!(
            detect_hits(&mono, &silent, RATE, 50),
            Err(AnalysisError::NonFinite)
        );
        assert_eq!(
            detect_hits(&silent, &mono, RATE, 50),
            Err(AnalysisError::NonFinite)
        );
    }
}

#[test]
fn amount_changes_the_quiet_hit_threshold_and_rejects_out_of_range_values() {
    let mut mono = vec![0.; 4800];
    mono[2400] = 0.012;
    assert!(detect_hits(&mono, &mono, RATE, 50).unwrap().hits.is_empty());
    assert_eq!(
        detect_hits(&mono, &mono, RATE, 100).unwrap().hits[0].frame,
        2400
    );
    assert_eq!(
        detect_hits(&mono, &mono, RATE, 101),
        Err(AnalysisError::InvalidAmount)
    );
    assert_eq!(
        detect_hits(&[], &[], RATE, 50),
        Err(AnalysisError::ChannelLength)
    );
}

#[test]
fn duplicate_edges_within_twenty_ms_do_not_take_another_key() {
    let mut mono = vec![0.; 6000];
    for frame in [965, 1157, 1925, 2885] {
        mono[frame] = 1.;
    }
    assert_eq!(
        detect_hits(&mono, &mono, RATE, 50)
            .unwrap()
            .starts()
            .collect::<Vec<_>>(),
        [0, 965, 1925, 2885]
    );
}
