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
    // First millisecond of squared differences from each known drum frame.
    let regular = [
        0x41b80092, 0x418ec4f4, 0x405d9f0d, 0x41768c30, 0x4190b016, 0x405f9f69, 0x416a1719,
        0x41ab3ca5,
    ];
    let close = [
        0x41b80092, 0x418ec3b7, 0x402ba0e0, 0x418e41f8, 0x41b2853b, 0x409a199e, 0x4186991d,
        0x41ba770f, 0x408b002c, 0x41c7c9f0,
    ];
    for (times, bits) in [(REGULAR, &regular[..]), (CLOSE, &close[..])] {
        let mono = drums(times);
        let detected = detect_hits(&mono, &mono, RATE, 50).unwrap();
        assert_eq!(detected.hits.len(), times.len());
        assert_eq!(bits.len(), times.len());
        for ((hit, &ms), &strength) in detected.hits.iter().zip(times).zip(bits) {
            assert_eq!(hit.frame, (ms * 48) as u64);
            assert_eq!(hit.strength.to_bits(), strength);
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
    assert_eq!(
        detect_hits(&[0.], &[0., 0.], RATE, 50),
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

#[test]
fn gradual_attack_starts_in_the_previous_window_at_44100_hz() {
    let mut x = vec![0.; 44100 * 3];
    let frame = (2897 * 44100 + 500) / 1000 - 1;
    x[frame] = 0.005;
    for (i, s) in x[frame + 1..frame + 46].iter_mut().enumerate() {
        *s = (i + 1) as f32 * 0.01;
    }
    let found = detect_hits(&x, &x, 44100, 50).unwrap();
    assert_eq!(found.starts().collect::<Vec<_>>(), [0, frame as u64]);
    // At 44.1 kHz the score includes 45 samples, even across a 44-frame window.
    let strength = x[frame - 1..frame + 45]
        .windows(2)
        .map(|w| {
            let d = f64::from(w[1]) - f64::from(w[0]);
            d * d
        })
        .sum::<f64>() as f32;
    assert_eq!(found.hits[0].strength.to_bits(), strength.to_bits());
}

#[test]
fn hold_off_expiring_during_an_attack_never_creates_a_cut() {
    for gap in [10, 15, 19] {
        let mut x = drums(&[100, 100 + gap]);
        // Keep the second attack above threshold across the hold-off boundary.
        for (i, s) in x[(100 + gap) * 48..][..96].iter_mut().enumerate() {
            *s = if i % 2 == 0 { 0.8 } else { -0.8 };
        }
        let found = detect_hits(&x, &x, RATE, 50).unwrap();
        assert_eq!(found.starts().collect::<Vec<_>>(), [0, 4800], "{gap} ms");
    }
}

#[test]
fn first_pad_owns_the_opening_twenty_ms() {
    for opening in [0, 7, 48, 807] {
        let mut x = vec![0.; 4096];
        x[opening] = 0.1;
        x[960] = 1.;
        let found = detect_hits(&x, &x, RATE, 50).unwrap();
        assert_eq!(
            found.starts().collect::<Vec<_>>(),
            [0, 960],
            "opening at {opening}"
        );
    }
}

#[test]
fn strength_uses_the_same_span_at_every_window_offset() {
    let drum = drums(&[100]);
    for offset in [0, 1, 16, 24, 46, 47] {
        let mut x = vec![0.; offset];
        x.extend_from_slice(&drum);
        let found = detect_hits(&x, &x, RATE, 50).unwrap();
        assert_eq!(found.hits.len(), 1);
        assert_eq!(found.hits[0].frame, 4800 + offset as u64);
        assert_eq!(
            found.hits[0].strength.to_bits(),
            0x41b80092,
            "offset {offset}"
        );
    }
}

#[test]
fn amount_scales_the_energy_threshold() {
    // Alternating zero and a constant gives exactly one fixed difference per frame.
    for (amount, limit) in [(0, 8.), (50, 5.), (100, 2.)] {
        for (ratio, expected) in [(limit - 0.02, 0), (limit + 0.02, 1)] {
            let mut x = vec![0.; 48 * 101];
            for i in (0..x.len()).step_by(2) {
                x[i] = if i < 4800 {
                    0.125
                } else {
                    0.125 * libm::sqrtf(ratio)
                };
            }
            let found = detect_hits(&x, &x, RATE, amount).unwrap();
            assert_eq!(found.hits.len(), expected, "amount {amount}, ratio {ratio}");
        }
    }
}

#[test]
fn quiet_attacks_remain_visible_at_high_sample_rates() {
    for rate in [48000, 192000] {
        let ms = rate / 1000;
        let mut x = vec![0.; rate];
        // Same one-ms triangular pulses at both rates, peak just below -20 dB.
        for n in 1..=16 {
            let frame = n * 50 * ms;
            for k in 0..ms {
                x[frame + k] = 0.192 * (k + 1).min(ms - 1 - k) as f32 / ms as f32;
            }
        }
        let found = detect_hits(&x, &x, rate as u32, 50).unwrap();
        assert_eq!(
            found.starts().collect::<Vec<_>>(),
            (0..=16).map(|n| (n * 50 * ms) as u64).collect::<Vec<_>>()
        );
    }
}

fn hiss() -> Vec<f32> {
    let mut x = vec![0.0005f32; 6000];
    for s in x.iter_mut().step_by(2) {
        *s = -*s;
    }
    x
}

#[test]
fn a_run_reaching_the_boundary_starts_at_its_own_first_sample() {
    let mut x = hiss();
    x[4760] = 0.006;
    for i in [4790, 4794, 4798] {
        x[i] = 0.006;
    }
    x[4800] = 0.5;
    let found = detect_hits(&x, &x, RATE, 50).unwrap();
    assert_eq!(found.starts().collect::<Vec<_>>(), [0, 4790]);
}

#[test]
fn gaps_up_to_an_eighth_of_a_millisecond_join_a_run() {
    for (s, expected) in [(4791, 4791), (4790, 4798)] {
        let mut x = hiss();
        x[s] = 0.006;
        x[4798] = 0.006;
        x[4800] = 0.5;
        let found = detect_hits(&x, &x, RATE, 50).unwrap();
        assert_eq!(
            found.starts().collect::<Vec<_>>(),
            [0, expected],
            "in window {s}"
        );
    }
    for (s, expected) in [(4793, 4793), (4792, 4800)] {
        let mut x = hiss();
        x[s] = 0.006;
        x[4800] = 0.5;
        let found = detect_hits(&x, &x, RATE, 50).unwrap();
        assert_eq!(
            found.starts().collect::<Vec<_>>(),
            [0, expected],
            "across {s}"
        );
    }
}

#[test]
fn a_steady_high_note_does_not_swallow_the_hit_after_it() {
    // Its edges are close enough to join one endless run. Only one window of it may count.
    let mut x: Vec<f32> = (0..9600)
        .map(|i| {
            if i * 2 * 4186 / 48000 % 2 == 0 {
                0.02
            } else {
                -0.02
            }
        })
        .collect();
    x[4800] += 0.5;
    let found = detect_hits(&x, &x, RATE, 50).unwrap();
    let starts: Vec<_> = found.starts().collect();
    assert!(
        starts.iter().any(|s| (4704..=4800).contains(s)),
        "{starts:?}"
    );
}

#[test]
fn isolated_hiss_does_not_move_a_cut_into_the_previous_window() {
    for (spike, hit) in [(4760, 4800), (4798, 4820)] {
        let mut x = hiss();
        x[spike] = 0.008;
        x[hit] = 0.5;
        let found = detect_hits(&x, &x, RATE, 50).unwrap();
        assert_eq!(found.starts().collect::<Vec<_>>(), [0, hit as u64]);
    }
}

#[test]
fn low_rate_quiet_clicks_keep_the_same_noise_floor() {
    let mut x = [0.; 2048];
    x[800] = 0.01;
    let found = detect_hits(&x, &x, 8000, 50).unwrap();
    assert_eq!(found.starts().collect::<Vec<_>>(), [0, 800]);
}

#[test]
fn apply_hold_off_to_the_true_onset_even_when_the_peak_is_later() {
    for onset in [5755, 5759, 5760] {
        let mut x = [0.; 6000];
        x[4800] = 0.25;
        // The soft lead is below the window threshold. The peak lands
        // exactly 20 ms after the first cut.
        for (i, s) in x[onset..5760].iter_mut().enumerate() {
            *s = if i % 2 == 0 { 0.035 } else { 0. };
        }
        x[5760] = 0.8;
        let found = detect_hits(&x, &x, RATE, 50).unwrap();
        let expected: &[u64] = if onset < 5760 {
            &[0, 4800]
        } else {
            &[0, 4800, 5760]
        };
        assert_eq!(
            found.starts().collect::<Vec<_>>(),
            expected,
            "onset {onset}"
        );
    }
}

#[test]
fn accented_threes_need_three_complete_groups_and_one_dominant_hit() {
    // Impulse strength is proportional to squared amplitude. Start after the hold-off.
    let grouped = |count: usize, quiet: f32, tail: f32| {
        let mut pcm = vec![0.; (count + 1) * 8000];
        for i in 0..count {
            pcm[(i + 1) * 8000] = if i == 9 {
                tail
            } else if i % 3 == 0 {
                1.
            } else {
                quiet
            };
        }
        let analysis = grooviq_offline::analyse(&pcm, &pcm, RATE).unwrap();
        assert_eq!(analysis.cuts.hits.len(), count);
        assert_eq!(analysis.pulse_bpm, Some(360.));
        analysis.accented_threes
    };
    assert!(!grouped(8, 0.6, 0.));
    assert!(grouped(9, 0.6, 0.));
    assert!(!grouped(9, 0.75, 0.));
    // Counting the extra downbeat would push the other positions below half the peak.
    assert!(!grouped(10, 0.75, 1.));
}

#[test]
fn pulse_steadiness_and_equal_half_energy_have_inclusive_limits() {
    let measured = |periods: &[usize]| {
        let mut pcm = vec![0.; periods.iter().sum::<usize>() + 16000];
        let mut frame = 8000;
        pcm[frame] = 1.;
        for (i, &period) in periods.iter().enumerate() {
            frame += period;
            pcm[frame] = if i % 3 == 2 { 1. } else { 0.3 };
        }
        grooviq_offline::analyse(&pcm, &pcm, RATE).unwrap()
    };
    assert_eq!(measured(&[7800, 8000, 8000, 8400]).pulse_bpm, Some(360.));
    let uneven = measured(&[7500, 8000, 8000, 8500, 7500, 8000, 8000, 8500]);
    assert!(uneven.pulse_bpm.is_none());
    assert!(!uneven.accented_threes);
    // The two quieter hits have a click in one channel, exactly half the stereo energy.
    let mut left = vec![0.; 80000];
    let mut right = left.clone();
    for i in 0..9 {
        left[(i + 1) * 8000] = 1.;
        if i % 3 == 0 {
            right[(i + 1) * 8000] = 1.;
        }
    }
    let half = grooviq_offline::analyse(&left, &right, RATE).unwrap();
    assert_eq!(half.pulse_bpm, Some(360.));
    assert!(!half.accented_threes);
}

#[test]
fn cancellation_interrupts_onset_and_pitch_scans() {
    use std::cell::Cell;
    // One second spans 16 onset checkpoints, followed by 10 pitch windows.
    let pcm = vec![0.1; 48000];
    for cancel_at in [2, 18] {
        let calls = Cell::new(0);
        let result = grooviq_offline::analyse_cancellable(&pcm, &pcm, 48000, || {
            calls.set(calls.get() + 1);
            calls.get() == cancel_at
        });
        assert!(matches!(
            result,
            Err(grooviq_offline::AnalysisError::Cancelled)
        ));
        assert_eq!(calls.get(), cancel_at);
    }
}
