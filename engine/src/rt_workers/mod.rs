//! Persistent workers for prepared, stateful audio jobs.
//!
//! On `Complete`, every job in the block happens-before the callback returns. Worker
//! completion is a release store observed by the callback with acquire ordering. Level
//! barriers collect those stores before publishing the next level. Callback writes between
//! blocks happen-before the next block's jobs through release/acquire mailbox publication.
//!
//! A `Faulted` return covers completed work only. A still-claimed job can keep accessing its
//! node, slot scratch and generation-owned block inputs. `Admitted::jobs_mut` denies exclusive
//! access while a worker can still borrow them. A refusal block runs no jobs and reports all
//! jobs as not run. Recovery acquires completion and returns before any job runs, so
//! the caller can reset the affected node. A block with multiple late workers reports each
//! recovered job on a separate call before execution resumes.

mod schedule;
mod sync;
#[cfg(feature = "profiling")]
mod trace;
mod worker;
#[cfg(all(test, not(loom)))]
pub(crate) use worker::set_after_result_for_test;
#[cfg(any(target_os = "macos", all(test, not(loom))))]
pub(crate) mod workgroup;
#[cfg(target_os = "macos")]
pub use workgroup::AudioWorkgroup;
#[cfg(target_os = "macos")]
pub(crate) mod native_workgroup;

pub use schedule::{Schedule, ScheduleError};

#[cfg(all(test, loom))]
use ::loom::thread;
use std::cell::UnsafeCell;
use std::collections::HashMap;
use std::num::NonZeroUsize;
use std::ptr;
use std::sync::Arc;
#[cfg(not(all(test, loom)))]
use std::thread;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use std::{fmt, io};
use sync::{AtomicBool, AtomicPtr, AtomicU8, AtomicU64, AtomicUsize, Ordering, fence, spin_loop};
use worker::{Command, Worker};

pub type JobId = u32;
pub type WorkerSlot = usize;

/// Membership and offer eligibility for the current output workgroup.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WorkgroupStatus {
    /// The output supplied a device workgroup.
    pub selected: bool,
    /// Workers are still acknowledging a membership change.
    pub pending: bool,
    /// Workers eligible for offers after both the CPU and workgroup limits.
    pub active_workers: u16,
    /// Workers that successfully joined this output group.
    pub joined_workers: u16,
    /// Join failures in this handoff. These workers may run unjoined.
    pub join_failures: u16,
}

impl WorkgroupStatus {
    #[cfg(any(target_os = "macos", all(test, not(loom))))]
    pub(crate) fn encode(self) -> u64 {
        u64::from(self.active_workers)
            | (u64::from(self.joined_workers) << 16)
            | (u64::from(self.join_failures) << 32)
            | (u64::from(self.selected) << 48)
            | (u64::from(self.pending) << 49)
    }

    pub(crate) fn decode(word: u64) -> Self {
        Self {
            active_workers: word as u16,
            joined_workers: (word >> 16) as u16,
            join_failures: (word >> 32) as u16,
            selected: word & (1 << 48) != 0,
            pending: word & (1 << 49) != 0,
        }
    }
}

/// Stateful render jobs, owned by their admitted generation.
///
/// # Safety
///
/// Jobs must run without panic, allocation, deallocation, blocking or I/O. Each invocation
/// may mutate only its own job state and scratch for its slot. It may read only immutable
/// block inputs and outputs of its declared dependencies. Resources reachable from different
/// generations must permit overlap if an old worker is late during a swap. The callback
/// runner can move between threads and grant exclusive access to the owned job state.
///
/// ```compile_fail
/// use grooviq_engine::rt_workers::{JobId, Jobs, WorkerSlot};
/// use std::sync::MutexGuard;
/// struct ThreadBound(MutexGuard<'static, ()>);
/// unsafe impl Jobs for ThreadBound {
///     fn run(&self, _: JobId, _: WorkerSlot) {}
/// }
/// ```
pub unsafe trait Jobs: Send + Sync {
    fn run(&self, job: JobId, slot: WorkerSlot);
}

#[cfg(any(test, feature = "test-hooks"))]
#[doc(hidden)]
pub type WorkerContext = fn(&mut dyn FnMut() -> bool) -> bool;

pub type WorkgroupJoin = Arc<dyn Fn(WorkerSlot) -> io::Result<()> + Send + Sync>;

#[derive(Clone)]
pub struct PoolConfig {
    pub workers: usize,
    pub max_jobs: usize,
    pub max_deps: usize,
    pub sample_rate: u32,
    pub max_frames: u32,
    /// Called on the worker after priority setup and before any jobs are accepted.
    pub workgroup_join: Option<WorkgroupJoin>,
    #[cfg(any(test, feature = "test-hooks"))]
    #[doc(hidden)]
    pub test_normal_priority: bool,
    #[cfg(any(test, feature = "test-hooks"))]
    #[doc(hidden)]
    pub test_worker_context: Option<WorkerContext>,
}

impl Default for PoolConfig {
    fn default() -> Self {
        Self {
            workers: 2,
            max_jobs: 16_384,
            max_deps: 65_536,
            sample_rate: 48_000,
            max_frames: 128,
            workgroup_join: None,
            #[cfg(any(test, feature = "test-hooks"))]
            test_normal_priority: false,
            #[cfg(any(test, feature = "test-hooks"))]
            test_worker_context: None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CapacityError {
    Jobs,
    Dependencies,
    Allocation,
    /// The generation identifier space is exhausted.
    Generations,
    /// The bounded registry has no free slot until control reclaims an entry.
    RegistryFull,
    PublicationMode,
}

/// A handle is specific to the pool that admitted it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Generation {
    pool: u64,
    number: u64,
}

/// A single-use capability to publish a generation prepared on the control thread.
/// Return unused or refused tokens to control for [`WorkerPool::discard_staged`].
/// Dropping the token off-thread also cancels it. Its ID remains reclaimable by control.
/// After pool shutdown the token can own the last reference, so drop it off-thread.
///
/// ```compile_fail
/// use grooviq_engine::rt_workers::{BlockRunner, Jobs, StagedGeneration};
/// fn activate_twice<J: Jobs>(runner: &mut BlockRunner<J>, token: StagedGeneration<J>) {
///     let _ = runner.activate(token);
///     let _ = runner.activate(token);
/// }
/// ```
#[must_use = "activate the token or return it to control for cancellation"]
pub struct StagedGeneration<J: Jobs> {
    state: Arc<GenerationState<J>>,
    accepted: bool,
}

impl<J: Jobs> StagedGeneration<J> {
    pub fn id(&self) -> Generation {
        self.state.id
    }

    /// Edit the unpublished jobs. Activation eligibility is checked separately.
    /// Before moving state out of the selected generation, validate the exact revision
    /// and call [`BlockRunner::can_activate`]. Keep the pool owner alive and serialize
    /// shutdown with the transfer and activation. If the old `Admitted::jobs_mut()`
    /// reports a late claim, leave both states intact and defer the transfer. Complete
    /// the transfer without unwinding, then release the pin and activate before
    /// rendering another block. An unwind can leave the two job sets partially moved.
    pub fn jobs_mut(&mut self) -> &mut J {
        // SAFETY: This unique token has never been published. The registry cannot
        // reclaim while the token holds its Arc, and shutdown can only drop its own Arc.
        // Activation and cancellation both consume the token, which this borrow prevents.
        unsafe { &mut *self.state.jobs.get() }
    }
}

impl<J: Jobs> fmt::Debug for StagedGeneration<J> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("StagedGeneration").field(&self.id()).finish()
    }
}

impl<J: Jobs> Drop for StagedGeneration<J> {
    fn drop(&mut self) {
        if !self.accepted {
            self.state.cancelled.store(true, Ordering::Release);
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Serial,
    Pool,
}

/// In canonical order. Includes each late job and all transitive successors.
#[derive(Clone, Copy, Debug)]
pub struct NotRun<'a>(RefusedJobs<'a>);

#[derive(Clone, Copy, Debug)]
enum RefusedJobs<'a> {
    All(usize),
    Blocked(&'a [Progress]),
}

impl NotRun<'_> {
    pub fn contains(&self, job: JobId) -> bool {
        match self.0 {
            RefusedJobs::All(jobs) => (job as usize) < jobs,
            RefusedJobs::Blocked(progress) => {
                progress.get(job as usize) == Some(&Progress::Blocked)
            }
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = JobId> + '_ {
        let jobs = match self.0 {
            RefusedJobs::All(jobs) => jobs,
            RefusedJobs::Blocked(progress) => progress.len(),
        };
        (0..jobs as JobId).filter(|&job| self.contains(job))
    }
}

#[derive(Debug)]
pub enum BlockOutcome<'a> {
    Complete,
    Faulted {
        job: JobId,
        not_run: NotRun<'a>,
    },
    Recovered {
        job: JobId,
    },
    /// The handle belongs to another pool or the generation has been superseded.
    Inactive,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Progress {
    Waiting,
    Done,
    Blocked,
}

struct BlockState {
    progress: Vec<Progress>,
    late: Vec<JobId>,
    recovery: usize,
}

struct GenerationState<J> {
    id: Generation,
    schedule: Schedule,
    jobs: UnsafeCell<J>,
    done: Vec<AtomicBool>,
    outstanding: AtomicUsize,
    block: UnsafeCell<BlockState>,
    cancelled: AtomicBool,
}

// SAFETY: Only the unique BlockRunner accesses block state. The live staged token can
// borrow unpublished jobs exclusively. After publication, access is through the runner's
// pin and the Jobs contract, with atomic handoffs for completion and lifetime.
unsafe impl<J: Jobs> Sync for GenerationState<J> {}

struct Shared<J> {
    active: AtomicPtr<GenerationState<J>>,
    callback: AtomicPtr<GenerationState<J>>,
    published: AtomicU64,
    workers: Vec<Worker<J>>,
    stop: AtomicBool,
    publication: AtomicU8,
    #[cfg(any(target_os = "macos", all(test, not(loom))))]
    output_workgroup: std::sync::OnceLock<workgroup::WorkgroupState>,
}

impl<J> Shared<J> {
    #[cfg(target_os = "macos")]
    fn workgroup_status(&self) -> WorkgroupStatus {
        self.output_workgroup.get().map_or_else(
            || WorkgroupStatus {
                active_workers: u16::try_from(self.workers.len()).unwrap_or(u16::MAX),
                ..WorkgroupStatus::default()
            },
            workgroup::WorkgroupState::status,
        )
    }

    fn publish(&self, active: *mut GenerationState<J>, epoch: u64) {
        self.active.store(active, Ordering::Release);
        self.published.store(epoch, Ordering::Release);
    }
}

const PUBLISHING: u8 = 1;
const PUBLICATION_CLOSED: u8 = 2;

struct Publication<'a>(&'a AtomicU8);

impl<'a> Publication<'a> {
    fn begin(gate: &'a AtomicU8) -> Option<Self> {
        gate.compare_exchange(0, PUBLISHING, Ordering::AcqRel, Ordering::Relaxed)
            .ok()?;
        Some(Self(gate))
    }
}

impl Drop for Publication<'_> {
    fn drop(&mut self) {
        // A concurrent shutdown permanently seals the gate, including while it waits.
        self.0.fetch_and(!PUBLISHING, Ordering::Release);
    }
}

/// The control-thread owner. Start, prepare, reclaim, shut down and drop off the audio thread.
pub struct WorkerPool<J: Jobs> {
    config: PoolConfig,
    id: u64,
    last_registered: u64,
    staged_limit: Option<NonZeroUsize>,
    shared: Arc<Shared<J>>,
    runner: Option<BlockRunner<J>>,
    admitted: HashMap<Generation, Arc<GenerationState<J>>>,
    threads: Vec<JoinHandle<()>>,
}

/// The single callback handle. Retain it across blocks and drop it on the control thread.
pub struct BlockRunner<J: Jobs> {
    shared: Arc<Shared<J>>,
    assigned: Vec<Option<JobId>>,
    // Fault views must survive a concurrent admit and reclaim. Only the runner owns this copy.
    report: Vec<Progress>,
    publisher: Option<CallbackPublisher>,
}

struct CallbackPublisher {
    pool: u64,
    last_activated: u64,
}

impl CallbackPublisher {
    fn accepts(&self, id: Generation) -> bool {
        id.pool == self.pool && id.number > self.last_activated
    }
}

impl<J: Jobs + 'static> WorkerPool<J> {
    pub fn start(config: PoolConfig) -> io::Result<Self> {
        let mut pool = Self::prepare(config)?;
        #[cfg(feature = "profiling")]
        if pool.config.workers != 0 {
            let _ = tracy_client::Client::start();
        }
        for index in 0..pool.config.workers {
            pool.threads.push(worker::spawn(
                Arc::clone(&pool.shared),
                pool.config.clone(),
                index,
            )?);
        }
        Ok(pool)
    }

    fn prepare(config: PoolConfig) -> io::Result<Self> {
        static NEXT_POOL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let id = NEXT_POOL
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
            .map_err(|_| io::Error::other("worker pool IDs exhausted"))?;
        if config.sample_rate == 0
            || u32::try_from(config.max_jobs).is_err()
            || config.workers.checked_add(1).is_none()
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid worker pool configuration",
            ));
        }
        let shared = Arc::new(Shared {
            active: AtomicPtr::new(ptr::null_mut()),
            callback: AtomicPtr::new(ptr::null_mut()),
            published: AtomicU64::new(0),
            workers: filled(config.workers, Worker::new).map_err(allocation_error)?,
            stop: AtomicBool::new(false),
            publication: AtomicU8::new(0),
            #[cfg(any(target_os = "macos", all(test, not(loom))))]
            output_workgroup: std::sync::OnceLock::new(),
        });
        let runner = BlockRunner {
            shared: Arc::clone(&shared),
            assigned: filled(config.workers, || None).map_err(allocation_error)?,
            report: filled(config.max_jobs, || Progress::Waiting).map_err(allocation_error)?,
            publisher: None,
        };
        let mut pool = Self {
            config,
            id,
            last_registered: 0,
            staged_limit: None,
            shared,
            runner: Some(runner),
            admitted: HashMap::new(),
            threads: Vec::new(),
        };
        pool.threads
            .try_reserve_exact(pool.config.workers)
            .map_err(|_| allocation_error(CapacityError::Allocation))?;
        Ok(pool)
    }

    pub fn slots(&self) -> usize {
        self.config.workers + 1
    }

    /// The output control path calls this while the processor is parked.
    #[cfg(target_os = "macos")]
    pub(crate) fn set_output_workgroup(&mut self, group: Option<AudioWorkgroup>) {
        if group.is_some() || self.shared.output_workgroup.get().is_some() {
            self.shared
                .output_workgroup
                .get_or_init(|| {
                    workgroup::WorkgroupState::new(
                        u16::try_from(self.config.workers).unwrap_or(u16::MAX),
                    )
                })
                .set(group);
        }
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn take_workgroup_error(&mut self) -> Option<io::Error> {
        self.shared.output_workgroup.get()?.take_error()
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn workgroup_status(&self) -> WorkgroupStatus {
        self.shared.workgroup_status()
    }

    pub fn take_runner(&mut self) -> Option<BlockRunner<J>> {
        self.runner.take()
    }

    /// Opt in to callback publication before taking the runner or registering any generation.
    /// The limit covers all registered generations, including queued, active, and retired
    /// generations still awaiting control reclamation.
    pub fn take_staged_runner(&mut self, max_registered: NonZeroUsize) -> Option<BlockRunner<J>> {
        if self.last_registered != 0 {
            return None;
        }
        let mut runner = self.runner.take()?;
        runner.publisher = Some(CallbackPublisher {
            pool: self.id,
            last_activated: 0,
        });
        self.staged_limit = Some(max_registered);
        Some(runner)
    }

    /// Publish a prepared schedule and `Jobs` together in immediate publication mode.
    pub fn admit(&mut self, schedule: Schedule, jobs: J) -> Result<Generation, CapacityError> {
        if self.staged_limit.is_some() {
            return Err(CapacityError::PublicationMode);
        }
        let admitted = self.register(schedule, jobs, 1)?;
        let id = admitted.id;
        let active = Arc::as_ptr(admitted).cast_mut();
        self.shared.publish(active, id.number);
        Ok(id)
    }

    /// Prepare and register off the audio thread. The active generation is unaffected.
    pub fn stage(
        &mut self,
        schedule: Schedule,
        jobs: J,
    ) -> Result<StagedGeneration<J>, CapacityError> {
        let limit = self.staged_limit.ok_or(CapacityError::PublicationMode)?;
        if self.admitted.len() >= limit.get() {
            return Err(CapacityError::RegistryFull);
        }
        // Even IDs leave room for an odd, strictly newer deactivation epoch.
        let state = Arc::clone(self.register(schedule, jobs, 2)?);
        Ok(StagedGeneration {
            state,
            accepted: false,
        })
    }

    /// Cancel an unused or refused token off-thread and release its registry slot.
    /// If this pool did not stage it, return the token to its caller.
    pub fn discard_staged(
        &mut self,
        staged: StagedGeneration<J>,
    ) -> Result<(Schedule, J), StagedGeneration<J>> {
        let id = staged.id();
        if id.pool != self.id {
            return Err(staged);
        }
        drop(staged);
        Ok(self.reclaim(id).expect("cancelled token was registered"))
    }

    fn register(
        &mut self,
        schedule: Schedule,
        jobs: J,
        stride: u64,
    ) -> Result<&Arc<GenerationState<J>>, CapacityError> {
        if schedule.jobs() > self.config.max_jobs {
            return Err(CapacityError::Jobs);
        }
        if schedule.edges() > self.config.max_deps {
            return Err(CapacityError::Dependencies);
        }
        let number = self
            .last_registered
            .checked_add(stride)
            .ok_or(CapacityError::Generations)?;
        let id = Generation {
            pool: self.id,
            number,
        };
        let mut late = Vec::new();
        late.try_reserve_exact(self.config.workers.min(schedule.jobs()))
            .map_err(|_| CapacityError::Allocation)?;
        let admitted = Arc::new(GenerationState {
            id,
            done: filled(schedule.jobs(), || AtomicBool::new(false))?,
            outstanding: AtomicUsize::new(0),
            block: UnsafeCell::new(BlockState {
                progress: filled(schedule.jobs(), || Progress::Waiting)?,
                late,
                recovery: 0,
            }),
            schedule,
            jobs: UnsafeCell::new(jobs),
            cancelled: AtomicBool::new(false),
        });
        self.admitted
            .try_reserve(1)
            .map_err(|_| CapacityError::Allocation)?;
        self.last_registered = number;
        Ok(self.admitted.entry(id).or_insert(admitted))
    }

    /// A cancelled or retired generation is quiescent once all access to its state ends.
    pub fn quiescent(&self, id: Generation) -> bool {
        let Some(generation) = self.admitted.get(&id) else {
            return false;
        };
        let epoch = if self.staged_limit.is_some() {
            // After registration, the count can only fall. Once the token's reference
            // is released, it cannot be recreated.
            if Arc::strong_count(generation) != 1 {
                return false;
            }
            // A cancelled token was never published and cannot have a pin or worker claim.
            if generation.cancelled.load(Ordering::Acquire) {
                return true;
            }
            // Acquire the pointer update before the hazard fence on this thread.
            self.shared.published.load(Ordering::Acquire)
        } else {
            self.last_registered
        };
        // The retirement publication must precede our hazard read in the SC fence order.
        fence(Ordering::SeqCst);
        id.number < epoch
            && !ptr::eq(
                self.shared.callback.load(Ordering::Acquire),
                generation.as_ref(),
            )
            && generation.outstanding.load(Ordering::Acquire) == 0
            && self
                .shared
                .workers
                .iter()
                .all(|worker| worker.acknowledged() > id.number)
    }

    pub fn reclaim(&mut self, id: Generation) -> Option<(Schedule, J)> {
        if !self.quiescent(id) {
            return None;
        }
        let generation = Arc::into_inner(self.admitted.remove(&id)?)?;
        Some((generation.schedule, generation.jobs.into_inner()))
    }

    pub fn shutdown(self) {
        drop(self);
    }
}

impl<J: Jobs> Drop for WorkerPool<J> {
    fn drop(&mut self) {
        if self.staged_limit.is_some() {
            let gate = &self.shared.publication;
            gate.fetch_or(PUBLICATION_CLOSED, Ordering::AcqRel);
            while gate.load(Ordering::Acquire) & PUBLISHING != 0 {
                thread::yield_now();
            }
        }
        self.shared.active.store(ptr::null_mut(), Ordering::Release);
        fence(Ordering::SeqCst);
        while !self.shared.callback.load(Ordering::Acquire).is_null() {
            thread::yield_now();
        }
        self.shared.stop.store(true, Ordering::Release);
        for worker in self.threads.drain(..) {
            let _ = worker.join();
        }
    }
}

/// A callback pin for the selected generation. Keep it only while preparing or rendering
/// a block. Retiring the generation leaves this pin valid until it is dropped.
pub struct Admitted<'a, J: Jobs> {
    pin: CallbackPin<'a, J>,
    assigned: &'a mut [Option<JobId>],
    report: &'a mut [Progress],
}

struct CallbackPin<'a, J> {
    shared: &'a Shared<J>,
    generation: *const GenerationState<J>,
}

impl<'a, J> CallbackPin<'a, J> {
    fn new(shared: &'a Shared<J>, id: Generation) -> Option<Self> {
        // The paired SC fences forbid validation from seeing the old pointer while
        // retirement also misses the pin. Use the validated pointer's provenance.
        let candidate = shared.active.load(Ordering::Acquire);
        shared.callback.store(candidate, Ordering::Release);
        fence(Ordering::SeqCst);
        let current = shared.active.load(Ordering::Acquire);
        let pin = Self {
            shared,
            generation: current,
        };
        if current.is_null() || current != candidate || pin.state().id != id {
            return None;
        }
        Some(pin)
    }

    fn state(&self) -> &GenerationState<J> {
        // SAFETY: Called only after the pointer passed hazard validation.
        unsafe { &*self.generation }
    }
}

impl<J> Drop for CallbackPin<'_, J> {
    fn drop(&mut self) {
        self.shared
            .callback
            .store(ptr::null_mut(), Ordering::Release);
    }
}

impl<J: Jobs> BlockRunner<J> {
    /// Check publication mode, pool identity, generation order, and the shutdown gate.
    /// This does not reserve publication or validate the graph revision. To move live
    /// mixer state after this check, serialize shutdown and any other activation
    /// through the call to [`Self::activate`].
    pub fn can_activate(&self, staged: &StagedGeneration<J>) -> bool {
        self.publisher
            .as_ref()
            .is_some_and(|publisher| publisher.accepts(staged.id()))
            && self.shared.publication.load(Ordering::Acquire) == 0
    }

    /// Publish a newer token from this pool. The caller validates its graph revision
    /// first. Refusal returns the exact token for off-thread discard.
    /// Acceptance consumes the token. The control registry retains the published state.
    pub fn activate(
        &mut self,
        mut staged: StagedGeneration<J>,
    ) -> Result<Generation, StagedGeneration<J>> {
        let id = staged.id();
        let Some(publisher) = &mut self.publisher else {
            return Err(staged);
        };
        if !publisher.accepts(id) {
            return Err(staged);
        }
        let Some(_publication) = Publication::begin(&self.shared.publication) else {
            return Err(staged);
        };
        let active = Arc::as_ptr(&staged.state).cast_mut();
        // The registry holds the other strong reference: the epoch has never reached
        // this ID, the token is live, and the gate excludes the owner's registry drop.
        staged.accepted = true;
        drop(staged);
        self.shared.publish(active, id.number);
        publisher.last_activated = id.number;
        Ok(id)
    }

    /// Retire the active generation in callback publication mode, including when
    /// switching to a renderer that needs no worker state. Repetition is harmless.
    /// Returns false for an immediate runner or once the owner has closed publication.
    pub fn deactivate(&mut self) -> bool {
        let Some(publisher) = &self.publisher else {
            return false;
        };
        let Some(_publication) = Publication::begin(&self.shared.publication) else {
            return false;
        };
        self.shared
            .publish(ptr::null_mut(), publisher.last_activated + 1);
        true
    }

    pub fn admitted(&mut self, generation: Generation) -> Option<Admitted<'_, J>> {
        Some(Admitted {
            pin: CallbackPin::new(&self.shared, generation)?,
            assigned: &mut self.assigned,
            report: &mut self.report,
        })
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn workgroup_status(&self) -> WorkgroupStatus {
        self.shared.workgroup_status()
    }

    /// Render without accessing the generation's jobs before or after the block.
    pub fn run_block(
        &mut self,
        generation: Generation,
        mode: Mode,
        wait_budget: Duration,
    ) -> BlockOutcome<'_> {
        let Some(pin) = CallbackPin::new(&self.shared, generation) else {
            return BlockOutcome::Inactive;
        };
        execute_block(
            &pin,
            &mut self.assigned,
            &mut self.report,
            mode,
            wait_budget,
        )
    }
}

impl<J: Jobs> Admitted<'_, J> {
    /// Shared job access is available even during a fault. A late worker can still be running.
    pub fn jobs(&self) -> &J {
        // SAFETY: The pin keeps J alive and borrowing the guard excludes mutable access.
        unsafe { &*self.pin.state().jobs.get() }
    }

    /// Exclusive access for copying in owned block inputs and applying between-block edits.
    pub fn jobs_mut(&mut self) -> Option<&mut J> {
        let admitted = self.pin.state();
        // SAFETY: The unique runner owns BlockState. Workers only publish their completion.
        let block = unsafe { &*admitted.block.get() };
        if has_late_claim(admitted, block) {
            return None;
        }
        // SAFETY: Only this guard can begin another block. Completion releases all worker
        // borrows of J, including on the fault path. No shared borrow of this guard can overlap.
        Some(unsafe { &mut *admitted.jobs.get() })
    }

    /// Reclaim mutable access after a dropped block and consume its recovery markers.
    /// The caller resumes with a new input block and never retries the abandoned one.
    pub(crate) fn recovered_jobs_mut(&mut self) -> Option<&mut J> {
        let admitted = self.pin.state();
        // SAFETY: As in jobs_mut, only the unique runner accesses BlockState.
        let block = unsafe { &mut *admitted.block.get() };
        if has_late_claim(admitted, block) {
            return None;
        }
        block.late.clear();
        block.recovery = 0;
        // SAFETY: Every late claim released its borrow and the guard remains pinned.
        Some(unsafe { &mut *admitted.jobs.get() })
    }

    /// The budget limits waiting on workers. Callback work and the fallback run to completion.
    pub fn run_block(&mut self, mode: Mode, wait_budget: Duration) -> BlockOutcome<'_> {
        execute_block(&self.pin, self.assigned, self.report, mode, wait_budget)
    }
}

fn has_late_claim<J>(admitted: &GenerationState<J>, block: &BlockState) -> bool {
    block
        .late
        .iter()
        .skip(block.recovery)
        .any(|&job| !admitted.done[job as usize].load(Ordering::Acquire))
}

fn execute_block<'a, J: Jobs>(
    pin: &CallbackPin<'_, J>,
    assigned: &mut [Option<JobId>],
    report: &'a mut [Progress],
    mode: Mode,
    wait_budget: Duration,
) -> BlockOutcome<'a> {
    let shared = pin.shared;
    let admitted = pin.state();
    // SAFETY: This is the only runner. Workers never access block.
    let block = unsafe { &mut *admitted.block.get() };
    if let Some(&job) = block.late.get(block.recovery) {
        if has_late_claim(admitted, block) {
            return BlockOutcome::Faulted {
                job,
                not_run: NotRun(RefusedJobs::All(admitted.schedule.jobs())),
            };
        }
        block.recovery += 1;
        return BlockOutcome::Recovered { job };
    }

    #[cfg(any(target_os = "macos", all(test, not(loom))))]
    let assigned = if let Some(workgroup) = shared.output_workgroup.get() {
        let workers = usize::from(workgroup.status().active_workers).min(assigned.len());
        &mut assigned[..workers]
    } else {
        assigned
    };

    if mode == Mode::Serial
        || wait_budget.is_zero()
        || assigned.is_empty()
        || admitted.schedule.max_width() <= 1
    {
        for job in 0..admitted.schedule.jobs() {
            run_job(admitted, job as JobId, 0);
        }
        return BlockOutcome::Complete;
    }

    let start = Instant::now();
    block.progress.fill(Progress::Waiting);
    for level in admitted.schedule.levels() {
        if level.len() == 1 {
            run_inline(admitted, block, level[0]);
        } else if !run_level(shared, assigned, admitted, block, level, start, wait_budget) {
            settle_timeout(shared, assigned, admitted, block);
            if let Some(&job) = block.late.first() {
                return fault(report, block, job);
            }
            break;
        }
    }
    BlockOutcome::Complete
}
fn fault<'a>(report: &'a mut [Progress], block: &BlockState, job: JobId) -> BlockOutcome<'a> {
    let report = &mut report[..block.progress.len()];
    report.copy_from_slice(&block.progress);
    BlockOutcome::Faulted {
        job,
        not_run: NotRun(RefusedJobs::Blocked(report)),
    }
}

fn run_job<J: Jobs>(admitted: &GenerationState<J>, job: JobId, slot: WorkerSlot) {
    // SAFETY: Only the callback launches jobs. Its guard excludes jobs_mut for this call.
    // A worker with an unfinished claim prevents jobs_mut after the callback returns.
    unsafe { &*admitted.jobs.get() }.run(job, slot);
}

fn run_inline<J: Jobs>(admitted: &GenerationState<J>, block: &mut BlockState, job: JobId) {
    run_job(admitted, job, 0);
    block.progress[job as usize] = Progress::Done;
}

fn run_level<J: Jobs>(
    shared: &Shared<J>,
    assigned: &mut [Option<JobId>],
    admitted: &GenerationState<J>,
    block: &mut BlockState,
    level: &[JobId],
    start: Instant,
    budget: Duration,
) -> bool {
    let mut next = 0;
    loop {
        let mut waiting = false;
        if start.elapsed() >= budget {
            return false;
        }
        let callback = level.get(next).copied();
        next += usize::from(callback.is_some());
        for (worker, assignment) in shared.workers.iter().zip(assigned.iter_mut()) {
            if let Some(job) = *assignment {
                if callback.is_none() && cancel_offer(worker, admitted) {
                    // No callback work remains in this level. Take back pending offers
                    // immediately so a sleeping worker cannot keep the callback waiting.
                    run_inline(admitted, block, job);
                    *assignment = None;
                } else if admitted.done[job as usize].load(Ordering::Acquire) {
                    block.progress[job as usize] = Progress::Done;
                    *assignment = None;
                }
            }
            if assignment.is_none()
                && worker.is_idle()
                && let Some(&job) = level.get(next)
                && start.elapsed() < budget
            {
                offer_job(worker, admitted, job);
                *assignment = Some(job);
                next += 1;
            }
            waiting |= assignment.is_some();
        }
        if let Some(job) = callback {
            run_inline(admitted, block, job);
        } else if !waiting {
            return true;
        } else {
            spin_loop();
        }
    }
}

fn offer_job<J: Jobs>(worker: &Worker<J>, admitted: &GenerationState<J>, job: JobId) {
    admitted.done[job as usize].store(false, Ordering::Relaxed);
    admitted.outstanding.fetch_add(1, Ordering::Relaxed);
    worker.offer(Command {
        generation: ptr::from_ref(admitted),
        job,
    });
}

fn cancel_offer<J: Jobs>(worker: &Worker<J>, admitted: &GenerationState<J>) -> bool {
    if !worker.cancel() {
        return false;
    }
    admitted.outstanding.fetch_sub(1, Ordering::AcqRel);
    true
}

fn settle_timeout<J: Jobs>(
    shared: &Shared<J>,
    assigned: &mut [Option<JobId>],
    admitted: &GenerationState<J>,
    block: &mut BlockState,
) {
    block.late.clear();
    block.recovery = 0;
    // Freeze eligibility before the canonical scan. A worker that completes after it is
    // declared late cannot make its successors eligible halfway through the fallback.
    for (worker, assignment) in shared.workers.iter().zip(assigned) {
        if let Some(job) = assignment.take() {
            if cancel_offer(worker, admitted) {
                continue;
            }
            if admitted.done[job as usize].load(Ordering::Acquire) {
                block.progress[job as usize] = Progress::Done;
            } else {
                block.progress[job as usize] = Progress::Blocked;
                block.late.push(job);
            }
        }
    }
    block.late.sort_unstable();
    for job in 0..admitted.schedule.jobs() {
        if block.progress[job] != Progress::Waiting {
            continue;
        }
        if admitted
            .schedule
            .dependencies(job)
            .any(|dep| block.progress[dep] == Progress::Blocked)
        {
            block.progress[job] = Progress::Blocked;
        } else {
            run_inline(admitted, block, job as JobId);
        }
    }
}

fn filled<T>(len: usize, make: impl FnMut() -> T) -> Result<Vec<T>, CapacityError> {
    let mut values = Vec::new();
    values
        .try_reserve_exact(len)
        .map_err(|_| CapacityError::Allocation)?;
    values.resize_with(len, make);
    Ok(values)
}

fn allocation_error(_: CapacityError) -> io::Error {
    io::Error::other("worker pool capacity allocation failed")
}

#[cfg(all(test, not(loom)))]
mod tests;

#[cfg(all(test, loom))]
#[path = "model.rs"]
mod loom;
