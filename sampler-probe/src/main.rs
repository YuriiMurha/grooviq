use std::{env, fs, time::Instant};
use timestretch::{Backend, DurationRatio, Parameters, PitchRatio, SessionConfig, render};

fn main() {
    let a: Vec<_> = env::args().collect();
    let x = fs::read(&a[2]).unwrap();
    let samples: Vec<_> = x
        .chunks_exact(4)
        .map(|p| f32::from_le_bytes(p.try_into().unwrap()))
        .collect();
    let settings = SessionConfig {
        source_sample_rate: 48000,
        output_sample_rate: 48000,
        backend: Backend::Portable,
        channels: a[4].parse().unwrap(),
        parameters: Parameters {
            tempo: DurationRatio::new(a[5].parse().unwrap()).unwrap().tempo(),
            pitch: PitchRatio::new(a[6].parse().unwrap()).unwrap(),
            ..Default::default()
        },
        ..Default::default()
    };
    for trial in 0..a[8].parse().unwrap() {
        let start = (a[8] != "1").then(Instant::now);
        let y = render(&samples, settings.clone()).unwrap();
        if let Some(start) = start {
            println!("{}", start.elapsed().as_secs_f64() * 1000.);
        }
        let bytes: Vec<_> = y.samples.iter().flat_map(|x| x.to_le_bytes()).collect();
        if trial == 0 {
            fs::write(&a[3], bytes).unwrap();
            eprintln!("{:?}", y.report.memory);
        } else {
            assert_eq!(fs::read(&a[3]).unwrap(), bytes);
        }
    }
}
