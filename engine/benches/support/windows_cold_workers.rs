//! #922 standalone Windows hosted measurement. Never opens an audio device.
use grooviq_engine::rt_workers::*;
use std::cell::UnsafeCell;
use std::ffi::c_void;
use std::fs::File;
use std::hint::black_box;
use std::io::{self, BufWriter, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::thread;
use std::time::{Duration, Instant};

const FRAMES: usize = 128;
const SAMPLE_RATE: u32 = 48_000;
const TRACKS: usize = 16;
const STAGES: usize = 8;
const SLOTS: usize = 5;
const PERIOD: Duration = Duration::from_nanos(2_666_667);
const COLD_AFTER: Duration = Duration::from_millis(8);
// Reserve about one quarter of a 128/48 kHz period for scheduler waiting. The
// scheduler may still execute inline work after the budget expires.
const WAIT: Duration = Duration::from_micros(667);

type Pcm = [[f32; 2]; FRAMES];
type SlotCounts = [u32; SLOTS];
type Mailbox = [[u64; 4]; SLOTS - 1];

#[derive(Clone, Copy)]
enum Workload {
    Control,
    Stereo,
}

impl Workload {
    fn frames(self) -> usize {
        match self {
            Self::Control => 1,
            Self::Stereo => FRAMES,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Control => "control",
            Self::Stereo => "stereo",
        }
    }
}

struct Track {
    samples: Pcm,
    state: [[f32; 2]; STAGES],
}

#[repr(align(128))]
struct SlotJobs(UnsafeCell<u32>);

struct Render {
    workload: Workload,
    inputs: [Pcm; TRACKS],
    tracks: [UnsafeCell<Track>; TRACKS],
    slot_jobs: [SlotJobs; SLOTS],
}

// SAFETY: Independent jobs write only the corresponding track once per block.
// Each worker slot (including the callback) owns its execution counter.
// Reset, gather and inspection use exclusive access after the scheduler releases
// every worker borrow. All input samples are immutable for the generation.
unsafe impl Sync for Render {}
unsafe impl Jobs for Render {
    fn run(&self, job: JobId, slot: WorkerSlot) {
        let index = job as usize;
        let track = unsafe { &mut *self.tracks[index].get() };
        for (frame, input) in self.inputs[index][..self.workload.frames()]
            .iter()
            .enumerate()
        {
            for (channel, &source) in input.iter().enumerate() {
                let mut value = source;
                for (stage, state) in track.state.iter_mut().enumerate() {
                    let memory = state[channel];
                    let decay = 0.21 + stage as f32 * 0.0625;
                    let wet = value * (1.0 - decay) + memory * decay;
                    state[channel] = wet;
                    value = wet * (1.125 - wet * wet * 0.25);
                }
                track.samples[frame][channel] = value;
            }
        }
        unsafe { *self.slot_jobs[slot].0.get() += 1 };
    }
}

impl Render {
    fn new(workload: Workload) -> Self {
        let mut seed = 0x0922_0726u32;
        let mut generate = || {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            ((seed >> 16) as f32 - 32_768.0) / 98_304.0
        };
        let mut render = Self {
            workload,
            inputs: std::array::from_fn(|_| std::array::from_fn(|_| [generate(), generate()])),
            tracks: std::array::from_fn(|_| {
                UnsafeCell::new(Track {
                    samples: [[0.0; 2]; FRAMES],
                    state: [[0.0; 2]; STAGES],
                })
            }),
            slot_jobs: std::array::from_fn(|_| SlotJobs(UnsafeCell::new(0))),
        };
        render.reset();
        render
    }

    fn reset(&mut self) {
        for (job, track) in self.tracks.iter_mut().enumerate() {
            let track = track.get_mut();
            track.state = [[(job as f32 + 1.0) * 0.001; 2]; STAGES];
        }
        for slot in &mut self.slot_jobs {
            *slot.0.get_mut() = 0;
        }
    }

    fn gather(&mut self) -> Pcm {
        let mut pcm = [[0.0; 2]; FRAMES];
        for track in &mut self.tracks {
            for (mixed, rendered) in pcm[..self.workload.frames()]
                .iter_mut()
                .zip(&track.get_mut().samples)
            {
                mixed[0] += rendered[0];
                mixed[1] += rendered[1];
            }
        }
        pcm
    }

    fn counts(&mut self) -> SlotCounts {
        std::array::from_fn(|slot| *self.slot_jobs[slot].0.get_mut())
    }
}

fn reference(workload: Workload) -> Pcm {
    let mut render = Render::new(workload);
    for job in 0..TRACKS as JobId {
        render.run(job, 0);
    }
    render.gather()
}

fn digest(pcm: &Pcm) -> u64 {
    pcm.iter()
        .flatten()
        .flat_map(|sample| sample.to_bits().to_le_bytes())
        .fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x100_0000_01b3)
        })
}

fn equal_bits(pcm: &Pcm, serial: &Pcm) -> bool {
    pcm.iter()
        .flatten()
        .zip(serial.iter().flatten())
        .all(|(sample, expected)| sample.to_bits() == expected.to_bits())
}

// The hosted scratch patch replaces this stub. Timing has no mailbox counters.
fn mailbox_snapshot(_: &BlockRunner<Render>) -> Option<Mailbox> {
    None
}

struct Callback {
    outcome: &'static str,
    job: Option<JobId>,
    not_run: u32,
    pcm: Option<Pcm>,
}

fn callback(runner: &mut BlockRunner<Render>, generation: Generation, mode: Mode) -> Callback {
    let mut result = Callback {
        outcome: "inactive",
        job: None,
        not_run: 0,
        pcm: None,
    };
    let Some(mut admitted) = runner.admitted(generation) else {
        return result;
    };
    match admitted.run_block(mode, WAIT) {
        BlockOutcome::Complete => {
            result.outcome = "complete";
            result.pcm = Some(black_box(
                admitted
                    .jobs_mut()
                    .expect("complete block released jobs")
                    .gather(),
            ));
        }
        BlockOutcome::Faulted { job, not_run } => {
            result.outcome = "faulted";
            result.job = Some(job);
            result.not_run = not_run.iter().fold(0, |mask, id| mask | (1 << id));
        }
        BlockOutcome::Recovered { job } => {
            result.outcome = "recovered";
            result.job = Some(job);
        }
        BlockOutcome::Inactive => {}
    }
    result
}

fn start_pool(workers: usize) -> io::Result<(PoolConfig, WorkerPool<Render>, u8)> {
    let promoted = Arc::new(AtomicU8::new(0));
    let witness = Arc::clone(&promoted);
    let config = PoolConfig {
        workers,
        max_jobs: TRACKS,
        max_deps: 0,
        sample_rate: SAMPLE_RATE,
        max_frames: FRAMES as u32,
        workgroup_join: Some(Arc::new(move |slot| {
            // The public hook is reached only after the priority API succeeds.
            witness.fetch_or(1 << slot, Ordering::Relaxed);
            Ok(())
        })),
        ..PoolConfig::default()
    };
    let pool = WorkerPool::start(config.clone());
    let promoted = promoted.load(Ordering::Relaxed);
    eprintln!(
        "pool_start workers={workers} promotion_api_success_mask={promoted:#x} success={}",
        pool.is_ok()
    );
    Ok((config, pool?, promoted))
}

#[derive(Clone, Copy)]
enum Spacing {
    Warm,
    Paced,
    Cold(u64),
}

impl Spacing {
    const ALL: [Self; 5] = [
        Self::Warm,
        Self::Paced,
        Self::Cold(12),
        Self::Cold(24),
        Self::Cold(60),
    ];

    fn name(self) -> &'static str {
        match self {
            Self::Warm => "warm",
            Self::Paced => "paced",
            Self::Cold(12) => "cold12",
            Self::Cold(24) => "cold24",
            Self::Cold(60) => "cold60",
            Self::Cold(_) => unreachable!(),
        }
    }

    fn wait(self, prior: Option<(Instant, Instant)>) -> (u64, u64) {
        let Some((start, returned)) = prior else {
            return (0, 0);
        };
        let target = match self {
            Self::Warm => return (0, 0),
            Self::Paced => start + PERIOD,
            Self::Cold(ms) => returned + Duration::from_millis(ms),
        };
        let begin = Instant::now();
        let requested = target.saturating_duration_since(begin);
        if requested.is_zero() {
            return (0, 0);
        }
        thread::sleep(requested);
        (ns(requested), ns(begin.elapsed()))
    }
}

struct Attempt {
    phase: &'static str,
    cycle: usize,
    start_ns: u64,
    return_ns: u64,
    sleep_requested_ns: u64,
    sleep_actual_ns: u64,
    outcome: &'static str,
    job: Option<JobId>,
    not_run: u32,
    digest: Option<u64>,
    parity: Option<bool>,
    slots: Option<SlotCounts>,
    mailbox: Option<Mailbox>,
}

struct Batch {
    _pool: WorkerPool<Render>,
    runner: BlockRunner<Render>,
    generation: Generation,
    origin: Instant,
    prior: Option<(Instant, Instant)>,
    pending: Option<usize>,
    recoveries: u32,
    rows: Vec<Attempt>,
    previous_mailbox: Option<Mailbox>,
}

impl Batch {
    fn new(mut pool: WorkerPool<Render>, generation: Generation) -> Self {
        let runner = pool.take_runner().unwrap();
        let previous_mailbox = mailbox_snapshot(&runner);
        Self {
            _pool: pool,
            runner,
            generation,
            origin: Instant::now(),
            prior: None,
            pending: None,
            recoveries: 0,
            rows: Vec::with_capacity(256),
            previous_mailbox,
        }
    }

    fn inspect(&mut self) -> Option<SlotCounts> {
        self.runner
            .admitted(self.generation)?
            .jobs_mut()
            .map(Render::counts)
    }

    fn settle(&mut self, index: usize, slots: SlotCounts) {
        let row = &mut self.rows[index];
        row.slots = Some(slots);
        let current = mailbox_snapshot(&self.runner);
        if let (Some(next), Some(previous)) = (current, self.previous_mailbox) {
            row.mailbox = Some(std::array::from_fn(|slot| {
                std::array::from_fn(|counter| {
                    next[slot][counter]
                        .checked_sub(previous[slot][counter])
                        .expect("monotonic mailbox counter")
                })
            }));
        }
        self.previous_mailbox = current;
    }

    fn prepare(&mut self) {
        if let Some(pending) = self.pending {
            let Some(slots) = self.inspect() else {
                return;
            };
            self.settle(pending, slots);
            self.pending = None;
        }
        if let Some(mut admitted) = self.runner.admitted(self.generation)
            && let Some(jobs) = admitted.jobs_mut()
        {
            jobs.reset();
        }
    }

    fn measure(
        &mut self,
        mode: Mode,
        phase: &'static str,
        cycle: usize,
        spacing: Spacing,
        serial: &Pcm,
    ) {
        let (sleep_requested_ns, sleep_actual_ns) = spacing.wait(self.prior);
        self.prepare();

        let start = Instant::now();
        let result = callback(&mut self.runner, self.generation, mode);
        let returned = Instant::now();
        self.prior = Some((start, returned));

        let mut row = Attempt {
            phase,
            cycle,
            start_ns: ns(start - self.origin),
            return_ns: ns(returned - self.origin),
            sleep_requested_ns,
            sleep_actual_ns,
            outcome: result.outcome,
            job: result.job,
            not_run: result.not_run,
            digest: result.pcm.as_ref().map(digest),
            parity: result.pcm.as_ref().map(|pcm| equal_bits(pcm, serial)),
            slots: Some([0; SLOTS]),
            mailbox: self.previous_mailbox.map(|_| [[0; 4]; SLOTS - 1]),
        };
        let index = self.rows.len();
        match result.outcome {
            "complete" => {
                let slots = self.inspect().expect("complete block released jobs");
                self.rows.push(row);
                self.settle(index, slots);
                return;
            }
            "faulted" if self.recoveries == 0 => {
                // All jobs are independent. In the first fault only late claims
                // appear in not_run. Later refusals run no work and report all.
                self.recoveries = result.not_run.count_ones();
                self.pending = Some(index);
                row.slots = None;
                row.mailbox = None;
            }
            "faulted" => row.outcome = "faulted_refusal",
            "recovered" => {
                self.recoveries = self.recoveries.checked_sub(1).expect("pending recovery")
            }
            _ => {}
        }
        self.rows.push(row);
    }

    fn finish(&mut self) -> Vec<Attempt> {
        let until = Instant::now() + Duration::from_millis(250);
        // This wait is outside measured callbacks and only occurs at batch end.
        while let Some(pending) = self.pending {
            if let Some(slots) = self.inspect() {
                self.settle(pending, slots);
                break;
            }
            if Instant::now() >= until {
                // Preserve the row with unknown slot/event fields.
                break;
            }
            thread::sleep(Duration::from_millis(1));
        }
        std::mem::take(&mut self.rows)
    }
}

fn ns(duration: Duration) -> u64 {
    duration.as_nanos().try_into().expect("bounded measurement")
}

#[repr(C)]
#[derive(Default)]
struct FileTime {
    low: u32,
    high: u32,
}

impl FileTime {
    fn ticks(self) -> u64 {
        (u64::from(self.high) << 32) | u64::from(self.low)
    }
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess() -> *mut c_void;
    fn GetCurrentThread() -> *mut c_void;
    fn GetThreadPriority(thread: *mut c_void) -> i32;
    fn GetPriorityClass(process: *mut c_void) -> u32;
    fn GetProcessTimes(
        process: *mut c_void,
        creation: *mut FileTime,
        exit: *mut FileTime,
        kernel: *mut FileTime,
        user: *mut FileTime,
    ) -> i32;
    fn GetSystemTimes(idle: *mut FileTime, kernel: *mut FileTime, user: *mut FileTime) -> i32;
}

fn read_ticks(system: bool) -> io::Result<[u64; 3]> {
    let [mut idle_or_creation, mut exit, mut kernel, mut user] =
        std::array::from_fn(|_| FileTime::default());
    // Win32 writes FILETIME values into writable pointers for this call only.
    let ok = unsafe {
        if system {
            GetSystemTimes(&mut idle_or_creation, &mut kernel, &mut user)
        } else {
            GetProcessTimes(
                GetCurrentProcess(),
                &mut idle_or_creation,
                &mut exit,
                &mut kernel,
                &mut user,
            )
        }
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    let idle = if system { idle_or_creation.ticks() } else { 0 };
    Ok([idle, kernel.ticks(), user.ticks()])
}

fn tick_delta(start: [u64; 3], end: [u64; 3]) -> [u64; 3] {
    std::array::from_fn(|i| {
        end[i]
            .checked_sub(start[i])
            .expect("monotonic Win32 accounting")
    })
}

fn fields<T: ToString>(values: impl IntoIterator<Item = T>) -> String {
    values
        .into_iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join(":")
}

fn file(directory: &Path, name: &str) -> io::Result<BufWriter<File>> {
    Ok(BufWriter::new(File::create(directory.join(name))?))
}

pub(super) fn run() -> io::Result<()> {
    let output = std::env::args_os()
        .nth(2)
        .expect("diagnostic output directory");
    let output = Path::new(&output);
    // The calling benchmark thread makes no priority/MMCSS registration request.
    let (thread_priority, process_class) = unsafe {
        (
            GetThreadPriority(GetCurrentThread()),
            GetPriorityClass(GetCurrentProcess()),
        )
    };
    let mut meta = file(output, "probe.txt")?;
    writeln!(
        meta,
        "tracks={TRACKS}\nframes={FRAMES}\nsample_rate={SAMPLE_RATE}\nperiod_ns={}\nwait_ns={}\ncold_after_ns={}\ncallback_priority_api={thread_priority}\nprocess_priority_class={process_class}\ncallback_mmcss_registration=none_requested\n",
        ns(PERIOD),
        ns(WAIT),
        ns(COLD_AFTER),
    )?;
    meta.flush()?;

    let mut samples = file(output, "samples.csv")?;
    let mut batches = file(output, "batches.csv")?;
    writeln!(
        samples,
        "batch,attempt,phase,cycle,start_ns,return_ns,sleep_requested_ns,sleep_actual_ns,outcome,job,not_run_mask,digest,serial_equal,slot_jobs,mailboxes"
    )?;
    writeln!(
        batches,
        "batch,workload,pair_workers,workers,repeat,order,spacing,promoted_mask,reference_digest,guest_ticks"
    )?;
    samples.flush()?;
    batches.flush()?;

    let mut batch_id = 0;
    for workload in [Workload::Control, Workload::Stereo] {
        let serial = reference(workload);
        let reference_digest = digest(&serial);
        for repeat in 0..4 {
            let pairs = if repeat % 2 == 0 { [2, 4] } else { [4, 2] };
            for pair in pairs {
                for spacing in Spacing::ALL {
                    let modes = if repeat % 2 == 0 {
                        [(0, Mode::Serial), (pair, Mode::Pool)]
                    } else {
                        [(pair, Mode::Pool), (0, Mode::Serial)]
                    };
                    for (order, (workers, mode)) in modes.into_iter().enumerate() {
                        batch_id += 1;
                        eprintln!(
                            "batch={batch_id} workload={} workers={workers} spacing={}",
                            workload.name(),
                            spacing.name()
                        );
                        let (config, mut pool, promoted) = start_pool(workers)?;
                        let generation = pool
                            .admit(
                                Schedule::build(TRACKS, &[], &config).unwrap(),
                                Render::new(workload),
                            )
                            .unwrap();
                        let mut batch = Batch::new(pool, generation);
                        let guest_start = read_ticks(true)?;
                        for cycle in 0..8 {
                            batch.measure(mode, "setup", cycle, Spacing::Warm, &serial);
                        }
                        if matches!(spacing, Spacing::Cold(_)) {
                            for cycle in 0..32 {
                                for _ in 0..6 {
                                    batch.measure(mode, "prime", cycle, Spacing::Warm, &serial);
                                }
                                batch.measure(mode, "target", cycle, spacing, &serial);
                            }
                        } else {
                            for cycle in 0..64 {
                                batch.measure(mode, "target", cycle, spacing, &serial);
                            }
                        }
                        let guest = fields(tick_delta(guest_start, read_ticks(true)?));
                        for (attempt, row) in batch.finish().into_iter().enumerate() {
                            let slots = row.slots.map(fields).unwrap_or_default();
                            let events = row
                                .mailbox
                                .map(|slots| fields(slots.into_iter().flatten()))
                                .unwrap_or_default();
                            let digested =
                                row.digest.map(|d| format!("{d:016x}")).unwrap_or_default();
                            let parity = row
                                .parity
                                .map(|equal| equal.to_string())
                                .unwrap_or_default();
                            let job = row.job.map(|job| job.to_string()).unwrap_or_default();
                            writeln!(
                                samples,
                                "{batch_id},{attempt},{},{},{},{},{},{},{},{},{},{digested},{parity},{slots},{events}",
                                row.phase,
                                row.cycle,
                                row.start_ns,
                                row.return_ns,
                                row.sleep_requested_ns,
                                row.sleep_actual_ns,
                                row.outcome,
                                job,
                                row.not_run
                            )?;
                        }
                        samples.flush()?;
                        writeln!(
                            batches,
                            "{batch_id},{},{pair},{workers},{repeat},{order},{},{promoted},{reference_digest:016x},{guest}",
                            workload.name(),
                            spacing.name()
                        )?;
                        batches.flush()?;
                    }
                }
            }
        }
    }

    let mut idle = file(output, "idle.csv")?;
    writeln!(
        idle,
        "pair_workers,workers,repeat,order,promoted_mask,wall_ns,kernel_ticks,user_ticks,guest_ticks"
    )?;
    for repeat in 0..3 {
        for pair in [2, 4] {
            let modes = if repeat % 2 == 0 {
                [0, pair]
            } else {
                [pair, 0]
            };
            for (order, workers) in modes.into_iter().enumerate() {
                let (config, mut pool, promoted) = start_pool(workers)?;
                pool.admit(
                    Schedule::build(0, &[], &config).unwrap(),
                    Render::new(Workload::Control),
                )
                .unwrap();
                // Measure only the quiescent window with no callbacks or offers.
                thread::sleep(Duration::from_millis(50));
                let guest = read_ticks(true)?;
                let begin = Instant::now();
                let start = read_ticks(false)?;
                thread::sleep(Duration::from_millis(1_250));
                let end = read_ticks(false)?;
                let wall = ns(begin.elapsed());
                let [_, kernel, user] = tick_delta(start, end);
                let guest = fields(tick_delta(guest, read_ticks(true)?));
                writeln!(
                    idle,
                    "{pair},{workers},{repeat},{order},{promoted},{wall},{kernel},{user},{guest}"
                )?;
                idle.flush()?;
                pool.shutdown();
            }
        }
    }
    Ok(())
}
