use grooviq_engine::{self as engine, mixer as live};
use grooviq_project::{
    AudioAsset, Clip, ClipContent, Loaded, PlayMode, PlaylistTrack, Project, SampleFile, SampleRef,
    arrangement_edit::ArrangementEdit,
    engine_state,
    mixer::{Assignment, Level, Mixer, Mode, Send, SidechainKey, SourceKey, Tap, Track},
    mixer_edit::{CreatedId, IdRef, MixerEdit as Op},
    session::Session,
};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Instant,
};

#[test]
fn routed_state_keeps_source_namespaces_and_expands_master_defaults() {
    let mut project = Project::new();
    for id in [7, 8] {
        project.channels.push(
            serde_json::from_value(serde_json::json!({
                "id": id, "name": "Synth", "color": 0, "instrument": "synth"
            }))
            .unwrap(),
        );
    }
    for id in [7, 9] {
        project
            .arrangement
            .tracks
            .push(grooviq_project::PlaylistTrack {
                id,
                name: "Playlist".into(),
                color: 0,
                mute: false,
            });
    }
    project.mixer = Mixer {
        mode: Mode::Routed,
        tracks: vec![
            Track::master(),
            Track {
                id: 1,
                name: "Bus".into(),
                output: Some(0),
                level: Level::Db(-6.0),
                pan: -1.0,
                ..Track::master()
            },
        ],
        sources: vec![Assignment {
            source: SourceKey::Channel(7),
            destination: 1,
        }],
        sends: vec![
            Send {
                id: 1,
                from: 1,
                to: 0,
                tap: Tap::Pre,
                gain: 0.5,
            },
            Send {
                id: 2,
                from: 1,
                to: 0,
                tap: Tap::Post,
                gain: 0.25,
            },
        ],
        next_track_id: 2,
        next_send_id: 3,
        ..Mixer::default()
    };
    let state = engine_state(&project, &HashMap::new()).unwrap();
    let live::MixSetup::Controlled { mix, .. } = state.mix else {
        panic!("routed input rendered in LegacyDirect");
    };
    let routes: HashMap<_, _> = mix
        .mixer
        .sources
        .iter()
        .map(|s| (s.id, s.destination))
        .collect();
    assert_eq!(routes[&live::SourceId::Channel(7)], live::MixerTrackId(1));
    assert_eq!(routes[&live::SourceId::Channel(8)], live::MASTER);
    assert_eq!(routes[&live::SourceId::AudioTrack(7)], live::MASTER);
    assert_eq!(routes[&live::SourceId::AudioTrack(9)], live::MASTER);
    let fader = mix.gains.iter().find(|g| g.track.0 == 1).unwrap();
    assert!((fader.left - 0.708_785_8).abs() < 1e-6);
    assert_eq!(fader.right, 0.0);
    assert_eq!(
        mix.mixer.sends,
        [
            live::Send {
                id: live::SendId(1),
                from: live::MixerTrackId(1),
                to: live::MASTER,
                tap: live::Tap::PreFader,
                gain: 0.5,
            },
            live::Send {
                id: live::SendId(2),
                from: live::MixerTrackId(1),
                to: live::MASTER,
                tap: live::Tap::PostFader,
                gain: 0.25,
            },
        ]
    );

    let note_id = engine::NoteId::live();
    let render = |project: &Project| {
        engine::render_offline_with(
            engine::EngineConfig {
                sample_rate: 48_000.0,
            },
            engine_state(project, &HashMap::new()).unwrap(),
            &[(
                0,
                engine::Command::ChannelNote {
                    channel: engine::ChannelId(7),
                    key: 60,
                    velocity: 0.5,
                    on: true,
                    id: note_id,
                },
            )],
            512,
            64,
        )
    };
    let with_both = render(&project);
    project.mixer.sends.pop();
    let with_pre = render(&project);
    project.mixer.sends.clear();
    let dry = render(&project);
    let pre = with_pre.as_chunks::<2>().0;
    let both = with_both.as_chunks::<2>().0;
    assert!(pre.iter().any(|f| f[1].abs() > 0.001));
    assert!(dry.as_chunks::<2>().0.iter().all(|f| f[1] == 0.0));
    assert!(
        both.iter()
            .zip(pre)
            .any(|(both, pre)| (both[0] - pre[0]).abs() > 0.001)
    );
    assert!(both.iter().zip(pre).all(|(both, pre)| both[1] == pre[1]));
}

#[test]
fn one_slot_publishes_new_playlist_source_with_its_mixer_route() {
    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut session = Session::new(c.clone());
    let mut loaded = audio_fixture(false);
    loaded.project.mixer.mode = Mode::Routed;
    loaded.project.mixer.tracks[0].level = Level::Db(-3.0);
    let decoded = grooviq_project::decode_samples(&loaded);
    session
        .open("routed.grooviq".as_ref(), loaded, decoded)
        .unwrap();
    processor.process(&mut [0.0; 128], 2);

    let stamp = session.arrangement_view();
    let edit = |s: &mut Session| {
        s.edit_arrangement(
            stamp.generation,
            stamp.revision,
            vec![
                ArrangementEdit::CreateTrack {
                    name: "Audio".into(),
                    color: 0,
                },
                ArrangementEdit::CreateClipOnCreatedTrack {
                    track_operation: 0,
                    name: "Recording".into(),
                    start_tick: 0,
                    muted: false,
                    content: audio_content(),
                },
            ],
            Instant::now(),
        )
    };
    let mut fill = 0;
    while c.lock().unwrap().send(engine::Command::Stop).is_ok() {
        fill += 1;
    }
    let before = (
        session.project().clone(),
        session.view(),
        session.history_usage(),
        c.lock().unwrap().state().clone(),
    );
    assert!(edit(&mut session).is_err());
    assert_eq!(session.project(), &before.0);
    assert_eq!(session.view(), before.1);
    assert_eq!(session.history_usage(), before.2);
    assert_eq!(c.lock().unwrap().state(), &before.3);

    processor.process(&mut [0.0; 128], 2);
    for _ in 0..fill - 1 {
        c.lock().unwrap().send(engine::Command::Stop).unwrap();
    }
    let ids = edit(&mut session).unwrap().created_ids;
    let [track, clip] = ids[..] else {
        panic!("expected a track and a clip")
    };
    let mut ctl = c.lock().unwrap();
    assert!(ctl.send(engine::Command::Stop).is_err());
    let live::MixSetup::Controlled { mix, .. } = &ctl.state().mix else {
        panic!("dry mix")
    };
    assert!(mix.mixer.sources.contains(&live::Source {
        id: live::SourceId::AudioTrack(track.into()),
        destination: live::MASTER,
    }));
    assert_eq!(ctl.state().song.audio.tracks(), vec![(clip, track.into())]);
    assert_eq!(session.history_usage().0, 1);
}

#[test]
fn mixer_admission_keeps_ids_and_shared_history_on_refusal_and_undo() {
    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut session = Session::new(c.clone());
    session.add_synth_channel("Init", Instant::now()).unwrap();
    let channel = session.project().channels[0].id;
    processor.process(&mut [0.0; 128], 2);
    let mix_revision = c.lock().unwrap().mix_revision();
    let start = session.mixer_view();
    let start_view = session.view();
    let start_history = session.history_usage();
    let create = || {
        vec![
            Op::CreateTrack {
                name: "Bus".into(),
                output: IdRef::Id(0),
            },
            Op::SetFader {
                track: IdRef::Created(0),
                level: Level::Silence,
                pan: 0.0,
            },
        ]
    };
    let now = Instant::now();
    while c.lock().unwrap().send(engine::Command::Stop).is_ok() {}
    assert!(
        session
            .edit_mixer(start.generation, start.revision, create(), now)
            .is_err()
    );
    assert_eq!(session.mixer_view(), start);
    assert_eq!(session.history_usage(), start_history);
    assert_eq!(session.view(), start_view);
    assert_eq!(c.lock().unwrap().mix_revision(), mix_revision);
    processor.process(&mut [0.0; 128], 2);

    let first = session
        .edit_mixer(start.generation, start.revision, create(), now)
        .unwrap();
    assert_eq!(first.created_ids, vec![(0, CreatedId::Track(2))]);
    assert!(
        session
            .edit_mixer(start.generation, start.revision, create(), now)
            .is_err()
    );
    let arrangement = session
        .edit_arrangement(
            first.state.generation,
            first.state.revision,
            vec![ArrangementEdit::CreateTrack {
                name: "Playlist".into(),
                color: 0,
            }],
            now,
        )
        .unwrap();
    assert_eq!(arrangement.state, session.arrangement_version());
    assert_eq!(session.project().arrangement.tracks.len(), 1);
    session
        .apply(
            grooviq_project::session::Edit::ToggleStep { channel, step: 0 },
            now,
        )
        .unwrap();
    assert_eq!(session.project().patterns[0].notes.len(), 1);
    assert!(matches!(
        history(&mut session, true),
        grooviq_project::arrangement_edit::HistoryEffect::Notes { .. }
    ));
    assert!(session.project().patterns[0].notes.is_empty());
    assert_eq!(session.project().arrangement.tracks.len(), 1);
    history(&mut session, true);
    assert!(session.project().arrangement.tracks.is_empty());
    assert_eq!(session.mixer_view().mixer.tracks.len(), 3);

    let stamp = session.mixer_view();
    while c.lock().unwrap().send(engine::Command::Stop).is_ok() {}
    assert!(
        session
            .step_project_history(stamp.generation, stamp.revision, true, now)
            .is_err()
    );
    assert_eq!(session.mixer_view(), stamp);
    processor.process(&mut [0.0; 128], 2);
    session
        .step_project_history(stamp.generation, stamp.revision, true, now)
        .unwrap();
    assert_eq!(session.mixer_view().mixer.tracks, start.mixer.tracks);
    assert_eq!(session.mixer_view().mixer.sources, start.mixer.sources);
    let stamp = session.mixer_view();
    assert_eq!(stamp.mixer.next_track_id, 3);
    let branch = session
        .edit_mixer(stamp.generation, stamp.revision, create(), now)
        .unwrap();
    assert_eq!(branch.created_ids, vec![(0, CreatedId::Track(3))]);
}

const FRAMES: usize = 1024;

fn pcm_sample(frame: usize) -> i16 {
    (frame as i32 * 97 % 12001 - 6000) as i16
}

fn audio_content() -> ClipContent {
    ClipContent::Audio {
        asset: 4,
        source_start: 0,
        source_end: FRAMES as u64,
        gain: 1.0,
        reverse: false,
        fade_in: 0,
        fade_out: 0,
    }
}

fn audio_fixture(with_clip: bool) -> Loaded {
    let mut bytes = Vec::new();
    let payload = (FRAMES * 2) as u32;
    bytes.extend(b"RIFF");
    bytes.extend((36 + payload).to_le_bytes());
    bytes.extend(b"WAVEfmt ");
    bytes.extend(16_u32.to_le_bytes());
    bytes.extend(1_u16.to_le_bytes());
    bytes.extend(1_u16.to_le_bytes());
    bytes.extend(48_000_u32.to_le_bytes());
    bytes.extend(96_000_u32.to_le_bytes());
    bytes.extend(2_u16.to_le_bytes());
    bytes.extend(16_u16.to_le_bytes());
    bytes.extend(b"data");
    bytes.extend(payload.to_le_bytes());
    for frame in 0..FRAMES {
        bytes.extend(pcm_sample(frame).to_le_bytes());
    }
    let mut project = Project::new();
    project.play_mode = PlayMode::Song;
    project.bpm = 120.0;
    project.next_id = 6;
    for id in [2, 3] {
        project.arrangement.tracks.push(PlaylistTrack {
            id,
            name: format!("Track {id}"),
            color: 0,
            mute: false,
        });
    }
    project.arrangement.audio_assets.push(AudioAsset {
        id: 4,
        sample: SampleRef {
            path: "generated.wav".into(),
            file: None,
        },
        source_rate: 48_000,
        source_frames: FRAMES as u64,
        original_tempo: None,
        original_key: None,
    });
    if with_clip {
        project.arrangement.clips.push(Clip {
            id: 5,
            track: 2,
            name: "Generated".into(),
            start_tick: 0,
            muted: false,
            content: audio_content(),
        });
    }
    let samples = HashMap::from([(
        4,
        SampleFile {
            name: "generated.wav".into(),
            bytes: Arc::new(bytes),
        },
    )]);
    Loaded {
        project,
        samples,
        warnings: Vec::new(),
    }
}

fn sound(session: &Session) -> Vec<f32> {
    engine::render_offline_with(
        engine::EngineConfig {
            sample_rate: 48_000.0,
        },
        session.checked_export_state().unwrap(),
        &[(0, engine::Command::Play)],
        FRAMES,
        64,
    )
}

fn mixer(session: &mut Session, ops: Vec<Op>) -> grooviq_project::mixer_edit::MixerAck {
    let v = session.mixer_view();
    session
        .edit_mixer(v.generation, v.revision, ops, Instant::now())
        .unwrap()
}

fn arrangement(
    session: &mut Session,
    ops: Vec<ArrangementEdit>,
) -> grooviq_project::arrangement_edit::ArrangementAck {
    let v = session.arrangement_view();
    session
        .edit_arrangement(v.generation, v.revision, ops, Instant::now())
        .unwrap()
}

fn history(session: &mut Session, undo: bool) -> grooviq_project::arrangement_edit::HistoryEffect {
    let v = session.arrangement_view();
    session
        .step_project_history(v.generation, v.revision, undo, Instant::now())
        .unwrap()
        .effect
}

fn project_at_channel_capacity() -> Project {
    let mut project = Project::new();
    let cap = engine::MAX_CHANNELS;
    for id in 1..=cap as u32 {
        project.channels.push(
            serde_json::from_value(serde_json::json!({
                "id": id, "name": format!("Loaded {id}"), "color": 0, "instrument": "synth"
            }))
            .unwrap(),
        );
    }
    project.next_id = cap as u32 + 1;
    project
}

fn open_direct_synths(session: &mut Session, count: usize) {
    let mut project = project_at_channel_capacity();
    project.channels.truncate(count);
    let loaded = Loaded {
        project,
        samples: HashMap::new(),
        warnings: vec![],
    };
    let decoded = grooviq_project::decode_samples(&loaded);
    session
        .open("legacy.grooviq".as_ref(), loaded, decoded)
        .unwrap();
}

#[test]
fn fresh_instruments_add_one_neutral_strip_and_one_history_step() {
    let now = Instant::now();
    for sampler in [false, true] {
        let config = engine::EngineConfig {
            sample_rate: 48_000.0,
        };
        let (c, mut processor) = engine::engine(config);
        let ctl = Arc::new(Mutex::new(c));
        let mut session = Session::new(ctl.clone());
        let view = if sampler {
            let fixture = audio_fixture(false);
            let decoded = grooviq_project::decode_samples(&fixture);
            session.add_channel(
                "Kick.wav".as_ref(),
                fixture.samples[&4].clone(),
                decoded.samples[&4].clone(),
                now,
            )
        } else {
            session.add_synth_channel("Pluck", now)
        }
        .unwrap();
        let channel = &view.channels[0];
        let id = channel.id;
        assert_eq!(view.mixer_fallback, None);
        assert_eq!(
            (channel.mixer_track, channel.mixer_number),
            (Some(1), Some(1))
        );
        let saved = session.project().mixer.clone();
        assert_eq!(saved.tracks.len(), 2);
        assert_eq!(
            saved.tracks[1],
            Track {
                id: 1,
                output: Some(0),
                auto_channel: Some(id),
                name: channel.name.clone(),
                color: Some(channel.color),
                ..Track::master()
            }
        );
        assert_eq!(saved.destination(SourceKey::Channel(id)), 1);
        assert_eq!(session.history_usage().0, 1);
        let instance = ctl
            .lock()
            .unwrap()
            .channel_instance(engine::ChannelId(id))
            .unwrap();
        session.live_note_on(id, 60, 0.8).unwrap();
        let mut pcm = [0.0; 512];
        processor.process(&mut pcm, 2);
        assert!(pcm.iter().any(|x| x.abs() > 0.0001));
        history(&mut session, true);
        assert!(session.project().channels.is_empty());
        assert!(session.project().mixer.is_identity());
        assert_eq!(session.project().mixer.next_track_id, 2);
        assert!(!session.view().project_can_undo);
        // Redo before the old voice has even started fading.
        history(&mut session, false);
        assert_eq!(session.project().mixer, saved);
        assert_ne!(
            ctl.lock()
                .unwrap()
                .channel_instance(engine::ChannelId(id))
                .unwrap(),
            instance
        );
        processor.process(&mut pcm, 2);
        assert!(pcm[..128].iter().any(|x| x.abs() > 0.0001));
        assert!(pcm[480..].iter().all(|x| *x == 0.0));

        session
            .apply(
                grooviq_project::session::Edit::ToggleStep {
                    channel: id,
                    step: 0,
                },
                now,
            )
            .unwrap();
        let mut state = session.checked_export_state().unwrap();
        let routed = sound(&session);
        state.mix = live::MixSetup::LegacyDirect;
        let direct =
            engine::render_offline_with(config, state, &[(0, engine::Command::Play)], FRAMES, 64);
        assert!(routed.iter().any(|&v| v != 0.0));
        assert!(
            routed
                .iter()
                .zip(&direct)
                .all(|(a, b)| a.to_bits() == b.to_bits())
        );
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Strip.grooviq");
        session.save(Some(&path), dir.path()).unwrap();
        let loaded = grooviq_project::load(&path).unwrap();
        let decoded = grooviq_project::decode_samples(&loaded);
        session.open(&path, loaded, decoded).unwrap();
        assert_eq!(session.project().mixer, saved);
        assert_eq!(sound(&session), routed);
    }
}

#[test]
fn auto_strip_keeps_real_meter_taps_and_the_old_instances_fade() {
    use grooviq_project::session::Edit;
    let (c, mut p) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let ctl = Arc::new(Mutex::new(c));
    let mut s = Session::new(ctl.clone());
    let now = Instant::now();
    let id = s.add_synth_channel("Init", now).unwrap().channels[0].id;
    s.add_synth_channel("Pluck", now).unwrap();
    s.live_note_on(id, 60, 1.0).unwrap();
    p.process(&mut [0.0; 1024], 2);
    let ids = [live::MixerTrackId(1), live::MixerTrackId(2)];
    ctl.lock().unwrap().mixer_meter(&ids);
    let mut block = [0.0; 128];
    p.process(&mut block, 2);
    let meter = ctl.lock().unwrap().mixer_meter(&ids).unwrap();
    let mut peaks = [0.0f32; 2];
    for (i, sample) in block.into_iter().enumerate() {
        peaks[i % 2] = peaks[i % 2].max(sample.abs());
    }
    assert!(peaks[0] > 0.0);
    assert_eq!(meter.tracks[0].peak, peaks);
    assert_eq!(meter.tracks[1].peak, [0.0; 2]);
    let before = s.project().mixer.clone();
    s.apply(Edit::RemoveChannel { channel: id }, now).unwrap();
    assert_eq!(s.project().mixer.tracks.len(), 2);
    let survivor = &s.view().channels[0];
    assert_eq!(
        (survivor.mixer_track, survivor.mixer_number),
        (Some(2), Some(1))
    );
    p.process(&mut block, 2);
    assert!(block.iter().any(|v| v.abs() > 0.0001));
    history(&mut s, true);
    assert_eq!(s.project().mixer, before);
    history(&mut s, false);
    p.process(&mut [0.0; 1024], 2);
    p.process(&mut block, 2);
    assert_eq!(block, [0.0; 128]);
}

#[test]
fn auto_strip_follows_its_owner_until_renamed_and_shared_strips_survive() {
    use grooviq_project::session::Edit;
    let (c, _p) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut s = Session::new(Arc::new(Mutex::new(c)));
    let now = Instant::now();
    let id = s.add_synth_channel("Init", now).unwrap().channels[0].id;
    let mut project = s.project().clone();
    project.channels[0].name = "Bass".into();
    project.channels[0].color = 4;
    let loaded = Loaded {
        project,
        samples: HashMap::new(),
        warnings: vec![],
    };
    let decoded = grooviq_project::decode_samples(&loaded);
    s.open("renamed.grooviq".as_ref(), loaded, decoded).unwrap();
    let followed = s.mixer_view().mixer.tracks[1].clone();
    assert_eq!((followed.name.as_str(), followed.color), ("Bass", Some(4)));
    mixer(
        &mut s,
        vec![Op::RenameTrack {
            track: IdRef::Id(1),
            name: "Bus".into(),
        }],
    );
    let bus = s.mixer_view().mixer.tracks[1].clone();
    assert_eq!(
        (bus.name.as_str(), bus.color, bus.auto_channel),
        ("Bus", Some(4), None)
    );
    history(&mut s, true);
    assert_eq!(s.mixer_view().mixer.tracks[1], followed);
    let (g, r) = s.mixer_stamp();
    let (copy, view) = s.duplicate_instrument(g, r, id, now).unwrap();
    assert_eq!(view.channels[1].mixer_track, Some(1));
    assert_eq!(s.project().mixer.tracks.len(), 2);
    let before = s.project().mixer.clone();
    s.apply(Edit::RemoveChannel { channel: id }, now).unwrap();
    assert_eq!(s.project().mixer.destination(SourceKey::Channel(copy)), 1);
    assert_eq!(
        s.project().mixer.tracks[1],
        Track {
            auto_channel: None,
            ..followed
        }
    );
    history(&mut s, true);
    assert_eq!(s.project().mixer, before);
}

#[test]
fn auto_strip_preserves_user_processing_when_its_owner_goes() {
    for op in [
        Op::SetFader {
            track: IdRef::Id(1),
            level: Level::Db(-3.0),
            pan: 0.0,
        },
        Op::SetFader {
            track: IdRef::Id(1),
            level: Level::Db(0.0),
            pan: 0.25,
        },
        Op::AddInsert {
            track: IdRef::Id(1),
            index: 0,
            device: "utility".into(),
            params: grooviq_dsp::utility::SPEC
                .iter()
                .map(|&(_, _, v)| v)
                .collect(),
            preset: None,
        },
        Op::SetTrackMute {
            track: IdRef::Id(1),
            mute: true,
        },
    ] {
        let (c, _p) = engine::engine(engine::EngineConfig {
            sample_rate: 48_000.0,
        });
        let mut s = Session::new(Arc::new(Mutex::new(c)));
        let now = Instant::now();
        let id = s.add_synth_channel("Init", now).unwrap().channels[0].id;
        mixer(&mut s, vec![op]);
        let before = s.project().mixer.clone();
        s.apply(
            grooviq_project::session::Edit::RemoveChannel { channel: id },
            now,
        )
        .unwrap();
        let mut kept = before.tracks[1].clone();
        kept.auto_channel = None;
        assert_eq!(s.project().mixer.tracks[1], kept);
        history(&mut s, true);
        assert_eq!(s.project().mixer, before);
    }
}

#[test]
fn exhausted_strip_ids_leave_a_legacy_route_and_its_audio_intact() {
    let mut project = project_at_channel_capacity();
    project.channels.truncate(1);
    project.mixer.next_track_id = u32::MAX;
    let loaded = Loaded {
        project,
        samples: HashMap::new(),
        warnings: vec![],
    };
    let decoded = grooviq_project::decode_samples(&loaded);
    let (c, _p) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut s = Session::new(Arc::new(Mutex::new(c)));
    s.open("legacy.grooviq".as_ref(), loaded, decoded).unwrap();
    let now = Instant::now();
    s.apply(
        grooviq_project::session::Edit::ToggleStep {
            channel: 1,
            step: 0,
        },
        now,
    )
    .unwrap();
    let before = sound(&s);
    assert!(before.iter().any(|&v| v != 0.0));
    let view = s.add_synth_channel("Init", now).unwrap();
    assert_eq!(view.channels.len(), 2);
    assert_eq!(view.mixer_fallback, Some(view.channels[1].id));
    assert_eq!(s.view().mixer_fallback, None);
    assert!(
        view.channels
            .iter()
            .all(|c| c.mixer_track.is_none() && c.mixer_number.is_none())
    );
    assert!(s.project().mixer.is_identity());
    assert_eq!(s.project().mixer.next_track_id, u32::MAX);
    assert_eq!(sound(&s), before);
    history(&mut s, true);
    assert_eq!(s.project().channels.len(), 1);
    history(&mut s, false);
    assert_eq!(sound(&s), before);
}

fn instrument_add_history_at_channel_capacity(add_sampler: bool) {
    use grooviq_project::{arrangement_edit::HistoryEffect, session::Edit};

    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(c)));
    let now = Instant::now();
    let cap = engine::MAX_CHANNELS;
    let loaded = Loaded {
        project: project_at_channel_capacity(),
        samples: HashMap::new(),
        warnings: Vec::new(),
    };
    let decoded = grooviq_project::decode_samples(&loaded);
    session
        .open("generated.grooviq".as_ref(), loaded, decoded)
        .unwrap();
    let mut drain = || processor.process(&mut [0.0; 1024], 2);
    drain();
    session
        .apply(Edit::SetTimeSignature { beats: 7, unit: 8 }, now)
        .unwrap();
    drain();
    let original = session.project().channels.clone();
    let removed = original[19].id;
    session
        .apply(Edit::RemoveChannel { channel: removed }, now)
        .unwrap();
    drain();
    let sample_fixture = audio_fixture(false);
    let decoded = grooviq_project::decode_samples(&sample_fixture);
    let add = |session: &mut Session| {
        if add_sampler {
            session.add_channel(
                "generated.wav".as_ref(),
                sample_fixture.samples[&4].clone(),
                decoded.samples[&4].clone(),
                now,
            )
        } else {
            session.add_synth_channel("Init", now)
        }
    };
    add(&mut session).unwrap();
    drain();
    let replacement = session.project().channels.last().unwrap().id;
    assert_eq!(replacement, cap as u32 + 1);
    let before_mix = session.project().channels.clone();
    session
        .apply(
            Edit::SetChannelMix {
                channel: replacement,
                volume: 0.4,
                pan: -0.5,
                mute: false,
                solo: false,
            },
            now,
        )
        .unwrap();
    drain();
    let full_with_replacement = session.project().channels.clone();
    history(&mut session, true);
    drain();
    assert_eq!(session.project().channels, before_mix);

    assert!(matches!(
        history(&mut session, true),
        HistoryEffect::Arrangement
    ));
    drain();
    assert_eq!(session.project().channels.len(), cap - 1);
    assert!(
        session
            .project()
            .channels
            .iter()
            .all(|c| c.id != replacement && c.id != removed)
    );
    assert!(matches!(
        history(&mut session, true),
        HistoryEffect::Arrangement
    ));
    drain();
    assert_eq!(session.project().channels, original);
    let before_refusal = session.project().clone();
    let before_view = session.view();
    assert!(matches!(
        add(&mut session),
        Err(grooviq_project::session::SessionError::TooManyChannels)
    ));
    assert_eq!(session.project(), &before_refusal);
    assert_eq!(session.view(), before_view);

    assert!(matches!(
        history(&mut session, true),
        HistoryEffect::Arrangement
    ));
    assert_eq!(session.project().time_signature.beats, 4);
    assert!(matches!(
        history(&mut session, false),
        HistoryEffect::Arrangement
    ));
    assert_eq!(session.project().time_signature.beats, 7);
    drain();

    assert!(matches!(
        history(&mut session, false),
        HistoryEffect::Arrangement
    ));
    drain();
    assert_eq!(session.project().channels.len(), cap - 1);
    assert!(matches!(
        history(&mut session, false),
        HistoryEffect::Arrangement
    ));
    assert_eq!(session.project().channels, before_mix);
    history(&mut session, false);
    assert_eq!(session.project().channels, full_with_replacement);
    assert_eq!(session.project().next_id, replacement + 1);
    if add_sampler {
        assert!(Arc::ptr_eq(
            &session.sample(replacement).unwrap(),
            &decoded.samples[&4]
        ));
    }
}

#[test]
fn sampler_add_at_channel_capacity_undoes_before_the_removal() {
    instrument_add_history_at_channel_capacity(true);
}

#[test]
fn synth_add_at_channel_capacity_undoes_before_the_removal() {
    instrument_add_history_at_channel_capacity(false);
}

#[test]
fn instrument_add_at_capacity_round_trips_automation_through_pattern_history() {
    use grooviq_project::{
        AutomationPoint, AutomationTarget, Pattern, SegmentMode, pattern_edit::PatternEdit,
        session::Edit,
    };

    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(c)));
    let now = Instant::now();
    let mut project = project_at_channel_capacity();
    let spare = project.take_id().unwrap();
    project.patterns.push(Pattern::new(spare, "Spare"));
    let original = project.channels.clone();
    session
        .open(
            "full.grooviq".as_ref(),
            Loaded {
                project,
                samples: HashMap::new(),
                warnings: Vec::new(),
            },
            Default::default(),
        )
        .unwrap();
    let mut drain = || processor.process(&mut [0.0; 1024], 2);
    drain();

    session
        .apply(
            Edit::RemoveChannel {
                channel: original[19].id,
            },
            now,
        )
        .unwrap();
    drain();
    session.add_synth_channel("Init", now).unwrap();
    drain();
    let added = session.project().channels.last().unwrap().id;
    let track = arrangement(
        &mut session,
        vec![ArrangementEdit::CreateTrack {
            name: "Automation".into(),
            color: 2,
        }],
    )
    .created_ids[0];
    let points = vec![AutomationPoint {
        tick: 40,
        value: -0.5,
        mode: SegmentMode::Hold,
    }]
    .into();
    arrangement(
        &mut session,
        vec![ArrangementEdit::CreateClip {
            track,
            name: "Moving pan".into(),
            start_tick: 240,
            muted: false,
            content: ClipContent::Automation {
                target: AutomationTarget::ChannelPan { channel: added },
                priority: 0,
                offset_tick: 20,
                length_ticks: 240,
                points,
            },
        }],
    );
    let pattern_clip = arrangement(
        &mut session,
        vec![ArrangementEdit::CreateClip {
            track,
            name: "Temporary pattern".into(),
            start_tick: 0,
            muted: false,
            content: ClipContent::Pattern {
                pattern: spare,
                offset_tick: 0,
                length_ticks: 960,
            },
        }],
    )
    .created_ids[0];
    arrangement(
        &mut session,
        vec![ArrangementEdit::DeleteClip { clip: pattern_clip }],
    );
    let patterns = session.patterns();
    session
        .edit_patterns(
            patterns.generation,
            patterns.revision,
            PatternEdit::Delete { pattern: spare },
            now,
        )
        .unwrap();
    drain();
    let authored = session.project().clone();
    assert_eq!(authored.arrangement.clips.len(), 1);
    assert_eq!(session.history_usage().0, 7);
    assert!(
        session
            .apply(Edit::RemoveChannel { channel: added }, now)
            .is_err()
    );

    history(&mut session, true); // Restore spare pattern.
    assert!(session.project().patterns.iter().any(|p| p.id == spare));
    history(&mut session, true); // Restore temporary clip.
    assert_eq!(session.project().arrangement.clips.len(), 2);
    history(&mut session, true);
    assert_eq!(
        session.project().arrangement.clips,
        authored.arrangement.clips
    );
    history(&mut session, true);
    assert!(session.project().arrangement.clips.is_empty());
    assert_eq!(
        session.project().arrangement.tracks,
        authored.arrangement.tracks
    );
    history(&mut session, true);
    history(&mut session, true);
    drain();
    assert_eq!(session.project().channels.len(), original.len() - 1);
    history(&mut session, true);
    drain();
    assert_eq!(session.project().channels, original);
    for _ in 0..7 {
        history(&mut session, false);
        drain();
    }
    assert_eq!(session.project(), &authored);
    let points = |clip: &Clip| match &clip.content {
        ClipContent::Automation { points, .. } => points.clone(),
        _ => panic!("expected authored automation"),
    };
    assert!(
        points(&session.project().arrangement.clips[0])
            .shares_allocation(&points(&authored.arrangement.clips[0]))
    );
}

#[test]
fn evicting_undone_instrument_add_discards_dependent_inactive_note_redo() {
    use grooviq_project::{
        HistoryLimits, arrangement_edit::HistoryEffect, pattern_edit::PatternEdit, session::Edit,
    };

    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(c)));
    let now = Instant::now();
    let mut project = Project::new();
    let other = project.take_id().unwrap();
    project
        .patterns
        .push(grooviq_project::Pattern::new(other, "Other"));
    session
        .open(
            "patterns.grooviq".as_ref(),
            Loaded {
                project,
                samples: HashMap::new(),
                warnings: Vec::new(),
            },
            Default::default(),
        )
        .unwrap();
    let mut drain = || processor.process(&mut [0.0; 1024], 2);
    drain();
    let select = |session: &mut Session, pattern| {
        let view = session.patterns();
        session
            .edit_patterns(
                view.generation,
                view.revision,
                PatternEdit::Select { pattern },
                now,
            )
            .unwrap();
    };
    session.add_synth_channel("Init", now).unwrap();
    session.add_synth_channel("Reese", now).unwrap();
    let channel = session.project().channels[1].id;
    select(&mut session, other);
    session
        .apply(Edit::ToggleStep { channel, step: 0 }, now)
        .unwrap();
    select(&mut session, 0);
    drain();

    assert!(
        matches!(history(&mut session, true), HistoryEffect::Notes { pattern } if pattern == other)
    );
    history(&mut session, true);
    drain();
    assert!(session.view().project_can_redo);
    session.set_history_limits(HistoryLimits {
        bytes: session.history_usage().2,
        ..HistoryLimits::default()
    });
    history(&mut session, true);
    drain();
    assert!(session.project().channels.is_empty());
    assert_eq!(session.history_usage().0, 1);
    assert!(matches!(
        history(&mut session, false),
        HistoryEffect::Arrangement
    ));
    assert_eq!(session.project().channels.len(), 1);
    assert!(!session.view().project_can_redo);
    assert!(matches!(history(&mut session, false), HistoryEffect::Empty));
}

#[test]
fn step_edit_expires_trim_redo_for_an_undone_instrument_add() {
    note_branch_expires_added_instrument_trim(false);
}

#[test]
fn recording_expires_trim_redo_for_an_undone_instrument_add() {
    note_branch_expires_added_instrument_trim(true);
}

fn note_branch_expires_added_instrument_trim(record: bool) {
    use grooviq_project::{arrangement_edit::HistoryEffect, session::Edit};

    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let controller = Arc::new(Mutex::new(c));
    let mut session = Session::new(controller.clone());
    let now = Instant::now();
    session.add_synth_channel("Init", now).unwrap();
    let kept = session.project().channels[0].id;
    let fixture = audio_fixture(false);
    let decoded = grooviq_project::decode_samples(&fixture);
    session
        .add_channel(
            "generated.wav".as_ref(),
            fixture.samples[&4].clone(),
            decoded.samples[&4].clone(),
            now,
        )
        .unwrap();
    let sample = session.project().channels[1].id;
    session
        .apply(
            Edit::SetSamplerParam {
                channel: sample,
                param: "start".into(),
                value: 0.25,
            },
            now,
        )
        .unwrap();
    let trim = session.sampler_trim_view(sample).unwrap();
    assert!(
        session
            .sampler_trim_reset(sample, &trim.stamp, now)
            .unwrap()
            .changed
    );
    let mut drain = || processor.process(&mut [0.0; 1024], 2);
    drain();
    assert!(
        matches!(history(&mut session, true), HistoryEffect::SamplerTrim { channel } if channel == sample)
    );
    history(&mut session, true);
    assert!(!session.project().channels[1].sampler.contains_key("start"));
    history(&mut session, true);
    drain();
    assert_eq!(session.project().channels.len(), 1);
    assert!(session.view().project_can_redo);

    if record {
        let mark = controller.lock().unwrap().record_mark();
        let id = engine::NoteId::live();
        let note = |on, tick: u32| engine::RecordEvent::Note {
            channel: engine::ChannelId(kept),
            key: 60,
            velocity: 0.8,
            on,
            tick: u64::from(tick),
            position: tick,
            take: 1,
            id,
        };
        let result = session.collect_recorded(
            &[
                engine::RecordEvent::Mark { id: mark },
                note(true, 0),
                note(false, 240),
            ],
            now,
        );
        assert!(result.revision.is_some());
    } else {
        session
            .apply(
                Edit::ToggleStep {
                    channel: kept,
                    step: 0,
                },
                now,
            )
            .unwrap();
    }
    assert_eq!(session.project().patterns[0].notes.len(), 1);
    assert!(!session.view().project_can_redo);
    let before = session.project().clone();
    assert!(matches!(history(&mut session, false), HistoryEffect::Empty));
    assert_eq!(session.project(), &before);
}

#[test]
fn instrument_add_refusals_leave_the_saved_state_and_redo_intact() {
    use grooviq_project::{HistoryLimits, session::Edit};

    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let controller = Arc::new(Mutex::new(c));
    let mut session = Session::new(controller.clone());
    let now = Instant::now();
    session
        .apply(Edit::SetTimeSignature { beats: 7, unit: 8 }, now)
        .unwrap();
    history(&mut session, true);
    let directory = tempfile::tempdir().unwrap();
    session
        .save(
            Some(&directory.path().join("before-add.grooviq")),
            directory.path(),
        )
        .unwrap();
    processor.process(&mut [0.0; 128], 2);

    let fixture = audio_fixture(false);
    let decoded = grooviq_project::decode_samples(&fixture);
    let add_sample = |session: &mut Session| {
        session.add_channel(
            "generated.wav".as_ref(),
            fixture.samples[&4].clone(),
            decoded.samples[&4].clone(),
            now,
        )
    };
    let before = (
        session.project().clone(),
        session.view(),
        session.mixer_view(),
        session.history_usage(),
    );
    assert!(before.1.project_can_redo && !before.1.dirty);
    let assert_unchanged = |session: &Session| {
        assert_eq!(session.project(), &before.0);
        assert_eq!(session.view(), before.1);
        assert_eq!(session.mixer_view(), before.2);
        assert_eq!(session.history_usage(), before.3);
        assert!(session.sample(before.0.next_id).is_none());
        assert!(!session.autosave_due(now + grooviq_project::session::AUTOSAVE_PERIOD));
    };

    while controller
        .lock()
        .unwrap()
        .send(engine::Command::Stop)
        .is_ok()
    {}
    assert!(matches!(
        session.add_synth_channel("Init", now),
        Err(grooviq_project::session::SessionError::Engine(_))
    ));
    assert_unchanged(&session);
    processor.process(&mut [0.0; 128], 2);

    session.set_history_limits(HistoryLimits {
        steps: 0,
        ..Default::default()
    });
    assert!(
        add_sample(&mut session)
            .unwrap_err()
            .to_string()
            .contains("History step budget")
    );
    assert_unchanged(&session);
    session.set_history_limits(HistoryLimits::default());

    let budget = session.media_budget();
    let reservation = budget
        .reserve(engine::media_budget::MEDIA_BYTES - budget.used())
        .unwrap();
    assert!(
        add_sample(&mut session)
            .unwrap_err()
            .to_string()
            .contains("Retained media")
    );
    assert_unchanged(&session);
    drop(reservation);

    add_sample(&mut session).unwrap();
    assert!(session.view().dirty);
    assert!(!session.view().project_can_redo);
    assert!(session.autosave_due(now + grooviq_project::session::AUTOSAVE_PERIOD));
    assert_eq!(session.project().channels[0].id, before.0.next_id);
}

#[test]
fn instrument_add_redo_restores_shared_audio_and_authored_pattern_notes() {
    use grooviq_project::{
        arrangement_edit::HistoryEffect, pattern_edit::PatternEdit, session::Edit,
    };

    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(c)));
    let now = Instant::now();
    let mut fixture = audio_fixture(false);
    let decoded = grooviq_project::decode_samples(&fixture);
    let file = fixture.samples.remove(&4).unwrap();
    let sample = &decoded.samples[&4];
    for path in ["first.wav", "second.wav"] {
        session
            .add_channel(path.as_ref(), file.clone(), sample.clone(), now)
            .unwrap();
    }
    let [first, second] = [
        session.project().channels[0].id,
        session.project().channels[1].id,
    ];
    session
        .apply(
            Edit::ToggleStep {
                channel: second,
                step: 0,
            },
            now,
        )
        .unwrap();
    let selected = session.patterns();
    let duplicated = session
        .edit_patterns(
            selected.generation,
            selected.revision,
            PatternEdit::Duplicate {
                pattern: selected.selected,
            },
            now,
        )
        .unwrap();
    let duplicate = duplicated.patterns[1].id;
    let before_trim = session.project().channels.clone();
    session
        .apply(
            Edit::SetSamplerParam {
                channel: second,
                param: "start".into(),
                value: 0.25,
            },
            now,
        )
        .unwrap();
    let stale = session.sampler_trim_view(second).unwrap().stamp;
    let before = session.project().clone();
    let rendered = sound(&session);
    assert!(rendered.iter().any(|&value| value != 0.0));
    let directory = tempfile::tempdir().unwrap();
    let saved = session
        .save(
            Some(&directory.path().join("shared-audio.grooviq")),
            directory.path(),
        )
        .unwrap();
    let mut drain = || processor.process(&mut [0.0; 1024], 2);
    drain();
    history(&mut session, true);
    assert_eq!(session.project().channels, before_trim);
    history(&mut session, true);
    assert_eq!(session.project().patterns.len(), 1);

    assert!(
        matches!(history(&mut session, true), HistoryEffect::Notes { pattern } if pattern == selected.selected)
    );
    drain();
    assert!(matches!(
        history(&mut session, true),
        HistoryEffect::Arrangement
    ));
    drain();
    assert_eq!(session.project().channels.len(), 1);
    assert!(session.sample(second).is_none());
    assert!(Arc::ptr_eq(&session.sample(first).unwrap(), sample));
    assert_eq!(session.project().patterns.len(), 1);
    assert!(!session.view().can_redo);
    assert!(
        session.view().project_can_redo,
        "the instrument comes back before its notes"
    );
    assert!(session.sampler_trim_reset(second, &stale, now).is_err());
    assert!(session.view().dirty);

    assert!(matches!(
        history(&mut session, false),
        HistoryEffect::Arrangement
    ));
    drain();
    assert_eq!(session.project().channels, before_trim);
    assert!(Arc::ptr_eq(
        &session.sample(first).unwrap(),
        &session.sample(second).unwrap()
    ));
    assert_ne!(session.sampler_trim_view(second).unwrap().stamp, stale);
    assert!(session.sampler_trim_reset(second, &stale, now).is_err());
    assert!(
        matches!(history(&mut session, false), HistoryEffect::Notes { pattern } if pattern == selected.selected)
    );
    drain();
    history(&mut session, false);
    assert_eq!(session.project().patterns[1].id, duplicate);
    assert_eq!(
        session.project().patterns[1].notes,
        before.patterns[1].notes
    );
    assert_eq!(
        session.project().patterns[1].next_note_id,
        before.patterns[1].next_note_id
    );
    assert!(session.project().patterns[1].revision > before.patterns[1].revision);
    history(&mut session, false);
    assert_eq!(session.project().channels, before.channels);
    assert_eq!(session.project().next_id, before.next_id);
    assert!(!session.view().dirty);
    assert_eq!(sound(&session), rendered);

    session.save(None, directory.path()).unwrap();
    let loaded = grooviq_project::load(&saved).unwrap();
    assert_eq!(loaded.samples[&second].bytes, file.bytes);
    let decoded = grooviq_project::decode_samples(&loaded);
    assert!(Arc::ptr_eq(
        &decoded.samples[&first],
        &decoded.samples[&second]
    ));
    session.open(&saved, loaded, decoded).unwrap();
    assert_eq!(sound(&session), rendered);
}

#[test]
fn replacing_instrument_add_redo_releases_retained_media() {
    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let controller = Arc::new(Mutex::new(c));
    let mut session = Session::new(controller.clone());
    let now = Instant::now();
    let mut fixture = audio_fixture(false);
    let mut decoded = grooviq_project::decode_samples(&fixture);
    let file = fixture.samples.remove(&4).unwrap();
    let bytes = Arc::downgrade(&file.bytes);
    let sample = decoded.samples.remove(&4).unwrap();
    let weak_sample = Arc::downgrade(&sample);
    let view = session
        .add_channel("generated.wav".as_ref(), file, sample, now)
        .unwrap();
    let channel = view.channels[0].id;
    processor.process(&mut [0.0; 1024], 2);
    history(&mut session, true);
    processor.process(&mut [0.0; 1024], 2);
    assert!(session.project().channels.is_empty());
    assert!(bytes.upgrade().is_some());
    assert!(weak_sample.upgrade().is_some());
    assert!(session.media_budget().used() > 0);

    let replacement = session.add_synth_channel("Init", now).unwrap();
    assert_eq!(replacement.channels[0].id, channel + 1);
    assert!(!replacement.project_can_redo);
    assert!(bytes.upgrade().is_none());
    processor.process(&mut [0.0; 1024], 2);
    controller.lock().unwrap().check_health();
    assert!(weak_sample.upgrade().is_none());
    assert_eq!(session.media_budget().used(), 0);
}

#[test]
fn mixer_history_budget_refuses_a_large_track_delta_before_engine_admission() {
    let make = || {
        let (c, p) = engine::engine(engine::EngineConfig {
            sample_rate: 48_000.0,
        });
        let c = Arc::new(Mutex::new(c));
        (Session::new(c.clone()), c, p)
    };
    let tracks = |name: &str| {
        (0..12)
            .map(|_| Op::CreateTrack {
                name: name.into(),
                output: IdRef::Id(0),
            })
            .collect()
    };

    // Both gestures retain the same number of tracks and deltas. Only the nested names differ.
    let (mut small, _, _small_processor) = make();
    mixer(&mut small, tracks("Bus"));
    let budget = small.history_usage().2;

    let (mut session, ctl, _processor) = make();
    session.set_history_limits(grooviq_project::HistoryLimits {
        bytes: budget,
        ..Default::default()
    });
    let stamp = session.mixer_view();
    let before = (
        session.project().clone(),
        session.history_usage(),
        session.view(),
    );
    let engine_before = {
        let ctl = ctl.lock().unwrap();
        (ctl.mix_revision(), ctl.state().clone())
    };
    let message = session
        .edit_mixer(
            stamp.generation,
            stamp.revision,
            tracks(&"x".repeat(256)),
            Instant::now(),
        )
        .unwrap_err()
        .to_string();
    assert!(message.contains("history budget"), "{message}");
    {
        let ctl = ctl.lock().unwrap();
        assert_eq!(ctl.mix_revision(), engine_before.0);
        assert_eq!(ctl.state(), &engine_before.1);
    }
    assert_eq!(session.project(), &before.0);
    assert_eq!(session.history_usage(), before.1);
    assert_eq!(session.view(), before.2);
    assert_eq!(session.mixer_view(), stamp);
}

#[test]
fn routed_bus_mix_is_installed_from_save_and_recovery() {
    let (c, _processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let ctl = Arc::new(Mutex::new(c));
    let mut session = Session::new(ctl.clone());
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("routed.grooviq");
    session.add_synth_channel("Init", Instant::now()).unwrap();
    let channel = session.project().channels[0].id;
    mixer(
        &mut session,
        vec![
            Op::CreateTrack {
                name: "Voice".into(),
                output: IdRef::Id(0),
            },
            Op::CreateTrack {
                name: "Return".into(),
                output: IdRef::Id(0),
            },
            Op::Assign {
                source: SourceKey::Channel(channel),
                destination: IdRef::Created(0),
            },
            Op::SetFader {
                track: IdRef::Created(0),
                level: Level::Db(-7.0),
                pan: 0.4,
            },
            Op::CreateSend {
                from: IdRef::Created(0),
                to: IdRef::Created(1),
                tap: Tap::Pre,
                gain: 0.3,
            },
        ],
    );
    let stored_mix = session.project().mixer.clone();
    let live_mix = ctl.lock().unwrap().state().mix.clone();
    assert!(matches!(live_mix, live::MixSetup::Controlled { .. }));

    let job = session.begin_save(Some(&path)).unwrap();
    let result = job.write(&dir.path().join("backups"));
    session.end_save(&job, result).unwrap();
    let loaded = grooviq_project::load(&path).unwrap();
    let decoded = grooviq_project::decode_samples(&loaded);
    assert_eq!(loaded.project.mixer, stored_mix);
    assert_eq!(
        engine_state(&loaded.project, &decoded.samples).unwrap().mix,
        live_mix
    );
    session.new_project().unwrap();
    session.open(&path, loaded, decoded).unwrap();
    assert_eq!(session.project().mixer, stored_mix);
    assert_eq!(ctl.lock().unwrap().state().mix, live_mix);
    assert_eq!(session.export_state().unwrap().mix, live_mix);

    let root = dir.path().join("recovery");
    let (recovery, _) = grooviq_project::recovery::RecoveryDir::start(&root).unwrap();
    recovery
        .write_autosave(session.project(), &job.samples, Some(&path))
        .unwrap();
    drop(recovery);
    let (_recovery, entries) = grooviq_project::recovery::RecoveryDir::start(&root).unwrap();
    let [entry] = entries.as_slice() else {
        panic!("expected one autosave")
    };
    let loaded = grooviq_project::load(&entry.file).unwrap();
    let decoded = grooviq_project::decode_samples(&loaded);
    assert_eq!(loaded.project.mixer, stored_mix);
    session.new_project().unwrap();
    session
        .open_recovered(entry.original.as_deref(), loaded, decoded, Instant::now())
        .unwrap();
    assert_eq!(session.project().mixer, stored_mix);
    assert_eq!(ctl.lock().unwrap().state().mix, live_mix);
    assert_eq!(session.export_state().unwrap().mix, live_mix);
}

#[test]
fn an_audio_track_move_keeps_its_bank_and_follows_the_new_route() {
    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut session = Session::new(c);
    let loaded = audio_fixture(true);
    let decoded = grooviq_project::decode_samples(&loaded);
    session
        .open("initial.grooviq".as_ref(), loaded, decoded)
        .unwrap();
    processor.process(&mut [0.0; 128], 2);
    let take_bus = vec![
        Op::CreateTrack {
            name: "Bus".into(),
            output: IdRef::Id(0),
        },
        Op::Assign {
            source: SourceKey::AudioTrack(3),
            destination: IdRef::Created(0),
        },
        Op::SetFader {
            track: IdRef::Created(0),
            level: Level::Db(-6.0),
            pan: -1.0,
        },
    ];
    let dry = sound(&session);
    mixer(&mut session, take_bus);
    assert_eq!(sound(&session), dry, "track 2 still belongs to master");
    session.play().unwrap();
    let mut prefix = [0.0_f32; 256];
    processor.process(&mut prefix, 2);
    assert_eq!(prefix.as_slice(), &dry[..prefix.len()]);
    let bank = session.checked_export_state().unwrap().song.audio;
    arrangement(
        &mut session,
        vec![ArrangementEdit::Move {
            clip: 5,
            track: 3,
            start_tick: 0,
        }],
    );
    let moved = session.checked_export_state().unwrap().song.audio;
    assert!(bank.shares_bank(&moved));
    assert_eq!(moved.tracks(), vec![(5, 3)]);
    let routed = sound(&session);
    for (frame, samples) in routed.as_chunks::<2>().0.iter().enumerate() {
        let expected = f32::from(pcm_sample(frame)) / 32_768.0 * 0.708_785_8;
        assert!((samples[0] - expected).abs() < 1e-6, "frame {frame}");
        assert_eq!(samples[1], 0.0, "frame {frame}");
    }

    let mut suffix = [0.0_f32; 256];
    processor.process(&mut suffix, 2);
    assert_eq!(
        suffix.as_slice(),
        &routed[prefix.len()..prefix.len() + suffix.len()]
    );

    history(&mut session, true);
    assert_eq!(sound(&session), dry);
    arrangement(
        &mut session,
        vec![ArrangementEdit::DeleteTrack { track: 3 }],
    );
    assert!(session.project().mixer.sources.is_empty());
    history(&mut session, true);
    assert_eq!(
        session
            .project()
            .mixer
            .destination(SourceKey::AudioTrack(3)),
        1
    );
    history(&mut session, false);
    assert!(session.project().mixer.sources.is_empty());
}

#[test]
fn global_undo_restores_the_removed_instrument_and_its_route() {
    use grooviq_project::{arrangement_edit::HistoryEffect, session::Edit};

    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut session = Session::new(c.clone());
    let now = Instant::now();
    session.add_synth_channel("Pluck", now).unwrap();
    session.add_synth_channel("Init", now).unwrap();
    let channel = session.project().channels[0].id;
    let kept = session.project().channels[1].id;
    mixer(
        &mut session,
        vec![
            Op::CreateTrack {
                name: "Instrument bus".into(),
                output: IdRef::Id(0),
            },
            Op::Assign {
                source: SourceKey::Channel(channel),
                destination: IdRef::Created(0),
            },
        ],
    );
    session
        .apply(Edit::ToggleStep { channel, step: 0 }, now)
        .unwrap();
    session
        .apply(
            Edit::ToggleStep {
                channel: kept,
                step: 1,
            },
            now,
        )
        .unwrap();
    let before = session.project().clone();
    let instance = c
        .lock()
        .unwrap()
        .channel_instance(engine::ChannelId(channel))
        .unwrap();
    processor.process(&mut [0.0; 128], 2);

    session.apply(Edit::RemoveChannel { channel }, now).unwrap();
    assert_eq!(session.project().channels, before.channels[1..]);
    assert_eq!(
        session.project().mixer.sources,
        [Assignment {
            source: SourceKey::Channel(kept),
            destination: before.mixer.destination(SourceKey::Channel(kept)),
        }]
    );
    assert!(matches!(
        history(&mut session, true),
        HistoryEffect::Arrangement
    ));
    assert_eq!(session.project().channels, before.channels);
    assert_eq!(session.project().mixer, before.mixer);
    assert_eq!(
        session.project().patterns[0].notes,
        before.patterns[0].notes
    );
    let controller = c.lock().unwrap();
    assert_ne!(
        controller
            .channel_instance(engine::ChannelId(channel))
            .unwrap(),
        instance
    );
    let live::MixSetup::Controlled { mix, .. } = &controller.state().mix else {
        panic!("the restored instrument must reach its routed bus");
    };
    assert!(mix.mixer.sources.iter().any(|source| {
        source.id == live::SourceId::Channel(u64::from(channel))
            && source.destination
                == live::MixerTrackId(u64::from(
                    before.mixer.destination(SourceKey::Channel(channel)),
                ))
    }));
}

#[test]
fn routed_sampler_removal_undo_restores_saved_media_and_trim_history() {
    use grooviq_project::{
        arrangement_edit::HistoryEffect, pattern_edit::PatternEdit, session::Edit,
    };

    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut session = Session::new(c.clone());
    let now = Instant::now();
    let loaded = audio_fixture(false);
    let mut decoded = grooviq_project::decode_samples(&loaded).samples;
    let file = loaded.samples[&4].clone();
    let sample = decoded.remove(&4).unwrap();
    session.add_synth_channel("Init", now).unwrap();
    let selected = session.project().channels[0].id;
    let path = std::path::Path::new("/generated/sample.wav");
    session
        .add_channel(path, file.clone(), sample.clone(), now)
        .unwrap();
    let channel = session.project().channels[1].id;
    let bus = mixer(
        &mut session,
        vec![Op::CreateTrack {
            name: "Sampler bus".into(),
            output: IdRef::Id(0),
        }],
    );
    let CreatedId::Track(bus) = bus.created_ids[0].1 else {
        panic!("expected a bus")
    };
    mixer(
        &mut session,
        vec![Op::Assign {
            source: SourceKey::Channel(channel),
            destination: IdRef::Id(bus),
        }],
    );
    session
        .apply(
            Edit::SetSamplerParam {
                channel,
                param: "start".into(),
                value: 0.25,
            },
            now,
        )
        .unwrap();
    for channel in [selected, channel] {
        session
            .apply(Edit::ToggleStep { channel, step: 0 }, now)
            .unwrap();
    }
    let patterns = session.patterns();
    session
        .edit_patterns(
            patterns.generation,
            patterns.revision,
            PatternEdit::Duplicate {
                pattern: patterns.selected,
            },
            now,
        )
        .unwrap();
    let trim = session.sampler_trim_view(channel).unwrap();
    let trim = session
        .sampler_trim_reset(channel, &trim.stamp, now)
        .unwrap()
        .state;
    let d = tempfile::tempdir().unwrap();
    let saved = d.path().join("sampler.grooviq");
    let backups = d.path().join("backups");
    session.save(Some(&saved), &backups).unwrap();
    let before = session.project().clone();
    let rendered = sound(&session);
    assert!(rendered.iter().any(|&value| value != 0.0));
    processor.process(&mut [0.0; 128], 2);

    session.apply(Edit::RemoveChannel { channel }, now).unwrap();
    assert!(session.view().dirty);
    assert_ne!(sound(&session), rendered);
    assert!(matches!(
        history(&mut session, true),
        HistoryEffect::Arrangement
    ));
    assert!(!session.view().dirty);
    assert_eq!(session.project().channels, before.channels);
    assert_eq!(session.project().mixer, before.mixer);
    assert_eq!(session.project().next_id, before.next_id);
    for (got, old) in session.project().patterns.iter().zip(&before.patterns) {
        assert_eq!(got.notes, old.notes);
        assert_eq!(got.next_note_id, old.next_note_id);
        assert_eq!(got.revision, old.revision + 2);
    }
    assert!(Arc::ptr_eq(&session.sample(channel).unwrap(), &sample));
    assert_eq!(sound(&session), rendered);
    let restored = session.sampler_trim_view(channel).unwrap();
    assert_ne!(restored.stamp, trim.stamp);
    assert!(
        session
            .sampler_trim_undo(channel, &trim.stamp, trim.undo.as_deref().unwrap(), now)
            .is_err()
    );
    assert!(
        matches!(history(&mut session, true), HistoryEffect::SamplerTrim { channel: target } if target == channel)
    );
    assert_eq!(session.sampler_trim_view(channel).unwrap().start, 0.25);
    assert!(
        matches!(history(&mut session, false), HistoryEffect::SamplerTrim { channel: target } if target == channel)
    );
    assert!(matches!(
        history(&mut session, false),
        HistoryEffect::Arrangement
    ));
    assert!(session.sample(channel).is_none());
    assert!(matches!(
        history(&mut session, true),
        HistoryEffect::Arrangement
    ));
    assert_eq!(sound(&session), rendered);

    session.save(None, &backups).unwrap();
    let reopened = grooviq_project::load(&saved).unwrap();
    assert_eq!(reopened.samples[&channel].bytes, file.bytes);
    let decoded = grooviq_project::decode_samples(&reopened);
    session.open(&saved, reopened, decoded).unwrap();
    assert_eq!(sound(&session), rendered);
}

#[test]
fn redoing_instrument_removal_captures_current_channel_settings() {
    use grooviq_project::session::Edit;
    let (c, _processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(c)));
    let now = Instant::now();
    session.add_synth_channel("Init", now).unwrap();
    let channel = session.project().channels[0].id;
    session.apply(Edit::RemoveChannel { channel }, now).unwrap();
    history(&mut session, true);
    session
        .apply(
            Edit::SetChannelMix {
                channel,
                volume: 0.4,
                pan: -0.75,
                mute: true,
                solo: false,
            },
            now,
        )
        .unwrap();
    let changed = session.project().channels[0].clone();
    // Changing the restored instrument starts a new branch. The previous
    // removal must not be redone against these new settings.
    assert!(!session.view().project_can_redo);
    assert!(matches!(
        history(&mut session, false),
        grooviq_project::arrangement_edit::HistoryEffect::Empty
    ));
    assert_eq!(
        session.project().channels.as_slice(),
        std::slice::from_ref(&changed)
    );
    session.apply(Edit::RemoveChannel { channel }, now).unwrap();
    history(&mut session, true);
    assert_eq!(
        session.project().channels.as_slice(),
        std::slice::from_ref(&changed)
    );
    history(&mut session, false);
    assert!(session.project().channels.is_empty());
    history(&mut session, true);
    assert_eq!(session.project().channels, [changed]);
}

#[test]
fn removal_history_budget_includes_nested_instrument_parameters() {
    use grooviq_project::session::Edit;
    let rig = |extra: &str| {
        let (c, processor) = engine::engine(engine::EngineConfig {
            sample_rate: 48_000.0,
        });
        let mut session = Session::new(Arc::new(Mutex::new(c)));
        let mut project = Project::new();
        let key = format!("extension-{extra}");
        let mut sampler: grooviq_project::Channel =
            serde_json::from_value(serde_json::json!({"id": 1, "name": "Sampler"})).unwrap();
        sampler.sampler.insert(key.clone(), 0.5);
        project.channels.push(sampler);
        session
            .open(
                std::path::Path::new("/generated/sampler.grooviq"),
                Loaded {
                    project,
                    samples: Default::default(),
                    warnings: Vec::new(),
                },
                Default::default(),
            )
            .unwrap();
        assert_eq!(session.project().channels[0].sampler[&key], 0.5);
        (session, processor)
    };
    let (mut small, _processor) = rig("");
    let now = Instant::now();
    let remove = Edit::RemoveChannel {
        channel: small.project().channels[0].id,
    };
    small.apply(remove.clone(), now).unwrap();
    let retained = small.history_usage().2;
    let (mut large, _processor) = rig(&"x".repeat(16_384));
    let before = large.project().clone();
    let usage = large.history_usage();
    large.set_history_limits(grooviq_project::HistoryLimits {
        bytes: retained,
        ..Default::default()
    });
    assert!(large.apply(remove, now).is_err());
    assert_eq!(large.project(), &before);
    assert_eq!(large.history_usage(), usage);
    assert!(!large.view().dirty);
}

#[test]
fn accepted_removal_branches_history_but_refusals_keep_it_retryable() {
    use grooviq_project::{
        notes::{NewNote, NotesEdit},
        session::Edit,
    };
    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut session = Session::new(c.clone());
    let now = Instant::now();
    // Undoing the bus below must cross from routed back to an old direct project.
    open_direct_synths(&mut session, 2);
    let [removed, kept] = [
        session.project().channels[0].id,
        session.project().channels[1].id,
    ];
    mixer(
        &mut session,
        vec![
            Op::CreateTrack {
                name: "Voice bus".into(),
                output: IdRef::Id(0),
            },
            Op::Assign {
                source: SourceKey::Channel(removed),
                destination: IdRef::Created(0),
            },
        ],
    );
    for tick in [0, 240] {
        session
            .edit_notes(
                NotesEdit {
                    generation: session.generation(),
                    pattern_id: session.project().current_pattern,
                    base_revision: session.notes_revision(),
                    add: [removed, kept]
                        .map(|channel| NewNote {
                            channel,
                            tick,
                            length: 120,
                            key: 60,
                            velocity: 0.5,
                            slide: false,
                        })
                        .to_vec(),
                    update: Vec::new(),
                    delete: Vec::new(),
                },
                now,
            )
            .unwrap();
    }
    history(&mut session, true);
    let save_dir = tempfile::tempdir().unwrap();
    let saved = save_dir.path().join("before-removal.grooviq");
    let backups = save_dir.path().join("backups");
    session.save(Some(&saved), &backups).unwrap();
    let saved_bytes = std::fs::read(&saved).unwrap();
    processor.process(&mut [0.0; 128], 2);
    while c.lock().unwrap().send(engine::Command::Stop).is_ok() {}
    let before = (
        session.project().clone(),
        session.mixer_view(),
        session.history_usage(),
    );
    let remove = Edit::RemoveChannel { channel: removed };
    assert!(session.apply(remove.clone(), now).is_err());
    assert_eq!(session.project(), &before.0);
    assert_eq!(session.mixer_view(), before.1);
    assert_eq!(session.history_usage(), before.2);
    assert!(session.view().project_can_redo);
    processor.process(&mut [0.0; 128], 2);
    session.set_precommit_validator(Some(Arc::new(|_| Err("test refusal".into()))));
    assert!(session.apply(remove.clone(), now).is_err());
    session.set_precommit_validator(None);
    session.set_history_limits(grooviq_project::HistoryLimits {
        notes: 0,
        ..Default::default()
    });
    assert!(session.apply(remove.clone(), now).is_err());
    session.set_history_limits(Default::default());
    assert_eq!(session.project(), &before.0);
    assert_eq!(session.mixer_view(), before.1);
    assert_eq!(session.history_usage(), before.2);
    assert!(session.view().project_can_redo);
    assert!(!session.view().dirty);
    assert!(!session.autosave_due(now + grooviq_project::session::AUTOSAVE_PERIOD));
    assert_eq!(std::fs::read(saved).unwrap(), saved_bytes);
    session.apply(remove, now).unwrap();
    assert!(session.project().mixer.sources.is_empty());

    let notes = |s: &Session| {
        s.project().patterns[0]
            .notes
            .iter()
            .map(|n| (n.channel, n.tick))
            .collect::<Vec<_>>()
    };
    assert_eq!(notes(&session), [(kept, 0)]);
    assert!(!session.view().project_can_redo);
    assert!(matches!(
        history(&mut session, false),
        grooviq_project::arrangement_edit::HistoryEffect::Empty
    ));
    let removed_at = session.mixer_view();
    assert!(
        session
            .step_project_history(removed_at.generation + 1, removed_at.revision, true, now)
            .is_err()
    );
    assert!(
        session
            .step_project_history(removed_at.generation, removed_at.revision - 1, true, now)
            .is_err()
    );
    while c.lock().unwrap().send(engine::Command::Stop).is_ok() {}
    assert!(
        session
            .step_project_history(removed_at.generation, removed_at.revision, true, now)
            .is_err()
    );
    assert_eq!(session.mixer_view(), removed_at);
    assert_eq!(notes(&session), [(kept, 0)]);
    processor.process(&mut [0.0; 128], 2);
    history(&mut session, true);
    assert_eq!(notes(&session), [(removed, 0), (kept, 0)]);
    let restored = session.project().clone();
    let restored_at = session.mixer_view();
    while c.lock().unwrap().send(engine::Command::Stop).is_ok() {}
    assert!(
        session
            .step_project_history(restored_at.generation, restored_at.revision, false, now)
            .is_err()
    );
    assert_eq!(session.project(), &restored);
    assert_eq!(session.mixer_view(), restored_at);
    processor.process(&mut [0.0; 128], 2);
    history(&mut session, false);
    assert_eq!(notes(&session), [(kept, 0)]);
    history(&mut session, true);
    history(&mut session, true);
    assert!(notes(&session).is_empty());

    let v = session.mixer_view();
    let error = session
        .step_project_history(v.generation, v.revision, true, now)
        .unwrap_err();
    assert!(error.message.contains("fading"), "{}", error.message);
    assert_eq!(session.mixer_view(), v);
    processor.process(&mut [0.0; 2048], 2);
    c.lock().unwrap().check_health();
    history(&mut session, true);
    assert_eq!(session.project().mixer.mode, Mode::LegacyDirect);
    assert_eq!(
        session
            .project()
            .channels
            .iter()
            .map(|c| c.id)
            .collect::<Vec<_>>(),
        [removed, kept]
    );
}

#[test]
fn a_held_instrument_survives_routing_and_another_source_addition() {
    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut session = Session::new(c.clone());
    let now = Instant::now();
    session.add_synth_channel("Init", now).unwrap();
    let channel = session.project().channels[0].id;
    let instance = c
        .lock()
        .unwrap()
        .channel_instance(engine::ChannelId(channel));
    session.live_note_on(channel, 60, 0.5).unwrap();
    let mut before = [0.0_f32; 1024];
    processor.process(&mut before, 2);
    assert!(before.iter().any(|v| v.abs() > 0.001));
    mixer(
        &mut session,
        vec![
            Op::CreateTrack {
                name: "Voice bus".into(),
                output: IdRef::Id(0),
            },
            Op::Assign {
                source: SourceKey::Channel(channel),
                destination: IdRef::Created(0),
            },
            Op::SetFader {
                track: IdRef::Created(0),
                level: Level::Db(0.0),
                pan: 1.0,
            },
        ],
    );
    session.add_synth_channel("Init", now).unwrap();
    let new = session.project().channels[1].id;
    {
        let ctl = c.lock().unwrap();
        assert_eq!(ctl.channel_instance(engine::ChannelId(channel)), instance);
        let live::MixSetup::Controlled { mix, .. } = &ctl.state().mix else {
            panic!("dry mix")
        };
        let destination = session.project().mixer.destination(SourceKey::Channel(new));
        assert_ne!(destination, 0);
        assert!(mix.mixer.sources.contains(&live::Source {
            id: live::SourceId::Channel(new.into()),
            destination: live::MixerTrackId(destination.into()),
        }));
    }
    let mut after = [0.0_f32; 1024];
    processor.process(&mut after, 2);
    assert!(
        after
            .as_chunks::<2>()
            .0
            .iter()
            .any(|frame| frame[1].abs() > 0.001)
    );
    assert!(after.as_chunks::<2>().0.iter().all(|frame| frame[0] == 0.0));
    assert!(
        session.project().patterns[0].notes.is_empty(),
        "a live voice supplied the sound"
    );
}

#[test]
fn removing_the_only_explicit_master_route_fades_and_reopens_direct() {
    use grooviq_project::{
        notes::{NewNote, NotesEdit},
        session::{Edit, SessionError},
    };
    use std::io::Write;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("routed-v4.grooviq");
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
    zip.start_file("project.json", zip::write::SimpleFileOptions::default())
        .unwrap();
    zip.write_all(
        br#"{
            "format": "grooviq-project", "version": 4, "name": "Master only",
            "nextId": 3,
            "channels": [
                {"id": 1, "name": "Removed", "instrument": "synth", "pan": -1.0},
                {"id": 2, "name": "Survivor", "instrument": "synth", "pan": 1.0}
            ],
            "patterns": [{"id": 0, "name": "Pattern", "steps": 16, "notes": []}],
            "currentPattern": 0,
            "mixer": {
                "mode": "routed", "tracks": [{"id": 0, "name": "Master"}],
                "sources": [{"source": {"channel": 1}, "destination": 0}],
                "nextTrackId": 1, "nextInsertId": 1, "nextSendId": 1
            }
        }"#,
    )
    .unwrap();
    zip.finish().unwrap();

    let open = || {
        let (ctl, mut processor) = engine::engine(engine::EngineConfig {
            sample_rate: 48_000.0,
        });
        let ctl = Arc::new(Mutex::new(ctl));
        let mut session = Session::new(ctl.clone());
        let loaded = grooviq_project::load(&path).unwrap();
        assert!(loaded.warnings.is_empty(), "{:?}", loaded.warnings);
        let decoded = grooviq_project::decode_samples(&loaded);
        session.open(&path, loaded, decoded).unwrap();
        assert_eq!(session.project().mixer.tracks, [Track::master()]);
        assert_eq!(session.project().mixer.mode, Mode::Routed);
        assert_eq!(session.project().mixer.sources.len(), 1);
        processor.process(&mut [0.0; 128], 2);
        (session, ctl, processor)
    };
    let (mut session, ctl, mut processor) = open();
    let (reference, reference_ctl, mut reference_processor) = open();
    let now = Instant::now();
    session
        .edit_notes(
            NotesEdit {
                generation: session.generation(),
                pattern_id: session.project().current_pattern,
                base_revision: session.notes_revision(),
                add: vec![NewNote {
                    channel: 2,
                    tick: 240,
                    length: 120,
                    key: 67,
                    velocity: 0.5,
                    slide: false,
                }],
                update: vec![],
                delete: vec![],
            },
            now,
        )
        .unwrap();
    history(&mut session, true);
    for s in [&session, &reference] {
        s.live_note_on(1, 60, 0.5).unwrap();
        s.live_note_on(2, 67, 0.5).unwrap();
    }
    let mut pcm = [0.0; 1024];
    let mut dry = [0.0; 1024];
    processor.process(&mut pcm, 2);
    reference_processor.process(&mut dry, 2);
    assert_eq!(pcm, dry);
    assert!(pcm.as_chunks::<2>().0.iter().any(|f| f[0].abs() > 0.001));
    assert!(pcm.as_chunks::<2>().0.iter().any(|f| f[1].abs() > 0.001));

    let fill = |controller: &Mutex<engine::Controller>| {
        let mut ctl = controller.lock().unwrap();
        (0..)
            .take_while(|_| ctl.send(engine::Command::Stop).is_ok())
            .count()
    };
    let slots = fill(&ctl);
    assert_eq!(fill(&reference_ctl), slots);
    let snapshot = |s: &Session| {
        let ctl = ctl.lock().unwrap();
        (
            s.project().clone(),
            s.view(),
            s.mixer_view(),
            s.history_usage(),
            ctl.state().clone(),
            ctl.mix_revision(),
        )
    };
    let before = snapshot(&session);
    let remove = Edit::RemoveChannel { channel: 1 };
    let full = session.apply(remove.clone(), now).unwrap_err();
    assert_eq!(snapshot(&session), before);
    processor.process(&mut pcm, 2);
    reference_processor.process(&mut dry, 2);
    assert_eq!(pcm, dry, "refusal must leave both held voices untouched");
    for controller in [&ctl, &reference_ctl] {
        let mut ctl = controller.lock().unwrap();
        for _ in 1..slots {
            ctl.send(engine::Command::Stop).unwrap();
        }
    }

    if let Err(err) = session.apply(remove, now) {
        assert_eq!(snapshot(&session), before);
        processor.process(&mut pcm, 2);
        reference_processor.process(&mut dry, 2);
        assert_eq!(pcm, dry, "refusal with room must leave playback untouched");
        panic!("master removal with room returned {err:?}; full queue returned {full:?}");
    }
    assert!(matches!(
        full,
        SessionError::Engine(engine::ControlError::Full)
    ));
    assert_eq!(session.project().mixer.mode, Mode::LegacyDirect);
    assert!(session.project().mixer.sources.is_empty());
    assert!(session.view().dirty);
    {
        let mut ctl = ctl.lock().unwrap();
        assert_eq!(ctl.state().mix, live::MixSetup::LegacyDirect);
        assert_eq!(ctl.mix_revision(), before.5 + 1);
        assert_eq!(
            ctl.send_at(0, engine::Command::Stop),
            Err(engine::ControlError::Full)
        );
    }
    processor.process(&mut pcm, 2);
    reference_processor.process(&mut dry, 2);
    for (i, (actual, reference)) in pcm
        .as_chunks::<2>()
        .0
        .iter()
        .zip(dry.as_chunks::<2>().0)
        .enumerate()
    {
        let gain = (239.0 - i as f32).max(0.0) / 240.0;
        assert_eq!(actual[1], reference[1], "survivor changed at frame {i}");
        if gain == 0.0 {
            assert_eq!(actual[0], 0.0, "removed channel at frame {i}");
        } else {
            assert!(
                (actual[0] - reference[0] * gain).abs() < 2e-6,
                "removed channel at frame {i}: got {}, expected {}",
                actual[0],
                reference[0] * gain
            );
        }
    }
    assert!(pcm.as_chunks::<2>().0.iter().any(|f| f[0].abs() > 0.001));

    assert!(!session.view().project_can_redo);
    assert!(session.project().patterns[0].notes.is_empty());
    let removed = snapshot(&session);
    let stamp = session.mixer_view();
    let refusal = session
        .step_project_history(stamp.generation, stamp.revision, true, now)
        .unwrap_err();
    assert!(refusal.message.contains("fading"), "{}", refusal.message);
    assert_eq!(snapshot(&session), removed);
    ctl.lock().unwrap().check_health();
    history(&mut session, true);
    assert_eq!(session.project().mixer, before.0.mixer);
    assert_eq!(session.project().channels, before.0.channels);
    assert!(session.project().patterns[0].notes.is_empty());
    processor.process(&mut pcm, 2);
    history(&mut session, false);
    assert_eq!(session.project().mixer.mode, Mode::LegacyDirect);
    let saved = dir.path().join("direct.grooviq");
    session.save(Some(&saved), dir.path()).unwrap();
    let reloaded = grooviq_project::load(&saved).unwrap();
    assert!(reloaded.warnings.is_empty(), "{:?}", reloaded.warnings);
    assert_eq!(reloaded.project.mixer, Mixer::default());
    assert_eq!(reloaded.project.channels.len(), 1);
    let decoded = grooviq_project::decode_samples(&reloaded);
    session.open(&saved, reloaded, decoded).unwrap();
    assert_eq!(
        ctl.lock().unwrap().state().mix,
        live::MixSetup::LegacyDirect
    );
}

#[test]
fn promotion_after_legacy_removal_waits_for_fade_collection() {
    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let ctl = Arc::new(Mutex::new(c));
    let mut session = Session::new(ctl.clone());
    let now = Instant::now();
    open_direct_synths(&mut session, 1);
    let channel = session.project().channels[0].id;
    processor.process(&mut [0.0_f32; 128], 2);
    session
        .apply(
            grooviq_project::session::Edit::RemoveChannel { channel },
            now,
        )
        .unwrap();
    let create = || {
        vec![Op::CreateTrack {
            name: "Bus".into(),
            output: IdRef::Id(0),
        }]
    };
    let before = (
        session.mixer_view(),
        session.history_usage(),
        ctl.lock().unwrap().state().clone(),
    );
    let err = session
        .edit_mixer(before.0.generation, before.0.revision, create(), now)
        .unwrap_err();
    assert!(matches!(
        err,
        grooviq_project::session::SessionError::Engine(engine::ControlError::Busy)
    ));
    assert_eq!(
        (
            session.mixer_view(),
            session.history_usage(),
            ctl.lock().unwrap().state().clone()
        ),
        before
    );
    processor.process(&mut [0.0_f32; 2048], 2);
    ctl.lock().unwrap().check_health();
    let ack = session
        .edit_mixer(before.0.generation, before.0.revision, create(), now)
        .unwrap();
    assert_eq!(ack.created_ids, [(0, CreatedId::Track(1))]);
}

#[test]
fn structural_pattern_edit_preserves_interleaved_mixer_undo_and_redo() {
    use grooviq_project::{arrangement_edit::HistoryEffect, pattern_edit::PatternEdit};
    for make_unique in [false, true] {
        let (c, _processor) = engine::engine(engine::EngineConfig {
            sample_rate: 48_000.0,
        });
        let mut session = Session::new(Arc::new(Mutex::new(c)));
        let loaded = audio_fixture(false);
        let decoded = grooviq_project::decode_samples(&loaded);
        session
            .open("initial.grooviq".as_ref(), loaded, decoded)
            .unwrap();
        let edit = |s: &mut Session, edit| {
            let v = s.patterns();
            s.edit_patterns(v.generation, v.revision, edit, Instant::now())
                .unwrap()
        };
        let set_pan = |s: &mut Session, pan| {
            mixer(
                s,
                vec![Op::SetFader {
                    track: IdRef::Id(0),
                    level: Level::Db(-6.0),
                    pan,
                }],
            );
        };
        let pan = |s: &Session| s.project().mixer.tracks[0].pan;
        let pattern = if make_unique {
            0
        } else {
            edit(
                &mut session,
                PatternEdit::Create {
                    name: "Spare".into(),
                },
            )
            .patterns[1]
                .id
        };
        set_pan(&mut session, -0.5);
        let clip = arrangement(
            &mut session,
            vec![ArrangementEdit::CreateClip {
                track: 2,
                name: "Pattern".into(),
                start_tick: 0,
                muted: false,
                content: ClipContent::Pattern {
                    pattern,
                    offset_tick: 0,
                    length_ticks: 960,
                },
            }],
        )
        .created_ids[0];
        set_pan(&mut session, 0.5);
        let structural = if make_unique {
            arrangement(
                &mut session,
                vec![ArrangementEdit::Move {
                    clip,
                    track: 2,
                    start_tick: 960,
                }],
            );
            history(&mut session, true);
            PatternEdit::MakeUnique { clip }
        } else {
            arrangement(&mut session, vec![ArrangementEdit::DeleteClip { clip }]);
            history(&mut session, true);
            PatternEdit::Delete { pattern }
        };
        // Leave the second fader in redo. In the Delete case the clip must be
        // absent, so undo its creation and put that step in redo as well.
        history(&mut session, true);
        if !make_unique {
            history(&mut session, true);
        }
        assert_eq!(pan(&session), -0.5);
        edit(&mut session, structural);
        let patterns = session.project().patterns.clone();
        let arrangement = session.project().arrangement.clone();
        assert_eq!(session.history_usage().0, 3);
        assert!(matches!(history(&mut session, false), HistoryEffect::Empty));
        history(&mut session, true);
        assert_eq!(pan(&session), -0.5);
        if make_unique {
            history(&mut session, true);
        }
        history(&mut session, true);
        assert_eq!(pan(&session), 0.0);
        if !make_unique {
            history(&mut session, true);
        }
        assert!(matches!(history(&mut session, true), HistoryEffect::Empty));
        for _ in 0..3 {
            history(&mut session, false);
        }
        assert_eq!(pan(&session), -0.5);
        assert!(matches!(history(&mut session, false), HistoryEffect::Empty));
        assert_eq!(
            session
                .project()
                .patterns
                .iter()
                .map(|p| (p.id, &p.notes))
                .collect::<Vec<_>>(),
            patterns
                .iter()
                .map(|p| (p.id, &p.notes))
                .collect::<Vec<_>>()
        );
        assert_eq!(session.project().arrangement, arrangement);
    }
}

#[test]
fn deleting_pattern_drops_redo_for_routes_to_a_discarded_playlist_track() {
    use grooviq_project::{arrangement_edit::HistoryEffect, pattern_edit::PatternEdit};
    let (c, _processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(c)));
    let now = Instant::now();
    let stamp = session.patterns();
    let created = session
        .edit_patterns(
            stamp.generation,
            stamp.revision,
            PatternEdit::Create { name: "P".into() },
            now,
        )
        .unwrap();
    let pattern = created.patterns[1].id;
    let created = arrangement(
        &mut session,
        vec![
            ArrangementEdit::CreateTrack {
                name: "Playlist".into(),
                color: 0,
            },
            ArrangementEdit::CreateClipOnCreatedTrack {
                track_operation: 0,
                name: "P clip".into(),
                start_tick: 0,
                muted: false,
                content: ClipContent::Pattern {
                    pattern,
                    offset_tick: 0,
                    length_ticks: 960,
                },
            },
        ],
    );
    let source = SourceKey::AudioTrack(created.created_ids[0]);
    mixer(
        &mut session,
        vec![
            Op::CreateTrack {
                name: "Bus".into(),
                output: IdRef::Id(0),
            },
            Op::Assign {
                source,
                destination: IdRef::Created(0),
            },
        ],
    );
    assert!(
        session
            .project()
            .mixer
            .sources
            .iter()
            .any(|a| a.source == source)
    );

    for _ in 0..2 {
        assert!(matches!(
            history(&mut session, true),
            HistoryEffect::Arrangement
        ));
    }
    let stamp = session.patterns();
    session
        .edit_patterns(
            stamp.generation,
            stamp.revision,
            PatternEdit::Delete { pattern },
            now,
        )
        .unwrap();

    let before = session.project().clone();
    assert!(matches!(history(&mut session, false), HistoryEffect::Empty));
    assert_eq!(session.project(), &before);
    assert!(session.project().mixer.sources.is_empty());
}

#[test]
fn undo_channel_removal_restores_its_bus_after_reversing_pattern_deletion() {
    use grooviq_project::{
        arrangement_edit::HistoryEffect, mixer_edit::CreatedId, pattern_edit::PatternEdit,
        session::Edit,
    };

    let (controller, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let controller = Arc::new(Mutex::new(controller));
    let mut session = Session::new(controller.clone());
    let now = Instant::now();
    session.add_synth_channel("Pluck", now).unwrap();
    let removed = session.project().channels[0].clone();
    let source = SourceKey::Channel(removed.id);
    let pattern_edit = |session: &mut Session, edit| {
        let stamp = session.patterns();
        session
            .edit_patterns(stamp.generation, stamp.revision, edit, now)
            .unwrap()
    };
    let pattern = pattern_edit(
        &mut session,
        PatternEdit::Create {
            name: "Spare".into(),
        },
    )
    .patterns[1]
        .id;
    let [track, clip] = arrangement(
        &mut session,
        vec![
            ArrangementEdit::CreateTrack {
                name: "Spare track".into(),
                color: 0,
            },
            ArrangementEdit::CreateClipOnCreatedTrack {
                track_operation: 0,
                name: "Spare clip".into(),
                start_tick: 0,
                muted: false,
                content: ClipContent::Pattern {
                    pattern,
                    offset_tick: 0,
                    length_ticks: 960,
                },
            },
        ],
    )
    .created_ids[..] else {
        panic!("expected a Playlist track and clip");
    };
    let [(0, CreatedId::Track(bus))] = mixer(
        &mut session,
        vec![
            Op::CreateTrack {
                name: "Retired bus".into(),
                output: IdRef::Id(0),
            },
            Op::Assign {
                source,
                destination: IdRef::Created(0),
            },
        ],
    )
    .created_ids[..] else {
        panic!("expected one new bus");
    };
    assert_eq!(session.project().mixer.destination(source), bus);
    session
        .apply(Edit::SetTimeSignature { beats: 3, unit: 4 }, now)
        .unwrap();
    processor.process(&mut [0.0; 128], 2);
    session
        .apply(
            Edit::RemoveChannel {
                channel: removed.id,
            },
            now,
        )
        .unwrap();
    processor.process(&mut [0.0; 2048], 2);
    controller.lock().unwrap().check_health();
    mixer(
        &mut session,
        vec![Op::DeleteTrack {
            track: IdRef::Id(bus),
        }],
    );
    arrangement(
        &mut session,
        vec![
            ArrangementEdit::DeleteClip { clip },
            ArrangementEdit::DeleteTrack { track },
        ],
    );
    pattern_edit(&mut session, PatternEdit::Delete { pattern });

    assert!(session.project().channels.is_empty());
    assert_eq!(session.project().mixer.tracks.len(), 1);
    assert!(
        !session
            .project()
            .patterns
            .iter()
            .any(|entry| entry.id == pattern)
    );
    assert!(matches!(
        history(&mut session, true),
        HistoryEffect::Arrangement
    ));
    assert!(session.project().patterns.iter().any(|p| p.id == pattern));
    history(&mut session, true);
    assert!(
        session
            .project()
            .arrangement
            .clips
            .iter()
            .any(|c| c.id == clip)
    );
    history(&mut session, true);
    assert!(session.project().mixer.tracks.iter().any(|t| t.id == bus));
    history(&mut session, true);
    assert_eq!(session.project().channels, [removed]);
    assert_eq!(session.project().mixer.destination(source), bus);
    assert!(matches!(
        history(&mut session, true),
        HistoryEffect::Arrangement
    ));
    assert_eq!(session.project().time_signature.beats, 4);
}

#[test]
fn mixer_controls_master_mute_and_solo_compile_and_save() {
    let (controller, _processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(controller)));
    for op in [
        Op::SetTrackMute {
            track: IdRef::Id(0),
            mute: true,
        },
        Op::SetTrackSolo {
            track: IdRef::Id(0),
            solo: true,
        },
    ] {
        mixer(&mut session, vec![op]);
        let project = session.project();
        assert_eq!(project.mixer.mode, Mode::Routed);
        assert!(engine_state(project, &HashMap::new()).is_ok());
        grooviq_project::validate_save(project, &HashMap::new()).unwrap();
        history(&mut session, true);
        assert_eq!(session.project().mixer.mode, Mode::LegacyDirect);
    }
}

const BIT_SEED: u64 = 0x9758_35de_1c97_56ce;
const BIT_PARAMS: [f32; 6] = [4.0, 11.0, 0.35, 0.4, 1.0, 0.8];
const UTIL_PARAMS: [f32; 5] = [-7.0, -0.25, 1.25, 0.0, 1.0];
const COMP_PARAMS: [f32; 9] = [-35.0, 8.0, 0.1, 25.0, 0.0, 0.0, 1.0, 1.0, 25.0];

fn set_params(device: &mut impl grooviq_dsp::Device, params: &[f32]) {
    for (index, &value) in (0..).zip(params) {
        device.set_param(index, value);
    }
}

fn manual_chain(seed: u64, params: [f32; 6]) -> Vec<f32> {
    use grooviq_dsp::{Device, bitcrusher::Bitcrusher, comp::Comp, utility::Utility};
    let folded = (seed % 4_294_967_296) as u32 ^ (seed / 4_294_967_296) as u32;
    let mut bitcrusher = Bitcrusher::with_seed(48_000.0, folded);
    let mut utility = Utility::new(48_000.0);
    let mut compressor = Comp::new(48_000.0);
    set_params(&mut bitcrusher, &params);
    set_params(&mut utility, &UTIL_PARAMS);
    set_params(&mut compressor, &COMP_PARAMS);

    let mut expected = Vec::with_capacity(FRAMES * 2);
    for from in (0..FRAMES).step_by(64) {
        let mut left =
            std::array::from_fn::<_, 64, _>(|i| f32::from(pcm_sample(from + i)) / 32768.0);
        let mut right = left;
        bitcrusher.process(&mut left, &mut right, None, &[]);
        utility.process(&mut left, &mut right, None, &[]);
        // The main bus is silent. Its pre-fader send feeds the return at 0.75, while the
        // pre-fader sidechain drives the compressor at the bus's full signal level.
        let mut audio_l = left.map(|v| v * 0.75);
        let mut audio_r = right.map(|v| v * 0.75);
        compressor.process(&mut audio_l, &mut audio_r, Some((&left, &right)), &[]);
        for (l, r) in audio_l.into_iter().zip(audio_r) {
            expected.extend([l, r]);
        }
    }
    expected
}

fn configure_chain(session: &mut Session) {
    use grooviq_project::mixer::Tap;
    let result = mixer(
        session,
        vec![
            Op::CreateTrack {
                name: "Chain".into(),
                output: IdRef::Id(0),
            },
            Op::CreateTrack {
                name: "Return".into(),
                output: IdRef::Id(0),
            },
            Op::Assign {
                source: SourceKey::AudioTrack(2),
                destination: IdRef::Created(0),
            },
            Op::SetFader {
                track: IdRef::Created(0),
                level: Level::Silence,
                pan: 0.0,
            },
            Op::AddInsert {
                track: IdRef::Created(0),
                index: 0,
                device: "utility".into(),
                params: UTIL_PARAMS.to_vec(),
                preset: None,
            },
            Op::AddInsert {
                track: IdRef::Created(0),
                index: 0,
                device: "bitcrusher".into(),
                params: BIT_PARAMS.to_vec(),
                preset: Some("Label only".into()),
            },
            Op::AddInsert {
                track: IdRef::Created(1),
                index: 0,
                device: "comp".into(),
                params: {
                    let mut saved = COMP_PARAMS;
                    saved[7] = 0.0;
                    saved.to_vec()
                },
                preset: Some("Saved compressor settings".into()),
            },
            Op::CreateSend {
                from: IdRef::Created(0),
                to: IdRef::Created(1),
                tap: Tap::Pre,
                gain: 0.75,
            },
            Op::SetSidechain {
                previous: None,
                from: IdRef::Created(0),
                to: IdRef::Created(6),
                tap: Tap::Pre,
            },
        ],
    );
    assert_eq!(
        result.created_ids,
        [
            (0, CreatedId::Track(1)),
            (1, CreatedId::Track(2)),
            (4, CreatedId::Insert(1)),
            (5, CreatedId::Insert(2)),
            (6, CreatedId::Insert(3)),
            (7, CreatedId::Send(1)),
        ]
    );
}

#[test]
fn a_seeded_chain_matches_its_manual_render_through_edit_history_save_and_recovery() {
    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut session = Session::new(c.clone());
    let loaded = audio_fixture(true);
    let decoded = grooviq_project::decode_samples(&loaded);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("Song.grooviq");
    session.open(&path, loaded, decoded).unwrap();
    processor.process(&mut [0.0; 128], 2);
    let dry = sound(&session);
    configure_chain(&mut session);
    let first = manual_chain(BIT_SEED, BIT_PARAMS);
    assert!(first.iter().any(|x| x.abs() > 1e-4));
    assert_ne!(first, dry);
    assert_eq!(sound(&session), first);

    let mut params = BIT_PARAMS;
    params[0] = 8.0;
    mixer(
        &mut session,
        vec![Op::SetInsert {
            insert: IdRef::Id(2),
            params: params.to_vec(),
            preset: Some("Name only".into()),
        }],
    );
    let edited = manual_chain(BIT_SEED, params);
    assert_ne!(first, edited);
    assert_ne!(manual_chain(0, params), edited);
    assert_eq!(sound(&session), edited);
    history(&mut session, true);
    assert_eq!(sound(&session), first);
    history(&mut session, true);
    assert_eq!(sound(&session), dry);
    let m = &session.project().mixer;
    assert_eq!(
        (m.next_track_id, m.next_insert_id, m.next_send_id),
        (3, 4, 2)
    );
    history(&mut session, false);
    history(&mut session, false);
    assert_eq!(sound(&session), edited);

    let mix = session.project().mixer.clone();
    let job = session.begin_save(Some(&path)).unwrap();
    let written = job.write(&dir.path().join("backups"));
    session.end_save(&job, written).unwrap();
    let loaded = grooviq_project::load(&path).unwrap();
    assert_eq!(loaded.project.mixer, mix);
    let decoded = grooviq_project::decode_samples(&loaded);
    session.open(&path, loaded, decoded).unwrap();
    assert_eq!(sound(&session), edited);

    let recovery_root = dir.path().join("recovery");
    let (recovery, _) = grooviq_project::recovery::RecoveryDir::start(&recovery_root).unwrap();
    recovery
        .write_autosave(session.project(), &job.samples, Some(&path))
        .unwrap();
    drop(recovery);
    let (_recovery, entries) =
        grooviq_project::recovery::RecoveryDir::start(&recovery_root).unwrap();
    let [entry] = entries.as_slice() else {
        panic!("expected one recovery file")
    };
    let recovered = grooviq_project::load(&entry.file).unwrap();
    assert_eq!(recovered.project.mixer, mix);
    let decoded = grooviq_project::decode_samples(&recovered);
    session
        .open_recovered(
            entry.original.as_deref(),
            recovered,
            decoded,
            Instant::now(),
        )
        .unwrap();
    assert_eq!(sound(&session), edited);

    let options = engine::ExportOptions {
        sample_rate: 48_000,
        format: engine::WavFormat::Float32,
        max_tail_seconds: 0.0,
        ..Default::default()
    };
    let before = (
        session.view(),
        session.mixer_view(),
        c.lock().unwrap().state().clone(),
    );
    let output = dir.path().join("Song.wav");
    let cancel = std::sync::atomic::AtomicBool::new(false);
    assert!(
        engine::export_wav(
            session.checked_export_state().unwrap(),
            &engine::ExportOptions {
                sample_rate: 384_000,
                ..options
            },
            &output,
            &mut |_| {},
            &cancel,
        )
        .is_err()
    );
    assert!(!output.exists());
    assert_eq!(
        (
            session.view(),
            session.mixer_view(),
            c.lock().unwrap().state().clone()
        ),
        before
    );
    let report = engine::export_wav(
        session.checked_export_state().unwrap(),
        &options,
        &output,
        &mut |_| {},
        &cancel,
    )
    .unwrap();
    assert_eq!(report.frames, FRAMES as u64);
    let bytes = std::fs::read(&output).unwrap();
    let data = bytes.windows(4).position(|w| w == b"data").unwrap() + 8;
    let exported: Vec<_> = bytes[data..]
        .as_chunks::<4>()
        .0
        .iter()
        .copied()
        .map(f32::from_le_bytes)
        .collect();
    assert_eq!(exported, edited);
}

#[test]
fn replacing_the_mix_preserves_the_delay_line_of_a_surviving_insert() {
    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut session = Session::new(c);
    let loaded = audio_fixture(true);
    let decoded = grooviq_project::decode_samples(&loaded);
    session
        .open("initial.grooviq".as_ref(), loaded, decoded)
        .unwrap();
    mixer(
        &mut session,
        vec![Op::AddInsert {
            track: IdRef::Id(0),
            index: 0,
            device: "delay".into(),
            params: vec![0.0, 4.0, 40.0, 0.35, 0.0, 20.0, 7000.0, 1.0, 120.0],
            preset: None,
        }],
    );
    session.play().unwrap();
    let mut before = vec![0.0; FRAMES * 2];
    processor.process(&mut before, 2);
    assert!(
        before.iter().all(|x| x.abs() < 1e-6),
        "wet-only delay starts beyond the input"
    );
    mixer(
        &mut session,
        vec![Op::SetFader {
            track: IdRef::Id(0),
            level: Level::Db(-3.0),
            pan: -1.0,
        }],
    );
    let mut tail = vec![0.0; 2048 * 2];
    processor.process(&mut tail, 2);
    assert!(tail.as_chunks::<2>().0.iter().any(|f| f[0].abs() > 1e-3));
    assert!(tail.as_chunks::<2>().0.iter().all(|f| f[1] == 0.0));
}

#[test]
fn undo_budget_charges_nested_insert_metadata_before_engine_admission() {
    let make = || {
        let (c, _) = engine::engine(engine::EngineConfig {
            sample_rate: 48_000.0,
        });
        let c = Arc::new(Mutex::new(c));
        (Session::new(c.clone()), c)
    };
    let ops = |label: &str| {
        (0..16)
            .map(|index| Op::AddInsert {
                track: IdRef::Id(0),
                index,
                device: "utility".into(),
                params: UTIL_PARAMS.to_vec(),
                preset: Some(label.into()),
            })
            .collect()
    };
    let (mut short, _) = make();
    mixer(&mut short, ops("small"));
    let minimal_bytes = short.history_usage().2;

    let (mut long, ctl) = make();
    long.set_history_limits(grooviq_project::HistoryLimits {
        bytes: minimal_bytes,
        ..Default::default()
    });
    let v = long.mixer_view();
    let state = ctl.lock().unwrap().state().clone();
    let long_label = "x".repeat(256);
    let error = long
        .edit_mixer(v.generation, v.revision, ops(&long_label), Instant::now())
        .unwrap_err();
    assert!(error.to_string().contains("history budget"), "{error}");
    assert_eq!(long.mixer_view(), v);
    assert_eq!(long.history_usage().0, 0);
    assert_eq!(ctl.lock().unwrap().state(), &state);
}

#[test]
fn a_handwritten_v4_file_opens_only_at_a_supported_rate() {
    use std::io::Write;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("Manual.grooviq");
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
    zip.start_file("project.json", zip::write::SimpleFileOptions::default())
        .unwrap();
    zip.write_all(
        br#"{
        "format": "grooviq-project", "version": 4, "name": "Recorded session",
        "mixer": {
            "mode": "routed",
            "tracks": [{
                "id": 0, "name": "Main", "level": {"db": -2.5}, "pan": -0.25,
                "inserts": [{
                    "id": 8, "device": "bitcrusher", "seed": "18446744073709551614",
                    "params": [4.0, 11.0, 0.35, 0.4, 1.0, 0.8],
                    "bypass": true
                }]
            }],
            "nextTrackId": 1, "nextInsertId": 9, "nextSendId": 1
        }
    }"#,
    )
    .unwrap();
    zip.finish().unwrap();

    let open = |s: &mut Session| {
        let loaded = grooviq_project::load(&path).unwrap();
        let decoded = grooviq_project::decode_samples(&loaded);
        s.open(&path, loaded, decoded)
    };
    let (c, _p) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut native = Session::new(Arc::new(Mutex::new(c)));
    open(&mut native).unwrap();
    let v = native.mixer_view();
    assert!(v.mixer.tracks[0].inserts[0].bypass);
    assert_eq!(v.mixer.tracks[0].inserts[0].seed, u64::MAX - 1);
    assert_eq!(v.mixer.tracks[0].inserts[0].params, BIT_PARAMS);
    let mut changed_params = BIT_PARAMS;
    changed_params[0] = 8.0;
    mixer(
        &mut native,
        vec![Op::SetInsert {
            insert: IdRef::Id(8),
            params: changed_params.to_vec(),
            preset: Some("Keep the imported seed".into()),
        }],
    );
    assert_eq!(
        native.project().mixer.tracks[0].inserts[0].seed,
        u64::MAX - 1
    );
    history(&mut native, true);
    history(&mut native, false);
    assert_eq!(
        native.project().mixer.tracks[0].inserts[0].seed,
        u64::MAX - 1
    );

    let (c, _p) = engine::engine(engine::EngineConfig {
        sample_rate: 8_000.0,
    });
    let ctl = Arc::new(Mutex::new(c));
    let mut limited = Session::new(ctl.clone());
    limited.add_synth_channel("Init", Instant::now()).unwrap();
    limited.set_recording(true).unwrap();
    let before = (
        limited.view(),
        limited.mixer_view(),
        ctl.lock().unwrap().state().clone(),
    );
    for recover in [false, true] {
        let loaded = grooviq_project::load(&path).unwrap();
        let decoded = grooviq_project::decode_samples(&loaded);
        let result = if recover {
            limited.open_recovered(Some(&path), loaded, decoded, Instant::now())
        } else {
            limited.open(&path, loaded, decoded)
        };
        let error = result.unwrap_err().to_string();
        assert!(
            error.contains("bitcrusher") && error.contains("8000"),
            "{error}"
        );
        assert_eq!(
            (
                limited.view(),
                limited.mixer_view(),
                ctl.lock().unwrap().state().clone()
            ),
            before
        );
    }
    let stamp = limited.mixer_view();
    let err = limited
        .edit_mixer(
            stamp.generation,
            stamp.revision,
            vec![Op::AddInsert {
                track: IdRef::Id(0),
                index: 0,
                device: "bitcrusher".into(),
                params: BIT_PARAMS.to_vec(),
                preset: None,
            }],
            Instant::now(),
        )
        .unwrap_err();
    assert!(err.to_string().contains("bitcrusher"));
    assert_eq!(
        (
            limited.view(),
            limited.mixer_view(),
            ctl.lock().unwrap().state().clone()
        ),
        before
    );
}

fn delay_adds() -> Vec<Op> {
    // 30 native Delay payloads are 69,132,720 bytes at 48 kHz and 552,972,720
    // at 384 kHz. The latter exceeds 512 MiB before any other mixer storage.
    (0..30)
        .map(|index| Op::AddInsert {
            track: IdRef::Id(0),
            index,
            device: "delay".into(),
            params: grooviq_dsp::param_spec("delay")
                .unwrap()
                .iter()
                .map(|&(_, _, default)| default)
                .collect(),
            preset: None,
        })
        .collect()
}

#[test]
fn delay_chain_save_reopen_and_rate_rebuild_use_the_effective_rate() {
    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut session = Session::new(c.clone());
    mixer(&mut session, delay_adds());
    processor.process(&mut [0.0; 128], 2);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("Delay chain.grooviq");
    session.save(Some(&path), dir.path()).unwrap();
    let original = std::fs::read(&path).unwrap();
    let expected = session.project().mixer.clone();
    session.new_project().unwrap();
    processor.process(&mut [0.0; 128], 2);
    c.lock().unwrap().check_health();
    let loaded = grooviq_project::file::load_for_open(&path, &session.media_budget()).unwrap();
    let decoded = grooviq_project::decode_samples(loaded.loaded());
    session.open(&path, loaded, decoded).unwrap();
    assert_eq!(session.project().mixer, expected);
    assert!(!session.needs_confirmation());
    session.save(None, dir.path()).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), original);
    processor.process(&mut [0.0; 128], 2);
    let mut c = c.lock().unwrap();
    assert!(c.reconfigure(
        &mut processor,
        engine::EngineConfig {
            sample_rate: 96_000.0
        }
    ));
    let before = (
        c.state().clone(),
        c.live(),
        c.mix_revision(),
        c.record_mark(),
    );
    assert!(!c.reconfigure(
        &mut processor,
        engine::EngineConfig {
            sample_rate: 384_000.0
        }
    ));
    assert_eq!(c.sample_rate(), 96_000.0);
    assert_eq!(
        (
            c.state().clone(),
            c.live(),
            c.mix_revision(),
            c.record_mark()
        ),
        before
    );
}

#[test]
fn refused_mixer_edits_preserve_undo_and_redo() {
    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 384_000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut session = Session::new(c.clone());
    mixer(
        &mut session,
        vec![Op::SetFader {
            track: IdRef::Id(0),
            level: Level::Db(-3.0),
            pan: 0.0,
        }],
    );
    let edited = session.project().mixer.clone();
    history(&mut session, true);
    let before = (
        session.view(),
        session.mixer_view(),
        c.lock().unwrap().state().clone(),
    );
    let stamp = session.mixer_view();
    {
        let mut controller = c.lock().unwrap();
        let bpm = controller.state().bpm;
        while controller.send(engine::Command::SetTempo { bpm }).is_ok() {}
    }
    assert!(matches!(
        session.edit_mixer(
            stamp.generation,
            stamp.revision,
            vec![Op::SetFader {
                track: IdRef::Id(0),
                level: Level::Db(-6.0),
                pan: 0.0
            }],
            Instant::now(),
        ),
        Err(grooviq_project::session::SessionError::Engine(
            engine::ControlError::Full
        ))
    ));
    assert_eq!(
        (
            session.view(),
            session.mixer_view(),
            c.lock().unwrap().state().clone()
        ),
        before
    );
    processor.process(&mut [0.0; 128], 2);
    c.lock().unwrap().check_health();
    let error = session
        .edit_mixer(
            stamp.generation,
            stamp.revision,
            delay_adds(),
            Instant::now(),
        )
        .unwrap_err()
        .to_string();
    assert!(
        error.contains("delay") && error.contains("384000"),
        "{error}"
    );
    assert_eq!(
        (
            session.view(),
            session.mixer_view(),
            c.lock().unwrap().state().clone()
        ),
        before
    );
    history(&mut session, false);
    assert_eq!(session.project().mixer, edited);
    history(&mut session, true);
    assert_eq!(session.project().mixer, before.1.mixer);
}

#[test]
fn mix_transition_busy_keeps_the_saved_session_and_history() {
    for reroute in [false, true] {
        let (c, mut processor) = engine::engine(engine::EngineConfig {
            sample_rate: 48_000.0,
        });
        let c = Arc::new(Mutex::new(c));
        let mut session = Session::new(c.clone());
        // Keep an explicit bus so deleting the last insert does not leave Routed mode.
        mixer(
            &mut session,
            vec![Op::CreateTrack {
                name: "Bus".into(),
                output: IdRef::Id(0),
            }],
        );
        let op = if reroute {
            let bus = session.project().mixer.tracks[1].id;
            mixer(
                &mut session,
                vec![Op::CreateTrack {
                    name: "Program".into(),
                    output: IdRef::Id(0),
                }],
            );
            Op::SetOutput {
                track: IdRef::Id(session.project().mixer.tracks[2].id),
                output: IdRef::Id(bus),
            }
        } else {
            mixer(
                &mut session,
                vec![Op::AddInsert {
                    track: IdRef::Id(0),
                    index: 0,
                    device: "utility".into(),
                    params: grooviq_dsp::utility::SPEC
                        .iter()
                        .map(|&(_, _, default)| default)
                        .collect(),
                    preset: None,
                }],
            );
            let insert = session.project().mixer.tracks[0].inserts[0].id;
            Op::RemoveInsert {
                insert: IdRef::Id(insert),
            }
        };
        let previous = session.project().mixer.clone();
        let mut block = [0.0; engine::BLOCK * 2];
        processor.process(&mut block, 2);

        let stamp = mixer(&mut session, vec![op]).state;
        let dir = tempfile::tempdir().unwrap();
        session
            .save(
                Some(&dir.path().join("busy.grooviq")),
                &dir.path().join("backups"),
            )
            .unwrap();
        let before = session.view();
        let histories = session.history_usage();
        assert!(!before.dirty);
        let mirrored = {
            let c = c.lock().unwrap();
            (c.mix_revision(), c.state().clone())
        };
        for _ in 0..2 {
            let refusal = session
                .step_project_history(stamp.generation, stamp.revision, true, Instant::now())
                .unwrap_err();
            assert_eq!(
                refusal.message,
                grooviq_project::session::SessionError::Engine(engine::ControlError::Busy)
                    .to_string()
            );
            assert_eq!(session.view(), before);
            assert_eq!(session.mixer_view(), stamp);
            assert_eq!(session.history_usage(), histories);
            let c = c.lock().unwrap();
            assert_eq!((c.mix_revision(), c.state()), (mirrored.0, &mirrored.1));
            drop(c);
            // The second attempt follows the install receipt, while audio still owns the tail.
            processor.process(&mut block, 2);
        }
        for _ in 0..2 {
            processor.process(&mut block, 2);
        }
        history(&mut session, true);
        assert_eq!(session.project().mixer, previous);
        assert!(session.view().dirty);
    }
}

#[test]
fn over_budget_open_and_restore_do_not_disarm_recording() {
    let mut project = Project::new();
    grooviq_project::mixer_edit::apply(&mut project, delay_adds()).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("Delay chain.grooviq");
    grooviq_project::save(&project, &HashMap::new(), &path).unwrap();

    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 384_000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut session = Session::new(c.clone());
    session.add_synth_channel("Init", Instant::now()).unwrap();
    session.play().unwrap();
    session.set_recording(true).unwrap();
    processor.process(&mut [0.0; 128], 2);
    let before = (
        session.view(),
        session.mixer_view(),
        c.lock().unwrap().state().clone(),
    );
    let mark = c.lock().unwrap().record_mark();
    assert!(c.lock().unwrap().live().playing);
    for recover in [false, true] {
        let loaded = grooviq_project::load(&path).unwrap();
        let decoded = grooviq_project::decode_samples(&loaded);
        let error = if recover {
            session.open_recovered(Some(&path), loaded, decoded, Instant::now())
        } else {
            session.open(&path, loaded, decoded)
        }
        .unwrap_err()
        .to_string();
        assert!(
            error.contains("delay") && error.contains("384000"),
            "{error}"
        );
        processor.process(&mut [0.0; 128], 2);
        let c = c.lock().unwrap();
        assert!(c.live().playing);
        assert!(c.recording_armed());
        assert_eq!(c.record_mark(), mark);
        assert_eq!(
            (session.view(), session.mixer_view(), c.state().clone()),
            before
        );
    }
}

#[test]
fn over_budget_export_keeps_the_target_and_stale_part() {
    use std::fs::{self, File, FileTimes};
    use std::sync::atomic::AtomicBool;
    use std::time::{Duration, SystemTime};

    let mut project = Project::new();
    grooviq_project::mixer_edit::apply(&mut project, delay_adds()).unwrap();
    let state = engine_state(&project, &HashMap::new()).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("delay.wav");
    let stale = dir
        .path()
        .join(".delay.wav.grooviq-1-0123456789abcdef.part");
    fs::write(&path, b"existing target").unwrap();
    fs::write(&stale, b"old partial").unwrap();
    File::options()
        .write(true)
        .open(&stale)
        .unwrap()
        .set_times(FileTimes::new().set_modified(SystemTime::now() - Duration::from_secs(1_200)))
        .unwrap();
    let error = engine::export_wav(
        state,
        &engine::ExportOptions {
            sample_rate: 384_000,
            ..Default::default()
        },
        &path,
        &mut |_| panic!("refused export rendered audio"),
        &AtomicBool::new(false),
    )
    .unwrap_err()
    .to_string();
    assert!(
        error.contains("delay") && error.contains("384000"),
        "{error}"
    );
    assert_eq!(fs::read(&path).unwrap(), b"existing target");
    assert_eq!(fs::read(&stale).unwrap(), b"old partial");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[test]
fn half_time_edits_undo_and_reopen_with_the_same_audio() {
    let (controller, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(controller)));
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("slow.grooviq");
    let loaded = audio_fixture(true);
    let decoded = grooviq_project::decode_samples(&loaded);
    session.open(&path, loaded, decoded).unwrap();
    let dry = sound(&session);
    mixer(
        &mut session,
        vec![Op::AddInsert {
            track: IdRef::Id(0),
            index: 0,
            device: "half_time".into(),
            params: grooviq_dsp::half_time::SPEC.map(|s| s.2).to_vec(),
            preset: None,
        }],
    );
    let initial = sound(&session);
    assert_ne!(initial, dry);
    let slot = session.project().mixer.tracks[0].inserts[0].id;
    let mut params: Vec<_> = grooviq_dsp::preset("half_time", "Low Orbit")
        .unwrap()
        .into_iter()
        .map(|(_, value)| value)
        .collect();
    let set = |params, preset| Op::SetInsert {
        insert: IdRef::Id(slot),
        params,
        preset,
    };
    mixer(
        &mut session,
        vec![set(params.clone(), Some("Low Orbit".into()))],
    );
    let orbit = sound(&session);
    assert_ne!(orbit, initial);
    params[3] = 0.4;
    mixer(&mut session, vec![set(params, None)]);
    let custom = sound(&session);
    assert_ne!(custom, orbit);
    let saved = session.project().mixer.tracks[0].inserts[0].clone();
    for (undo, expected) in [
        (true, &orbit),
        (true, &initial),
        (true, &dry),
        (false, &initial),
        (false, &orbit),
        (false, &custom),
    ] {
        processor.process(&mut [0.0; engine::BLOCK * 16], 2);
        history(&mut session, undo);
        assert_eq!(&sound(&session), expected);
    }
    let job = session.begin_save(Some(&path)).unwrap();
    let result = job.write(&dir.path().join("backups"));
    session.end_save(&job, result).unwrap();
    let loaded = grooviq_project::load(&path).unwrap();
    let decoded = grooviq_project::decode_samples(&loaded);
    session.open(&path, loaded, decoded).unwrap();
    assert_eq!(session.project().mixer.tracks[0].inserts[0], saved);
    assert_eq!(sound(&session), custom);
}

#[test]
fn reverb_seeds_survive_insert_undo_redo_and_exact_reopen_export() {
    let (c, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(c)));
    let dir = tempfile::tempdir().unwrap();
    let project_path = dir.path().join("reverbs.grooviq");
    let loaded = audio_fixture(true);
    let decoded = grooviq_project::decode_samples(&loaded);
    session.open(&project_path, loaded, decoded).unwrap();

    let params: Vec<_> = grooviq_dsp::algorithmic_reverb::SPEC
        .iter()
        .map(|&(_, _, default)| default)
        .collect();
    for index in 0..2 {
        mixer(
            &mut session,
            vec![Op::AddInsert {
                track: IdRef::Id(0),
                index,
                device: "algorithmic_reverb".into(),
                params: params.clone(),
                preset: None,
            }],
        );
    }
    let seeds = |s: &Session| {
        s.project().mixer.tracks[0]
            .inserts
            .iter()
            .map(|insert| insert.seed)
            .collect::<Vec<_>>()
    };
    let expected = seeds(&session);
    assert_ne!(expected[0] & 0xffff, expected[1] & 0xffff);
    assert!(expected.iter().all(|&seed| seed > 1_u64 << 53));
    history(&mut session, true);
    assert_eq!(seeds(&session), [expected[0]]);
    processor.process(&mut [0.0; engine::BLOCK * 8], 2);
    history(&mut session, false);
    assert_eq!(seeds(&session), expected);

    let export = |s: &Session, filename: &str| {
        let path = dir.path().join(filename);
        let options = engine::ExportOptions {
            sample_rate: 48_000,
            format: engine::WavFormat::Float32,
            max_tail_seconds: 0.25,
            ..Default::default()
        };
        let report = engine::export_wav(
            s.checked_export_state().unwrap(),
            &options,
            &path,
            &mut |_| {},
            &std::sync::atomic::AtomicBool::new(false),
        )
        .unwrap();
        assert!(report.frames > FRAMES as u64, "rendered reverb tail");
        std::fs::read(path).unwrap()
    };
    let before = export(&session, "before.wav");
    let job = session.begin_save(Some(&project_path)).unwrap();
    let result = job.write(&dir.path().join("backups"));
    session.end_save(&job, result).unwrap();

    let loaded = grooviq_project::load(&project_path).unwrap();
    let decoded = grooviq_project::decode_samples(&loaded);
    session.open(&project_path, loaded, decoded).unwrap();
    assert_eq!(seeds(&session), expected);
    assert!(
        export(&session, "after.wav") == before,
        "reopened export bytes differ"
    );
}

const KEY_PRE: SidechainKey = SidechainKey {
    from: 2,
    to: 1,
    tap: Tap::Pre,
};
const KEY_POST: SidechainKey = SidechainKey {
    tap: Tap::Post,
    ..KEY_PRE
};

fn assign_key(key: SidechainKey, previous: Option<SidechainKey>) -> Op {
    Op::SetSidechain {
        previous,
        from: IdRef::Id(key.from),
        to: IdRef::Id(key.to),
        tap: key.tap,
    }
}

fn mute_key(sidechain: SidechainKey, muted: bool) -> Op {
    Op::SetSidechainMute { sidechain, muted }
}

fn detector_fixture() -> Loaded {
    let mut loaded = audio_fixture(true);
    let mut key = loaded.project.arrangement.clips[0].clone();
    key.id = 6;
    key.track = 3;
    loaded.project.next_id = 7;
    loaded.project.arrangement.clips.push(key);
    loaded
}

fn configure_detector(session: &mut Session) -> Vec<f32> {
    let mut saved_bank = COMP_PARAMS;
    saved_bank[7] = 0.0;
    mixer(
        session,
        vec![
            Op::CreateTrack {
                name: "Program".into(),
                output: IdRef::Id(0),
            },
            Op::CreateTrack {
                name: "Key".into(),
                output: IdRef::Id(0),
            },
            Op::Assign {
                source: SourceKey::AudioTrack(2),
                destination: IdRef::Created(0),
            },
            Op::Assign {
                source: SourceKey::AudioTrack(3),
                destination: IdRef::Created(1),
            },
            Op::SetFader {
                track: IdRef::Created(1),
                level: Level::Db(-6.0),
                pan: 1.0,
            },
            Op::AddInsert {
                track: IdRef::Created(0),
                index: 0,
                device: "comp".into(),
                params: saved_bank.to_vec(),
                preset: Some("Saved settings".into()),
            },
        ],
    );
    sound(session)
}

fn left_rms(pcm: &[f32]) -> f32 {
    let tail = &pcm[pcm.len() / 2..];
    let mean = tail.iter().step_by(2).map(|v| v * v).sum::<f32>() / (tail.len() / 2) as f32;
    mean.sqrt()
}

#[test]
fn compressor_key_pcm_follows_individual_feeds_and_restores_the_saved_bank() {
    let (controller, _processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(controller)));
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("detector.grooviq");
    let loaded = detector_fixture();
    let decoded = grooviq_project::decode_samples(&loaded);
    session.open(&path, loaded, decoded).unwrap();
    let self_keyed = configure_detector(&mut session);
    let saved = session.project().mixer.tracks[1].inserts[0].clone();
    // Insert the feeds in reverse key order to exercise sorting independently of row order.
    mixer(
        &mut session,
        vec![assign_key(KEY_POST, None), assign_key(KEY_PRE, None)],
    );
    let default_on = sound(&session);
    let default_rms = left_rms(&default_on);
    let self_rms = left_rms(&self_keyed);
    assert!(
        default_rms < 0.8 * self_rms,
        "two assigned taps ({default_rms}) should compress harder than the program alone ({self_rms})"
    );

    mixer(
        &mut session,
        vec![Op::SetTrackMute {
            track: IdRef::Id(2),
            mute: true,
        }],
    );
    let source_muted = sound(&session);
    // The key's audible output was hard right. Both taps must still key the compressor.
    assert!(
        default_on
            .iter()
            .step_by(2)
            .eq(source_muted.iter().step_by(2))
    );
    assert_ne!(default_on, source_muted);
    mixer(
        &mut session,
        vec![
            Op::SetTrackMute {
                track: IdRef::Id(2),
                mute: false,
            },
            Op::SetTrackSolo {
                track: IdRef::Id(1),
                solo: true,
            },
        ],
    );
    assert_eq!(sound(&session), source_muted);

    mixer(&mut session, vec![mute_key(KEY_PRE, true)]);
    let post_only = sound(&session);
    mixer(
        &mut session,
        vec![mute_key(KEY_PRE, false), mute_key(KEY_POST, true)],
    );
    let pre_only = sound(&session);
    mixer(&mut session, vec![mute_key(KEY_PRE, true)]);
    let connected_silence = sound(&session);
    assert!(left_rms(&source_muted) < left_rms(&pre_only));
    assert!(left_rms(&pre_only) < 0.8 * left_rms(&post_only));
    assert!(0.5 * left_rms(&connected_silence) > left_rms(&post_only));
    assert!(0.5 * left_rms(&connected_silence) > left_rms(&self_keyed));

    mixer(
        &mut session,
        vec![mute_key(KEY_PRE, false), mute_key(KEY_POST, false)],
    );
    assert_eq!(sound(&session), source_muted);
    mixer(
        &mut session,
        vec![Op::SetInsertBypass {
            insert: IdRef::Id(1),
            bypass: true,
        }],
    );
    assert_eq!(sound(&session), connected_silence);
    history(&mut session, true);
    assert_eq!(sound(&session), source_muted);
    assert_eq!(session.project().mixer.tracks[1].inserts[0], saved);

    mixer(&mut session, vec![mute_key(KEY_PRE, true)]);
    assert_eq!(sound(&session), post_only);
    let stored = session.project().mixer.clone();
    let job = session.begin_save(Some(&path)).unwrap();
    let written = job.write(&dir.path().join("backups"));
    session.end_save(&job, written).unwrap();
    let mut zip = zip::ZipArchive::new(std::fs::File::open(&path).unwrap()).unwrap();
    let json: serde_json::Value =
        serde_json::from_reader(zip.by_name("project.json").unwrap()).unwrap();
    assert_eq!(
        json["mixer"]["sidechains"],
        serde_json::json!([
            {"from": 2, "to": 1, "tap": "post"},
            {"from": 2, "to": 1, "tap": "pre", "muted": true},
        ])
    );
    drop(zip);
    let loaded = grooviq_project::load(&path).unwrap();
    assert_eq!(loaded.project.mixer, stored);
    let decoded = grooviq_project::decode_samples(&loaded);
    session.open(&path, loaded, decoded).unwrap();
    assert_eq!(sound(&session), post_only);

    let root = dir.path().join("recovery");
    let (recovery, _) = grooviq_project::recovery::RecoveryDir::start(&root).unwrap();
    recovery
        .write_autosave(session.project(), &job.samples, Some(&path))
        .unwrap();
    drop(recovery);
    let (_recovery, entries) = grooviq_project::recovery::RecoveryDir::start(&root).unwrap();
    let [entry] = entries.as_slice() else {
        panic!("expected one recovery file")
    };
    let loaded = grooviq_project::load(&entry.file).unwrap();
    assert_eq!(loaded.project.mixer, stored);
    let decoded = grooviq_project::decode_samples(&loaded);
    session
        .open_recovered(entry.original.as_deref(), loaded, decoded, Instant::now())
        .unwrap();
    assert_eq!(sound(&session), post_only);

    mixer(
        &mut session,
        vec![
            Op::DeleteSidechain {
                sidechain: KEY_POST,
            },
            Op::DeleteSidechain { sidechain: KEY_PRE },
            Op::SetTrackSolo {
                track: IdRef::Id(1),
                solo: false,
            },
        ],
    );
    assert_eq!(sound(&session), self_keyed);
    assert_eq!(session.project().mixer.tracks[1].inserts[0], saved);
}

#[test]
fn stamped_detector_history_and_refusals_use_the_complete_key() {
    let (controller, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let controller = Arc::new(Mutex::new(controller));
    let mut session = Session::new(controller.clone());
    let loaded = detector_fixture();
    let decoded = grooviq_project::decode_samples(&loaded);
    session
        .open("detector.grooviq".as_ref(), loaded, decoded)
        .unwrap();
    configure_detector(&mut session);
    mixer(&mut session, vec![assign_key(KEY_PRE, None)]);
    let unmuted = session.mixer_view();
    let history_before_mute = session.history_usage().0;
    let muted = mixer(&mut session, vec![mute_key(KEY_PRE, true)]).state;
    assert!(muted.mixer.sidechains[0].muted);
    assert_eq!(session.history_usage().0, history_before_mute + 1);
    assert_eq!(muted.revision, unmuted.revision + 1);

    let assert_refused = |session: &mut Session, stamp: (u64, u64), ops| {
        let before = (
            session.mixer_view(),
            session.history_usage(),
            session.view(),
        );
        let engine_before = {
            let ctl = controller.lock().unwrap();
            (ctl.mix_revision(), ctl.state().clone())
        };
        session
            .edit_mixer(stamp.0, stamp.1, ops, Instant::now())
            .unwrap_err();
        assert_eq!(
            (
                session.mixer_view(),
                session.history_usage(),
                session.view()
            ),
            before
        );
        let ctl = controller.lock().unwrap();
        assert_eq!((ctl.mix_revision(), ctl.state().clone()), engine_before);
    };
    assert_refused(
        &mut session,
        (unmuted.generation, unmuted.revision),
        vec![mute_key(KEY_PRE, false)],
    );
    let stamp = session.mixer_stamp();
    assert_refused(&mut session, stamp, vec![mute_key(KEY_POST, false)]);
    let wrong_insert = SidechainKey { to: 2, ..KEY_PRE };
    assert_refused(
        &mut session,
        stamp,
        vec![Op::DeleteSidechain {
            sidechain: wrong_insert,
        }],
    );
    let wrong_source = SidechainKey { from: 1, ..KEY_PRE };
    assert_refused(
        &mut session,
        stamp,
        vec![assign_key(KEY_POST, Some(wrong_source))],
    );
    while controller
        .lock()
        .unwrap()
        .send(engine::Command::Stop)
        .is_ok()
    {}
    assert_refused(&mut session, stamp, vec![mute_key(KEY_PRE, false)]);
    processor.process(&mut [0.0; 128], 2);

    // Even the only, muted detector edge still prevents the reverse main route.
    assert_refused(
        &mut session,
        stamp,
        vec![Op::SetOutput {
            track: IdRef::Id(1),
            output: IdRef::Id(2),
        }],
    );
    let cyclic_key = SidechainKey { from: 0, ..KEY_PRE };
    assert_refused(
        &mut session,
        stamp,
        vec![assign_key(cyclic_key, Some(KEY_PRE))],
    );

    let no_op = mixer(&mut session, vec![assign_key(KEY_PRE, Some(KEY_PRE))]);
    assert!(!no_op.changed);
    assert_eq!(no_op.state, muted);
    history(&mut session, true);
    assert_eq!(session.project().mixer, unmuted.mixer);
    history(&mut session, false);
    assert_eq!(session.project().mixer, muted.mixer);

    let retargeted = mixer(&mut session, vec![assign_key(KEY_POST, Some(KEY_PRE))]).state;
    assert_eq!(retargeted.mixer.sidechains[0].key(), KEY_POST);
    assert!(retargeted.mixer.sidechains[0].muted);
    let stamp = session.mixer_stamp();
    assert_refused(
        &mut session,
        stamp,
        vec![Op::DeleteSidechain { sidechain: KEY_PRE }],
    );
    history(&mut session, true);
    assert_eq!(session.project().mixer, muted.mixer);
    history(&mut session, false);
    assert_eq!(session.project().mixer, retargeted.mixer);

    mixer(&mut session, vec![assign_key(KEY_PRE, None)]);
    let stamp = session.mixer_stamp();
    assert_refused(
        &mut session,
        stamp,
        vec![assign_key(KEY_PRE, Some(KEY_POST))],
    );
    mixer(
        &mut session,
        vec![Op::DeleteSidechain {
            sidechain: KEY_POST,
        }],
    );
    let rows = &session.project().mixer.sidechains;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].key(), KEY_PRE);
    assert!(!rows[0].muted);
    history(&mut session, true);
    let rows = &session.project().mixer.sidechains;
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().any(|row| row.key() == KEY_POST && row.muted));
}

#[test]
fn engine_strip_budget_falls_back_without_spending_an_id_or_a_history_step() {
    let (mut controller, _processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    controller.refuse_next_strip_for_budget();
    let controller = Arc::new(Mutex::new(controller));
    let mut s = Session::new(controller.clone());
    let fixture = audio_fixture(false);
    let decoded = grooviq_project::decode_samples(&fixture);
    let sample = &decoded.samples[&4];
    let view = s
        .add_channel(
            "Kick.wav".as_ref(),
            fixture.samples[&4].clone(),
            sample.clone(),
            Instant::now(),
        )
        .unwrap();
    let id = view.channels[0].id;
    assert_eq!(view.mixer_fallback, Some(id));
    assert!(Arc::ptr_eq(&s.sample(id).unwrap(), sample));
    assert_eq!(s.project().mixer, Mixer::default());
    assert_eq!(s.history_usage().0, 1);
    assert_eq!(
        controller.lock().unwrap().state().mix,
        live::MixSetup::LegacyDirect
    );
    assert!(s.view().mixer_fallback.is_none());
    history(&mut s, true);
    assert!(s.project().channels.is_empty());
    history(&mut s, false);
    assert_eq!(s.project().mixer, Mixer::default());
    assert!(Arc::ptr_eq(&s.sample(id).unwrap(), sample));
}

fn open_expanded_routing(s: &mut Session) -> Mixer {
    let mut project = Project::new();
    // Two system sources, the new channel and its removal alias use the last
    // four nodes. The strip alone would push the compiled graph over budget.
    let count = live::Budget::default().nodes as u32 - 4;
    let m = &mut project.mixer;
    m.mode = Mode::Routed;
    m.tracks.extend((1..count).map(|id| Track {
        id,
        name: format!("Bus {id}"),
        output: Some(0),
        ..Track::master()
    }));
    m.next_track_id = count;
    let before = m.clone();
    s.open(
        "full.grooviq".as_ref(),
        Loaded {
            project,
            samples: HashMap::new(),
            warnings: vec![],
        },
        Default::default(),
    )
    .unwrap();
    before
}

#[test]
fn expanded_routing_limit_keeps_the_channel_on_master_and_preserves_every_existing_track() {
    let (controller, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut s = Session::new(Arc::new(Mutex::new(controller)));
    let before = open_expanded_routing(&mut s);
    processor.process(&mut [0.0; 128], 2);
    let view = s.add_synth_channel("Init", Instant::now()).unwrap();
    assert_eq!(view.mixer_fallback, Some(view.channels[0].id));
    assert!(view.channels[0].mixer_track.is_none());
    assert_eq!(s.project().mixer, before);
    assert_eq!(s.history_usage().0, 1);
}

#[test]
fn redo_on_full_master_while_the_previous_sampler_is_fading() {
    let (controller, mut processor) = engine::engine(engine::EngineConfig {
        sample_rate: 48_000.0,
    });
    let controller = Arc::new(Mutex::new(controller));
    let mut s = Session::new(controller.clone());
    let routes = open_expanded_routing(&mut s);
    let block = &mut [0.0; 128];
    processor.process(block, 2);
    let fixture = audio_fixture(false);
    let decoded = grooviq_project::decode_samples(&fixture);
    let sample = &decoded.samples[&4];
    let view = s
        .add_channel(
            "Kick.wav".as_ref(),
            fixture.samples[&4].clone(),
            sample.clone(),
            Instant::now(),
        )
        .unwrap();
    let id = view.channels[0].id;
    assert_eq!(view.mixer_fallback, Some(id));
    let added = s.project().clone();
    let instance = || {
        controller
            .lock()
            .unwrap()
            .channel_instance(engine::ChannelId(id))
            .unwrap()
    };
    let original = instance();
    let undo = s.history_head(true).unwrap();
    processor.process(block, 2);
    history(&mut s, true);
    processor.process(block, 2);
    assert!(s.project().channels.is_empty());
    assert_eq!(s.project().mixer, routes);
    let redo = s.history_head(false).unwrap();
    s.step_history_head(s.generation(), false, &redo.token, Instant::now())
        .unwrap();
    assert_eq!(s.project(), &added);
    assert_eq!(s.project().mixer, routes);
    assert!(Arc::ptr_eq(&s.sample(id).unwrap(), sample));
    assert_ne!(instance(), original);
    assert_eq!(s.history_head(true).unwrap(), undo);
    assert!(s.history_head(false).is_none());
    processor.process(block, 2);
    assert!(block.iter().all(|&x| x == 0.0));
}

#[test]
fn auto_strip_keeps_solo_and_every_incoming_or_outgoing_connection() {
    let strip = IdRef::Id(1);
    let bus = IdRef::Created(0);
    for links in [
        vec![Op::SetTrackSolo {
            track: strip,
            solo: true,
        }],
        vec![Op::CreateSend {
            from: strip,
            to: bus,
            tap: Tap::Post,
            gain: 0.0,
        }],
        vec![Op::CreateSend {
            from: bus,
            to: strip,
            tap: Tap::Pre,
            gain: 0.25,
        }],
        vec![Op::SetOutput {
            track: bus,
            output: strip,
        }],
        vec![Op::SetOutput {
            track: strip,
            output: bus,
        }],
        vec![
            Op::AddInsert {
                track: bus,
                index: 0,
                device: "comp".into(),
                preset: None,
                params: grooviq_dsp::comp::SPEC
                    .iter()
                    .map(|&(_, _, default)| default)
                    .collect(),
            },
            Op::SetSidechain {
                previous: None,
                from: strip,
                to: IdRef::Created(1),
                tap: Tap::Pre,
            },
        ],
    ] {
        let (c, _p) = engine::engine(engine::EngineConfig {
            sample_rate: 48_000.0,
        });
        let mut s = Session::new(Arc::new(Mutex::new(c)));
        let now = Instant::now();
        let channel = s.add_synth_channel("Init", now).unwrap().channels[0].id;
        let mut ops = vec![Op::CreateTrack {
            name: "Bus".into(),
            output: IdRef::Id(0),
        }];
        ops.extend(links);
        mixer(&mut s, ops);
        let before = s.project().mixer.clone();
        let mut kept = before.clone();
        kept.sources.clear();
        kept.tracks[1].auto_channel = None;
        s.apply(
            grooviq_project::session::Edit::RemoveChannel { channel },
            now,
        )
        .unwrap();
        assert_eq!(s.project().mixer, kept);
        history(&mut s, true);
        assert_eq!(s.project().mixer, before);
    }
}

mod step_audibility {
    use super::*;
    use engine::{ChannelId, Command, EngineConfig, SeqNote};
    use grooviq_project::session::Edit;
    use serde_json::json;

    const RATE: EngineConfig = EngineConfig {
        sample_rate: 48_000.0,
    };

    fn song() -> Loaded {
        let mut loaded = audio_fixture(false);
        let mut project = Project::new();
        for id in 1..=6 {
            let mut channel: grooviq_project::Channel = serde_json::from_value(json!({
                "id":id, "name":format!("Voice {id}"), "instrument":if id<=3 {"synth"} else {"sampler"}
            })).unwrap();
            // The fourth sample is decoded, the fifth has no reference and the sixth is missing.
            if id == 4 || id == 6 {
                channel.sample = Some(SampleRef {
                    path: format!("{id}.wav").into(),
                    file: None,
                });
            }
            project.channels.push(channel);
        }
        project.next_id = 7;
        let mix = &mut project.mixer;
        mix.mode = Mode::Routed;
        // A three-bus chain plus an independent muted destination.
        for (id, output) in [(1, 2), (2, 3), (3, 0), (4, 0)] {
            mix.tracks.push(Track {
                id,
                name: format!("Bus {id}"),
                output: Some(output),
                mute: id == 4,
                ..Track::master()
            });
        }
        mix.next_track_id = 5;
        for (channel, destination) in [(1, 1), (2, 3), (4, 2)] {
            mix.sources.push(Assignment {
                source: SourceKey::Channel(channel),
                destination,
            });
        }
        loaded.project = project;
        loaded
    }

    fn open(s: &mut Session, loaded: Loaded) {
        let decoded = grooviq_project::decode_samples(&loaded);
        s.open("steps.grooviq".as_ref(), loaded, decoded).unwrap();
    }

    fn assert_hits(s: &Session, expected: [bool; 4]) {
        let channels = s.view().channels;
        let mut expected = expected.to_vec();
        expected.extend([false, false]);
        assert_eq!(
            channels.iter().map(|c| c.step_audible).collect::<Vec<_>>(),
            expected
        );
        for channel in channels {
            // Isolate only the note. All channels and their solo states must stay installed.
            let mut state = s.checked_export_state().unwrap();
            state.pattern.notes = vec![SeqNote {
                channel: ChannelId(channel.id),
                tick: 0,
                key: 60,
                length: 240,
                velocity: 0.8,
                slide: false,
            }];
            let audio = engine::render_offline_with(RATE, state, &[(0, Command::Play)], 2048, 64);
            assert!(audio.iter().all(|v| v.is_finite()));
            assert_eq!(
                audio.iter().any(|&v| v != 0.0),
                channel.step_audible,
                "channel {}",
                channel.id
            );
        }
    }

    #[test]
    fn step_audible_matches_offline_hits_across_routes_and_history() {
        let (controller, mut processor) = engine::engine(RATE);
        let mut s = Session::new(Arc::new(Mutex::new(controller)));
        open(&mut s, song());
        let all = [true; 4];
        assert_hits(&s, all);
        let mut settle = || processor.process(&mut [0.0; 4096], 2);
        settle();
        for (ops, expected) in [
            (
                vec![Op::SetTrackMute {
                    track: IdRef::Id(0),
                    mute: true,
                }],
                [false; 4],
            ),
            // No mute anywhere: a solo alone must still close unrelated paths.
            (
                vec![
                    Op::SetTrackMute {
                        track: IdRef::Id(4),
                        mute: false,
                    },
                    Op::SetTrackSolo {
                        track: IdRef::Id(2),
                        solo: true,
                    },
                ],
                [true, false, false, true],
            ),
            (
                vec![Op::SetTrackSolo {
                    track: IdRef::Id(2),
                    solo: true,
                }],
                [true, false, false, true],
            ),
            (
                vec![Op::SetTrackMute {
                    track: IdRef::Id(2),
                    mute: true,
                }],
                [false, true, true, false],
            ),
            (
                vec![Op::SetTrackMute {
                    track: IdRef::Id(1),
                    mute: true,
                }],
                [false, true, true, true],
            ),
            (
                vec![Op::Assign {
                    source: SourceKey::Channel(2),
                    destination: IdRef::Id(4),
                }],
                [true, false, true, true],
            ),
        ] {
            mixer(&mut s, ops);
            settle();
            assert_hits(&s, expected);
            history(&mut s, true);
            settle();
            assert_hits(&s, all);
            history(&mut s, false);
            settle();
            assert_hits(&s, expected);
            history(&mut s, true);
            settle();
        }

        mixer(
            &mut s,
            vec![Op::Assign {
                source: SourceKey::Channel(2),
                destination: IdRef::Id(4),
            }],
        );
        settle();
        mixer(
            &mut s,
            vec![Op::DeleteTrack {
                track: IdRef::Id(4),
            }],
        );
        settle();
        assert_hits(&s, all);
        history(&mut s, true);
        settle();
        assert_hits(&s, [true, false, true, true]);

        // Refusing a cycle must also discard the unmute in the same batch.
        let (generation, revision) = s.mixer_stamp();
        assert!(
            s.edit_mixer(
                generation,
                revision,
                vec![
                    Op::SetTrackMute {
                        track: IdRef::Id(4),
                        mute: false
                    },
                    Op::SetOutput {
                        track: IdRef::Id(3),
                        output: IdRef::Id(1)
                    }
                ],
                Instant::now()
            )
            .is_err()
        );
        assert_hits(&s, [true, false, true, true]);
        let mut direct = song();
        direct.project.mixer = Mixer::default();
        open(&mut s, direct);
        assert_hits(&s, all);
    }

    #[test]
    fn step_audible_keeps_the_accepted_mix_if_the_command_queue_is_full() {
        let (controller, mut processor) = engine::engine(RATE);
        let controller = Arc::new(Mutex::new(controller));
        let mut s = Session::new(controller.clone());
        open(&mut s, song());
        processor.process(&mut [0.; 4096], 2);
        let before = s.view();
        let (generation, revision) = s.mixer_stamp();
        while controller.lock().unwrap().send(Command::Stop).is_ok() {}
        let mute = Op::SetTrackMute {
            track: IdRef::Id(2),
            mute: true,
        };
        assert!(
            s.edit_mixer(generation, revision, vec![mute.clone()], Instant::now())
                .is_err()
        );
        assert_eq!(s.view(), before);
        processor.process(&mut [0.; 4096], 2);
        mixer(&mut s, vec![mute]);
        assert_hits(&s, [false, true, true, false]);
    }

    #[test]
    fn step_audible_follows_sends_but_not_detectors() {
        for tap in [Tap::Pre, Tap::Post] {
            let (controller, mut processor) = engine::engine(RATE);
            let mut s = Session::new(Arc::new(Mutex::new(controller)));
            let mut loaded = song();
            loaded.project.mixer.tracks[2].mute = true;
            open(&mut s, loaded);
            assert_hits(&s, [false, true, true, false]);
            processor.process(&mut [0.; 4096], 2);
            mixer(
                &mut s,
                vec![
                    Op::AddInsert {
                        track: IdRef::Id(3),
                        index: 0,
                        device: "comp".into(),
                        params: COMP_PARAMS.to_vec(),
                        preset: None,
                    },
                    Op::SetSidechain {
                        previous: None,
                        from: IdRef::Id(1),
                        to: IdRef::Created(0),
                        tap,
                    },
                ],
            );
            assert_hits(&s, [false, true, true, false]);
            processor.process(&mut [0.; 4096], 2);
            mixer(
                &mut s,
                vec![Op::CreateSend {
                    from: IdRef::Id(1),
                    to: IdRef::Id(3),
                    tap,
                    gain: 0.5,
                }],
            );
            assert_hits(&s, [true, true, true, false]);
            processor.process(&mut [0.; 4096], 2);
            history(&mut s, true);
            assert_hits(&s, [false, true, true, false]);
        }
    }

    #[test]
    fn step_audible_combines_rack_solo_and_sound_but_ignores_levels() {
        let (controller, mut processor) = engine::engine(RATE);
        let mut s = Session::new(Arc::new(Mutex::new(controller)));
        open(&mut s, song());
        processor.process(&mut [0.; 4096], 2);
        let mix = |mute, solo, volume| Edit::SetChannelMix {
            channel: 1,
            volume,
            pan: 0.,
            mute,
            solo,
        };
        s.apply(mix(true, true, 1.), Instant::now()).unwrap();
        assert_hits(&s, [false; 4]);
        s.apply(mix(false, true, 1.), Instant::now()).unwrap();
        assert_hits(&s, [true, false, false, false]);
        s.apply(mix(false, false, 0.), Instant::now()).unwrap();
        mixer(
            &mut s,
            vec![Op::SetFader {
                track: IdRef::Id(3),
                level: Level::Silence,
                pan: 0.,
            }],
        );
        assert!(s.view().channels.iter().take(4).all(|c| c.step_audible));
    }
}
