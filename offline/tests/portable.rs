use sha2::{Digest, Sha256};
use timestretch::{
    Backend, Parameters, PitchRatio, RatioConstraint, SessionConfig, TempoRate, render,
};

fn signal(frames: usize) -> Vec<f32> {
    let mut seed = 413u32;
    (0..frames * 2)
        .map(|i| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let period = if i % 2 == 0 { 109 } else { 173 };
            let phase = (i / 2 % period) as f64 / period as f64;
            (0.25 * libm::sin(std::f64::consts::TAU * phase)
                + 0.04 * (seed as i32 as f64 / 2147483648.)) as f32
        })
        .collect()
}

fn digest(input: &[f32], rate: u32, speed: f64, pitch: f64, frames: usize) -> String {
    digest_at_rates(input, rate, rate, speed, pitch, frames)
}

fn digest_at_rates(
    input: &[f32],
    rate: u32,
    output_rate: u32,
    speed: f64,
    pitch: f64,
    frames: usize,
) -> String {
    let output = render(
        input,
        SessionConfig {
            channels: 2,
            backend: Backend::Portable,
            source_sample_rate: rate,
            output_sample_rate: output_rate,
            parameters: Parameters {
                tempo: TempoRate::new(speed).unwrap(),
                pitch: PitchRatio::new(pitch).unwrap(),
                constraint: RatioConstraint::PreserveDuration,
            },
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(output.samples.len(), frames * 2);
    assert_eq!(output.report.output_frames, frames as u64);
    assert!(output.samples.iter().all(|v| v.is_finite()));
    let mut hash = Sha256::new();
    for sample in output.samples {
        hash.update(sample.to_le_bytes());
    }
    format!("{:x}", hash.finalize())
}

// Generated once with the complete scalar study build, before pruning RustFFT.
// A change here needs the same review as a deliberate render change.
#[test]
fn portable_stereo() {
    let input = signal(19200);
    let cases = [
        (
            44100,
            0.5,
            38400,
            "3a922f931929f89cbb2829b65bd7af83c770702480deac4847e582a0753906f5",
        ),
        (
            44100,
            1.25,
            15360,
            "418bd0f80d5d6602089ace56f35ae015e92fd388f301ffc25780945dc429032e",
        ),
        (
            44100,
            2.0,
            9600,
            "ae92b333f30001dced1ca4f45790824b0914309e13082eaf85502746c095f745",
        ),
        (
            48000,
            0.5,
            38400,
            "70dbb0b4a4c3d73915dbb2636cfe5ae019eda8b62bd09dab4c4c19b808a5602c",
        ),
        (
            48000,
            1.25,
            15360,
            "a2c1a98331cdd59e186a0b86715188c2c5407d639cdeb3c45c6c322889d0db92",
        ),
        (
            48000,
            2.0,
            9600,
            "1ee35b0f5818957f5f5253e3010d804c2f3af7abe5da985356205912b4447654",
        ),
        (
            96000,
            0.5,
            38400,
            "a3e6615200975b7b9f7960574d5abc8fad9df09e36c2069ac2aceebb860272e6",
        ),
        (
            96000,
            1.25,
            15360,
            "7a0477962b332946ecc145151fa34f35c876a4569956bcb74cc786e35955ab50",
        ),
        (
            96000,
            2.0,
            9600,
            "249c4f5b1f66ecb03593ee0121186caa26cbd8d68433e53ab04c0741d520fe95",
        ),
    ];
    for (rate, speed, frames, expected) in cases {
        assert_eq!(
            digest(&input, rate, speed, 1., frames),
            expected,
            "{rate} Hz at {speed}x"
        );
    }
}

#[test]
fn non_native_rate_round_trip() {
    assert_eq!(
        digest(&signal(19200), 88200, 1.25, 1., 15360),
        "5dd1da6b5df15f0c61eb288ddd37040d918344bcf0df8ad5e50abc2333e11079"
    );
}

#[test]
fn different_source_and_output_rates() {
    assert_eq!(
        digest_at_rates(&signal(19200), 44100, 48000, 1.25, 1., 16718),
        "a0d374dfd464e9b528fb0bf3a19d218725b0b46c5601c9e705e06a43c3b755aa"
    );
}

#[test]
fn lowered_pitch_at_96_khz() {
    assert_eq!(
        digest(&signal(19200), 96000, 1.25, 0.75, 15360),
        "7a3429da152308d7ec8edb117176038615d8e1470aa1fa1d0b06b51ff0e1e19c"
    );
}

#[test]
fn short_and_silent_inputs() {
    assert_eq!(
        digest(&signal(64), 48000, 0.5, 1., 128),
        "47cafdd46048f10b921f7b8ae419334c669b2fc119414a4a867c52d32b1f0192"
    );
    assert_eq!(
        digest(&[0.; 16384], 44100, 2., 1., 4096),
        "c35020473aed1b4642cd726cad727b63fff2824ad68cedd7ffb73c7cbd890479"
    );
}

#[test]
fn concurrent_pitch_changes_are_independent() {
    let expected = "6259c7cc18c5f556f709c27e1589d9eb70ff68a30c382893c290eba39085a819";
    let start = std::sync::Barrier::new(2);
    let render = || {
        let input = signal(19200);
        start.wait();
        digest(&input, 48000, 1.25, 1.5, 15360)
    };
    std::thread::scope(|s| {
        let other = s.spawn(render);
        assert_eq!(render(), expected);
        assert_eq!(other.join().unwrap(), expected);
    });
    let mut changed = signal(19200);
    changed[16384] += 0.5;
    assert_ne!(digest(&changed, 48000, 1.25, 1.5, 15360), expected);
}

#[test]
fn only_scheduled_fft_sizes_have_plans() {
    use rustfft::{FftDirection, Radix4, UnsupportedSize};
    for direction in [FftDirection::Forward, FftDirection::Inverse] {
        for size in [
            0,
            1,
            512,
            1023,
            1024,
            2048,
            4096,
            8192,
            8193,
            16384,
            usize::MAX,
        ] {
            assert_eq!(
                Radix4::<f32>::new(size, direction).err(),
                match size {
                    1024 | 2048 | 4096 | 8192 => None,
                    _ => Some(UnsupportedSize(size)),
                },
                "{size}"
            );
        }
    }
}

#[test]
fn vendor_matches_import_manifest() {
    use std::{collections::BTreeMap, fs, path::Path};
    fn collect(dir: &Path, prefix: &str, files: &mut BTreeMap<String, String>) {
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let name = format!("{prefix}{}", entry.file_name().into_string().unwrap());
            let kind = entry.file_type().unwrap();
            if kind.is_dir() {
                collect(&entry.path(), &format!("{name}/"), files);
            } else {
                assert!(kind.is_file(), "{name}");
                let hash = Sha256::digest(fs::read(entry.path()).unwrap());
                files.insert(name, format!("{hash:x}"));
            }
        }
    }
    let mut files = BTreeMap::new();
    collect(Path::new("vendor/timestretch"), "", &mut files);
    for line in include_str!("../vendor/timestretch.sha256").lines() {
        let (hash, name) = line.split_once("  ").unwrap();
        assert_eq!(files.remove(name).as_deref(), Some(hash), "{name}");
    }
    assert!(files.is_empty(), "unexpected files: {files:?}");
}
