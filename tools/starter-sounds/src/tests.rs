use super::*;
use bank::Voice;
use std::collections::BTreeSet;

#[test]
fn files_are_repeatable_and_fit_the_sampler() {
    let mut paths = BTreeSet::new();
    // FNV-1a over each pack's WAVs catches platform drift even if both local
    // renders agree. Refresh only after inspecting intentional recipe changes.
    for ((pack, hits), expected) in BANK
        .into_iter()
        .zip([0xb66530f0f47dbfef_u64, 0xff4337b834ce1b94_u64])
    {
        let mut checksum = 0xcbf29ce484222325_u64;
        for hit in hits {
            let name = hit.label();
            assert!(paths.insert((pack, name.clone())), "{name}");
            let pcm = hit.pcm();
            let bytes = wav(&pcm);
            assert_eq!(bytes, wav(&hit.pcm()), "{name}");
            for byte in bytes {
                checksum = (checksum ^ u64::from(byte)).wrapping_mul(0x100000001b3);
            }
            assert_eq!(pcm.len(), hit.ms * 48, "{name}");
            assert!((48 * 50..=48 * 2000).contains(&pcm.len()), "{name}");
            let peak = pcm.iter().map(|s| s.unsigned_abs()).max().unwrap();
            assert!((1..=29204).contains(&peak), "{name}: {peak}");
            let sum: i64 = pcm.iter().map(|&s| s as i64).sum();
            assert!(sum.abs() * 10 < pcm.len() as i64, "{name}: DC");
            assert_eq!(pcm[0], 0, "{name}");
            assert!(pcm[pcm.len() - 48..].iter().all(|&x| x == 0), "{name}");
        }
        assert_eq!(checksum, expected, "{pack}");
    }
}

// Read the pitch from the exported name, independently of the recipe's MIDI number.
// A Hann window suppresses leakage from neighbouring notes and the start of the glide.
fn strength(pcm: &[i16], hz: f64) -> f64 {
    let mut re = 0.;
    let mut im = 0.;
    for (i, &sample) in pcm.iter().enumerate() {
        let angle = std::f64::consts::TAU * i as f64;
        let s = sample as f64 * (1. - libm::cos(angle / pcm.len() as f64));
        re += s * libm::cos(angle * hz / RATE as f64);
        im += s * libm::sin(angle * hz / RATE as f64);
    }
    libm::sqrt(re * re + im * im) / pcm.len() as f64
}

#[test]
fn named_pitches_are_present_in_the_render() {
    for (_, hits) in BANK {
        for hit in hits {
            let chord = match hit.voice {
                Voice::Slide(..) | Voice::Bass(..) => false,
                Voice::Stab(..) | Voice::Chord(..) => true,
                _ => continue,
            };
            let name = hit.label();
            let label = name.split_whitespace().last().unwrap();
            let (pitch, suffix) = label.split_at(if label.as_bytes().get(1) == Some(&b'b') {
                2
            } else {
                1
            });
            let c = match pitch {
                "C" => 0,
                "Db" => 1,
                "Eb" => 3,
                "F" => 5,
                "Ab" => 8,
                _ => panic!("{name}"),
            };
            let pcm = hit.pcm();
            if chord {
                let steps: &[i32] = match suffix {
                    "m7" => &[0, 3, 7, 10],
                    "maj7" => &[0, 4, 7, 11],
                    "m" => &[0, 3, 7],
                    "" => &[0, 4, 7],
                    _ => panic!("{name}"),
                };
                let start = &pcm[..pcm.len().min(14400)];
                for step in steps {
                    let f = 130.81278265 * libm::exp2((c + step) as f64 / 12.);
                    let level = strength(start, f).max(strength(start, f * 2.));
                    assert!(level > 300., "{name} missing {step}: {level}");
                }
            } else {
                let octave = suffix.parse::<i32>().unwrap();
                let f = 32.70319566 * libm::exp2((c + 12 * (octave - 1)) as f64 / 12.);
                let body = &pcm[pcm.len() / 5..pcm.len() * 3 / 4];
                let level = strength(body, f);
                assert!(level > 1000., "{name}: {level}");
                for semitone in [-1., 1.] {
                    assert!(
                        level > strength(body, f * libm::exp2(semitone / 12.)),
                        "{name}: off pitch"
                    );
                }
            }
        }
    }
}
