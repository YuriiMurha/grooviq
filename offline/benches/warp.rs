use grooviq_offline::{RenderError, RenderPlan, StereoView, WARP_VERSION, WarpMode, prepare_warp};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

fn cpu() -> String {
    if cfg!(target_os = "macos") {
        std::process::Command::new("sysctl")
            .args(["-n", "machdep.cpu.brand_string"])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
    } else {
        std::env::var("PROCESSOR_IDENTIFIER").ok().or_else(|| {
            std::fs::read_to_string("/proc/cpuinfo")
                .ok()?
                .lines()
                .find(|l| l.starts_with("model name"))?
                .split_once(':')
                .map(|(_, v)| v.trim().to_owned())
        })
    }
    .unwrap_or_else(|| "unknown CPU".into())
}

fn windows_limit(mode: WarpMode) -> Duration {
    Duration::from_millis(match mode {
        WarpMode::Tape => 91,
        WarpMode::Music => 2063,
        WarpMode::Drums => 3505,
    })
}

fn main() {
    let guard = std::env::args().any(|arg| arg == "--guard-windows");
    const RATE: u32 = 48000;
    const N: usize = 16 * RATE as usize;
    const OUT: usize = 20 * RATE as usize;
    println!(
        "{} {} {}, bench profile, stereo 48 kHz, 4/4 120 BPM, 8 bars, 16 → 20 s",
        std::env::consts::OS,
        std::env::consts::ARCH,
        cpu()
    );
    let channel = |hz: f64| -> Vec<f32> {
        (0..N)
            .map(|i| {
                let t = (i % 24000) as f64 / f64::from(RATE);
                (0.25 * libm::cos(std::f64::consts::TAU * hz * t) * (0.2 + libm::exp(-20. * t)))
                    as f32
            })
            .collect()
    };
    let left = channel(220.);
    let right = channel(330.);
    let input = StereoView {
        left: &left,
        right: &right,
        rate: RATE,
    };
    for mode in [WarpMode::Tape, WarpMode::Music, WarpMode::Drums] {
        let plan = RenderPlan {
            mode,
            version: WARP_VERSION,
            source: vec![0, N as u64],
            destination: vec![0, OUT as u64],
            cents: vec![0],
            trim: 0..N as u64,
            hits: (1..32).map(|i| i * 24000).collect(),
        };
        let run = || {
            let start = Instant::now();
            let audio = prepare_warp(
                input,
                plan.resolve(N, RATE).unwrap(),
                &AtomicBool::new(false),
            )
            .unwrap();
            let elapsed = start.elapsed();
            assert_eq!(std::hint::black_box(&audio).frames(), OUT);
            elapsed
        };
        let warmup = run();
        let mut samples = [run(), run(), run()];
        println!("{mode:?} warm-up {warmup:?}, samples {samples:?}");
        samples.sort_unstable();
        println!("{mode:?} median {:?}", samples[1]);
        if guard {
            let limit = windows_limit(mode);
            assert!(
                samples[1] <= limit,
                "{mode:?} median {:?} exceeded {limit:?}",
                samples[1]
            );
        }
        // Use the warmed duration to interrupt a render in flight. A completed
        // render cannot silently count as a successful cancellation.
        let cancel = AtomicBool::new(false);
        let latency = std::thread::scope(|s| {
            let job = s.spawn(|| prepare_warp(input, plan.resolve(N, RATE).unwrap(), &cancel));
            std::thread::sleep(samples[1] / 3);
            let start = Instant::now();
            cancel.store(true, Ordering::Relaxed);
            assert!(matches!(job.join().unwrap(), Err(RenderError::Cancelled)));
            start.elapsed()
        });
        println!("{mode:?} cancellation {latency:?}");
        assert!(latency <= Duration::from_millis(50));
    }
}
