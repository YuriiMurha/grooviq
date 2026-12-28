//! From a project to what the engine plays: instrument parameter lists, a pattern with swing
//! applied, and the whole [`EngineState`].

use crate::mixer::MixerError;
use crate::model::{
    BPM, Channel, DEFAULT_STEPS, DEFAULT_VELOCITY, MAX_STEPS, Pattern, Project, TimeSignature,
    VOLUME,
};
use grooviq_dsp::sampler::{self, SampleBuf};
use grooviq_dsp::synth;
use grooviq_engine::{
    ChannelId, ChannelMix, ChannelSetup, EngineState, InstrumentKind, MAX_CHANNELS,
    MAX_CHOKE_GROUP, PatternData, STEP_TICKS, SeqNote,
};
use grooviq_engine::{Instrument, media_budget::MediaBudget};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

/// The channel's sampler parameters as the engine takes them: the full `SPEC` length, in
/// `PARAM_IDS` order, each clamped to its range. Missing (or non-finite) values are the
/// defaults; names that are not parameters are ignored.
pub fn sampler_values(channel: &Channel) -> Vec<f32> {
    values(&channel.sampler, &sampler::PARAM_IDS, &sampler::SPEC)
}

/// The channel's synth parameters as the engine takes them, like [`sampler_values`]: the full
/// `grooviq_dsp::synth::SPEC` length, in `PARAM_IDS` order, clamped, defaults for the rest.
pub fn synth_values(channel: &Channel) -> Vec<f32> {
    values(&channel.synth, &synth::PARAM_IDS, &synth::SPEC)
}

fn values(by_name: &BTreeMap<String, f32>, ids: &[&str], spec: &[(f32, f32, f32)]) -> Vec<f32> {
    ids.iter()
        .zip(spec)
        .map(|(id, &(min, max, default))| {
            by_name
                .get(*id)
                .filter(|v| v.is_finite())
                .map_or(default, |v| v.clamp(min, max))
        })
        .collect()
}

/// The pattern as the engine plays it. Swing moves a note that starts exactly on an odd step
/// (`tick % 480 == 240`) later by `round(swing * 120)` ticks. Notes of channels the project does
/// not have, and notes that start at or after the pattern's end, are dropped; the rest are
/// sorted by tick, channel, then slide (a slide follows the plain note it bends).
pub fn compile_pattern(project: &Project, pattern: &Pattern) -> PatternData {
    let steps = pattern.steps.clamp(1, MAX_STEPS);
    let length = steps * STEP_TICKS;
    let swing = if pattern.swing.is_finite() {
        pattern.swing.clamp(0.0, 1.0)
    } else {
        0.0
    };
    let delay = (swing * (STEP_TICKS / 2) as f32).round() as u32;
    let channels: HashSet<u32> = project.channels.iter().map(|c| c.id).collect();

    let mut notes: Vec<SeqNote> = pattern
        .notes
        .iter()
        .filter(|n| n.tick < length && channels.contains(&n.channel))
        .map(|n| SeqNote {
            tick: if n.tick % (2 * STEP_TICKS) == STEP_TICKS {
                n.tick + delay
            } else {
                n.tick
            },
            channel: ChannelId(n.channel),
            key: n.key.min(127),
            velocity: if n.velocity.is_finite() {
                n.velocity.clamp(0.0, 1.0)
            } else {
                DEFAULT_VELOCITY
            },
            length: n.length.max(1),
            slide: n.slide,
        })
        .collect();
    // A stable sort: notes that tie keep the order they have in the project.
    notes.sort_by_key(|n| (n.tick, n.channel, n.slide));
    PatternData { length, notes }
}

/// The engine's state for the project's current pattern. `samples` holds each sampler channel's
/// decoded sample by channel id; a sampler without one stays silent, and a synth channel never
/// takes one. Values are clamped so the engine never refuses the state, even for a project
/// nobody validated.
///
/// Refuses a mixer the engine does not play yet (see
/// [`crate::mixer::require_runtime_support`]) instead of rendering it dry.
pub fn engine_state(
    project: &Project,
    samples: &HashMap<u32, Arc<SampleBuf>>,
) -> Result<EngineState, MixerError> {
    engine_state_with_budget(project, samples, None)
}

pub(crate) fn engine_state_with_budget(
    project: &Project,
    samples: &HashMap<u32, Arc<SampleBuf>>,
    budget: Option<&MediaBudget>,
) -> Result<EngineState, MixerError> {
    let mix = crate::mixer_compile::compile_mix(project)?;
    let mut channels = channel_setups(project, samples);
    prepare_samplers(project, &mut channels, budget)?;

    let pattern = project
        .patterns
        .iter()
        .find(|p| p.id == project.current_pattern)
        .or_else(|| project.patterns.first())
        .map_or_else(
            || PatternData {
                length: DEFAULT_STEPS * STEP_TICKS,
                notes: Vec::new(),
            },
            |p| compile_pattern(project, p),
        );

    Ok(EngineState {
        bpm: finite_or(project.bpm, BPM.2).clamp(BPM.0, BPM.1),
        channels,
        pattern,
        time_signature: time_signature(project),
        mix,
        ..EngineState::default()
    })
}

/// Channel-only adapter; deliberately does not compile or call the song adapter. Refuses like
/// [`engine_state`].
pub fn compile_channels(
    project: &Project,
    samples: &HashMap<u32, Arc<SampleBuf>>,
) -> Result<Vec<ChannelSetup>, MixerError> {
    crate::mixer::require_runtime_support(project)?;
    let mut channels = channel_setups(project, samples);
    prepare_samplers(project, &mut channels, None)?;
    Ok(channels)
}

/// Automation validation needs only channel kinds and parameter tables.
/// Build the banks only for channels going to a live graph or export.
pub(crate) fn prepare_samplers(
    project: &Project,
    channels: &mut [ChannelSetup],
    budget: Option<&MediaBudget>,
) -> Result<(), MixerError> {
    if project.sampler_edits.is_empty() {
        return Ok(());
    }
    let standalone;
    let budget = match budget {
        Some(b) => b,
        None => {
            standalone = MediaBudget::default();
            &standalone
        }
    };
    for channel in channels {
        let id = channel.id.0;
        let Instrument::Sampler { sample, params } = &mut channel.instrument else {
            continue;
        };
        if project.sampler_edits.quarantined(id) {
            *sample = None;
            continue;
        }
        let Some(edit) = project.sampler_edits.get(id) else {
            continue;
        };
        let failure =
            || MixerError::Graph(format!("Sampler {id} could not prepare its saved audio"));
        let pcm = sample.as_ref().ok_or_else(failure)?;
        budget
            .sample(pcm)
            .map_err(|e| MixerError::Graph(e.to_string()))?;
        let charge = edit.buffer_bytes();
        let reservation = budget
            .reserve(charge)
            .map_err(|e| MixerError::Graph(e.to_string()))?;
        let bank = crate::sampler_edit::compile_edit(edit, pcm.clone()).map_err(|_| failure())?;
        if !Arc::ptr_eq(bank.audio(), pcm) {
            let bytes = (bank.audio().l.capacity() + bank.audio().r.capacity()) * size_of::<f32>();
            reservation
                .bind(1, bank.audio(), bytes)
                .map_err(|e| MixerError::Graph(e.to_string()))?;
        }
        channel.instrument = Instrument::EditedSampler {
            sample: sample.take(),
            bank: Arc::new(bank),
            params: std::mem::take(params),
        };
    }
    Ok(())
}

/// Base channel settings, before sampler audio preparation.
pub(crate) fn channel_setups(
    project: &Project,
    samples: &HashMap<u32, Arc<SampleBuf>>,
) -> Vec<ChannelSetup> {
    let mut seen = HashSet::new();
    project
        .channels
        .iter()
        .filter(|c| seen.insert(c.id))
        .take(MAX_CHANNELS)
        .map(|c| {
            let id = ChannelId(c.id);
            let mix = ChannelMix {
                volume: finite_or(c.volume, 1.0).clamp(VOLUME.0, VOLUME.1),
                pan: finite_or(c.pan, 0.0).clamp(-1.0, 1.0),
                mute: c.mute,
                solo: c.solo,
            };
            let setup = match c.instrument {
                InstrumentKind::Sampler => {
                    let mut params = sampler_values(c);
                    if let Some(edit) = project.sampler_edits.get(c.id) {
                        let trim = edit.map.trim_range();
                        let frames = edit.map.frames() as f64;
                        for (name, tick) in [("start", trim.start), ("end", trim.end)] {
                            if !c.sampler.contains_key(name) {
                                let index = sampler::PARAM_IDS
                                    .iter()
                                    .position(|&id| id == name)
                                    .unwrap();
                                params[index] = (tick as f64 / frames) as f32;
                            }
                        }
                    }
                    ChannelSetup::sampler(id, samples.get(&c.id).cloned(), params, mix)
                }
                InstrumentKind::Synth => ChannelSetup::synth(id, synth_values(c), mix),
            };
            ChannelSetup {
                choke: c.choke.min(MAX_CHOKE_GROUP),
                ..setup
            }
        })
        .collect()
}

/// The project's time signature, or 4/4 if it is not one the engine takes.
fn time_signature(project: &Project) -> (u8, u8) {
    let TimeSignature { beats, unit } = project.time_signature;
    if (1..=16).contains(&beats) && matches!(unit, 2 | 4 | 8 | 16) {
        (beats, unit)
    } else {
        (4, 4)
    }
}

fn finite_or(value: f32, default: f32) -> f32 {
    if value.is_finite() { value } else { default }
}
