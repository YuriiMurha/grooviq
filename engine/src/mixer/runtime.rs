//! Static serial renderer for a [`CompiledMixer`]. Everything owning (identity resolution,
//! buffer reservation, device binding) happens in [`PreparedMixer::prepare`] off-thread;
//! `render`, `reset` and `set_param` never allocate, free, lock, log or do I/O.
//!
//! Per node, in the compiled level order: audible inputs are summed in the compiled vector
//! order, the inserts run in chain order (each sidechain-carrying insert gets its own
//! detector sum, never audible), the result is the pre-fader tap and the stereo fader
//! coefficients make the post-fader tap. Master runs last and its post-fader tap is the output.
//!
//! Fault convention (same as the legacy graph): a node whose pre- or post-fader block holds
//! NaN or infinity is zeroed and all its inserts are reset; healthy nodes keep running. That
//! is containment only: downstream nodes still hear the silenced block, and a device that
//! faults again is silenced again. No other recovery is promised.
//!
//! Dropping a `PreparedMixer` frees its devices and buffers: do it off the audio thread.

use super::clock::{ClockHistory, LIVE_MAX_ARRIVAL, StageSources};
use super::controls::{FeedGate, GATE_TABLE_BYTES, GatePlan, ROLE_BYTES};
use super::delay::{DelayBank, DelayIndex, DelaySpan, Ring};
use super::insert::{BypassState, InsertSlot, ParamError, PreparedInsert, find};
use super::live::{MixTransition, RemovalSite, RenderTransition, TransitionKind};
use super::{
    ActualLatency, CompiledMixer, Input, InputId, InsertId, LatencyError, MASTER, MixerControls,
    MixerTrackId, PdcBudget, PdcDelay, PdcPoint, SourceId, Tap, TrackArrival, plan_latency,
};
use crate::graph::ramp_len;
use crate::insert_meter::{InsertCapture, InsertMeterTarget, InsertPeaks, stereo_peaks};
use grooviq_dsp::{HostTransport, MAX_BLOCK};
use std::collections::{BTreeMap, BTreeSet};
use std::mem::size_of;
use terminal_latency::{MainFeedFade, TerminalNode, TerminalRender};

/// Target linear coefficients from the pre-fader to the post-fader tap. A track without an
/// entry has unity targets. No pan law, mute or solo is implied.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TrackGain {
    pub track: MixerTrackId,
    pub left: f32,
    pub right: f32,
}

/// A prepared bypass target for one insert. Even a wet target opts in to dry history.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InsertBypass {
    pub insert: InsertId,
    pub bypassed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PrepareConfig {
    /// The rate every insert was prepared for; each render's transport must match it exactly.
    pub sample_rate: f32,
    /// Largest accepted render span, 1..=MAX_BLOCK.
    pub max_frames: usize,
    /// Inclusive limit for the kernel's own audio buffers and tables (not the devices).
    pub max_bytes: u64,
}

/// The kernel's own reserved storage, measured from actual capacities after reservation.
/// Caller-owned devices are excluded: their memory is not known here.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct KernelResources {
    pub audio_bytes: u64,
    pub table_bytes: u64,
}

/// One caller-owned source block, in [`PreparedMixer::source_order`] position.
#[derive(Clone, Copy, Debug)]
pub struct SourceBlock<'a> {
    pub id: SourceId,
    pub left: &'a [f32],
    pub right: &'a [f32],
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RenderReport {
    pub frames: u32,
    /// Nodes the finite guard zeroed and reset in this render.
    pub silenced: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlanError {
    UnknownTrack(MixerTrackId),
    DuplicateTrack(MixerTrackId),
    UnscheduledTrack(MixerTrackId),
    MasterNotLast,
    /// An input reads a track that is not in an earlier level.
    NotEarlier(MixerTrackId),
    MalformedInput(MixerTrackId),
    UnsortedInputs(MixerTrackId),
    DuplicateSource(SourceId),
    DuplicateInsert(InsertId),
    /// A sidechain names an insert that is not on the receiving track.
    ForeignInsert(InsertId),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrepareError {
    InvalidSampleRate,
    InvalidMaxFrames,
    Plan(PlanError),
    Latency(LatencyError),
    MissingInsert(InsertId),
    UnknownInsert(InsertId),
    DuplicateBinding(InsertId),
    UnknownGain(MixerTrackId),
    DuplicateGain(MixerTrackId),
    InvalidGain(MixerTrackId),
    UnorderedBypass,
    InvalidControls,
    Overflow,
    Budget { required: u64, limit: u64 },
    Allocation,
}

/// Every refusal happens before any device or buffer changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RenderError {
    TooManyFrames { frames: u32, max: u32 },
    SampleRate,
    OutputCapacity,
    SourceCount { expected: u32, got: u32 },
    SourceOrder { index: u32 },
    SourceLength { index: u32 },
}

#[derive(Clone, Copy, Debug)]
struct Feed {
    input: FeedInput,
    delay: DelayIndex,
}

#[derive(Clone, Copy, Debug)]
enum FeedInput {
    /// Offset of a tap's left block in the node buffers; right is `max_frames` later.
    Tap {
        at: u32,
        gain: f32,
    },
    Source {
        index: u32,
        gain: f32,
    },
}

struct RouteSpan<'a> {
    feeds: &'a [Feed],
    delays: &'a DelayBank,
    half_stride: usize,
}

impl RouteSpan<'_> {
    fn same_route(&self, a: Feed, old: &Self, b: Feed, paths: &[SignalPath]) -> bool {
        if self.delays.frames(a.delay) != old.delays.frames(b.delay) {
            return false;
        }
        match (a.input, b.input) {
            (FeedInput::Source { .. }, FeedInput::Source { .. }) => true, // same gate ID
            (FeedInput::Tap { at: a, .. }, FeedInput::Tap { at: b, .. }) => {
                let a = a as usize / self.half_stride;
                let b = b as usize / old.half_stride;
                let upstream = paths[a / 2];
                upstream.continues
                    && upstream.previous.map(|index| index as usize) == Some(b / 2)
                    && a % 2 == b % 2
            }
            _ => false,
        }
    }

    fn carry_gates(
        &self,
        new_gates: &mut [FeedGate],
        old: &Self,
        old_gates: &[FeedGate],
        paths: &[SignalPath],
        samples: u32,
    ) {
        let mut previous = old_gates.iter().zip(old.feeds).peekable();
        for (gate, feed) in new_gates.iter_mut().zip(self.feeds) {
            while previous.next_if(|(prior, _)| prior.id < gate.id).is_some() {}
            if let Some((prior, prior_feed)) = previous.next_if(|(prior, _)| prior.id == gate.id)
                && self.same_route(*feed, old, *prior_feed, paths)
            {
                carry_gain(&mut gate.gain, prior.gain, samples);
            }
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct Node {
    audible: (u32, u32),
    inserts: (u32, u32),
    bypass: (u32, u32),
    detector: (u32, u32),
    delays: (u32, u32),
    fader: [FaderGain; 2],
}

#[derive(Clone, Copy)]
pub(super) struct RouteMove {
    pub(super) source: MixerTrackId,
    pub(super) from: MixerTrackId,
    pub(super) to: MixerTrackId,
}

pub(super) struct RouteFade {
    site: RouteMove,
    warm: usize,
    order: Vec<u32>,
    source_tap: usize,
    departing_node: u32,
    previous_node: usize,
    departing_offset: usize,
    arriving_feed: usize,
    departing_gain: FaderGain,
    remaining: u32,
}

impl RouteFade {
    pub(super) fn stop(&mut self) {
        self.remaining = 0;
    }

    pub(super) fn done(&self) -> bool {
        self.remaining == 0
    }

    pub(super) fn order_bytes(&self) -> u64 {
        (self.order.capacity() * size_of::<u32>()) as u64
    }
}

struct RouteGather<'a> {
    source_tap: usize,
    departing_node: u32,
    departing_offset: usize,
    arriving_feed: usize,
    departing_gain: &'a mut FaderGain,
    departing_ring: Option<&'a mut Ring>,
    // The exact endpoint and tail use the normal gathers.
    arriving_weights: &'a [f32],
}

impl RouteGather<'_> {
    fn depart(&mut self, taps: &impl TapView, target: &mut StereoSum<'_>, duration: u32) {
        let n = self.arriving_weights.len();
        if n == 0 {
            return;
        }
        target.weighted(
            self.arriving_weights,
            true,
            (
                self.departing_ring.as_deref_mut(),
                Some(self.departing_gain),
            ),
            taps.block(self.source_tap, n),
            1.0,
            duration,
        );
    }
}

struct RemovedSlot<'a> {
    offset: usize,
    insert: Option<&'a mut InsertSlot>,
    bypass: Option<&'a mut BypassState>,
    dry: &'a mut crate::graph::Ramp,
    fader_samples: u32,
}

impl RemovedSlot<'_> {
    /// Runs only the active prefix, borrowing the new destination's idle detector scratch.
    fn render(
        &mut self,
        transport: &HostTransport,
        stage_sources: StageSources<'_>,
        l: &mut [f32],
        r: &mut [f32],
        (wet_l, wet_r): (&mut [f32], &mut [f32]),
    ) -> bool {
        let Some(slot) = &mut self.insert else {
            *self.dry = crate::graph::Ramp::at(1.0);
            return false;
        };
        let n = l.len().min(self.dry.remaining() as usize);
        let (wet_l, wet_r) = (&mut wet_l[..n], &mut wet_r[..n]);
        wet_l.copy_from_slice(&l[..n]);
        wet_r.copy_from_slice(&r[..n]);
        let transport = HostTransport {
            frames: n as u32,
            ..*transport
        };
        slot.set_block_clock(&transport);
        slot.process_stage(&transport, stage_sources, (wet_l, wet_r), None);
        // Even a completely dry bypass or the last ramp sample can hide a wet fault.
        if wet_l.iter().chain(wet_r.iter()).any(|x| !x.is_finite()) {
            *self.dry = crate::graph::Ramp::at(1.0);
            return true;
        }
        if let Some(bypass) = &mut self.bypass {
            bypass.mix(self.fader_samples, wet_l, wet_r, &l[..n], &r[..n]);
        }
        for i in 0..n {
            let weight = self.dry.tick();
            if weight < 1.0 {
                let weight = f64::from(weight);
                let old = 1.0 - weight;
                l[i] = (old * f64::from(wet_l[i]) + weight * f64::from(l[i])) as f32;
                r[i] = (old * f64::from(wet_r[i]) + weight * f64::from(r[i])) as f32;
            }
        }
        false
    }
}

struct Destination<'a> {
    fader: &'a mut [FaderGain; 2],
    audible: &'a [Feed],
    audible_gates: Option<&'a mut [FeedGate]>,
    insert_start: usize,
    inserts: &'a mut [InsertSlot],
    bypass: &'a mut [BypassState],
    detector_start: usize,
    detector: &'a [Feed],
    detector_gates: Option<&'a mut [FeedGate]>,
    delays: DelaySpan<'a>,
    tap: &'a mut [f32],
}

struct DestinationRender<'a, 'transition> {
    transport: &'a HostTransport,
    stage_sources: StageSources<'a>,
    sources: &'a dyn SourceView,
    fader_samples: u32,
    capture: Option<(usize, &'a mut InsertCapture)>,
    removal: Option<&'a mut RemovedSlot<'transition>>,
    departure: Option<&'a mut RouteGather<'transition>>,
    arrival: Option<(usize, &'a [f32])>,
}

struct UpstreamTaps<'a> {
    before: &'a [f32],
    after: &'a [f32],
    after_at: usize,
    max_frames: usize,
}

trait TapView {
    fn block(&self, at: usize, frames: usize) -> (&[f32], &[f32]);
}

impl TapView for UpstreamTaps<'_> {
    fn block(&self, at: usize, frames: usize) -> (&[f32], &[f32]) {
        // The temporary reroute schedule can render a producer after this node in
        // storage order first. Both windows use the original packed tap offsets.
        let (window, at) = if at < self.before.len() {
            (self.before, at)
        } else {
            (self.after, at - self.after_at)
        };
        let right = at + self.max_frames;
        (&window[at..at + frames], &window[right..right + frames])
    }
}

#[derive(Clone, Copy)]
struct SignalPath {
    track: MixerTrackId,
    // Set in execution order during bypass adoption for later dependent nodes.
    previous: Option<u32>,
    continues: bool,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct FaderGain {
    start: f32,
    current: f32,
    pub(super) target: f32,
    remaining: u32,
    step: f64,
}

impl FaderGain {
    pub(super) fn at(target: f32) -> Self {
        Self {
            start: target,
            current: target,
            target,
            remaining: 0,
            step: 0.0,
        }
    }

    pub(super) fn retarget(&mut self, target: f32, samples: u32) {
        if self.target.to_bits() == target.to_bits() {
            return;
        }
        if self.current.to_bits() == target.to_bits() {
            *self = Self::at(target);
            return;
        }
        self.start = self.current;
        self.target = target;
        self.remaining = samples;
        // TrackGain accepts every finite f32. Subtraction in f32 can overflow
        // when the endpoints have opposite signs.
        self.step = (f64::from(target) - f64::from(self.start)) / f64::from(samples);
    }

    fn is_unity(&self) -> bool {
        self.target == 1.0 && self.remaining == 0
    }

    pub(super) fn next(&mut self, samples: u32) -> f32 {
        if self.remaining != 0 {
            self.remaining -= 1;
            self.current = if self.remaining == 0 {
                self.target
            } else {
                (f64::from(self.start) + self.step * f64::from(samples - self.remaining)) as f32
            };
        }
        self.current
    }

    fn apply(&mut self, samples: u32, input: &[f32], output: &mut [f32]) {
        let active = input.len().min(self.remaining as usize);
        for (o, x) in output[..active].iter_mut().zip(&input[..active]) {
            *o = *x * self.next(samples);
        }
        for (o, x) in output[active..].iter_mut().zip(&input[active..]) {
            *o = *x * self.current;
        }
    }
}

// Per-track capacity reserved during live preparation.
pub(super) const TRACK_TABLE_BYTES: u64 =
    (size_of::<Node>() + size_of::<(MixerTrackId, u32)>()) as u64;
pub(super) const BYPASS_TABLE_BYTES: u64 = size_of::<BypassState>() as u64;
pub(super) const PATH_TABLE_BYTES: u64 = size_of::<SignalPath>() as u64;
pub(super) const STEREO_FRAME_BYTES: u64 = size_of::<[f32; 2]>() as u64;

struct Gates {
    audible: Vec<FeedGate>,
    detector: Vec<FeedGate>,
    master: FaderGain,
}

impl Gates {
    fn active(&self) -> bool {
        !self.master.is_unity()
            || self
                .audible
                .iter()
                .chain(&self.detector)
                .any(|gate| !gate.gain.is_unity())
    }

    fn reset(&mut self) {
        self.master = FaderGain::at(self.master.target);
        for gate in self.audible.iter_mut().chain(&mut self.detector) {
            gate.gain = FaderGain::at(gate.gain.target);
        }
    }
}

pub struct PreparedMixer {
    /// One guarded channel per leaf, followed by Master, with no delay or processing.
    channel_strips: bool,
    sample_rate: f32,
    fader_samples: u32,
    max_frames: usize,
    nodes: Vec<Node>,
    audible: Vec<Feed>,
    detector: Vec<Feed>,
    inserts: Vec<InsertSlot>,
    clock_arrivals: Vec<u64>,
    local_clock: ClockHistory,
    keys: Vec<(InsertId, u32)>,
    /// Sorted persistent track IDs and their indices in compiled execution order.
    track_nodes: Vec<(MixerTrackId, u32)>,
    sources: Vec<SourceId>,
    /// Sparse opted-in states in render slot order.
    bypass: Vec<BypassState>,
    /// One per node in a kernel that carries control state across installs.
    paths: Vec<SignalPath>,
    gates: Option<Gates>,
    /// Per node: pre L, pre R, post L, post R; then work L/R, detector L/R and
    /// optional shared dry L/R.
    buffers: Vec<f32>,
    resources: KernelResources,
    delays: DelayBank,
    /// None for the original uncompensated static renderer.
    master_latency: Option<u64>,
}

#[derive(Clone, Copy)]
enum Timing {
    Uncompensated,
    Variable,
    Live,
}

pub(super) fn reserved<T>(n: usize) -> Result<Vec<T>, PrepareError> {
    let mut v = Vec::new();
    v.try_reserve_exact(n)
        .map_err(|_| PrepareError::Allocation)?;
    Ok(v)
}

pub(super) fn bytes<T>(v: &Vec<T>) -> Result<u64, PrepareError> {
    (v.capacity() as u64)
        .checked_mul(size_of::<T>() as u64)
        .ok_or(PrepareError::Overflow)
}

fn plan(e: PlanError) -> PrepareError {
    PrepareError::Plan(e)
}

#[derive(Default)]
struct PrepareDelays {
    points: std::vec::IntoIter<PdcDelay>,
    tracks: std::vec::IntoIter<TrackArrival>,
    bank: DelayBank,
    ring_bytes: u64,
    master_latency: Option<u64>,
}

impl PrepareDelays {
    fn new(
        compiled: &CompiledMixer,
        snapshot: &[ActualLatency],
        limit: u64,
    ) -> Result<Self, PrepareError> {
        let timing = plan_latency(
            compiled,
            snapshot,
            PdcBudget {
                descriptors: u64::MAX,
                ring_samples: u64::MAX,
                memory_bytes: limit,
            },
        )
        .map_err(|error| match error {
            LatencyError::Plan(e) => plan(e),
            LatencyError::Budget { required, .. } => PrepareError::Budget { required, limit },
            LatencyError::Allocation => PrepareError::Allocation,
            LatencyError::Overflow => PrepareError::Overflow,
            e => PrepareError::Latency(e),
        })?;
        Ok(Self {
            bank: DelayBank::reserve(&timing)?,
            points: timing.delays.into_iter(),
            tracks: timing.tracks.into_iter(),
            ring_bytes: timing.resources.ring_bytes,
            master_latency: Some(timing.master_frames),
        })
    }

    fn gather(&mut self, track: MixerTrackId) -> u64 {
        if self.master_latency.is_none() {
            return 0;
        }
        let arrival = self.tracks.next().expect("planned track arrival");
        assert_eq!(arrival.track, track);
        arrival.gather
    }

    fn take(&mut self, at: PdcPoint) -> PdcDelay {
        if self.master_latency.is_none() {
            return PdcDelay { at, frames: 0 };
        }
        let delay = self.points.next().expect("planned compensation point");
        assert_eq!(delay.at, at);
        delay
    }
}

impl PreparedMixer {
    /// Prepares the original static renderer without delay compensation. Existing
    /// static kernel callers can replay their uncompensated mix through this constructor.
    pub fn prepare(
        compiled: CompiledMixer,
        bindings: Vec<PreparedInsert>,
        gains: &[TrackGain],
        config: PrepareConfig,
    ) -> Result<Self, PrepareError> {
        Self::prepare_inner(
            &compiled,
            bindings,
            gains,
            &[],
            None,
            config,
            Timing::Uncompensated,
        )
    }

    /// Queries the prepared devices' actual latency and reserves compensation histories.
    /// Prepare devices with their final parameter banks before calling. Off-thread only.
    pub fn prepare_compensated(
        compiled: CompiledMixer,
        bindings: Vec<PreparedInsert>,
        gains: &[TrackGain],
        config: PrepareConfig,
    ) -> Result<Self, PrepareError> {
        Self::prepare_compensated_with_bypass(compiled, bindings, gains, &[], config)
    }

    /// Prepares a compensated kernel with optional insert bypass. Targets must be
    /// strictly increasing by insert ID. A fresh kernel starts at the supplied targets.
    /// Supply each controlled slot even when wet to warm its dry history for live changes.
    /// Off-thread only.
    pub fn prepare_compensated_with_bypass(
        compiled: CompiledMixer,
        bindings: Vec<PreparedInsert>,
        gains: &[TrackGain],
        bypass: &[InsertBypass],
        config: PrepareConfig,
    ) -> Result<Self, PrepareError> {
        Self::prepare_inner(
            &compiled,
            bindings,
            gains,
            bypass,
            None,
            config,
            Timing::Variable,
        )
    }

    /// Prepares an atomic set of track, detector and insert targets. A new
    /// kernel starts at these targets. Transfer from a compatible controlled kernel
    /// to de-click later changes. Off-thread only.
    pub fn prepare_compensated_with_controls(
        compiled: CompiledMixer,
        bindings: Vec<PreparedInsert>,
        gains: &[TrackGain],
        controls: &MixerControls,
        config: PrepareConfig,
    ) -> Result<Self, PrepareError> {
        Self::prepare_inner(
            &compiled,
            bindings,
            gains,
            &controls.bypass,
            Some(controls),
            config,
            Timing::Variable,
        )
    }

    pub(super) fn prepare_live(
        compiled: &CompiledMixer,
        bindings: Vec<PreparedInsert>,
        gains: &[TrackGain],
        controls: &MixerControls,
        config: PrepareConfig,
    ) -> Result<Self, PrepareError> {
        Self::prepare_inner(
            compiled,
            bindings,
            gains,
            &controls.bypass,
            Some(controls),
            config,
            Timing::Live,
        )
    }

    pub(super) fn validate_controls(
        compiled: &CompiledMixer,
        controls: &MixerControls,
    ) -> Result<(), PrepareError> {
        let node_of: BTreeMap<_, _> = compiled
            .tracks
            .iter()
            .enumerate()
            .map(|(i, t)| (t.track.id, i))
            .collect();
        GatePlan::validate(controls, compiled, &node_of)?;
        if controls
            .bypass
            .windows(2)
            .any(|pair| pair[0].insert >= pair[1].insert)
        {
            return Err(PrepareError::UnorderedBypass);
        }
        let found = compiled
            .tracks
            .iter()
            .flat_map(|t| &t.track.inserts)
            .filter(|i| {
                controls
                    .bypass
                    .binary_search_by_key(&i.id, |target| target.insert)
                    .is_ok()
            })
            .count();
        if found != controls.bypass.len() {
            return Err(PrepareError::InvalidControls);
        }
        Ok(())
    }

    fn prepare_inner(
        compiled: &CompiledMixer,
        bindings: Vec<PreparedInsert>,
        gains: &[TrackGain],
        bypass: &[InsertBypass],
        controls: Option<&MixerControls>,
        config: PrepareConfig,
        clock: Timing,
    ) -> Result<Self, PrepareError> {
        let compensate = !matches!(clock, Timing::Uncompensated);
        if !config.sample_rate.is_finite() || config.sample_rate <= 0.0 {
            return Err(PrepareError::InvalidSampleRate);
        }
        if config.max_frames == 0 || config.max_frames > MAX_BLOCK {
            return Err(PrepareError::InvalidMaxFrames);
        }
        let mf = config.max_frames;

        // Execution order and each track's level.
        let by_id: BTreeMap<_, _> = compiled
            .tracks
            .iter()
            .enumerate()
            .map(|(i, t)| (t.track.id, i))
            .collect();
        if by_id.len() != compiled.tracks.len() {
            let mut seen = BTreeSet::new();
            for t in &compiled.tracks {
                if !seen.insert(t.track.id) {
                    return Err(plan(PlanError::DuplicateTrack(t.track.id)));
                }
            }
        }
        let mut order = Vec::new();
        let mut node_of = BTreeMap::new();
        let mut level_of = BTreeMap::new();
        for (level, ids) in compiled.levels.iter().enumerate() {
            for id in ids {
                let track = *by_id.get(id).ok_or(plan(PlanError::UnknownTrack(*id)))?;
                if node_of.insert(*id, order.len()).is_some() {
                    return Err(plan(PlanError::DuplicateTrack(*id)));
                }
                level_of.insert(*id, level);
                order.push(track);
            }
        }
        if let Some(t) = compiled
            .tracks
            .iter()
            .find(|t| !node_of.contains_key(&t.track.id))
        {
            return Err(plan(PlanError::UnscheduledTrack(t.track.id)));
        }
        if compiled.levels.last().map(Vec::as_slice) != Some(&[MASTER][..]) {
            return Err(plan(PlanError::MasterNotLast));
        }

        // Insert identities -> owning track, then the caller's bindings.
        let mut owner = BTreeMap::new();
        for t in &compiled.tracks {
            for i in &t.track.inserts {
                if owner.insert(i.id, t.track.id).is_some() {
                    return Err(plan(PlanError::DuplicateInsert(i.id)));
                }
            }
        }
        if bypass
            .windows(2)
            .any(|pair| pair[0].insert >= pair[1].insert)
        {
            return Err(PrepareError::UnorderedBypass);
        }
        if let Some(target) = bypass
            .iter()
            .find(|target| !owner.contains_key(&target.insert))
        {
            return Err(PrepareError::UnknownInsert(target.insert));
        }
        let mut devices = BTreeMap::new();
        for b in bindings {
            if !owner.contains_key(&b.id) {
                return Err(PrepareError::UnknownInsert(b.id));
            }
            let id = b.id;
            let latency = if compensate {
                b.device.latency_frames()
            } else {
                0
            };
            if devices
                .insert(id, (b.device, b.identity, latency))
                .is_some()
            {
                return Err(PrepareError::DuplicateBinding(id));
            }
        }
        if let Some(id) = owner.keys().find(|id| !devices.contains_key(id)) {
            return Err(PrepareError::MissingInsert(*id));
        }

        let mut fixed = BTreeMap::new();
        for g in gains {
            if !by_id.contains_key(&g.track) {
                return Err(PrepareError::UnknownGain(g.track));
            }
            if !g.left.is_finite() || !g.right.is_finite() {
                return Err(PrepareError::InvalidGain(g.track));
            }
            if fixed.insert(g.track, (g.left, g.right)).is_some() {
                return Err(PrepareError::DuplicateGain(g.track));
            }
        }

        // Source order is canonical identity order, independent of destinations.
        let mut source_set = BTreeSet::new();
        for t in &compiled.tracks {
            for input in &t.inputs {
                if let InputId::Source(id) = input.id
                    && !source_set.insert(id)
                {
                    return Err(plan(PlanError::DuplicateSource(id)));
                }
            }
        }
        let source_index: BTreeMap<_, _> = source_set
            .iter()
            .enumerate()
            .map(|(i, id)| (*id, i))
            .collect();

        let mut timing = PrepareDelays::default();
        if compensate {
            let mut snapshot = reserved(devices.len())?;
            snapshot.extend(
                devices
                    .iter()
                    .map(|(&insert, (_, _, frames))| ActualLatency {
                        insert,
                        frames: *frames,
                    }),
            );
            timing = PrepareDelays::new(compiled, &snapshot, config.max_bytes)?;
        }

        let stride = mf.checked_mul(4).ok_or(PrepareError::Overflow)?;
        let tap_at = |node: usize, tap: Tap| -> Result<u32, PrepareError> {
            let base = node.checked_mul(stride).ok_or(PrepareError::Overflow)?;
            let at = if tap == Tap::PostFader {
                base + 2 * mf
            } else {
                base
            };
            u32::try_from(at).map_err(|_| PrepareError::Overflow)
        };
        let to_u32 = |n: usize| u32::try_from(n).map_err(|_| PrepareError::Overflow);

        let n_inputs: usize = compiled.tracks.iter().map(|t| t.inputs.len()).sum();
        let mut nodes = reserved(order.len())?;
        let mut audible = reserved(n_inputs)?;
        let mut detector = reserved(n_inputs)?;
        let mut inserts = reserved(owner.len())?;
        let mut keys = reserved(owner.len())?;
        let mut track_nodes = reserved(order.len())?;
        let mut bypass_states = reserved(bypass.len())?;
        let track_paths = !bypass.is_empty() || controls.is_some();
        let mut paths = reserved(if track_paths { order.len() } else { 0 })?;
        let (mut gates, gate_plan) = if let Some(controls) = controls {
            let n_detector = compiled
                .tracks
                .iter()
                .flat_map(|t| &t.inputs)
                .filter(|input| matches!(input.id, InputId::Sidechain { .. }))
                .count();
            let requested = (n_inputs as u64)
                .checked_mul(GATE_TABLE_BYTES)
                .and_then(|n| n.checked_add((order.len() as u64) * (PATH_TABLE_BYTES + ROLE_BYTES)))
                .ok_or(PrepareError::Overflow)?;
            if requested > config.max_bytes {
                return Err(PrepareError::Budget {
                    required: requested,
                    limit: config.max_bytes,
                });
            }
            let plan = GatePlan::new(controls, compiled, &order, &node_of)?;
            (
                Some(Gates {
                    audible: reserved(n_inputs - n_detector)?,
                    detector: reserved(n_detector)?,
                    master: FaderGain::at(f32::from(plan.track_open(MASTER))),
                }),
                Some(plan),
            )
        } else {
            (None, None)
        };
        let mut bypass_ring_bytes = 0u64;
        let mut sources = reserved(source_set.len())?;
        sources.extend(source_set.iter().copied());

        for (node_index, &ti) in order.iter().enumerate() {
            let t = &compiled.tracks[ti];
            let id = t.track.id;
            // Audible, stage and detector rings for this destination are appended here.
            let first_delay = to_u32(timing.bank.len())?;
            track_nodes.push((id, to_u32(nodes.len())?));
            let level = level_of[&id];
            for pair in t.inputs.windows(2) {
                if pair[0].id >= pair[1].id {
                    return Err(plan(PlanError::UnsortedInputs(id)));
                }
            }
            let start = to_u32(audible.len())?;
            let gather = timing.gather(id);
            for input in &t.inputs {
                if !input.gain.is_finite() {
                    return Err(plan(PlanError::MalformedInput(id)));
                }
                if let (Some(gates), Some(plan)) = (&mut gates, &gate_plan)
                    && !matches!(input.id, InputId::Sidechain { .. })
                {
                    gates.audible.push(FeedGate::at(
                        input.id,
                        plan.audible_open(input, node_index, &node_of),
                    ));
                }
                let from = match input.id {
                    InputId::Source(source) => {
                        if input.from.is_some() {
                            return Err(plan(PlanError::MalformedInput(id)));
                        }
                        let point = timing.take(PdcPoint::Audible {
                            track: id,
                            input: input.id,
                        });
                        audible.push(Feed {
                            input: FeedInput::Source {
                                index: to_u32(source_index[&source])?,
                                gain: input.gain,
                            },
                            delay: timing.bank.register(point, gather, None, None)?,
                        });
                        continue;
                    }
                    InputId::Main(from) => (input.from == Some(from)).then_some(from),
                    InputId::Send(_) => input.from,
                    InputId::Sidechain { from, tap, .. } => {
                        (input.from == Some(from) && input.tap == tap).then_some(from)
                    }
                };
                let from = from.ok_or(plan(PlanError::MalformedInput(id)))?;
                let from_level = *level_of
                    .get(&from)
                    .ok_or(plan(PlanError::UnknownTrack(from)))?;
                if from_level >= level {
                    return Err(plan(PlanError::NotEarlier(from)));
                }
                if let InputId::Sidechain { insert, .. } = input.id {
                    if owner.get(&insert) != Some(&id) {
                        return Err(plan(PlanError::ForeignInsert(insert)));
                    }
                    continue;
                }
                let point = timing.take(PdcPoint::Audible {
                    track: id,
                    input: input.id,
                });
                audible.push(Feed {
                    input: FeedInput::Tap {
                        at: tap_at(node_of[&from], input.tap)?,
                        gain: input.gain,
                    },
                    delay: timing
                        .bank
                        .register(point, gather, Some((from, input.tap)), None)?,
                });
            }
            let audible_range = (start, to_u32(audible.len())?);
            let first_insert = to_u32(inserts.len())?;
            let first_bypass = to_u32(bypass_states.len())?;
            let first_detector = to_u32(detector.len())?;
            let mut arrival = gather;
            let mut predecessor = None;
            for insert in &t.track.inserts {
                let point = timing.take(PdcPoint::Stage {
                    track: id,
                    insert: insert.id,
                });
                arrival += point.frames;
                let delay = timing.bank.register(point, arrival, None, predecessor)?;
                let d0 = to_u32(detector.len())?;
                // Sidechains to this insert, in the compiled (canonical) input order.
                for input in &t.inputs {
                    if let InputId::Sidechain {
                        from,
                        insert: target,
                        tap,
                    } = input.id
                        && target == insert.id
                    {
                        let point = timing.take(PdcPoint::Detector {
                            track: id,
                            insert: insert.id,
                            input: input.id,
                        });
                        if let (Some(gates), Some(plan)) = (&mut gates, &gate_plan) {
                            gates
                                .detector
                                .push(FeedGate::at(input.id, plan.detector_open(input.id)));
                        }
                        detector.push(Feed {
                            input: FeedInput::Tap {
                                at: tap_at(node_of[&from], tap)?,
                                gain: input.gain,
                            },
                            delay: timing.bank.register(
                                point,
                                arrival,
                                Some((from, tap)),
                                predecessor,
                            )?,
                        });
                    }
                }
                keys.push((insert.id, to_u32(inserts.len())?));
                let (device, identity, latency) = devices
                    .remove(&insert.id)
                    .ok_or(PrepareError::MissingInsert(insert.id))?;
                if let Ok(i) = bypass.binary_search_by_key(&insert.id, |b| b.insert) {
                    bypass_ring_bytes = bypass_ring_bytes
                        .checked_add(u64::from(latency) * STEREO_FRAME_BYTES)
                        .ok_or(PrepareError::Overflow)?;
                    bypass_states.push(BypassState {
                        slot: inserts.len(),
                        history: None,
                        blend: FaderGain::at(f32::from(bypass[i].bypassed)),
                    });
                }
                let stage_arrival = device.follows_stage_transport().then_some(arrival);
                inserts.push(InsertSlot {
                    id: insert.id,
                    device,
                    identity,
                    detector: (d0, to_u32(detector.len())?),
                    delay,
                    latency,
                    missed_input: 0,
                    stage_arrival,
                    clock_index: 0,
                    stage_clock: Default::default(),
                });
                arrival += u64::from(latency);
                predecessor = Some(insert.id);
            }
            let (left, right) = fixed.get(&id).copied().unwrap_or((1.0, 1.0));
            nodes.push(Node {
                audible: audible_range,
                inserts: (first_insert, to_u32(inserts.len())?),
                bypass: (first_bypass, to_u32(bypass_states.len())?),
                detector: (first_detector, to_u32(detector.len())?),
                delays: (first_delay, to_u32(timing.bank.len())?),
                fader: [FaderGain::at(left), FaderGain::at(right)],
            });
            if track_paths {
                paths.push(SignalPath {
                    track: id,
                    previous: None,
                    continues: false,
                });
            }
        }
        assert!(timing.points.len() == 0 && timing.tracks.len() == 0);
        keys.sort_unstable_by_key(|(id, _)| *id);
        track_nodes.sort_unstable_by_key(|(id, _)| *id);
        let positive_arrival = |slot: &InsertSlot| slot.stage_arrival.filter(|&frames| frames != 0);
        let mut clock_arrivals = reserved(inserts.iter().filter_map(positive_arrival).count())?;
        clock_arrivals.extend(inserts.iter().filter_map(positive_arrival));
        clock_arrivals.sort_unstable();
        clock_arrivals.dedup();
        for slot in &mut inserts {
            if let Some(arrival) = positive_arrival(slot) {
                slot.clock_index = clock_arrivals
                    .binary_search(&arrival)
                    .expect("prepared arrival");
            }
        }
        let max_arrival = clock_arrivals.last().copied().unwrap_or(0);
        let clock_records = if matches!(clock, Timing::Live) {
            if max_arrival > LIVE_MAX_ARRIVAL {
                return Err(PrepareError::Overflow);
            }
            0
        } else {
            ClockHistory::capacity(max_arrival)?
        };
        let clock_estimate = (clock_records as u64)
            .checked_mul(size_of::<Option<HostTransport>>() as u64)
            .ok_or(PrepareError::Overflow)?;

        drop(gate_plan);
        let samples = order
            .len()
            .checked_add(1)
            .and_then(|n| n.checked_mul(stride))
            .and_then(|n| n.checked_add(if bypass.is_empty() { 0 } else { 2 * mf }))
            .ok_or(PrepareError::Overflow)?;
        // Charge the budget before the large audio reservation.
        let audio_estimate = (samples as u64)
            .checked_mul(size_of::<f32>() as u64)
            .and_then(|bytes| bytes.checked_add(timing.ring_bytes))
            .and_then(|bytes| bytes.checked_add(bypass_ring_bytes))
            .ok_or(PrepareError::Overflow)?;
        let table_bytes = [
            bytes(&nodes)?,
            bytes(&audible)?,
            bytes(&detector)?,
            bytes(&inserts)?,
            bytes(&clock_arrivals)?,
            bytes(&keys)?,
            bytes(&track_nodes)?,
            bytes(&sources)?,
            bytes(&bypass_states)?,
            bytes(&paths)?,
            if let Some(gates) = &gates {
                bytes(&gates.audible)?
            } else {
                0
            },
            if let Some(gates) = &gates {
                bytes(&gates.detector)?
            } else {
                0
            },
            timing.bank.table_bytes()?,
        ]
        .into_iter()
        .try_fold(0u64, |a, b| a.checked_add(b))
        .ok_or(PrepareError::Overflow)?;
        let required = audio_estimate
            .checked_add(table_bytes)
            .and_then(|bytes| bytes.checked_add(clock_estimate))
            .ok_or(PrepareError::Overflow)?;
        if required > config.max_bytes {
            return Err(PrepareError::Budget {
                required,
                limit: config.max_bytes,
            });
        }
        let local_clock = ClockHistory::reserve(clock_records, 0)?;
        let table_bytes = table_bytes
            .checked_add(local_clock.bytes()?)
            .ok_or(PrepareError::Overflow)?;
        let mut buffers = reserved(samples)?;
        buffers.resize(samples, 0.0);
        let mut audio_bytes = bytes(&buffers)?
            .checked_add(timing.bank.allocate()?)
            .ok_or(PrepareError::Overflow)?;
        for bypass in &mut bypass_states {
            let latency = inserts[bypass.slot].latency;
            if latency != 0 {
                let frames = usize::try_from(latency).map_err(|_| PrepareError::Overflow)?;
                let mut ring = Ring::allocate(frames)?;
                // Zero padding is valid PCM, but is not captured dry input.
                ring.clear();
                audio_bytes = audio_bytes
                    .checked_add(ring.bytes()?)
                    .ok_or(PrepareError::Overflow)?;
                bypass.history = Some(ring);
            }
        }
        let total = audio_bytes
            .checked_add(table_bytes)
            .ok_or(PrepareError::Overflow)?;
        if total > config.max_bytes {
            return Err(PrepareError::Budget {
                required: total,
                limit: config.max_bytes,
            });
        }
        Ok(Self {
            // Leaf nodes are compiled in track ID order, the same order as
            // main outputs into Master. System inputs come last, tone then synth.
            channel_strips: compiled.tracks.len() > 1
                && mf == crate::BLOCK
                && audible.iter().all(|feed| {
                    let (FeedInput::Tap { gain, .. } | FeedInput::Source { gain, .. }) = feed.input;
                    feed.delay.is_none() && gain == 1.0
                })
                && compiled.tracks.iter().all(|t| {
                    if !t.track.inserts.is_empty() {
                        return false;
                    }
                    if t.track.id == MASTER {
                        let mut system = t.inputs.iter().filter_map(|input| match input.id {
                            InputId::Source(SourceId::System(id)) => Some(id),
                            _ => None,
                        });
                        return t.inputs.iter().all(|i| {
                            matches!(
                                i.id,
                                InputId::Main(_)
                                    | InputId::Source(
                                        SourceId::System(_) | SourceId::AudioTrack(_)
                                    )
                            )
                        }) && system.next() == Some(super::SystemSource::Tone)
                            && system.next() == Some(super::SystemSource::Synth);
                    }
                    let Some((first, rest)) = t.inputs.split_first() else {
                        return false;
                    };
                    t.track.output == Some(MASTER)
                        && matches!(first.id, InputId::Source(SourceId::Channel(_)))
                        && rest
                            .iter()
                            .all(|i| matches!(i.id, InputId::Source(SourceId::Instance(_))))
                }),
            sample_rate: config.sample_rate,
            fader_samples: ramp_len(config.sample_rate),
            max_frames: mf,
            nodes,
            audible,
            detector,
            inserts,
            clock_arrivals,
            local_clock,
            keys,
            track_nodes,
            sources,
            bypass: bypass_states,
            paths,
            gates,
            buffers,
            delays: timing.bank,
            master_latency: timing.master_latency,
            resources: KernelResources {
                audio_bytes,
                table_bytes,
            },
        })
    }

    /// One guarded source per unity strip: render straight into its post-fader tap.
    /// No copy for metering. Any change in source order, or a carried ramp, needs
    /// the ordinary gather. The caller excludes song audio and departing voices.
    pub(crate) fn channel_taps(
        &mut self,
        channels: impl ExactSizeIterator<Item = Option<crate::ChannelId>>,
    ) -> Option<&mut [[[f32; crate::BLOCK]; 2]]> {
        if !self.channel_strips
            || channels.len() + 1 != self.nodes.len()
            || self.gates.as_ref().is_some_and(Gates::active)
            || self
                .nodes
                .iter()
                .any(|node| !node.fader.iter().all(FaderGain::is_unity))
        {
            return None;
        }
        let count = channels.len();
        for (node, id) in self.nodes.iter().zip(channels) {
            let FeedInput::Source { index, .. } = self.audible[node.audible.0 as usize].input
            else {
                return None;
            };
            if self.sources[index as usize] != SourceId::Channel(id?.0.into()) {
                return None;
            }
        }
        let (blocks, _) =
            self.buffers[..count * 4 * crate::BLOCK].as_chunks_mut::<{ crate::BLOCK }>();
        let (stereo, _) = blocks.as_chunks_mut::<2>();
        Some(stereo)
    }

    /// Call after a successful render of `frames` samples, whose taps the guard has checked.
    pub(crate) fn post_fader_peaks(&self, track: MixerTrackId, frames: usize) -> Option<[f32; 2]> {
        if track == MASTER {
            return None;
        }
        let index = self
            .track_nodes
            .binary_search_by_key(&track, |&(id, _)| id)
            .ok()?;
        let node = self.track_nodes[index].1 as usize;
        let left = (4 * node + 2) * self.max_frames;
        let right = left + self.max_frames;
        let mut peak = [0.0f32; 2];
        for (&l, &r) in self.buffers[left..left + frames]
            .iter()
            .zip(&self.buffers[right..right + frames])
        {
            peak[0] = peak[0].max(l.abs());
            peak[1] = peak[1].max(r.abs());
        }
        Some(peak)
    }

    /// The exact source identities each render must supply, in this order.
    pub fn source_order(&self) -> &[SourceId] {
        &self.sources
    }

    pub(crate) fn set_track_gain(&mut self, gain: TrackGain) {
        let Some(index) = self.track_index(gain.track) else {
            return;
        };
        let fader = &mut self.nodes[index as usize].fader;
        fader[0].retarget(gain.left, self.fader_samples);
        fader[1].retarget(gain.right, self.fader_samples);
    }

    pub(super) fn track_index(&self, id: MixerTrackId) -> Option<u32> {
        let at = self
            .track_nodes
            .binary_search_by_key(&id, |&(id, _)| id)
            .ok()?;
        Some(self.track_nodes[at].1)
    }

    /// With no detector feeds, each stage starts at the gather plus the preceding
    /// inserts' actual latency. Test the old equations against the candidate arrivals
    /// by track ID. The old graph is acyclic, so a match proves the old timing too.
    /// Instance sources arrive at zero and cannot change either gather maximum.
    fn equal_reroute_timing(&self, old: &CompiledMixer, site: RouteMove) -> Option<bool> {
        if self.master_latency == Some(0) {
            // Every track reaches Master, so all gathers, stage intervals and taps are zero.
            return Some(true);
        }
        let mut arrivals: Vec<(u64, u64)> = reserved(self.nodes.len()).ok()?;
        let stride = 4 * self.max_frames;
        for node in &self.nodes {
            let gather = span(&self.audible, node.audible)
                .iter()
                .filter_map(|feed| match feed.input {
                    FeedInput::Tap { at, .. } => Some(arrivals[at as usize / stride].1),
                    FeedInput::Source { .. } => None,
                })
                .max()
                .unwrap_or(0);
            let tap = self.inserts[node.inserts.0 as usize..node.inserts.1 as usize]
                .iter()
                .fold(gather, |at, slot| at + u64::from(slot.latency));
            arrivals.push((gather, tap));
        }
        let arrival = |track| arrivals[self.track_index(track).expect("unchanged track") as usize];
        let source_tap = arrival(site.source).1;
        Some(
            source_tap <= arrival(site.from).0
                && arrival(site.from).0 == arrival(site.to).0
                && old.tracks.iter().all(|track| {
                    let old_gather = track
                        .inputs
                        .iter()
                        .filter_map(|input| input.from.map(|from| arrival(from).1))
                        .max()
                        .unwrap_or(0);
                    old_gather == arrival(track.track.id).0
                }),
        )
    }

    /// Check the exact revision's kernels before transition-specific adoption. A
    /// retired Instance can still own queued audio despite disappearing from the mirror.
    pub(super) fn can_carry_transition(
        &self,
        old: &Self,
        survivors: &[InsertId],
        kind: &mut TransitionKind,
    ) -> bool {
        match kind {
            TransitionKind::TerminalLatency(fade) => return fade.bind(self, old, survivors),
            // Graph sets the incoming fade only after the armed FIFO head matches at
            // the swap. Its binding already validated the exact kernels' Master interval.
            TransitionKind::CompensatedMain(fade) => return fade.incoming.is_some(),
            _ => {}
        }
        if self.validate_transfer(old, survivors, true).is_err()
            || !self.detector.is_empty()
            || !old.detector.is_empty()
            || self
                .inserts
                .iter()
                .chain(&old.inserts)
                .any(|slot| slot.delay.is_some())
        {
            return false;
        }
        let edit_matches = match kind {
            TransitionKind::RemoveInsert { site, .. } => {
                self.delays.same_histories(&old.delays)
                    && old.track_index(site.track).is_some_and(|node| {
                        let (start, end) = old.nodes[node as usize].inserts;
                        old.inserts[start as usize..end as usize]
                            .get(site.offset)
                            .is_some_and(|slot| slot.id == site.insert && slot.latency == 0)
                    })
            }
            TransitionKind::Reroute(route) => {
                let Some(node) = old.nodes.get(route.previous_node) else {
                    return false;
                };
                let (start, end) = node.audible;
                let Some(departing) = old
                    .audible
                    .get(start as usize..end as usize)
                    .and_then(|feeds| feeds.get(route.departing_offset))
                else {
                    return false;
                };
                let Some(arriving) = self.audible.get(route.arriving_feed) else {
                    return false;
                };
                let (arriving, departing) = (arriving.delay, departing.delay);
                self.master_latency == old.master_latency
                    && self
                        .delays
                        .reroute_histories(&old.delays, arriving, departing, route.site)
            }
            TransitionKind::TerminalLatency(_) | TransitionKind::CompensatedMain(_) => false,
        };
        // The admitted edit preserves the signal history up to the ramp boundary.
        // For a latent dry FIFO, also require the same actual source set and storage
        // capacity so the existing carry can preserve both history and the bypass ramp.
        let same_sources = self.sources == old.sources;
        edit_matches
            && self.bypass.iter().all(|bypass| {
                let insert = self.inserts[bypass.slot].id;
                let Ok(slot) = find(&old.keys, insert) else {
                    return false;
                };
                let Ok(index) = old.bypass.binary_search_by_key(&slot, |bypass| bypass.slot) else {
                    return false;
                };
                match (&bypass.history, &old.bypass[index].history) {
                    (None, None) => true,
                    (Some(new), Some(prior)) => {
                        same_sources
                            && matches!((new.bytes(), prior.bytes()), (Ok(a), Ok(b)) if a == b)
                    }
                    _ => false,
                }
            })
    }

    pub(super) fn prepare_reroute(
        &self,
        site: RouteMove,
        old: &CompiledMixer,
        controls: Option<&MixerControls>,
        order: Vec<u32>,
    ) -> Result<Option<RouteFade>, crate::ControlError> {
        use crate::ControlError::{BuildFailed, Rejected};
        let old_track = |id| {
            old.tracks
                .binary_search_by_key(&id, |track| track.track.id)
                .map_err(|_| Rejected)
        };
        let departing = &old.tracks[old_track(site.from)?].inputs;
        let arriving = &old.tracks[old_track(site.to)?].inputs;
        let edge = InputId::Main(site.source);
        let departing_offset = departing
            .binary_search_by_key(&edge, |input| input.id)
            .map_err(|_| Rejected)?;
        let arriving_offset = arriving.partition_point(|input| input.id < edge);
        let departing_node = self.track_index(site.from).ok_or(Rejected)?;
        let arriving_node = self.track_index(site.to).ok_or(Rejected)?;
        let source_node = self.track_index(site.source).ok_or(Rejected)?;
        let arriving_feed = self.nodes[arriving_node as usize].audible.0 as usize + arriving_offset;
        if !self.equal_reroute_timing(old, site).ok_or(BuildFailed)? {
            return Ok(None);
        }

        let previous_node = old
            .levels
            .iter()
            .flatten()
            .position(|&id| id == site.from)
            .ok_or(Rejected)?;
        if let (Some(controls), Some(gates)) = (controls, &self.gates)
            && !controls.soloed_tracks.is_empty()
        {
            let mut old_order = reserved(old.tracks.len()).map_err(|_| BuildFailed)?;
            let mut old_nodes = BTreeMap::new();
            for &id in old.levels.iter().flatten() {
                old_nodes.insert(id, old_order.len());
                old_order.push(old_track(id)?);
            }
            let plan =
                GatePlan::new(controls, old, &old_order, &old_nodes).map_err(|_| BuildFailed)?;
            for &(track, node) in &self.track_nodes {
                let previous = old_nodes[&track];
                let old_inputs = &old.tracks[old_order[previous]].inputs;
                let new_gates = span(&gates.audible, self.nodes[node as usize].audible);
                for gate in new_gates {
                    if track == site.to && gate.id == edge {
                        continue;
                    }
                    let old_open =
                        if let Ok(index) = old_inputs.binary_search_by_key(&gate.id, |i| i.id) {
                            plan.audible_open(&old_inputs[index], previous, &old_nodes)
                        } else if matches!(gate.id, InputId::Source(SourceId::Instance(_))) {
                            // Engine-owned channel aliases are source feeds at this destination.
                            let input = Input {
                                id: gate.id,
                                from: None,
                                tap: Tap::PostFader,
                                gain: 1.0,
                            };
                            plan.audible_open(&input, previous, &old_nodes)
                        } else {
                            return Err(Rejected);
                        };
                    if gate.gain.target != f32::from(old_open) {
                        return Ok(None);
                    }
                }
            }
        }
        Ok(Some(RouteFade {
            site,
            warm: self.delays.frames(self.audible[arriving_feed].delay),
            order,
            source_tap: (4 * source_node as usize + 2) * self.max_frames,
            departing_node,
            previous_node,
            departing_offset,
            arriving_feed,
            departing_gain: FaderGain::at(1.0),
            remaining: self.fader_samples,
        }))
    }

    pub fn resources(&self) -> KernelResources {
        self.resources
    }

    /// Actual processing latency from mixer sources to the master output, when compensated.
    pub fn master_latency_frames(&self) -> Option<u64> {
        self.master_latency
    }

    /// Copy only the prepared timing facts into the controller mirror, before
    /// ownership of this kernel passes to the processor.
    pub(crate) fn prepared_latency(&self) -> super::PreparedLatency {
        super::PreparedLatency {
            master_frames: self.master_latency_frames().unwrap_or(0),
            inserts: self
                .inserts
                .iter()
                .map(|slot| ActualLatency {
                    insert: slot.id,
                    frames: slot.latency,
                })
                .collect(),
        }
    }

    pub(super) fn insert_latency_frames(&self, insert: InsertId) -> Option<u32> {
        let slot = find(&self.keys, insert).ok()?;
        Some(self.inserts[slot].latency)
    }

    pub fn max_frames(&self) -> usize {
        self.max_frames
    }

    /// Renders `transport.frames` frames into `out_l`/`out_r[..frames]`. All metadata is
    /// checked before any device or buffer changes; a zero-frame call changes nothing.
    pub fn render(
        &mut self,
        transport: &HostTransport,
        sources: &[SourceBlock<'_>],
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) -> Result<RenderReport, RenderError> {
        let n = self.validate_blocks(transport, sources, out_l, out_r)?;
        if n == 0 {
            return Ok(RenderReport::default());
        }
        Ok(self.run(
            (transport, None),
            &Blocks(sources),
            out_l,
            out_r,
            None,
            None,
        ))
    }

    fn validate_blocks(
        &self,
        transport: &HostTransport,
        sources: &[SourceBlock<'_>],
        out_l: &[f32],
        out_r: &[f32],
    ) -> Result<usize, RenderError> {
        let n = transport.frames as usize;
        if n > self.max_frames {
            return Err(RenderError::TooManyFrames {
                frames: transport.frames,
                max: self.max_frames as u32,
            });
        }
        if transport.sample_rate.to_bits() != self.sample_rate.to_bits() {
            return Err(RenderError::SampleRate);
        }
        if out_l.len() < n || out_r.len() < n {
            return Err(RenderError::OutputCapacity);
        }
        if sources.len() != self.sources.len() {
            return Err(RenderError::SourceCount {
                expected: self.sources.len() as u32,
                got: sources.len().min(u32::MAX as usize) as u32,
            });
        }
        for (i, (block, id)) in sources.iter().zip(&self.sources).enumerate() {
            if block.id != *id {
                return Err(RenderError::SourceOrder { index: i as u32 });
            }
            if block.left.len() != n || block.right.len() != n {
                return Err(RenderError::SourceLength { index: i as u32 });
            }
        }
        Ok(n)
    }

    /// Allocates source buffers matching [`Self::source_order`] for [`Self::render_pulled`].
    /// Off-thread only.
    pub fn source_buffers(&self) -> Result<SourceBuffers, PrepareError> {
        let len = self
            .sources
            .len()
            .checked_mul(2 * self.max_frames)
            .ok_or(PrepareError::Overflow)?;
        let mut ids = reserved(self.sources.len())?;
        ids.extend_from_slice(&self.sources);
        let mut data = reserved(len)?;
        data.resize(len, 0.0);
        Ok(SourceBuffers {
            ids,
            max_frames: self.max_frames,
            data,
        })
    }

    /// [`Self::render`] reading each source from `sources`, which the caller filled in place:
    /// no per-render source list is built. Refuses buffers made for another source order.
    pub fn render_pulled(
        &mut self,
        transport: &HostTransport,
        sources: &SourceBuffers,
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) -> Result<RenderReport, RenderError> {
        self.render_pulled_with_insert(transport, sources, out_l, out_r, None)
    }

    pub(crate) fn render_pulled_with_insert(
        &mut self,
        transport: &HostTransport,
        sources: &SourceBuffers,
        out_l: &mut [f32],
        out_r: &mut [f32],
        capture: Option<&mut InsertCapture>,
    ) -> Result<RenderReport, RenderError> {
        self.render_pulled_with_live_transition(transport, sources, out_l, out_r, capture, None)
    }

    #[cfg(test)]
    fn render_pulled_with_transition(
        &mut self,
        transport: &HostTransport,
        sources: &SourceBuffers,
        out_l: &mut [f32],
        out_r: &mut [f32],
        capture: Option<&mut InsertCapture>,
        transition: Option<&mut MixTransition>,
    ) -> Result<RenderReport, RenderError> {
        self.render_pulled_with_live_transition(
            transport,
            sources,
            out_l,
            out_r,
            capture,
            transition.map(RenderTransition::Installed),
        )
    }

    pub(crate) fn render_pulled_with_live_transition(
        &mut self,
        transport: &HostTransport,
        sources: &SourceBuffers,
        out_l: &mut [f32],
        out_r: &mut [f32],
        capture: Option<&mut InsertCapture>,
        transition: Option<RenderTransition<'_>>,
    ) -> Result<RenderReport, RenderError> {
        self.render_pulled_with_clock(
            (transport, None),
            sources,
            out_l,
            out_r,
            capture,
            transition,
        )
    }

    pub(crate) fn render_pulled_with_clock(
        &mut self,
        (transport, history): (&HostTransport, Option<&ClockHistory>),
        sources: &SourceBuffers,
        out_l: &mut [f32],
        out_r: &mut [f32],
        mut capture: Option<&mut InsertCapture>,
        transition: Option<RenderTransition<'_>>,
    ) -> Result<RenderReport, RenderError> {
        if let Some(capture) = &mut capture {
            capture.peaks = None;
        }
        let n = transport.frames as usize;
        if n > self.max_frames {
            return Err(RenderError::TooManyFrames {
                frames: transport.frames,
                max: self.max_frames as u32,
            });
        }
        if transport.sample_rate.to_bits() != self.sample_rate.to_bits() {
            return Err(RenderError::SampleRate);
        }
        if out_l.len() < n || out_r.len() < n {
            return Err(RenderError::OutputCapacity);
        }
        if sources.ids.len() != self.sources.len() {
            return Err(RenderError::SourceCount {
                expected: self.sources.len() as u32,
                got: sources.ids.len().min(u32::MAX as usize) as u32,
            });
        }
        if let Some(i) = sources
            .ids
            .iter()
            .zip(&self.sources)
            .position(|(a, b)| a != b)
        {
            return Err(RenderError::SourceOrder { index: i as u32 });
        }
        if sources.max_frames < n {
            return Err(RenderError::SourceLength { index: 0 });
        }
        if n == 0 {
            return Ok(RenderReport::default());
        }
        Ok(self.run(
            (transport, history),
            &Pulled(sources, n),
            out_l,
            out_r,
            capture,
            transition,
        ))
    }

    fn insert_meter_slot(
        &self,
        target: InsertMeterTarget,
        transition: Option<&MixTransition>,
    ) -> Option<(usize, usize)> {
        // Only the compensated kernel measures insert processing latency.
        self.master_latency?;
        let index = self
            .track_nodes
            .binary_search_by_key(&target.track, |&(id, _)| id)
            .ok()?;
        let node = self.track_nodes[index].1 as usize;
        let slot = find(&self.keys, target.insert).ok()?;
        let (start, end) = self.nodes[node].inserts;
        ((start as usize..end as usize).contains(&slot)
            && (self.inserts[slot].latency == 0 || transition.is_none_or(MixTransition::done)))
        .then_some((node, slot))
    }

    /// The validated render core shared by both source forms.
    fn run(
        &mut self,
        (transport, history): (&HostTransport, Option<&ClockHistory>),
        sources: &dyn SourceView,
        out_l: &mut [f32],
        out_r: &mut [f32],
        mut capture: Option<&mut InsertCapture>,
        transition: Option<RenderTransition<'_>>,
    ) -> RenderReport {
        let n = transport.frames as usize;
        let mut weights = [0.0; MAX_BLOCK];
        let mut order = None;
        let mut removal = None;
        let mut route_gather = None;
        let mut terminal = None;
        let (mut installed, mut main_fade) = match transition {
            Some(RenderTransition::Installed(owner)) => (Some(owner), None),
            Some(RenderTransition::BeforeInstall(fade)) => (None, Some(fade)),
            None => (None, None),
        };
        // BeforeInstall still renders the old insert path. An installed transition may
        // finish below, but this entire block belongs to it for meter selection.
        let selected = capture
            .as_ref()
            .and_then(|capture| self.insert_meter_slot(capture.target, installed.as_deref()));
        if let Some(owner) = installed.as_deref_mut().filter(|owner| !owner.done()) {
            match &mut owner.kind {
                TransitionKind::RemoveInsert { site, dry } => {
                    if let (Some(track), Some(old)) =
                        (self.track_index(site.track), &mut owner.outgoing)
                    {
                        removal = Some((track as usize, old.kernel.removed_slot(*site, dry)));
                    }
                }
                TransitionKind::Reroute(route) => {
                    // Keep the departing queue audible until the arriving FIFO has
                    // reached the same source age. The endpoint uses the ordinary gather.
                    let warm = n.min(route.warm);
                    route.warm -= warm;
                    let prefix = warm + (n - warm).min(route.remaining.saturating_sub(1) as usize);
                    let duration = self.fader_samples;
                    let elapsed = duration - route.remaining;
                    for (i, weight) in weights[warm..prefix].iter_mut().enumerate() {
                        *weight = (elapsed + i as u32 + 1) as f32 / duration as f32;
                    }
                    route.remaining = route.remaining.saturating_sub((n - warm) as u32);
                    order = Some(route.order.as_slice());
                    let departing_ring = owner.outgoing.as_mut().and_then(|old| {
                        let kernel = &mut old.kernel;
                        let feeds =
                            span(&kernel.audible, kernel.nodes[route.previous_node].audible);
                        let delay = feeds[route.departing_offset].delay;
                        kernel.delays.ring(delay)
                    });
                    route_gather = Some(RouteGather {
                        source_tap: route.source_tap,
                        departing_node: route.departing_node,
                        departing_offset: route.departing_offset,
                        arriving_feed: route.arriving_feed,
                        departing_gain: &mut route.departing_gain,
                        departing_ring,
                        arriving_weights: &weights[..prefix],
                    });
                }
                TransitionKind::TerminalLatency(fade) => {
                    if let Some(old) = &mut owner.outgoing {
                        terminal = fade.render(&mut old.kernel, n);
                    }
                }
                TransitionKind::CompensatedMain(fade) => {
                    main_fade = fade.incoming;
                    if main_fade.is_some_and(|gain| gain.finished(transport.frame + n as u64)) {
                        fade.incoming = None;
                    }
                }
            }
        }
        let stage_sources = StageSources::History(match history {
            Some(history) => history,
            None => {
                self.local_clock.push(*transport);
                &self.local_clock
            }
        });
        let mf = self.max_frames;
        let stride = 4 * mf;
        let node_count = self.nodes.len();
        let (taps, scratch) = self.buffers.split_at_mut(node_count * stride);
        let mut terminal_fault = false;
        let mut render_node = |k: usize| {
            let at = k * stride;
            let (before, rest) = taps.split_at_mut(at);
            let (tap, after) = rest.split_at_mut(stride);
            let upstream = UpstreamTaps {
                before,
                after,
                after_at: at + stride,
                max_frames: mf,
            };
            let node = &mut self.nodes[k];
            let audible = span(&self.audible, node.audible);
            let inserts = span_mut(&mut self.inserts, node.inserts);
            let detector = node.detector;
            let (audible_gates, detector_gates) =
                self.gates.as_mut().map_or((None, None), |gates| {
                    (
                        Some(span_mut(&mut gates.audible, node.audible)),
                        Some(span_mut(&mut gates.detector, detector)),
                    )
                });
            let arrival = route_gather.as_ref().and_then(|route| {
                let offset = route.arriving_feed.checked_sub(node.audible.0 as usize)?;
                (offset < audible.len()).then_some((offset, route.arriving_weights))
            });
            let destination = Destination {
                fader: &mut node.fader,
                audible,
                audible_gates,
                insert_start: node.inserts.0 as usize,
                inserts,
                bypass: span_mut(&mut self.bypass, node.bypass),
                detector_start: detector.0 as usize,
                detector: span(&self.detector, detector),
                detector_gates,
                delays: self.delays.render_span(node.delays),
                tap,
            };
            let render = DestinationRender {
                transport,
                stage_sources,
                sources,
                fader_samples: self.fader_samples,
                capture: selected
                    .filter(|&(node, _)| node == k)
                    .zip(capture.as_deref_mut())
                    .map(|((_, slot), capture)| (slot, capture)),
                removal: removal
                    .as_mut()
                    .filter(|(track, _)| *track == k)
                    .map(|(_, slot)| slot),
                departure: route_gather
                    .as_mut()
                    .filter(|route| route.departing_node as usize == k),
                arrival,
            };
            let latency_node = terminal
                .as_mut()
                .filter(|_| !terminal_fault)
                .and_then(|fade| {
                    if fade.edited == k {
                        Some((TerminalNode::Edited, fade))
                    } else if k == node_count - 1 {
                        Some((TerminalNode::Master, fade))
                    } else {
                        None
                    }
                });
            let faults = Self::render_destination_with_latency(
                destination,
                &upstream,
                mf,
                scratch,
                render,
                latency_node,
                main_fade.filter(|_| k == node_count - 1),
            );
            terminal_fault |= terminal.is_some() && faults != 0;
            faults
        };
        let mut silenced = 0;
        if let Some(order) = order {
            for &node in order {
                silenced += render_node(node as usize);
            }
        } else {
            for node in 0..node_count {
                silenced += render_node(node);
            }
        }
        if terminal_fault && let Some(owner) = installed {
            owner.stop();
        }
        self.write_master(n, out_l, out_r);
        RenderReport {
            frames: n as u32,
            silenced,
        }
    }

    fn write_master(&mut self, n: usize, out_l: &mut [f32], out_r: &mut [f32]) {
        let mf = self.max_frames;
        // Master is the final node (checked in prepare).
        let master = (4 * (self.nodes.len() - 1) + 2) * mf;
        let l = &self.buffers[master..master + n];
        let r = &self.buffers[master + mf..master + mf + n];
        if let Some(gates) = &mut self.gates
            && !gates.master.is_unity()
        {
            for i in 0..n {
                let gain = gates.master.next(self.fader_samples);
                out_l[i] = l[i] * gain;
                out_r[i] = r[i] * gain;
            }
        } else {
            out_l[..n].copy_from_slice(l);
            out_r[..n].copy_from_slice(r);
        }
    }

    /// Renders one canonical destination into its own tap and bypass spans. Either
    /// schedule must have produced the destination's upstream taps before this call.
    fn render_destination(
        destination: Destination<'_>,
        taps: &impl TapView,
        mf: usize,
        scratch: &mut [f32],
        render: DestinationRender<'_, '_>,
    ) -> u32 {
        Self::render_destination_with_latency(destination, taps, mf, scratch, render, None, None)
    }

    fn render_destination_with_latency(
        mut destination: Destination<'_>,
        taps: &impl TapView,
        mf: usize,
        scratch: &mut [f32],
        mut render: DestinationRender<'_, '_>,
        mut terminal: Option<(TerminalNode, &mut TerminalRender<'_>)>,
        main_fade: Option<MainFeedFade>,
    ) -> u32 {
        let transport = render.transport;
        let n = transport.frames as usize;
        let duration = render.fader_samples;
        let (wl, scratch) = scratch.split_at_mut(mf);
        let (wr, scratch) = scratch.split_at_mut(mf);
        let (dl, scratch) = scratch.split_at_mut(mf);
        let (dr, dry) = scratch.split_at_mut(mf);
        let (wl, wr, dl, dr) = (&mut wl[..n], &mut wr[..n], &mut dl[..n], &mut dr[..n]);
        wl.fill(0.0);
        wr.fill(0.0);
        if let Some((TerminalNode::Master, terminal)) = &mut terminal {
            terminal.gather(&mut destination, taps, render.sources, (wl, wr), duration);
        } else {
            let feeds = destination.audible;
            let mut target = StereoSum {
                left: wl,
                right: wr,
            };
            for (offset, feed) in feeds.iter().enumerate() {
                if let Some(route) = &mut render.departure
                    && route.departing_offset == offset
                {
                    route.depart(taps, &mut target, duration);
                }
                let mut gate = destination
                    .audible_gates
                    .as_deref_mut()
                    .map(|gates| &mut gates[offset].gain);
                let (l, r, gain) = match feed.input {
                    FeedInput::Tap { at, gain } => {
                        let (l, r) = taps.block(at as usize, n);
                        (l, r, gain)
                    }
                    FeedInput::Source { index, gain } => {
                        let (l, r) = render.sources.block(index as usize);
                        (l, r, gain)
                    }
                };
                if let Some((_, weights)) =
                    render.arrival.filter(|(arriving, _)| *arriving == offset)
                    && !weights.is_empty()
                {
                    target.weighted(
                        weights,
                        false,
                        (destination.delays.ring(feed.delay), gate.as_deref_mut()),
                        (l, r),
                        gain,
                        duration,
                    );
                    let end = weights.len();
                    StereoSum {
                        left: &mut target.left[end..],
                        right: &mut target.right[end..],
                    }
                    .feed(
                        &mut destination.delays,
                        feed.delay,
                        gate,
                        (&l[end..], &r[end..]),
                        gain,
                        duration,
                    );
                    continue;
                }
                if let Some(fade) = main_fade.filter(|fade| fade.affects(offset)) {
                    target.faded_feed(
                        destination.delays.ring(feed.delay),
                        gate,
                        (l, r),
                        gain,
                        duration,
                        (fade, transport.frame),
                    );
                } else {
                    target.feed(
                        &mut destination.delays,
                        feed.delay,
                        gate,
                        (l, r),
                        gain,
                        duration,
                    );
                }
            }
            if let Some(route) = &mut render.departure
                && route.departing_offset == feeds.len()
            {
                route.depart(taps, &mut target, duration);
            }
        }
        let mut edited = match &mut terminal {
            Some((TerminalNode::Edited, terminal)) => Some(terminal),
            _ => None,
        };
        let mut bypass = destination.bypass.iter_mut().peekable();
        let mut hidden_wet_fault = false;
        for (offset, slot) in destination.inserts.iter_mut().enumerate() {
            let index = destination.insert_start + offset;
            let mut latency_edit = edited.as_mut().filter(|fade| offset == fade.offset);
            if let Some(fade) = &mut latency_edit {
                if fade.adding {
                    fade.save_prefix(wl, wr);
                } else {
                    hidden_wet_fault |=
                        fade.render_removed(transport, render.stage_sources, wl, wr);
                    fade.blend_slot_output(wl, wr);
                }
            }
            if let Some(removed) = &mut render.removal
                && removed.offset == offset
            {
                hidden_wet_fault |=
                    removed.render(transport, render.stage_sources, wl, wr, (dl, dr));
            }
            destination.delays.apply(slot.delay, wl, wr);
            let measure = render
                .capture
                .as_ref()
                .is_some_and(|(slot, _)| *slot == index);
            let mut before = if measure && slot.latency == 0 {
                stereo_peaks(wl, wr)
            } else {
                None
            };
            let d0 = slot.detector.0 as usize - destination.detector_start;
            let d1 = slot.detector.1 as usize - destination.detector_start;
            let sidechain = if d0 == d1 {
                None
            } else {
                dl.fill(0.0);
                dr.fill(0.0);
                for (offset, feed) in destination.detector[d0..d1].iter().enumerate() {
                    if let FeedInput::Tap { at, gain } = feed.input {
                        let (l, r) = taps.block(at as usize, n);
                        let gate = destination
                            .detector_gates
                            .as_deref_mut()
                            .map(|gates| &mut gates[d0 + offset].gain);
                        let mut target = StereoSum {
                            left: dl,
                            right: dr,
                        };
                        target.feed(
                            &mut destination.delays,
                            feed.delay,
                            gate,
                            (l, r),
                            gain,
                            duration,
                        );
                    }
                }
                Some((&dl[..], &dr[..]))
            };
            slot.set_block_clock(transport);
            if let Some(bypass) = bypass.next_if(|state| state.slot == index) {
                let (dry_l, dry_r) = dry.split_at_mut(mf);
                let (dry_l, dry_r) = (&mut dry_l[..n], &mut dry_r[..n]);
                // Check before advancing the ring: every returned sample must have history.
                let measure_dry = measure
                    && slot.latency != 0
                    && bypass.history.as_ref().is_some_and(Ring::is_primed);
                bypass.capture(wl, wr, dry_l, dry_r);
                if measure_dry {
                    before = stereo_peaks(dry_l, dry_r);
                }
                slot.process_stage(transport, render.stage_sources, (wl, wr), sidechain);
                hidden_wet_fault |= bypass.mix(duration, wl, wr, dry_l, dry_r);
            } else {
                slot.process_stage(transport, render.stage_sources, (wl, wr), sidechain);
            }
            if let Some(before) = before
                && let Some((_, capture)) = &mut render.capture
                && let Some(after) = stereo_peaks(wl, wr)
            {
                capture.peaks = Some(InsertPeaks { before, after });
            }
            if let Some(fade) = latency_edit
                && fade.adding
                && fade.shared_suffix
            {
                hidden_wet_fault |= wl.iter().chain(wr.iter()).any(|x| !x.is_finite());
                fade.blend_slot_output(wl, wr);
            }
        }
        if let Some(removed) = render.removal
            && removed.offset == destination.inserts.len()
        {
            hidden_wet_fault |= removed.render(transport, render.stage_sources, wl, wr, (dl, dr));
        }
        if let Some(terminal) = &mut edited
            && !terminal.adding
            && !terminal.shared_suffix
        {
            hidden_wet_fault |= terminal.render_removed(transport, render.stage_sources, wl, wr);
        }
        let (pre, post) = destination.tap.split_at_mut(2 * mf);
        let (pre_l, pre_r) = pre.split_at_mut(mf);
        let (post_l, post_r) = post.split_at_mut(mf);
        let (pre_l, pre_r) = (&mut pre_l[..n], &mut pre_r[..n]);
        let (post_l, post_r) = (&mut post_l[..n], &mut post_r[..n]);
        pre_l.copy_from_slice(wl);
        pre_r.copy_from_slice(wr);
        let old_finite = if let Some(terminal) = edited.filter(|fade| !fade.shared_suffix) {
            terminal.apply_fader(duration, destination.fader, [wl, wr], [post_l, post_r])
        } else {
            destination.fader[0].apply(duration, wl, post_l);
            destination.fader[1].apply(duration, wr, post_r);
            true
        };
        let finite = pre_l
            .iter()
            .chain(pre_r.iter())
            .chain(post_l.iter())
            .chain(post_r.iter())
            .all(|x| x.is_finite());
        if hidden_wet_fault || !finite || !old_finite {
            if let Some((_, capture)) = &mut render.capture {
                capture.peaks = None;
            }
            pre_l.fill(0.0);
            pre_r.fill(0.0);
            post_l.fill(0.0);
            post_r.fill(0.0);
            destination.delays.clear();
            // The moved Main ring belongs to the transition's outgoing kernel,
            // but is also part of this destination's input history.
            if let Some(route) = render.departure
                && let Some(ring) = route.departing_ring.as_deref_mut()
            {
                ring.clear();
            }
            for slot in destination.inserts {
                slot.reset();
            }
            destination.bypass.iter_mut().for_each(BypassState::reset);
            return 1;
        }
        0
    }

    fn removed_slot<'a>(
        &'a mut self,
        site: RemovalSite,
        dry: &'a mut crate::graph::Ramp,
    ) -> RemovedSlot<'a> {
        let at = find(&self.keys, site.insert).ok();
        let bypass = at
            .and_then(|at| self.bypass.binary_search_by_key(&at, |b| b.slot).ok())
            .map(|b| &mut self.bypass[b]);
        RemovedSlot {
            offset: site.offset,
            insert: at.map(|at| &mut self.inserts[at]),
            bypass,
            dry,
            fader_samples: self.fader_samples,
        }
    }

    /// Swaps matching devices and compatible compensation histories with the previous
    /// kernel. The device list must be strictly increasing and agree on identity and
    /// actual latency. On refusal nothing moves. Real-time safe.
    pub fn transfer_from(
        &mut self,
        old: &mut PreparedMixer,
        inserts: &[InsertId],
    ) -> Result<(), TransferError> {
        self.validate_transfer(old, inserts, true)?;
        self.swap_survivors(old, inserts, &[], None);
        Ok(())
    }

    /// Both kernels were prepared from their canonical parameter banks. A survivor whose
    /// latency changes keeps the candidate's freshly prepared device and parameters.
    /// Only equal-latency survivors receive deltas. Nothing renders between these writes.
    pub(super) fn adopt_prepared(
        &mut self,
        old: &mut PreparedMixer,
        inserts: &[InsertId],
        params: &[(InsertId, u32, f32)],
        transition: Option<&mut TransitionKind>,
    ) {
        if self.validate_transfer(old, inserts, false).is_ok() {
            self.swap_survivors(old, inserts, params, transition);
            self.carry_faders(old);
        }
    }

    fn carry_faders(&mut self, old: &PreparedMixer) {
        let mut previous = old.track_nodes.iter().copied().peekable();
        for &(id, new_index) in &self.track_nodes {
            while previous.next_if(|&(old_id, _)| old_id < id).is_some() {}
            if let Some((_, old_index)) = previous.next_if(|&(old_id, _)| old_id == id) {
                let new = &mut self.nodes[new_index as usize].fader;
                let old = old.nodes[old_index as usize].fader;
                for (gain, mut carried) in new.iter_mut().zip(old) {
                    carried.retarget(gain.target, self.fader_samples);
                    *gain = carried;
                }
            }
        }
    }

    fn validate_transfer(
        &self,
        old: &PreparedMixer,
        inserts: &[InsertId],
        require_same_latency: bool,
    ) -> Result<(), TransferError> {
        if old.sample_rate.to_bits() != self.sample_rate.to_bits() {
            return Err(TransferError::SampleRate);
        }
        if old.master_latency.is_some() != self.master_latency.is_some() {
            return Err(TransferError::CompensationMode);
        }
        for (i, &id) in inserts.iter().enumerate() {
            if i > 0 && inserts[i - 1] >= id {
                return Err(TransferError::Unordered);
            }
            let (Ok(a), Ok(b)) = (find(&self.keys, id), find(&old.keys, id)) else {
                return Err(TransferError::Missing(id));
            };
            if self.inserts[a].identity != old.inserts[b].identity {
                return Err(TransferError::Identity(id));
            }
            if require_same_latency && self.inserts[a].latency != old.inserts[b].latency {
                return Err(TransferError::Latency(id));
            }
        }
        Ok(())
    }

    fn compatible_slots(&self, old: &PreparedMixer, id: InsertId) -> Option<(usize, usize)> {
        let a = find(&self.keys, id).ok()?;
        let b = find(&old.keys, id).ok()?;
        (self.inserts[a].latency == old.inserts[b].latency).then_some((a, b))
    }

    fn swap_survivors(
        &mut self,
        old: &mut PreparedMixer,
        inserts: &[InsertId],
        params: &[(InsertId, u32, f32)],
        transition: Option<&mut TransitionKind>,
    ) {
        let mut params = params.iter().copied().peekable();
        for &id in inserts {
            let slots = self.compatible_slots(old, id);
            if let Some((a, b)) = slots {
                let slot = &mut self.inserts[a];
                let prior = &mut old.inserts[b];
                std::mem::swap(&mut slot.device, &mut prior.device);
                std::mem::swap(&mut slot.missed_input, &mut prior.missed_input);
                // Zero-age survivors keep the source clock, including any pending
                // reset from an earlier edit. The exact overlap binds also prove age.
                if slot.stage_arrival == prior.stage_arrival
                    && (slot.stage_arrival == Some(0)
                        || matches!(
                            transition,
                            Some(TransitionKind::TerminalLatency(_) | TransitionKind::Reroute(_))
                        ))
                {
                    slot.carry_stage_clock(prior);
                } else {
                    slot.restart_stage_clock();
                }
            }
            // Deltas and survivors are both ordered by insert ID.
            while let Some((target, index, value)) = params.next_if(|(target, ..)| *target <= id) {
                if let Some((a, _)) = slots
                    && id == target
                {
                    let slot = &mut self.inserts[a];
                    // Finish any omitted input using the parameter bank from before this edit.
                    slot.advance_missed_input();
                    slot.device.set_param(index, value);
                }
            }
        }
        self.delays.transfer_from(&mut old.delays);
        match transition {
            Some(TransitionKind::TerminalLatency(_)) => self.carry_terminal_controls(old),
            Some(TransitionKind::Reroute(route)) => self.carry_reroute_controls(old, route),
            Some(TransitionKind::RemoveInsert { site, .. }) if !self.paths.is_empty() => {
                self.carry_controls(old, inserts, Some(*site), false);
            }
            Some(TransitionKind::CompensatedMain(fade)) if !self.paths.is_empty() => {
                let compatible = fade
                    .incoming
                    .is_some_and(MainFeedFade::carries_master_interval);
                self.carry_controls(old, inserts, None, compatible);
            }
            _ if !self.paths.is_empty() => self.carry_controls(old, inserts, None, false),
            _ => {}
        }
    }

    fn carry_reroute_controls(&mut self, old: &mut Self, route: &mut RouteFade) {
        if let (Some(new), Some(prior)) = (&mut self.gates, &old.gates) {
            let departed =
                old.nodes[route.previous_node].audible.0 as usize + route.departing_offset;
            route.departing_gain = prior.audible[departed].gain;
            new.master = prior.master;
            for (&(_, node), &(_, previous)) in self.track_nodes.iter().zip(&old.track_nodes) {
                let begin = self.nodes[node as usize].audible.0 as usize;
                let next = span_mut(&mut new.audible, self.nodes[node as usize].audible);
                let mut old_gates = span(&prior.audible, old.nodes[previous as usize].audible)
                    .iter()
                    .peekable();
                for (offset, gate) in next.iter_mut().enumerate() {
                    if begin + offset == route.arriving_feed {
                        continue;
                    }
                    while old_gates.next_if(|prior| prior.id < gate.id).is_some() {}
                    if let Some(prior) = old_gates.next_if(|prior| prior.id == gate.id) {
                        gate.gain = prior.gain;
                    }
                }
            }
        }
        for bypass in &mut self.bypass {
            let insert = self.inserts[bypass.slot].id;
            let Ok(slot) = find(&old.keys, insert) else {
                continue;
            };
            if let Ok(index) = old.bypass.binary_search_by_key(&slot, |bypass| bypass.slot) {
                bypass.transfer_from(&mut old.bypass[index], self.fader_samples);
            }
        }
    }

    /// Compare the signal-producing prefix of each chain in execution order. A retargeted
    /// upstream send or replaced predecessor can invalidate dry history even when the
    /// slot itself, its immediate predecessor and its latency all match.
    fn carry_controls(
        &mut self,
        old: &mut Self,
        survivors: &[InsertId],
        removal: Option<RemovalSite>,
        preserve_master_bypass: bool,
    ) {
        let carry_control_history = !self.bypass.is_empty()
            || self.gates.as_ref().is_some_and(Gates::active)
            || old.gates.as_ref().is_some_and(Gates::active);
        if !carry_control_history && self.clock_arrivals.is_empty() {
            return;
        }
        if carry_control_history && let (Some(new), Some(old)) = (&mut self.gates, &old.gates) {
            carry_gain(&mut new.master, old.master, self.fader_samples);
        }
        let stride = 4 * self.max_frames;
        for i in 0..self.nodes.len() {
            let node = self.nodes[i];
            let track = self.paths[i].track;
            let previous_index = old
                .track_nodes
                .binary_search_by_key(&track, |(id, _)| *id)
                .ok()
                .map(|j| old.track_nodes[j].1);
            self.paths[i].previous = previous_index;
            let previous = previous_index.map(|j| old.nodes[j as usize]);
            let audible = span(&self.audible, node.audible);
            // A clock-only continuity walk preserves PCM already queued by the mixer.
            if carry_control_history {
                Self::clear_discontinuous_tap_delays(
                    audible,
                    &self.paths,
                    stride,
                    &mut self.delays,
                );
            }
            if carry_control_history
                && let (Some(previous), Some(new), Some(prior)) =
                    (previous, &mut self.gates, &old.gates)
            {
                RouteSpan {
                    feeds: audible,
                    delays: &self.delays,
                    half_stride: 2 * self.max_frames,
                }
                .carry_gates(
                    span_mut(&mut new.audible, node.audible),
                    &RouteSpan {
                        feeds: span(&old.audible, previous.audible),
                        delays: &old.delays,
                        half_stride: 2 * old.max_frames,
                    },
                    span(&prior.audible, previous.audible),
                    &self.paths,
                    self.fader_samples,
                );
            }
            let mut continues = previous.is_some_and(|previous| {
                // A matched duck changes one feed's amplitude at a fixed Master arrival.
                // Keep the Master dry history of that shaped sum. Only a removal can
                // carry the histories of nodes whose retired instance aliases differ.
                (preserve_master_bypass && track == MASTER)
                    || removal.is_some()
                    || (same_gate_ids(
                        self.gates
                            .as_ref()
                            .map(|gates| span(&gates.audible, node.audible)),
                        old.gates
                            .as_ref()
                            .map(|gates| span(&gates.audible, previous.audible)),
                    ) && self.same_feeds(audible, old, span(&old.audible, previous.audible)))
            });
            let chain = node.inserts.0 as usize..node.inserts.1 as usize;
            let chain_len = chain.len();
            let old_range = previous.map_or(0..0, |previous| {
                previous.inserts.0 as usize..previous.inserts.1 as usize
            });
            let old_start = old_range.start;
            let old_chain = &old.inserts[old_range];
            let removed_offset = removal
                .filter(|site| site.track == track)
                .map(|site| site.offset);
            for (offset, index) in chain.enumerate() {
                let slot = &self.inserts[index];
                let detector = &self.detector[slot.detector.0 as usize..slot.detector.1 as usize];
                if carry_control_history {
                    Self::clear_discontinuous_tap_delays(
                        detector,
                        &self.paths,
                        stride,
                        &mut self.delays,
                    );
                }
                let old_offset = offset + usize::from(removed_offset.is_some_and(|i| offset >= i));
                let Some(prior) = old_chain.get(old_offset).filter(|prior| {
                    continues
                        && slot.id == prior.id
                        && slot.identity == prior.identity
                        && slot.latency == prior.latency
                        && self.delays.frames(slot.delay) == old.delays.frames(prior.delay)
                        && survivors.binary_search(&slot.id).is_ok()
                }) else {
                    if carry_control_history {
                        self.delays.clear(slot.delay);
                    }
                    continues = false;
                    continue;
                };
                if carry_control_history
                    && let (Some(new), Some(old_gates)) = (&mut self.gates, &old.gates)
                {
                    RouteSpan {
                        feeds: detector,
                        delays: &self.delays,
                        half_stride: 2 * self.max_frames,
                    }
                    .carry_gates(
                        span_mut(&mut new.detector, slot.detector),
                        &RouteSpan {
                            feeds: span(&old.detector, prior.detector),
                            delays: &old.delays,
                            half_stride: 2 * old.max_frames,
                        },
                        span(&old_gates.detector, prior.detector),
                        &self.paths,
                        self.fader_samples,
                    );
                }
                let a = self
                    .bypass
                    .binary_search_by_key(&(node.inserts.0 as usize + offset), |b| b.slot);
                let b = old
                    .bypass
                    .binary_search_by_key(&(old_start + old_offset), |b| b.slot);
                if let (Ok(a), Ok(b)) = (a, b) {
                    self.bypass[a].transfer_from(&mut old.bypass[b], self.fader_samples);
                }
                // This slot's detector is not part of its dry input, but may affect
                // its output, which is on the path of every later slot and feed.
                continues &= a.is_ok() == b.is_ok()
                    && same_gate_ids(
                        self.gates
                            .as_ref()
                            .map(|gates| span(&gates.detector, slot.detector)),
                        old.gates
                            .as_ref()
                            .map(|gates| span(&gates.detector, prior.detector)),
                    )
                    && self.same_feeds(detector, old, span(&old.detector, prior.detector));
                if continues {
                    self.inserts[index].carry_stage_clock(prior);
                }
            }
            self.paths[i].continues =
                continues && chain_len + usize::from(removed_offset.is_some()) == old_chain.len();
        }
    }

    // Compensation keys describe the immediate tap. Discard its transferred samples if
    // the signal producing that tap changed transitively, without touching other feeds.
    fn clear_discontinuous_tap_delays(
        feeds: &[Feed],
        paths: &[SignalPath],
        stride: usize,
        delays: &mut DelayBank,
    ) {
        for feed in feeds {
            if let FeedInput::Tap { at, .. } = feed.input
                && !paths[at as usize / stride].continues
            {
                delays.clear(feed.delay);
            }
        }
    }

    fn same_feeds(&self, feeds: &[Feed], old: &Self, old_feeds: &[Feed]) -> bool {
        feeds.len() == old_feeds.len()
            && feeds.iter().zip(old_feeds).all(|(a, b)| {
                self.delays.frames(a.delay) == old.delays.frames(b.delay)
                    && match (a.input, b.input) {
                        (
                            FeedInput::Source { index: a, gain },
                            FeedInput::Source { index: b, gain: g },
                        ) => {
                            self.sources[a as usize] == old.sources[b as usize]
                                && gain.to_bits() == g.to_bits()
                        }
                        (FeedInput::Tap { at: a, gain }, FeedInput::Tap { at: b, gain: g }) => {
                            let a = a as usize / (2 * self.max_frames);
                            let b = b as usize / (2 * old.max_frames);
                            let upstream = self.paths[a / 2];
                            upstream.continues
                                && upstream.previous.map(|index| index as usize) == Some(b / 2)
                                && a % 2 == b % 2
                                && gain.to_bits() == g.to_bits()
                        }
                        _ => false,
                    }
            })
    }

    pub fn sample_rate(&self) -> f32 {
        self.sample_rate
    }

    /// Clears devices, taps and histories and snaps to the admitted control targets.
    pub fn reset(&mut self) {
        for slot in &mut self.inserts {
            slot.reset();
        }
        self.local_clock.clear();
        self.bypass.iter_mut().for_each(BypassState::reset);
        if let Some(gates) = &mut self.gates {
            gates.reset();
        }
        for node in &mut self.nodes {
            for gain in &mut node.fader {
                *gain = FaderGain::at(gain.target);
            }
        }
        self.buffers.fill(0.0);
        self.delays.reset();
    }

    /// Forwards a parameter to an insert in the original uncompensated static renderer.
    /// Compensated kernels require a prepared install with the final parameter bank.
    pub fn set_param(
        &mut self,
        insert: InsertId,
        index: u32,
        value: f32,
    ) -> Result<(), ParamError> {
        let slot = find(&self.keys, insert)?;
        debug_assert_eq!(self.inserts[slot].id, insert);
        if self.master_latency.is_some() {
            return Err(ParamError::RequiresPreparedInstall);
        }
        self.inserts[slot].device.set_param(index, value);
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransferError {
    SampleRate,
    CompensationMode,
    Unordered,
    Missing(InsertId),
    Identity(InsertId),
    Latency(InsertId),
}

/// Caller-owned stereo blocks in [`PreparedMixer::source_order`], reserved off-thread by
/// [`PreparedMixer::source_buffers`]. Filling, clearing and reading never allocate.
pub struct SourceBuffers {
    ids: Vec<SourceId>,
    max_frames: usize,
    /// Per source: left `max_frames`, then right `max_frames`.
    data: Vec<f32>,
}

impl SourceBuffers {
    pub(super) fn storage_bytes(&self) -> Result<u64, PrepareError> {
        bytes(&self.ids)?
            .checked_add(bytes(&self.data)?)
            .ok_or(PrepareError::Overflow)
    }

    pub fn ids(&self) -> &[SourceId] {
        &self.ids
    }

    /// The buffer of `id`, by binary search over the canonical order.
    pub fn index(&self, id: SourceId) -> Option<usize> {
        self.ids.binary_search(&id).ok()
    }

    /// Zeroes the first `frames` of every source.
    pub fn clear(&mut self, frames: usize) {
        if frames >= self.max_frames {
            self.data.fill(0.0);
            return;
        }
        let frames = frames.min(self.max_frames);
        for block in self.data.chunks_exact_mut(self.max_frames) {
            block[..frames].fill(0.0);
        }
    }

    pub fn block(&self, index: usize) -> (&[f32], &[f32]) {
        let at = index * 2 * self.max_frames;
        let (l, r) = self.data[at..at + 2 * self.max_frames].split_at(self.max_frames);
        (l, r)
    }

    pub fn block_mut(&mut self, index: usize) -> (&mut [f32], &mut [f32]) {
        let at = index * 2 * self.max_frames;
        self.data[at..at + 2 * self.max_frames].split_at_mut(self.max_frames)
    }
}

trait SourceView {
    fn block(&self, index: usize) -> (&[f32], &[f32]);
}

struct Blocks<'a, 'b>(&'a [SourceBlock<'b>]);
impl SourceView for Blocks<'_, '_> {
    fn block(&self, index: usize) -> (&[f32], &[f32]) {
        (self.0[index].left, self.0[index].right)
    }
}

struct Pulled<'a>(&'a SourceBuffers, usize);
impl SourceView for Pulled<'_> {
    fn block(&self, index: usize) -> (&[f32], &[f32]) {
        let (l, r) = self.0.block(index);
        (&l[..self.1], &r[..self.1])
    }
}

/// `acc += x * gain`, one product and one sum per sample, no fused or reordered maths.
fn accumulate(acc_l: &mut [f32], acc_r: &mut [f32], l: &[f32], r: &[f32], gain: f32) {
    for (a, x) in acc_l.iter_mut().zip(l) {
        *a += *x * gain;
    }
    for (a, x) in acc_r.iter_mut().zip(r) {
        *a += *x * gain;
    }
}

struct StereoSum<'a> {
    left: &'a mut [f32],
    right: &'a mut [f32],
}

impl StereoSum<'_> {
    fn faded_feed(
        &mut self,
        mut ring: Option<&mut Ring>,
        mut gate: Option<&mut FaderGain>,
        (left, right): (&[f32], &[f32]),
        gain: f32,
        duration: u32,
        (fade, first): (MainFeedFade, u64),
    ) {
        gate = gate.filter(|gate| !gate.is_unity());
        for i in 0..left.len() {
            let [l, r] = ring
                .as_deref_mut()
                .map_or([left[i], right[i]], |ring| ring.exchange(left[i], right[i]));
            let gain = if let Some(gate) = gate.as_deref_mut() {
                let amount = gate.next(duration);
                if amount == 0.0 {
                    continue;
                }
                gain * amount
            } else {
                gain
            };
            let weight = fade.gain(first + i as u64);
            if weight == 1.0 {
                self.left[i] += l * gain;
                self.right[i] += r * gain;
            } else if weight != 0.0 {
                self.left[i] += (f64::from(l * gain) * weight) as f32;
                self.right[i] += (f64::from(r * gain) * weight) as f32;
            }
        }
    }

    fn weighted(
        &mut self,
        weights: &[f32],
        departing: bool,
        (mut ring, mut gate): (Option<&mut Ring>, Option<&mut FaderGain>),
        (left, right): (&[f32], &[f32]),
        gain: f32,
        duration: u32,
    ) {
        for (i, &weight) in weights.iter().enumerate() {
            let [l, r] = ring
                .as_deref_mut()
                .map_or([left[i], right[i]], |ring| ring.exchange(left[i], right[i]));
            let audible = gate.as_deref_mut().map_or(1.0, |gate| gate.next(duration));
            let weight = if departing { 1.0 - weight } else { weight };
            if audible != 0.0 && weight != 0.0 {
                let gain = (gain * audible) * weight;
                self.left[i] += l * gain;
                self.right[i] += r * gain;
            }
        }
    }

    fn feed(
        &mut self,
        delays: &mut DelaySpan<'_>,
        delay: DelayIndex,
        gate: Option<&mut FaderGain>,
        (left, right): (&[f32], &[f32]),
        gain: f32,
        duration: u32,
    ) {
        if let Some(gate) = gate
            && !gate.is_unity()
        {
            let mut ring = delays.ring(delay);
            for i in 0..left.len() {
                let [l, r] = ring
                    .as_deref_mut()
                    .map_or([left[i], right[i]], |ring| ring.exchange(left[i], right[i]));
                let amount = gate.next(duration);
                if amount != 0.0 {
                    let gain = gain * amount;
                    self.left[i] += l * gain;
                    self.right[i] += r * gain;
                }
            }
        } else if let Some(ring) = delays.ring(delay) {
            for i in 0..left.len() {
                let [l, r] = ring.exchange(left[i], right[i]);
                self.left[i] += l * gain;
                self.right[i] += r * gain;
            }
        } else {
            accumulate(self.left, self.right, left, right, gain);
        }
    }
}

fn carry_gain(new: &mut FaderGain, mut old: FaderGain, duration: u32) {
    old.retarget(new.target, duration);
    *new = old;
}

fn span<T>(items: &[T], (start, end): (u32, u32)) -> &[T] {
    &items[start as usize..end as usize]
}

fn span_mut<T>(items: &mut [T], (start, end): (u32, u32)) -> &mut [T] {
    &mut items[start as usize..end as usize]
}

fn same_gate_ids(new: Option<&[FeedGate]>, old: Option<&[FeedGate]>) -> bool {
    new.zip(old).is_none_or(|(new, old)| {
        new.iter()
            .map(|gate| gate.id)
            .eq(old.iter().map(|gate| gate.id))
    })
}

#[test]
fn channel_taps_require_the_graph_and_compiled_strips_in_the_same_order() {
    use crate::mixer::{Budget, Mixer, Source, SystemSource, Track, compile};

    // The two layouts in channel_strip_sum_keeps_compiler_order_and_carried_ramps.
    for (destinations, eligible) in [([1, 8], true), ([8, 1], false)] {
        let mixer = Mixer {
            tracks: [0, 8, 1]
                .map(|id| Track {
                    id: MixerTrackId(id),
                    output: (id != 0).then_some(MASTER),
                    inserts: vec![],
                })
                .into(),
            sources: [
                (SourceId::Channel(7), destinations[1]),
                (SourceId::Channel(3), destinations[0]),
                (SourceId::AudioTrack(5), 0),
                (SourceId::AudioTrack(2), 0),
                (SourceId::System(SystemSource::Tone), 0),
                (SourceId::System(SystemSource::Synth), 0),
            ]
            .map(|(id, destination)| Source {
                id,
                destination: MixerTrackId(destination),
            })
            .into(),
            ..Mixer::default()
        };
        let mut kernel = PreparedMixer::prepare_live(
            &compile(&mixer, Budget::default()).unwrap(),
            vec![],
            &[],
            &MixerControls::default(),
            PrepareConfig {
                sample_rate: 48_000.,
                max_frames: crate::BLOCK,
                max_bytes: 1 << 20,
            },
        )
        .unwrap();
        let channels = [3, 7].into_iter().map(|id| Some(crate::ChannelId(id)));
        assert_eq!(kernel.channel_taps(channels).is_some(), eligible);
    }
}

#[cfg(test)]
mod insert_meter_tests;
pub(super) mod terminal_latency;
pub(super) mod worker_jobs;

#[cfg(test)]
mod removal_tests {
    use super::*;
    use crate::BLOCK;
    use crate::graph::Graph;
    use crate::mixer::MixSetup;
    use crate::mixer::live::{self, MixInstall};
    use grooviq_dsp::{Device, NoteEvent};

    #[derive(Default)]
    struct FaultAtLastFrame {
        span: usize,
        processed: usize,
    }

    impl Device for FaultAtLastFrame {
        fn set_param(&mut self, _: u32, _: f32) {}
        fn reset(&mut self) {}
        fn set_transport(&mut self, host: &HostTransport) {
            self.span = host.frames as usize;
        }
        fn process(
            &mut self,
            left: &mut [f32],
            _: &mut [f32],
            _: Option<(&[f32], &[f32])>,
            _: &[NoteEvent],
        ) {
            assert_eq!(left.len(), self.span);
            self.processed += self.span;
            assert!(self.processed <= 240);
            if self.processed == 240 {
                left[self.span - 1] = f32::NAN;
            }
        }
    }

    #[test]
    fn insert_removal_checks_wet_fault_on_the_exact_dry_endpoint() {
        let MixSetup::Routed(old) = crate::controller::restricted_rate_test_mix() else {
            unreachable!()
        };
        let mut dry = old.clone();
        let id = dry.devices[0].insert;
        dry.devices.clear();
        dry.mixer.tracks[0].inserts.clear();
        let controls = MixerControls {
            bypass: vec![InsertBypass {
                insert: id,
                bypassed: true,
            }],
            ..Default::default()
        };
        let old = MixSetup::Controlled { mix: old, controls };
        let dry = MixSetup::Controlled {
            mix: dry,
            controls: Default::default(),
        };
        let rate = 48_000.0;
        let memory = Default::default();
        let mut previous = live::prepare(&old, rate, std::iter::empty(), &memory)
            .unwrap()
            .unwrap();
        previous.kernel.inserts[0].device = Box::<FaultAtLastFrame>::default();
        let changes = live::plan(&old, &dry, rate, &memory).unwrap();
        let mut install = MixInstall {
            base: 0,
            generation: 0,
            revision: 1,
            live: live::prepare(&dry, rate, std::iter::empty(), &memory).unwrap(),
            transition: None,
            changes,
            installed_at: None,
        };
        install
            .prepare_transition(&old, &dry, rate, &memory, || true)
            .unwrap();
        let mut graph = Graph::new(rate, 0);
        graph.set_initial_mix(Some(previous), 0);
        graph.install_mix(&mut install, 0);
        for guard_hits in [0, 0, 0, 1, 0] {
            let (mut l, mut r) = ([0.0; BLOCK], [0.0; BLOCK]);
            assert_eq!(graph.render(&mut l, &mut r, &[], None), (guard_hits, true));
            assert_eq!((l, r), ([0.0; BLOCK], [0.0; BLOCK]));
        }
        assert!(graph.take_finished_transition().is_some());
    }
}

#[cfg(test)]
mod reroute_tests {
    use super::*;
    use crate::BLOCK;
    use crate::graph::Graph;
    use crate::mixer::live::{self, MixInstall};
    use crate::mixer::{
        InsertDevice, MixSetup, Mixer, RoutedMix, Send, SendId, Source, SystemSource, Track,
        describe_builtin_insert,
    };
    use grooviq_dsp::{Device, NoteEvent};

    #[derive(Default)]
    struct FaultOnThirdBlock(usize);

    impl Device for FaultOnThirdBlock {
        fn set_param(&mut self, _: u32, _: f32) {}
        fn reset(&mut self) {}
        fn process(
            &mut self,
            left: &mut [f32],
            _: &mut [f32],
            _: Option<(&[f32], &[f32])>,
            _: &[NoteEvent],
        ) {
            self.0 += 1;
            if self.0 == 3 {
                left[0] = f32::NAN;
            }
        }
    }

    #[test]
    fn reroute_refuses_indices_outside_the_prepared_kernels() {
        let (before, after) = crate::controller::reroute_test_pair();
        let rate = 48_000.0;
        let memory = Default::default();
        let old = live::prepare(&before, rate, std::iter::empty(), &memory)
            .unwrap()
            .unwrap();
        let mut install = MixInstall {
            base: 0,
            generation: 0,
            revision: 1,
            live: live::prepare(&after, rate, std::iter::empty(), &memory).unwrap(),
            changes: live::plan(&before, &after, rate, &memory).unwrap(),
            transition: None,
            installed_at: None,
        };
        install
            .prepare_transition(&before, &after, rate, &memory, || true)
            .unwrap();
        let new = &install.live.as_ref().unwrap().kernel;
        let kind = &mut install.transition.as_mut().unwrap().kind;
        let accepts = |kind: &mut TransitionKind| new.can_carry_transition(&old.kernel, &[], kind);
        assert!(accepts(kind));
        for index in 0..3 {
            let TransitionKind::Reroute(route) = kind else {
                panic!("expected a reroute")
            };
            let valid = (
                route.previous_node,
                route.departing_offset,
                route.arriving_feed,
            );
            match index {
                0 => route.previous_node = old.kernel.nodes.len(),
                1 => {
                    let (start, end) = old.kernel.nodes[route.previous_node].audible;
                    route.departing_offset = (end - start) as usize;
                }
                _ => route.arriving_feed = new.audible.len(),
            }
            assert!(!accepts(kind));
            let TransitionKind::Reroute(route) = kind else {
                unreachable!()
            };
            (
                route.previous_node,
                route.departing_offset,
                route.arriving_feed,
            ) = valid;
        }
    }

    #[test]
    fn departing_destination_fault_discards_queued_main_history() {
        const RATE: f32 = 48_000.0;
        let [program, departing, arriving, anchor] = [1, 2, 3, 4].map(MixerTrackId);
        let fault = InsertId(20);
        let limiter = InsertId(40);
        let mut old = RoutedMix {
            mixer: Mixer {
                tracks: [
                    (MASTER, None),
                    (program, Some(departing)),
                    (departing, Some(MASTER)),
                    (arriving, Some(MASTER)),
                    (anchor, Some(MASTER)),
                ]
                .map(|(id, output)| Track {
                    id,
                    output,
                    inserts: vec![],
                })
                .into(),
                sources: vec![Source {
                    id: SourceId::System(SystemSource::Tone),
                    destination: program,
                }],
                sends: [departing, arriving]
                    .into_iter()
                    .enumerate()
                    .map(|(i, to)| Send {
                        id: SendId(i as u64),
                        from: anchor,
                        to,
                        tap: Tap::PostFader,
                        gain: 1.0,
                    })
                    .collect(),
                ..Default::default()
            },
            gains: vec![],
            devices: [(fault, "delay"), (limiter, "limiter")]
                .map(|(insert, kind)| InsertDevice {
                    insert,
                    kind: kind.into(),
                    seed: 0,
                    params: vec![],
                })
                .into(),
        };
        old.mixer.tracks[2]
            .inserts
            .push(describe_builtin_insert(fault, "delay").unwrap());
        old.mixer.tracks[4]
            .inserts
            .push(describe_builtin_insert(limiter, "limiter").unwrap());
        let mut new = old.clone();
        new.mixer.tracks[1].output = Some(arriving);
        let (old, new) = (MixSetup::Routed(old), MixSetup::Routed(new));
        let memory = Default::default();
        let mut previous = live::prepare(&old, RATE, std::iter::empty(), &memory)
            .unwrap()
            .unwrap();
        let slot = find(&previous.kernel.keys, fault).unwrap();
        previous.kernel.inserts[slot].device = Box::<FaultOnThirdBlock>::default();
        let mut install = MixInstall {
            base: 0,
            generation: 0,
            revision: 1,
            live: live::prepare(&new, RATE, std::iter::empty(), &memory).unwrap(),
            changes: live::plan(&old, &new, RATE, &memory).unwrap(),
            transition: None,
            installed_at: None,
        };
        install
            .prepare_transition(&old, &new, RATE, &memory, || true)
            .unwrap();
        assert!(install.transition_ticket().is_some());
        let mut graph = Graph::new(RATE, 0);
        graph.set_initial_mix(Some(previous), 0);
        graph.set_tone(true, 437.0, -12.0);
        let [mut l, mut r] = [[0.0; BLOCK]; 2];
        let render = |graph: &mut Graph, l: &mut [f32; BLOCK], r: &mut [f32; BLOCK]| {
            rtsan_standalone::realtime_enter();
            let report = graph.render(l, r, &[], None);
            rtsan_standalone::realtime_exit();
            report
        };
        for _ in 0..2 {
            assert_eq!(render(&mut graph, &mut l, &mut r), (0, true));
        }
        assert!(l.iter().any(|sample| *sample != 0.0));
        graph.install_mix(&mut install, (2 * BLOCK) as u64);
        assert_eq!(render(&mut graph, &mut l, &mut r), (1, true));
        assert_eq!((l, r), ([0.0; BLOCK], [0.0; BLOCK]));
        assert_eq!(render(&mut graph, &mut l, &mut r), (0, true));
        let warm = Device::latency_frames(&grooviq_dsp::limiter::Limiter::new(RATE)) as usize;
        assert_eq!(warm, 71);
        let pending = warm - BLOCK;
        assert_eq!(
            &l[..pending],
            &[0.0; 7],
            "discard the departing FIFO on destination fault"
        );
        assert_eq!(&r[..pending], &[0.0; 7]);
        assert!(l[pending..].iter().any(|sample| *sample != 0.0));
        assert!(graph.take_finished_transition().is_none());
    }
}
