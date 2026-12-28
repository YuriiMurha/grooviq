use std::{env, fs, sync::Barrier, thread, time::Instant};
use timestretch::{
    Backend, DurationRatio, Parameters, PitchRatio, PreparedSession, ProcessStatus,
    RatioConstraint, SessionConfig, SourceAccess, render,
};

fn stream(input: &[f32], mut config: SessionConfig, block: usize) -> Vec<f32> {
    let c = config.channels;
    config.source_frames = Some((input.len() / c) as u64);
    config.source_access = SourceAccess::Seekable;
    let mut session = PreparedSession::new(config).unwrap().activate();
    let mut output = Vec::new();
    let mut buf = vec![0.; block * c];
    while !session.finished() {
        match session.advance(32).status {
            ProcessStatus::Fault => panic!("stream fault"),
            ProcessStatus::NeedSource => {
                let req = session.source_request().unwrap();
                let start = req.start_frame as usize * c;
                let end = (start + req.frames.min(block) * c).min(input.len());
                if start == end {
                    session.finish_input().unwrap();
                } else {
                    session.supply(req, &input[start..end]).unwrap();
                }
            }
            _ => {}
        }
        let stamp = session.read_output(&mut buf).unwrap();
        output.extend_from_slice(&buf[..stamp.frames * c]);
        session
            .acknowledge(stamp.consumed(stamp.frames).unwrap())
            .unwrap();
    }
    output
}

fn sequence(samples: &[f32], config: &SessionConfig, order: &str) -> Vec<f32> {
    const LEAD: usize = 4096;
    const LEN: usize = 32000;
    assert_eq!(samples.len(), LEN * 3 * 2);
    let slice = |key: u8| {
        let id = (key - b'0') as usize;
        let mut cfg = config.clone();
        cfg.parameters.pitch = PitchRatio::new([0.5, 1., 2.][id]).unwrap();
        cfg.parameters.constraint = RatioConstraint::PreserveDuration;
        let mut input = vec![0.; LEAD * 2];
        input.extend_from_slice(&samples[id * LEN * 2..(id + 1) * LEN * 2]);
        let result = render(&input, cfg).unwrap();
        assert_eq!(result.samples.len(), (LEN + LEAD) * 2 * 5 / 4);
        result.samples[LEAD * 2 * 5 / 4..].to_vec()
    };
    if let Some(keys) = order.strip_prefix('p') {
        let ids = keys.as_bytes();
        assert_eq!(ids.len(), 2);
        let gate = Barrier::new(2);
        thread::scope(|scope| {
            let other = scope.spawn(|| {
                gate.wait();
                slice(ids[1])
            });
            gate.wait();
            let mut first = slice(ids[0]);
            first.extend(other.join().unwrap());
            first
        })
    } else {
        order.bytes().flat_map(slice).collect()
    }
}

fn main() {
    let a: Vec<_> = env::args().collect();
    let samples: Vec<_> = fs::read(&a[2])
        .unwrap()
        .chunks_exact(4)
        .map(|p| f32::from_le_bytes(p.try_into().unwrap()))
        .collect();
    let rate = a.get(9).map_or(48000, |s| s.parse().unwrap());
    let mode = a.get(10).map_or("base", String::as_str);
    let settings = SessionConfig {
        source_sample_rate: rate,
        output_sample_rate: rate,
        backend: Backend::Portable,
        channels: a[4].parse().unwrap(),
        parameters: Parameters {
            tempo: DurationRatio::new(a[5].parse().unwrap()).unwrap().tempo(),
            pitch: PitchRatio::new(a[6].parse().unwrap()).unwrap(),
            constraint: if mode == "duration" {
                RatioConstraint::PreserveDuration
            } else {
                RatioConstraint::PreservePitch
            },
        },
        ..Default::default()
    };
    let once = || render(&samples, settings.clone()).unwrap().samples;
    for trial in 0..a[8].parse().unwrap() {
        let start = (a[8] != "1").then(Instant::now);
        let y = match mode {
            "slices" => sequence(&samples, &settings, &a[11]),
            "stream" => stream(&samples, settings.clone(), a[11].parse().unwrap()),
            "parallel" => thread::scope(|scope| {
                let barrier = std::sync::Arc::new(Barrier::new(2));
                let gate = barrier.clone();
                let b = scope.spawn(move || {
                    gate.wait();
                    once()
                });
                barrier.wait();
                let left = once();
                let right = b.join().unwrap();
                assert!(
                    left.iter()
                        .map(|x| x.to_bits())
                        .eq(right.iter().map(|x| x.to_bits()))
                );
                left
            }),
            "duration" => {
                let rendered = render(&samples, settings.clone()).unwrap();
                println!("{}", rendered.report.parameters.achieved_pitch);
                rendered.samples
            }
            _ => once(),
        };
        if let Some(start) = start {
            println!("{}", start.elapsed().as_secs_f64() * 1000.);
        }
        let bytes: Vec<_> = y.iter().flat_map(|x| x.to_le_bytes()).collect();
        if trial == 0 {
            fs::write(&a[3], bytes).unwrap();
        } else {
            assert_eq!(fs::read(&a[3]).unwrap(), bytes);
        }
    }
}
