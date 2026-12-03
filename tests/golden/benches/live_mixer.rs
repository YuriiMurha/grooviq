//! Silent live callback diagnostic. Run `make bench-live-mixer ARGS=--parity`
//! or `make bench-live-mixer ARGS="--paced --artifacts /path/to/new-directory"`.
//! Stdout is JSON Lines. Optional PCM is interleaved stereo f32, little-endian.

use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::{Arc, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use audio_thread_priority::{
    demote_current_thread_from_real_time, promote_current_thread_to_real_time,
};
use grooviq_engine::{
    AudioOutput, AudioSlot, BLOCK, EngineConfig, LiveShared, LiveSnapshot, MixerRenderMode,
    OutputBackend, OutputChoice, OutputInfo, OutputKind, try_engine_with_mixer_mode,
};
use grooviq_golden::perf::{PerfScene, hash, live_mixer, percentile};
use grooviq_golden::{KIT, SAMPLE_RATE, compare_exact, kit_dir};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const FRAMES: usize = 128;
const CHANNELS: usize = 2;
const SAMPLES: usize = FRAMES * CHANNELS;
const _: () = assert!(FRAMES == 2 * BLOCK);
const WARMUP: usize = 128;
// At 140 BPM this covers a full 16-step pattern after warm-up.
const MEASURED: usize = 768;
const CALLBACKS: usize = WARMUP + MEASURED;
const PACED_PAIRS: usize = 2;
const PERIOD_NUMERATOR: u64 = FRAMES as u64 * 1_000_000_000;
const PERIOD_CEILING_NS: u64 = PERIOD_NUMERATOR.div_ceil(SAMPLE_RATE as u64);
const USAGE: &str = "live_mixer (--parity | --paced | --paced-witness) [--artifacts NEW_DIRECTORY]";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Run {
    Parity,
    Paced,
    PacedWitness,
}

fn main() -> ExitCode {
    match run() {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(error) => {
            eprintln!("live_mixer: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<bool, Box<dyn std::error::Error>> {
    // Cargo adds --bench even to a harness-free binary.
    let mut args = std::env::args_os().skip(1).filter(|arg| arg != "--bench");
    let run = match args.next() {
        Some(arg) if arg == "--parity" => Run::Parity,
        Some(arg) if arg == "--paced" => Run::Paced,
        Some(arg) if arg == "--paced-witness" => Run::PacedWitness,
        Some(arg) if arg != "--help" => return Err(USAGE.into()),
        _ => {
            // Cargo can invoke all bench targets together. Require an explicit run.
            eprintln!("{USAGE}");
            return Ok(true);
        }
    };
    let artifacts = match args.next() {
        Some(arg) if arg == "--artifacts" => Some(PathBuf::from(args.next().ok_or(USAGE)?)),
        None => None,
        _ => return Err(USAGE.into()),
    };
    if args.next().is_some() {
        return Err(USAGE.into());
    }

    let logical_cpus = thread::available_parallelism().ok().map(usize::from);
    let two_workers_available = logical_cpus.is_some_and(|count| count >= 3);
    let worker_witness = run == Run::PacedWitness;
    let reference = live_mixer::reference(worker_witness);
    let kit = KIT
        .map(|file| -> std::io::Result<_> {
            let bytes = fs::read(kit_dir().join(file))?;
            Ok((file, format!("{:x}", Sha256::digest(bytes))))
        })
        .into_iter()
        .collect::<Result<std::collections::BTreeMap<_, _>, _>>()?;
    let paced = run != Run::Parity;
    let pairs = if paced { PACED_PAIRS } else { 1 };
    let metadata = json!({
        "type": "run", "schema": 1, "scene": reference.scene.name,
        "regimen": if paced { "paced" } else { "parity" },
        "callback_track_extra_reverbs": if worker_witness { live_mixer::WITNESS_REVERBS } else { 0 },
        "os": std::env::consts::OS, "arch": std::env::consts::ARCH,
        "available_logical_cpus": logical_cpus,
        "two_worker_configuration_available": two_workers_available,
        "pool_worker_policy": "production default; worker priority requested at startup",
        "sample_rate": SAMPLE_RATE, "channels": CHANNELS,
        "callback_frames": FRAMES, "engine_block_frames": BLOCK,
        "sampler_channels": reference.scene.state.channels.len(),
        "start_commands": reference.scene.start.len(),
        "warmup_callbacks": WARMUP, "measured_callbacks": MEASURED, "pairs": pairs,
        "period_ns_numerator": PERIOD_NUMERATOR, "period_ns_denominator": SAMPLE_RATE,
        "kit_sha256": kit, "destination_levels": reference.levels,
        "master_latency_frames": reference.master_latency_frames,
        "return_post_send_delay_frames": reference.return_post_send_delay_frames,
    });
    println!("{metadata}");
    if !two_workers_available {
        return Err(
            "two-worker configuration unavailable: three available logical CPUs required".into(),
        );
    }
    if let Some(dir) = &artifacts {
        fs::create_dir(dir)?;
        let mut file = File::create(dir.join("run.json"))?;
        writeln!(file, "{metadata}")?;
    }

    let mut success = true;
    for pair in 0..pairs {
        let serial_first = pair.is_multiple_of(2);
        let modes = if serial_first {
            [MixerRenderMode::Serial, MixerRenderMode::Pool]
        } else {
            [MixerRenderMode::Pool, MixerRenderMode::Serial]
        };
        let captures = modes.map(|mode| run_batch(&reference.scene, mode, run));
        // Report both attempts even when one mode fails to initialize or goes late.
        for (order, (mode, capture)) in modes.into_iter().zip(&captures).enumerate() {
            report_batch(pair, order, mode, capture, artifacts.as_deref())?;
        }
        let [first, second] = &captures;
        let (serial, pool) = if serial_first {
            (first, second)
        } else {
            (second, first)
        };
        success &= report_pair(pair, serial.as_ref().ok(), pool.as_ref().ok());
    }
    Ok(success)
}

struct SilentBackend {
    info: OutputInfo,
    job: Option<CallbackJob>,
    callback: Option<JoinHandle<()>>,
}

struct CallbackJob {
    start: mpsc::Receiver<()>,
    done: mpsc::SyncSender<Capture>,
    capture: Capture,
    live: Arc<LiveShared>,
    run: Run,
}

impl OutputBackend for SilentBackend {
    fn outputs(&self) -> Vec<OutputInfo> {
        vec![self.info.clone()]
    }

    fn open(&mut self, info: &OutputInfo, slot: Arc<AudioSlot>) -> Result<u32, String> {
        let job = self
            .job
            .take()
            .ok_or("the fake stream can only open once")?;
        self.callback = Some(
            thread::Builder::new()
                .name("live-mixer-diagnostic".into())
                .spawn(move || {
                    // AudioOutput fills the slot after open returns. The caller releases this
                    // gate only after admission, so neither mode attempts an empty callback.
                    if job.start.recv().is_ok() {
                        let capture = job.capture.drive(&slot, &job.live, job.run);
                        let _ = job.done.send(capture);
                    }
                })
                .map_err(|error| error.to_string())?,
        );
        Ok(info.sample_rate)
    }

    fn close(&mut self) {
        if let Some(callback) = self.callback.take() {
            // A panic also closes the result channel and fails the batch on the control thread.
            let _ = callback.join();
        }
    }
}

fn run_batch(scene: &PerfScene, mode: MixerRenderMode, run: Run) -> Result<Capture, String> {
    let (mut controller, processor) = try_engine_with_mixer_mode(
        EngineConfig {
            sample_rate: SAMPLE_RATE as f32,
        },
        scene.state.clone(),
        mode,
    )
    .map_err(|error| format!("engine construction: {error}"))?;
    for &command in &scene.start {
        controller
            .send(command)
            .map_err(|error| format!("start command: {error:?}"))?;
    }
    let live = controller.live_shared();
    let controller = Arc::new(Mutex::new(controller));
    let (start_tx, start) = mpsc::sync_channel(1);
    let (done, done_rx) = mpsc::sync_channel(1);
    let output = AudioOutput::start(
        Box::new(SilentBackend {
            info: OutputInfo {
                id: "live-mixer-diagnostic".into(),
                name: "Silent diagnostic".into(),
                kind: OutputKind::Headphones,
                is_default: true,
                sample_rate: SAMPLE_RATE,
            },
            job: Some(CallbackJob {
                start,
                done,
                capture: Capture::new(),
                live,
                run,
            }),
            callback: None,
        }),
        Arc::clone(&controller),
        processor,
        OutputChoice::SystemDefault,
        false,
        Box::new(|_| {}),
    );
    let admitted = output
        .current()
        .is_some_and(|info| info.sample_rate == SAMPLE_RATE);
    let started = admitted && start_tx.send(()).is_ok();
    // Drop the gate before any early return can join the callback in close().
    drop(start_tx);
    if !started {
        return Err("fake output did not admit its callback at 48 kHz".into());
    }
    let mut capture = done_rx
        .recv()
        .map_err(|_| "fake callback stopped before returning its capture")?;
    // Sample all outcomes before servicing health, which can enqueue a recovery. No
    // commands or recoveries change the fixture during the attempted callback sequence.
    capture.health = controller
        .lock()
        .unwrap()
        .check_health()
        .iter()
        .map(|event| format!("{event:?}"))
        .collect();
    Ok(capture)
}

#[derive(Serialize)]
struct Timing {
    intended_start_ns: u64,
    intended_end_ns: u64,
    actual_start_ns: u64,
    actual_end_ns: u64,
}

impl Timing {
    fn duration(&self) -> u64 {
        self.actual_end_ns - self.actual_start_ns
    }

    fn start_jitter(&self) -> u64 {
        self.actual_start_ns - self.intended_start_ns
    }
}

struct Capture {
    pcm: Vec<[f32; SAMPLES]>,
    rows: Vec<Timing>,
    before: LiveSnapshot,
    warm: LiveSnapshot,
    after: LiveSnapshot,
    callback_priority: Result<(), String>,
    demotion_error: Option<String>,
    health: Vec<String>,
}

impl Capture {
    fn new() -> Self {
        Self {
            pcm: vec![[f32::NAN; SAMPLES]; CALLBACKS],
            rows: Vec::with_capacity(CALLBACKS),
            before: LiveSnapshot::default(),
            warm: LiveSnapshot::default(),
            after: LiveSnapshot::default(),
            callback_priority: Ok(()),
            demotion_error: None,
            health: Vec::new(),
        }
    }

    fn drive(mut self, slot: &AudioSlot, live: &LiveShared, run: Run) -> Self {
        self.before = live.snapshot();
        let priority = if cfg!(any(
            target_os = "macos",
            target_os = "windows",
            target_os = "linux"
        )) {
            promote_current_thread_to_real_time(FRAMES as u32, SAMPLE_RATE)
                .map_err(|error| error.to_string())
        } else {
            Err("unsupported platform".into())
        };
        self.callback_priority = priority.as_ref().map(|_| ()).map_err(Clone::clone);
        let epoch = (run != Run::Parity).then(Instant::now);
        for (index, out) in self.pcm.iter_mut().enumerate() {
            if let Some(epoch) = epoch {
                let intended_start_ns = frame_offset_ns(index);
                let intended_end_ns = frame_offset_ns(index + 1);
                let release = epoch + Duration::from_nanos(intended_start_ns);
                let mut start = Instant::now();
                while start < release {
                    thread::sleep(release - start);
                    start = Instant::now();
                }
                slot.process(out, CHANNELS);
                let end = Instant::now();
                self.rows.push(Timing {
                    intended_start_ns,
                    intended_end_ns,
                    actual_start_ns: (start - epoch).as_nanos() as u64,
                    actual_end_ns: (end - epoch).as_nanos() as u64,
                });
            } else {
                slot.process(out, CHANNELS);
            }
            if index + 1 == WARMUP {
                self.warm = live.snapshot();
            }
        }
        self.after = live.snapshot();
        if let Ok(handle) = priority {
            self.demotion_error = demote_current_thread_from_real_time(handle)
                .err()
                .map(|error| error.to_string());
        }
        self
    }

    fn problems(&self) -> Vec<&'static str> {
        let mut problems = Vec::new();
        if self.before.frames != 0
            || self.warm.frames != (WARMUP * FRAMES) as u64
            || self.after.frames != (CALLBACKS * FRAMES) as u64
        {
            problems.push("unexpected engine frame advancement");
        }
        if self.before.playing || !self.warm.playing || !self.after.playing {
            problems.push("unexpected transport state");
        }
        if self.after.faults != 0 || !self.health.is_empty() {
            problems.push("engine fault");
        }
        if self.after.guard_hits != 0 {
            problems.push("engine finite guard hit");
        }
        if self
            .pcm
            .as_flattened()
            .iter()
            .any(|sample| !sample.is_finite())
        {
            problems.push("non-finite or unwritten PCM");
        }
        // Both channels must respond during warm-up and each measured quarter.
        if !audible(&self.pcm[..WARMUP])
            || self.pcm[WARMUP..]
                .chunks_exact(MEASURED / 4)
                .any(|window| !audible(window))
        {
            problems.push("missing warm or sustained stereo response");
        }
        problems
    }
}

fn frame_offset_ns(callback: usize) -> u64 {
    callback as u64 * PERIOD_NUMERATOR / u64::from(SAMPLE_RATE)
}

fn audible(pcm: &[[f32; SAMPLES]]) -> bool {
    (0..CHANNELS).all(|channel| {
        pcm.as_flattened()
            .iter()
            .skip(channel)
            .step_by(CHANNELS)
            .any(|sample| sample.is_finite() && sample.abs() > 0.000_001)
    })
}

fn report_batch(
    pair: usize,
    order: usize,
    mode: MixerRenderMode,
    capture: &Result<Capture, String>,
    artifacts: Option<&Path>,
) -> std::io::Result<()> {
    let mode = match mode {
        MixerRenderMode::Serial => "serial",
        MixerRenderMode::Pool => "pool",
    };
    let capture = match capture {
        Ok(capture) => capture,
        Err(error) => {
            println!(
                "{}",
                json!({ "type": "batch", "pair": pair, "order": order, "mode": mode, "setup_error": error })
            );
            return Ok(());
        }
    };
    let pcm = capture.pcm.as_flattened();
    let zero_blocks = pcm
        .chunks_exact(BLOCK * CHANNELS)
        .filter(|block| is_silent(block))
        .count();
    let mut report = json!({
        "type": "batch", "pair": pair, "order": order, "mode": mode,
        "callbacks_attempted": capture.pcm.len(), "pcm_fnv1a64": format!("{:016x}", hash(pcm)),
        "all_zero_engine_blocks": zero_blocks,
        "frames_before": capture.before.frames, "frames_after_warmup": capture.warm.frames,
        "frames_after_batch": capture.after.frames, "playing_after_batch": capture.after.playing,
        "engine_faults": capture.after.faults, "guard_hits": capture.after.guard_hits,
        "health": capture.health, "problems": capture.problems(),
        "callback_realtime_priority": capture.callback_priority.is_ok(),
        "callback_priority_error": capture.callback_priority.as_ref().err(),
        "callback_demotion_error": capture.demotion_error,
    });
    if let Some(last) = capture.rows.last() {
        let (warmup, measured) = capture.rows.split_at(WARMUP);
        report["paced_elapsed_ns"] = json!(last.actual_end_ns);
        report["warmup_timing"] = timing_summary(warmup);
        report["measured_timing"] = timing_summary(measured);
        let rows = json!({ "type": "callbacks", "pair": pair, "mode": mode, "rows": capture.rows });
        if let Some(dir) = artifacts {
            let mut file = BufWriter::new(File::create(
                dir.join(format!("{pair}-{mode}.callbacks.json")),
            )?);
            writeln!(file, "{rows}")?;
            file.flush()?;
        } else {
            println!("{rows}");
        }
    }
    if let Some(dir) = artifacts {
        let mut file = BufWriter::new(File::create(
            dir.join(format!("{pair}-{mode}.stereo.f32le")),
        )?);
        for sample in pcm {
            file.write_all(&sample.to_bits().to_le_bytes())?;
        }
        file.flush()?;
    }
    println!("{report}");
    Ok(())
}

fn timing_summary(rows: &[Timing]) -> Value {
    let elapsed_over_period = rows
        .iter()
        .filter(|row| row.duration() >= PERIOD_CEILING_NS)
        .count();
    let completion_misses = rows
        .iter()
        .filter(|row| row.actual_end_ns > row.intended_end_ns)
        .count();
    let quantiles = |mut ns: Vec<_>| {
        ns.sort_unstable();
        json!({ "p50": percentile(&ns, 0.5), "p99": percentile(&ns, 0.99), "max": ns.last() })
    };
    json!({
        "callbacks": rows.len(), "process_ns": quantiles(rows.iter().map(Timing::duration).collect()),
        "start_jitter_ns": quantiles(rows.iter().map(Timing::start_jitter).collect()),
        "elapsed_ge_period": elapsed_over_period, "completed_after_nominal_endpoint": completion_misses,
    })
}

fn is_silent(block: &[f32]) -> bool {
    block.iter().all(|&sample| sample == 0.0)
}

fn report_pair(pair: usize, serial: Option<&Capture>, pool: Option<&Capture>) -> bool {
    let (Some(serial), Some(pool)) = (serial, pool) else {
        println!(
            "{}",
            json!({ "type": "pair", "pair": pair, "passed": false, "error": "missing batch capture" })
        );
        return false;
    };
    let serial_valid = serial.problems().is_empty();
    let pool_valid = pool.problems().is_empty();
    let serial_pcm = serial.pcm.as_flattened();
    let pool_pcm = pool.pcm.as_flattened();
    let exact = compare_exact(pool_pcm, serial_pcm);
    let mut different_blocks = 0;
    let mut pool_silent_serial_active = Vec::new();
    let mut first_different_block = None;
    for (index, (a, b)) in serial_pcm
        .chunks_exact(BLOCK * CHANNELS)
        .zip(pool_pcm.chunks_exact(BLOCK * CHANNELS))
        .enumerate()
    {
        if a.iter().zip(b).any(|(a, b)| a.to_bits() != b.to_bits()) {
            different_blocks += 1;
            first_different_block.get_or_insert(index);
            if is_silent(b) && !is_silent(a) {
                pool_silent_serial_active.push(index);
            }
        }
    }
    let priority_matched = serial.callback_priority.is_ok() == pool.callback_priority.is_ok();
    let passed = serial_valid && pool_valid && exact.is_ok() && priority_matched;
    println!(
        "{}",
        json!({
            "type": "pair", "pair": pair, "passed": passed,
            "serial_valid": serial_valid, "pool_valid": pool_valid,
            "callback_priority_matched": priority_matched,
            "bit_identical": exact.is_ok(), "pcm_error": exact.err(),
            "engine_blocks_compared": CALLBACKS * FRAMES / BLOCK,
            "different_engine_blocks": different_blocks,
        "pool_silent_serial_active_engine_blocks": pool_silent_serial_active.len(),
        "pool_silent_serial_active_block_indices": pool_silent_serial_active,
            "first_different_engine_block": first_different_block,
        })
    );
    passed
}
