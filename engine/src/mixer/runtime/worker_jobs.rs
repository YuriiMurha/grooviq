//! Offline WorkerPool adapter. These fixtures use controlled devices. A live adapter
//! needs a non-unwinding, RT-safe device boundary for `set_transport`, `set_tempo`,
//! `process` and finite-guard `reset`. A panic hook/unwinder can allocate or perform
//! I/O before `catch_unwind` returns. The normal serial renderer still unwinds.

use super::*;
use crate::mixer::CompiledTrack;
use crate::mixer::worker_plan::{WorkerPlanError, build_schedule};
use crate::rt_workers::{
    BlockOutcome, BlockRunner, CapacityError, Generation, JobId, Jobs, Mode, PoolConfig,
    WorkerPool, WorkerSlot,
};
use std::any::Any;
use std::cell::UnsafeCell;
use std::num::NonZeroUsize;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice::{from_raw_parts, from_raw_parts_mut};
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

#[derive(Debug)]
enum BindError {
    Layout,
    Schedule(WorkerPlanError),
    Resources(PrepareError),
    Start(std::io::Error),
    Stage(CapacityError),
}

impl std::fmt::Display for BindError {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Layout => out.write_str("worker schedule does not cover the mixer layout"),
            Self::Schedule(error) => write!(out, "worker schedule: {error:?}"),
            Self::Resources(error) => write!(out, "worker resources: {error:?}"),
            Self::Start(error) => write!(out, "worker startup: {error}"),
            Self::Stage(error) => write!(out, "worker staging: {error:?}"),
        }
    }
}

impl From<PrepareError> for BindError {
    fn from(error: PrepareError) -> Self {
        Self::Resources(error)
    }
}

#[derive(Debug, PartialEq, Eq)]
enum BlockError {
    Input(RenderError),
    Incomplete,
    JobFailed,
    Poisoned,
}

struct OfflineMixer {
    _pool: WorkerPool<MixerJobs>,
    runner: BlockRunner<MixerJobs>,
    generation: Generation,
    meter_frames: usize,
    poisoned: bool,
}

impl OfflineMixer {
    fn prepare(
        kernel: PreparedMixer,
        compiled: &CompiledMixer,
        config: PoolConfig,
        limit: u64,
    ) -> Result<Self, BindError> {
        // Both values are private and registered together here. Nothing can stage these
        // jobs with a different schedule or replace their kernel with a different layout.
        let schedule = build_schedule(&canonical_tracks(&kernel, compiled)?, &config)
            .map_err(BindError::Schedule)?;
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

/// The same owner used by the pool. Operations can edit state without replacing its layout.
struct Exclusive<'a> {
    kernel: &'a mut PreparedMixer,
    sources: &'a mut SourceBuffers,
}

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
    slot: AtomicUsize,
    // Dropped with the generation, off the worker, even if a custom payload's Drop panics.
    panic: UnsafeCell<Option<Box<dyn Any + Send>>>,
}

struct MixerJobs {
    kernel: UnsafeCell<PreparedMixer>,
    sources: SourceBuffers,
    transport: Option<HostTransport>,
    views: Option<BlockViews>,
    extra_scratch: Vec<f32>,
    slots: usize,
    results: Vec<JobResult>,
    // Offline tests can hold a callback job until an independent worker job returns.
    rendezvous: Option<(usize, usize)>,
}

impl MixerJobs {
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
        let check = |scratch, sources, results| {
            let required = [scratch, sources, results]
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
        )?;
        let mut extra_scratch = reserved(extra)?;
        let sources = kernel.source_buffers()?;
        let mut results = reserved(kernel.nodes.len())?;
        check(
            bytes(&extra_scratch)?,
            sources.storage_bytes()?,
            bytes(&results)?,
        )?;
        extra_scratch.resize(extra, 0.0);
        results.resize_with(kernel.nodes.len(), || JobResult {
            status: AtomicU8::new(PENDING),
            slot: AtomicUsize::new(0),
            panic: UnsafeCell::new(None),
        });
        Ok(Self {
            kernel: UnsafeCell::new(kernel),
            sources,
            transport: None,
            views: None,
            extra_scratch,
            slots,
            results,
            rendezvous: None,
        })
    }

    fn exclusive_state(&mut self) -> (&mut PreparedMixer, &mut SourceBuffers) {
        self.views = None;
        (self.kernel.get_mut(), &mut self.sources)
    }

    fn start(&mut self, transport: &HostTransport, sources: &[SourceBlock<'_>]) {
        copy_sources(&mut self.sources, sources);
        self.transport = Some(*transport);
        for result in &mut self.results {
            *result.status.get_mut() = PENDING;
            *result.slot.get_mut() = 0;
        }
        self.views = Some(BlockViews::bind(
            self.kernel.get_mut(),
            self.extra_scratch.as_mut_ptr(),
        ));
    }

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
// and only mutates it under the pool's exclusive guard. The fixture devices do no RT work other
// than arithmetic. Any unwind through the kernel is caught and the block is quarantined.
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
        if !jobs.wait_for_test_worker(job, slot) {
            return FAILED;
        }
        let transport = jobs.transport.as_ref().unwrap();
        let render = DestinationRender {
            transport,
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

mod tests;
