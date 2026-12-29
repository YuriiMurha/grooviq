//! Control-side translation of a supported project mixer into the live engine's setup.

use crate::Project;
use crate::mixer::{Level, MixerError, Mode, SourceKey, Tap};
use grooviq_engine::mixer as engine;
use std::collections::{HashMap, HashSet};

fn tap(tap: Tap) -> engine::Tap {
    match tap {
        Tap::Pre => engine::Tap::PreFader,
        Tap::Post => engine::Tap::PostFader,
    }
}

/// Validate the complete stored mixer and expand it over the project's effective sources.
pub fn compile_mix(project: &Project) -> Result<engine::MixSetup, MixerError> {
    let mix = setup(project, false)?;
    mix.validate_for_channels(
        project
            .channels
            .iter()
            .map(|c| grooviq_engine::ChannelId(c.id)),
    )
    .map_err(|err| MixerError::Graph(format!("live mixer topology: {err}")))?;
    Ok(mix)
}

pub(crate) fn compile_with_gates(
    project: &Project,
) -> Result<(engine::MixSetup, engine::ChannelGates), MixerError> {
    compile_live(project, false)
}

pub(crate) fn compile_live(
    project: &Project,
    route_direct: bool,
) -> Result<(engine::MixSetup, engine::ChannelGates), MixerError> {
    let mix = setup(project, route_direct)?;
    let gates = mix
        .validated_channel_gates(
            project
                .channels
                .iter()
                .map(|c| grooviq_engine::ChannelId(c.id)),
        )
        .map_err(|err| MixerError::Graph(format!("live mixer topology: {err}")))?;
    Ok((mix, gates))
}

fn setup(project: &Project, route_direct: bool) -> Result<engine::MixSetup, MixerError> {
    project.validate_mixer()?;
    let mixer = &project.mixer;
    if mixer.mode == Mode::LegacyDirect && !route_direct {
        return Ok(engine::MixSetup::LegacyDirect);
    }
    let assigned_detectors: HashSet<_> = mixer.sidechains.iter().map(|s| s.to).collect();
    let mut controls = engine::MixerControls::default();
    let mut tracks = Vec::with_capacity(mixer.tracks.len());
    let mut gains = Vec::with_capacity(mixer.tracks.len());
    let mut devices = Vec::new();
    for track in &mixer.tracks {
        let id = engine::MixerTrackId(track.id.into());
        if track.mute {
            controls.muted_tracks.push(id);
        }
        if track.solo {
            controls.soloed_tracks.push(id);
        }
        let mut inserts = Vec::with_capacity(track.inserts.len());
        for insert in &track.inserts {
            let id = engine::InsertId(insert.id.into());
            let (_, highest_rate) = grooviq_dsp::sample_rate_range(&insert.device)
                .ok_or(MixerError::UnsupportedInsert(insert.id))?;
            inserts.push(engine::Insert {
                id,
                latency_frames: grooviq_dsp::max_latency_frames(&insert.device, highest_rate)
                    .ok_or(MixerError::UnsupportedInsert(insert.id))?,
                // The project has no sample rate. Live preparation charges the registry payload.
                memory_bytes: 0,
            });
            let mut params = insert.params.clone();
            if assigned_detectors.contains(&insert.id)
                && let Some(index) = grooviq_dsp::param_ids(&insert.device)
                    .and_then(|ids| ids.iter().position(|&id| id == "external_sidechain"))
            {
                // A connected but muted detector receives silence. Keep it in external mode
                // and leave the user's stored bank available if they remove the route.
                params[index] = 1.0;
            }
            devices.push(engine::InsertDevice {
                insert: id,
                kind: insert.device.clone(),
                seed: insert.seed,
                params,
            });
            controls.bypass.push(engine::InsertBypass {
                insert: id,
                bypassed: insert.bypass,
            });
        }
        tracks.push(engine::Track {
            id,
            output: track.output.map(|id| engine::MixerTrackId(id.into())),
            inserts,
        });
        gains.push(track_gain(track.id, track.level, track.pan));
    }
    let sends = mixer
        .sends
        .iter()
        .map(|s| engine::Send {
            id: engine::SendId(s.id.into()),
            from: engine::MixerTrackId(s.from.into()),
            to: engine::MixerTrackId(s.to.into()),
            tap: tap(s.tap),
            gain: s.gain,
        })
        .collect();
    let sidechains = mixer
        .sidechains
        .iter()
        .map(|s| {
            let from = engine::MixerTrackId(s.from.into());
            let to = engine::InsertId(s.to.into());
            let tap = tap(s.tap);
            if s.muted {
                controls.muted_detectors.push(engine::DetectorFeed {
                    from,
                    insert: to,
                    tap,
                });
            }
            engine::Sidechain { from, to, tap }
        })
        .collect();
    controls.muted_tracks.sort_unstable();
    controls.soloed_tracks.sort_unstable();
    controls.muted_detectors.sort_unstable();
    controls.bypass.sort_unstable_by_key(|target| target.insert);

    let assigned: HashMap<_, _> = mixer
        .sources
        .iter()
        .map(|a| (a.source, engine::MixerTrackId(a.destination.into())))
        .collect();
    let destination = |source| assigned.get(&source).copied().unwrap_or(engine::MASTER);
    let mut sources =
        Vec::with_capacity(project.channels.len() + project.arrangement.tracks.len() + 2);
    sources.extend(project.channels.iter().map(|c| engine::Source {
        id: engine::SourceId::Channel(c.id.into()),
        destination: destination(SourceKey::Channel(c.id)),
    }));
    sources.extend(project.arrangement.tracks.iter().map(|t| engine::Source {
        id: engine::SourceId::AudioTrack(t.id.into()),
        destination: destination(SourceKey::AudioTrack(t.id)),
    }));
    sources.extend(
        [engine::SystemSource::Tone, engine::SystemSource::Synth].map(|source| engine::Source {
            id: engine::SourceId::System(source),
            destination: engine::MASTER,
        }),
    );
    Ok(engine::MixSetup::Controlled {
        mix: engine::RoutedMix {
            mixer: engine::Mixer {
                tracks,
                sends,
                sidechains,
                sources,
            },
            gains,
            devices,
        },
        controls,
    })
}

pub(crate) fn track_gain(track: u32, level: Level, pan: f32) -> engine::TrackGain {
    let volume = match level {
        Level::Db(db) => grooviq_dsp::db_to_gain(db),
        Level::Silence => 0.0,
    };
    let [left, right] = grooviq_engine::ChannelMix {
        volume,
        pan,
        ..Default::default()
    }
    .gains(true);
    engine::TrackGain {
        track: engine::MixerTrackId(track.into()),
        left,
        right,
    }
}
