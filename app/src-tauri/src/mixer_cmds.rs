//! The native mixer boundary. Session owns admission, publication and shared Undo.
use crate::{Audio, lock};
use grooviq_engine::{BLOCK, InstrumentKind, mixer as engine_mixer};
use grooviq_project::{
    mixer::{EFFECTS, Insert, Level, Limits, Mixer, Send, SidechainKey, SourceKey, Tap, Track},
    mixer_edit::{CreatedId, FaderMove, FaderRelease, IdRef, MixerAck, MixerEdit, MixerView},
    session::Session,
};
use serde::{Deserialize, Serialize, de};
use std::{collections::BTreeMap, fmt, time::Instant};
use tauri::State;

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const MAX_REQUEST_BYTES: usize = 16 * 1024;

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MixerSnapshot {
    generation: u64,
    revision: u64,
    mixer: Mixer,
    // None means the binding must disable route choices.
    route_inputs: Option<Vec<RouteInput>>,
    sources: Vec<SourceChoice>,
    effects: &'static [&'static str],
    detector_effects: Vec<&'static str>,
    unsupported: BTreeMap<&'static str, &'static str>,
}

#[derive(Debug, PartialEq, Serialize)]
struct RouteInput {
    track: u32,
    from: Vec<u32>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct SourceChoice {
    source: SourceKey,
    name: String,
    instrument: Option<Instrument>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Instrument {
    Sampler,
    Synth,
}

fn accepts_detector(effect: &str) -> bool {
    grooviq_dsp::param_ids(effect).is_some_and(|ids| ids.contains(&"external_sidechain"))
}

fn compile_route_inputs(mixer: &Mixer) -> Result<Vec<RouteInput>, engine_mixer::CompileError> {
    // Match the live topology budget. Descriptors carry no device or buffer preparation.
    let budget = engine_mixer::Budget {
        block_frames: BLOCK as u32,
        ..Default::default()
    };
    let compiled = engine_mixer::compile(&mixer.descriptors(), budget)?;
    let wire_id = |id: engine_mixer::MixerTrackId| {
        u32::try_from(id.0).map_err(|_| engine_mixer::CompileError::Overflow)
    };
    // The compiler emits tracks in ID order. Its inputs without a track are source assignments.
    compiled
        .tracks
        .into_iter()
        .map(|track| {
            let mut from = track
                .inputs
                .into_iter()
                .filter_map(|input| input.from)
                .map(wire_id)
                .collect::<Result<Vec<_>, _>>()?;
            from.sort_unstable();
            from.dedup();
            Ok(RouteInput {
                track: wire_id(track.track.id)?,
                from,
            })
        })
        .collect()
}

fn snapshot_with_view(session: &Session, view: MixerView) -> MixerSnapshot {
    let project = session.project();
    // These display labels come from legacy sources, outside the mixer's string budget.
    let label =
        |name: &str| name[..name.floor_char_boundary(Limits::DEFAULT.name_bytes)].to_owned();
    let sources = project
        .channels
        .iter()
        .map(|channel| SourceChoice {
            source: SourceKey::Channel(channel.id),
            name: label(&channel.name),
            instrument: Some(match channel.instrument {
                InstrumentKind::Sampler => Instrument::Sampler,
                InstrumentKind::Synth => Instrument::Synth,
            }),
        })
        .chain(project.arrangement.tracks.iter().map(|track| SourceChoice {
            source: SourceKey::AudioTrack(track.id),
            name: label(&track.name),
            instrument: None,
        }))
        .collect();
    let route_inputs = match compile_route_inputs(&view.mixer) {
        Ok(inputs) => Some(inputs),
        Err(error) => {
            eprintln!("Mixer route inputs unavailable: {error:?}");
            None
        }
    };
    MixerSnapshot {
        generation: view.generation,
        revision: view.revision,
        mixer: view.mixer,
        route_inputs,
        sources,
        effects: &EFFECTS,
        detector_effects: EFFECTS
            .iter()
            .copied()
            .filter(|id| accepts_detector(id))
            .collect(),
        unsupported: BTreeMap::new(),
    }
}

fn snapshot(session: &Session) -> MixerSnapshot {
    snapshot_with_view(session, session.mixer_view())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    generation: u64,
    revision: u64,
    edit: Edit,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SidechainSource {
    from: u32,
    tap: Tap,
}

/// One stamped action per request. Create-and-assign expands into two domain operations.
#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Edit {
    CreateTrack {
        name: String,
        output: u32,
        source: Option<SourceKey>,
    },
    SetOutput {
        track: u32,
        output: u32,
    },
    AssignSource {
        source: SourceKey,
        destination: u32,
    },
    SetFader {
        track: u32,
        level: Option<Level>,
        pan: Option<f32>,
    },
    SetTrackMute {
        track: u32,
        mute: bool,
    },
    SetTrackSolo {
        track: u32,
        solo: bool,
    },
    AddInsert {
        track: u32,
        index: usize,
        effect_id: String,
    },
    RemoveInsert {
        track: u32,
        insert: u32,
    },
    MoveInsert {
        track: u32,
        insert: u32,
        destination_track: Option<u32>,
        index: usize,
    },
    SetInsert {
        track: u32,
        insert: u32,
        #[serde(deserialize_with = "parameters")]
        params: Vec<f32>,
    },
    SetInsertBypass {
        track: u32,
        insert: u32,
        bypass: bool,
    },
    ApplyPreset {
        track: u32,
        insert: u32,
        preset: String,
    },
    AddSend {
        from: u32,
        to: u32,
        #[serde(default)]
        tap: Tap,
        gain: f32,
    },
    SetSend {
        from: u32,
        send: u32,
        to: Option<u32>,
        tap: Option<Tap>,
        gain: Option<f32>,
    },
    RemoveSend {
        from: u32,
        send: u32,
    },
    SetSidechain {
        track: u32,
        insert: u32,
        // Null is an explicit choice. A missing prior key must never become an add,
        // and a missing source must never become a removal.
        #[serde(deserialize_with = "Deserialize::deserialize")]
        previous: Option<SidechainSource>,
        #[serde(deserialize_with = "Deserialize::deserialize")]
        from: Option<u32>,
    },
    SetSidechainMute {
        track: u32,
        insert: u32,
        from: u32,
        tap: Tap,
        muted: bool,
    },
}

fn parameters<'de, D: de::Deserializer<'de>>(de: D) -> Result<Vec<f32>, D::Error> {
    struct Bank;
    impl<'de> de::Visitor<'de> for Bank {
        type Value = Vec<f32>;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a bounded array of insert parameters")
        }

        fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Vec<f32>, A::Error> {
            let max = EFFECTS
                .iter()
                .filter_map(|id| grooviq_dsp::param_spec(id))
                .map(<[_]>::len)
                .max()
                .unwrap_or(0);
            let mut values = Vec::new();
            while values.len() < max {
                let Some(value) = seq.next_element::<f32>()? else {
                    return Ok(values);
                };
                values.push(value);
            }
            if seq.next_element::<de::IgnoredAny>()?.is_some() {
                return Err(de::Error::custom("Too many insert parameters"));
            }
            Ok(values)
        }
    }
    de.deserialize_seq(Bank)
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Applied,
    Refused,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MixerEditReply {
    status: Status,
    state: MixerSnapshot,
    changed: bool,
    created_ids: Vec<Creation>,
    message: Option<String>,
}

#[derive(Serialize)]
struct Creation {
    kind: EntityKind,
    id: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum EntityKind {
    Track,
    Insert,
    Send,
}

impl From<CreatedId> for Creation {
    fn from(value: CreatedId) -> Self {
        let (kind, id) = match value {
            CreatedId::Track(id) => (EntityKind::Track, id),
            CreatedId::Insert(id) => (EntityKind::Insert, id),
            CreatedId::Send(id) => (EntityKind::Send, id),
        };
        Self { kind, id }
    }
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum MixerInsertReply {
    Applied {
        detail: InsertDetail,
    },
    Refused {
        state: MixerSnapshot,
        message: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InsertDetail {
    generation: u64,
    revision: u64,
    track: u32,
    insert: u32,
    effect_id: String,
    active: bool,
    params: Vec<f32>,
    preset: Option<String>,
    factory_presets: &'static [&'static str],
}

fn check_stamp(view: &MixerView, generation: u64, revision: u64) -> Result<(), &'static str> {
    if generation > MAX_SAFE_INTEGER || revision > MAX_SAFE_INTEGER {
        return Err("Mixer stamp is outside the supported range.");
    }
    if generation != view.generation {
        return Err("The project was replaced. Reload the mixer.");
    }
    if revision != view.revision {
        return Err("The mixer changed. Reload the mixer.");
    }
    Ok(())
}

fn find_track(mixer: &Mixer, track: u32) -> Result<&Track, &'static str> {
    mixer
        .tracks
        .iter()
        .find(|candidate| candidate.id == track)
        .ok_or("The mixer track no longer exists.")
}

fn find_insert(mixer: &Mixer, track: u32, insert: u32) -> Result<&Insert, &'static str> {
    find_track(mixer, track)?
        .inserts
        .iter()
        .find(|candidate| candidate.id == insert)
        .ok_or("The insert is no longer on this mixer track.")
}

fn find_send(mixer: &Mixer, from: u32, id: u32) -> Result<&Send, &'static str> {
    mixer
        .sends
        .iter()
        .find(|send| send.id == id && send.from == from)
        .ok_or("The send is no longer on this mixer track.")
}

fn default_bank(effect: &str) -> Result<Vec<f32>, &'static str> {
    let spec = grooviq_dsp::param_spec(effect)
        .filter(|_| EFFECTS.contains(&effect))
        .ok_or("Unknown built-in mixer effect.")?;
    Ok(spec.iter().map(|&(_, _, default)| default).collect())
}

fn factory_bank(effect: &str, preset: &str) -> Result<Vec<f32>, &'static str> {
    let mut params = default_bank(effect)?;
    let assignments = grooviq_dsp::preset(effect, preset).ok_or("Unknown factory preset.")?;
    for (index, value) in assignments {
        let param = params
            .get_mut(index as usize)
            .ok_or("The factory preset contains an invalid parameter index.")?;
        *param = value;
    }
    Ok(params)
}

impl Edit {
    fn into_ops(self, mixer: &Mixer) -> Result<Vec<MixerEdit>, &'static str> {
        let id = IdRef::Id;
        let op = match self {
            Self::CreateTrack {
                name,
                output,
                source,
            } => {
                let create = MixerEdit::CreateTrack {
                    name,
                    output: id(output),
                };
                return Ok(if let Some(source) = source {
                    vec![
                        create,
                        MixerEdit::Assign {
                            source,
                            destination: IdRef::Created(0),
                        },
                    ]
                } else {
                    vec![create]
                });
            }
            Self::SetOutput { track, output } => MixerEdit::SetOutput {
                track: id(track),
                output: id(output),
            },
            Self::AssignSource {
                source,
                destination,
            } => MixerEdit::Assign {
                source,
                destination: id(destination),
            },
            Self::SetFader { track, level, pan } => {
                let current = find_track(mixer, track)?;
                MixerEdit::SetFader {
                    track: id(track),
                    level: level.unwrap_or(current.level),
                    pan: pan.unwrap_or(current.pan),
                }
            }
            Self::SetTrackMute { track, mute } => MixerEdit::SetTrackMute {
                track: id(track),
                mute,
            },
            Self::SetTrackSolo { track, solo } => MixerEdit::SetTrackSolo {
                track: id(track),
                solo,
            },
            Self::AddInsert {
                track,
                index,
                effect_id,
            } => MixerEdit::AddInsert {
                track: id(track),
                index,
                params: default_bank(&effect_id)?,
                device: effect_id,
                preset: None,
            },
            Self::RemoveInsert { track, insert } => {
                find_insert(mixer, track, insert)?;
                MixerEdit::RemoveInsert { insert: id(insert) }
            }
            Self::MoveInsert {
                track,
                insert,
                destination_track,
                index,
            } => {
                find_insert(mixer, track, insert)?;
                MixerEdit::MoveInsert {
                    insert: id(insert),
                    track: id(destination_track.unwrap_or(track)),
                    index,
                }
            }
            Self::SetInsert {
                track,
                insert,
                params,
            } => {
                let current = find_insert(mixer, track, insert)?;
                let preset = if params == current.params {
                    current.preset.clone()
                } else {
                    None
                };
                MixerEdit::SetInsert {
                    insert: id(insert),
                    params,
                    preset,
                }
            }
            Self::SetInsertBypass {
                track,
                insert,
                bypass,
            } => {
                find_insert(mixer, track, insert)?;
                MixerEdit::SetInsertBypass {
                    insert: id(insert),
                    bypass,
                }
            }
            Self::ApplyPreset {
                track,
                insert,
                preset,
            } => {
                let current = find_insert(mixer, track, insert)?;
                MixerEdit::SetInsert {
                    insert: id(insert),
                    params: factory_bank(&current.device, &preset)?,
                    preset: Some(preset),
                }
            }
            Self::AddSend {
                from,
                to,
                tap,
                gain,
            } => MixerEdit::CreateSend {
                from: id(from),
                to: id(to),
                tap,
                gain,
            },
            Self::SetSend {
                from,
                send,
                to,
                tap,
                gain,
            } => {
                let current = find_send(mixer, from, send)?;
                MixerEdit::SetSend {
                    send: id(send),
                    from: id(from),
                    to: id(to.unwrap_or(current.to)),
                    tap: tap.unwrap_or(current.tap),
                    gain: gain.unwrap_or(current.gain),
                }
            }
            Self::RemoveSend { from, send } => {
                find_send(mixer, from, send)?;
                MixerEdit::DeleteSend { send: id(send) }
            }
            Self::SetSidechain {
                track,
                insert,
                previous,
                from,
            } => {
                let slot = find_insert(mixer, track, insert)?;
                let previous = previous.map(|source| SidechainKey {
                    from: source.from,
                    to: insert,
                    tap: source.tap,
                });
                if let Some(from) = from {
                    if !accepts_detector(&slot.device) {
                        return Err("This insert has no external sidechain detector.");
                    }
                    MixerEdit::SetSidechain {
                        previous,
                        from: id(from),
                        to: id(insert),
                        tap: previous.map_or(Tap::Post, |source| source.tap),
                    }
                } else {
                    MixerEdit::DeleteSidechain {
                        sidechain: previous.ok_or("Choose an assigned sidechain feed.")?,
                    }
                }
            }
            Self::SetSidechainMute {
                track,
                insert,
                from,
                tap,
                muted,
            } => {
                find_insert(mixer, track, insert)?;
                MixerEdit::SetSidechainMute {
                    sidechain: SidechainKey {
                        from,
                        to: insert,
                        tap,
                    },
                    muted,
                }
            }
        };
        Ok(vec![op])
    }
}

fn edit_mixer(session: &mut Session, request_json: &str) -> MixerEditReply {
    let before = session.mixer_view();
    let result = (|| {
        // Bound the inner payload before Serde buffers the tagged edit's fields.
        if request_json.len() > MAX_REQUEST_BYTES {
            return Err("Mixer edit request is too large.".into());
        }
        let request: Request = serde_json::from_str(request_json)
            .map_err(|error| format!("Invalid mixer edit request: {error}"))?;
        check_stamp(&before, request.generation, request.revision)?;
        let ops = request.edit.into_ops(&before.mixer)?;
        session
            .edit_mixer(request.generation, request.revision, ops, Instant::now())
            .map_err(|error| error.to_string())
    })();
    match result {
        Ok(MixerAck {
            state,
            changed,
            created_ids,
        }) => MixerEditReply {
            status: Status::Applied,
            state: snapshot_with_view(session, state),
            changed,
            created_ids: created_ids.into_iter().map(|(_, id)| id.into()).collect(),
            message: None,
        },
        Err(message) => MixerEditReply {
            status: Status::Refused,
            state: snapshot_with_view(session, before),
            changed: false,
            created_ids: Vec::new(),
            message: Some(message),
        },
    }
}

fn insert_detail(
    session: &Session,
    generation: u64,
    revision: u64,
    track: u32,
    insert: u32,
) -> MixerInsertReply {
    let view = session.mixer_view();
    match check_stamp(&view, generation, revision)
        .and_then(|()| find_insert(&view.mixer, track, insert))
    {
        Ok(slot) => MixerInsertReply::Applied {
            detail: InsertDetail {
                generation: view.generation,
                revision: view.revision,
                track,
                insert,
                effect_id: slot.device.clone(),
                active: !slot.bypass,
                params: slot.params.clone(),
                preset: slot.preset.clone(),
                factory_presets: grooviq_dsp::presets(&slot.device),
            },
        },
        Err(message) => MixerInsertReply::Refused {
            state: snapshot_with_view(session, view),
            message: message.into(),
        },
    }
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DelayReply {
    /// JSON range: 0 through 2^53 - 1 project replacements.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    generation: u64,
    /// JSON range: 0 through 2^53 - 1 arrangement edits.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    revision: u64,
    sample_rate: f32,
    delay: grooviq_project::mixer_delay::MixerDelay,
}

fn read_delay(
    session: &std::sync::Mutex<Session>,
    controller: &std::sync::Mutex<grooviq_engine::Controller>,
) -> Result<DelayReply, String> {
    let ((generation, revision), sample_rate, snapshot) = {
        let session = lock(session);
        let controller = lock(controller);
        (
            session.mixer_stamp(),
            controller.sample_rate(),
            controller.mixer_latency_snapshot(),
        )
    };
    Ok(DelayReply {
        generation,
        revision,
        sample_rate,
        delay: grooviq_project::mixer_delay::MixerDelay::read(snapshot.as_ref())?,
    })
}

#[tauri::command]
pub async fn mixer_delay(audio: State<'_, Audio>) -> Result<DelayReply, String> {
    read_delay(&audio.session, &audio.controller)
}

#[tauri::command]
pub fn mixer_view(audio: State<'_, Audio>) -> MixerSnapshot {
    snapshot(&lock(&audio.session))
}

#[tauri::command]
pub fn mixer_edit(audio: State<'_, Audio>, request_json: String) -> MixerEditReply {
    edit_mixer(&mut lock(&audio.session), &request_json)
}

fn fader_move(field: &str, value: Option<f32>) -> Result<FaderMove, String> {
    match field {
        "level" => Ok(FaderMove::Level(value.map(|db| {
            if db == grooviq_project::mixer::LEVEL_DB.0 {
                Level::Silence
            } else {
                Level::Db(db)
            }
        }))),
        "pan" => Ok(FaderMove::Pan(value)),
        _ => Err("Unknown mixer field".into()),
    }
}

#[tauri::command]
pub async fn mixer_fader_live(
    audio: State<'_, Audio>,
    generation: u64,
    track: u32,
    field: String,
    value: Option<f32>,
) -> Result<(), String> {
    let movement = fader_move(&field, value)?;
    lock(&audio.session)
        .fader_live(generation, track, movement)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn mixer_fader_release(
    audio: State<'_, Audio>,
    generation: u64,
    track: u32,
    field: String,
    value: f32,
) -> Result<MixerEditReply, String> {
    Ok(release(&audio.session, generation, track, &field, value).await)
}

async fn release(
    session: &std::sync::Mutex<Session>,
    generation: u64,
    track: u32,
    field: &str,
    value: f32,
) -> MixerEditReply {
    use std::time::Duration;
    let refused = |session: &Session, message| MixerEditReply {
        status: Status::Refused,
        state: snapshot(session),
        changed: false,
        created_ids: vec![],
        message: Some(message),
    };
    let movement = match fader_move(field, Some(value)) {
        Ok(movement) => movement,
        Err(message) => return refused(&lock(session), message),
    };
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut last = None;
    loop {
        {
            let mut s = lock(session);
            let now = Instant::now();
            let result = match last.take() {
                Some((message, _)) if now >= deadline => {
                    s.expire_fader_release(generation, track, movement);
                    return refused(&s, message);
                }
                Some((_, retry)) => s.retry_fader_release(retry, now),
                None => s.release_fader(generation, track, movement, now),
            };
            match result {
                Ok(FaderRelease::Complete(ack)) => {
                    return MixerEditReply {
                        status: Status::Applied,
                        state: snapshot_with_view(&s, ack.state),
                        changed: ack.changed,
                        created_ids: vec![],
                        message: None,
                    };
                }
                Ok(FaderRelease::NotYet(error, retry)) => last = Some((error.to_string(), retry)),
                Err(error) => return refused(&s, error.to_string()),
            }
        }
        // The audio callback and the session poll can reclaim the old mix
        // independently of the project queue while this command sleeps.
        tokio::time::sleep(
            deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(8)),
        )
        .await;
    }
}

#[tauri::command]
pub fn mixer_insert_detail(
    audio: State<'_, Audio>,
    generation: u64,
    revision: u64,
    track: u32,
    insert: u32,
) -> MixerInsertReply {
    insert_detail(&lock(&audio.session), generation, revision, track, insert)
}

#[cfg(test)]
mod tests {
    use super::*;
    use grooviq_engine::{AudioProcessor, EngineConfig};
    use grooviq_project::arrangement_edit::ArrangementEdit;
    use serde_json::{Value, json};
    use std::sync::{Arc, Mutex};

    fn setup() -> (Session, AudioProcessor) {
        let (controller, processor) = grooviq_engine::engine(EngineConfig {
            sample_rate: 48_000.0,
        });
        (Session::new(Arc::new(Mutex::new(controller))), processor)
    }

    #[test]
    fn delay_follows_admitted_effects_including_bypass_and_refusal() {
        let (controller, mut processor) = grooviq_engine::engine(EngineConfig {
            sample_rate: 48_000.0,
        });
        let controller = Arc::new(Mutex::new(controller));
        let session = Mutex::new(Session::new(controller.clone()));
        let bus = track(&mut lock(&session), "808");
        track(&mut lock(&session), "Vox");
        let read = || {
            let reply = read_delay(&session, &controller).unwrap();
            let prepared = lock(&controller).mixer_latency_snapshot().unwrap();
            assert_eq!(
                u64::from(reply.delay.master_frames),
                prepared.master_frames()
            );
            assert_eq!(reply.sample_rate, prepared.sample_rate);
            assert_eq!(
                (reply.generation, reply.revision),
                lock(&session).mixer_stamp()
            );
            json!(reply)
        };
        let mut recorded = vec![read()];
        for edit in [
            json!({"kind":"addInsert", "track":bus,"index":0,"effectId":"saturation"}),
            json!({"kind":"setInsertBypass","track":bus,"insert":1,"bypass":true}),
            json!({"kind":"removeInsert","track":bus,"insert":1}),
        ] {
            processor.process(&mut [0.0; 8 * BLOCK * 2], 2);
            apply(&mut lock(&session), edit);
            let accepted = read();
            let invalid = request(
                &lock(&session),
                json!({"kind":"removeInsert","track":0,"insert":1}),
            );
            assert_refused(&mut lock(&session), &invalid);
            assert_eq!(read(), accepted);
            recorded.push(accepted);
        }
        let fixture: Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/mixer-delay.json")).unwrap();
        assert_eq!(json!(recorded), fixture);
    }

    fn request(session: &Session, edit: Value) -> String {
        let view = session.mixer_view();
        json!({"generation": view.generation, "revision": view.revision, "edit": edit}).to_string()
    }

    fn apply(session: &mut Session, edit: Value) -> MixerEditReply {
        let request = request(session, edit);
        let reply = edit_mixer(session, &request);
        assert_eq!(reply.status, Status::Applied, "{:?}", reply.message);
        reply
    }

    fn track(session: &mut Session, name: &str) -> u32 {
        apply(
            session,
            json!({"kind":"createTrack", "name":name, "output":0}),
        )
        .created_ids[0]
            .id
    }

    fn insert(session: &mut Session, track: u32) -> u32 {
        apply(
            session,
            json!({"kind":"addInsert", "track":track, "index":0, "effectId":"drum_shaper"}),
        )
        .created_ids[0]
            .id
    }

    fn undo(session: &mut Session) {
        let stamp = session.mixer_view();
        session
            .step_project_history(stamp.generation, stamp.revision, true, Instant::now())
            .unwrap();
    }

    fn assert_refused(session: &mut Session, request: &str) -> MixerEditReply {
        let before = snapshot(session);
        let history = session.history_usage();
        let dirty = session.view().dirty;
        let reply = edit_mixer(session, request);
        assert_eq!(reply.status, Status::Refused);
        assert!(!reply.changed);
        assert!(reply.created_ids.is_empty());
        assert_eq!(reply.state, before);
        assert_eq!(snapshot(session), before);
        assert_eq!(session.history_usage(), history);
        assert_eq!(session.view().dirty, dirty);
        reply
    }

    #[test]
    fn snapshot_projects_compiler_predecessors_in_track_id_order() {
        let (mut session, mut processor) = setup();
        assert_eq!(
            serde_json::to_value(snapshot(&session)).unwrap()["routeInputs"],
            json!([{"track": 0, "from": []}])
        );
        let detector = track(&mut session, "Detector");
        let zero_send = track(&mut session, "Zero send");
        let main = track(&mut session, "Main");
        let bus = track(&mut session, "Bus");
        session.add_synth_channel("Init", Instant::now()).unwrap();
        let source = SourceKey::Channel(session.project().channels[0].id);
        let strip = session.project().mixer.destination(source);
        assert_ne!(strip, 0);
        processor.process(&mut [0.0; 128], 2);
        let before = session.mixer_view();
        let ack = session
            .edit_mixer(
                before.generation,
                before.revision,
                vec![
                    MixerEdit::SetOutput {
                        track: IdRef::Id(main),
                        output: IdRef::Id(bus),
                    },
                    MixerEdit::CreateSend {
                        from: IdRef::Id(zero_send),
                        to: IdRef::Id(bus),
                        tap: Tap::Post,
                        gain: 0.0,
                    },
                    MixerEdit::CreateSend {
                        from: IdRef::Id(detector),
                        to: IdRef::Id(0),
                        tap: Tap::Pre,
                        gain: 0.25,
                    },
                    MixerEdit::AddInsert {
                        track: IdRef::Id(bus),
                        index: 0,
                        device: "comp".into(),
                        params: default_bank("comp").unwrap(),
                        preset: None,
                    },
                    MixerEdit::SetSidechain {
                        previous: None,
                        from: IdRef::Id(detector),
                        to: IdRef::Created(3),
                        tap: Tap::Pre,
                    },
                    MixerEdit::Assign {
                        source,
                        destination: IdRef::Id(zero_send),
                    },
                ],
                Instant::now(),
            )
            .unwrap();
        let state = snapshot(&session);
        assert_eq!(
            (state.generation, state.revision),
            (ack.state.generation, ack.state.revision)
        );
        assert_eq!(state.mixer.destination(source), zero_send);
        let expected = json!([
            {"track": 0, "from": [detector, zero_send, bus, strip]},
            {"track": detector, "from": []},
            {"track": zero_send, "from": []},
            {"track": main, "from": []},
            {"track": bus, "from": [detector, zero_send, main]},
            {"track": strip, "from": []},
        ]);
        assert_eq!(
            serde_json::to_value(state).unwrap()["routeInputs"],
            expected
        );

        let mut reordered = session.mixer_view();
        reordered.mixer.tracks.reverse();
        reordered.mixer.sends.reverse();
        assert_eq!(
            serde_json::to_value(snapshot_with_view(&session, reordered)).unwrap()["routeInputs"],
            expected
        );
    }

    #[test]
    fn snapshot_marks_unavailable_routes_explicitly_when_compilation_fails() {
        let (session, _processor) = setup();
        let mut view = session.mixer_view();
        view.mixer.tracks.clear();
        let packet = serde_json::to_value(snapshot_with_view(&session, view)).unwrap();
        assert_eq!(packet.get("routeInputs"), Some(&Value::Null));
    }

    #[test]
    fn stale_generation_cannot_edit_same_track_and_revision_in_replacement() {
        let (mut session, mut processor) = setup();
        let old_track = track(&mut session, "Old");
        let old_stamp = session.mixer_view();
        let stale = request(
            &session,
            json!({"kind":"setFader","track":old_track,"pan":0.5}),
        );
        processor.process(&mut [0.0; 128], 2);
        session.new_project().unwrap();
        processor.process(&mut [0.0; 128], 2);
        let new_track = track(&mut session, "New");
        assert_eq!(new_track, old_track);
        assert_eq!(session.mixer_view().revision, old_stamp.revision);
        assert_ne!(session.mixer_view().generation, old_stamp.generation);
        assert_refused(&mut session, &stale);
    }

    #[test]
    fn same_generation_stale_revision_cannot_edit_existing_track() {
        let (mut session, _processor) = setup();
        let bus = track(&mut session, "Bus");
        let stale = request(&session, json!({"kind":"setFader","track":bus,"pan":0.5}));
        apply(
            &mut session,
            json!({"kind":"setFader","track":bus,"pan":-0.5}),
        );
        assert_refused(&mut session, &stale);
    }

    #[test]
    fn stamped_detector_edits_keep_sibling_feeds_and_refuse_missing_identities() {
        let (mut session, _processor) = setup();
        let from = track(&mut session, "Kick");
        let retarget = track(&mut session, "Snare");
        let destination = track(&mut session, "Bass");
        let slot = apply(
            &mut session,
            json!({"kind":"addInsert","track":destination,"index":0,"effectId":"comp"}),
        )
        .created_ids[0]
            .id;
        let previous = json!({"from":from,"tap":"pre"});
        let insert_owner = IdRef::Id(slot);
        let current = session.mixer_view();
        session
            .edit_mixer(
                current.generation,
                current.revision,
                vec![MixerEdit::SetSidechain {
                    previous: None,
                    from: IdRef::Id(from),
                    to: insert_owner,
                    tap: Tap::Pre,
                }],
                Instant::now(),
            )
            .unwrap();
        apply(
            &mut session,
            json!({"kind":"setSidechain","track":destination,"insert":slot,"previous":null,"from":from}),
        );
        apply(
            &mut session,
            json!({"kind":"setSidechainMute","track":destination,"insert":slot,"from":from,"tap":"pre","muted":true}),
        );
        let moved = apply(
            &mut session,
            json!({"kind":"setSidechain","track":destination,"insert":slot,"previous":previous,"from":retarget}),
        );
        let packet = serde_json::to_value(&moved.state).unwrap();
        assert_eq!(packet["detectorEffects"], json!(["comp"]));
        assert_eq!(packet["unsupported"], json!({}));
        assert_eq!(
            packet["mixer"]["sidechains"],
            json!([
                {"from":retarget,"to":slot,"tap":"pre","muted":true},
                {"from":from,"to":slot,"tap":"post"},
            ])
        );
        for invalid in [
            json!({"kind":"setSidechain","track":destination,"insert":slot,"from":retarget}),
            json!({"kind":"setSidechain","track":destination,"insert":slot,"previous":{"from":retarget,"tap":"pre"}}),
            json!({"kind":"setSidechain","track":destination,"insert":slot,"previous":previous,"from":null}),
            json!({"kind":"setSidechainMute","track":from,"insert":slot,"from":retarget,"tap":"pre","muted":false}),
            json!({"kind":"setSidechain","track":destination,"insert":slot,"previous":null,"from":destination}),
        ] {
            let invalid = request(&session, invalid);
            assert_refused(&mut session, &invalid);
        }
        apply(
            &mut session,
            json!({"kind":"setSidechain","track":destination,"insert":slot,"previous":{"from":retarget,"tap":"pre"},"from":null}),
        );
        assert_eq!(session.project().mixer.sidechains.len(), 1);
        assert_eq!(session.project().mixer.sidechains[0].tap, Tap::Post);
        undo(&mut session);
        assert_eq!(
            session.project().mixer.sidechains,
            moved.state.mixer.sidechains
        );
        let drum_shaper = insert(&mut session, destination);
        let unsupported = request(
            &session,
            json!({"kind":"setSidechain","track":destination,"insert":drum_shaper,"previous":null,"from":from}),
        );
        assert_refused(&mut session, &unsupported);
    }

    #[test]
    fn stamped_track_switches_and_bypass_preserve_the_full_insert_bank() {
        let (mut session, _processor) = setup();
        let bus = track(&mut session, "Bus");
        let slot = insert(&mut session, bus);
        let bank = find_insert(&session.project().mixer, bus, slot)
            .unwrap()
            .clone();
        apply(
            &mut session,
            json!({"kind":"setTrackMute","track":bus,"mute":true}),
        );
        apply(
            &mut session,
            json!({"kind":"setTrackSolo","track":0,"solo":true}),
        );
        let wrong_owner = request(
            &session,
            json!({"kind":"setInsertBypass","track":0,"insert":slot,"bypass":true}),
        );
        assert_refused(&mut session, &wrong_owner);
        apply(
            &mut session,
            json!({"kind":"setInsertBypass","track":bus,"insert":slot,"bypass":true}),
        );
        let mixer = &session.project().mixer;
        assert!(find_track(mixer, bus).unwrap().mute);
        assert!(find_track(mixer, 0).unwrap().solo);
        let mut bypassed = bank.clone();
        bypassed.bypass = true;
        assert_eq!(find_insert(mixer, bus, slot).unwrap(), &bypassed);
        undo(&mut session);
        assert_eq!(
            find_insert(&session.project().mixer, bus, slot).unwrap(),
            &bank
        );
    }

    #[test]
    fn a_real_slot_on_another_track_cannot_be_opened() {
        let (mut session, _processor) = setup();
        let owner = track(&mut session, "Owner");
        let other = track(&mut session, "Other");
        let slot = insert(&mut session, owner);
        let stamp = session.mixer_view();
        assert!(matches!(
            insert_detail(&session, stamp.generation, stamp.revision, other, slot),
            MixerInsertReply::Refused { .. }
        ));
    }

    #[test]
    fn a_real_slot_on_another_track_cannot_be_changed() {
        let (mut session, _processor) = setup();
        let owner = track(&mut session, "Owner");
        let other = track(&mut session, "Other");
        let slot = insert(&mut session, owner);
        let wrong = [
            json!({"kind":"setInsert","track":other,"insert":slot,"params":[1,2,0,1,0,1,0]}),
            json!({"kind":"applyPreset","track":other,"insert":slot,"preset":"Kick Punch"}),
            json!({"kind":"moveInsert","track":other,"insert":slot,"index":0}),
            json!({"kind":"removeInsert","track":other,"insert":slot}),
        ];
        for edit in wrong {
            let request = request(&session, edit);
            assert_refused(&mut session, &request);
        }
    }

    #[test]
    fn zero_gain_send_closes_a_cycle_and_preserves_history_on_refusal() {
        let (mut session, mut processor) = setup();
        let a = track(&mut session, "A");
        let b = track(&mut session, "B");
        apply(
            &mut session,
            json!({"kind":"setOutput","track":b,"output":a}),
        );
        // Four blocks cover the 240-frame reroute at this fixture's 48 kHz.
        processor.process(&mut [0.0; 4 * BLOCK * 2], 2);
        let cyclic = request(&session, json!({"kind":"addSend","from":a,"to":b,"gain":0}));
        let refused = assert_refused(&mut session, &cyclic);
        let cycle = format!("{:?}", engine_mixer::CompileError::Cycle);
        assert!(
            refused
                .message
                .as_ref()
                .is_some_and(|reason| reason.contains(&cycle)),
            "expected the compiler's cycle reason, got {:?}",
            refused.message,
        );
        undo(&mut session);
        assert_eq!(
            find_track(&session.project().mixer, b).unwrap().output,
            Some(0)
        );
    }

    #[test]
    fn preset_replaces_all_values_and_label_with_one_undo_entry() {
        let (mut session, mut processor) = setup();
        let slot = insert(&mut session, 0);
        let custom = [3.0, 4.0, 2.0, 2.0, 0.8, 0.4, 7.0];
        apply(
            &mut session,
            json!({"kind":"setInsert","track":0,"insert":slot,"params":custom}),
        );
        processor.process(&mut [0.0; 128], 2);
        let before = session.mixer_view();
        let ack = apply(
            &mut session,
            json!({"kind":"applyPreset","track":0,"insert":slot,"preset":"Kick Punch"}),
        );
        assert_eq!(ack.state.revision, before.revision + 1);
        let current = session.mixer_view();
        let MixerInsertReply::Applied { detail } =
            insert_detail(&session, current.generation, current.revision, 0, slot)
        else {
            panic!("expected current insert detail");
        };
        assert_eq!(
            (detail.generation, detail.revision),
            (current.generation, current.revision)
        );
        assert!(detail.active);
        assert_eq!(detail.effect_id, "drum_shaper");
        assert_eq!(detail.params, [6.0, -3.0, 0.0, 0.0, 0.1, 1.0, -2.0]);
        assert_eq!(detail.preset.as_deref(), Some("Kick Punch"));
        assert_eq!(ack.state.mixer.tracks[0].inserts[0].params, detail.params);
        let history = session.history_usage();
        let no_op = apply(
            &mut session,
            json!({"kind":"setInsert","track":0,"insert":slot,"params":detail.params}),
        );
        assert!(!no_op.changed);
        assert_eq!(no_op.state, ack.state);
        assert_eq!(session.history_usage(), history);
        processor.process(&mut [0.0; 128], 2);
        undo(&mut session);
        assert_eq!(session.mixer_view().mixer, before.mixer);
        assert_eq!(
            session.mixer_view().mixer.tracks[0].inserts[0].params,
            custom
        );
    }

    #[test]
    fn create_and_assign_publishes_once_and_undo_leaves_complete_sparse_sources() {
        let (mut session, mut processor) = setup();
        session.add_synth_channel("Init", Instant::now()).unwrap();
        let channel = session.project().channels[0].id;
        let stamp = session.mixer_view();
        session
            .edit_arrangement(
                stamp.generation,
                stamp.revision,
                vec![ArrangementEdit::CreateTrack {
                    name: "Audio".into(),
                    color: 0,
                }],
                Instant::now(),
            )
            .unwrap();
        let audio = session.project().arrangement.tracks[0].id;
        processor.process(&mut [0.0; 128], 2);
        let before = snapshot(&session);
        assert_eq!(before.sources.len(), 2);
        assert_eq!(before.sources[0].source, SourceKey::Channel(channel));
        assert_eq!(before.sources[1].source, SourceKey::AudioTrack(audio));
        assert_eq!(before.mixer.sources.len(), 1);
        let strip = before.mixer.destination(SourceKey::Channel(channel));
        assert_ne!(strip, 0);
        assert_eq!(before.mixer.destination(SourceKey::AudioTrack(audio)), 0);
        let unknown = request(
            &session,
            json!({"kind":"createTrack","name":"Refused","output":0,
            "source":{"channel":u32::MAX}}),
        );
        assert_refused(&mut session, &unknown);
        let reply = apply(
            &mut session,
            json!({"kind":"createTrack","name":"Bus","output":0,
            "source":{"audioTrack":audio}}),
        );
        let bus = reply.created_ids[0].id;
        assert_eq!(reply.state.revision, before.revision + 1);
        assert_eq!(
            reply.state.mixer.destination(SourceKey::AudioTrack(audio)),
            bus
        );
        assert_eq!(
            reply.state.mixer.destination(SourceKey::Channel(channel)),
            strip
        );
        undo(&mut session);
        let after = snapshot(&session);
        assert_eq!(after.mixer.tracks, before.mixer.tracks);
        assert_eq!(after.mixer.sources, before.mixer.sources);
        assert_eq!(after.sources, before.sources);
    }

    #[test]
    fn partial_controls_keep_paired_values_and_no_op_preserves_history() {
        let (mut session, _processor) = setup();
        let bus = track(&mut session, "Bus");
        apply(
            &mut session,
            json!({"kind":"setFader","track":bus,"level":{"db":-3},"pan":-0.25}),
        );
        apply(
            &mut session,
            json!({"kind":"setFader","track":bus,"pan":0.5}),
        );
        let send = apply(
            &mut session,
            json!({"kind":"addSend","from":bus,"to":0,"gain":0.25}),
        )
        .created_ids[0]
            .id;
        apply(
            &mut session,
            json!({"kind":"setSend","from":bus,"send":send,"tap":"pre"}),
        );
        let next = apply(
            &mut session,
            json!({"kind":"setSend","from":bus,"send":send,"gain":0.5}),
        );
        let fader = find_track(&next.state.mixer, bus).unwrap();
        assert_eq!((fader.level, fader.pan), (Level::Db(-3.0), 0.5));
        assert_eq!(
            (
                next.state.mixer.sends[0].gain,
                next.state.mixer.sends[0].tap
            ),
            (0.5, Tap::Pre)
        );
        let history = session.history_usage();
        let no_op = apply(
            &mut session,
            json!({"kind":"setSend","from":bus,"send":send,"gain":0.5}),
        );
        assert!(!no_op.changed);
        assert_eq!(no_op.state, next.state);
        assert_eq!(session.history_usage(), history);
    }

    #[test]
    fn insert_move_keeps_identity_and_stale_detail_refuses_after_removal() {
        let (mut session, _processor) = setup();
        let bus = track(&mut session, "Bus");
        let slot = insert(&mut session, bus);
        let move_reply = apply(
            &mut session,
            json!({"kind":"moveInsert","track":bus,"insert":slot,"destinationTrack":0,"index":0}),
        );
        assert!(
            find_track(&move_reply.state.mixer, bus)
                .unwrap()
                .inserts
                .is_empty()
        );
        assert_eq!(
            find_insert(&move_reply.state.mixer, 0, slot).unwrap().id,
            slot
        );
        let removed = apply(
            &mut session,
            json!({"kind":"removeInsert","track":0,"insert":slot}),
        );
        let reply = insert_detail(
            &session,
            removed.state.generation,
            move_reply.state.revision,
            0,
            slot,
        );
        let MixerInsertReply::Refused { state, .. } = reply else {
            panic!("a removed insert has no editor detail");
        };
        assert_eq!(state, removed.state);
    }

    #[test]
    fn malformed_or_oversized_requests_and_incomplete_banks_preserve_the_session() {
        let (mut session, _processor) = setup();
        let slot = insert(&mut session, 0);
        for request in [
            "{".into(),
            " ".repeat(MAX_REQUEST_BYTES + 1),
            request(
                &session,
                json!({"kind":"setInsert","track":0,"insert":slot,"params":[1]}),
            ),
            request(
                &session,
                json!({"kind":"setInsert","track":0,"insert":slot,"params":vec![0;256]}),
            ),
            request(
                &session,
                json!({"kind":"applyPreset","track":0,"insert":slot,"preset":"Unknown"}),
            ),
            request(
                &session,
                json!({"kind":"setInsertActive","track":0,"insert":slot,"active":false}),
            ),
        ] {
            assert_refused(&mut session, &request);
        }
    }
    fn held_session(
        initial_pan: f32,
    ) -> (
        Arc<Mutex<Session>>,
        Arc<Mutex<grooviq_engine::Controller>>,
        AudioProcessor,
    ) {
        let (c, mut p) = grooviq_engine::engine(EngineConfig {
            sample_rate: 48_000.0,
        });
        let c = Arc::new(Mutex::new(c));
        let mut s = Session::new(c.clone());
        s.add_synth_channel("Init", Instant::now()).unwrap();
        apply(
            &mut s,
            json!({"kind":"setFader","track":0,"pan":initial_pan}),
        );
        p.process(&mut [0.; 1024], 2);
        s.fader_live(s.generation(), 0, FaderMove::Pan(Some(0.5)))
            .unwrap();
        while lock(&c).send(grooviq_engine::Command::Stop).is_ok() {}
        (Arc::new(Mutex::new(s)), c, p)
    }

    fn while_waiting(session: &Mutex<Session>, run: impl FnOnce()) -> MixerEditReply {
        use std::{future::poll_fn, task::Poll};
        let generation = lock(session).generation();
        tauri::async_runtime::block_on(async {
            let mut pending = std::pin::pin!(release(session, generation, 0, "pan", 0.5));
            // Stop after the actual full-queue attempt, before the next timer tick.
            poll_fn(|cx| {
                assert!(pending.as_mut().poll(cx).is_pending());
                Poll::Ready(())
            })
            .await;
            assert!(session.try_lock().is_ok());
            run();
            pending.await
        })
    }

    #[test]
    fn a_waiting_release_yields_to_undo_or_a_direct_change_of_its_field() {
        use crate::arrangement_core::{ProjectHistoryReply, arrangement_history};
        for undo in [true, false] {
            let (session, c, mut p) = held_session(-0.25);
            let generation = lock(&session).generation();
            let mut steps = None;
            let reply = while_waiting(&session, || {
                p.process(&mut [0.; 1024], 2);
                let revision = lock(&session).mixer_stamp().1;
                if undo {
                    assert!(matches!(
                        arrangement_history(&session, generation, revision, true),
                        ProjectHistoryReply::Applied { .. }
                    ));
                } else {
                    assert!(
                        apply(
                            &mut lock(&session),
                            json!({"kind":"setFader","track":0,"pan":-0.75})
                        )
                        .changed
                    );
                }
                steps = Some(lock(&session).history_usage());
            });
            assert_eq!(reply.status, Status::Applied);
            assert!(!reply.changed);
            assert_eq!(
                reply.state.mixer.tracks[0].pan,
                if undo { 0. } else { -0.75 }
            );
            assert_eq!(Some(lock(&session).history_usage()), steps);
            let expected = lock(&session).checked_export_state().unwrap().mix;
            assert_eq!(lock(&c).state().mix, expected);
            if undo {
                assert!(matches!(
                    arrangement_history(&session, generation, reply.state.revision, false),
                    ProjectHistoryReply::Applied { .. }
                ));
                assert_eq!(lock(&session).project().mixer.tracks[0].pan, -0.25);
            }
        }
    }

    #[test]
    fn release_waits_without_holding_the_session_and_the_next_save_and_mute_follow_it() {
        let (session, _c, mut p) = held_session(0.);
        let generation = lock(&session).generation();
        let reply = while_waiting(&session, || {
            assert_eq!(lock(&session).project().mixer.tracks[0].pan, 0.);
            p.process(&mut [0.; 1024], 2);
        });
        assert_eq!(reply.status, Status::Applied);
        assert!(reply.changed);
        let mut s = lock(&session);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("release.grooviq");
        s.save(Some(&path), &dir.path().join("backups")).unwrap();
        assert_eq!(
            grooviq_project::load(&path).unwrap().project.mixer.tracks[0].pan,
            0.5
        );
        let now = Instant::now();
        s.edit_mixer(
            generation,
            reply.state.revision,
            vec![MixerEdit::SetTrackMute {
                track: IdRef::Id(0),
                mute: true,
            }],
            now,
        )
        .unwrap();
        for pan in [0.5, 0.] {
            let revision = s.mixer_stamp().1;
            s.step_project_history(generation, revision, true, now)
                .unwrap();
            let master = &s.project().mixer.tracks[0];
            assert!(!master.mute);
            assert_eq!(master.pan, pan);
        }
    }

    #[test]
    fn held_and_released_minimum_level_is_silence() {
        let (mut s, _processor) = setup();
        let generation = s.generation();
        s.fader_live(generation, 0, fader_move("level", Some(-60.)).unwrap())
            .unwrap();
        assert_ne!(s.project().mixer.tracks[0].level, Level::Silence);
        let session = Mutex::new(s);
        let reply = tauri::async_runtime::block_on(release(&session, generation, 0, "level", -60.));
        assert_eq!(reply.status, Status::Applied);
        assert!(reply.changed);
        assert_eq!(
            lock(&session).project().mixer.tracks[0].level,
            Level::Silence
        );
    }

    #[test]
    fn a_two_second_refusal_restores_audio_without_committing_on_a_later_poll() {
        let (session, c, mut p) = held_session(0.);
        let generation = lock(&session).generation();
        let before = lock(&session).history_usage();
        let started = Instant::now();
        let reply = tauri::async_runtime::block_on(release(&session, generation, 0, "pan", 0.5));
        assert!(started.elapsed() >= std::time::Duration::from_secs(2));
        assert_eq!(reply.status, Status::Refused);
        assert_eq!(reply.state.mixer.tracks[0].pan, 0.);
        p.process(&mut [0.; 1024], 2);
        lock(&session).collect_recorded(&[], Instant::now());
        assert_eq!(lock(&session).history_usage(), before);
        let c = lock(&c);
        let engine_mixer::MixSetup::Controlled { mix, .. } = &c.state().mix else {
            unreachable!()
        };
        let gain = mix
            .gains
            .iter()
            .find(|g| g.track == engine_mixer::MASTER)
            .unwrap();
        assert_eq!((gain.left, gain.right), (1., 1.));
    }
}
