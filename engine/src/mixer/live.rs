//! The live mixer: a cloneable logical setup the controller mirrors, and the prepared,
//! uniquely owned install the audio thread renders. Preparation (compilation, device
//! construction, buffer reservation, survivor planning) runs on the control thread; the
//! audio thread only swaps boxes and devices at a block boundary.
//!
//! The kernel prepares compensation from the devices' actual latency after preset setup.
//! Declared bounds still govern admission. A controlled setup prepares its audible and
//! detector targets as part of the same transaction.

use super::compile::{ROUTING_BYTES_PER_ITEM, admit};
use super::controls::{GATE_TABLE_BYTES, ROLE_BYTES};
use super::memory::{MixerMemory, Reservation};
pub(crate) use super::runtime::terminal_latency::MainFeedFade;
use super::runtime::terminal_latency::{CompensatedFade, KeyedLatency, TerminalFade};
use super::runtime::worker_jobs::{KernelSlot, LiveStaged};
pub(crate) use super::runtime::worker_jobs::{LiveWorkerPool, LiveWorkerRunner, WorkerRender};
use super::runtime::{
    BYPASS_TABLE_BYTES, PATH_TABLE_BYTES, RouteFade, RouteMove, STEREO_FRAME_BYTES,
    TRACK_TABLE_BYTES,
};
use super::{
    Budget, InsertBypass, InsertId, InsertIdentity, MASTER, Mixer, MixerControls, MixerTrackId,
    PrepareConfig, PreparedInsert, PreparedMixer, Send, SendId, Source, SourceBuffers, SourceId,
    SystemSource, Tap, TrackGain, compile,
};
use crate::BLOCK;
use crate::controller::ControlError;
use grooviq_dsp::Device;
use std::collections::BTreeMap;

/// Built-in effect ids, in the registry's order.
pub fn insert_kinds() -> &'static [&'static str] {
    &grooviq_dsp::EFFECTS
}

/// Declares one built-in insert without constructing DSP. The registry bounds use fixed
/// state sizes or rounded durations in frames, including power-of-two ring capacities.
/// Limiter lookahead grows by the same conversion. The native upper rate therefore bounds
/// these payloads and latencies for every admitted rate and parameter bank.
///
/// Live preparation independently checks the registry at the effective rate. A caller that
/// supplies this descriptor still requests the full declared allowance during preparation.
pub fn describe_builtin_insert(insert: InsertId, kind: &str) -> Option<super::Insert> {
    let (_, highest_rate) = grooviq_dsp::sample_rate_range(kind)?;
    Some(super::Insert {
        id: insert,
        latency_frames: grooviq_dsp::max_latency_frames(kind, highest_rate)?,
        memory_bytes: grooviq_dsp::max_memory_bytes(kind, highest_rate).ok()?,
    })
}

#[derive(Clone, Debug, PartialEq)]
pub struct UnsupportedInsertRate {
    inserts: Vec<UnsupportedInsert>,
    rate: f32,
}

#[derive(Clone, Debug, PartialEq)]
struct UnsupportedInsert {
    id: InsertId,
    kind: String,
    range: Option<(f32, f32)>,
}

impl std::fmt::Display for UnsupportedInsertRate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let prefix = if self.inserts.len() == 1 {
            "Mixer insert "
        } else {
            "Mixer inserts "
        };
        f.write_str(prefix)?;
        for (index, insert) in self.inserts.iter().enumerate() {
            if index > 0 {
                f.write_str(", ")?;
            }
            f.write_str(&insert.kind)?;
            if let Some((min, max)) = insert.range {
                write!(f, " ({min}–{max} Hz)")?;
            }
        }
        write!(f, " cannot run at {} Hz", self.rate)
    }
}

impl std::error::Error for UnsupportedInsertRate {}

/// How the engine's sources reach the output.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum MixSetup {
    /// The original fixed sum: tone, synth, each channel in order, then song audio, each
    /// added to the master in that order. Byte-identical to the engine before mixers.
    #[default]
    LegacyDirect,
    /// Keyed sources into a compiled mixer. Sources the mixer does not name are still
    /// rendered (their voices and time advance) but are not heard.
    Routed(RoutedMix),
    /// Routed audio with atomic mixer control targets.
    Controlled {
        mix: RoutedMix,
        controls: MixerControls,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct RoutedMix {
    pub mixer: Mixer,
    pub gains: Vec<TrackGain>,
    /// Exactly one per insert in `mixer`.
    pub devices: Vec<InsertDevice>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct InsertDevice {
    pub insert: InsertId,
    /// One of [`insert_kinds`].
    pub kind: String,
    /// Part of the device's identity; only seeded devices use it.
    pub seed: u64,
    /// Indexed like the device's `SPEC`; missing trailing values take defaults and values
    /// are clamped, as channel parameters are.
    pub params: Vec<f32>,
}

impl RoutedMix {
    // Checked size of the normalized copies, independent of caller Vec capacities and
    // ignored trailing parameters. Reject excess device entries before allocating.
    fn normalized_bytes(&self) -> Result<u64, ControlError> {
        let inserts = self.mixer.tracks.iter().try_fold(0usize, |n, t| {
            n.checked_add(t.inserts.len()).ok_or(ControlError::Rejected)
        })?;
        if inserts != self.devices.len() || self.gains.len() > self.mixer.tracks.len() {
            return Err(ControlError::Rejected);
        }
        self.devices.iter().try_fold(0, |bytes, d| {
            let spec = grooviq_dsp::param_spec(&d.kind).ok_or(ControlError::Rejected)?;
            sum([
                bytes,
                size_of::<InsertDevice>() as u64,
                size_of::<u32>() as u64,
                d.kind.len() as u64,
                product(spec.len() as u64, size_of::<f32>() as u64)?,
            ])
        })
    }

    /// The checked form: devices sorted by insert, params clamped and padded.
    fn checked(&self) -> Result<(Vec<InsertDevice>, Vec<u32>), ControlError> {
        let mut devices = Vec::with_capacity(self.devices.len());
        for d in &self.devices {
            let kind = insert_kinds()
                .iter()
                .copied()
                .find(|&k| k == d.kind)
                .ok_or(ControlError::Rejected)?;
            let spec = grooviq_dsp::param_spec(kind).ok_or(ControlError::Rejected)?;
            if d.params.iter().take(spec.len()).any(|v| !v.is_finite()) {
                return Err(ControlError::Rejected);
            }
            devices.push(InsertDevice {
                insert: d.insert,
                kind: kind.into(),
                seed: d.seed,
                params: spec
                    .iter()
                    .enumerate()
                    .map(|(i, &(min, max, def))| d.params.get(i).map_or(def, |v| v.clamp(min, max)))
                    .collect(),
            });
        }
        devices.sort_unstable_by_key(|d| d.insert);
        if devices.windows(2).any(|w| w[0].insert == w[1].insert) {
            return Err(ControlError::Rejected);
        }
        let kinds = devices
            .iter()
            .map(|d| insert_kinds().iter().position(|k| *k == d.kind).unwrap() as u32)
            .collect();
        let mut declared = 0;
        for t in &self.mixer.tracks {
            for i in &t.inserts {
                declared += 1;
                devices
                    .binary_search_by_key(&i.id, |d| d.insert)
                    .map_err(|_| ControlError::Rejected)?;
            }
        }
        if declared != devices.len()
            || self
                .mixer
                .sources
                .iter()
                .any(|s| matches!(s.id, SourceId::Instance(_)))
        {
            return Err(ControlError::Rejected);
        }
        Ok((devices, kinds))
    }
}

impl MixSetup {
    pub(crate) fn routed(&self) -> Option<&RoutedMix> {
        match self {
            Self::LegacyDirect => None,
            Self::Routed(mix) | Self::Controlled { mix, .. } => Some(mix),
        }
    }

    /// Checks this mix against the actual engine rate during control-side preparation.
    pub fn check_sample_rate(&self, rate: f32) -> Result<(), UnsupportedInsertRate> {
        let Some(mix) = self.routed() else {
            return Ok(());
        };
        let mut inserts: Vec<_> = mix
            .devices
            .iter()
            .filter_map(|device| {
                let range = grooviq_dsp::sample_rate_range(&device.kind);
                range
                    .is_none_or(|(min, max)| !(min..=max).contains(&rate))
                    .then(|| UnsupportedInsert {
                        id: device.insert,
                        kind: device.kind.clone(),
                        range,
                    })
            })
            .collect();
        if inserts.is_empty() {
            return Ok(());
        }
        if inserts.len() > 1 {
            // Mixer order comes from the track chains. Also report unbound devices last.
            let positions: BTreeMap<_, _> = mix
                .mixer
                .tracks
                .iter()
                .flat_map(|track| &track.inserts)
                .enumerate()
                .map(|(index, insert)| (insert.id, index))
                .collect();
            inserts.sort_by_key(|insert| positions.get(&insert.id).copied().unwrap_or(usize::MAX));
        }
        Err(UnsupportedInsertRate { inserts, rate })
    }

    /// Where the mix sends `source`, if it names it.
    pub(crate) fn destination(&self, source: SourceId) -> Option<MixerTrackId> {
        self.routed()?
            .mixer
            .sources
            .iter()
            .find(|s| s.id == source)
            .map(|s| s.destination)
    }

    /// Checks the logical mix and allows for one fade route per routed channel.
    /// Native rate and built-in payload admission happen during live preparation.
    pub fn validate_for_channels(
        &self,
        channels: impl IntoIterator<Item = crate::ChannelId>,
    ) -> Result<(), ControlError> {
        self.validated_mixer(channels).map(drop)
    }

    /// Reuse the control-side validation graph when the caller also needs channel gates.
    pub fn validated_channel_gates(
        &self,
        channels: impl IntoIterator<Item = crate::ChannelId>,
    ) -> Result<super::ChannelGates, ControlError> {
        let compiled = self.validated_mixer(channels)?;
        if let (Self::Controlled { controls, .. }, Some(compiled)) = (self, compiled) {
            return super::ChannelGates::from_compiled(&compiled, controls)
                .map_err(|_| ControlError::Rejected);
        }
        Ok(super::ChannelGates::default())
    }

    fn validated_mixer(
        &self,
        channels: impl IntoIterator<Item = crate::ChannelId>,
    ) -> Result<Option<super::CompiledMixer>, ControlError> {
        if let Some(mix) = self.routed() {
            mix.normalized_bytes()?;
            mix.checked()?;
            let mut mixer = mix.mixer.clone();
            for (alias, c) in (0u64..).zip(channels) {
                if let Some(destination) = self.destination(SourceId::Channel(u64::from(c.0))) {
                    mixer.sources.push(Source {
                        id: SourceId::Instance(alias),
                        destination,
                    });
                }
            }
            let compiled = compile(&mixer, budget()).map_err(|_| ControlError::Rejected)?;
            if let Self::Controlled { controls, .. } = self {
                PreparedMixer::validate_controls(&compiled, controls)
                    .map_err(|_| ControlError::Rejected)?;
            }
            return Ok(Some(compiled));
        }
        Ok(None)
    }

    /// A routed mix names every channel and every playlist track the song's audio uses;
    /// LegacyDirect hears everything. Otherwise a source could be admitted and never heard.
    pub(crate) fn covers(
        &self,
        channels: &[crate::ChannelSetup],
        song: &crate::SongData,
    ) -> Result<(), ControlError> {
        if let Self::LegacyDirect = self {
            return Ok(());
        }
        let named = |id| self.destination(id).is_some();
        if channels
            .iter()
            .all(|c| named(SourceId::Channel(u64::from(c.id.0))))
            && song
                .audio
                .entry_routes()
                .all(|t| t.is_some_and(|t| named(SourceId::AudioTrack(t))))
        {
            Ok(())
        } else {
            Err(ControlError::Rejected)
        }
    }

    /// Control-side mirror. Sparse setups omit unity coefficients.
    pub(crate) fn mirror_gain(&mut self, gain: TrackGain) {
        let (Self::Routed(mix) | Self::Controlled { mix, .. }) = self else {
            return;
        };
        if let Some(target) = mix.gains.iter_mut().find(|g| g.track == gain.track) {
            *target = gain;
        } else {
            mix.gains.push(gain);
        }
    }

    pub(crate) fn has_track(&self, track: MixerTrackId) -> bool {
        self.routed()
            .is_some_and(|mix| mix.mixer.tracks.iter().any(|t| t.id == track))
    }

    /// An isolated dry strip can be kept for just its departing instance. In particular
    /// this excludes buses, detector feeds and gated strips. The retiring strip
    /// keeps its last gain target until the old instance fades out.
    pub(crate) fn isolated_strip(&self, id: MixerTrackId, channel: SourceId) -> bool {
        let Some(mix) = self.routed() else {
            return false;
        };
        id != MASTER
            && mix
                .mixer
                .tracks
                .iter()
                .any(|t| t.id == id && t.output == Some(MASTER) && t.inserts.is_empty())
            && !mix.mixer.tracks.iter().any(|t| t.output == Some(id))
            && !mix
                .mixer
                .sources
                .iter()
                .any(|s| s.destination == id && s.id != channel)
            && !mix.mixer.sends.iter().any(|s| s.from == id || s.to == id)
            && !mix.mixer.sidechains.iter().any(|s| s.from == id)
            && !matches!(self, Self::Controlled { controls, .. }
                if controls.muted_tracks.contains(&id) || controls.soloed_tracks.contains(&id))
    }

    /// Whether the admitted routing and targets are a dry unity sum, once any carried
    /// fader or gate ramps finish. The caller also checks coverage of the live sources.
    pub(crate) fn has_neutral_master(&self) -> bool {
        let Some(mix) = self.routed() else {
            return false;
        };
        mix.mixer
            .tracks
            .iter()
            .all(|t| t.inserts.is_empty() && t.output == (t.id != MASTER).then_some(MASTER))
            && mix.devices.is_empty()
            && mix.mixer.sends.is_empty()
            && mix.mixer.sidechains.is_empty()
            && [SystemSource::Tone, SystemSource::Synth]
                .into_iter()
                .all(|id| self.destination(SourceId::System(id)) == Some(MASTER))
            && mix.gains.iter().all(|g| g.left == 1.0 && g.right == 1.0)
            && !matches!(self, Self::Controlled { controls, .. } if *controls != MixerControls::default())
    }
}

pub(super) fn budget() -> Budget {
    Budget {
        block_frames: BLOCK as u32,
        ..Budget::default()
    }
}

/// The project budget includes one instance route per named channel. Only
/// additional, engine-owned routes for departing voices get temporary nodes.
/// Admission still charges every route for its edge, buffers and memory.
fn live_budget(mixer: &Mixer, aliases: u64) -> Budget {
    let mut limits = budget();
    let channel_sources = mixer
        .sources
        .iter()
        .filter(|s| matches!(s.id, SourceId::Channel(_)))
        .count() as u64;
    limits.nodes += aliases
        .saturating_sub(channel_sources)
        .min(crate::graph::MAX_LEAVING as u64);
    limits
}

fn construct(device: &InsertDevice, rate: f32) -> Result<Box<dyn Device>, ControlError> {
    grooviq_dsp::create_insert(&device.kind, rate, device.seed, &device.params)
        .map_err(|_| ControlError::Rejected)
}

/// The routed kernel, pulled inputs and their shared memory charge. The charge is last
/// so Rust drops it after the allocations. The callback only moves this owning box.
pub(crate) struct LiveMix {
    pub(crate) kernel: KernelSlot,
    pub(crate) sources: SourceBuffers,
    pub(crate) staged: Option<LiveStaged>,
    pub(super) charge: Option<Reservation>,
}

/// A single former slot in an otherwise unchanged equal-arrival graph.
#[derive(Clone, Copy)]
pub(super) struct RemovalSite {
    pub(super) track: MixerTrackId,
    pub(super) offset: usize,
    pub(super) insert: InsertId,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct TransitionTicket {
    pub(crate) generation: u64,
    pub(crate) revision: u64,
}

pub(crate) struct MixTransition {
    pub(crate) ticket: TransitionTicket,
    pub(crate) outgoing: Option<Box<LiveMix>>,
    pub(super) kind: TransitionKind,
    _charge: Reservation,
}

pub(crate) enum RenderTransition<'a> {
    Installed(&'a mut MixTransition),
    BeforeInstall(MainFeedFade),
}

pub(super) enum TransitionKind {
    RemoveInsert {
        site: RemovalSite,
        dry: crate::graph::Ramp,
    },
    Reroute(RouteFade),
    TerminalLatency(Box<TerminalFade>),
    CompensatedMain(CompensatedFade),
}

impl MixTransition {
    pub(crate) fn stop(&mut self) {
        match &mut self.kind {
            TransitionKind::RemoveInsert { dry, .. } => *dry = crate::graph::Ramp::at(1.0),
            TransitionKind::Reroute(route) => route.stop(),
            TransitionKind::TerminalLatency(fade) => fade.stop(),
            TransitionKind::CompensatedMain(fade) => fade.incoming = None,
        }
    }

    pub(crate) fn done(&self) -> bool {
        match &self.kind {
            TransitionKind::RemoveInsert { dry, .. } => dry.done(),
            TransitionKind::Reroute(route) => route.done(),
            TransitionKind::TerminalLatency(fade) => fade.done(),
            TransitionKind::CompensatedMain(fade) => fade.incoming.is_none(),
        }
    }
}

/// One owning queue transaction: install `live` (or go back to LegacyDirect with `None`)
/// if the graph still runs revision `base` at `generation`. Afterwards it holds whatever
/// leaves the graph (the old mix, or the refused new one) and retires through the trash.
pub(crate) struct MixInstall {
    pub(crate) generation: u64,
    pub(crate) base: u64,
    pub(crate) revision: u64,
    pub(crate) live: Option<Box<LiveMix>>,
    pub(crate) changes: MixChanges,
    pub(crate) transition: Option<Box<MixTransition>>,
    /// Start of the block that accepted this install, for control-side ramp checks.
    pub(crate) installed_at: Option<u64>,
}

impl MixInstall {
    pub(crate) fn prepared_latency(&self) -> super::PreparedLatency {
        self.live
            .as_ref()
            .map(|mix| mix.kernel.prepared_latency())
            .unwrap_or_default()
    }

    pub(crate) fn transition_ticket(&self) -> Option<TransitionTicket> {
        self.transition.as_ref().map(|owner| owner.ticket)
    }

    pub(crate) fn compensated_fade(&self, old: &LiveMix, at: u64) -> Option<(MainFeedFade, u64)> {
        let TransitionKind::CompensatedMain(fade) = &self.transition.as_ref()?.kind else {
            return None;
        };
        fade.arm(
            &self.live.as_ref()?.kernel,
            &old.kernel,
            &self.changes.transfers,
            at,
        )
    }

    /// Returns true for this variant even when demoted to an ordinary install.
    pub(crate) fn begin_compensated_fade(&mut self, fade: Option<MainFeedFade>, at: u64) -> bool {
        let Some(TransitionKind::CompensatedMain(owner)) =
            self.transition.as_mut().map(|owner| &mut owner.kind)
        else {
            return false;
        };
        owner.incoming = fade.map(|fade| fade.after_install(at));
        true
    }

    pub(crate) fn prepare_transition(
        &mut self,
        old: &MixSetup,
        new: &MixSetup,
        rate: f32,
        memory: &MixerMemory,
        scope_unchanged: impl FnOnce() -> bool,
    ) -> Result<(), ControlError> {
        let removal = removal_site(old, new, &self.changes);
        let route = removal
            .is_none()
            .then(|| reroute_site(old, new, &self.changes))
            .flatten();
        let latency = (removal.is_none() && route.is_none())
            .then(|| insert_latency_site(old, new, &self.changes))
            .flatten();
        if (removal.is_none() && route.is_none() && latency.is_none()) || !scope_unchanged() {
            return Ok(());
        }
        let (kind, charge) = if let Some(site) = removal {
            let charge = reserve_transition(memory, rate, size_of::<MixTransition>() as u64)?;
            let mut dry = crate::graph::Ramp::at(0.0);
            dry.start(1.0, crate::graph::ramp_len(rate));
            (TransitionKind::RemoveInsert { site, dry }, charge)
        } else if let Some(site) = route
            && let (Some(before), Some(after), Some(live)) =
                (old.routed(), new.routed(), self.live.as_deref())
        {
            let controls = match new {
                MixSetup::Controlled { controls, .. } => Some(controls),
                _ => None,
            };
            let Some((route, charge)) = prepare_reroute(
                site,
                &before.mixer,
                &after.mixer,
                controls,
                live,
                rate,
                memory,
            )?
            else {
                return Ok(());
            };
            (TransitionKind::Reroute(route), charge)
        } else if let Some((site, adding, suffix, keyed)) = latency
            && let Some(live) = &self.live
        {
            if adding && live.kernel.insert_latency_frames(site.insert).unwrap_or(0) == 0 {
                return Ok(());
            }
            let suffix_len = suffix.len();
            if let Some((program, comp)) = keyed {
                let Some(keyed) = KeyedLatency::new(program, comp, rate) else {
                    return Ok(());
                };
                if !live.kernel.supports_keyed_latency(site, adding, keyed) {
                    return Ok(());
                }
                let charge = reserve_transition(memory, rate, size_of::<MixTransition>() as u64)?;
                (
                    TransitionKind::CompensatedMain(CompensatedFade::keyed(
                        site, adding, keyed, rate,
                    )),
                    charge,
                )
            } else if !suffix.is_empty()
                && let Some(wet) = (if adding { new } else { old }).routed()
                && wet.mixer.sends.is_empty()
                && wet
                    .devices
                    .iter()
                    .any(|d| d.insert == site.insert && d.kind == "limiter")
                && live
                    .kernel
                    .supports_fixed_master_fade(site, adding, suffix_len)
            {
                let charge = reserve_transition(memory, rate, size_of::<MixTransition>() as u64)?;
                (
                    TransitionKind::CompensatedMain(CompensatedFade::new(
                        site, adding, suffix_len, rate,
                    )),
                    charge,
                )
            } else if live.kernel.needs_stage_transport_fade(site, adding) {
                let charge = reserve_transition(memory, rate, size_of::<MixTransition>() as u64)?;
                (
                    TransitionKind::CompensatedMain(CompensatedFade::new(site, adding, 0, rate)),
                    charge,
                )
            } else {
                if !suffix.is_empty() && !live.kernel.supports_incoming_suffix(site.track, suffix) {
                    return Ok(());
                }
                let charge = reserve_transition(
                    memory,
                    rate,
                    (size_of::<MixTransition>() + size_of::<TerminalFade>()) as u64,
                )?;
                (
                    TransitionKind::TerminalLatency(Box::new(TerminalFade::new(
                        site, adding, rate,
                    ))),
                    charge,
                )
            }
        } else {
            return Ok(());
        };
        self.transition = Some(Box::new(MixTransition {
            ticket: TransitionTicket {
                generation: self.generation,
                revision: self.revision,
            },
            outgoing: None,
            kind,
            _charge: charge,
        }));
        Ok(())
    }
}

fn reserve_transition(
    memory: &MixerMemory,
    rate: f32,
    bytes: u64,
) -> Result<Reservation, ControlError> {
    memory.reserve(bytes).map_err(|error| match error {
        ControlError::Full => mixer_memory_busy(rate, None),
        other => other,
    })
}

type LatencyEdit<'a> = (
    RemovalSite,
    bool,
    &'a [super::Insert],
    Option<(MixerTrackId, InsertId)>,
);

fn insert_latency_site<'a>(
    old: &'a MixSetup,
    new: &'a MixSetup,
    changes: &MixChanges,
) -> Option<LatencyEdit<'a>> {
    let adding = new.routed()?.devices.len() > old.routed()?.devices.len();
    let (wet, dry) = if adding { (new, old) } else { (old, new) };
    let (a, b, controls) = match (wet, dry) {
        (MixSetup::Routed(a), MixSetup::Routed(b)) => (a, b, None),
        (
            MixSetup::Controlled {
                mix: a,
                controls: x,
            },
            MixSetup::Controlled {
                mix: b,
                controls: y,
            },
        ) if x.muted_tracks == y.muted_tracks
            && x.soloed_tracks == y.soloed_tracks
            && x.muted_detectors == y.muted_detectors =>
        {
            (a, b, Some((x, y)))
        }
        _ => return None,
    };
    if a.devices.len() != b.devices.len() + 1
        || changes.transfers.len() != b.devices.len()
        || !changes.params.is_empty()
        || a.gains != b.gains
        || a.gains.iter().zip(&b.gains).any(|(a, b)| {
            a.left.to_bits() != b.left.to_bits() || a.right.to_bits() != b.right.to_bits()
        })
        || a.mixer.sources != b.mixer.sources
        || a.mixer.sends != b.mixer.sends
        || a.mixer
            .sends
            .iter()
            .zip(&b.mixer.sends)
            .any(|(a, b)| a.gain.to_bits() != b.gain.to_bits())
        || a.mixer.sidechains != b.mixer.sidechains
        || a.mixer.tracks.len() != b.mixer.tracks.len()
    {
        return None;
    }
    let mut site = None;
    for (a, b) in a.mixer.tracks.iter().zip(&b.mixer.tracks) {
        if a.id != b.id || a.output != b.output {
            return None;
        }
        if a.inserts == b.inserts {
            continue;
        }
        let offset = a
            .inserts
            .iter()
            .zip(&b.inserts)
            .take_while(|(a, b)| a == b)
            .count();
        if site.is_some()
            || a.output != Some(MASTER)
            || a.inserts.len() != b.inserts.len() + 1
            || b.inserts.len() - offset > 2
            || a.inserts[offset + 1..] != b.inserts[offset..]
            || a.inserts[offset].latency_frames == 0
        {
            return None;
        }
        site = Some((
            RemovalSite {
                track: a.id,
                insert: a.inserts[offset].id,
                offset,
            },
            &b.inserts[offset..],
        ));
    }
    let (site, suffix) = site?;
    if a.mixer.sends.iter().any(|send| send.from == site.track)
        || controls.is_some_and(|(a, b)| {
            !a.bypass
                .iter()
                .filter(|target| target.insert != site.insert)
                .eq(&b.bypass)
        })
    {
        return None;
    }
    let keyed = if a.mixer.sidechains.is_empty() {
        None
    } else {
        if controls.is_some_and(|(wet, _)| {
            wet.bypass
                .iter()
                .any(|target| target.insert == site.insert && target.bypassed)
        }) {
            return None;
        }
        Some(keyed_latency_site(a, site, suffix)?)
    };
    Some((site, adding, suffix, keyed))
}

fn keyed_latency_site(
    wet: &RoutedMix,
    site: RemovalSite,
    suffix: &[super::Insert],
) -> Option<(MixerTrackId, InsertId)> {
    let [sidechain] = wet.mixer.sidechains.as_slice() else {
        return None;
    };
    if sidechain.from != site.track
        || sidechain.tap != Tap::PreFader
        || site.offset != 0
        || !suffix.is_empty()
        || !wet.mixer.sends.is_empty()
        || !wet
            .devices
            .iter()
            .any(|d| d.insert == site.insert && d.kind == "limiter")
    {
        return None;
    }
    let comp = sidechain.to;
    let external = grooviq_dsp::comp::PARAM_IDS
        .iter()
        .position(|&id| id == "external_sidechain")?;
    if !wet.devices.iter().any(|d| {
        d.insert == comp && d.kind == "comp" && d.params.get(external).is_some_and(|&v| v >= 0.5)
    }) {
        return None;
    }
    let program = wet.mixer.tracks.iter().find(|t| {
        t.id != site.track
            && t.output == Some(MASTER)
            && matches!(t.inserts.as_slice(), [slot] if slot.id == comp)
    })?;
    Some((program.id, comp))
}

fn removal_site(old: &MixSetup, new: &MixSetup, changes: &MixChanges) -> Option<RemovalSite> {
    let (a, b, controls) = match (old, new) {
        (MixSetup::Routed(a), MixSetup::Routed(b)) => (a, b, None),
        (
            MixSetup::Controlled {
                mix: a,
                controls: x,
            },
            MixSetup::Controlled {
                mix: b,
                controls: y,
            },
        ) if x.muted_tracks == y.muted_tracks
            && x.soloed_tracks == y.soloed_tracks
            && x.muted_detectors == y.muted_detectors =>
        {
            (a, b, Some((x, y)))
        }
        _ => return None,
    };
    if a.devices.len() != b.devices.len() + 1
        || changes.transfers.len() != b.devices.len()
        || !changes.params.is_empty()
        || a.gains != b.gains
        || a.mixer.sources != b.mixer.sources
        || a.mixer.sends != b.mixer.sends
        || !a.mixer.sidechains.is_empty()
        || !b.mixer.sidechains.is_empty()
        || a.mixer.tracks.len() != b.mixer.tracks.len()
        || a.gains.iter().zip(&b.gains).any(|(a, b)| {
            a.left.to_bits() != b.left.to_bits() || a.right.to_bits() != b.right.to_bits()
        })
        || a.mixer
            .sends
            .iter()
            .zip(&b.mixer.sends)
            .any(|(a, b)| a.gain.to_bits() != b.gain.to_bits())
    {
        return None;
    }
    let mut removed = None;
    for (a, b) in a.mixer.tracks.iter().zip(&b.mixer.tracks) {
        if a.id != b.id || a.output != b.output {
            return None;
        }
        if a.inserts == b.inserts {
            continue;
        }
        if removed.is_some() || a.inserts.len() != b.inserts.len() + 1 {
            return None;
        }
        let offset = a
            .inserts
            .iter()
            .zip(&b.inserts)
            .take_while(|(a, b)| a == b)
            .count();
        // With identical routes, zero stage delays and equal survivor latencies,
        // deleting this zero-bound slot cannot retime any track or surviving stage.
        if a.inserts[offset].latency_frames != 0 || a.inserts[offset + 1..] != b.inserts[offset..] {
            return None;
        }
        removed = Some(RemovalSite {
            track: a.id,
            offset,
            insert: a.inserts[offset].id,
        });
    }
    let site = removed?;
    if let Some((a, b)) = controls
        && !a
            .bypass
            .iter()
            .filter(|target| target.insert != site.insert)
            .eq(&b.bypass)
    {
        return None;
    }
    Some(site)
}

fn reroute_site(old: &MixSetup, new: &MixSetup, changes: &MixChanges) -> Option<RouteMove> {
    let (a, b) = match (old, new) {
        (MixSetup::Routed(a), MixSetup::Routed(b)) => (a, b),
        (
            MixSetup::Controlled {
                mix: a,
                controls: x,
            },
            MixSetup::Controlled {
                mix: b,
                controls: y,
            },
        ) if x == y => (a, b),
        _ => return None,
    };
    if a.devices.len() != b.devices.len()
        || changes.transfers.len() != b.devices.len()
        || !changes.params.is_empty()
        || a.gains != b.gains
        || a.gains.iter().zip(&b.gains).any(|(a, b)| {
            a.left.to_bits() != b.left.to_bits() || a.right.to_bits() != b.right.to_bits()
        })
        || a.mixer.sources != b.mixer.sources
        || a.mixer.sends != b.mixer.sends
        || a.mixer
            .sends
            .iter()
            .zip(&b.mixer.sends)
            .any(|(a, b)| a.gain.to_bits() != b.gain.to_bits())
        || !a.mixer.sidechains.is_empty()
        || !b.mixer.sidechains.is_empty()
        || a.mixer.tracks.len() != b.mixer.tracks.len()
    {
        return None;
    }
    let mut route = None;
    for (a, b) in a.mixer.tracks.iter().zip(&b.mixer.tracks) {
        if a.id != b.id || a.inserts != b.inserts {
            return None;
        }
        if a.output != b.output {
            if route.is_some() {
                return None;
            }
            route = Some(RouteMove {
                source: a.id,
                from: a.output?,
                to: b.output?,
            });
        }
    }
    route
}

fn prepare_reroute(
    site: RouteMove,
    old: &Mixer,
    new: &Mixer,
    controls: Option<&MixerControls>,
    live: &LiveMix,
    rate: f32,
    memory: &MixerMemory,
) -> Result<Option<(RouteFade, Reservation)>, ControlError> {
    let aliases = (live.kernel.source_order().len() - new.sources.len()) as u64;
    let budget = live_budget(new, aliases);
    // Include the extra edge and live aliases in the union limits. Aliases have no
    // dependencies, so the scheduling compile below only needs the logical sources.
    let Ok(bound) = admit(
        new,
        Budget {
            edges: budget.edges - 1,
            buffers: budget.buffers - 1,
            memory_bytes: budget.memory_bytes
                - ROUTING_BYTES_PER_ITEM
                - BLOCK as u64 * STEREO_FRAME_BYTES,
            ..budget
        },
        aliases,
        0,
    ) else {
        return Ok(None);
    };
    let envelope = product(new.tracks.len() as u64, size_of::<u32>() as u64)?
        + size_of::<MixTransition>() as u64;
    let scratch = product(bound.nodes + bound.edges + 1, ROUTING_BYTES_PER_ITEM)?;
    let timing = if live.kernel.master_latency_frames() == Some(0) {
        0
    } else {
        product(new.tracks.len() as u64, size_of::<(u64, u64)>() as u64)?
    };
    let mut charge = reserve_transition(memory, rate, sum([envelope, scratch, timing])?)?;
    let Some(order) = union_order(new, site, budget, &live.kernel)? else {
        return Ok(None);
    };
    let old = compile(old, budget).map_err(|_| ControlError::Rejected)?;
    let Some(route) = live.kernel.prepare_reroute(site, &old, controls, order)? else {
        return Ok(None);
    };
    drop(old);
    charge.shrink(size_of::<MixTransition>() as u64 + route.order_bytes());
    Ok(Some((route, charge)))
}

fn union_order(
    new: &Mixer,
    site: RouteMove,
    budget: Budget,
    kernel: &PreparedMixer,
) -> Result<Option<Vec<u32>>, ControlError> {
    let mut union = new.clone();
    let mut ids: Vec<_> = union.sends.iter().map(|send| send.id.0).collect();
    ids.sort_unstable();
    let spare = (0..)
        .zip(ids)
        .find_map(|(expected, actual)| (expected != actual).then_some(expected))
        .unwrap_or(union.sends.len() as u64);
    // This send adds only the departing dependency to the compiler's schedule.
    // Rendering reads the real main tap at its original gather position.
    union.sends.push(Send {
        id: SendId(spare),
        from: site.source,
        to: site.from,
        tap: Tap::PostFader,
        gain: 0.0,
    });
    let Ok(compiled) = compile(&union, budget) else {
        return Ok(None);
    };
    let mut order =
        super::runtime::reserved(new.tracks.len()).map_err(|_| ControlError::BuildFailed)?;
    for &track in compiled.levels.iter().flatten() {
        order.push(kernel.track_index(track).ok_or(ControlError::Rejected)?);
    }
    Ok(Some(order))
}

/// Prepares `setup` for `rate`, off-thread, plus one engine-owned source per channel
/// instance in `aliases` (`SourceId::Instance`) on the given track: a channel that is removed
/// keeps that route while it fades, whatever later happens to its ID. `LegacyDirect`
/// prepares nothing.
#[cfg(test)]
pub(crate) fn prepare(
    setup: &MixSetup,
    rate: f32,
    aliases: impl Iterator<Item = (u64, MixerTrackId)> + Clone,
    memory: &MixerMemory,
) -> Result<Option<Box<LiveMix>>, ControlError> {
    prepare_with_workers(setup, rate, aliases, memory, None)
}

pub(crate) fn prepare_with_workers(
    setup: &MixSetup,
    rate: f32,
    aliases: impl Iterator<Item = (u64, MixerTrackId)> + Clone,
    memory: &MixerMemory,
    workers: Option<&mut LiveWorkerPool>,
) -> Result<Option<Box<LiveMix>>, ControlError> {
    let empty = MixerControls::default();
    let (mix, controls) = match setup {
        MixSetup::LegacyDirect => return Ok(None),
        MixSetup::Routed(mix) => (mix, &empty),
        MixSetup::Controlled { mix, controls } => (mix, controls),
    };
    let alias_count = aliases.clone().count() as u64;
    let (mut charge, device_bytes) =
        reserve_preparation(mix, rate, alias_count, &controls.bypass, memory)?;
    let (devices, kinds) = mix.checked()?;
    let mut mixer = mix.mixer.clone();
    mixer
        .sources
        .extend(aliases.map(|(instance, destination)| Source {
            id: SourceId::Instance(instance),
            destination,
        }));
    let compiled = compile(&mixer, live_budget(&mix.mixer, alias_count))
        .map_err(|_| ControlError::Rejected)?;
    let mut bindings = Vec::with_capacity(devices.len());
    for (d, kind) in devices.iter().zip(kinds) {
        let device = construct(d, rate)?;
        bindings.push(PreparedInsert::with_identity(
            d.insert,
            device,
            InsertIdentity { kind, seed: d.seed },
        ));
    }
    let kernel = PreparedMixer::prepare_live(
        &compiled,
        bindings,
        &mix.gains,
        controls,
        PrepareConfig {
            sample_rate: rate,
            max_frames: BLOCK,
            max_bytes: budget().memory_bytes,
        },
    )
    .map_err(|_| ControlError::Rejected)?;
    let sources = kernel
        .source_buffers()
        .map_err(|_| ControlError::BuildFailed)?;
    let retained = sum([
        device_bytes,
        kernel.resources().audio_bytes,
        kernel.resources().table_bytes,
        sources
            .storage_bytes()
            .map_err(|_| ControlError::Rejected)?,
        size_of::<LiveMix>() as u64,
    ])?;
    let staged = if let Some(workers) = workers {
        workers.stage(&kernel, &compiled, memory)?
    } else {
        None
    };
    drop((mixer, devices, compiled));
    charge.shrink(retained);
    Ok(Some(Box::new(LiveMix {
        kernel: KernelSlot(Some(kernel)),
        sources,
        staged,
        charge: Some(charge),
    })))
}

/// Checks whether a fresh mix's complete preparation fits alongside all retained mixes.
pub(crate) fn check_preparation(
    setup: &MixSetup,
    rate: f32,
    aliases: u64,
    memory: &MixerMemory,
) -> Result<(), ControlError> {
    let (mix, bypass) = match setup {
        MixSetup::LegacyDirect => return Ok(()),
        MixSetup::Routed(mix) => (mix, &[][..]),
        MixSetup::Controlled { mix, controls } => (mix, controls.bypass.as_slice()),
    };
    reserve_preparation(mix, rate, aliases, bypass, memory).map(|_| ())
}

fn reserve_preparation(
    mix: &RoutedMix,
    rate: f32,
    aliases: u64,
    bypass: &[InsertBypass],
    memory: &MixerMemory,
) -> Result<(Reservation, u64), ControlError> {
    let (peak, payload, largest) = preparation_bound(mix, rate, aliases)?;
    let peak = sum([peak, bypass_bound(&mix.mixer, bypass)?])?;
    let charge = memory.reserve(peak).map_err(|error| match error {
        ControlError::Rejected => mixer_budget_error(rate, largest),
        ControlError::Full => mixer_memory_busy(rate, largest),
        other => other,
    })?;
    Ok((charge, payload))
}

fn bypass_bound(mixer: &Mixer, targets: &[InsertBypass]) -> Result<u64, ControlError> {
    if targets.is_empty() {
        return Ok(0);
    }
    if targets
        .windows(2)
        .any(|pair| pair[0].insert >= pair[1].insert)
    {
        return Err(ControlError::Rejected);
    }
    let mut matched = 0;
    let mut frames = 0;
    for insert in mixer.tracks.iter().flat_map(|track| &track.inserts) {
        if targets
            .binary_search_by_key(&insert.id, |target| target.insert)
            .is_ok()
        {
            matched += 1;
            frames = sum([frames, u64::from(insert.latency_frames)])?;
        }
    }
    if matched != targets.len() {
        return Err(ControlError::Rejected);
    }
    sum([
        product(sum([frames, BLOCK as u64])?, STEREO_FRAME_BYTES)?,
        product(targets.len() as u64, BYPASS_TABLE_BYTES)?,
    ])
}

// The compiler allowance covers topology copies, adjacency, sort scratch and the
// conservative delay/audio bound. Reserve another routing-table allowance for the
// simultaneous compiled topology, planner work/descriptors and kernel maps/tables.
// Count normalized banks, pulled storage and the fixed stereo scratch separately.
// This bounds requested payload, not allocator bookkeeping or caller-owned sessions,
// channel devices, graph/timeline shells or fixed-size queue slots.
fn preparation_bound(
    mix: &RoutedMix,
    rate: f32,
    aliases: u64,
) -> Result<(u64, u64, Option<&str>), ControlError> {
    let normalized = mix.normalized_bytes()?;
    let mut device_bytes = 0;
    let mut largest = None;
    let mut largest_bytes = 0;
    for device in &mix.devices {
        let bytes = grooviq_dsp::max_memory_bytes(&device.kind, rate)
            .map_err(|_| ControlError::Rejected)?;
        device_bytes = sum([device_bytes, bytes])?;
        if bytes > largest_bytes {
            largest = Some(device.kind.as_str());
            largest_bytes = bytes;
        }
    }
    let topology = admit(
        &mix.mixer,
        live_budget(&mix.mixer, aliases),
        aliases,
        device_bytes,
    )
    .map_err(|error| match error {
        super::CompileError::Budget {
            resource: super::Limit::Memory,
            ..
        } => mixer_budget_error(rate, largest),
        _ => ControlError::Rejected,
    })?;
    let routing_tables = product(
        sum([topology.nodes, topology.edges])?,
        ROUTING_BYTES_PER_ITEM,
    )?;
    let source_count = sum([mix.mixer.sources.len() as u64, aliases])?;
    let stereo_block = (2 * BLOCK * size_of::<f32>()) as u64;
    let pulls = product(
        source_count,
        sum([stereo_block, size_of::<SourceId>() as u64])?,
    )?;
    let peak = sum([
        topology.memory_bytes,
        routing_tables,
        product(mix.mixer.tracks.len() as u64, TRACK_TABLE_BYTES)?,
        normalized,
        pulls,
        2 * stereo_block,
        size_of::<LiveMix>() as u64,
        product(topology.edges, GATE_TABLE_BYTES)?,
        // Every live routed kernel can be followed by a controlled install.
        product(
            mix.mixer.tracks.len() as u64,
            sum([ROLE_BYTES, PATH_TABLE_BYTES])?,
        )?,
    ])?;
    Ok((peak, device_bytes, largest))
}

fn mixer_budget_error(rate: f32, largest: Option<&str>) -> ControlError {
    if let Some(kind) = registered_kind(largest) {
        ControlError::MixerBudget {
            rate_bits: rate.to_bits(),
            largest_insert: kind,
        }
    } else {
        ControlError::Rejected
    }
}

fn mixer_memory_busy(rate: f32, largest: Option<&str>) -> ControlError {
    ControlError::MixerMemoryBusy {
        rate_bits: rate.to_bits(),
        largest_insert: registered_kind(largest),
    }
}

fn registered_kind(kind: Option<&str>) -> Option<&'static str> {
    insert_kinds().iter().copied().find(|&id| Some(id) == kind)
}

fn sum(values: impl IntoIterator<Item = u64>) -> Result<u64, ControlError> {
    values
        .into_iter()
        .try_fold(0u64, |a, b| a.checked_add(b).ok_or(ControlError::Rejected))
}

fn product(a: u64, b: u64) -> Result<u64, ControlError> {
    a.checked_mul(b).ok_or(ControlError::Rejected)
}

/// A survivor parameter that differs from the previous setup: `(insert, index, value)`.
type ParamDelta = (InsertId, u32, f32);

#[derive(Default)]
pub(crate) struct MixChanges {
    // Both lists are ordered by insert ID.
    transfers: Vec<InsertId>,
    params: Vec<ParamDelta>,
    _charge: Option<Reservation>,
}

/// Plans which devices of `old` (the mirrored previous setup) survive into `new`: same
/// insert, kind and seed (the rate and the actual identities are checked again on install),
/// and which of their parameters change. Off-thread.
pub(crate) fn plan(
    old: &MixSetup,
    new: &MixSetup,
    rate: f32,
    memory: &MixerMemory,
) -> Result<MixChanges, ControlError> {
    let (Some(old), Some(new)) = (old.routed(), new.routed()) else {
        return Ok(MixChanges::default());
    };
    let inserts = new.devices.len();
    let max_params = new.devices.iter().try_fold(0usize, |total, d| {
        let spec = grooviq_dsp::param_spec(&d.kind).ok_or(ControlError::Rejected)?;
        total.checked_add(spec.len()).ok_or(ControlError::Rejected)
    })?;
    let bytes = sum([
        old.normalized_bytes()?,
        new.normalized_bytes()?,
        product(inserts as u64, size_of::<InsertId>() as u64)?,
        product(max_params as u64, size_of::<ParamDelta>() as u64)?,
    ])?;
    let mut charge = memory.reserve(bytes).map_err(|error| match error {
        ControlError::Full => mixer_memory_busy(rate, None),
        other => other,
    })?;
    let (old_devices, _) = old.checked()?;
    let (new_devices, _) = new.checked()?;
    let mut transfers = Vec::with_capacity(inserts);
    let mut params = Vec::with_capacity(max_params);
    // Both sorted by insert, so `transfers` is strictly increasing.
    for d in &new_devices {
        let Ok(at) = old_devices.binary_search_by_key(&d.insert, |o| o.insert) else {
            continue;
        };
        let o = &old_devices[at];
        if o.kind != d.kind || o.seed != d.seed {
            continue;
        }
        transfers.push(d.insert);
        for (index, (a, b)) in (0u32..).zip(o.params.iter().zip(&d.params)) {
            if a.to_bits() != b.to_bits() {
                params.push((d.insert, index, *b));
            }
        }
    }
    drop((old_devices, new_devices));
    charge.shrink(sum([
        product(transfers.capacity() as u64, size_of::<InsertId>() as u64)?,
        product(params.capacity() as u64, size_of::<ParamDelta>() as u64)?,
    ])?);
    Ok(MixChanges {
        transfers,
        params,
        _charge: Some(charge),
    })
}

impl LiveMix {
    /// Takes compatible device, delay, gate and fader histories from `old`, applying parameter
    /// deltas only to transferred devices. Other inserts use their prepared parameter banks.
    /// Real-time safe.
    pub(crate) fn adopt(
        &mut self,
        old: &mut LiveMix,
        changes: &MixChanges,
        transition: Option<&mut MixTransition>,
    ) {
        let transition = transition.and_then(|owner| {
            if self
                .kernel
                .can_carry_transition(&old.kernel, &changes.transfers, &mut owner.kind)
            {
                Some(&mut owner.kind)
            } else {
                // The edit is already accepted. Retire the now-silent owner through
                // the same ticket path and use ordinary provenance for the install.
                owner.stop();
                None
            }
        });
        self.kernel.adopt_prepared(
            &mut old.kernel,
            &changes.transfers,
            &changes.params,
            transition,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::super::{MASTER, SourceBlock, SystemSource, Track};
    use super::*;
    use crate::graph::Graph;
    use grooviq_dsp::{HostDomain, HostTransport};

    mod stage_clock_edit;

    const FADER_RATE: f32 = 48_000.0;
    const FADER_SOURCE: SourceId = SourceId::System(SystemSource::Tone);

    #[test]
    fn only_excess_instance_routes_get_bounded_node_headroom() {
        let mixer = Mixer {
            sources: [
                FADER_SOURCE,
                SourceId::AudioTrack(7),
                SourceId::Channel(7),
                SourceId::Channel(9),
            ]
            .map(|id| Source {
                id,
                destination: MASTER,
            })
            .to_vec(),
            ..Mixer::default()
        };
        let base = budget();
        let cap = crate::graph::MAX_LEAVING as u64;
        for (aliases, extra) in [(0, 0), (1, 0), (2, 0), (3, 1), (4, 2), (3 + cap, cap)] {
            let limits = live_budget(&mixer, aliases);
            assert_eq!(limits.nodes, base.nodes + extra);
            assert_eq!(limits.edges, base.edges);
            assert_eq!(limits.buffers, base.buffers);
            assert_eq!(limits.memory_bytes, base.memory_bytes);
        }
    }

    fn master_fader(memory: &MixerMemory, target: f32) -> Box<LiveMix> {
        let mix = MixSetup::Routed(RoutedMix {
            mixer: Mixer {
                tracks: vec![Track {
                    id: MASTER,
                    output: None,
                    inserts: vec![],
                }],
                sources: vec![Source {
                    id: FADER_SOURCE,
                    destination: MASTER,
                }],
                ..Mixer::default()
            },
            gains: vec![TrackGain {
                track: MASTER,
                left: target,
                right: target,
            }],
            devices: vec![],
        });
        prepare(&mix, FADER_RATE, std::iter::empty(), memory)
            .unwrap()
            .unwrap()
    }

    #[test]
    fn valid_empty_kernel_renders_consume_no_fader_samples() {
        let memory = MixerMemory::default();
        let mut old = master_fader(&memory, 1.0);
        let mut next = master_fader(&memory, 0.0);
        next.adopt(&mut old, &MixChanges::default(), None);
        let mut host = HostTransport {
            domain: HostDomain::Pattern,
            frame: 0,
            frames: 0,
            sample_rate: FADER_RATE,
            bpm: 120.0,
            playing: false,
            anchor_frame: 0,
            anchor_tick: 0.0,
            shift: 0,
            loop_start: 0,
            loop_end: 0,
            stream_generation: 0,
            discontinuity: 0,
            changed: false,
        };
        let source = |samples| {
            [SourceBlock {
                id: FADER_SOURCE,
                left: samples,
                right: samples,
            }]
        };
        let [mut left, mut right] = [[-1.0]; 2];
        next.kernel
            .render(&host, &source(&[]), &mut left, &mut right)
            .unwrap();
        next.kernel
            .render_pulled(&host, &next.sources, &mut left, &mut right)
            .unwrap();
        assert_eq!([left, right], [[-1.0]; 2]);
        host.frames = 1;
        next.kernel
            .render(&host, &source(&[1.0]), &mut left, &mut right)
            .unwrap();
        assert_eq!([left, right], [[239.0 / 240.0]; 2]);
    }

    #[test]
    fn refused_stale_or_foreign_install_keeps_an_active_fader_waveform() {
        let memory = MixerMemory::default();
        let mut edited = Graph::new(FADER_RATE, 0);
        let mut reference = Graph::new(FADER_RATE, 0);
        let install = |graph: &mut Graph, generation, base, revision, target| {
            let mut candidate = MixInstall {
                generation,
                base,
                revision,
                live: Some(master_fader(&memory, target)),
                changes: MixChanges::default(),
                transition: None,
                installed_at: None,
            };
            graph.install_mix(&mut candidate, 0);
            candidate.installed_at.is_some()
        };
        let [mut left, mut right, mut dry_left, mut dry_right] = [[0.0; BLOCK]; 4];
        for graph in [&mut edited, &mut reference] {
            graph.set_initial_mix(Some(master_fader(&memory, 1.0)), 0);
            graph.set_tone(true, 437.0, -12.0);
            for _ in 0..5 {
                assert_eq!(graph.render(&mut left, &mut right, &[], None), (0, true));
            }
            assert!(install(graph, 0, 0, 1, 0.25));
            assert_eq!(graph.render(&mut left, &mut right, &[], None), (0, true));
        }
        assert!(!install(&mut edited, 0, 0, 2, 3.0));
        assert!(!install(&mut edited, 1, 1, 2, 4.0));
        assert_eq!(edited.mix_revision(), 1);
        for _ in 0..4 {
            assert_eq!(edited.render(&mut left, &mut right, &[], None), (0, true));
            assert_eq!(
                reference.render(&mut dry_left, &mut dry_right, &[], None),
                (0, true)
            );
            assert_eq!(left, dry_left);
            assert_eq!(right, dry_right);
        }
    }

    #[test]
    fn stale_controlled_install_leaves_the_master_gate_ramping() {
        let memory = MixerMemory::default();
        let mut graph = Graph::new(FADER_RATE, 0);
        let mut reference = Graph::new(FADER_RATE, 0);
        let install = |graph: &mut Graph, generation, base, revision, mute| {
            let setup = MixSetup::Controlled {
                mix: RoutedMix {
                    mixer: Mixer {
                        tracks: vec![Track {
                            id: MASTER,
                            output: None,
                            inserts: vec![],
                        }],
                        sources: vec![Source {
                            id: FADER_SOURCE,
                            destination: MASTER,
                        }],
                        ..Mixer::default()
                    },
                    gains: vec![],
                    devices: vec![],
                },
                controls: MixerControls {
                    muted_tracks: if mute { vec![MASTER] } else { vec![] },
                    ..MixerControls::default()
                },
            };
            let mut update = MixInstall {
                generation,
                base,
                revision,
                changes: MixChanges::default(),
                live: prepare(&setup, FADER_RATE, std::iter::empty(), &memory).unwrap(),
                transition: None,
                installed_at: None,
            };
            graph.install_mix(&mut update, 0);
            update.installed_at.is_some()
        };
        let [mut left, mut right, mut expected_l, mut expected_r] = [[0.0; BLOCK]; 4];
        for graph in [&mut graph, &mut reference] {
            graph.set_initial_mix(Some(master_fader(&memory, 1.0)), 0);
            graph.set_tone(true, 437.0, -12.0);
            graph.render(&mut left, &mut right, &[], None);
            assert!(install(graph, 0, 0, 1, true));
            graph.render(&mut left, &mut right, &[], None);
        }
        assert!(!install(&mut graph, 0, 0, 2, false));
        assert!(!install(&mut graph, 1, 1, 2, false));
        for _ in 0..4 {
            graph.render(&mut left, &mut right, &[], None);
            reference.render(&mut expected_l, &mut expected_r, &[], None);
            assert_eq!(left, expected_l);
            assert_eq!(right, expected_r);
        }
        assert_eq!(graph.mix_revision(), 1);
        assert_eq!(right, [0.0; BLOCK]);
    }

    #[test]
    fn delay_preparation_reserves_its_exact_rate_aware_peak() {
        let id = InsertId(1);
        let mut mix = RoutedMix {
            mixer: Mixer {
                tracks: vec![Track {
                    id: MASTER,
                    output: None,
                    inserts: vec![super::super::Insert {
                        id,
                        latency_frames: 0,
                        memory_bytes: 0,
                    }],
                }],
                ..Mixer::default()
            },
            gains: vec![],
            devices: vec![InsertDevice {
                insert: id,
                kind: "delay".into(),
                seed: 0,
                params: vec![],
            }],
        };
        let (peak, payload, _) = preparation_bound(&mix, 48_000.0, 0).unwrap();
        let (higher, higher_payload, _) = preparation_bound(&mix, 96_000.0, 0).unwrap();
        assert_eq!(payload, 2_304_456);
        assert_eq!(higher_payload, 4_608_456);
        assert_eq!(higher - peak, 2_304_000);

        let mut memory = MixerMemory::default();
        let setup = MixSetup::Routed(mix.clone());
        let build =
            |setup, rate, memory: &MixerMemory| prepare(setup, rate, std::iter::empty(), memory);
        memory.set_limit(peak - 1);
        assert!(matches!(
            build(&setup, 48_000.0, &memory),
            Err(ControlError::MixerBudget { .. })
        ));
        memory.set_limit(peak);
        assert!(build(&setup, 96_000.0, &memory).is_err());
        let live = build(&setup, 48_000.0, &memory).unwrap().unwrap();
        let retained = payload
            + live.kernel.resources().audio_bytes
            + live.kernel.resources().table_bytes
            + live.sources.storage_bytes().unwrap()
            + size_of::<LiveMix>() as u64;
        assert!(memory.reserve(peak - retained).is_ok());
        assert!(matches!(
            memory.reserve(peak - retained + 1),
            Err(ControlError::Full)
        ));
        drop(live);
        assert!(memory.reserve(peak).is_ok());

        // A caller can opt into a larger preparation allowance. It still has to
        // fit even though the rate-specific registry needs one byte less.
        mix.mixer.tracks[0].inserts[0].memory_bytes = payload + 1;
        let setup = MixSetup::Routed(mix);
        assert!(matches!(
            build(&setup, 48_000.0, &memory),
            Err(ControlError::MixerBudget { .. })
        ));
        memory.set_limit(peak + 1);
        assert!(build(&setup, 48_000.0, &memory).is_ok());
        eprintln!(
            "Delay at 48 kHz: prepare reservation {peak} B, retained {retained} B; 96 kHz peak {higher} B"
        );
    }

    #[test]
    fn bypass_admission_and_latency_change_keep_retired_storage_until_reclaim() {
        let id = InsertId(12);
        let setup = |oversampling| {
            MixSetup::Routed(RoutedMix {
                mixer: Mixer {
                    tracks: vec![Track {
                        id: MASTER,
                        output: None,
                        inserts: vec![super::super::Insert {
                            id,
                            latency_frames: 64,
                            memory_bytes: 0,
                        }],
                    }],
                    sources: vec![Source {
                        id: FADER_SOURCE,
                        destination: MASTER,
                    }],
                    ..Mixer::default()
                },
                gains: vec![],
                devices: vec![InsertDevice {
                    insert: id,
                    kind: "drive".into(),
                    seed: 0,
                    params: vec![1.0, 6.0, 0.0, 1.0, 0.0, oversampling],
                }],
            })
        };
        let before = setup(2.0);
        let after = setup(1.0);
        let MixSetup::Routed(mix) = &before else {
            unreachable!()
        };
        let (base_peak, device_bytes, _) = preparation_bound(mix, FADER_RATE, 0).unwrap();
        let extra_tables = BYPASS_TABLE_BYTES;
        let extra_peak = (64 + BLOCK as u64) * 8 + extra_tables;
        let mut memory = MixerMemory::default();
        let bind = |setup: &MixSetup, bypassed, memory: &MixerMemory| {
            let setup = MixSetup::Controlled {
                mix: setup.routed().unwrap().clone(),
                controls: MixerControls {
                    bypass: vec![InsertBypass {
                        insert: id,
                        bypassed,
                    }],
                    ..MixerControls::default()
                },
            };
            prepare(&setup, FADER_RATE, std::iter::empty(), memory)
        };
        memory.set_limit(base_peak + extra_peak - 1);
        assert!(matches!(
            bind(&before, false, &memory),
            Err(ControlError::MixerBudget { .. })
        ));
        let standard = prepare(&before, FADER_RATE, std::iter::empty(), &memory)
            .unwrap()
            .unwrap();
        let standard_resources = standard.kernel.resources();
        drop(standard);
        memory.set_limit(base_peak + extra_peak);
        let mut old = bind(&before, false, &memory).unwrap().unwrap();
        let opted_resources = old.kernel.resources();
        assert_eq!(
            opted_resources.audio_bytes - standard_resources.audio_bytes,
            (49 + BLOCK as u64) * 8
        );
        assert_eq!(
            opted_resources.table_bytes - standard_resources.table_bytes,
            extra_tables
        );
        assert_eq!(old.kernel.master_latency_frames(), Some(49));

        let host = HostTransport {
            domain: HostDomain::Pattern,
            frame: 0,
            frames: BLOCK as u32,
            sample_rate: FADER_RATE,
            bpm: 120.0,
            playing: false,
            anchor_frame: 0,
            anchor_tick: 0.0,
            shift: 0,
            loop_start: 0,
            loop_end: 0,
            stream_generation: 0,
            discontinuity: 0,
            changed: false,
        };
        let mut impulse = [0.0; BLOCK];
        impulse[BLOCK - 1] = 0.5;
        let blocks = [SourceBlock {
            id: FADER_SOURCE,
            left: &[0.0; BLOCK],
            right: &impulse,
        }];
        let [mut left, mut right] = [[0.0; BLOCK]; 2];
        old.kernel
            .render(&host, &blocks, &mut left, &mut right)
            .unwrap();

        let limit = 64 << 20;
        memory.set_limit(limit);
        let candidate = bind(&after, true, &memory).unwrap().unwrap();
        assert_eq!(candidate.kernel.master_latency_frames(), Some(43));
        let retained = |live: &LiveMix| {
            let r = live.kernel.resources();
            r.audio_bytes
                + r.table_bytes
                + live.sources.storage_bytes().unwrap()
                + device_bytes
                + size_of::<LiveMix>() as u64
        };
        let held = retained(&old) + retained(&candidate);
        let mut graph = Graph::new(FADER_RATE, 0);
        graph.set_initial_mix(Some(old), 0);
        let mut install = MixInstall {
            generation: 0,
            base: 0,
            revision: 1,
            live: Some(candidate),
            changes: plan(&before, &after, FADER_RATE, &memory).unwrap(),
            transition: None,
            installed_at: None,
        };
        graph.install_mix(&mut install, 0);
        assert_eq!(install.installed_at, Some(0));
        assert_eq!(graph.render(&mut left, &mut right, &[], None), (0, true));
        assert_eq!(
            right, [0.0; BLOCK],
            "latency change starts with a fresh dry history"
        );
        // Isolate the mix charges from the retired parameter-delta charge.
        drop(std::mem::take(&mut install.changes));
        assert!(matches!(
            memory.reserve(limit - held + 1),
            Err(ControlError::Full)
        ));
        drop(install);
        assert!(memory.reserve(limit - held + 1).is_ok());
    }

    #[test]
    fn mix_transition_reserves_its_footprint_and_keeps_the_outgoing_charge_until_drop() {
        let before = crate::controller::restricted_rate_test_mix();
        let MixSetup::Routed(mut after) = before.clone() else {
            unreachable!()
        };
        after.mixer.tracks[0].inserts.clear();
        after.devices.clear();
        let after = MixSetup::Routed(after);
        for ((before, after), reroute) in [
            ((before, after), false),
            (crate::controller::reroute_test_pair(), true),
        ] {
            let mut memory = MixerMemory::default();
            let limit = 64 << 20;
            memory.set_limit(limit);
            let old = prepare(&before, FADER_RATE, std::iter::empty(), &memory)
                .unwrap()
                .unwrap();
            let new = prepare(&after, FADER_RATE, std::iter::empty(), &memory)
                .unwrap()
                .unwrap();
            let changes = plan(&before, &after, FADER_RATE, &memory).unwrap();
            let retained = |mix: &LiveMix| {
                let resources = mix.kernel.resources();
                resources.audio_bytes
                    + resources.table_bytes
                    + mix.sources.storage_bytes().unwrap()
                    + size_of::<LiveMix>() as u64
            };
            let payload = if reroute {
                0
            } else {
                grooviq_dsp::max_memory_bytes("bitcrusher", FADER_RATE).unwrap()
            };
            let outgoing = retained(&old) + payload;
            let held = outgoing + retained(&new);
            let order_bytes = if reroute {
                after.routed().unwrap().mixer.tracks.len() * size_of::<u32>()
            } else {
                0
            };
            let footprint = (size_of::<MixTransition>() + order_bytes) as u64;
            let mut install = MixInstall {
                base: 0,
                generation: 0,
                revision: 1,
                live: Some(new),
                changes,
                transition: None,
                installed_at: None,
            };
            let blocked = memory.reserve(limit - held - footprint + 1).unwrap();
            assert!(matches!(
                install.prepare_transition(&before, &after, FADER_RATE, &memory, || true),
                Err(ControlError::MixerMemoryBusy { .. }),
            ));
            drop(blocked);
            install
                .prepare_transition(&before, &after, FADER_RATE, &memory, || true)
                .unwrap();
            let mut graph = Graph::new(FADER_RATE, 0);
            graph.set_initial_mix(Some(old), 0);
            let ticket = install.transition_ticket().unwrap();
            graph.install_mix(&mut install, 0);
            assert!(install.transition_ticket().is_none());
            assert!(install.installed_at.is_some());
            drop(install);
            assert!(graph.take_finished_transition().is_none());
            for _ in 0..4 {
                graph.render(&mut [0.0; BLOCK], &mut [0.0; BLOCK], &[], None);
            }
            let owner = graph.take_finished_transition().unwrap();
            assert!(owner.ticket == ticket);
            assert!(memory.reserve(limit - held - footprint).is_ok());
            assert!(matches!(
                memory.reserve(limit - held - footprint + 1),
                Err(ControlError::Full)
            ));
            drop(owner);
            assert!(memory.reserve(limit - held + outgoing).is_ok());
        }
    }

    fn oracle(kind: &str, seed: u64) -> Box<dyn Device> {
        // Independent expected mapping: XOR the two 32-bit halves for 32-bit RNGs.
        let narrow = (seed % 4_294_967_296) as u32 ^ (seed / 4_294_967_296) as u32;
        match kind {
            "bitcrusher" => Box::new(grooviq_dsp::bitcrusher::Bitcrusher::with_seed(
                48000.0, narrow,
            )),
            "lofi_colour" => Box::new(grooviq_dsp::lofi_colour::LofiColour::with_seed(
                48000.0, narrow,
            )),
            "shimmer_reverb" => Box::new(grooviq_dsp::shimmer_reverb::ShimmerReverb::with_seed(
                48000.0, seed,
            )),
            "character_delay" => Box::new(grooviq_dsp::character_delay::CharacterDelay::with_seed(
                48000.0, seed,
            )),
            "algorithmic_reverb" => Box::new(
                grooviq_dsp::algorithmic_reverb::AlgorithmicReverb::with_seed(48000.0, seed),
            ),
            _ => unreachable!(),
        }
    }

    fn render(mut device: Box<dyn Device>, params: &[(u32, f32)]) -> Vec<u32> {
        for &(index, value) in params {
            device.set_param(index, value);
        }
        let mut out = Vec::with_capacity(32_000);
        for block in 0..250 {
            let mut l = std::array::from_fn::<_, 64, _>(|i| {
                let frame = block * 64 + i;
                ((frame * 7919 % 2003) as f32 / 2003.0 - 0.5) * 0.4
            });
            let mut r = std::array::from_fn::<_, 64, _>(|i| {
                let frame = block * 64 + i;
                ((frame * 104729 % 1999) as f32 / 1999.0 - 0.3) * 0.25
            });
            device.process(&mut l, &mut r, None, &[]);
            for (a, b) in l.into_iter().zip(r) {
                out.extend([a.to_bits(), b.to_bits()]);
            }
        }
        out
    }

    #[test]
    fn built_in_declarations_cover_sampled_native_rates_and_widest_limiter_latency() {
        for kind in insert_kinds() {
            let declared = describe_builtin_insert(InsertId(1), kind).unwrap();
            for rate in [
                8000.0, 22050.0, 44100.0, 48000.0, 96000.0, 192000.0, 384000.0,
            ] {
                if let Some(latency) = grooviq_dsp::max_latency_frames(kind, rate) {
                    assert!(declared.latency_frames >= latency, "{kind} at {rate}");
                    let payload = grooviq_dsp::max_memory_bytes(kind, rate).unwrap();
                    assert!(declared.memory_bytes >= payload, "{kind} at {rate}");
                }
            }
        }
        // The limiter's widest 1.5 ms lookahead is 576 frames, with one frame on the input.
        assert_eq!(
            describe_builtin_insert(InsertId(99), "limiter")
                .unwrap()
                .latency_frames,
            575
        );
    }

    #[test]
    fn insert_factory_honors_every_seeded_device_and_both_seed_halves() {
        let cases: [(&str, &[(u32, f32)]); 5] = [
            (
                "bitcrusher",
                &[(0, 4.0), (1, 12.0), (2, 0.5), (3, 0.4), (4, 1.0), (5, 0.8)],
            ),
            (
                "lofi_colour",
                &[(0, 1.0), (1, 0.7), (2, 0.5), (3, 0.2), (5, 0.3), (7, 0.0)],
            ),
            ("shimmer_reverb", &[(0, 1.0), (4, 0.8), (5, 0.8)]),
            (
                "character_delay",
                &[(0, 0.0), (2, 2.0), (3, 0.25), (7, 1.0), (9, 2.0), (10, 1.0)],
            ),
            ("algorithmic_reverb", &[]),
        ];
        for (kind, params) in cases {
            let mut expected = Vec::new();
            for seed in [123, 456, (1_u64 << 32) | 123] {
                let mut full: Vec<_> = grooviq_dsp::param_spec(kind)
                    .unwrap()
                    .iter()
                    .map(|&(_, _, default)| default)
                    .collect();
                for &(index, value) in params {
                    full[index as usize] = value;
                }
                let bank: Vec<_> = (0u32..).zip(full.iter().copied()).collect();
                let reference = render(oracle(kind, seed), &bank);
                let device = InsertDevice {
                    insert: InsertId(1),
                    kind: kind.into(),
                    seed,
                    params: full,
                };
                let actual = render(construct(&device, 48000.0).unwrap(), &[]);
                assert_eq!(
                    actual.iter().zip(&reference).position(|(a, b)| a != b),
                    None,
                    "{kind} must use the requested seed {seed}"
                );
                expected.push(reference);
            }
            assert!(
                expected[0] != expected[1],
                "{kind} fixture must expose seed changes"
            );
            // Native u64 devices may intentionally map several seeds to one phase.
            // The host's explicit 32-bit fold must retain the high-half contribution.
            if matches!(kind, "bitcrusher" | "lofi_colour") {
                assert!(
                    expected[0] != expected[2],
                    "{kind} must use both seed halves"
                );
            }
        }
    }
}
