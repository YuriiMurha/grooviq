#[path = "common/history.rs"]
mod shared_history;
use grooviq_engine::{
    self as engine, AudioProcessor, Command, Controller, EngineConfig, SampleBuf,
};
use grooviq_project::{
    session::{Edit, Session},
    *,
};
use shared_history::step;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Instant,
};

fn rig(
    limit: usize,
) -> (
    Session,
    Arc<Mutex<Controller>>,
    AudioProcessor,
    tempfile::TempDir,
) {
    let (c, p) = engine::engine(EngineConfig {
        sample_rate: 48000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut s = Session::new(c.clone());
    s.set_song_note_limit(limit);
    let d = tempfile::tempdir().unwrap();
    let mut project = Project::new();
    project.bpm = 120.0;
    project.play_mode = PlayMode::Song;
    project.channels.push(
        serde_json::from_str(r#"{"id":1,"name":"Synth","color":0,"instrument":"synth"}"#).unwrap(),
    );
    project.arrangement.tracks.push(PlaylistTrack {
        id: 2,
        name: "T".into(),
        color: 0,
        mute: false,
    });
    project.arrangement.clips.push(Clip {
        id: 3,
        track: 2,
        name: "P".into(),
        start_tick: 0,
        muted: false,
        content: ClipContent::Pattern {
            pattern: 0,
            offset_tick: 0,
            length_ticks: 7680,
        },
    });
    project.arrangement.audio_assets.push(AudioAsset {
        id: 4,
        sample: SampleRef {
            path: "generated.wav".into(),
            file: None,
        },
        source_rate: 48000,
        source_frames: 48001,
        original_tempo: None,
        original_key: None,
    });
    project.arrangement.clips.push(Clip {
        id: 5,
        track: 2,
        name: "A".into(),
        start_tick: 1,
        muted: false,
        content: ClipContent::Audio {
            asset: 4,
            source_start: 0,
            source_end: 48001,
            gain: 1.0,
            reverse: false,
            fade_in: 0,
            fade_out: 0,
        },
    });
    project.next_id = 6;
    let sample = Arc::new(SampleBuf {
        rate: 48000.0,
        l: (0..48001).map(|n| n as f32 / 480_010.0).collect(),
        r: (0..48001).map(|n| n as f32 / 480_010.0).collect(),
    });
    s.open(
        &d.path().join("song.grooviq"),
        Loaded {
            project,
            samples: Default::default(),
            warnings: vec![],
        },
        DecodedSamples {
            samples: HashMap::from([(4, sample)]),
            warnings: vec![],
            missing: Default::default(),
        },
    )
    .unwrap();
    (s, c, p, d)
}

#[test]
fn session_compilation_is_atomic_at_expansion_and_queue_limits_and_history() {
    let (mut s, c, mut p, _d) = rig(2);
    p.process(&mut [0.0; 128], 2);
    s.apply(
        Edit::ToggleStep {
            channel: 1,
            step: 0,
        },
        Instant::now(),
    )
    .unwrap();
    assert_eq!(c.lock().unwrap().state().song.arrangement.notes.len(), 2);
    let before = s.project().clone();
    let view = s.view();
    let state = c.lock().unwrap().state().clone();
    assert!(
        s.apply(
            Edit::ToggleStep {
                channel: 1,
                step: 1
            },
            Instant::now()
        )
        .is_err()
    );
    assert_eq!(s.project(), &before);
    assert_eq!(s.view(), view);
    assert_eq!(c.lock().unwrap().state(), &state);
    while c
        .lock()
        .unwrap()
        .send(Command::SetTempo { bpm: 120.0 })
        .is_ok()
    {}
    assert!(step(&mut s, true, Instant::now()).is_err());
    assert_eq!(s.view(), view);
    assert_eq!(c.lock().unwrap().state(), &state);
    p.process(&mut [0.0; 128], 2);
    step(&mut s, true, Instant::now()).unwrap();
    assert!(c.lock().unwrap().state().song.arrangement.notes.is_empty());
    step(&mut s, false, Instant::now()).unwrap();
    assert_eq!(c.lock().unwrap().state().song.arrangement.notes.len(), 2);
}

#[test]
fn session_notes_and_tempo_reuse_audio_bank_and_export_actual_song() {
    let (mut s, c, mut p, _d) = rig(10);
    p.process(&mut [0.0; 128], 2);
    let bank = c.lock().unwrap().state().song.audio.clone();
    s.apply(
        Edit::ToggleStep {
            channel: 1,
            step: 0,
        },
        Instant::now(),
    )
    .unwrap();
    s.apply(Edit::SetTempo { bpm: 180.0 }, Instant::now())
        .unwrap();
    assert!(bank.shares_bank(&c.lock().unwrap().state().song.audio));
    let state = s.checked_export_state().unwrap();
    assert_eq!(state.playback_mode, engine::PlaybackMode::Song);
    assert_eq!(state.bpm, 180.0);
    assert_eq!(state.song.arrangement.notes.len(), 2);
    let sound = engine::render_offline_with(
        EngineConfig {
            sample_rate: 48000.0,
        },
        state,
        &[(0, Command::Play)],
        2048,
        64,
    );
    assert!(sound.iter().any(|v| *v != 0.0));
}

#[test]
fn overexpansion_open_replaces_old_song_and_repair_restores_play_and_export() {
    let (mut s, c, mut p, d) = rig(0);
    s.play().unwrap();
    p.process(&mut [0.0; 128], 2);
    let mut project = s.project().clone();
    project.patterns[0].notes.push(Note {
        id: 1,
        channel: 1,
        tick: 0,
        length: 240,
        key: 60,
        velocity: 0.8,
        slide: false,
    });
    project.patterns[0].next_note_id = 2;
    let generation = s.generation();
    s.open(
        &d.path().join("overflow.grooviq"),
        Loaded {
            project,
            samples: Default::default(),
            warnings: vec![],
        },
        DecodedSamples {
            samples: Default::default(),
            warnings: vec![],
            missing: Default::default(),
        },
    )
    .unwrap();
    assert_ne!(s.generation(), generation);
    assert!(s.song_error().is_some());
    assert!(s.play().is_err());
    assert!(s.checked_export_state().is_err());
    assert_eq!(c.lock().unwrap().state().song, engine::SongData::default());
    assert_eq!(
        c.lock().unwrap().state().playback_mode,
        engine::PlaybackMode::Pattern
    );
    let job = s
        .begin_save(Some(&d.path().join("editable.grooviq")))
        .unwrap();
    let result = job.write(&d.path().join("backups"));
    s.end_save(&job, result).unwrap();
    s.set_play_mode(PlayMode::Pattern, Instant::now()).unwrap();
    assert!(s.play().is_ok());
    assert!(s.set_play_mode(PlayMode::Song, Instant::now()).is_err());
    assert!(s.song_error().is_some());
    s.apply(
        Edit::ClearStep {
            channel: 1,
            step: 0,
        },
        Instant::now(),
    )
    .unwrap();
    assert!(s.song_error().is_none());
    assert!(!s.checked_export_state().unwrap().song.audio.is_empty());
    s.set_play_mode(PlayMode::Song, Instant::now()).unwrap();
    assert!(s.play().is_ok());
    assert!(s.checked_export_state().is_ok());
}

#[test]
fn a_single_pattern_resize_rebuilds_the_audio_bank_after_overexpansion() {
    let (mut s, c, _processor, d) = rig(1);
    let mut project = s.project().clone();
    project.patterns[0].notes.push(Note {
        id: 1,
        channel: 1,
        tick: 0,
        length: 240,
        key: 60,
        velocity: 0.8,
        slide: false,
    });
    project.patterns[0].next_note_id = 2;
    let sample = s.sample(4).unwrap();
    s.open(
        &d.path().join("overflow.grooviq"),
        Loaded {
            project,
            samples: Default::default(),
            warnings: vec![],
        },
        DecodedSamples {
            samples: HashMap::from([(4, sample)]),
            ..Default::default()
        },
    )
    .unwrap();
    // Two repetitions exceed the one-note limit, so Open installed an empty song.
    assert!(s.song_error().is_some());
    assert!(c.lock().unwrap().state().song.audio.is_empty());
    let at = s.arrangement_version();
    let ack = s
        .edit_arrangement(
            at.generation,
            at.revision,
            vec![arrangement_edit::ArrangementEdit::Resize {
                clip: 3,
                start_tick: 0,
                content: ClipContent::Pattern {
                    pattern: 0,
                    offset_tick: 0,
                    length_ticks: 3840,
                },
            }],
            Instant::now(),
        )
        .unwrap();
    assert!(ack.clip_change.is_some());
    assert!(s.song_error().is_none());
    assert!(!s.checked_export_state().unwrap().song.audio.is_empty());
    assert!(!c.lock().unwrap().state().song.audio.is_empty());
}

#[test]
fn production_compiler_retains_entire_record_poll_and_blocks_save_open_until_repaired() {
    use engine::{ChannelId, NoteId, RecordEvent};
    let (mut s, c, mut p, d) = rig(2);
    s.set_play_mode(PlayMode::Pattern, Instant::now()).unwrap();
    p.process(&mut [0.0; 128], 2);
    let mut marks = vec![];
    c.lock().unwrap().take_recorded(&mut marks);
    s.collect_recorded(&marks, Instant::now());
    let mut events = vec![];
    for take in [1, 2] {
        for on in [true, false] {
            events.push(RecordEvent::Note {
                channel: ChannelId(1),
                key: 60,
                velocity: 0.8,
                on,
                tick: if on { 0 } else { 240 },
                position: 0,
                take,
                id: NoteId(take as u64),
            });
        }
    }
    let before = s.project().clone();
    let view = s.view();
    let state = c.lock().unwrap().state().clone();
    s.collect_recorded(&events, Instant::now());
    assert_eq!(s.project(), &before);
    assert_eq!(s.view(), view);
    assert_eq!(c.lock().unwrap().state(), &state);
    assert!(
        s.begin_save(Some(&d.path().join("refused.grooviq")))
            .is_err()
    );
    assert!(s.new_project().is_err());
    s.set_song_note_limit(4);
    s.collect_recorded(&[], Instant::now());
    assert_eq!(s.project().patterns[0].notes.len(), 2);
    assert_eq!(c.lock().unwrap().state().song.arrangement.notes.len(), 4);
    assert!(
        s.begin_save(Some(&d.path().join("accepted.grooviq")))
            .is_ok()
    );
}

#[test]
fn session_timeline_keeps_fixed_second_audio_progress_through_note_and_tempo_updates() {
    let (mut s, _c, mut p, _d) = rig(10);
    let (_reference, rc, mut rp, _rd) = rig(10);
    s.play().unwrap();
    rc.lock().unwrap().send(Command::Play).unwrap();
    for _ in 0..8 {
        let mut a = [0.0; 128];
        let mut b = [0.0; 128];
        p.process(&mut a, 2);
        rp.process(&mut b, 2);
        assert_eq!(a, b);
    }
    s.apply(
        Edit::SetStepVelocity {
            channel: 1,
            step: 0,
            velocity: 0.0,
        },
        Instant::now(),
    )
    .unwrap();
    s.apply(Edit::SetTempo { bpm: 180.0 }, Instant::now())
        .unwrap();
    rc.lock()
        .unwrap()
        .send(Command::SetTempo { bpm: 180.0 })
        .unwrap();
    for _ in 0..32 {
        let mut a = [0.0; 128];
        let mut b = [0.0; 128];
        p.process(&mut a, 2);
        rp.process(&mut b, 2);
        assert_eq!(a, b);
    }
}

#[test]
fn full_queue_refuses_tempo_pattern_management_and_removal_without_mirror_changes() {
    use grooviq_project::pattern_edit::PatternEdit;
    let (mut s, c, mut p, _d) = rig(10);
    p.process(&mut [0.0; 128], 2);
    while c
        .lock()
        .unwrap()
        .send(Command::SetTempo { bpm: 120.0 })
        .is_ok()
    {}
    let before = s.project().clone();
    let view = s.view();
    let state = c.lock().unwrap().state().clone();
    let patterns = s.patterns();
    assert!(
        s.apply(Edit::SetTempo { bpm: 180.0 }, Instant::now())
            .is_err()
    );
    assert!(
        s.edit_patterns(
            s.generation(),
            patterns.revision,
            PatternEdit::Create { name: "B".into() },
            Instant::now()
        )
        .is_err()
    );
    assert!(
        s.apply(Edit::RemoveChannel { channel: 1 }, Instant::now())
            .is_err()
    );
    assert_eq!(s.project(), &before);
    assert_eq!(s.view(), view);
    assert_eq!(s.patterns().revision, patterns.revision);
    assert_eq!(s.patterns().selected, patterns.selected);
    assert_eq!(c.lock().unwrap().state(), &state);
}

#[test]
fn generated_all_clip_song_save_reopen_and_wav_export_preserve_sound_and_original_bytes() {
    let (mut s, _c, mut processor, d) = rig(10);
    processor.process(&mut [0.0; 128], 2);
    let mut project = s.project().clone();
    project.patterns[0].notes.push(Note {
        id: 1,
        channel: 1,
        tick: 0,
        length: 240,
        key: 60,
        velocity: 0.8,
        slide: false,
    });
    project.patterns[0].next_note_id = 2;
    project.arrangement.clips.push(Clip {
        id: 6,
        track: 2,
        name: "Pan".into(),
        start_tick: 0,
        muted: false,
        content: ClipContent::Automation {
            target: AutomationTarget::ChannelPan { channel: 1 },
            priority: 7,
            offset_tick: 0,
            length_ticks: 960,
            points: vec![AutomationPoint {
                tick: 0,
                value: 0.5,
                mode: SegmentMode::Hold,
            }]
            .into(),
        },
    });
    project.next_id = 8;
    project.arrangement.loop_region = Some(LoopRegion {
        start_tick: 240,
        end_tick: 960,
        enabled: true,
    });
    let data = 48001u32 * 2;
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + data).to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16u32.to_le_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes());
    bytes.extend_from_slice(&48000u32.to_le_bytes());
    bytes.extend_from_slice(&96000u32.to_le_bytes());
    bytes.extend_from_slice(&2u16.to_le_bytes());
    bytes.extend_from_slice(&16u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&data.to_le_bytes());
    for n in 0..48001 {
        bytes.extend_from_slice(&((n % 1000) as i16).to_le_bytes());
    }
    let bytes = Arc::new(bytes);
    let files = HashMap::from([(
        4,
        SampleFile {
            name: "generated.wav".into(),
            bytes: bytes.clone(),
        },
    )]);
    let path = d.path().join("all.grooviq");
    save(&project, &files, &path).unwrap();
    let loaded = load(&path).unwrap();
    assert_eq!(loaded.samples[&4].bytes, bytes);
    let decoded = decode_samples(&loaded);
    assert!(decoded.samples.contains_key(&4));
    s.open(&path, loaded, decoded).unwrap();
    let state = s.checked_export_state().unwrap();
    assert_eq!(state.song.arrangement.notes.len(), 2);
    assert_eq!(state.song.automation.end_tick(), 960);
    let before = engine::render_offline_with(
        EngineConfig {
            sample_rate: 48000.0,
        },
        state.clone(),
        &[(0, Command::Play)],
        4096,
        64,
    );
    assert!(before.iter().any(|x| *x != 0.0));
    let options = engine::ExportOptions {
        max_tail_seconds: 0.0,
        ..Default::default()
    };
    let report = engine::export_wav(
        state,
        &options,
        &d.path().join("all.wav"),
        &mut |_| {},
        &std::sync::atomic::AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(report.frames, 192000);
    let (region_state, region) = s.export_selection(true).unwrap();
    let region_options = engine::ExportOptions {
        song_region: region,
        ..options
    };
    let region_report = engine::export_wav(
        region_state,
        &region_options,
        &d.path().join("region.wav"),
        &mut |_| {},
        &std::sync::atomic::AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(region_report.frames, 18000);
    let job = s.begin_save(Some(&path)).unwrap();
    let result = job.write(d.path());
    s.end_save(&job, result).unwrap();
    let loaded = load(&path).unwrap();
    assert_eq!(loaded.samples[&4].bytes, bytes);
    let decoded = decode_samples(&loaded);
    s.open(&path, loaded, decoded).unwrap();
    let after = engine::render_offline_with(
        EngineConfig {
            sample_rate: 48000.0,
        },
        s.checked_export_state().unwrap(),
        &[(0, Command::Play)],
        4096,
        127,
    );
    assert_eq!(before, after);
}

#[test]
fn metadata_track_edits_and_history_preserve_playback_after_tempo_change() {
    use arrangement_edit::ArrangementEdit as Op;
    let (mut s, _, mut p, _d) = rig(10);
    let (_r, rc, mut rp, _rd) = rig(10);
    let check = |p: &mut AudioProcessor, rp: &mut AudioProcessor| {
        for _ in 0..8 {
            let mut a = [0.; 128];
            let mut b = [0.; 128];
            p.process(&mut a, 2);
            rp.process(&mut b, 2);
            assert_eq!(a, b, "metadata/history edit changed running audio");
            assert!(a.iter().any(|v| *v != 0.0));
        }
    };
    s.play().unwrap();
    rc.lock().unwrap().send(Command::Play).unwrap();
    check(&mut p, &mut rp);
    s.apply(Edit::SetTempo { bpm: 180. }, Instant::now())
        .unwrap();
    rc.lock()
        .unwrap()
        .send(Command::SetTempo { bpm: 180. })
        .unwrap();
    check(&mut p, &mut rp);
    let bank = s.checked_export_state().unwrap().song.audio;
    let mut edit = |s: &mut Session, ops| {
        let v = s.arrangement_view();
        let ack = s
            .edit_arrangement(v.generation, v.revision, ops, Instant::now())
            .unwrap();
        assert!(bank.shares_bank(&s.checked_export_state().unwrap().song.audio));
        check(&mut p, &mut rp);
        ack
    };
    edit(
        &mut s,
        vec![Op::SetClip {
            clip: 5,
            name: "Renamed".into(),
            muted: false,
        }],
    );
    edit(
        &mut s,
        vec![Op::SetTrack {
            track: 2,
            name: "Renamed track".into(),
            color: 3,
            mute: false,
        }],
    );
    let track = edit(
        &mut s,
        vec![Op::CreateTrack {
            name: "Other".into(),
            color: 2,
        }],
    )
    .created_ids[0];
    edit(
        &mut s,
        vec![Op::Move {
            clip: 5,
            track,
            start_tick: 1,
        }],
    );
    for undo in [true, false] {
        for _ in 0..4 {
            let v = s.arrangement_view();
            s.step_project_history(v.generation, v.revision, undo, Instant::now())
                .unwrap();
            assert!(bank.shares_bank(&s.checked_export_state().unwrap().song.audio));
            check(&mut p, &mut rp);
        }
    }
}

#[test]
fn audio_only_export_uses_unrounded_source_geometry_at_each_rate() {
    use arrangement_edit::ArrangementEdit as Op;
    let (mut s, _, _, d) = rig(10);
    let v = s.arrangement_view();
    s.edit_arrangement(
        v.generation,
        v.revision,
        vec![Op::DeleteClip { clip: 3 }],
        Instant::now(),
    )
    .unwrap();
    for bpm in [120.0, 137.0] {
        s.apply(Edit::SetTempo { bpm }, Instant::now()).unwrap();
        for muted in [false, true] {
            let v = s.arrangement_view();
            s.edit_arrangement(
                v.generation,
                v.revision,
                vec![Op::SetClip {
                    clip: 5,
                    name: "A".into(),
                    muted,
                }],
                Instant::now(),
            )
            .unwrap();
            for rate in [8000, 22050, 44100, 48000, 96000, 192000, 384000] {
                let expected = engine::ticks_to_frames(1.0, bpm, rate as f32)
                    + (48001.0 * f64::from(rate) / 48000.0).ceil() as u64;
                if bpm == 120.0 && rate == 48000 {
                    assert_eq!(expected, 48026);
                }
                let file = d.path().join("exact.wav");
                let report = engine::export_wav(
                    s.checked_export_state().unwrap(),
                    &engine::ExportOptions {
                        sample_rate: rate,
                        max_tail_seconds: 0.0,
                        format: engine::WavFormat::Float32,
                        ..Default::default()
                    },
                    &file,
                    &mut |_| {},
                    &std::sync::atomic::AtomicBool::new(false),
                )
                .unwrap();
                assert_eq!(
                    report.frames, expected,
                    "rate={rate},bpm={bpm},muted={muted}"
                );
                let bytes = std::fs::read(file).unwrap();
                let mut offset = 12;
                loop {
                    let size = u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().unwrap())
                        as usize;
                    if &bytes[offset..offset + 4] == b"data" {
                        assert_eq!(size as u64 / 8, expected);
                        break;
                    }
                    offset += 8 + size + (size % 2);
                }
            }
        }
    }
}

#[test]
fn invalid_song_pattern_exports_without_attaching_saved_loop_then_repairs() {
    for initial in [PlayMode::Pattern, PlayMode::Song] {
        let (mut s, _, _, d) = rig(0);
        let mut project = s.project().clone();
        project.play_mode = initial;
        project.arrangement.loop_region = Some(LoopRegion {
            start_tick: 0,
            end_tick: 960,
            enabled: true,
        });
        project.patterns[0].notes.push(Note {
            id: 1,
            channel: 1,
            tick: 0,
            length: 240,
            key: 60,
            velocity: 0.5,
            slide: false,
        });
        project.patterns[0].next_note_id = 2;
        s.open(
            &d.path().join("invalid.grooviq"),
            Loaded {
                project,
                samples: Default::default(),
                warnings: vec![],
            },
            DecodedSamples::default(),
        )
        .unwrap();
        assert!(s.song_error().is_some());
        if initial == PlayMode::Song {
            assert!(s.checked_export_state().is_err());
            s.set_play_mode(PlayMode::Pattern, Instant::now()).unwrap();
        }
        assert!(s.play().is_ok());
        assert!(
            s.project()
                .arrangement
                .loop_region
                .as_ref()
                .unwrap()
                .enabled
        );
        let state = s.checked_export_state().unwrap();
        assert!(state.song_loop.is_none());
        let options = engine::ExportOptions {
            max_tail_seconds: 0.0,
            ..Default::default()
        };
        let file = d.path().join("pattern.wav");
        let report = engine::export_wav(
            state,
            &options,
            &file,
            &mut |_| {},
            &std::sync::atomic::AtomicBool::new(false),
        )
        .unwrap();
        assert!(report.frames > 0);
        assert!(std::fs::metadata(file).unwrap().len() > 44);
        s.set_song_note_limit(10);
        s.apply(Edit::SetTempo { bpm: 121.0 }, Instant::now())
            .unwrap();
        assert!(s.song_error().is_none());
        s.set_play_mode(PlayMode::Song, Instant::now()).unwrap();
        assert!(s.checked_export_state().unwrap().song_loop.is_some());
        assert!(
            engine::export_wav(
                s.checked_export_state().unwrap(),
                &options,
                &d.path().join("repaired.wav"),
                &mut |_| {},
                &std::sync::atomic::AtomicBool::new(false)
            )
            .unwrap()
            .frames
                > 0
        );
    }
}

#[test]
fn timeline_tempo_reaches_running_note_clock() {
    let (mut s, _, mut p, _d) = rig(10);
    let (mut r, rc, mut rp, _rd) = rig(10);
    for session in [&mut s, &mut r] {
        session
            .apply(
                Edit::ToggleStep {
                    channel: 1,
                    step: 2,
                },
                Instant::now(),
            )
            .unwrap();
    }
    s.apply(Edit::SetTempo { bpm: 180. }, Instant::now())
        .unwrap();
    rc.lock()
        .unwrap()
        .send(Command::SetTempo { bpm: 180. })
        .unwrap();
    s.play().unwrap();
    rc.lock().unwrap().send(Command::Play).unwrap();
    for _ in 0..400 {
        let mut a = [0.; 128];
        let mut b = [0.; 128];
        p.process(&mut a, 2);
        rp.process(&mut b, 2);
        assert_eq!(a, b, "timeline tempo did not reach note clock");
    }
}

fn edit_after_tempo_change(gain: bool) {
    use arrangement_edit::ArrangementEdit as Op;
    for bpm in [180., 60.] {
        let (mut s, _, mut p, _d) = rig(10);
        let (reference, _, mut base, _rd) = rig(10);
        for (session, audio) in [(&s, &mut p), (&reference, &mut base)] {
            session.play().unwrap();
            audio.process(&mut [0.; 8192], 2);
        }
        let mut reference = reference;
        for (session, audio) in [(&mut s, &mut p), (&mut reference, &mut base)] {
            session
                .apply(Edit::SetTempo { bpm }, Instant::now())
                .unwrap();
            audio.process(&mut [0.; 8192], 2);
        }
        let operation = if gain {
            let mut content = s
                .project()
                .arrangement
                .clips
                .iter()
                .find(|c| c.id == 5)
                .unwrap()
                .content
                .clone();
            let ClipContent::Audio { gain, .. } = &mut content else {
                unreachable!()
            };
            *gain = 0.5;
            Op::Resize {
                clip: 5,
                start_tick: 1,
                content,
            }
        } else {
            Op::Copy {
                clip: 5,
                track: 2,
                start_tick: 26880,
            }
        };
        let at = s.arrangement_version();
        assert!(
            s.edit_arrangement(at.generation, at.revision, vec![operation], Instant::now())
                .unwrap()
                .changed
        );
        for undo in [None, Some(true), Some(false)] {
            if let Some(direction) = undo {
                assert!(step(&mut s, direction, Instant::now()).unwrap().is_some());
            }
            let scale = if gain && undo != Some(true) { 0.5 } else { 1. };
            let mut actual = [0.; 4096];
            let mut expected = [0.; 4096];
            p.process(&mut actual, 2);
            base.process(&mut expected, 2);
            assert!(expected[0] > 0.);
            let mismatch = actual
                .iter()
                .zip(expected)
                .position(|(a, b)| a.to_bits() != (b * scale).to_bits());
            assert_eq!(
                mismatch,
                None,
                "bpm {bpm} undo {undo:?}, first sample {} vs {}",
                actual[0],
                expected[0] * scale
            );
        }
    }
}

#[test]
fn copying_a_later_audio_clip_preserves_elapsed_frames_through_history() {
    edit_after_tempo_change(false);
}

#[test]
fn changing_gain_preserves_elapsed_frames_through_history() {
    edit_after_tempo_change(true);
}

#[test]
fn undo_before_the_next_render_cancels_the_trim_release_and_redo_fades_once() {
    let (mut s, _, mut p, _d) = rig(10);
    let (reference, _, mut base, _rd) = rig(10);
    for (session, audio) in [(&s, &mut p), (&reference, &mut base)] {
        session.play().unwrap();
        audio.process(&mut [0.; 8192], 2);
    }
    let mut content = s
        .project()
        .arrangement
        .clips
        .iter()
        .find(|c| c.id == 5)
        .unwrap()
        .content
        .clone();
    let ClipContent::Audio { source_end, .. } = &mut content else {
        unreachable!()
    };
    *source_end = 2000;
    let at = s.arrangement_version();
    let op = arrangement_edit::ArrangementEdit::Resize {
        clip: 5,
        start_tick: 1,
        content,
    };
    assert!(
        s.edit_arrangement(at.generation, at.revision, vec![op], Instant::now())
            .unwrap()
            .changed
    );
    let mut actual = [0.; 4 * engine::BLOCK];
    let mut expected = actual;
    for undo in [true, false] {
        assert!(step(&mut s, undo, Instant::now()).unwrap().is_some());
        p.process(&mut actual, 2);
        base.process(&mut expected, 2);
        assert!(expected[0] > 0.);
        if !undo {
            for (i, x) in expected.iter_mut().enumerate() {
                let last = engine::BLOCK - 1;
                *x *= last.saturating_sub(i / 2) as f32 / last as f32;
            }
        }
        assert_eq!(actual, expected);
    }
}
