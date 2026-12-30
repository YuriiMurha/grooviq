//! [`AudioOutput`]: owns the processor and keeps it on the output the [`OutputMonitor`] picks.
//!
//! A poll thread looks at the devices every 500 ms (cpal has no default-device notification);
//! a stream error or a new choice wakes it at once. While a stream plays, the processor sits in
//! the [`AudioSlot`], which the device callback only tries to claim. The output layer can drain
//! a guard stop with the processor detached or under an exclusive slot claim. A new
//! stream starts with the slot empty, so silent; the processor goes in once it runs at the
//! stream's rate.
//!
//! A look holds the state lock throughout, even through an open that takes a second. Nothing
//! else waits for it: `outputs` and `current` read what the last look saw, `select` and
//! `set_guard` leave word for the next look, and events are delivered after the lock is
//! released.

#[path = "preview.rs"]
mod preview;

#[cfg(all(test, loom))]
use ::loom::sync::atomic::AtomicBool as ClaimFlag;
#[cfg(not(all(test, loom)))]
use std::sync::atomic::AtomicBool as ClaimFlag;

use super::{OutputChoice, OutputEvent, OutputInfo, OutputMonitor, lock};
use crate::controller::ReconfigureError;
use crate::{AudioProcessor, BLOCK, Command, ControlError, Controller, EngineConfig, LiveShared};
use std::cell::UnsafeCell;
use std::collections::{HashSet, VecDeque};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle, Thread, ThreadId};
use std::time::{Duration, Instant};

/// How often the poll thread looks at the devices.
const POLL_PERIOD: Duration = Duration::from_millis(500);
/// The wait after a failure before the same device is tried again, doubled after each further
/// failure up to `RETRY_MAX`.
const RETRY_FIRST: Duration = Duration::from_millis(500);
const RETRY_MAX: Duration = Duration::from_secs(8);
/// A stream that fails after playing this long is a new incident: it is reopened at once, and
/// the reopening reported. One that fails sooner is retried after a growing wait, quietly.
const STABLE: Duration = Duration::from_secs(30);
/// How long a guard stop runs the processor while no callback can borrow it, once
/// `AllSoundOff` has been applied: twice its 5 ms fade.
const GUARD_SILENCE_SECONDS: f32 = 0.010;
/// The most blocks a guard stop renders. A safety net: freeing the trash every block lets
/// even a queue of 1024 notes drain in a few.
const MAX_SILENCE_BLOCKS: usize = 512;

/// A way to play audio on output devices.
pub trait OutputBackend: Send {
    /// Every output device, each with the rate `open` asks it for. Never lists an input device.
    fn outputs(&self) -> Vec<OutputInfo>;
    /// Opens the device `info` describes and starts calling [`AudioSlot::process`] from its
    /// callback. Returns the rate the stream runs at: `info.sample_rate`, or the device's own
    /// rate if it would not switch. Any previous stream is already closed.
    fn open(&mut self, info: &OutputInfo, slot: Arc<AudioSlot>) -> Result<u32, String>;
    /// The current device's group, queried after open with the processor still parked.
    #[cfg(target_os = "macos")]
    #[doc(hidden)]
    fn output_workgroup(&self, _info: &OutputInfo) -> Option<crate::rt_workers::AudioWorkgroup> {
        None
    }
    /// Stops and closes the open stream, if any. Once this returns, its callback never runs
    /// again.
    fn close(&mut self);
}

/// What an open stream's callback pulls audio from: the processor (absent while no stream
/// plays), and where the stream reports its latency and its failures.
pub struct AudioSlot {
    audio: UnsafeCell<SlotAudio>,
    busy: ClaimFlag,
    preview: preview::Preview,
    live: Arc<LiveShared>,
    /// The open stream reported a failure that the next look must handle.
    installed: AtomicBool,
    failed: AtomicBool,
    /// The poll thread, woken when a stream fails.
    poller: OnceLock<Thread>,
}

struct SlotAudio {
    processor: Option<AudioProcessor>,
    preview: preview::Render,
}

// SAFETY: the processor, voice and callback queue endpoints share ONE unique
// SlotClaim. Acquire CAS and Release on Drop serialize both processing and
// control handoff, even during unwinding. SlotAudio is Send, and references
// cannot outlive the mutable claim. Producers only touch the other queue ends
// under a control mutex and never borrow the cell. Stop advances an atomic
// epoch. The callback moves retired owners back without freeing them. Control
// disables publication inside the claim before clearing the slot. Preview
// itself is Send + Sync (atomics and a mutex around control queue endpoints),
// checked independently below. Shutdown closes/joins
// the backend before take, so surviving callback Arcs see an empty slot.
// Final destruction requires exclusive ownership and cannot overlap a claim.
unsafe impl Sync for AudioSlot {}

const _: fn() = || {
    fn send<T: Send>() {}
    send::<SlotAudio>();
    fn send_sync<T: Send + Sync>() {}
    send_sync::<preview::Preview>();
};

struct SlotClaim<'a>(&'a AudioSlot);

impl SlotClaim<'_> {
    fn audio(&mut self) -> &mut SlotAudio {
        // SAFETY: only the successful claimant can reach this cell; the mutable borrow
        // prevents two references from this claim, and cannot outlive its release.
        unsafe { &mut *self.0.audio.get() }
    }

    fn processor(&mut self) -> &mut Option<AudioProcessor> {
        &mut self.audio().processor
    }

    fn reset_preview(&mut self, rate: u32) {
        let preview = &self.0.preview;
        preview.set_rate(0);
        self.audio().preview.clear(preview);
        if rate != 0 {
            preview.set_rate(rate);
        }
    }
}

impl Drop for SlotClaim<'_> {
    fn drop(&mut self) {
        self.0.busy.store(false, Ordering::Release);
    }
}

impl AudioSlot {
    pub(super) fn new(live: Arc<LiveShared>) -> Self {
        let (preview, render) = preview::channel();
        Self {
            audio: UnsafeCell::new(SlotAudio {
                processor: None,
                preview: render,
            }),
            preview,
            busy: ClaimFlag::new(false),
            live,
            installed: AtomicBool::new(false),
            failed: AtomicBool::new(false),
            poller: OnceLock::new(),
        }
    }

    /// Fills `out` without waiting: a busy or empty slot plays silence.
    pub fn process(&self, out: &mut [f32], channels: usize) {
        let Some(mut claim) = self.try_claim() else {
            out.fill(0.0);
            return;
        };
        let audio = claim.audio();
        let Some(processor) = audio.processor.as_mut() else {
            out.fill(0.0);
            return;
        };
        processor.process(out, channels);
        if self.preview.has_work() {
            audio
                .preview
                .mix(&self.preview, out, channels, processor.faulted());
        }
    }

    fn try_claim(&self) -> Option<SlotClaim<'_>> {
        self.busy
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .ok()
            .map(|_| SlotClaim(self))
    }

    // Only the control thread waits. The callback makes exactly one attempt.
    fn claim_control(&self) -> SlotClaim<'_> {
        loop {
            if let Some(claim) = self.try_claim() {
                return claim;
            }
            #[cfg(all(test, loom))]
            ::loom::thread::yield_now();
            #[cfg(not(all(test, loom)))]
            thread::yield_now();
        }
    }

    /// Records the output latency: the frames between the callback and the moment its first
    /// frame is heard.
    pub fn set_output_latency_frames(&self, frames: u32) {
        self.live.set_output_latency_frames(frames);
    }

    /// Reports that the stream stopped working (its device went away or changed its rate), so
    /// the devices are checked now instead of at the next poll. Never blocks. Do not call it for
    /// an xrun: that is a glitch, not a failure.
    pub fn stream_failed(&self) {
        self.installed.store(false, Ordering::Release);
        self.failed.store(true, Ordering::Release);
        self.preview.stop();
        self.wake();
    }

    fn wake(&self) {
        if let Some(poller) = self.poller.get() {
            poller.unpark();
        }
    }

    #[cfg(test)]
    pub(super) fn put(&self, processor: AudioProcessor) {
        self.install(processor, 48_000);
    }

    fn install(&self, processor: AudioProcessor, rate: u32) {
        let mut claim = self.claim_control();
        let old = claim.processor().replace(processor);
        claim.reset_preview(rate);
        self.installed.store(true, Ordering::Release);
        drop(claim);
        // Replacement destruction belongs to this control caller, outside the claim.
        drop(old);
    }

    fn take(&self) -> Option<AudioProcessor> {
        self.installed.store(false, Ordering::Release);
        let mut claim = self.claim_control();
        claim.reset_preview(0);
        claim.processor().take()
    }
}

/// Plays the engine on the output the user wants. It follows the system default (or the
/// chosen device), applies the speaker guard, and survives devices coming and going. Dropping
/// it stops its poll thread and closes the stream.
pub struct AudioOutput {
    controller: Arc<Mutex<Controller>>,
    shared: Arc<Shared>,
    poller: Option<JoinHandle<()>>,
}

struct Shared {
    /// Held for a whole look.
    state: Mutex<State>,
    /// What the last look saw.
    seen: Mutex<Seen>,
    /// A choice `select` made, for the next look.
    requested: Mutex<Option<OutputChoice>>,
    guard: AtomicBool,
    /// Events waiting to be delivered, in the order the looks made them.
    pending: Mutex<VecDeque<OutputEvent>>,
    /// Held while delivering.
    on_event: Mutex<Box<dyn Fn(OutputEvent) + Send>>,
    /// The thread delivering events, so a look from inside `on_event` leaves its events to it.
    delivering: Mutex<Option<ThreadId>>,
    slot: Arc<AudioSlot>,
    quit: AtomicBool,
}

#[derive(Default)]
struct Seen {
    devices: Vec<OutputInfo>,
    current: Option<OutputInfo>,
}

struct State {
    backend: Box<dyn OutputBackend>,
    controller: Arc<Mutex<Controller>>,
    monitor: OutputMonitor,
    /// The processor, whenever it is not in the slot of a playing stream.
    processor: Option<AudioProcessor>,
    open: Option<Open>,
    /// The id of the device the last look aimed at.
    target: Option<String>,
    retry: Retry,
    /// An `Opened` for the target is owed: it was held back when the device failed to open, or
    /// the target's stream failed and its reopening is to be reported, once.
    owed: bool,
    /// Devices whose `OpenFailed` was reported in this target/choice episode.
    reported: HashSet<String>,
}

/// The stream that plays.
struct Open {
    /// Its device, with the rate it really runs at.
    info: OutputInfo,
    since: Instant,
}

#[derive(Debug)]
enum OpenError {
    Output(String),
    Reconfigure {
        error: ReconfigureError,
        memory_refusal: Option<MemoryRefusal>,
    },
}

#[derive(Debug)]
struct MemoryRefusal {
    advertised_rate: u32,
    negotiated_rate: u32,
    current_rate: f32,
    mix_revision: u64,
    // A mix that exceeds its own allowance will still fail after reclamation.
    headroom: Option<u64>,
}

impl MemoryRefusal {
    fn still_applies(&self, target: &OutputInfo, controller: &Controller) -> bool {
        self.advertised_rate == target.sample_rate
            && self.current_rate == controller.sample_rate()
            && self.mix_revision == controller.mix_revision()
            && self
                .headroom
                .is_none_or(|headroom| controller.mixer_memory_headroom() <= headroom)
    }
}

/// The current attempt's timing and the remembered restore, if one is pending.
#[derive(Default)]
struct Retry {
    backoff: Backoff,
    /// Its stream failed recently: a further failure waits instead of reopening at once.
    streak: bool,
    /// An admitted stream was restored after the target's mixer memory refusal.
    memory_refusal: Option<MemoryRefusal>,
    /// The restored stream failed while that target is still selected.
    failed_restore: Option<FailedRestore>,
}

struct FailedRestore {
    info: OutputInfo,
    announce: bool,
    /// Probe the selected device while this route is absent, independently of its reopen.
    target_probe: Option<Backoff>,
}

#[derive(Default)]
struct Backoff {
    failures: u32,
    not_before: Option<Instant>,
}

impl Backoff {
    fn due(&self, now: Instant) -> bool {
        self.not_before.is_none_or(|at| now >= at)
    }

    /// One more failure: wait 0.5 s, then 1, 2, 4 and at most 8 s.
    fn failed(&mut self, now: Instant) {
        self.failures += 1;
        let doublings = (self.failures - 1).min(4);
        self.not_before = Some(now + RETRY_FIRST.saturating_mul(1 << doublings).min(RETRY_MAX));
    }
}

// Task 5 keeps the output in shared app state.
const _: fn() = || {
    fn send_sync<T: Send + Sync>() {}
    send_sync::<AudioOutput>();
};

impl AudioOutput {
    /// Starts playing on the output `choice` picks, with the speaker guard on if `guard`. The
    /// first device opens before this returns; then a thread looks at the devices every
    /// 500 ms.
    ///
    /// `on_event` hears every [`OutputEvent`] in order, once its change is carried out, on the
    /// thread that looked, with no lock of this output held: it may call any method here, even
    /// `poll_now`, but must not drop the output. Do not hold the controller's lock while
    /// calling `start` or `poll_now`.
    pub fn start(
        backend: Box<dyn OutputBackend>,
        controller: Arc<Mutex<Controller>>,
        processor: AudioProcessor,
        choice: OutputChoice,
        guard: bool,
        on_event: Box<dyn Fn(OutputEvent) + Send>,
    ) -> Self {
        let slot = Arc::new(AudioSlot::new(lock(&controller).live_shared()));
        let state = State {
            backend,
            controller: controller.clone(),
            monitor: OutputMonitor::new(choice, guard),
            processor: Some(processor),
            open: None,
            target: None,
            retry: Retry::default(),
            owed: false,
            reported: HashSet::new(),
        };
        let shared = Arc::new(Shared {
            state: Mutex::new(state),
            seen: Mutex::default(),
            requested: Mutex::new(None),
            guard: AtomicBool::new(guard),
            pending: Mutex::default(),
            on_event: Mutex::new(on_event),
            delivering: Mutex::new(None),
            slot,
            quit: AtomicBool::new(false),
        });
        shared.look();
        let poller = thread::Builder::new()
            .name("grooviq-output".into())
            .spawn({
                let shared = Arc::clone(&shared);
                move || poll(&shared)
            })
            .expect("the output poll thread starts");
        Self {
            controller,
            shared,
            poller: Some(poller),
        }
    }

    /// Looks at the devices now, as the poll thread does every 500 ms, and delivers what
    /// changed before returning (when called from `on_event`, right after it returns).
    /// Blocks on an in-progress look and on event delivery by another thread. A callback
    /// must not wait for another thread calling `poll_now`: that thread waits for the
    /// callback to return. Calling it directly within the callback is supported.
    pub fn poll_now(&self) {
        self.shared.look();
    }

    /// Every output device, as the last look saw it (at most about 500 ms ago). Never waits.
    pub fn outputs(&self) -> Vec<OutputInfo> {
        lock(&self.shared.seen).devices.clone()
    }

    /// The device playing now, with the rate it runs at; `None` while nothing is open. Never
    /// waits.
    pub fn current(&self) -> Option<OutputInfo> {
        lock(&self.shared.seen).current.clone()
    }

    /// Start a sampler audition only on an installed stream. As with poll_now,
    /// callers must not hold the controller lock.
    pub fn begin_sampler_preview(
        &self,
        channel: crate::ChannelId,
        instance: u64,
        mode: crate::SamplerPreview,
        repeat: bool,
    ) -> Result<std::num::NonZeroU64, ControlError> {
        // The poller holds state throughout a potentially slow device open.
        // Check again under the controller lock that serializes loss and admission.
        let slot = &self.shared.slot;
        let ready =
            || slot.installed.load(Ordering::Acquire) && !slot.failed.load(Ordering::Acquire);
        if !ready() {
            return Err(ControlError::NoOutput);
        }
        let mut controller = lock(&self.controller);
        if !ready() {
            return Err(ControlError::NoOutput);
        }
        controller.begin_sampler_preview(channel, instance, mode, repeat)
    }

    /// Reserve a live audition before starting decode. Replacing a request
    /// silences its predecessor. No device means no ticket.
    pub fn begin_preview(&self) -> Option<u64> {
        let slot = &self.shared.slot;
        let id = slot.preview.begin()?;
        (!slot.failed.load(Ordering::Acquire)).then_some(id)
    }

    /// Submit decoded audio on a control worker. Ok(false) means the bounded
    /// queue is busy. Retry only the latest request, off the audio thread.
    pub fn play_preview(
        &self,
        id: u64,
        sample: &Arc<crate::SampleBuf>,
    ) -> Result<bool, &'static str> {
        self.shared.slot.preview.play(id, sample)
    }

    /// True while the ticket is loading, queued or playing.
    pub fn preview_current(&self, id: u64) -> bool {
        self.shared.slot.preview.current(id)
    }

    /// Silence only the browser, even with both queues full.
    pub fn stop_preview(&self) {
        self.shared.slot.preview.stop();
    }

    /// Asks for `choice`: the poll thread switches at once, and the events follow. A move this
    /// causes to the chosen device is the user's own, so the guard lets it play on. A device
    /// that failed to open is tried again at once. Never waits.
    pub fn select(&self, choice: OutputChoice) {
        self.stop_preview();
        *lock(&self.shared.requested) = Some(choice);
        self.shared.slot.wake();
    }

    /// Turns the speaker guard on or off, from the next look on. Never waits.
    pub fn set_guard(&self, on: bool) {
        self.shared.guard.store(on, Ordering::Release);
    }
}

impl Drop for AudioOutput {
    fn drop(&mut self) {
        self.stop_preview();
        self.shared.quit.store(true, Ordering::Release);
        if let Some(poller) = self.poller.take() {
            // Out of its 500 ms wait at once.
            poller.thread().unpark();
            // Its loop catches panics, so there is nothing to pass on.
            let _ = poller.join();
        }
        let mut state = lock(&self.shared.state);
        state.close(&self.shared.slot);
        lock(&state.controller).end_sampler_preview();
    }
}

impl Shared {
    /// One look, then the delivery of its events (and of any other look's still waiting).
    fn look(&self) {
        self.slot.preview.collect();
        {
            let mut state = lock(&self.state);
            // A panicking backend (cpal's enumeration can panic while devices come and go) must
            // not reach the caller: the next look tries again.
            if let Ok(events) = catch_unwind(AssertUnwindSafe(|| state.look(self))) {
                lock(&self.pending).extend(events);
            }
        }
        self.deliver();
    }

    /// Delivers the waiting events in order. From inside `on_event` (it looked again), the
    /// outer delivery takes them once the callback returns.
    fn deliver(&self) {
        let me = thread::current().id();
        if *lock(&self.delivering) == Some(me) {
            return;
        }
        let on_event = lock(&self.on_event);
        let _delivering = Delivering::start(&self.delivering, me);
        loop {
            let next = lock(&self.pending).pop_front();
            let Some(event) = next else {
                break;
            };
            on_event(event);
        }
    }

    fn asked(&self) -> bool {
        self.slot.failed.load(Ordering::Acquire) || lock(&self.requested).is_some()
    }
}

/// Marks the thread that delivers, until dropped (also when `on_event` panics).
struct Delivering<'a>(&'a Mutex<Option<ThreadId>>);

impl<'a> Delivering<'a> {
    fn start(cell: &'a Mutex<Option<ThreadId>>, thread: ThreadId) -> Self {
        *lock(cell) = Some(thread);
        Self(cell)
    }
}

impl Drop for Delivering<'_> {
    fn drop(&mut self) {
        *lock(self.0) = None;
    }
}

/// The poll thread: a look every 500 ms, or at once when a stream fails or a choice waits.
fn poll(shared: &Shared) {
    // Set here, before the first check, so no wake-up is lost.
    let _ = shared.slot.poller.set(thread::current());
    let mut last = Instant::now();
    while !shared.quit.load(Ordering::Acquire) {
        let since = last.elapsed();
        if since < POLL_PERIOD && !shared.asked() {
            thread::park_timeout(POLL_PERIOD - since);
            continue;
        }
        // A panicking `on_event` must not end the polling either.
        let _ = catch_unwind(AssertUnwindSafe(|| shared.look()));
        last = Instant::now();
    }
}

impl State {
    /// One look at the devices: decide, carry the decision out, then say what happened.
    fn look(&mut self, shared: &Shared) -> Vec<OutputEvent> {
        let slot = &shared.slot;
        // Taken before anything that could panic, so the poll thread cannot spin on them.
        let failed = slot.failed.swap(false, Ordering::AcqRel);
        let choice = lock(&shared.requested).take();
        let reselected = choice.is_some();
        let now = Instant::now();
        if failed && self.open.is_some() {
            self.stream_failed(slot, now);
        }
        if let Some(choice) = choice {
            self.monitor.set_choice(choice);
            // A device that failed may be tried, and reported, again.
            if let Some(restore) = &self.retry.failed_restore {
                // Retry the selection now while preserving the restored route's
                // backoff and recovery notice until the monitor resolves the target.
                self.reported.retain(|id| id == &restore.info.id);
                self.retry.memory_refusal = None;
            } else {
                self.reported.clear();
                self.retry = Retry::default();
            }
        }
        self.monitor.set_guard(shared.guard.load(Ordering::Acquire));
        let devices = self.backend.outputs();
        let (mut events, explicit_choice) = self.monitor.tick_with_choice(&devices);
        // A refused move can leave the monitor targeting a different device than the open stream.
        if let Some(open) = &self.open {
            events.retain_mut(|event| {
                let (OutputEvent::Opened(to) | OutputEvent::Switched { to, .. }) = event else {
                    return true;
                };
                if to.id == open.info.id {
                    return false;
                }
                *event = OutputEvent::Switched {
                    from: open.info.clone(),
                    to: to.clone(),
                };
                true
            });
        }
        let target = self.monitor.current().cloned();
        let target_id = target.as_ref().map(|t| t.id.clone());
        if target_id != self.target {
            self.target = target_id;
            self.reported.clear();
            self.retry = Retry::default();
            self.owed = false;
        }
        if let Some(target) = &target
            && let Some(refusal) = &mut self.retry.memory_refusal
            && target.sample_rate == refusal.negotiated_rate
        {
            // Opening can teach the backend which rate this device actually uses.
            // Once it lists that rate, a return to the original listing can retry.
            refusal.advertised_rate = target.sample_rate;
        }
        let stop_for_target = events
            .iter()
            .any(|e| matches!(e, OutputEvent::GuardStopped { .. }));
        let guard_on_restore = if stop_for_target {
            None
        } else {
            target.as_ref().and_then(|target| {
                self.refresh_restored_route(
                    &target.id,
                    &devices,
                    slot,
                    &mut events,
                    explicit_choice,
                )
            })
        };
        if stop_for_target {
            self.stop_sound(slot);
        }
        match target {
            None => self.close(slot),
            Some(mut target) if self.open.as_ref().is_some_and(|o| o.info.id == target.id) => {
                let open = self.open.as_mut().expect("matching open stream");
                // Enumeration describes the route; only opening determines the actual rate.
                target.sample_rate = open.info.sample_rate;
                open.info = target;
            }
            Some(target) => {
                if !self.try_reopen_restored(&target, &devices, slot, now, &mut events)
                    && (reselected || self.retry_due(now, &target, &devices))
                {
                    self.try_open(&target, slot, &mut events, guard_on_restore);
                    if self.retry.failed_restore.is_some() {
                        self.try_reopen_restored(
                            &target,
                            &devices,
                            slot,
                            Instant::now(),
                            &mut events,
                        );
                    }
                }
            }
        }
        if let Some(processor) = self.processor.as_mut() {
            // No stream owns it: deliver retained take boundaries even with no callback
            // and no device available for another rebuild attempt.
            let mut controller = lock(&self.controller);
            controller.end_sampler_preview();
            processor.clear_detached_preview();
            controller.settle_recovery_stop(processor);
        }
        let mut seen = lock(&shared.seen);
        seen.devices = devices;
        seen.current = self.open.as_ref().map(|open| open.info.clone());
        events
    }

    /// Checks the still-playing restored route and returns a guard stop deferred to rollback.
    fn refresh_restored_route(
        &mut self,
        target: &str,
        devices: &[OutputInfo],
        slot: &AudioSlot,
        events: &mut Vec<OutputEvent>,
        explicit_choice: bool,
    ) -> Option<OutputInfo> {
        let open = self.open.as_mut().filter(|open| open.info.id != target)?;
        let listed = devices.iter().find(|info| info.id == open.info.id)?;
        let info = OutputInfo {
            sample_rate: open.info.sample_rate,
            ..listed.clone()
        };
        if open.info.kind == super::OutputKind::Headphones && self.monitor.guard_stops(true, &info)
        {
            if explicit_choice {
                // The old stream closes before opening the user's choice. Drain only if
                // admission fails and the old route has to receive the processor again.
                return Some(info);
            }
            // While the control thread drains the stop, the callback's claim fails
            // and produces silence. Keep the stream and processor in place.
            let mut claim = slot.claim_control();
            if let Some(processor) = claim.processor().as_mut() {
                silence(&mut lock(&self.controller), processor, false);
                claim.reset_preview(info.sample_rate);
                events.push(OutputEvent::GuardStopped { to: info.clone() });
            }
        }
        open.info = info;
        None
    }

    fn memory_refusal_applies(&self, target: &OutputInfo) -> bool {
        self.retry
            .memory_refusal
            .as_ref()
            .is_some_and(|refusal| refusal.still_applies(target, &lock(&self.controller)))
    }

    fn retry_due(&self, now: Instant, target: &OutputInfo, devices: &[OutputInfo]) -> bool {
        let backoff = self
            .retry
            .failed_restore
            .as_ref()
            .and_then(|restore| restore.target_probe.as_ref())
            .unwrap_or(&self.retry.backoff);
        backoff.due(now)
            && !self.open.as_ref().is_some_and(|open| {
                // A missing inventory entry need not mean the stream died. Wait until
                // it can be reopened before an automatic retry closes it.
                self.retry.memory_refusal.is_some()
                    && (!devices.iter().any(|device| device.id == open.info.id)
                        || self.memory_refusal_applies(target))
            })
    }

    /// The open stream died (its device went away or changed its rate). A first failure is
    /// reopened at once and reported once; one soon after is retried after a growing wait,
    /// quietly.
    fn stream_failed(&mut self, slot: &AudioSlot, now: Instant) {
        let open = self.open.take().expect("failed stream was open");
        let played = now.saturating_duration_since(open.since);
        let restored = self.retry.memory_refusal.is_some()
            && self.target.as_deref() != Some(open.info.id.as_str());
        self.close(slot);
        if played >= STABLE {
            let memory_refusal = self.retry.memory_refusal.take().filter(|_| restored);
            self.retry = Retry {
                memory_refusal,
                ..Retry::default()
            };
        }
        if restored {
            self.retry.failed_restore = Some(FailedRestore {
                info: open.info,
                announce: !self.retry.streak,
                target_probe: None,
            });
            if !self.retry.streak {
                // The selected device's prior refusal must not delay the first recovery.
                self.retry.backoff = Backoff::default();
            }
        }
        if self.retry.streak {
            self.retry.backoff.failed(now);
        } else {
            self.retry.streak = true;
            self.owed |= !restored;
        }
    }

    /// Retains the restore for this selection episode, including while its device is missing.
    fn try_reopen_restored(
        &mut self,
        target: &OutputInfo,
        devices: &[OutputInfo],
        slot: &Arc<AudioSlot>,
        now: Instant,
        events: &mut Vec<OutputEvent>,
    ) -> bool {
        let Some(mut failed) = self.retry.failed_restore.take() else {
            return false;
        };
        let Some(endpoint) = devices.iter().find(|info| info.id == failed.info.id) else {
            let refused = self.memory_refusal_applies(target);
            if refused && self.reported.insert(failed.info.id.clone()) {
                events.push(OutputEvent::OpenFailed {
                    output: failed.info.clone(),
                    error: "the restored output is unavailable".into(),
                });
            }
            failed.target_probe.get_or_insert_with(|| {
                let mut backoff = Backoff::default();
                if refused {
                    backoff.failed(now);
                }
                backoff
            });
            self.retry.failed_restore = Some(failed);
            return false;
        };
        failed.target_probe = None;
        if !self.memory_refusal_applies(target) {
            // A changed target rate or mixer can make the requested device usable.
            // Retain the old route until that attempt resolves the new admission.
            self.retry.failed_restore = Some(failed);
            return false;
        }
        if !self.retry.backoff.due(now) {
            self.retry.failed_restore = Some(failed);
            return true;
        }
        let endpoint = OutputInfo {
            sample_rate: failed.info.sample_rate,
            ..endpoint.clone()
        };
        let guarded = failed.info.kind == super::OutputKind::Headphones
            && self.monitor.guard_stops(true, &endpoint);
        if guarded {
            self.stop_sound(slot);
            failed.info.kind = endpoint.kind;
        }
        // A failed device may negotiate a different rate. Admit that rate before
        // returning the processor to the stream.
        let opened = self.open_stream(&endpoint, slot, None);
        if guarded {
            events.push(OutputEvent::GuardStopped {
                to: opened.as_ref().unwrap_or(&endpoint).clone(),
            });
        }
        match opened {
            Ok(info) => {
                let reported_failure = self.reported.remove(&info.id);
                if failed.announce || reported_failure {
                    events.push(OutputEvent::Opened(info.clone()));
                }
                self.open = Some(Open {
                    info,
                    since: Instant::now(),
                });
            }
            Err(error) => {
                self.close(slot);
                if self.reported.insert(endpoint.id.clone()) {
                    let error = match error {
                        OpenError::Output(message) => message,
                        OpenError::Reconfigure { error, .. } => error.to_string(),
                    };
                    events.push(OutputEvent::OpenFailed {
                        output: endpoint,
                        error,
                    });
                }
                self.retry.backoff.failed(Instant::now());
                self.retry.failed_restore = Some(failed);
            }
        }
        true
    }

    /// Opens `target` and reports how it went: the rate it really runs at, or the failure.
    fn try_open(
        &mut self,
        target: &OutputInfo,
        slot: &Arc<AudioSlot>,
        events: &mut Vec<OutputEvent>,
        guard_on_restore: Option<OutputInfo>,
    ) {
        let recovering_restored = self.retry.failed_restore.is_some()
            || (self.retry.memory_refusal.is_some() && self.retry.streak);
        self.retry.memory_refusal = None;
        let previous = self.open.take();
        self.close(slot);
        let opened = self.open_stream(target, slot, None);
        // After the open, which may itself take a second or two: the wait before the next try
        // starts from here.
        let now = Instant::now();
        match opened {
            Ok(info) => {
                if recovering_restored {
                    self.retry = Retry::default();
                }
                let mut announced = false;
                for event in events.iter_mut() {
                    match event {
                        OutputEvent::Opened(to) if to.id == info.id => {
                            to.sample_rate = info.sample_rate;
                            announced = true;
                        }
                        OutputEvent::Switched { from, to } if to.id == info.id => {
                            if let Some(old) = &guard_on_restore {
                                *from = old.clone();
                            }
                            to.sample_rate = info.sample_rate;
                            announced = true;
                        }
                        OutputEvent::GuardStopped { to } if to.id == info.id => {
                            to.sample_rate = info.sample_rate;
                        }
                        _ => {}
                    }
                }
                if std::mem::take(&mut self.owed) && !announced {
                    events.push(match previous {
                        Some(old) => OutputEvent::Switched {
                            from: guard_on_restore.unwrap_or(old.info),
                            to: info.clone(),
                        },
                        None => OutputEvent::Opened(info.clone()),
                    });
                }
                self.reported.remove(&info.id);
                self.open = Some(Open { info, since: now });
            }
            Err(error) => {
                self.close(slot);
                let (restore, memory_refusal, mut error) = match error {
                    OpenError::Output(message) => (false, None, message),
                    OpenError::Reconfigure {
                        error,
                        memory_refusal,
                    } => (
                        matches!(error, ReconfigureError::MixRefused(_)),
                        memory_refusal,
                        error.to_string(),
                    ),
                };
                if memory_refusal
                    .as_ref()
                    .is_some_and(|r| r.headroom.is_some())
                {
                    error.push_str(
                        ". The current mixer and its replacement need to fit in the shared memory limit at the same time, along with any mixer data awaiting cleanup",
                    );
                }
                // Nothing plays there: hold back the claim until it does.
                let claimed = events.len();
                events.retain(|e| {
                    !matches!(e, OutputEvent::Opened(to) | OutputEvent::Switched { to, .. }
                        if to.id == target.id)
                });
                self.owed |= events.len() != claimed;
                if self.reported.insert(target.id.clone()) {
                    events.push(OutputEvent::OpenFailed {
                        output: target.clone(),
                        error,
                    });
                }
                if let Some(restore) = self.retry.failed_restore.as_mut()
                    && memory_refusal.is_some()
                {
                    // This refusal belongs to the target, not to the restore's backoff.
                    if let Some(probe) = &mut restore.target_probe {
                        probe.failed(now);
                    }
                    self.retry.memory_refusal = memory_refusal;
                    return;
                }
                if let Some(discarded) = self.retry.failed_restore.take() {
                    self.reported.remove(&discarded.info.id);
                    self.retry = Retry::default();
                }
                self.retry.backoff.failed(now);
                if restore && let Some(mut old) = previous {
                    // Mixer admission leaves the processor at its previous rate. Keep
                    // the previous endpoint playing while the requested one waits.
                    if let Some(info) = guard_on_restore
                        && let Some(processor) = self.processor.as_mut()
                    {
                        silence(&mut lock(&self.controller), processor, false);
                        events.push(OutputEvent::GuardStopped { to: info.clone() });
                        old.info = info;
                    }
                    match self.open_stream(&old.info, slot, Some(old.info.sample_rate)) {
                        Ok(info) => {
                            self.open = Some(Open {
                                info,
                                since: old.since,
                            });
                            self.retry.memory_refusal = memory_refusal;
                        }
                        Err(_) => self.close(slot),
                    }
                }
            }
        }
    }

    /// Opens a stream on `target`. It starts with the slot empty (silent); the engine moves to
    /// the rate the stream really runs at, then the processor goes in.
    fn open_stream(
        &mut self,
        target: &OutputInfo,
        slot: &Arc<AudioSlot>,
        restore_rate: Option<u32>,
    ) -> Result<OutputInfo, OpenError> {
        // Failures of earlier streams no longer matter.
        slot.failed.store(false, Ordering::Release);
        let rate = self
            .backend
            .open(target, Arc::clone(slot))
            .map_err(OpenError::Output)?;
        if restore_rate.is_some_and(|old| old != rate) {
            return Err(OpenError::Output(format!(
                "previous stream now uses {rate} Hz"
            )));
        }
        let config = EngineConfig {
            sample_rate: rate as f32,
        };
        // A physical stream cannot follow the config's clamping: reject it while the slot
        // is still silent, before taking or rebuilding the parked processor.
        if config.rate() != config.sample_rate {
            return Err(OpenError::Output(format!(
                "unsupported actual output sample rate: {rate} Hz"
            )));
        }
        let Some(mut processor) = self.processor.take() else {
            return Err(OpenError::Output(
                "the output has no processor to play".into(),
            ));
        };
        {
            let mut controller = lock(&self.controller);
            if controller.sample_rate() != config.rate()
                && let Err(error) = controller.try_reconfigure(&mut processor, config)
            {
                self.processor = Some(processor);
                // Capture the refusing revision before restoring the stream, which
                // releases this lock and can overlap an accepted mix edit.
                let memory_refusal = match error {
                    ReconfigureError::MixRefused(
                        ControlError::MixerMemoryBusy { .. } | ControlError::MixerBudget { .. },
                    ) => Some(MemoryRefusal {
                        advertised_rate: target.sample_rate,
                        negotiated_rate: rate,
                        current_rate: controller.sample_rate(),
                        mix_revision: controller.mix_revision(),
                        headroom: matches!(
                            error,
                            ReconfigureError::MixRefused(ControlError::MixerMemoryBusy { .. })
                        )
                        .then(|| controller.mixer_memory_headroom()),
                    }),
                    _ => None,
                };
                return Err(OpenError::Reconfigure {
                    error,
                    memory_refusal,
                });
            }
            #[cfg(target_os = "macos")]
            controller.set_output_workgroup(|| self.backend.output_workgroup(target));
        }
        slot.install(processor, rate);
        Ok(OutputInfo {
            sample_rate: rate,
            ..target.clone()
        })
    }

    /// The guard stop: `AllSoundOff` while the old stream still runs, so a device that is
    /// still there plays the fade; then, with the stream closed, the processor runs silent
    /// until the fade is over, so not even the fade reaches the next device. That render calls
    /// `process` off the audio thread, so `in_audio_callback` is true during it as well.
    fn stop_sound(&mut self, slot: &AudioSlot) {
        slot.claim_control().reset_preview(0);
        let stopped = lock(&self.controller).send(Command::AllSoundOff).is_ok();
        self.close(slot);
        if let Some(processor) = self.processor.as_mut() {
            silence(&mut lock(&self.controller), processor, stopped);
        }
    }

    /// Closes the open stream, if any, and takes the processor back.
    fn close(&mut self, slot: &AudioSlot) {
        slot.installed.store(false, Ordering::Release);
        self.backend.close();
        if let Some(processor) = slot.take() {
            self.processor = Some(processor);
            #[cfg(target_os = "macos")]
            lock(&self.controller).set_output_workgroup(|| None);
        }
        self.open = None;
        slot.set_output_latency_frames(0);
    }
}

/// Runs `processor` while no stream can borrow it, until `AllSoundOff` has been applied and
/// 10 ms more rendered in silence. `stopped`: `AllSoundOff` is queued already. The controller
/// stays locked, so the queue only drains.
fn silence(controller: &mut Controller, processor: &mut AudioProcessor, mut stopped: bool) {
    // Plus a block: frames left over from the old stream's last block do not count.
    let needed =
        (controller.sample_rate() * GUARD_SILENCE_SECONDS / BLOCK as f32).ceil() as usize + 1;
    let mut scratch = [0f32; 2 * BLOCK];
    let mut after = 0;
    for _ in 0..MAX_SILENCE_BLOCKS {
        if !stopped {
            // The queue was full; it drains as the blocks render.
            stopped = controller.send(Command::AllSoundOff).is_ok();
        }
        // A restart waiting for room in the trash queue holds back every command behind it,
        // AllSoundOff included: make room.
        controller.free_trash();
        // One block per call.
        processor.process(&mut scratch, 2);
        if stopped && controller.commands_drained() {
            after += 1;
            if after == needed {
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{EngineConfig, engine};

    fn populated_slot() -> (crate::Controller, Arc<AudioSlot>) {
        let (mut c, p) = engine(EngineConfig {
            sample_rate: 48_000.0,
        });
        c.send(Command::TestTone {
            on: true,
            hz: 440.0,
            gain_db: -12.0,
        })
        .unwrap();
        let slot = Arc::new(AudioSlot::new(c.live_shared()));
        slot.put(p);
        (c, slot)
    }

    #[test]
    fn preview_leaves_recording_transport_and_project_pcm_alone() {
        for playing in [false, true] {
            let (mut reference, reference_slot) = populated_slot();
            let (mut control, slot) = populated_slot();
            for c in [&mut reference, &mut control] {
                c.send(Command::SetRecording { on: true }).unwrap();
                if playing {
                    c.send(Command::Play).unwrap();
                }
            }
            let sample = Arc::new(crate::SampleBuf {
                rate: 48_000.,
                l: vec![0.4; 4096],
                r: vec![0.4; 4096],
            });
            let id = slot.preview.begin().unwrap();
            assert_eq!(slot.preview.play(id, &sample), Ok(true));
            let mut heard = [0.; 257];
            let mut clean = [0.; 257];
            for i in 0..8 {
                if i == 4 {
                    slot.preview.stop();
                }
                reference_slot.process(&mut clean, 2);
                slot.process(&mut heard, 2);
                assert_eq!(control.live(), reference.live());
                assert_eq!(control.live().playing, playing);
                assert_eq!(control.recording_armed(), reference.recording_armed());
                assert_eq!(control.take_recorded(&mut vec![]), 0);
                assert_eq!(heard[256], 0.);
                if i < 4 {
                    assert_ne!(heard, clean);
                } else if i == 4 {
                    assert_eq!(heard[96..], clean[96..]);
                } else {
                    assert_eq!(heard, clean);
                }
            }
        }
    }

    #[test]
    fn preview_cannot_enter_the_exported_pattern() {
        use crate::{
            ChannelId, ChannelMix, ChannelSetup, EngineState, ExportOptions, PatternData,
            STEP_TICKS, SampleBuf, SeqNote, engine_with, export_wav,
        };

        let audio = |value| {
            Arc::new(SampleBuf {
                rate: 48_000.,
                l: vec![value; 1024],
                r: vec![value; 1024],
            })
        };
        let (control, processor) = engine_with(
            EngineConfig {
                sample_rate: 48_000.,
            },
            EngineState {
                channels: vec![ChannelSetup::sampler(
                    ChannelId(1),
                    Some(audio(0.25)),
                    Vec::new(),
                    ChannelMix::default(),
                )],
                pattern: PatternData {
                    length: STEP_TICKS,
                    notes: vec![SeqNote {
                        channel: ChannelId(1),
                        tick: 0,
                        length: STEP_TICKS,
                        key: 60,
                        velocity: 1.,
                        slide: false,
                    }],
                },
                ..EngineState::default()
            },
        );
        let slot = AudioSlot::new(control.live_shared());
        slot.put(processor);
        let temp = tempfile::tempdir().unwrap();
        let exported = |name: &str| {
            let path = temp.path().join(name);
            let report = export_wav(
                control.state().clone(),
                &ExportOptions::default(),
                &path,
                &mut |_| {},
                &AtomicBool::new(false),
            )
            .unwrap();
            assert!(report.peak > 0.);
            std::fs::read(path).unwrap()
        };
        let before = exported("before.wav");
        let id = slot.preview.begin().unwrap();
        assert_eq!(slot.preview.play(id, &audio(-1.)), Ok(true));
        let mut out = [0.; 128];
        slot.process(&mut out, 2);
        assert!(out[126] < 0.);
        assert!(!control.live().playing);
        assert_eq!(exported("during.wav"), before);
        assert!(slot.preview.current(id));
    }

    #[test]
    fn preview_failure_reopen_and_detach_invalidate_every_old_owner() {
        let (_c, slot) = populated_slot();
        let sample = Arc::new(crate::SampleBuf {
            rate: 48_000.,
            l: vec![1.; 1024],
            r: vec![1.; 1024],
        });
        let id = slot.preview.begin().unwrap();
        assert_eq!(slot.preview.play(id, &sample), Ok(true));
        let claim = slot.claim_control();
        let mut out = [1.; 128];
        slot.process(&mut out, 2);
        assert_eq!(out, [0.; 128]);
        drop(claim);
        slot.process(&mut out, 2);
        assert!(slot.preview.current(id));
        slot.stream_failed();
        assert!(!slot.preview.current(id));
        let pending = slot.preview.begin().unwrap();
        let processor = slot.take().unwrap();
        assert_eq!(Arc::strong_count(&sample), 1);
        assert!(slot.preview.begin().is_none());
        slot.put(processor);
        assert!(slot.preview.play(pending, &sample).is_err());
        assert!(!slot.preview.has_work());
    }

    #[test]
    fn busy_callback_returns_silence_without_advancing_processor() {
        let (c, slot) = populated_slot();
        let claim = slot.claim_control();
        let before = c.live().frames;
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let worker = thread::spawn({
            let slot = Arc::clone(&slot);
            move || {
                let mut out = [1.0; 128];
                slot.process(&mut out, 2);
                done_tx.send(out).unwrap();
            }
        });
        // Completion while holding the claim proves the callback does not wait.
        let out = done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("callback must not wait");
        assert!(out.iter().all(|x| *x == 0.0));
        worker.join().unwrap();
        assert_eq!(c.live().frames, before);
        drop(claim);
        let mut out = [0.0; 128];
        slot.process(&mut out, 2);
        assert!(out.iter().any(|x| *x != 0.0));
        assert!(c.live().frames > before);
        drop(slot.take());
    }

    #[test]
    fn rendering_keeps_samples_alive_until_control_replaces_processor() {
        use crate::{ChannelId, ChannelMix, ChannelSetup, EngineState, SampleBuf, engine_with};
        let sample = Arc::new(SampleBuf {
            rate: 48_000.0,
            l: vec![0.5; 480],
            r: vec![0.5; 480],
        });
        let weak = Arc::downgrade(&sample);
        let (c, p) = engine_with(
            EngineConfig {
                sample_rate: 48_000.0,
            },
            EngineState {
                channels: vec![ChannelSetup::sampler(
                    ChannelId(1),
                    Some(sample),
                    Vec::new(),
                    ChannelMix::default(),
                )],
                ..EngineState::default()
            },
        );
        let slot = AudioSlot::new(c.live_shared());
        slot.put(p);
        drop(c);
        let mut out = [0.0; 128];
        for _ in 0..100 {
            slot.process(&mut out, 2);
        }
        assert!(
            weak.upgrade().is_some(),
            "callback retains the processor's sample"
        );
        let (_new_c, new_p) = engine(EngineConfig {
            sample_rate: 48_000.0,
        });
        slot.put(new_p);
        assert!(
            weak.upgrade().is_none(),
            "replacement on control thread destroys old graph"
        );
        drop(slot.take());
    }

    #[test]
    fn unwind_releases_claim_and_preserves_processor_ownership() {
        let (_c, slot) = populated_slot();
        let result = catch_unwind(AssertUnwindSafe(|| {
            let mut claim = slot.try_claim().unwrap();
            assert!(claim.processor().is_some());
            panic!("forced unwind while borrowing processor");
        }));
        assert!(result.is_err());
        assert!(slot.try_claim().is_some(), "unwind must release exclusion");
        let processor = slot.take().expect("unwind did not lose processor");
        let mut out = [1.0; 128];
        slot.process(&mut out, 2);
        assert!(out.iter().all(|x| *x == 0.0));
        slot.put(processor);
        slot.process(&mut out, 2);
        assert!(out.iter().any(|x| *x != 0.0));
        drop(slot.take());
    }

    #[test]
    fn control_handoff_waits_for_callback_claim_and_reclaims_on_control_thread() {
        let (_c, slot) = populated_slot();
        let claim = slot.try_claim().unwrap();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let worker = thread::spawn({
            let slot = Arc::clone(&slot);
            move || {
                started_tx.send(()).unwrap();
                let p = slot.take().expect("one owner");
                done_tx.send(()).unwrap();
                // Repeated take/put races with callbacks; processor stays owned throughout.
                slot.put(p);
                for _ in 0..1000 {
                    let p = slot.take().expect("ownership retained");
                    slot.put(p);
                }
                slot.take().unwrap()
            }
        });
        started_rx.recv().unwrap();
        assert!(done_rx.recv_timeout(Duration::from_millis(20)).is_err());
        drop(claim);
        done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let mut out = [0.0; 128];
        for _ in 0..1000 {
            slot.process(&mut out, 2);
            assert!(out.iter().all(|x| x.is_finite()));
        }
        let mut processor = worker.join().unwrap();
        assert!(slot.take().is_none());
        slot.process(&mut out, 2);
        assert!(out.iter().all(|x| *x == 0.0));
        processor.process(&mut out, 2);
        assert!(out.iter().any(|x| *x != 0.0));
        // Final processor destruction happens here, after the callback has finished.
        drop(processor);
    }

    #[cfg(all(target_os = "macos", not(loom)))]
    #[test]
    fn output_workgroup_handoffs_preserve_pcm_and_report_join_failure() {
        use crate::mixer::live::LiveWorkerPool;
        use crate::rt_workers::AudioWorkgroup;
        use crate::rt_workers::workgroup::Membership;
        use crate::{EngineState, build_engine, engine_with};
        use std::sync::atomic::AtomicUsize;

        struct Fake {
            group: AudioWorkgroup,
            failing: AudioWorkgroup,
        }

        impl OutputBackend for Fake {
            fn outputs(&self) -> Vec<OutputInfo> {
                vec![]
            }

            fn open(&mut self, info: &OutputInfo, slot: Arc<AudioSlot>) -> Result<u32, String> {
                let mut out = [1.0; BLOCK * 2];
                slot.process(&mut out, 2);
                assert_eq!(out, [0.0; BLOCK * 2]);
                Ok(info.sample_rate)
            }

            fn output_workgroup(&self, info: &OutputInfo) -> Option<AudioWorkgroup> {
                Some(if info.id == "failing" {
                    self.failing.clone()
                } else {
                    self.group.clone()
                })
            }

            fn close(&mut self) {}
        }

        let config = EngineConfig {
            sample_rate: 48_000.0,
        };
        let state = EngineState {
            mix: crate::controller::reroute_test_pair().0,
            ..EngineState::default()
        };
        let (mut reference_control, mut reference) = engine_with(config, state.clone());
        let (pool, runner) =
            LiveWorkerPool::start_for_test(config.rate(), None, |_, _| {}).unwrap();
        let (mut control, processor) =
            build_engine(config, state, Some(pool), Some(runner)).unwrap();
        let tone = Command::TestTone {
            on: true,
            hz: 370.0,
            gain_db: -12.0,
        };
        control.send(tone).unwrap();
        reference_control.send(tone).unwrap();
        let live = control.live_shared();
        let slot = Arc::new(AudioSlot::new(Arc::clone(&live)));
        let joins = Arc::new(AtomicUsize::new(0));
        let leaves = Arc::new(AtomicUsize::new(0));
        let group = AudioWorkgroup::new(1, {
            let joins = Arc::clone(&joins);
            let leaves = Arc::clone(&leaves);
            move || {
                joins.fetch_add(1, Ordering::Relaxed);
                let leaves = Arc::clone(&leaves);
                Ok(Membership::new(move || {
                    leaves.fetch_add(1, Ordering::Relaxed);
                }))
            }
        });
        let failing = AudioWorkgroup::new(1, || Err(std::io::Error::other("fake join failure")));
        let mut state = State {
            backend: Box::new(Fake { group, failing }),
            controller: Arc::new(Mutex::new(control)),
            monitor: OutputMonitor::new(OutputChoice::SystemDefault, false),
            processor: Some(processor),
            open: None,
            target: None,
            retry: Retry::default(),
            owed: false,
            reported: HashSet::new(),
        };

        let mut actual = [0.0; BLOCK * 2];
        let mut expected = [0.0; BLOCK * 2];
        for (id, rate, failures) in [
            ("first", 48_000, 0),
            ("failing", 48_000, 1),
            ("second", 48_000, 0),
            ("different-rate", 44_100, 0),
        ] {
            let target = OutputInfo {
                id: id.into(),
                name: id.into(),
                kind: super::super::OutputKind::Headphones,
                is_default: true,
                sample_rate: rate,
            };
            if reference_control.sample_rate() != rate as f32 {
                assert!(reference_control.reconfigure(
                    &mut reference,
                    EngineConfig {
                        sample_rate: rate as f32
                    },
                ));
            }
            state.open_stream(&target, &slot, None).unwrap();
            let start = Instant::now();
            loop {
                reference.process(&mut expected, 2);
                rtsan_standalone::realtime_enter();
                slot.process(&mut actual, 2);
                rtsan_standalone::realtime_exit();
                assert_eq!(actual.map(f32::to_bits), expected.map(f32::to_bits));
                assert_eq!(live.snapshot().faults, 0);
                let status = live.worker_workgroup();
                assert!(status.selected);
                if !status.pending {
                    assert_eq!(status.active_workers, 1);
                    assert_eq!(status.joined_workers, 1 - failures);
                    assert_eq!(status.join_failures, failures);
                    break;
                }
                assert!(start.elapsed() < Duration::from_secs(5));
                thread::sleep(Duration::from_millis(1));
            }
            if rate == 44_100 {
                assert_eq!(lock(&state.controller).sample_rate(), 44_100.0);
                assert_eq!(joins.load(Ordering::Acquire), 3);
                assert_eq!(leaves.load(Ordering::Acquire), 2);
            }
            state.close(&slot);
        }
        // The controller and processor still exist. The last leave comes from closing
        // the stream rather than destroying the pool.
        let start = Instant::now();
        while leaves.load(Ordering::Acquire) != 3 {
            assert!(start.elapsed() < Duration::from_secs(5));
            thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(joins.load(Ordering::Acquire), 3);
    }

    #[test]
    fn a_failed_rate_rebuild_keeps_the_processor_out_of_the_stream() {
        struct At44100;
        impl OutputBackend for At44100 {
            fn outputs(&self) -> Vec<OutputInfo> {
                vec![]
            }
            fn open(&mut self, _: &OutputInfo, slot: Arc<AudioSlot>) -> Result<u32, String> {
                // Starting a callback before admission must remain silent too.
                let mut out = [1.0; BLOCK * 2];
                slot.process(&mut out, 2);
                assert!(out.iter().all(|x| *x == 0.0));
                Ok(44_100)
            }
            fn close(&mut self) {}
        }
        let (mut c, mut p) = engine(EngineConfig {
            sample_rate: 48_000.0,
        });
        c.send(Command::TestTone {
            on: true,
            hz: 440.0,
            gain_db: -12.0,
        })
        .unwrap();
        p.process(&mut [0.0; BLOCK * 2], 2);
        c.fail_replays(1);
        let slot = Arc::new(AudioSlot::new(c.live_shared()));
        let controller = Arc::new(Mutex::new(c));
        let mut state = State {
            backend: Box::new(At44100),
            controller: Arc::clone(&controller),
            monitor: OutputMonitor::new(OutputChoice::SystemDefault, false),
            processor: Some(p),
            open: None,
            target: None,
            retry: Retry::default(),
            owed: false,
            reported: HashSet::new(),
        };
        let target = OutputInfo {
            id: "fake-output".into(),
            name: "Fake output".into(),
            kind: super::super::OutputKind::Headphones,
            is_default: true,
            sample_rate: 44_100,
        };
        assert!(state.open_stream(&target, &slot, None).is_err());
        assert!(state.processor.is_some());
        assert!(slot.claim_control().processor().is_none());
        assert_eq!(lock(&controller).sample_rate(), 48_000.0);
        let mut out = [1.0; BLOCK * 2];
        slot.process(&mut out, 2);
        assert!(out.iter().all(|x| *x == 0.0));

        // The failed construction left both the processor and tone available for retry.
        assert_eq!(
            state.open_stream(&target, &slot, None).unwrap().sample_rate,
            44_100
        );
        assert_eq!(lock(&controller).sample_rate(), 44_100.0);
        assert!(state.processor.is_none());
        slot.process(&mut out, 2);
        assert!(out.iter().any(|x| *x != 0.0));
    }

    #[test]
    fn stream_open_rejects_insert_rate_and_keeps_the_processor() {
        struct At16000;
        impl OutputBackend for At16000 {
            fn outputs(&self) -> Vec<OutputInfo> {
                vec![]
            }
            fn open(&mut self, _: &OutputInfo, slot: Arc<AudioSlot>) -> Result<u32, String> {
                let mut out = [1.0; BLOCK * 2];
                slot.process(&mut out, 2);
                assert!(out.iter().all(|&sample| sample == 0.0));
                Ok(16_000)
            }
            fn close(&mut self) {}
        }

        let (mut c, p) = crate::engine_with(
            EngineConfig {
                sample_rate: 48_000.0,
            },
            crate::EngineState {
                mix: crate::controller::restricted_rate_test_mix(),
                ..crate::EngineState::default()
            },
        );
        c.send(Command::TestTone {
            on: true,
            hz: 440.0,
            gain_db: -12.0,
        })
        .unwrap();
        let before = c.state().clone();
        let live_before = c.live();
        let slot = Arc::new(AudioSlot::new(c.live_shared()));
        let controller = Arc::new(Mutex::new(c));
        let mut state = State {
            backend: Box::new(At16000),
            controller: Arc::clone(&controller),
            monitor: OutputMonitor::new(OutputChoice::SystemDefault, false),
            processor: Some(p),
            open: None,
            target: None,
            retry: Retry::default(),
            owed: false,
            reported: HashSet::new(),
        };
        let target = OutputInfo {
            id: "fake-headset".into(),
            name: "Fake headset".into(),
            kind: super::super::OutputKind::Headphones,
            is_default: true,
            sample_rate: 48_000,
        };
        let mut events = vec![];
        state.try_open(&target, &slot, &mut events, None);
        assert_eq!(
            events,
            [OutputEvent::OpenFailed {
                output: target,
                error: "Mixer insert bitcrusher (22050–192000 Hz) cannot run at 16000 Hz".into(),
            }]
        );
        assert!(state.open.is_none());
        assert!(slot.claim_control().processor().is_none());
        let mut c = lock(&controller);
        assert!(c.check_health().is_empty());
        assert_eq!(c.sample_rate(), 48_000.0);
        assert_eq!(c.state(), &before);
        assert_eq!(c.live(), live_before);

        let mut out = [0.0; BLOCK * 2];
        state.processor.as_mut().unwrap().process(&mut out, 2);
        assert!(out.iter().any(|&sample| sample != 0.0));
        assert_eq!(c.live().faults, 0);
    }

    #[test]
    fn refused_output_switch_reclaims_insert_removal_without_callback() {
        use crate::mixer::{InsertDevice, InsertId, MixSetup, describe_builtin_insert};
        use crate::{ControlError, EngineState, engine_with};

        struct Endpoints([OutputInfo; 2]);
        impl OutputBackend for Endpoints {
            fn outputs(&self) -> Vec<OutputInfo> {
                self.0.to_vec()
            }

            fn open(&mut self, info: &OutputInfo, _: Arc<AudioSlot>) -> Result<u32, String> {
                Ok(info.sample_rate)
            }

            fn close(&mut self) {}
        }

        let endpoint = |id: &str, sample_rate| OutputInfo {
            id: id.into(),
            name: id.into(),
            kind: super::super::OutputKind::Headphones,
            is_default: id == "old",
            sample_rate,
        };
        let old = endpoint("old", 48_000);
        let new = endpoint("new", 16_000);
        let kept = crate::controller::restricted_rate_test_mix();
        let MixSetup::Routed(mut original) = kept.clone() else {
            unreachable!()
        };
        let delay = InsertId(2);
        original.mixer.tracks[0]
            .inserts
            .push(describe_builtin_insert(delay, "delay").unwrap());
        original.devices.push(InsertDevice {
            insert: delay,
            kind: "delay".into(),
            seed: 0,
            params: vec![],
        });

        for active in [false, true] {
            let (c, p) = engine_with(
                EngineConfig {
                    sample_rate: 48_000.0,
                },
                EngineState {
                    mix: MixSetup::Routed(original.clone()),
                    ..EngineState::default()
                },
            );
            let slot = Arc::new(AudioSlot::new(c.live_shared()));
            let controller = Arc::new(Mutex::new(c));
            let shared = Shared {
                state: Mutex::new(State {
                    backend: Box::new(Endpoints([old.clone(), new.clone()])),
                    controller: Arc::clone(&controller),
                    monitor: OutputMonitor::new(OutputChoice::SystemDefault, true),
                    processor: Some(p),
                    open: None,
                    target: None,
                    retry: Retry::default(),
                    owed: false,
                    reported: HashSet::new(),
                }),
                seen: Mutex::default(),
                requested: Mutex::new(None),
                guard: AtomicBool::new(true),
                pending: Mutex::default(),
                on_event: Mutex::new(Box::new(|_| {})),
                delivering: Mutex::new(None),
                slot,
                quit: AtomicBool::new(false),
            };
            let mut state = lock(&shared.state);
            assert_eq!(state.look(&shared), [OutputEvent::Opened(old.clone())]);
            assert_eq!(lock(&controller).set_mix(kept.clone()), Ok(1));
            if active {
                shared.slot.process(&mut [0.0; BLOCK * 2], 2);
            }
            assert_eq!(
                lock(&controller).set_mix(MixSetup::LegacyDirect),
                Err(ControlError::Busy)
            );
            let frames = lock(&controller).live().frames;

            *lock(&shared.requested) = Some(OutputChoice::Device(new.id.clone()));
            assert!(
                matches!(&state.look(&shared)[..], [OutputEvent::OpenFailed { output, error }]
                    if output == &new && error.contains("bitcrusher") && error.contains("16000"))
            );
            assert!(state.open.is_none());
            assert!(shared.slot.claim_control().processor().is_none());
            {
                let mut c = lock(&controller);
                assert_eq!(c.live().frames, frames);
                assert_eq!((c.mix_revision(), &c.state().mix), (1, &kept));
                assert_eq!(c.set_mix(MixSetup::LegacyDirect), Ok(2), "active={active}");
            }

            state.retry.backoff.not_before = None;
            assert_eq!(state.look(&shared), [OutputEvent::Opened(new.clone())]);
            assert_eq!(lock(&controller).sample_rate(), 16_000.0);
        }
    }

    #[derive(Debug, Default, PartialEq, Eq)]
    struct DeviceCalls {
        opens: Vec<String>,
        closes: usize,
    }

    struct MemoryRetryFixture {
        shared: Shared,
        controller: Arc<Mutex<Controller>>,
        calls: Arc<Mutex<DeviceCalls>>,
        old: OutputInfo,
        new: OutputInfo,
        alternate: OutputInfo,
        old_endpoint: Arc<Mutex<(OutputInfo, bool)>>,
        old_actual_rate: Arc<Mutex<Option<u32>>>,
        new_rates: Arc<Mutex<(u32, u32)>>,
    }

    impl MemoryRetryFixture {
        fn new(limit: u64) -> Self {
            struct FakeOutputs {
                devices: Vec<OutputInfo>,
                calls: Arc<Mutex<DeviceCalls>>,
                old_endpoint: Arc<Mutex<(OutputInfo, bool)>>,
                old_actual_rate: Arc<Mutex<Option<u32>>>,
                new_rates: Arc<Mutex<(u32, u32)>>,
            }
            impl OutputBackend for FakeOutputs {
                fn outputs(&self) -> Vec<OutputInfo> {
                    let mut devices = self.devices.clone();
                    let new = devices.iter_mut().find(|info| info.id == "new").unwrap();
                    new.sample_rate = lock(&self.new_rates).0;
                    devices.push(lock(&self.old_endpoint).0.clone());
                    devices
                }

                fn open(&mut self, info: &OutputInfo, slot: Arc<AudioSlot>) -> Result<u32, String> {
                    lock(&self.calls).opens.push(info.id.clone());
                    if info.id == "old" && lock(&self.old_endpoint).1 {
                        return Err("the restored endpoint is busy".into());
                    }
                    if info.id == "old"
                        && let Some(rate) = *lock(&self.old_actual_rate)
                    {
                        assert!(
                            slot.claim_control().processor().is_none(),
                            "new-rate device must start with the processor parked"
                        );
                        return Ok(rate);
                    }
                    Ok(if info.id == "new" {
                        lock(&self.new_rates).1
                    } else {
                        info.sample_rate
                    })
                }

                fn close(&mut self) {
                    lock(&self.calls).closes += 1;
                }
            }

            let device = |id: &str, sample_rate| OutputInfo {
                id: id.into(),
                name: id.into(),
                kind: super::super::OutputKind::Headphones,
                is_default: id == "old",
                sample_rate,
            };
            let (old, new) = (device("old", 48_000), device("new", 96_000));
            let alternate = device("alternate", 48_000);
            let old_endpoint = Arc::new(Mutex::new((old.clone(), false)));
            let old_actual_rate = Arc::new(Mutex::new(None));
            let new_rates = Arc::new(Mutex::new((new.sample_rate, 384_000)));
            let mut mix = crate::controller::restricted_rate_test_mix();
            let crate::mixer::MixSetup::Routed(ref mut routed) = mix else {
                unreachable!()
            };
            routed.devices[0].kind = "delay".into();
            routed.devices[0].params.clear();
            routed.mixer.tracks[0].inserts[0].memory_bytes = 0;
            let (mut c, p) = crate::engine_with(
                EngineConfig {
                    sample_rate: 48_000.0,
                },
                crate::EngineState {
                    mix,
                    ..crate::EngineState::default()
                },
            );
            c.set_mixer_memory_limit(limit);
            c.send(Command::TestTone {
                on: true,
                hz: 440.0,
                gain_db: -12.0,
            })
            .unwrap();
            let slot = Arc::new(AudioSlot::new(c.live_shared()));
            let controller = Arc::new(Mutex::new(c));
            let calls = Arc::new(Mutex::new(DeviceCalls::default()));
            let shared = Shared {
                state: Mutex::new(State {
                    backend: Box::new(FakeOutputs {
                        devices: vec![new.clone(), alternate.clone()],
                        calls: Arc::clone(&calls),
                        old_endpoint: Arc::clone(&old_endpoint),
                        old_actual_rate: Arc::clone(&old_actual_rate),
                        new_rates: Arc::clone(&new_rates),
                    }),
                    controller: Arc::clone(&controller),
                    monitor: OutputMonitor::new(OutputChoice::SystemDefault, true),
                    processor: Some(p),
                    open: None,
                    target: None,
                    retry: Retry::default(),
                    owed: false,
                    reported: HashSet::new(),
                }),
                seen: Mutex::default(),
                requested: Mutex::new(None),
                guard: AtomicBool::new(true),
                pending: Mutex::default(),
                on_event: Mutex::new(Box::new(|_| {})),
                delivering: Mutex::default(),
                slot,
                quit: AtomicBool::new(false),
            };
            Self {
                shared,
                controller,
                calls,
                old,
                new,
                alternate,
                old_endpoint,
                old_actual_rate,
                new_rates,
            }
        }

        fn poll(&self) -> Vec<OutputEvent> {
            lock(&self.shared.state).look(&self.shared)
        }

        fn retry_due(&self) -> Vec<OutputEvent> {
            let mut state = lock(&self.shared.state);
            state.retry.backoff.not_before = None;
            state.look(&self.shared)
        }

        fn select(&self, info: &OutputInfo) -> Vec<OutputEvent> {
            *lock(&self.shared.requested) = Some(OutputChoice::Device(info.id.clone()));
            self.poll()
        }

        fn assert_calls(&self, opens: &[&str], closes: usize) {
            let calls = lock(&self.calls);
            assert_eq!(calls.opens, opens, "device opens");
            assert_eq!(calls.closes, closes, "device closes");
        }

        fn assert_refused_and_restored(&self, events: &[OutputEvent]) {
            assert!(
                matches!(events, [OutputEvent::OpenFailed { output, error }]
                    if output == &self.new && error.contains("memory is busy")
                        && error.contains("delay") && error.contains("384000")),
                "{events:?}"
            );
            assert_eq!(lock(&self.shared.seen).current.as_ref(), Some(&self.old));
            assert_eq!(lock(&self.controller).sample_rate(), 48_000.0);
        }

        fn assert_switch(&self, events: Vec<OutputEvent>) {
            let actual = OutputInfo {
                sample_rate: 384_000,
                ..self.new.clone()
            };
            assert_eq!(
                events,
                [OutputEvent::Switched {
                    from: self.old.clone(),
                    to: actual.clone()
                }]
            );
            assert_eq!(lock(&self.shared.seen).current.as_ref(), Some(&actual));
            assert_eq!(lock(&self.controller).sample_rate(), 384_000.0);
        }
    }

    #[test]
    fn sampler_preview_survives_a_refused_switch_back_to_the_old_output() {
        use crate::{ChannelId, ChannelSetup, SampleBuf, SamplerPreview, mixer::*};

        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        let id = ChannelId(1);
        let token = {
            let mut c = lock(&f.controller);
            let mut state = c.state().clone();
            let MixSetup::Routed(mix) = &mut state.mix else {
                unreachable!()
            };
            mix.mixer.sources.push(Source {
                id: SourceId::Channel(1),
                destination: MASTER,
            });
            let sample = Arc::new(SampleBuf {
                rate: 48000.,
                l: vec![0.25; 1024],
                r: vec![0.25; 1024],
            });
            state.channels.push(ChannelSetup::sampler(
                id,
                Some(sample),
                vec![],
                Default::default(),
            ));
            c.load_state(state).unwrap();
            let instance = c.channel_instance(id).unwrap();
            c.begin_sampler_preview(id, instance, SamplerPreview::Original, true)
                .unwrap()
        };
        let mut out = [0.; BLOCK * 2];
        f.shared.slot.process(&mut out, 2);
        let position = || lock(&f.controller).sampler_preview_position(token);
        assert_eq!(position(), Some(0.0625));
        f.assert_refused_and_restored(&f.select(&f.new));
        f.shared.slot.process(&mut out, 2);
        assert_eq!(position(), Some(0.125));
    }

    #[test]
    fn stable_mixer_memory_refusal_does_not_interrupt_the_restored_output() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        let original_mix = lock(&f.controller).state().mix.clone();
        f.assert_refused_and_restored(&f.select(&f.new));
        f.assert_calls(&["old", "new", "old"], 3);
        {
            let c = lock(&f.controller);
            assert_eq!(c.mix_revision(), 0);
            assert_eq!(c.state().mix, original_mix);
        }
        let before = lock(&f.controller).live().frames;
        let mut pcm = [0.0; BLOCK * 2];
        f.shared.slot.process(&mut pcm, 2);
        assert!(pcm.iter().any(|&sample| sample != 0.0));
        assert!(lock(&f.controller).live().frames > before);
        for _ in 0..3 {
            assert!(f.retry_due().is_empty());
            f.assert_calls(&["old", "new", "old"], 3);
            assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.old));
        }

        assert!(f.select(&f.old).is_empty());
        f.assert_calls(&["old", "new", "old"], 3);
        f.assert_refused_and_restored(&f.select(&f.new));
        f.assert_calls(&["old", "new", "old", "new", "old"], 5);

        assert_eq!(
            lock(&f.controller).set_mix(crate::mixer::MixSetup::LegacyDirect),
            Ok(1)
        );
        f.assert_switch(f.retry_due());
        f.assert_calls(&["old", "new", "old", "new", "old", "new"], 6);
    }

    #[test]
    fn a_healthy_restored_output_keeps_playing_during_an_inventory_gap() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));

        {
            let mut endpoint = lock(&f.old_endpoint);
            endpoint.0.id = "unrelated".into();
            endpoint.1 = true;
        }
        for _ in 0..2 {
            assert!(f.retry_due().is_empty());
            let seen = lock(&f.shared.seen);
            assert!(seen.devices.iter().all(|device| device.id != f.old.id));
            assert_eq!(seen.current.as_ref(), Some(&f.old));
            drop(seen);
            f.assert_calls(&["old", "new", "old"], 3);
            let mut pcm = [0.0; BLOCK * 2];
            f.shared.slot.process(&mut pcm, 2);
            assert!(pcm.iter().any(|&sample| sample != 0.0));
        }

        *lock(&f.old_endpoint) = (f.old.clone(), false);
        assert!(f.retry_due().is_empty());
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.old));
        f.assert_calls(&["old", "new", "old"], 3);
    }

    #[test]
    fn an_automatic_retry_waits_for_the_healthy_restore_to_be_listed() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));

        {
            let mut endpoint = lock(&f.old_endpoint);
            endpoint.0.id = "unrelated".into();
            endpoint.1 = true;
        }
        let admitted = OutputInfo {
            sample_rate: 44_100,
            ..f.new.clone()
        };
        *lock(&f.new_rates) = (admitted.sample_rate, admitted.sample_rate);
        assert!(f.retry_due().is_empty());
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.old));
        f.assert_calls(&["old", "new", "old"], 3);

        *lock(&f.old_endpoint) = (f.old.clone(), false);
        assert_eq!(
            f.retry_due(),
            [OutputEvent::Switched {
                from: f.old.clone(),
                to: admitted.clone(),
            }]
        );
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&admitted));
        f.assert_calls(&["old", "new", "old", "new"], 4);
    }

    #[test]
    fn a_failed_restored_stream_reopens_while_the_target_still_refuses_memory() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        let original_mix = lock(&f.controller).state().mix.clone();
        f.assert_refused_and_restored(&f.select(&f.new));
        f.assert_calls(&["old", "new", "old"], 3);

        lock(&f.shared.state).open.as_mut().unwrap().since -= STABLE;
        f.shared.slot.stream_failed();
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.old));
        assert!(f.retry_due().is_empty());
        f.assert_calls(&["old", "new", "old", "old"], 4);

        let before = lock(&f.controller).live().frames;
        let mut pcm = [0.0; BLOCK * 2];
        f.shared.slot.process(&mut pcm, 2);
        assert!(pcm.iter().any(|&sample| sample != 0.0));
        let mut c = lock(&f.controller);
        assert!(c.live().frames > before);
        assert_eq!(c.sample_rate(), 48_000.0);
        assert_eq!(c.mix_revision(), 0);
        assert_eq!(c.state().mix, original_mix);
        assert_eq!(c.set_mix(crate::mixer::MixSetup::LegacyDirect), Ok(1));
        drop(c);

        f.assert_switch(f.retry_due());
        f.assert_calls(&["old", "new", "old", "old", "new"], 5);

        // The selected stream starts its own failure episode after it takes over.
        let selected = OutputInfo {
            sample_rate: 384_000,
            ..f.new.clone()
        };
        f.shared.slot.stream_failed();
        assert_eq!(f.poll(), [OutputEvent::Opened(selected)]);
        f.assert_calls(&["old", "new", "old", "old", "new", "new"], 7);
    }

    #[test]
    fn a_new_memory_refusal_still_recovers_the_failed_restored_stream() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));

        // A changed listing gives the requested route another admission attempt.
        *lock(&f.new_rates) = (192_000, 384_000);
        f.shared.slot.stream_failed();
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.old));
        assert!(f.retry_due().is_empty());
        f.assert_calls(&["old", "new", "old", "new", "old"], 6);
    }

    #[test]
    fn reselecting_a_refused_output_recovers_the_failed_restored_stream() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));

        f.shared.slot.stream_failed();
        let notices = f.select(&f.new);
        assert!(
            matches!(&notices[..], [OutputEvent::OpenFailed { output, .. }, OutputEvent::Opened(restored)]
                if output == &f.new && restored == &f.old),
            "{notices:?}"
        );
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.old));
        f.assert_calls(&["old", "new", "old", "new", "old"], 6);

        let before = Instant::now();
        f.shared.slot.stream_failed();
        assert!(
            f.poll().is_empty(),
            "reselect must not restart the failure streak"
        );
        let after = Instant::now();
        let deadline = lock(&f.shared.state).retry.backoff.not_before.unwrap();
        assert!(
            (before + RETRY_FIRST..=after + RETRY_FIRST).contains(&deadline),
            "expected the restored stream's first backoff"
        );
        assert!(lock(&f.shared.seen).current.is_none());
        f.assert_calls(&["old", "new", "old", "new", "old"], 7);

        // Keep the deadline in the future even if the test thread is descheduled.
        let held_deadline = after + STABLE;
        lock(&f.shared.state).retry.backoff.not_before = Some(held_deadline);
        let notices = f.select(&f.new);
        assert!(
            matches!(&notices[..], [OutputEvent::OpenFailed { output, .. }] if output == &f.new),
            "{notices:?}"
        );
        assert_eq!(
            lock(&f.shared.state).retry.backoff.not_before,
            Some(held_deadline)
        );
        assert!(lock(&f.shared.seen).current.is_none());
        f.assert_calls(&["old", "new", "old", "new", "old", "new"], 9);

        assert!(f.retry_due().is_empty());
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.old));
        f.assert_calls(&["old", "new", "old", "new", "old", "new", "old"], 9);

        let before = Instant::now();
        f.shared.slot.stream_failed();
        assert!(f.poll().is_empty());
        let after = Instant::now();
        let deadline = lock(&f.shared.state).retry.backoff.not_before.unwrap();
        let wait = 2 * RETRY_FIRST;
        assert!((before + wait..=after + wait).contains(&deadline));
        lock(&f.shared.state).retry.backoff.not_before = Some(after + STABLE);

        *lock(&f.new_rates) = (96_000, 96_000);
        assert_eq!(f.select(&f.new), [OutputEvent::Opened(f.new.clone())]);
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.new));
        assert!(lock(&f.shared.state).retry.failed_restore.is_none());
        f.assert_calls(
            &["old", "new", "old", "new", "old", "new", "old", "new"],
            11,
        );
    }

    #[test]
    fn a_successful_reselect_discards_the_failed_restored_stream() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));

        *lock(&f.new_rates) = (96_000, 96_000);
        f.shared.slot.stream_failed();
        assert_eq!(f.select(&f.new), [OutputEvent::Opened(f.new.clone())]);
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.new));
        assert!(lock(&f.shared.state).retry.failed_restore.is_none());
        f.assert_calls(&["old", "new", "old", "new"], 5);
    }

    #[test]
    fn a_restored_stream_that_cannot_reopen_retries_with_backoff() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));

        lock(&f.old_endpoint).1 = true;
        f.shared.slot.stream_failed();
        assert_eq!(
            f.poll(),
            [OutputEvent::OpenFailed {
                output: f.old.clone(),
                error: "the restored endpoint is busy".into(),
            }]
        );
        assert!(lock(&f.shared.seen).current.is_none());
        assert!(f.poll().is_empty());
        f.assert_calls(&["old", "new", "old", "old"], 5);

        lock(&f.old_endpoint).1 = false;
        assert_eq!(f.retry_due(), [OutputEvent::Opened(f.old.clone())]);
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.old));
        f.assert_calls(&["old", "new", "old", "old", "old"], 5);
    }

    #[test]
    fn a_refused_reselect_keeps_the_restored_streams_recovery_notice() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));
        f.shared.slot.stream_failed();
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);

        f.shared.slot.stream_failed();
        assert!(f.poll().is_empty());
        lock(&f.old_endpoint).1 = true;
        assert_eq!(
            f.retry_due(),
            [OutputEvent::OpenFailed {
                output: f.old.clone(),
                error: "the restored endpoint is busy".into(),
            }]
        );
        lock(&f.shared.state).retry.backoff.not_before = Some(Instant::now() + STABLE);
        let notices = f.select(&f.new);
        assert!(
            matches!(&notices[..], [OutputEvent::OpenFailed { output, .. }] if output == &f.new),
            "{notices:?}"
        );
        assert!(lock(&f.shared.seen).current.is_none());

        lock(&f.old_endpoint).1 = false;
        assert_eq!(f.retry_due(), [OutputEvent::Opened(f.old.clone())]);
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.old));
        f.assert_calls(&["old", "new", "old", "old", "old", "new", "old"], 8);

        f.shared.slot.stream_failed();
        assert!(f.poll().is_empty());
        assert!(f.retry_due().is_empty(), "the recovery notice is sent once");
    }

    #[test]
    fn a_flapping_restored_stream_reopens_quietly_with_growing_backoff() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));
        f.shared.slot.stream_failed();
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        let mut opens = vec!["old", "new", "old", "old"];

        for (closes, wait) in [(5, RETRY_FIRST), (6, 2 * RETRY_FIRST)] {
            let before = Instant::now();
            f.shared.slot.stream_failed();
            assert!(f.poll().is_empty());
            let after = Instant::now();
            let deadline = lock(&f.shared.state).retry.backoff.not_before.unwrap();
            assert!(
                (before + wait..=after + wait).contains(&deadline),
                "expected a {wait:?} retry delay"
            );
            assert!(lock(&f.shared.seen).current.is_none());
            f.assert_calls(&opens, closes);

            assert!(f.retry_due().is_empty(), "repeated reopening must be quiet");
            assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.old));
            opens.push("old");
            f.assert_calls(&opens, closes);
        }
    }

    #[test]
    fn a_failed_restored_output_reopens_when_it_returns_to_the_listing() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));

        lock(&f.old_endpoint).0.id = "unrelated".into();
        f.shared.slot.stream_failed();
        let departure = f.poll();
        assert!(lock(&f.shared.seen).current.is_none());
        lock(&f.shared.state)
            .retry
            .failed_restore
            .as_mut()
            .unwrap()
            .target_probe
            .as_mut()
            .unwrap()
            .not_before = Some(Instant::now() + STABLE);
        assert!(f.retry_due().is_empty());

        lock(&f.old_endpoint).0 = f.old.clone();
        assert_eq!(f.retry_due(), [OutputEvent::Opened(f.old.clone())]);
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.old));
        assert!(
            matches!(&departure[..], [OutputEvent::OpenFailed { output, .. }] if output == &f.old),
            "{departure:?}"
        );
        f.assert_calls(&["old", "new", "old", "old"], 4);
    }

    #[test]
    fn the_selected_output_can_be_probed_while_the_restored_device_is_missing() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));
        lock(&f.old_endpoint).0.id = "unrelated".into();
        f.shared.slot.stream_failed();
        assert!(
            matches!(&f.poll()[..], [OutputEvent::OpenFailed { output, .. }] if output == &f.old)
        );
        let held_restore = Instant::now() + STABLE;
        {
            let mut state = lock(&f.shared.state);
            state.retry.backoff.not_before = Some(held_restore);
            let probe = state
                .retry
                .failed_restore
                .as_mut()
                .unwrap()
                .target_probe
                .as_mut()
                .unwrap();
            probe.not_before = None;
        }
        assert!(f.poll().is_empty(), "a renewed refusal stays quiet");
        f.assert_calls(&["old", "new", "old", "new"], 6);
        {
            let mut state = lock(&f.shared.state);
            assert_eq!(state.retry.backoff.not_before, Some(held_restore));
            let probe = state
                .retry
                .failed_restore
                .as_mut()
                .unwrap()
                .target_probe
                .as_mut()
                .unwrap();
            assert_eq!(probe.failures, 2);
            probe.not_before = None;
        }

        // The advertised rate is unchanged, so the probe has to negotiate it again.
        lock(&f.new_rates).1 = 96_000;
        assert_eq!(f.poll(), [OutputEvent::Opened(f.new.clone())]);
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.new));
        assert!(lock(&f.shared.state).retry.failed_restore.is_none());
        f.assert_calls(&["old", "new", "old", "new", "new"], 7);
    }

    #[test]
    fn a_target_admitted_while_the_restored_output_is_missing_starts_a_fresh_streak() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));

        lock(&f.old_endpoint).0.id = "unrelated".into();
        *lock(&f.new_rates) = (96_000, 96_000);
        f.shared.slot.stream_failed();
        assert_eq!(f.select(&f.new), [OutputEvent::Opened(f.new.clone())]);

        f.shared.slot.stream_failed();
        assert_eq!(f.poll(), [OutputEvent::Opened(f.new.clone())]);
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.new));
        f.assert_calls(&["old", "new", "old", "new", "new"], 7);
    }

    #[test]
    fn a_non_memory_failure_does_not_inherit_the_discarded_restore_backoff() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));
        f.shared.slot.stream_failed();
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.shared.slot.stream_failed();
        assert!(f.poll().is_empty());
        lock(&f.shared.state).retry.backoff.not_before = Some(Instant::now() + STABLE);

        *lock(&f.new_rates) = (96_000, 1_000_000);
        let before = Instant::now();
        let notices = f.select(&f.new);
        let after = Instant::now();
        assert!(
            matches!(&notices[..], [OutputEvent::OpenFailed { output, error }]
                if output == &f.new && error.contains("unsupported actual output sample rate")),
            "{notices:?}"
        );
        assert!(lock(&f.shared.seen).current.is_none());
        {
            let state = lock(&f.shared.state);
            assert!(state.retry.failed_restore.is_none());
            assert!(
                (before + RETRY_FIRST..=after + RETRY_FIRST)
                    .contains(&state.retry.backoff.not_before.unwrap()),
                "expected the selected device's first backoff"
            );
        }

        *lock(&f.new_rates) = (96_000, 96_000);
        assert_eq!(f.retry_due(), [OutputEvent::Opened(f.new.clone())]);
        f.shared.slot.stream_failed();
        assert_eq!(f.poll(), [OutputEvent::Opened(f.new.clone())]);
    }

    #[test]
    fn the_speaker_guard_checks_a_playing_restored_route() {
        use crate::output::OutputKind;

        for guard in [true, false] {
            let f = MemoryRetryFixture::new(20_000_000);
            f.shared.guard.store(guard, Ordering::Release);
            assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
            f.assert_refused_and_restored(&f.select(&f.new));
            let sample = Arc::new(crate::SampleBuf {
                rate: 48_000.,
                l: vec![0.5; 1024],
                r: vec![0.5; 1024],
            });
            let id = f.shared.slot.preview.begin().unwrap();
            assert_eq!(f.shared.slot.preview.play(id, &sample), Ok(true));
            let mut pcm = [0.0; BLOCK * 2];
            f.shared.slot.process(&mut pcm, 2);
            assert!(pcm.iter().any(|&sample| sample != 0.0));

            let speakers = OutputInfo {
                name: "Restored speakers".into(),
                kind: OutputKind::Speakers,
                ..f.old.clone()
            };
            lock(&f.old_endpoint).0 = OutputInfo {
                sample_rate: 96_000,
                ..speakers.clone()
            };
            let events = f.poll();
            if guard {
                assert_eq!(
                    events,
                    [OutputEvent::GuardStopped {
                        to: speakers.clone(),
                    }]
                );
            } else {
                assert!(events.is_empty());
            }
            assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&speakers));
            assert_eq!(f.shared.slot.preview.current(id), !guard);
            assert_eq!(Arc::strong_count(&sample), if guard { 1 } else { 2 });

            f.shared.slot.process(&mut pcm, 2);
            assert_eq!(
                pcm.iter().any(|&sample| sample != 0.0),
                !guard,
                "guard enabled: {guard}"
            );
            if guard {
                // A deliberate request after the guard is allowed on the active device.
                let next = f.shared.slot.preview.begin().unwrap();
                assert_eq!(f.shared.slot.preview.play(next, &sample), Ok(true));
                f.shared.slot.process(&mut pcm, 2);
                assert!(pcm.iter().any(|&v| v != 0.0));
            }
            assert!(f.retry_due().is_empty());
            f.assert_calls(&["old", "new", "old"], 3);
            assert_eq!(lock(&f.controller).sample_rate(), 48_000.0);
        }
    }

    #[test]
    fn an_explicit_switch_keeps_playing_when_the_restored_route_turns_into_speakers() {
        use crate::output::OutputKind;

        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));
        let mut pcm = [0.0; BLOCK * 2];
        f.shared.slot.process(&mut pcm, 2);
        assert!(pcm.iter().any(|&sample| sample != 0.0));

        let speakers = OutputInfo {
            name: "Restored speakers".into(),
            kind: OutputKind::Speakers,
            ..f.old.clone()
        };
        lock(&f.old_endpoint).0 = OutputInfo {
            sample_rate: 96_000,
            ..speakers.clone()
        };
        assert_eq!(
            f.select(&f.alternate),
            [OutputEvent::Switched {
                from: speakers,
                to: f.alternate.clone(),
            }]
        );
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.alternate));
        f.assert_calls(&["old", "new", "old", "alternate"], 4);
        pcm.fill(0.0);
        f.shared.slot.process(&mut pcm, 2);
        assert!(pcm.iter().any(|&sample| sample != 0.0));
    }

    #[test]
    fn an_admitted_reselect_reports_the_reclassified_departing_route() {
        use crate::output::OutputKind;

        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));

        let speakers = OutputInfo {
            name: "Restored speakers".into(),
            kind: OutputKind::Speakers,
            ..f.old.clone()
        };
        lock(&f.old_endpoint).0 = OutputInfo {
            sample_rate: 96_000,
            ..speakers.clone()
        };
        lock(&f.new_rates).1 = 48_000;
        let admitted = OutputInfo {
            sample_rate: 48_000,
            ..f.new.clone()
        };
        assert_eq!(
            f.select(&f.new),
            [OutputEvent::Switched {
                from: speakers,
                to: admitted.clone(),
            }]
        );
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&admitted));
        f.assert_calls(&["old", "new", "old", "new"], 4);
    }

    #[test]
    fn a_refused_explicit_switch_silences_the_reclassified_restored_route() {
        use crate::output::OutputKind;

        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));
        let mut pcm = [0.0; BLOCK * 2];
        f.shared.slot.process(&mut pcm, 2);
        assert!(pcm.iter().any(|&sample| sample != 0.0));

        let speakers = OutputInfo {
            name: "Restored speakers".into(),
            kind: OutputKind::Speakers,
            ..f.old.clone()
        };
        lock(&f.old_endpoint).0 = OutputInfo {
            sample_rate: 96_000,
            ..speakers.clone()
        };
        let events = f.select(&f.new);
        assert!(
            matches!(&events[..], [OutputEvent::OpenFailed { output, error }, OutputEvent::GuardStopped { to }]
                if output == &f.new && error.contains("memory is busy") && to == &speakers),
            "{events:?}"
        );
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&speakers));
        f.assert_calls(&["old", "new", "old", "new", "old"], 5);
        pcm.fill(1.0);
        f.shared.slot.process(&mut pcm, 2);
        assert!(pcm.iter().all(|&sample| sample == 0.0));
        assert!(f.retry_due().is_empty());
        f.assert_calls(&["old", "new", "old", "new", "old"], 5);
    }

    #[test]
    fn choosing_an_unlisted_output_does_not_override_the_restored_route_guard() {
        use crate::output::OutputKind;

        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));
        let mut pcm = [0.0; BLOCK * 2];
        f.shared.slot.process(&mut pcm, 2);
        assert!(pcm.iter().any(|&sample| sample != 0.0));

        let speakers = OutputInfo {
            kind: OutputKind::Speakers,
            is_default: false,
            ..f.old.clone()
        };
        lock(&f.old_endpoint).0 = speakers.clone();
        lock(&f.new_rates).1 = 48_000;
        *lock(&f.shared.requested) = Some(OutputChoice::Device("unlisted".into()));
        let fallback = OutputInfo {
            sample_rate: 48_000,
            ..f.new.clone()
        };
        assert_eq!(
            f.poll(),
            [
                OutputEvent::Lost { fallback: None },
                OutputEvent::GuardStopped {
                    to: speakers.clone(),
                },
                OutputEvent::Switched {
                    from: speakers,
                    to: fallback.clone(),
                },
            ]
        );
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&fallback));
        pcm.fill(1.0);
        f.shared.slot.process(&mut pcm, 2);
        assert!(pcm.iter().all(|&sample| sample == 0.0));
    }

    #[test]
    fn a_failed_restored_stream_is_admitted_at_its_new_negotiated_rate() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        let original_mix = lock(&f.controller).state().mix.clone();
        f.assert_refused_and_restored(&f.select(&f.new));

        *lock(&f.old_actual_rate) = Some(44_100);
        f.shared.slot.stream_failed();
        let restored = OutputInfo {
            sample_rate: 44_100,
            ..f.old.clone()
        };
        assert_eq!(f.poll(), [OutputEvent::Opened(restored.clone())]);
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&restored));
        {
            let c = lock(&f.controller);
            assert_eq!(c.sample_rate(), 44_100.0);
            assert_eq!(c.mix_revision(), 0);
            assert_eq!(c.state().mix, original_mix);
        }
        assert!(f.shared.slot.claim_control().processor().is_some());
        f.assert_calls(&["old", "new", "old", "old"], 4);

        lock(&f.new_rates).1 = 96_000;
        assert_eq!(
            f.retry_due(),
            [OutputEvent::Switched {
                from: restored,
                to: f.new.clone(),
            }]
        );
        assert_eq!(lock(&f.controller).sample_rate(), 96_000.0);
    }

    #[test]
    fn a_refused_new_restore_rate_keeps_the_old_processor_parked() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        let original_mix = lock(&f.controller).state().mix.clone();
        f.assert_refused_and_restored(&f.select(&f.new));

        *lock(&f.old_actual_rate) = Some(384_000);
        f.shared.slot.stream_failed();
        let notices = f.poll();
        assert!(
            matches!(&notices[..], [OutputEvent::OpenFailed { output, error }]
                if output.id == f.old.id && error.contains("mixer memory is busy")),
            "{notices:?}"
        );
        assert!(lock(&f.shared.seen).current.is_none());
        assert!(f.shared.slot.claim_control().processor().is_none());
        assert!(lock(&f.shared.state).processor.is_some());
        {
            let c = lock(&f.controller);
            assert_eq!(c.sample_rate(), 48_000.0);
            assert_eq!(c.mix_revision(), 0);
            assert_eq!(c.state().mix, original_mix);
        }
        let mut pcm = [1.0; BLOCK * 2];
        f.shared.slot.process(&mut pcm, 2);
        assert!(pcm.iter().all(|&sample| sample == 0.0));
        lock(&f.shared.state).retry.backoff.not_before = Some(Instant::now() + STABLE);
        assert!(f.poll().is_empty());
        f.assert_calls(&["old", "new", "old", "old"], 5);

        *lock(&f.old_actual_rate) = Some(44_100);
        let restored = OutputInfo {
            sample_rate: 44_100,
            ..f.old.clone()
        };
        assert_eq!(f.retry_due(), [OutputEvent::Opened(restored.clone())]);
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&restored));
        assert_eq!(lock(&f.controller).sample_rate(), 44_100.0);
    }

    #[test]
    fn the_speaker_guard_reports_the_admitted_rate_after_a_restore_rate_change() {
        use crate::output::OutputKind;

        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));
        let mut pcm = [0.0; BLOCK * 2];
        f.shared.slot.process(&mut pcm, 2);
        assert!(pcm.iter().any(|&sample| sample != 0.0));

        lock(&f.old_endpoint).0.kind = OutputKind::Speakers;
        *lock(&f.old_actual_rate) = Some(44_100);
        f.shared.slot.stream_failed();
        let restored = OutputInfo {
            kind: OutputKind::Speakers,
            sample_rate: 44_100,
            ..f.old.clone()
        };
        assert_eq!(
            f.poll(),
            [
                OutputEvent::GuardStopped {
                    to: restored.clone(),
                },
                OutputEvent::Opened(restored.clone()),
            ]
        );
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&restored));
        f.shared.slot.process(&mut pcm, 2);
        assert!(pcm.iter().all(|&sample| sample == 0.0));
    }

    #[test]
    fn the_guard_silences_a_restored_headset_that_reopens_as_speakers() {
        use crate::output::OutputKind;

        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));
        let mut pcm = [0.0; BLOCK * 2];
        f.shared.slot.process(&mut pcm, 2);
        assert!(pcm.iter().any(|&sample| sample != 0.0));

        let speakers = OutputInfo {
            kind: OutputKind::Speakers,
            ..f.old.clone()
        };
        lock(&f.old_endpoint).0 = OutputInfo {
            sample_rate: 96_000,
            ..speakers.clone()
        };
        f.shared.slot.stream_failed();
        assert_eq!(
            f.poll(),
            [
                OutputEvent::GuardStopped {
                    to: speakers.clone(),
                },
                OutputEvent::Opened(speakers.clone()),
            ]
        );
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&speakers));
        f.shared.slot.process(&mut pcm, 2);
        assert!(pcm.iter().all(|&sample| sample == 0.0));
    }

    #[test]
    fn listing_the_refused_negotiated_rate_keeps_the_restored_stream_open() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));
        f.assert_calls(&["old", "new", "old"], 3);

        *lock(&f.new_rates) = (384_000, 384_000);
        assert!(f.retry_due().is_empty());
        f.assert_calls(&["old", "new", "old"], 3);
        assert_eq!(lock(&f.shared.seen).current.as_ref(), Some(&f.old));

        // The device has since really changed rate, even though its new listing
        // matches what it originally advertised before negotiation.
        *lock(&f.new_rates) = (96_000, 96_000);
        assert_eq!(
            f.retry_due(),
            [OutputEvent::Switched {
                from: f.old.clone(),
                to: f.new.clone(),
            }]
        );
        f.assert_calls(&["old", "new", "old", "new"], 4);
        assert_eq!(lock(&f.controller).sample_rate(), 96_000.0);
    }

    #[test]
    fn switching_away_from_a_refused_target_reports_the_restored_output() {
        let f = MemoryRetryFixture::new(20_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        f.assert_refused_and_restored(&f.select(&f.new));
        assert_eq!(
            f.select(&f.alternate),
            [OutputEvent::Switched {
                from: f.old.clone(),
                to: f.alternate.clone(),
            }]
        );
        f.assert_calls(&["old", "new", "old", "alternate"], 4);
    }

    #[test]
    fn reclaimed_mixer_memory_retries_at_the_same_revision() {
        // At this limit the 384 kHz candidate fits with one 48 kHz Delay, but
        // does not fit while a queued graph also owns a 48 kHz Delay.
        let f = MemoryRetryFixture::new(22_000_000);
        assert_eq!(f.poll(), [OutputEvent::Opened(f.old.clone())]);
        lock(&f.controller).queue_restarts(1);
        let revision = lock(&f.controller).mix_revision();
        f.assert_refused_and_restored(&f.select(&f.new));
        assert!(f.retry_due().is_empty());
        f.assert_calls(&["old", "new", "old"], 3);

        f.shared.slot.process(&mut [0.0; BLOCK * 2], 2);
        assert!(f.retry_due().is_empty(), "retired memory is still charged");
        f.assert_calls(&["old", "new", "old"], 3);
        {
            let mut c = lock(&f.controller);
            c.free_trash();
            assert_eq!(c.mix_revision(), revision);
        }
        f.assert_switch(f.retry_due());
        f.assert_calls(&["old", "new", "old", "new"], 4);
        assert_eq!(lock(&f.controller).mix_revision(), revision);
    }

    #[test]
    fn the_guard_silence_gets_past_restarts_waiting_for_room() {
        let (mut c, mut p) = engine(EngineConfig {
            sample_rate: 48_000.0,
        });
        let tone = Command::TestTone {
            on: true,
            hz: 440.0,
            gain_db: -12.0,
        };
        c.send(tone).unwrap();
        // Restarts at once: the first ones fill the trash queue, the next one's old graph is
        // parked, and the last waits in the queue, with AllSoundOff behind it.
        c.queue_restarts(crate::TRASH_CAPACITY + 2);
        let stopped = c.send(Command::AllSoundOff).is_ok();
        assert!(stopped);
        silence(&mut c, &mut p, stopped);
        let mut out = vec![0f32; 4_800 * 2];
        p.process(&mut out, 2);
        assert!(out.iter().all(|x| *x == 0.0));
        assert!(!c.live().tone);
    }
    #[test]
    fn detached_processor_delivers_recording_boundaries_without_a_callback() {
        use crate::{ChannelId, ChannelMix, ChannelSetup, NoteId, RecordEvent};
        struct NoOutput;
        impl OutputBackend for NoOutput {
            fn outputs(&self) -> Vec<OutputInfo> {
                Vec::new()
            }
            fn open(&mut self, _: &OutputInfo, _: Arc<AudioSlot>) -> Result<u32, String> {
                panic!("there must be no output to open")
            }
            fn close(&mut self) {}
        }
        let (mut c, mut p) = engine(EngineConfig {
            sample_rate: 48_000.0,
        });
        c.add_channel(ChannelSetup::synth(
            ChannelId(1),
            Vec::new(),
            ChannelMix::default(),
        ))
        .unwrap();
        c.send(Command::SetRecording { on: true }).unwrap();
        c.send(Command::Play).unwrap();
        p.process(&mut [0.0; BLOCK * 2], 2);
        for _ in 0..512 {
            let id = NoteId::live();
            for on in [true, false] {
                c.send(Command::ChannelNote {
                    channel: ChannelId(1),
                    key: 60,
                    velocity: 0.8,
                    on,
                    id,
                })
                .unwrap();
            }
            p.process(&mut [0.0; BLOCK * 2], 2);
        }
        assert_eq!(c.record_dropped(), 0);
        p.finish_recovery_stop(77);
        let c = Arc::new(Mutex::new(c));
        let output = AudioOutput::start(
            Box::new(NoOutput),
            Arc::clone(&c),
            p,
            OutputChoice::SystemDefault,
            false,
            Box::new(|_| {}),
        );
        let mut events = Vec::new();
        lock(&c).take_recorded(&mut events);
        assert_eq!(events.len(), 1024);
        output.poll_now();
        lock(&c).take_recorded(&mut events);
        assert!(
            matches!(events.get(1024), Some(RecordEvent::End { .. })),
            "missing retained take End"
        );
        assert_eq!(events.get(1025), Some(&RecordEvent::Mark { id: 77 }));
        assert!(!lock(&c).live().playing);
    }
}

#[cfg(all(test, loom))]
mod loom {
    use super::*;
    use ::loom::{cell::UnsafeCell, sync::Arc as ModelArc, thread as model_thread};

    // AudioSlot contains the processor inline. Build it on a model thread
    // with an ordinary Rust thread's stack instead of the tiny root coroutine.
    fn model(check: fn()) {
        ::loom::model(move || {
            model_thread::Builder::new()
                .stack_size(2 * 1024 * 1024)
                .spawn(check)
                .unwrap()
                .join()
                .unwrap();
        });
    }

    // Use the real claim and preview epoch. A checked witness stands in for
    // both mutable fields protected by the claim, including across handoffs.
    struct Route {
        slot: AudioSlot,
        device: UnsafeCell<u32>,
    }

    impl Route {
        fn callback(&self, id: u64) {
            let Some(mut claim) = self.slot.try_claim() else {
                return;
            };
            self.device.with_mut(|device| {
                // SAFETY: this access is guarded by the production claim.
                let current = unsafe { *device };
                let mut out = [0.; 2];
                if self.slot.preview.has_work() {
                    claim
                        .audio()
                        .preview
                        .mix(&self.slot.preview, &mut out, 2, false);
                }
                if current != 1 {
                    assert!(!self.slot.preview.current(id));
                    assert_eq!(out, [0.; 2]);
                }
            });
        }

        fn change(&self, device: u32) {
            let mut claim = self.slot.claim_control();
            self.device.with_mut(|cell| {
                // SAFETY: this access is guarded by the production claim.
                unsafe {
                    *cell = device;
                }
                claim.reset_preview(if device == 0 { 0 } else { 48_000 });
            });
        }
    }

    #[test]
    fn preview_claim_excludes_output_change_and_shutdown() {
        model(|| {
            let route = ModelArc::new(Route {
                slot: AudioSlot::new(Arc::new(LiveShared::default())),
                device: UnsafeCell::new(1),
            });
            route.slot.preview.set_rate(48_000);
            let id = route.slot.preview.begin().unwrap();
            let sample = Arc::new(crate::SampleBuf {
                rate: 48_000.,
                l: vec![1.; 4],
                r: vec![1.; 4],
            });
            assert_eq!(route.slot.preview.play(id, &sample), Ok(true));
            let other = ModelArc::clone(&route);
            let callback = model_thread::spawn(move || other.callback(id));
            route.change(2);
            assert!(route.slot.preview.play(id, &sample).is_err());
            route.change(0);
            assert!(route.slot.preview.begin().is_none());
            callback.join().unwrap();
            assert_eq!(Arc::strong_count(&sample), 1);
        });
    }

    #[test]
    fn publication_racing_the_idle_check_cannot_strand_a_request() {
        model(|| {
            let slot = ModelArc::new(AudioSlot::new(Arc::new(LiveShared::default())));
            slot.preview.set_rate(48_000);
            let id = slot.preview.begin().unwrap();
            let other = ModelArc::clone(&slot);
            let publish = model_thread::spawn(move || {
                let sample = Arc::new(crate::SampleBuf {
                    rate: 48_000.,
                    l: vec![1.; 128],
                    r: vec![1.; 128],
                });
                assert_eq!(other.preview.play(id, &sample), Ok(true));
            });
            let mut claim = slot.try_claim().unwrap();
            let mut out = [0.; 2];
            if slot.preview.has_work() {
                claim.audio().preview.mix(&slot.preview, &mut out, 2, false);
            }
            publish.join().unwrap();
            assert!(slot.preview.current(id));
            assert!(slot.preview.has_work());
            claim.audio().preview.mix(&slot.preview, &mut out, 2, false);
            assert!(out[0] > 0.);
        });
    }

    #[test]
    fn publication_paused_at_the_queue_cannot_lose_the_wakeup() {
        model(|| {
            let slot = ModelArc::new(AudioSlot::new(Arc::new(LiveShared::default())));
            slot.preview.set_rate(48_000);
            let id = slot.preview.begin().unwrap();
            let (arrived, wait) = ::loom::sync::mpsc::channel();
            let (resume, paused) = ::loom::sync::mpsc::channel();
            // The ring itself is not instrumented by Loom. Force the entire
            // gated callback into the last gap before publishing the offer.
            slot.preview.pause_before_push(move || {
                arrived.send(()).unwrap();
                paused.recv().unwrap();
            });
            let other = ModelArc::clone(&slot);
            let publisher = model_thread::spawn(move || {
                let sample = Arc::new(crate::SampleBuf {
                    rate: 48_000.,
                    l: vec![1.; 128],
                    r: vec![1.; 128],
                });
                assert_eq!(other.preview.play(id, &sample), Ok(true));
            });
            wait.recv().unwrap();
            let mut claim = slot.try_claim().unwrap();
            let mut out = [0.; 2];
            if slot.preview.has_work() {
                claim.audio().preview.mix(&slot.preview, &mut out, 2, false);
            }
            resume.send(()).unwrap();
            publisher.join().unwrap();
            assert!(slot.preview.has_work(), "queued voice lost its wakeup");
            claim.audio().preview.mix(&slot.preview, &mut out, 2, false);
            assert!(out[0] > 0.);
        });
    }

    #[test]
    fn stop_racing_a_callback_cannot_restart_a_voice() {
        model(|| {
            let slot = ModelArc::new(AudioSlot::new(Arc::new(LiveShared::default())));
            slot.preview.set_rate(48_000);
            let id = slot.preview.begin().unwrap();
            let sample = Arc::new(crate::SampleBuf {
                rate: 48_000.,
                l: vec![1.; 4],
                r: vec![1.; 4],
            });
            assert_eq!(slot.preview.play(id, &sample), Ok(true));
            let other = ModelArc::clone(&slot);
            let stop = model_thread::spawn(move || other.preview.stop());
            let mut claim = slot.try_claim().unwrap();
            claim
                .audio()
                .preview
                .mix(&slot.preview, &mut [0.; 2], 2, false);
            stop.join().unwrap();
            let mut out = [0.; 2];
            claim.audio().preview.mix(&slot.preview, &mut out, 2, false);
            assert_eq!(out, [0.; 2]);
            assert!(!slot.preview.current(id));
            assert!(!slot.preview.has_work());
        });
    }
}
