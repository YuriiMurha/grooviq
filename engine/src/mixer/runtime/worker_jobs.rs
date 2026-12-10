//! Binds the canonical schedule to the mixer kernel and its disjoint destination jobs.
//! A trapped device panic can still allocate or perform I/O in the hook or unwinder.
//! Panicking jobs publish failure, release their claims and retain the payload off-thread.

use super::*;
use crate::mixer::CompiledTrack;
use crate::mixer::clock::Projection;
use crate::mixer::compile::ROUTING_BYTES_PER_ITEM;
use crate::mixer::live::LiveMix;
use crate::mixer::memory::{MixerMemory, Reservation};
use crate::mixer::worker_plan::default_worker_count;
use crate::mixer::worker_plan::{WorkerPlanError, build_schedule};
use crate::rt_workers::StagedGeneration;
use crate::rt_workers::{
    BlockOutcome, BlockRunner, CapacityError, Generation, JobId, Jobs, Mode, PoolConfig,
    WorkerPool, WorkerSlot,
};
use crate::{BLOCK, ControlError};
use std::any::Any;
use std::cell::UnsafeCell;
use std::num::NonZeroUsize;
use std::ops::{Deref, DerefMut};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice::{from_raw_parts, from_raw_parts_mut};
#[cfg(all(test, not(loom)))]
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
#[cfg(all(test, not(loom)))]
use std::time::Instant;

#[derive(Debug)]
enum BindError {
    Layout,
    Schedule(WorkerPlanError),
    Resources(PrepareError),
    #[cfg(all(test, not(loom)))]
    Start(std::io::Error),
    #[cfg(all(test, not(loom)))]
    Stage(CapacityError),
}

impl std::fmt::Display for BindError {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Layout => out.write_str("worker schedule does not cover the mixer layout"),
            Self::Schedule(error) => write!(out, "worker schedule: {error:?}"),
            Self::Resources(error) => write!(out, "worker resources: {error:?}"),
            #[cfg(all(test, not(loom)))]
            Self::Start(error) => write!(out, "worker startup: {error}"),
            #[cfg(all(test, not(loom)))]
            Self::Stage(error) => write!(out, "worker staging: {error:?}"),
        }
    }
}

impl From<PrepareError> for BindError {
    fn from(error: PrepareError) -> Self {
        Self::Resources(error)
    }
}

#[cfg(all(test, not(loom)))]
#[derive(Debug, PartialEq, Eq)]
enum BlockError {
    Input(RenderError),
    Incomplete,
    JobFailed,
    Poisoned,
}

#[cfg(all(test, not(loom)))]
struct OfflineMixer {
    _pool: WorkerPool<MixerJobs>,
    runner: BlockRunner<MixerJobs>,
    generation: Generation,
    meter_frames: usize,
    poisoned: bool,
}

#[cfg(all(test, not(loom)))]
impl OfflineMixer {
    fn prepare(
        kernel: PreparedMixer,
        compiled: &CompiledMixer,
        config: PoolConfig,
        limit: u64,
    ) -> Result<Self, BindError> {
        // Both values are private and registered together here. Nothing can stage these
        // jobs with a different schedule or replace their kernel with a different layout.
        let schedule = bind_schedule(&kernel, compiled, &config)?;
        let slots = config
            .workers
            .checked_add(1)
            .ok_or(PrepareError::Overflow)?;
        let jobs = MixerJobs::prepare(kernel, slots, limit)?;
        let mut pool = WorkerPool::start(config).map_err(BindError::Start)?;
        let mut runner = pool.take_staged_runner(NonZeroUsize::MIN).unwrap();
        let staged = pool.stage(schedule, jobs).map_err(BindError::Stage)?;
        let generation = runner.activate(staged).unwrap();
        Ok(Self {
            _pool: pool,
            runner,
            generation,
            meter_frames: 0,
            poisoned: false,
        })
    }

    fn render(
        &mut self,
        transport: &HostTransport,
        sources: &[SourceBlock<'_>],
        out_l: &mut [f32],
        out_r: &mut [f32],
        mode: Mode,
        wait: Duration,
    ) -> Result<RenderReport, BlockError> {
        self.meter_frames = 0;
        if self.poisoned {
            return Err(BlockError::Poisoned);
        }
        let mut pin = self.runner.admitted(self.generation).unwrap();
        let jobs = pin.jobs_mut().ok_or(BlockError::Incomplete)?;
        let n = jobs
            .kernel
            .get_mut()
            .validate_blocks(transport, sources, out_l, out_r)
            .map_err(BlockError::Input)?;
        if n == 0 {
            return Ok(RenderReport::default());
        }
        jobs.start(transport, sources);
        if !matches!(pin.run_block(mode, wait), BlockOutcome::Complete) {
            // A late worker still owns its spans, inputs and slot. The pool joins it
            // before dropping the generation. Reusing partly advanced state is a live
            // recovery policy decision, so this offline generation stays quarantined.
            self.poisoned = true;
            return Err(BlockError::Incomplete);
        }
        let jobs = pin.jobs_mut().unwrap();
        let Some(silenced) = jobs.silenced() else {
            self.poisoned = true;
            return Err(BlockError::JobFailed);
        };
        jobs.exclusive_state().0.write_master(n, out_l, out_r);
        self.meter_frames = n;
        Ok(RenderReport {
            frames: n as u32,
            silenced,
        })
    }

    fn peak(&mut self, track: MixerTrackId) -> Option<[f32; 2]> {
        if self.meter_frames == 0 {
            return None;
        }
        let mut pin = self.runner.admitted(self.generation)?;
        pin.jobs_mut()?
            .exclusive_state()
            .0
            .post_fader_peaks(track, self.meter_frames)
    }

    fn edit<T>(&mut self, edit: impl FnOnce(Exclusive<'_>) -> T) -> Option<T> {
        if self.poisoned {
            return None;
        }
        let mut pin = self.runner.admitted(self.generation)?;
        let jobs = pin.jobs_mut()?;
        self.meter_frames = 0;
        let (kernel, sources) = jobs.exclusive_state();
        Some(edit(Exclusive { kernel, sources }))
    }
}

#[cfg(all(test, not(loom)))]
/// The same owner used by the pool. Operations can edit state without replacing its layout.
struct Exclusive<'a> {
    kernel: &'a mut PreparedMixer,
    sources: &'a mut SourceBuffers,
}

#[cfg(all(test, not(loom)))]
impl Exclusive<'_> {
    fn transfer_to(
        self,
        next: &mut PreparedMixer,
        inserts: &[InsertId],
    ) -> Result<(), TransferError> {
        next.transfer_from(self.kernel, inserts)
    }

    fn render_serial(
        self,
        transport: &HostTransport,
        sources: &[SourceBlock<'_>],
        out_l: &mut [f32],
        out_r: &mut [f32],
        capture: Option<&mut InsertCapture>,
        transition: Option<&mut MixTransition>,
    ) -> Result<RenderReport, RenderError> {
        self.kernel
            .validate_blocks(transport, sources, out_l, out_r)?;
        copy_sources(self.sources, sources);
        self.kernel.render_pulled_with_transition(
            transport,
            self.sources,
            out_l,
            out_r,
            capture,
            transition,
        )
    }
}

fn bind_schedule(
    kernel: &PreparedMixer,
    compiled: &CompiledMixer,
    config: &PoolConfig,
) -> Result<crate::rt_workers::Schedule, BindError> {
    build_schedule(&canonical_tracks(kernel, compiled)?, config).map_err(BindError::Schedule)
}

pub(crate) struct KernelSlot(pub(in crate::mixer) Option<PreparedMixer>);

impl Deref for KernelSlot {
    type Target = PreparedMixer;

    fn deref(&self) -> &PreparedMixer {
        self.0.as_ref().expect("mixer kernel is held by a worker")
    }
}

impl DerefMut for KernelSlot {
    fn deref_mut(&mut self) -> &mut PreparedMixer {
        self.0.as_mut().expect("mixer kernel is held by a worker")
    }
}

impl KernelSlot {
    pub(crate) fn available(&self) -> bool {
        self.0.is_some()
    }
}

// One bounded registry covers the active generation, pending commands and retired jobs.
const LIVE_GENERATIONS: NonZeroUsize = NonZeroUsize::new(16).unwrap();

struct JobKernel(UnsafeCell<Option<PreparedMixer>>);

impl JobKernel {
    fn get_mut(&mut self) -> &mut PreparedMixer {
        self.0.get_mut().as_mut().unwrap()
    }
}

pub(crate) struct LiveStaged(StagedGeneration<MixerJobs>);

pub(crate) struct LiveWorkerPool {
    owner: Arc<Mutex<WorkerPool<MixerJobs>>>,
    config: PoolConfig,
    registered: Vec<Generation>,
    #[cfg(any(test, feature = "test-hooks"))]
    job_hook: Option<fn(usize, usize)>,
}

pub(crate) struct LiveWorkerRunner {
    runner: BlockRunner<MixerJobs>,
    current: Option<Generation>,
    wait: Duration,
    // Both endpoints own the registry. Only control ever locks it. The runner's strong
    // reference rules out shutdown from eligibility through adoption and publication.
    _owner: Arc<Mutex<WorkerPool<MixerJobs>>>,
}

pub(crate) enum WorkerRender {
    Complete(RenderReport),
    Late,
    DevicePanic,
}

impl LiveWorkerPool {
    #[cfg(target_os = "macos")]
    pub(crate) fn set_output_workgroup(&self, group: Option<crate::rt_workers::AudioWorkgroup>) {
        self.owner.lock().unwrap().set_output_workgroup(group);
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn take_workgroup_error(&mut self) -> Option<std::io::Error> {
        self.owner.lock().unwrap().take_workgroup_error()
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn workgroup_status(&self) -> crate::rt_workers::WorkgroupStatus {
        self.owner.lock().unwrap().workgroup_status()
    }

    fn config() -> PoolConfig {
        let config = PoolConfig::default();
        let cpus = std::thread::available_parallelism().map_or(1, NonZeroUsize::get);
        PoolConfig {
            workers: default_worker_count(config.workers, cpus),
            max_frames: BLOCK as u32,
            ..config
        }
    }

    pub(crate) fn start(rate: f32) -> Result<(Self, LiveWorkerRunner), ControlError> {
        Self::start_inner(Self::config(), rate)
    }

    pub(crate) fn start_at_rate(
        &self,
        rate: f32,
    ) -> Result<(Self, LiveWorkerRunner), ControlError> {
        let (pool, runner) = Self::start_inner(self.config.clone(), rate)?;
        #[cfg(any(test, feature = "test-hooks"))]
        let pool = Self {
            job_hook: self.job_hook,
            ..pool
        };
        Ok((pool, runner))
    }

    #[cfg(any(all(test, not(loom)), feature = "test-hooks"))]
    pub(crate) fn start_for_test(
        rate: f32,
        worker_context: Option<crate::rt_workers::WorkerContext>,
        job_hook: fn(usize, usize),
    ) -> Result<(Self, LiveWorkerRunner), ControlError> {
        let (mut owner, runner) = Self::start_inner(
            PoolConfig {
                workers: 1,
                test_normal_priority: true,
                test_worker_context: worker_context,
                ..Self::config()
            },
            rate,
        )?;
        owner.job_hook = Some(job_hook);
        Ok((owner, runner))
    }

    fn start_inner(
        mut config: PoolConfig,
        rate: f32,
    ) -> Result<(Self, LiveWorkerRunner), ControlError> {
        config.sample_rate = rate.round() as u32;
        // A quarter block is available for worker scheduling and waiting. Callback jobs
        // and the canonical cancellation fallback still run to completion.
        let wait = Duration::from_secs_f64(f64::from(config.max_frames) / f64::from(rate) / 4.0);
        #[cfg(any(test, feature = "test-hooks"))]
        let wait = if config.test_normal_priority {
            Duration::from_millis(100)
        } else {
            wait
        };
        let mut pool = WorkerPool::start(config.clone()).map_err(|_| ControlError::BuildFailed)?;
        let runner = pool.take_staged_runner(LIVE_GENERATIONS).unwrap();
        let owner = Arc::new(Mutex::new(pool));
        let control = Self {
            owner: Arc::clone(&owner),
            config,
            registered: Vec::with_capacity(LIVE_GENERATIONS.get()),
            #[cfg(any(test, feature = "test-hooks"))]
            job_hook: None,
        };
        Ok((
            control,
            LiveWorkerRunner {
                runner,
                current: None,
                wait,
                _owner: owner,
            },
        ))
    }

    pub(crate) fn reclaim(&mut self) {
        for index in (0..self.registered.len()).rev() {
            let id = self.registered[index];
            let retired = self.owner.lock().unwrap().reclaim(id);
            if let Some(retired) = retired {
                self.registered.swap_remove(index);
                // Device and panic-payload destructors run outside the registry lock.
                drop(retired);
            }
        }
    }

    #[cfg(all(test, not(loom)))]
    pub(crate) fn reclaim_pending_for_test(&mut self) -> usize {
        self.reclaim();
        self.registered.len()
    }

    pub(in crate::mixer) fn stage(
        &mut self,
        kernel: &PreparedMixer,
        compiled: &CompiledMixer,
        memory: &MixerMemory,
    ) -> Result<Option<LiveStaged>, ControlError> {
        if self.config.workers == 0 {
            return Ok(None);
        }
        let schedule =
            bind_schedule(kernel, compiled, &self.config).map_err(|_| ControlError::BuildFailed)?;
        if schedule.max_width() <= 1 {
            return Ok(None);
        }
        self.reclaim();
        if self.registered.len() == LIVE_GENERATIONS.get() {
            return Err(ControlError::Full);
        }
        let slots = self.config.workers + 1;
        let scratch = kernel.buffers.len() - kernel.nodes.len() * 4 * kernel.max_frames;
        let extra = (slots - 1) * scratch;
        let source_size = kernel.sources.len()
            * (size_of::<SourceId>() + 2 * kernel.max_frames * size_of::<f32>());
        // Same conservative descriptor allowance as compilation, covering the schedule,
        // registry entry, job result cells and the pool's per-generation claim metadata.
        let metadata = (schedule.jobs() + schedule.edges() + 1) as u64 * ROUTING_BYTES_PER_ITEM;
        let reserve = |bytes| {
            memory.reserve(bytes).map_err(|error| match error {
                ControlError::Full => ControlError::MixerMemoryBusy {
                    rate_bits: kernel.sample_rate().to_bits(),
                    largest_insert: None,
                },
                other => other,
            })
        };
        let projection = Projection::estimate(kernel.clock_arrivals.len(), 2)
            .map_err(|_| ControlError::BuildFailed)?;
        let bound = (metadata + (extra * size_of::<f32>() + source_size) as u64)
            .checked_add(projection)
            .ok_or(ControlError::BuildFailed)?;
        let charge = reserve(bound)?;
        let mut jobs =
            MixerJobs::allocate(kernel, slots, extra, 2).map_err(|_| ControlError::BuildFailed)?;
        let actual = (metadata
            + bytes(&jobs.extra_scratch).map_err(|_| ControlError::BuildFailed)?
            + jobs
                .sources
                .storage_bytes()
                .map_err(|_| ControlError::BuildFailed)?)
        .checked_add(
            jobs.projection
                .bytes()
                .map_err(|_| ControlError::BuildFailed)?,
        )
        .ok_or(ControlError::BuildFailed)?;
        jobs.storage_charge = Some(if actual > bound {
            drop(charge);
            reserve(actual)?
        } else {
            charge
        });
        #[cfg(any(test, feature = "test-hooks"))]
        {
            jobs.job_hook = self.job_hook;
        }
        let staged = self
            .owner
            .lock()
            .unwrap()
            .stage(schedule, jobs)
            .map_err(|error| {
                if error == CapacityError::RegistryFull {
                    ControlError::Full
                } else {
                    ControlError::BuildFailed
                }
            })?;
        self.registered.push(staged.id());
        Ok(Some(LiveStaged(staged)))
    }
}

impl LiveWorkerRunner {
    #[cfg(target_os = "macos")]
    pub(crate) fn workgroup_status(&self) -> crate::rt_workers::WorkgroupStatus {
        self.runner.workgroup_status()
    }

    pub(crate) fn accepts(&self, staged: Option<&LiveStaged>) -> bool {
        staged.is_none_or(|token| self.runner.can_activate(&token.0))
    }

    /// Call only after accepts() and all graph preconditions passed. No other runner
    /// exists, and the _owner lease prevents closing publication between the two calls.
    pub(crate) fn publish(&mut self, staged: &mut Option<LiveStaged>) {
        if let Some(token) = staged.take() {
            match self.runner.activate(token.0) {
                Ok(id) => self.current = Some(id),
                Err(token) => {
                    *staged = Some(LiveStaged(token));
                    unreachable!("validated live worker activation was refused");
                }
            }
        } else if self.current.take().is_some() {
            let retired = self.runner.deactivate();
            debug_assert!(retired);
        }
    }

    pub(crate) fn active(&self) -> bool {
        self.current.is_some()
    }

    /// Returns true if a late job trapped a panic. Otherwise the mixer either
    /// stays unavailable or resumes at the next block with the histories it has.
    pub(crate) fn recover(&mut self, mix: &mut LiveMix, resume_frame: u64) -> bool {
        let mut pin = self.runner.admitted(self.current.unwrap()).unwrap();
        let Some(jobs) = pin.recovered_jobs_mut() else {
            return false;
        };
        let panicked = jobs.panicked();
        if !panicked {
            jobs.record_missed_input(resume_frame);
        }
        jobs.return_kernel(mix);
        panicked
    }

    pub(crate) fn render(
        &mut self,
        mix: &mut LiveMix,
        transport: &HostTransport,
        history: Option<&ClockHistory>,
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) -> WorkerRender {
        debug_assert_eq!(transport.frames as usize, BLOCK);
        debug_assert_eq!(
            transport.sample_rate.to_bits(),
            mix.kernel.sample_rate().to_bits()
        );
        let mut pin = self.runner.admitted(self.current.unwrap()).unwrap();
        let jobs = pin.jobs_mut().unwrap();
        *jobs.kernel.0.get_mut() = mix.kernel.0.take();
        jobs.live_charge = mix.charge.take();
        std::mem::swap(&mut mix.sources, &mut jobs.sources);
        jobs.bind(transport, history);
        if !matches!(pin.run_block(Mode::Pool, self.wait), BlockOutcome::Complete) {
            return WorkerRender::Late;
        }
        let jobs = pin.jobs_mut().unwrap();
        let silenced = jobs.silenced();
        jobs.return_kernel(mix);
        let Some(silenced) = silenced else {
            return WorkerRender::DevicePanic;
        };
        mix.kernel.write_master(BLOCK, out_l, out_r);
        WorkerRender::Complete(RenderReport {
            frames: BLOCK as u32,
            silenced,
        })
    }
}

fn canonical_tracks<'a>(
    kernel: &PreparedMixer,
    compiled: &'a CompiledMixer,
) -> Result<Vec<&'a CompiledTrack>, BindError> {
    let jobs = kernel.nodes.len();
    if compiled.tracks.len() != jobs || compiled.levels.iter().map(Vec::len).sum::<usize>() != jobs
    {
        return Err(BindError::Layout);
    }
    let mut tracks = reserved(jobs)?;
    let mut seen = reserved(jobs)?;
    seen.resize(jobs, usize::MAX);
    let half_stride = 2 * kernel.max_frames;
    for (job, &id) in compiled.levels.iter().flatten().enumerate() {
        if kernel.track_index(id).map(|i| i as usize) != Some(job) {
            return Err(BindError::Layout);
        }
        let i = compiled
            .tracks
            .binary_search_by_key(&id, |t| t.track.id)
            .map_err(|_| BindError::Layout)?;
        let track = &compiled.tracks[i];
        for from in track.inputs.iter().filter_map(|input| input.from) {
            let dep = kernel.track_index(from).ok_or(BindError::Layout)? as usize;
            if dep >= job {
                return Err(BindError::Layout);
            }
            seen[dep] = job;
        }
        let node = &kernel.nodes[job];
        for feed in span(&kernel.audible, node.audible)
            .iter()
            .chain(span(&kernel.detector, node.detector))
        {
            match feed.input {
                FeedInput::Tap { at, .. } => {
                    let at = at as usize;
                    let dep = at / half_stride / 2;
                    if !at.is_multiple_of(half_stride) || dep >= job || seen[dep] != job {
                        return Err(BindError::Layout);
                    }
                }
                FeedInput::Source { index, .. } if index as usize >= kernel.sources.len() => {
                    return Err(BindError::Layout);
                }
                FeedInput::Source { .. } => {}
            }
        }
        tracks.push(track);
    }
    Ok(tracks)
}

const PENDING: u8 = 0;
const HEALTHY: u8 = 1;
const SILENCED: u8 = 2;
const FAILED: u8 = 3;

struct JobResult {
    status: AtomicU8,
    // One plus the execution slot. Zero means the job has not returned.
    #[cfg(all(test, not(loom)))]
    slot: AtomicUsize,
    // Dropped with the generation, off the worker, even if a custom payload's Drop panics.
    panic: UnsafeCell<Option<Box<dyn Any + Send>>>,
}

struct MixerJobs {
    kernel: JobKernel,
    sources: SourceBuffers,
    transport: Option<HostTransport>,
    projection: Projection,
    views: Option<BlockViews>,
    extra_scratch: Vec<f32>,
    slots: usize,
    results: Vec<JobResult>,
    // A late job may still own the moved kernel and its admission.
    live_charge: Option<Reservation>,
    storage_charge: Option<Reservation>,
    #[cfg(any(test, feature = "test-hooks"))]
    job_hook: Option<fn(usize, usize)>,
    // Offline tests can hold a callback job until an independent worker job returns.
    #[cfg(all(test, not(loom)))]
    rendezvous: Option<(usize, usize)>,
}

impl MixerJobs {
    fn record_missed_input(&mut self, resume_frame: u64) {
        let transport = self.transport.expect("dropped mixer block was bound");
        let elapsed = resume_frame.saturating_sub(transport.frame);
        let kernel = self.kernel.get_mut();
        for (node, result) in kernel.nodes.iter().zip(&mut self.results) {
            // A late job that eventually completed advanced its own effects. Dependent
            // jobs that never ran missed that block as well as any later unavailable blocks.
            let completed = matches!(*result.status.get_mut(), HEALTHY | SILENCED);
            let rendered = if completed {
                u64::from(transport.frames)
            } else {
                0
            };
            let missed = elapsed.saturating_sub(rendered);
            if missed == 0 {
                continue;
            }
            // Omitted blocks freeze effect state; no catch-up on the audio thread (#1090 ruling).
            for slot in span_mut(&mut kernel.inserts, node.inserts) {
                slot.missed_input = slot.missed_input.saturating_add(missed);
            }
        }
    }

    #[cfg(all(test, not(loom)))]
    fn prepare(kernel: PreparedMixer, slots: usize, limit: u64) -> Result<Self, PrepareError> {
        let scratch = kernel.buffers.len() - kernel.nodes.len() * 4 * kernel.max_frames;
        let extra = (slots - 1)
            .checked_mul(scratch)
            .ok_or(PrepareError::Overflow)?;
        let source_size = kernel
            .sources
            .len()
            .checked_mul(size_of::<SourceId>() + 2 * kernel.max_frames * size_of::<f32>())
            .ok_or(PrepareError::Overflow)?;
        let base = kernel
            .resources
            .audio_bytes
            .checked_add(kernel.resources.table_bytes)
            .ok_or(PrepareError::Overflow)?;
        let check = |scratch, sources, results, projection| {
            let required = [scratch, sources, results, projection]
                .into_iter()
                .try_fold(base, u64::checked_add)
                .ok_or(PrepareError::Overflow)?;
            if required > limit {
                return Err(PrepareError::Budget { required, limit });
            }
            Ok(())
        };
        // The schedule and WorkerPool own capacity separately under PoolConfig.
        check(
            (extra as u64)
                .checked_mul(size_of::<f32>() as u64)
                .ok_or(PrepareError::Overflow)?,
            source_size as u64,
            (kernel.nodes.len() as u64)
                .checked_mul(size_of::<JobResult>() as u64)
                .ok_or(PrepareError::Overflow)?,
            Projection::estimate(kernel.clock_arrivals.len(), kernel.max_frames)?,
        )?;
        let mut jobs = Self::allocate(&kernel, slots, extra, kernel.max_frames)?;
        check(
            bytes(&jobs.extra_scratch)?,
            jobs.sources.storage_bytes()?,
            bytes(&jobs.results)?,
            jobs.projection.bytes()?,
        )?;
        *jobs.kernel.0.get_mut() = Some(kernel);
        Ok(jobs)
    }

    fn allocate(
        kernel: &PreparedMixer,
        slots: usize,
        extra: usize,
        projection_stride: usize,
    ) -> Result<Self, PrepareError> {
        let mut extra_scratch = reserved(extra)?;
        let sources = kernel.source_buffers()?;
        let mut results = reserved(kernel.nodes.len())?;
        extra_scratch.resize(extra, 0.0);
        results.resize_with(kernel.nodes.len(), || JobResult {
            status: AtomicU8::new(PENDING),
            #[cfg(all(test, not(loom)))]
            slot: AtomicUsize::new(0),
            panic: UnsafeCell::new(None),
        });
        Ok(Self {
            kernel: JobKernel(UnsafeCell::new(None)),
            sources,
            transport: None,
            projection: Projection::reserve(kernel.clock_arrivals.len(), projection_stride)?,
            views: None,
            extra_scratch,
            slots,
            results,
            live_charge: None,
            storage_charge: None,
            #[cfg(any(test, feature = "test-hooks"))]
            job_hook: None,
            #[cfg(all(test, not(loom)))]
            rendezvous: None,
        })
    }

    #[cfg(all(test, not(loom)))]
    fn exclusive_state(&mut self) -> (&mut PreparedMixer, &mut SourceBuffers) {
        self.views = None;
        (self.kernel.get_mut(), &mut self.sources)
    }

    #[cfg(all(test, not(loom)))]
    fn start(&mut self, transport: &HostTransport, sources: &[SourceBlock<'_>]) {
        copy_sources(&mut self.sources, sources);
        self.bind(transport, None);
    }

    fn bind(&mut self, transport: &HostTransport, history: Option<&ClockHistory>) {
        self.transport = Some(*transport);
        let kernel = self.kernel.get_mut();
        let history = match history {
            Some(history) => history,
            None => {
                kernel.local_clock.push(*transport);
                &kernel.local_clock
            }
        };
        self.projection
            .bind(history, &kernel.clock_arrivals, transport);
        for result in &mut self.results {
            *result.status.get_mut() = PENDING;
            #[cfg(all(test, not(loom)))]
            {
                *result.slot.get_mut() = 0;
            }
        }
        self.views = Some(BlockViews::bind(kernel, self.extra_scratch.as_mut_ptr()));
    }

    fn return_kernel(&mut self, mix: &mut LiveMix) {
        self.views = None;
        mix.kernel.0 = self.kernel.0.get_mut().take();
        mix.charge = self.live_charge.take();
        std::mem::swap(&mut mix.sources, &mut self.sources);
    }

    fn panicked(&mut self) -> bool {
        self.results
            .iter_mut()
            .any(|result| result.panic.get_mut().is_some())
    }

    #[cfg(all(test, not(loom)))]
    fn wait_for_test_worker(&self, job: usize, slot: WorkerSlot) -> bool {
        let Some((callback, worker)) = self.rendezvous.filter(|&(callback, _)| callback == job)
        else {
            return true;
        };
        debug_assert_ne!(callback, worker);
        if slot != 0 {
            return false;
        }
        let start = Instant::now();
        let result = &self.results[worker];
        while result.status.load(Ordering::Acquire) == PENDING {
            if start.elapsed() >= Duration::from_secs(3) {
                return false;
            }
            std::hint::spin_loop();
        }
        result.slot.load(Ordering::Relaxed) > 1
    }

    fn silenced(&self) -> Option<u32> {
        self.results.iter().try_fold(0, |count, result| {
            match result.status.load(Ordering::Acquire) {
                HEALTHY => Some(count),
                SILENCED => Some(count + 1),
                _ => None,
            }
        })
    }
}

#[cfg(all(test, not(loom)))]
fn copy_sources(destination: &mut SourceBuffers, sources: &[SourceBlock<'_>]) {
    for (i, source) in sources.iter().enumerate() {
        let (l, r) = destination.block_mut(i);
        l[..source.left.len()].copy_from_slice(source.left);
        r[..source.right.len()].copy_from_slice(source.right);
    }
}

// SAFETY: Mutable requirements are stored either in the generation's disjoint Vec allocations
// (accessed only via the current BlockViews) or in the claiming job's result cell. WorkerPool
// runs each job once, reserves scratch slot 0 for the callback and serializes all jobs within
// each worker slot. Immutable source samples and transport outlive even a late claim. Only
// a completed result publishes taps and every reader checks completion before forming references.
// MixerJobs is private to the adapter, which stages a single validated schedule with this owner
// and only mutates it under the pool's exclusive guard. Live bindings use engine-built
// inserts. An unwind through a destination is caught and prevents the block from committing.
unsafe impl Sync for MixerJobs {}

// SAFETY: All owned state can move to another thread. Bound pointers refer to Vec allocations,
// which do not move with their headers. No bound pointer is dereferenced through an exclusive
// state edit or used after rebinding; the owning generation remains pinned across worker claims.
unsafe impl Send for MixerJobs {}

// SAFETY: See the generation and slot invariants above. The only invocation path in the
// adapter is WorkerPool after validation and binding. A failed job returns to the pool so the
// claim can be released, but its successors cannot consume the stale or partly written tap.
unsafe impl Jobs for MixerJobs {
    fn run(&self, job: JobId, slot: WorkerSlot) {
        let _rendering = (slot != 0).then(crate::processor::Rendering::start);
        let job = job as usize;
        let result = &self.results[job];
        let status = match catch_unwind(AssertUnwindSafe(|| {
            // SAFETY: The pool exclusively owns this job/slot for the call.
            unsafe { self.views.as_ref().unwrap().render(self, job, slot) }
        })) {
            Ok(status) => status,
            Err(payload) => {
                // SAFETY: The claiming job is the sole writer and the slot was empty.
                // The adapter forbids a second block after this one fails verification.
                unsafe { *result.panic.get() = Some(payload) };
                FAILED
            }
        };
        #[cfg(all(test, not(loom)))]
        result.slot.store(slot + 1, Ordering::Relaxed);
        result.status.store(status, Ordering::Release);
    }
}

struct BlockViews {
    nodes: *mut Node,
    audible: *const Feed,
    detector: *const Feed,
    gates: Option<(*mut FeedGate, *mut FeedGate)>,
    inserts: *mut InsertSlot,
    bypass: *mut BypassState,
    rings: *mut Ring,
    taps: *mut f32,
    extra_scratch: *mut f32,
    tap_len: usize,
    scratch_len: usize,
    mf: usize,
    duration: u32,
}

impl BlockViews {
    fn bind(kernel: &mut PreparedMixer, extra_scratch: *mut f32) -> Self {
        let mf = kernel.max_frames;
        let tap_len = kernel.nodes.len() * 4 * mf;
        Self {
            nodes: kernel.nodes.as_mut_ptr(),
            audible: kernel.audible.as_ptr(),
            detector: kernel.detector.as_ptr(),
            gates: kernel
                .gates
                .as_mut()
                .map(|g| (g.audible.as_mut_ptr(), g.detector.as_mut_ptr())),
            inserts: kernel.inserts.as_mut_ptr(),
            bypass: kernel.bypass.as_mut_ptr(),
            rings: kernel.delays.render_rings_ptr(),
            taps: kernel.buffers.as_mut_ptr(),
            extra_scratch,
            tap_len,
            scratch_len: kernel.buffers.len() - tap_len,
            mf,
            duration: kernel.fader_samples,
        }
    }

    fn scratch_ptr(&self, slot: WorkerSlot) -> *mut f32 {
        if slot == 0 {
            self.taps.wrapping_add(self.tap_len)
        } else {
            self.extra_scratch
                .wrapping_add((slot - 1) * self.scratch_len)
        }
    }

    /// # Safety
    /// `job` and `slot` must be valid and exclusive, and `jobs` must own this binding.
    unsafe fn render(&self, jobs: &MixerJobs, job: usize, slot: WorkerSlot) -> u8 {
        debug_assert!(slot < jobs.slots);
        // SAFETY: Preparation packs each node's mutable spans consecutively and the pool
        // grants one claim per job. Form only the current node's references. Other claims
        // can write to neighboring spans in the same allocations.
        let node = unsafe { &mut *self.nodes.add(job) };
        let audible = unsafe { read_span(self.audible, node.audible) };
        let detector = unsafe { read_span(self.detector, node.detector) };
        for feed in audible.iter().chain(detector) {
            if let FeedInput::Tap { at, .. } = feed.input {
                let dep = at as usize / (4 * self.mf);
                let ready = jobs.results[dep].status.load(Ordering::Acquire);
                if ready != HEALTHY && ready != SILENCED {
                    return FAILED;
                }
            }
        }
        let tap_start = job * 4 * self.mf;
        let (audible_gates, detector_gates) = self.gates.map_or((None, None), |(a, d)| unsafe {
            (
                Some(write_span(a, node.audible)),
                Some(write_span(d, node.detector)),
            )
        });
        let destination = unsafe {
            Destination {
                fader: &mut node.fader,
                audible,
                audible_gates,
                insert_start: node.inserts.0 as usize,
                inserts: write_span(self.inserts, node.inserts),
                bypass: write_span(self.bypass, node.bypass),
                detector_start: node.detector.0 as usize,
                detector,
                detector_gates,
                delays: DelaySpan::new(node.delays.0 as usize, write_span(self.rings, node.delays)),
                tap: from_raw_parts_mut(self.taps.add(tap_start), 4 * self.mf),
            }
        };
        // SAFETY: Exactly one active claim per slot and the prepared scratch has a full
        // serial scratch span per slot, including optional dry history work space.
        let scratch = unsafe { from_raw_parts_mut(self.scratch_ptr(slot), self.scratch_len) };
        #[cfg(any(test, feature = "test-hooks"))]
        if let Some(hook) = jobs.job_hook {
            hook(job, slot);
        }
        #[cfg(all(test, not(loom)))]
        if !jobs.wait_for_test_worker(job, slot) {
            return FAILED;
        }
        let transport = jobs.transport.as_ref().unwrap();
        let render = DestinationRender {
            transport,
            stage_sources: StageSources::Projected(&jobs.projection),
            sources: &Pulled(&jobs.sources, transport.frames as usize),
            fader_samples: self.duration,
            capture: None,
            removal: None,
            departure: None,
            arrival: None,
        };
        let taps = CompletedTaps {
            base: self.taps,
            mf: self.mf,
        };
        if PreparedMixer::render_destination(destination, &taps, self.mf, scratch, render) == 0 {
            HEALTHY
        } else {
            SILENCED
        }
    }
}

/// Constructed only after acquiring completion of every dependency used by this kernel call.
struct CompletedTaps {
    base: *const f32,
    mf: usize,
}

impl TapView for CompletedTaps {
    fn block(&self, at: usize, n: usize) -> (&[f32], &[f32]) {
        // SAFETY: Each offset names a single pre/post tap of an earlier completed job.
        // The release of its successful status ended that job's mutable borrow. No new
        // block can begin while this call is active. Neither slice includes adjacent taps.
        unsafe {
            (
                from_raw_parts(self.base.add(at), n),
                from_raw_parts(self.base.add(at + self.mf), n),
            )
        }
    }
}

// The caller ensures that the allocation is live and the span is in-bounds; the mutable
// version also requires exclusive access to that span for the entire borrow.
unsafe fn read_span<'a, T>(base: *const T, (start, end): (u32, u32)) -> &'a [T] {
    unsafe { from_raw_parts(base.add(start as usize), (end - start) as usize) }
}

unsafe fn write_span<'a, T>(base: *mut T, (start, end): (u32, u32)) -> &'a mut [T] {
    unsafe { from_raw_parts_mut(base.add(start as usize), (end - start) as usize) }
}

#[cfg(all(test, not(loom)))]
mod tests;
