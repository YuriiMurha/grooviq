//! Thin native adapters. No UI workflow or gesture policy; blocking work owns no Session lock.
use crate::{
    Audio,
    arrangement_core::{
        self, ArrangementCurve, ArrangementPage, ProjectHistoryReply, Reply, prepare_media, reply,
    },
    lock,
};
use grooviq_project::{
    arrangement_edit::{self, ArrangementAck, ArrangementStamp},
    session::MediaTarget,
};
use std::time::Instant;
use tauri::{State, ipc::Response};

#[tauri::command]
pub fn arrangement_view(
    audio: State<'_, Audio>,
    offset: usize,
    limit: usize,
) -> Result<ArrangementPage, String> {
    arrangement_core::arrangement_view(&audio.session, offset, limit)
}
#[tauri::command]
pub fn arrangement_edit(
    audio: State<'_, Audio>,
    generation: u64,
    revision: u64,
    edits_json: String,
) -> Reply {
    arrangement_core::arrangement_edit(&audio.session, generation, revision, &edits_json)
}
#[tauri::command]
pub async fn arrangement_history(
    audio: State<'_, Audio>,
    generation: u64,
    revision: u64,
    undo: bool,
) -> Result<ProjectHistoryReply, String> {
    let reply = arrangement_core::arrangement_history(&audio.session, generation, revision, undo);
    audio.clear_retired_autosaves().await;
    Ok(reply)
}
#[tauri::command]
pub fn history_head(
    audio: State<'_, Audio>,
    undo: bool,
) -> Option<grooviq_project::session::HistoryHead> {
    lock(&audio.session).history_head(undo)
}

#[tauri::command]
pub async fn step_history_head(
    audio: State<'_, Audio>,
    generation: u64,
    undo: bool,
    token: String,
) -> Result<ProjectHistoryReply, String> {
    let reply = arrangement_core::step_history_head(&audio.session, generation, undo, &token);
    audio.clear_retired_autosaves().await;
    Ok(reply)
}

#[tauri::command]
pub fn arrangement_curve(
    audio: State<'_, Audio>,
    generation: u64,
    revision: u64,
    clip: u32,
) -> Result<ArrangementCurve, String> {
    arrangement_core::arrangement_curve(&audio.session, generation, revision, clip)
}
#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Tauri passes flat import arguments"
)]
pub async fn audio_import(
    audio: State<'_, Audio>,
    generation: u64,
    revision: u64,
    track: u32,
    start_tick: u64,
    name: String,
    path: String,
    ticket: u64,
) -> Result<Reply, String> {
    Ok(prepare_media(
        &audio.session,
        &audio.assets,
        generation,
        revision,
        MediaTarget::Import {
            track,
            start_tick,
            name,
        },
        path,
        ticket,
    )
    .await)
}
#[tauri::command]
pub async fn audio_relink(
    audio: State<'_, Audio>,
    generation: u64,
    revision: u64,
    asset: u32,
    path: String,
    ticket: u64,
) -> Result<Reply, String> {
    Ok(prepare_media(
        &audio.session,
        &audio.assets,
        generation,
        revision,
        MediaTarget::Relink { asset },
        path,
        ticket,
    )
    .await)
}
#[tauri::command]
pub fn audio_cancel(audio: State<'_, Audio>, request: u64) -> bool {
    arrangement_core::audio_cancel(&audio.session, request)
}
#[tauri::command]
pub fn audio_cancel_ticket(audio: State<'_, Audio>, ticket: u64) -> bool {
    arrangement_core::audio_cancel_ticket(&audio.session, ticket)
}
#[tauri::command]
pub async fn arrangement_waveform(
    audio: State<'_, Audio>,
    generation: u64,
    asset: u32,
    request: u64,
    start: usize,
    end: usize,
    bins: usize,
) -> Result<Response, String> {
    arrangement_core::arrangement_waveform(
        &audio.session,
        generation,
        asset,
        request,
        start,
        end,
        bins,
    )
    .await
    .map(Response::new)
}
#[tauri::command]
pub fn arrangement_mode(
    audio: State<'_, Audio>,
    generation: u64,
    revision: u64,
    mode: grooviq_project::PlayMode,
) -> Reply {
    let mut s = lock(&audio.session);
    let before: ArrangementStamp = s.arrangement_version();
    let result = s
        .set_play_mode_in(generation, revision, mode, Instant::now())
        .map(|_| {
            let state = s.arrangement_version();
            ArrangementAck {
                state,
                clip_change: None,
                created_ids: vec![],
                changed: state.revision != before.revision,
            }
        });
    reply(&s, result, None)
}
#[tauri::command]
pub fn arrangement_loop(
    audio: State<'_, Audio>,
    generation: u64,
    revision: u64,
    region: Option<grooviq_project::LoopRegion>,
) -> Reply {
    let mut s = lock(&audio.session);
    let result = s
        .edit_arrangement(
            generation,
            revision,
            vec![arrangement_edit::ArrangementEdit::SetLoop { region }],
            Instant::now(),
        )
        .map_err(|e| e.message);
    reply(&s, result, None)
}
#[derive(serde::Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ArrangementSeekReply {
    Admitted {
        /// JSON range: 0 through 2^53 - 1 project replacements in a JS session.
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        generation: u64,
        /// JSON range: 0 through 2^53 - 1 arrangement changes.
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        revision: u64,
        /// Nonzero u64 as a decimal string. Live state reports application separately.
        seek_id: String,
    },
    Refused {
        message: String,
    },
}

#[tauri::command]
pub fn arrangement_seek(
    audio: State<'_, Audio>,
    generation: u64,
    revision: u64,
    tick: u64,
) -> ArrangementSeekReply {
    let s = lock(&audio.session);
    match s.seek_song(generation, revision, tick) {
        Ok(id) => ArrangementSeekReply::Admitted {
            generation,
            revision,
            seek_id: id.to_string(),
        },
        Err(message) => ArrangementSeekReply::Refused { message },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::arrangement_core::media_test_gate::Stage;
    use crate::arrangement_core::{ArrangementStatus, publish_received, submit_media};
    use grooviq_project::mixer::{Level, MASTER};
    use grooviq_project::mixer_edit::{IdRef, MixerEdit};
    use grooviq_project::session::Session;
    use grooviq_project::{
        SampleFile, arrangement_edit::ArrangementEdit, audio_assets::AudioAssets,
    };
    use std::sync::{Arc, Mutex};
    fn wav() -> Vec<u8> {
        let n = 128u32;
        let mut b = vec![];
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + n * 2).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&48000u32.to_le_bytes());
        b.extend_from_slice(&96000u32.to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&(n * 2).to_le_bytes());
        for _ in 0..n {
            b.extend_from_slice(&1000i16.to_le_bytes());
        }
        b
    }
    fn media_rig() -> (Mutex<Session>, AudioAssets, u32) {
        let (c, _processor) = grooviq_engine::engine(grooviq_engine::EngineConfig {
            sample_rate: 48000.0,
        });
        let mut s = Session::new(Arc::new(Mutex::new(c)));
        let track = add_audio_track(&mut s);
        let session = Mutex::new(s);
        let assets = AudioAssets::with_budget(lock(&session).media_budget());
        (session, assets, track)
    }
    fn add_audio_track(s: &mut Session) -> u32 {
        let v = s.arrangement_view();
        let ack = s
            .edit_arrangement(
                v.generation,
                v.revision,
                vec![ArrangementEdit::CreateTrack {
                    name: "T".into(),
                    color: 0,
                }],
                Instant::now(),
            )
            .unwrap();
        ack.created_ids[0]
    }
    fn import(track: u32) -> MediaTarget {
        MediaTarget::Import {
            track,
            start_tick: 0,
            name: "Imported".into(),
        }
    }
    fn generated_file() -> SampleFile {
        SampleFile {
            name: "native.wav".into(),
            bytes: Arc::new(wav()),
        }
    }
    fn prepare_import(
        session: &Mutex<Session>,
        assets: &AudioAssets,
        track: u32,
        path: &std::path::Path,
        ticket: u64,
    ) -> Reply {
        let v = lock(session).arrangement_view();
        tauri::async_runtime::block_on(prepare_media(
            session,
            assets,
            v.generation,
            v.revision,
            import(track),
            path.to_str().unwrap().to_owned(),
            ticket,
        ))
    }
    fn assert_ticket_released(session: &Mutex<Session>, track: u32, ticket: u64) {
        let mut s = lock(session);
        let v = s.arrangement_view();
        let intent = s
            .media_intent(v.generation, v.revision, import(track))
            .unwrap();
        s.register_media_ticket(ticket, &intent)
            .expect("finished command left its ticket live");
        s.release_media_ticket(ticket, &intent);
        assert!(s.pending_media_requests().is_empty());
    }
    fn with_held_import<T>(
        session: &Mutex<Session>,
        assets: &AudioAssets,
        track: u32,
        path: &std::path::Path,
        ticket: u64,
        stage: Stage,
        during: impl FnOnce() -> T,
    ) -> (T, Reply) {
        use crate::arrangement_core::media_test_gate::{GATE, Gate, TIMEOUT};
        use std::{sync::mpsc, thread};

        thread::scope(|scope| {
            let (arrived, entered) = mpsc::channel();
            let (resume, proceed) = mpsc::channel();
            let running = scope.spawn(move || {
                GATE.set(Some(Gate {
                    stage,
                    arrived,
                    proceed,
                }));
                prepare_import(session, assets, track, path, ticket)
            });
            entered
                .recv_timeout(TIMEOUT)
                .expect("import did not reach gate");
            let result = during();
            resume.send(()).unwrap();
            (result, running.join().unwrap())
        })
    }

    fn move_master(s: &mut Session) {
        let v = s.arrangement_version();
        let ack = s
            .edit_mixer(
                v.generation,
                v.revision,
                vec![MixerEdit::SetFader {
                    track: IdRef::Id(MASTER),
                    level: Level::Db(-3.),
                    pan: 0.,
                }],
                Instant::now(),
            )
            .unwrap();
        assert!(ack.changed);
    }

    fn import_across_fader(stage: Stage) {
        let (session, assets, track) = media_rig();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("drop.wav");
        std::fs::write(&path, wav()).unwrap();
        let first = lock(&session).arrangement_version();
        let (next_id, response) =
            with_held_import(&session, &assets, track, &path, 1, stage, || {
                let mut s = lock(&session);
                assert_eq!(
                    s.pending_media_requests().len(),
                    usize::from(stage == Stage::Admitted)
                );
                move_master(&mut s);
                // New requests still require the exact current revision.
                assert!(
                    s.media_intent(first.generation, first.revision, import(track))
                        .is_err()
                );
                s.project().next_id
            });
        assert_eq!(
            response.status,
            ArrangementStatus::Applied,
            "{:?}",
            response.message
        );
        assert_eq!(response.generation, first.generation);
        assert_eq!(response.revision, first.revision + 2);
        assert_eq!(response.created_ids, [next_id, next_id + 1]);
        assert_ticket_released(&session, track, 1);
        let mut s = lock(&session);
        assert_eq!(s.project().arrangement.clips.len(), 1);
        assert_eq!(s.project().arrangement.clips[0].track, track);
        assert!(s.has_decoded_audio_asset(next_id));
        assert_eq!(s.project().mixer.tracks[0].level, Level::Db(-3.));
        s.step_project_history(response.generation, response.revision, true, Instant::now())
            .unwrap();
        assert!(s.project().arrangement.clips.is_empty());
        assert_eq!(s.project().mixer.tracks[0].level, Level::Db(-3.));
    }

    #[test]
    fn native_import_survives_fader_before_worker_submission() {
        import_across_fader(Stage::Read);
    }

    #[test]
    fn native_import_survives_fader_after_worker_admission() {
        import_across_fader(Stage::Admitted);
    }

    #[test]
    fn native_import_survives_fader_after_opening_a_project_with_fresh_history() {
        let (session, assets, track) = media_rig();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("drop.wav");
        std::fs::write(&path, wav()).unwrap();
        {
            let mut s = lock(&session);
            move_master(&mut s);
            let v = s.arrangement_version();
            s.step_project_history(v.generation, v.revision, true, Instant::now())
                .unwrap();
            let loaded = grooviq_project::Loaded {
                project: s.project().clone(),
                samples: Default::default(),
                warnings: vec![],
            };
            s.open(&dir.path().join("new.grooviq"), loaded, Default::default())
                .unwrap();
            assert_eq!(s.arrangement_version().revision, 0);
        }
        let (_, response) =
            with_held_import(&session, &assets, track, &path, 1, Stage::Admitted, || {
                move_master(&mut lock(&session));
            });
        assert_eq!(response.status, ArrangementStatus::Applied);
        assert_eq!(response.revision, 2);
        let s = lock(&session);
        assert_eq!(s.project().arrangement.clips[0].track, track);
        assert_eq!(s.project().mixer.tracks[0].level, Level::Db(-3.));
    }

    #[test]
    fn native_import_refuses_history_movement_and_preserves_the_next_inverse() {
        for undo in [true, false] {
            let (session, assets, track) = media_rig();
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("drop.wav");
            std::fs::write(&path, wav()).unwrap();
            let step = |undo| {
                let mut s = lock(&session);
                let v = s.arrangement_version();
                s.step_project_history(v.generation, v.revision, undo, Instant::now())
                    .unwrap();
            };
            move_master(&mut lock(&session));
            if !undo {
                step(true);
            }
            let before = lock(&session).patterns();
            let (_, response) =
                with_held_import(&session, &assets, track, &path, 1, Stage::Admitted, || {
                    step(undo)
                });
            assert_eq!(response.status, ArrangementStatus::Refused);
            assert_eq!(
                response.message.as_deref(),
                Some("Stale arrangement revision; reload arrangement")
            );
            assert_eq!(response.revision, before.arrangement_revision + 1);
            assert_eq!(
                lock(&session).patterns().playlist_changed_at,
                before.playlist_changed_at
            );
            step(!undo);
            let s = lock(&session);
            assert!(s.project().arrangement.clips.is_empty());
            assert_eq!(
                s.project().mixer.tracks[0].level,
                Level::Db(if undo { -3. } else { 0. })
            );
        }
    }

    #[test]
    fn native_import_keeps_the_tick_after_a_tempo_change() {
        let (session, assets, track) = media_rig();
        let v = lock(&session).arrangement_version();
        let target = MediaTarget::Import {
            track,
            start_tick: 960,
            name: "Beat".into(),
        };
        let intent = lock(&session)
            .media_intent(v.generation, v.revision, target)
            .unwrap();
        let worker = submit_media(&session, &assets, &intent, generated_file()).unwrap();
        let mut s = lock(&session);
        s.apply(
            grooviq_project::session::Edit::SetTempo { bpm: 123. },
            Instant::now(),
        )
        .unwrap();
        let ack = publish_received(&mut s, &intent, worker.receive().unwrap()).unwrap();
        assert_eq!(ack.state.revision, v.revision + 2);
        assert_eq!(s.project().bpm, 123.);
        assert_eq!(s.project().arrangement.clips[0].start_tick, 960);
    }

    fn imported_asset(session: &Mutex<Session>, assets: &AudioAssets, track: u32) -> u32 {
        let v = lock(session).arrangement_version();
        let drop = lock(session)
            .media_intent(v.generation, v.revision, import(track))
            .unwrap();
        let audio = submit_media(session, assets, &drop, generated_file())
            .unwrap()
            .receive()
            .unwrap();
        publish_received(&mut lock(session), &drop, audio)
            .unwrap()
            .created_ids[0]
    }

    #[test]
    fn native_relink_survives_fader_and_recovers_the_prior_media() {
        for missing in [false, true] {
            for before_submission in [false, true] {
                let (session, assets, track) = media_rig();
                let dir = tempfile::tempdir().unwrap();
                let asset = imported_asset(&session, &assets, track);
                if missing {
                    let mut s = lock(&session);
                    let loaded = grooviq_project::Loaded {
                        project: s.project().clone(),
                        samples: Default::default(),
                        warnings: vec![],
                    };
                    s.open(
                        &dir.path().join("missing.grooviq"),
                        loaded,
                        Default::default(),
                    )
                    .unwrap();
                }
                let waveform = || {
                    let generation = lock(&session).arrangement_version().generation;
                    tauri::async_runtime::block_on(crate::arrangement_core::arrangement_waveform(
                        &session, generation, asset, 1, 0, 128, 4,
                    ))
                    .map(|packet| packet[64..].to_vec())
                };
                let original_level = lock(&session).project().mixer.tracks[0].level;
                let original = waveform();
                if missing {
                    assert_eq!(
                        original.as_deref().unwrap_err(),
                        "Audio is missing. Choose Find file…"
                    );
                } else {
                    assert!(original.is_ok());
                }
                let v = lock(&session).arrangement_version();
                let target = MediaTarget::Relink { asset };
                let intent = lock(&session)
                    .media_intent(v.generation, v.revision, target.clone())
                    .unwrap();
                // Same name, same geometry, different bytes. The old source must survive Undo.
                let mut replacement = generated_file();
                Arc::make_mut(&mut replacement.bytes)[44..]
                    .as_chunks_mut::<2>()
                    .0
                    .fill((-2000_i16).to_le_bytes());
                let expected = replacement.bytes.clone();
                if before_submission {
                    move_master(&mut lock(&session));
                }
                let worker = submit_media(&session, &assets, &intent, replacement).unwrap();
                let audio = worker.receive().unwrap();
                if !before_submission {
                    move_master(&mut lock(&session));
                }
                {
                    let mut s = lock(&session);
                    assert!(s.media_intent(v.generation, v.revision, target).is_err());
                    let ack = publish_received(&mut s, &intent, audio).unwrap();
                    assert_eq!(ack.state.revision, v.revision + 2);
                    assert!(ack.created_ids.is_empty());
                }
                let replaced = waveform().unwrap();
                assert_ne!(original.as_ref().ok(), Some(&replaced));
                assert!(f32::from_le_bytes(replaced[..4].try_into().unwrap()) < 0.);
                let step = |undo, level| {
                    let mut s = lock(&session);
                    let v = s.arrangement_version();
                    s.step_project_history(v.generation, v.revision, undo, Instant::now())
                        .unwrap();
                    assert_eq!(s.project().mixer.tracks[0].level, level);
                };
                let save = |name: &str| {
                    let mut s = lock(&session);
                    let path = s.save(Some(&dir.path().join(name)), dir.path()).unwrap();
                    let loaded = grooviq_project::load_budgeted(&path, &s.media_budget()).unwrap();
                    (path, loaded)
                };
                step(true, Level::Db(-3.));
                assert_eq!(waveform(), original);
                let (old_path, old) = save("original.grooviq");
                assert_eq!(
                    old.samples.get(&asset).map(|f| f.bytes.as_ref()),
                    (!missing).then(wav).as_ref()
                );
                step(true, original_level);
                assert_eq!(waveform(), original);
                step(false, Level::Db(-3.));
                assert_eq!(waveform(), original);
                step(false, Level::Db(-3.));
                assert_eq!(waveform().unwrap(), replaced);
                let (new_path, new) = save("replacement.grooviq");
                assert_eq!(new.samples[&asset].bytes, expected);
                let reopen = |path: &std::path::Path, loaded: grooviq_project::Loaded| {
                    let mut s = lock(&session);
                    let decoded =
                        grooviq_project::decode_samples_budgeted(&loaded, &s.media_budget());
                    s.open(path, loaded, decoded).unwrap();
                };
                reopen(&old_path, old);
                assert_eq!(waveform(), original);
                reopen(&new_path, new);
                assert_eq!(waveform().unwrap(), replaced);
            }
        }
    }

    #[test]
    fn native_relink_does_not_replace_an_intervening_edit_or_history_step() {
        #[derive(Clone, Copy, Debug)]
        enum Case {
            Undo,
            Redo,
            Cancel,
            Supersede,
            Replace,
            Playlist,
            Relink,
        }
        use Case::*;
        for case in [Undo, Redo, Cancel, Supersede, Replace, Playlist, Relink] {
            let (session, assets, track) = media_rig();
            let asset = imported_asset(&session, &assets, track);
            let step = |undo| {
                let mut s = lock(&session);
                let v = s.arrangement_version();
                s.step_project_history(v.generation, v.revision, undo, Instant::now())
                    .unwrap();
            };
            if matches!(case, Undo | Redo | Relink) {
                move_master(&mut lock(&session));
                if matches!(case, Redo | Relink) {
                    step(true);
                }
            }
            let start = || {
                let s = lock(&session);
                let v = s.arrangement_version();
                s.media_intent(v.generation, v.revision, MediaTarget::Relink { asset })
                    .unwrap()
            };
            let intent = start();
            let prepared = submit_media(&session, &assets, &intent, generated_file())
                .unwrap()
                .receive()
                .unwrap();
            match case {
                Undo => step(true),
                Redo => step(false),
                Relink => (),
                _ => move_master(&mut lock(&session)),
            }
            match case {
                Undo | Redo => (),
                Cancel => assert!(lock(&session).cancel_media_request(intent.request())),
                Supersede | Relink => {
                    let later = start();
                    let replacement = submit_media(&session, &assets, &later, generated_file())
                        .unwrap()
                        .receive()
                        .unwrap();
                    if matches!(case, Relink) {
                        let mut s = lock(&session);
                        assert!(s.view().project_can_redo);
                        publish_received(&mut s, &later, replacement).unwrap();
                        assert!(!s.view().project_can_redo);
                    }
                }
                Replace => {
                    let mut s = lock(&session);
                    let loaded = grooviq_project::Loaded {
                        project: s.project().clone(),
                        samples: Default::default(),
                        warnings: vec![],
                    };
                    s.open(
                        std::path::Path::new("other.grooviq"),
                        loaded,
                        Default::default(),
                    )
                    .unwrap();
                }
                Playlist => {
                    let mut s = lock(&session);
                    let v = s.arrangement_version();
                    let clip = s.project().arrangement.clips[0].id;
                    let ack = s
                        .edit_arrangement(
                            v.generation,
                            v.revision,
                            vec![ArrangementEdit::SetClip {
                                clip,
                                name: "Changed".into(),
                                muted: true,
                            }],
                            Instant::now(),
                        )
                        .unwrap();
                    assert!(ack.changed);
                }
            }
            {
                let mut s = lock(&session);
                let before = s.project().clone();
                assert!(s.check_media_intent(&intent).is_err(), "{case:?}");
                let history = s.history_usage();
                let requests = s.pending_media_requests();
                let expected = match case {
                    Cancel | Supersede => "Media request cancelled or superseded",
                    Replace => "Project replaced; reload arrangement",
                    _ => "Stale arrangement revision; reload arrangement",
                };
                assert_eq!(
                    publish_received(&mut s, &intent, prepared).unwrap_err(),
                    expected,
                    "{case:?}"
                );
                assert_eq!(s.project(), &before);
                assert_eq!(s.history_usage(), history);
                assert_eq!(s.pending_media_requests(), requests);
                s.cancel_media_request(intent.request());
            }
            if matches!(case, Undo | Redo) {
                step(matches!(case, Redo));
            }
        }
    }

    #[test]
    fn native_import_never_bypasses_other_guards_after_a_fader_change() {
        #[derive(Clone, Copy, Debug, PartialEq)]
        enum Case {
            Replaced,
            Deleted,
            Pages,
            Unproven,
            Cancelled,
            Superseded,
            Invalid,
        }
        use Case::*;

        for stage in [Stage::Read, Stage::Admitted] {
            for case in [
                Replaced, Deleted, Pages, Unproven, Cancelled, Superseded, Invalid,
            ] {
                let (session, assets, track) = media_rig();
                let dir = tempfile::tempdir().unwrap();
                let path = dir.path().join("drop.wav");
                std::fs::write(&path, if case == Invalid { vec![0; 8] } else { wav() }).unwrap();
                // A stale request must not even displace a worker before publication.
                let previous = (stage == Stage::Read && matches!(case, Deleted | Pages | Unproven))
                    .then(|| previous_import_worker(&session, &assets, track));
                let interrupt = || {
                    let mut s = lock(&session);
                    let v = s.arrangement_version();
                    match case {
                        Replaced => {
                            s.new_project().unwrap();
                            assert_eq!(add_audio_track(&mut s), track);
                        }
                        Deleted => {
                            s.edit_arrangement(
                                v.generation,
                                v.revision,
                                vec![ArrangementEdit::DeleteTrack { track }],
                                Instant::now(),
                            )
                            .unwrap();
                        }
                        Pages => {
                            add_audio_track(&mut s);
                        }
                        Unproven => {
                            s.edit_mixer(
                                v.generation,
                                v.revision,
                                vec![MixerEdit::CreateTrack {
                                    name: "Bus".into(),
                                    output: IdRef::Id(MASTER),
                                }],
                                Instant::now(),
                            )
                            .unwrap();
                        }
                        Cancelled => assert!(s.cancel_media_ticket(1)),
                        Superseded => {
                            let newer = s
                                .media_intent(v.generation, v.revision, import(track))
                                .unwrap();
                            drop(s);
                            let worker =
                                submit_media(&session, &assets, &newer, generated_file()).unwrap();
                            s = lock(&session);
                            assert!(s.cancel_media_request(newer.request()));
                            drop(worker);
                        }
                        Invalid => {}
                    }
                    let revision = s.arrangement_version().revision;
                    move_master(&mut s);
                    assert_eq!(s.arrangement_version().revision, revision + 1);
                    (s.project().clone(), s.history_usage())
                };
                let ((before, history), response) =
                    with_held_import(&session, &assets, track, &path, 1, stage, interrupt);
                assert_eq!(response.status, ArrangementStatus::Refused, "{case:?}");
                let expected = match (case, stage) {
                    (Replaced, Stage::Read) => "Project replaced; reload arrangement",
                    (Deleted | Pages | Unproven, _) => {
                        "Stale arrangement revision; reload arrangement"
                    }
                    (Cancelled | Superseded, Stage::Read) => "Older or cancelled media request",
                    (Cancelled | Superseded | Replaced, Stage::Admitted) => {
                        "Media preparation failed: Cancelled"
                    }
                    (Invalid, _) => "Media preparation failed: Decode",
                };
                assert!(
                    response
                        .message
                        .as_deref()
                        .is_some_and(|m| m.starts_with(expected)),
                    "{case:?}: {:?}",
                    response.message
                );
                assert!(response.created_ids.is_empty());
                if let Some(worker) = previous {
                    worker.receive().expect("stale import reached the worker");
                }
                let s = lock(&session);
                assert_eq!(s.project(), &before, "{case:?}");
                assert_eq!(s.history_usage(), history, "{case:?}");
                assert!(s.pending_media_requests().is_empty(), "{case:?}");
            }
        }
    }

    fn previous_import_worker(
        session: &Mutex<Session>,
        assets: &AudioAssets,
        track: u32,
    ) -> grooviq_project::audio_assets::AssetRequest {
        let s = lock(session);
        let stamp = s.arrangement_version();
        let intent = s
            .media_intent(stamp.generation, stamp.revision, import(track))
            .unwrap();
        assets
            .submit(0, intent.key(), intent.request(), generated_file())
            .unwrap()
    }

    fn cancel_held_import(stage: Stage) {
        const TICKET: u64 = 1;
        let (session, assets, track) = media_rig();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("generated.wav");
        std::fs::write(&path, wav()).unwrap();
        let (before, stamp, history) = {
            let s = lock(&session);
            (s.project().clone(), s.arrangement_view(), s.history_usage())
        };
        // Any new worker submission for this import key would cancel the earlier request.
        let previous_worker =
            (stage == Stage::Read).then(|| previous_import_worker(&session, &assets, track));
        let ((pending, cancelled), response) =
            with_held_import(&session, &assets, track, &path, TICKET, stage, || {
                let pending = lock(&session).pending_media_requests();
                let cancelled = crate::arrangement_core::audio_cancel_ticket(&session, TICKET);
                (pending, cancelled)
            });

        assert_eq!(pending.len(), usize::from(stage == Stage::Admitted));
        if stage == Stage::Admitted {
            assert_eq!(response.request, Some(pending[0]));
        }
        assert_eq!(
            response.status,
            ArrangementStatus::Refused,
            "cancel by ticket returned {cancelled}"
        );
        assert!(
            cancelled,
            "ticket must still be live while the import is held"
        );
        if let Some(previous_worker) = previous_worker {
            previous_worker
                .receive()
                .expect("cancelled import reached the worker and superseded the earlier request");
            assert_eq!(
                response.message.as_deref(),
                Some("Older or cancelled media request")
            );
        }
        assert!(response.request.is_some());
        assert!(!response.changed);
        assert!(response.created_ids.is_empty());
        assert_eq!(response.generation, stamp.generation);
        assert_eq!(response.revision, stamp.revision);
        {
            let mut s = lock(&session);
            assert_eq!(s.project(), &before);
            assert_eq!(s.history_usage(), history);
            assert!(s.pending_media_requests().is_empty());
            let save = s
                .begin_save(Some(&dir.path().join("snapshot.grooviq")))
                .unwrap();
            s.save_failed();
            assert!(save.samples.is_empty());
        }
        assert_ticket_released(&session, track, TICKET);

        let fresh = prepare_import(&session, &assets, track, &path, TICKET + 1);
        assert_eq!(fresh.status, ArrangementStatus::Applied);
        assert_eq!(fresh.created_ids, [before.next_id, before.next_id + 1]);
    }
    #[test]
    fn native_cancel_ticket_during_held_read() {
        cancel_held_import(crate::arrangement_core::media_test_gate::Stage::Read);
    }
    #[test]
    fn native_cancel_ticket_during_held_admission() {
        cancel_held_import(crate::arrangement_core::media_test_gate::Stage::Admitted);
    }
    #[test]
    fn native_cancel_before_submit_leaves_the_worker_and_project_unchanged() {
        let (session, assets, track) = media_rig();
        let mut s = lock(&session);
        let v = s.arrangement_view();
        let before = s.project().clone();
        let history = s.history_usage();
        let previous = s
            .media_intent(v.generation, v.revision, import(track))
            .unwrap();
        let intent = s
            .media_intent(v.generation, v.revision, import(track))
            .unwrap();
        s.register_media_ticket(1, &intent).unwrap();
        drop(s);

        // A cancelled import must never reach the worker, which would supersede this job.
        let previous_request =
            submit_media(&session, &assets, &previous, generated_file()).unwrap();
        assert!(lock(&session).cancel_media_ticket(1));
        assert!(submit_media(&session, &assets, &intent, generated_file()).is_err());
        assert!(previous_request.receive().is_ok());

        let mut s = lock(&session);
        assert_eq!(s.pending_media_requests(), vec![previous.request()]);
        assert!(s.cancel_media_request(previous.request()));
        s.release_media_ticket(1, &intent);
        assert!(s.pending_media_requests().is_empty());
        assert_eq!(s.project(), &before);
        assert_eq!(s.history_usage(), history);
    }
    #[test]
    fn native_tombstoned_import_is_refused_before_reading_file() {
        let (session, assets, track) = media_rig();
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing.wav");
        assert!(!lock(&session).cancel_media_ticket(1));
        let response = prepare_import(&session, &assets, track, &missing, 1);
        assert_eq!(response.status, ArrangementStatus::Refused);
        assert_eq!(response.message.as_deref(), Some("Media ticket cancelled"));
        assert!(response.request.is_none());
    }
    #[test]
    fn native_import_panic_preserves_history_and_the_next_drop_is_undoable() {
        let (session, _, track) = media_rig();
        let session = Arc::new(session);
        let budget = lock(&session).media_budget();
        let used = budget.used();
        let before = lock(&session).project().clone();
        let history = lock(&session).history_usage();
        let undo = lock(&session).history_head(true).unwrap().token;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("kick.wav");
        std::fs::write(&path, wav()).unwrap();
        let cancel = session.clone();
        let mut attempt = 0;
        let assets = AudioAssets::with_decode_hook(budget.clone(), move || {
            attempt += 1;
            if attempt == 2 {
                lock(&cancel).cancel_media_ticket(1);
            }
            if attempt <= 2 {
                panic!("injected decoder failure");
            }
        });

        let mut previous = None;
        for cancelled in [false, true] {
            let response = prepare_import(&session, &assets, track, &path, 1);
            assert_eq!(response.status, ArrangementStatus::Refused);
            assert!(!response.changed && response.created_ids.is_empty());
            assert!(response.request.is_some() && response.request != previous);
            previous = response.request;
            let message = response.message.unwrap();
            if cancelled {
                assert_eq!(message, "Media preparation failed: Cancelled");
            } else {
                assert!(message.contains("kick.wav") && !message.contains("Cancelled"));
                assert!(!message.contains(dir.path().to_str().unwrap()));
            }
            assert_ticket_released(&session, track, 1);
            let s = lock(&session);
            assert_eq!(s.project(), &before);
            assert_eq!(s.history_usage(), history);
            assert_eq!(s.history_head(true).unwrap().token, undo);
            assert_eq!(budget.used(), used);
        }

        let fresh = prepare_import(&session, &assets, track, &path, 1);
        assert_eq!(fresh.status, ArrangementStatus::Applied);
        assert_ne!(fresh.request, previous);
        assert_eq!(fresh.created_ids, [before.next_id, before.next_id + 1]);
        let mut s = lock(&session);
        assert_eq!(s.project().arrangement.clips.len(), 1);
        s.step_project_history(fresh.generation, fresh.revision, true, Instant::now())
            .unwrap();
        assert!(s.project().arrangement.clips.is_empty());
        assert!(s.project().arrangement.audio_assets.is_empty());
        assert_eq!(s.history_head(true).unwrap().token, undo);
    }

    #[test]
    fn native_import_failure_neutralizes_direction_overrides_in_the_file_name() {
        let (session, _, track) = media_rig();
        let assets = AudioAssets::with_decode_hook(lock(&session).media_budget(), || {
            panic!("injected decoder failure");
        });
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("kick\u{202e}.wav");
        std::fs::write(&path, wav()).unwrap();

        let response = prepare_import(&session, &assets, track, &path, 1);
        assert_eq!(response.status, ArrangementStatus::Refused);
        assert_eq!(
            response.message.as_deref(),
            Some("Couldn't read kick\u{fffd}.wav. Nothing was changed.")
        );
        assert_ticket_released(&session, track, 1);
    }

    #[test]
    fn native_import_failure_after_worker_disconnect_requires_a_restart() {
        let (session, mut assets, track) = media_rig();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("kick.wav");
        std::fs::write(&path, wav()).unwrap();
        assets.disconnect_worker();

        let response = prepare_import(&session, &assets, track, &path, 1);
        assert_eq!(response.status, ArrangementStatus::Refused);
        assert!(!response.changed && response.created_ids.is_empty());
        assert_eq!(
            response.message.as_deref(),
            Some("Couldn't read audio files. Save and restart Grooviq. Nothing was changed.")
        );
        assert_ticket_released(&session, track, 1);
    }

    #[test]
    fn native_import_releases_its_ticket_after_each_error() {
        let (session, mut assets, track) = media_rig();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("generated.wav");
        let before = lock(&session).project().clone();
        let history = lock(&session).history_usage();
        let response = prepare_import(&session, &assets, track, &path, 1);
        assert_eq!(response.status, ArrangementStatus::Refused);
        assert!(response.request.is_some());
        assert_ticket_released(&session, track, 1);

        std::fs::write(&path, b"invalid WAV").unwrap();
        let response = prepare_import(&session, &assets, track, &path, 1);
        assert!(
            response
                .message
                .unwrap()
                .starts_with("Media preparation failed: Decode")
        );
        assert_ticket_released(&session, track, 1);

        std::fs::write(&path, wav()).unwrap();
        lock(&session)
            .set_precommit_validator(Some(Arc::new(|_| Err("refused publication".into()))));
        let response = prepare_import(&session, &assets, track, &path, 1);
        assert!(response.message.unwrap().contains("refused publication"));
        assert_ticket_released(&session, track, 1);

        assets.replace_project();
        let response = prepare_import(&session, &assets, track, &path, 1);
        assert_eq!(
            response.message.as_deref(),
            Some("Media preparation refused: Cancelled")
        );
        assert_ticket_released(&session, track, 1);
        assert_eq!(lock(&session).project(), &before);
        assert_eq!(lock(&session).history_usage(), history);
    }
    #[test]
    fn native_cancel_after_publish_has_no_effect_and_import_is_undoable() {
        let (session, assets, track) = media_rig();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("generated.wav");
        std::fs::write(&path, wav()).unwrap();
        let response = prepare_import(&session, &assets, track, &path, 1);
        assert_eq!(response.status, ArrangementStatus::Applied);
        let mut s = lock(&session);
        let published = s.project().clone();
        let history = s.history_usage();
        assert!(!s.cancel_media_ticket(1));
        assert_eq!(s.project(), &published);
        assert_eq!(s.history_usage(), history);
        assert!(s.pending_media_requests().is_empty());
        s.step_project_history(response.generation, response.revision, true, Instant::now())
            .unwrap();
        assert!(s.project().arrangement.clips.is_empty());
        assert!(s.project().arrangement.audio_assets.is_empty());
    }
    #[test]
    fn native_media_producer_rechecks_final_generation_and_emits_canonical_reply() {
        let (session, assets, track) = media_rig();
        let v = lock(&session).arrangement_view();
        let intent = lock(&session)
            .media_intent(
                v.generation,
                v.revision,
                MediaTarget::Import {
                    track,
                    start_tick: 0,
                    name: "Imported".into(),
                },
            )
            .unwrap();
        let request = submit_media(
            &session,
            &assets,
            &intent,
            SampleFile {
                name: "native.wav".into(),
                bytes: Arc::new(wav()),
            },
        )
        .unwrap();
        let prepared = request.receive().unwrap();
        let mut s = lock(&session);
        let result = publish_received(&mut s, &intent, prepared);
        let response = reply(&s, result, Some(intent.request()));
        assert_eq!(response.status, ArrangementStatus::Applied);
        assert_eq!(response.request, Some(intent.request()));
        assert_eq!(response.created_ids.len(), 2);
        assert_eq!(response.revision, s.arrangement_view().revision);
        let v = s.arrangement_view();
        let late = s
            .media_intent(
                v.generation,
                v.revision,
                MediaTarget::Relink {
                    asset: response.created_ids[0],
                },
            )
            .unwrap();
        drop(s);
        let prepared = submit_media(
            &session,
            &assets,
            &late,
            SampleFile {
                name: "late.wav".into(),
                bytes: Arc::new(wav()),
            },
        )
        .unwrap()
        .receive()
        .unwrap();
        let mut s = lock(&session);
        s.new_project().unwrap();
        let before = s.project().clone();
        let failed = publish_received(&mut s, &late, prepared);
        let response = reply(&s, failed, Some(late.request()));
        assert_eq!(response.status, ArrangementStatus::Refused);
        assert!(response.reload);
        assert_eq!(s.project(), &before);
    }
    #[test]
    fn native_canonical_operations_roundtrip_through_the_bounded_decoder() {
        use grooviq_project::{
            AutomationPoint, AutomationTarget, ClipContent, LoopRegion, SegmentMode,
        };
        use serde_json::json;
        use std::collections::BTreeSet;

        let point = AutomationPoint {
            tick: 240,
            value: 0.5,
            mode: SegmentMode::Hold,
        };
        let operations = [
            ArrangementEdit::CreateTrack {
                name: "Track".into(),
                color: 3,
            },
            ArrangementEdit::SetTrack {
                track: 2,
                name: "Track 2".into(),
                color: 4,
                mute: true,
            },
            ArrangementEdit::DeleteTrack { track: 9 },
            ArrangementEdit::CreateClip {
                track: 2,
                name: "Pattern".into(),
                start_tick: 1920,
                muted: true,
                content: ClipContent::Pattern {
                    pattern: 5,
                    offset_tick: 240,
                    length_ticks: 960,
                },
            },
            ArrangementEdit::CreateClipOnCreatedTrack {
                track_operation: 0,
                name: "Pan".into(),
                start_tick: 960,
                muted: false,
                content: ClipContent::Automation {
                    target: AutomationTarget::InstrumentParam {
                        channel: 2,
                        instrument: "synth".into(),
                        param: "osc1_level".into(),
                    },
                    priority: 3,
                    offset_tick: 0,
                    length_ticks: 960,
                    points: vec![point.clone()].into(),
                },
            },
            ArrangementEdit::SetAutomationPoints {
                clip: 4,
                points: vec![point],
            },
            ArrangementEdit::Slice {
                clip: 4,
                tick: 1200,
                audio_first_frames: None,
            },
            ArrangementEdit::Move {
                clip: 4,
                track: 2,
                start_tick: 1440,
            },
            ArrangementEdit::Copy {
                clip: 4,
                track: 2,
                start_tick: 2400,
            },
            ArrangementEdit::Slice {
                clip: 6,
                tick: 2400,
                audio_first_frames: Some(12_000),
            },
            ArrangementEdit::Resize {
                clip: 6,
                start_tick: 960,
                content: ClipContent::Audio {
                    asset: 7,
                    source_start: 10,
                    source_end: 48_000,
                    gain: 0.75,
                    reverse: true,
                    fade_in: 20,
                    fade_out: 30,
                },
            },
            ArrangementEdit::SetClip {
                clip: 4,
                name: "Renamed".into(),
                muted: true,
            },
            ArrangementEdit::SetAutomationClip {
                clip: 4,
                target: AutomationTarget::ChannelPan { channel: 2 },
                priority: 8,
            },
            ArrangementEdit::BringAutomationToFront { clips: vec![4, 8] },
            ArrangementEdit::SendAutomationToBack { clips: vec![4] },
            ArrangementEdit::DeleteClip { clip: 4 },
            ArrangementEdit::MakeUnique { clip: 4 },
            ArrangementEdit::DeleteAudioAsset { asset: 7 },
            ArrangementEdit::CreatePattern {
                name: "New pattern".into(),
            },
            ArrangementEdit::SetLoop { region: None },
            ArrangementEdit::SetLoop {
                region: Some(LoopRegion {
                    start_tick: 960,
                    end_tick: 3840,
                    enabled: true,
                }),
            },
        ];
        let encoded = serde_json::to_string(&operations).unwrap();
        let decoded = arrangement_edit::parse_batch(&encoded).unwrap();
        let expected = json!([
            {"kind":"createTrack","name":"Track","color":3},
            {"kind":"setTrack","track":2,"name":"Track 2","color":4,"mute":true},
            {"kind":"deleteTrack","track":9},
            {"kind":"createClip","track":2,"name":"Pattern","startTick":1920,"muted":true,
                "content":{"type":"pattern","pattern":5,"offsetTick":240,"lengthTicks":960}},
            {"kind":"createClipOnCreatedTrack","trackOperation":0,"name":"Pan","startTick":960,"muted":false,"content":{
                "type":"automation","target":{"type":"instrumentParam","channel":2,"instrument":"synth","param":"osc1_level"},
                "priority":3,"offsetTick":0,"lengthTicks":960,"points":[{"tick":240,"value":0.5,"mode":"hold"}]
            }},
            {"kind":"setAutomationPoints","clip":4,"points":[{"tick":240,"value":0.5,"mode":"hold"}]},
            {"kind":"slice","clip":4,"tick":1200,"audioFirstFrames":null},
            {"kind":"move","clip":4,"track":2,"startTick":1440},
            {"kind":"copy","clip":4,"track":2,"startTick":2400},
            {"kind":"slice","clip":6,"tick":2400,"audioFirstFrames":12000},
            {"kind":"resize","clip":6,"startTick":960,"content":{"type":"audio","asset":7,
                "sourceStart":10,"sourceEnd":48000,"gain":0.75,"reverse":true,"fadeIn":20,"fadeOut":30}},
            {"kind":"setClip","clip":4,"name":"Renamed","muted":true},
            {"kind":"setAutomationClip","clip":4,"target":{"type":"channelPan","channel":2},"priority":8},
            {"kind":"bringAutomationToFront","clips":[4,8]},
            {"kind":"sendAutomationToBack","clips":[4]},
            {"kind":"deleteClip","clip":4},
            {"kind":"makeUnique","clip":4},
            {"kind":"deleteAudioAsset","asset":7},
            {"kind":"createPattern","name":"New pattern"},
            {"kind":"setLoop","region":null},
            {"kind":"setLoop","region":{"startTick":960,"endTick":3840,"enabled":true}}
        ]);
        assert_eq!(json!(operations), expected);
        assert_eq!(json!(decoded), expected);
        let mut exercised_kinds = BTreeSet::new();
        for (index, operation) in operations.iter().enumerate() {
            let kind = match operation {
                ArrangementEdit::CreateTrack { .. } => "createTrack",
                ArrangementEdit::SetTrack { .. } => "setTrack",
                ArrangementEdit::DeleteTrack { .. } => "deleteTrack",
                ArrangementEdit::CreateClip { .. } => "createClip",
                ArrangementEdit::CreateClipOnCreatedTrack { .. } => "createClipOnCreatedTrack",
                ArrangementEdit::Move { .. } => "move",
                ArrangementEdit::Copy { .. } => "copy",
                ArrangementEdit::Slice { .. } => "slice",
                ArrangementEdit::Resize { .. } => "resize",
                ArrangementEdit::SetClip { .. } => "setClip",
                ArrangementEdit::SetAutomationPoints { .. } => "setAutomationPoints",
                ArrangementEdit::SetAutomationClip { .. } => "setAutomationClip",
                ArrangementEdit::BringAutomationToFront { .. } => "bringAutomationToFront",
                ArrangementEdit::SendAutomationToBack { .. } => "sendAutomationToBack",
                ArrangementEdit::DeleteClip { .. } => "deleteClip",
                ArrangementEdit::MakeUnique { .. } => "makeUnique",
                ArrangementEdit::DeleteAudioAsset { .. } => "deleteAudioAsset",
                ArrangementEdit::CreatePattern { .. } => "createPattern",
                ArrangementEdit::SetLoop { .. } => "setLoop",
            };
            assert_eq!(expected[index]["kind"], kind);
            exercised_kinds.insert(kind);
        }
        // Keep this list independent so paired deletions from the rows above fail.
        let expected_kinds = BTreeSet::from([
            "bringAutomationToFront",
            "copy",
            "createClip",
            "createClipOnCreatedTrack",
            "createPattern",
            "createTrack",
            "deleteAudioAsset",
            "deleteClip",
            "deleteTrack",
            "makeUnique",
            "move",
            "resize",
            "sendAutomationToBack",
            "setAutomationClip",
            "setAutomationPoints",
            "setClip",
            "setLoop",
            "setTrack",
            "slice",
        ]);
        assert_eq!(
            exercised_kinds, expected_kinds,
            "native roundtrip must exercise every arrangement edit kind"
        );
    }

    #[test]
    fn native_page_and_curve_keep_shared_source_ownership_and_number_precision() {
        use grooviq_project::{AutomationPoint, AutomationTarget, ClipContent, SegmentMode};
        use serde_json::json;

        let (session, _, track) = media_rig();
        let (stamp, channel) = {
            let mut s = lock(&session);
            let generation = s.arrangement_view().generation;
            s.add_synth_channel_in(generation, "Init", Instant::now())
                .unwrap();
            (s.arrangement_view(), s.project().channels[0].id)
        };
        let clip = lock(&session)
            .edit_arrangement(
                stamp.generation,
                stamp.revision,
                vec![ArrangementEdit::CreateClip {
                    track,
                    name: "Curve".into(),
                    start_tick: 0,
                    muted: false,
                    content: ClipContent::Automation {
                        target: AutomationTarget::ChannelVolume { channel },
                        priority: 0,
                        offset_tick: 0,
                        length_ticks: 960,
                        points: vec![AutomationPoint {
                            tick: 0,
                            value: 0.1,
                            mode: SegmentMode::Linear,
                        }]
                        .into(),
                    },
                }],
                Instant::now(),
            )
            .unwrap();
        let id = clip.created_ids[0];
        let page = json!(arrangement_core::arrangement_view(&session, 0, 1).unwrap());
        assert_eq!(page.get("loopRegion"), Some(&serde_json::Value::Null));
        assert_eq!(page.get("songError"), Some(&serde_json::Value::Null));
        assert_eq!(
            page["clips"][0]["content"],
            json!({
                "type":"automation","target":{"type":"channelVolume","channel":channel},
                "priority":id + 1,"offsetTick":0,"lengthTicks":960,"pointCount":1
            })
        );

        let copy = lock(&session)
            .edit_arrangement(
                clip.state.generation,
                clip.state.revision,
                vec![ArrangementEdit::Copy {
                    clip: id,
                    track,
                    start_tick: 960,
                }],
                Instant::now(),
            )
            .unwrap();
        let source = copy.created_ids[0];
        let page = json!(arrangement_core::arrangement_view(&session, 0, 2).unwrap());
        for clip in page["clips"].as_array().unwrap() {
            assert_eq!(clip["content"]["sourceId"], source);
            assert!(clip["content"].get("points").is_none());
        }
        let curve = arrangement_core::arrangement_curve(
            &session,
            copy.state.generation,
            copy.state.revision,
            source,
        )
        .unwrap();
        let old_json = json!({
            "generation": copy.state.generation, "revision": copy.state.revision, "clip": source,
            "points": [{"tick":0,"value":f64::from(0.1_f32),"mode":"linear"}]
        });
        assert_eq!(json!(curve), old_json);
        assert!(
            serde_json::to_string(&curve)
                .unwrap()
                .contains(&f64::from(0.1_f32).to_string())
        );
    }

    #[test]
    fn native_batch_parser_enforces_whole_request_point_and_operation_bounds() {
        let ops=arrangement_edit::parse_batch(r#"[{"kind":"createTrack","name":"T","color":0},{"kind":"createClipOnCreatedTrack","trackOperation":0,"name":"P","startTick":0,"muted":false,"content":{"type":"pattern","pattern":0,"offsetTick":0,"lengthTicks":960}}]"#).unwrap();
        assert_eq!(ops.len(), 2);
        assert!(arrangement_edit::parse_batch("[] false").is_err());
        let points = (0..16385)
            .map(|n| format!("{{\"tick\":{n},\"value\":0.5,\"mode\":\"hold\"}}"))
            .collect::<Vec<_>>()
            .join(",");
        let json = format!(
            r#"[{{"kind":"createClip","track":1,"name":"A","startTick":0,"muted":false,"content":{{"type":"automation","target":{{"type":"channelPan","channel":2}},"priority":0,"offsetTick":0,"lengthTicks":960,"points":[{points}]}}}}]"#
        );
        assert!(arrangement_edit::parse_batch(&json).is_err());
    }
}
