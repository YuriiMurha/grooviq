#[path = "common/history.rs"]
mod history;
use grooviq_engine::{
    self as engine, AudioProcessor, Command, Controller, EngineConfig, SampleBuf,
};
use grooviq_project::{
    mixer::{Assignment, Level, Mixer, Mode, SourceKey, Track},
    mixer_edit::{FaderMove, IdRef, MixerEdit as Op},
    session::Session,
    *,
};
use std::{
    sync::{Arc, Mutex},
    time::Instant,
};

fn setup() -> (Session, Arc<Mutex<Controller>>, AudioProcessor) {
    let (ctrl, mut p) = engine::engine(EngineConfig {
        sample_rate: 48000.,
    });
    let ctrl = Arc::new(Mutex::new(ctrl));
    let mut s = Session::new(ctrl.clone());
    let mut song = Project::new();
    song.bpm = 120.;
    song.play_mode = PlayMode::Song;
    song.channels.push(serde_json::from_value(serde_json::json!({"id":1,"name":"Lead","instrument":"synth","synth":{"lfo_amount":0.55,"lfo_rate":3.7,"lfo_target":1.0}})).unwrap());
    song.patterns[0].notes.push(Note {
        id: 1,
        channel: 1,
        tick: 0,
        length: 3600,
        key: 57,
        velocity: 0.65,
        slide: false,
    });
    song.patterns[0].next_note_id = 2;
    song.arrangement.tracks.push(PlaylistTrack {
        id: 2,
        name: "Audio".into(),
        color: 2,
        mute: false,
    });
    song.arrangement.audio_assets.push(AudioAsset {
        id: 3,
        sample: SampleRef {
            path: "generated.wav".into(),
            file: None,
        },
        source_rate: 48000,
        source_frames: 96000,
        original_tempo: None,
        original_key: None,
    });
    for (id, start_tick, content) in [
        (
            4,
            0,
            ClipContent::Pattern {
                pattern: 0,
                offset_tick: 0,
                length_ticks: 3840,
            },
        ),
        (
            5,
            8,
            ClipContent::Audio {
                asset: 3,
                source_start: 0,
                source_end: 96000,
                gain: 0.4,
                reverse: false,
                fade_in: 0,
                fade_out: 0,
            },
        ),
    ] {
        song.arrangement.clips.push(Clip {
            id,
            track: 2,
            name: "Clip".into(),
            start_tick,
            muted: false,
            content,
        });
    }
    song.next_id = 6;
    song.mixer = Mixer {
        mode: Mode::Routed,
        next_track_id: 3,
        sources: vec![
            Assignment {
                source: SourceKey::Channel(1),
                destination: 1,
            },
            Assignment {
                source: SourceKey::AudioTrack(2),
                destination: 2,
            },
        ],
        ..Default::default()
    };
    for id in 1..=2 {
        song.mixer.tracks.push(Track {
            id,
            name: format!("Bus {id}"),
            output: Some(0),
            ..Track::master()
        });
    }
    let sample = SampleBuf {
        rate: 48000.,
        l: (0..96000).map(|i| (i % 101) as f32 / 1000.).collect(),
        r: (0..96000).map(|i| -(i % 79) as f32 / 1000.).collect(),
    };
    let report = s
        .open(
            "song.grooviq".as_ref(),
            Loaded {
                project: song,
                samples: Default::default(),
                warnings: vec![],
            },
            DecodedSamples {
                samples: std::collections::HashMap::from([(3, Arc::new(sample))]),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(report.warnings.is_empty(), "{:?}", report.warnings);
    p.process(&mut [0.; 512], 2);
    assert!(ctrl.lock().unwrap().check_health().is_empty());
    (s, ctrl, p)
}
fn edit(s: &mut Session, ops: Vec<Op>) -> Result<(), session::SessionError> {
    let (g, r) = s.mixer_stamp();
    assert!(s.edit_mixer(g, r, ops, Instant::now())?.changed);
    Ok(())
}
fn fader() -> Op {
    Op::SetFader {
        track: IdRef::Id(0),
        level: Level::Db(-6.),
        pan: 0.35,
    }
}
fn step(s: &mut Session, undo: bool) {
    assert!(history::step(s, undo, Instant::now()).unwrap().is_some());
}
fn drain(c: &Mutex<Controller>, expected: usize) {
    let mut c = c.lock().unwrap();
    let (count, bytes) = c.returned_timelines();
    assert_eq!(count, expected);
    assert_eq!(bytes > 0, expected > 0);
    assert!(c.check_health().is_empty());
}
#[test]
fn live_samples_match_full_publication_through_commit_undo_redo() {
    let render = |full: bool| {
        let (mut s, ctrl, mut p) = setup();
        s.play().unwrap();
        s.live_note_on(1, 67, 0.6).unwrap();
        p.process(&mut vec![0.; 128 * 100], 2);
        // Keep the master gain in flight when the committed edit arrives.
        s.fader_live(s.generation(), 0, FaderMove::Level(Some(Level::Db(-3.))))
            .unwrap();
        p.process(&mut [0.; 128], 2);
        let mut ops = vec![fader()];
        // Changing a label forces the original publication in both directions
        // without changing the mix or any audio source.
        if full {
            ops.push(Op::RenameTrack {
                track: IdRef::Id(1),
                name: "Reference".into(),
            });
        }
        edit(&mut s, ops).unwrap();
        let mut results = Vec::new();
        for action in [None, Some(true), Some(false)] {
            if let Some(undo) = action {
                step(&mut s, undo);
            }
            let mut audio = vec![0f32; 128 * 200];
            for block in audio.chunks_mut(128) {
                p.process(block, 2);
            }
            assert!(audio.iter().all(|v| v.is_finite()));
            assert!(audio.iter().any(|v| v.abs() > 0.01));
            let counts = ctrl.lock().unwrap().returned_timelines();
            assert!(ctrl.lock().unwrap().check_health().is_empty());
            let temp = tempfile::tempdir().unwrap();
            let wav = temp.path().join("export.wav");
            engine::export_wav(
                s.checked_export_state().unwrap(),
                &engine::ExportOptions {
                    sample_rate: 48000,
                    format: engine::WavFormat::Float32,
                    max_tail_seconds: 0.25,
                    ..Default::default()
                },
                &wav,
                &mut |_| {},
                &std::sync::atomic::AtomicBool::new(false),
            )
            .unwrap();
            results.push((audio, std::fs::read(wav).unwrap(), counts));
        }
        results
    };
    let fast = render(false);
    let full = render(true);
    for (stage, ((a, aw, ac), (b, bw, bc))) in fast.iter().zip(full.iter()).enumerate() {
        let first = a
            .iter()
            .zip(b)
            .position(|(x, y)| x.to_bits() != y.to_bits());
        let delta = a
            .iter()
            .zip(b)
            .map(|(x, y)| (x - y).abs())
            .fold(0., f32::max);
        eprintln!("stage {stage} first {first:?} max {delta} returns {ac:?} vs {bc:?}");
        assert_eq!(first, None, "stage {stage}, max {delta}");
        assert_eq!(*ac, (0, 0));
        assert_eq!(bc.0, 1);
        assert!(bc.1 > 0);
        assert!(aw == bw, "export changed at stage {stage}");
    }
}

fn gate(solo: bool) -> Op {
    if solo {
        Op::SetTrackSolo {
            track: IdRef::Id(2),
            solo: true,
        }
    } else {
        Op::SetTrackMute {
            track: IdRef::Id(1),
            mute: true,
        }
    }
}

#[test]
fn gates_and_preview_follow_mute_solo_and_history_without_replacing_notes() {
    for solo in [false, true] {
        let (mut s, c, mut p) = setup();
        let press = s.preview_on(1).unwrap();
        p.process(&mut [0.; 1024], 2);
        edit(&mut s, vec![gate(solo)]).unwrap();
        for action in [None, Some(true), Some(false)] {
            if let Some(undo) = action {
                step(&mut s, undo);
            }
            let open = action == Some(true);
            assert_eq!(s.view().channels[0].step_audible, open);
            let mut out = [0.; 4096];
            p.process(&mut out, 2);
            assert_eq!(out[2048..].iter().any(|v| v.abs() > 1e-5), open);
            drain(&c, 0);
        }
        s.preview_off(1, press).unwrap();
    }
}

#[test]
fn note_and_route_edits_still_replace_the_timeline() {
    let (mut s, c, mut p) = setup();
    let mut note = s.current_pattern().notes[0];
    note.key += 1;
    s.edit_notes(
        notes::NotesEdit {
            generation: s.generation(),
            pattern_id: s.current_pattern().id,
            base_revision: s.notes_revision(),
            add: vec![],
            update: vec![note],
            delete: vec![],
        },
        Instant::now(),
    )
    .unwrap();
    p.process(&mut [0.; 128], 2);
    drain(&c, 1);
    edit(
        &mut s,
        vec![Op::Assign {
            source: SourceKey::Channel(1),
            destination: IdRef::Id(2),
        }],
    )
    .unwrap();
    p.process(&mut [0.; 128], 2);
    drain(&c, 1);
    step(&mut s, true);
    p.process(&mut [0.; 128], 2);
    drain(&c, 1);
}

fn refusal(action: Option<bool>) {
    let (mut s, c, mut p) = setup();
    if let Some(undo) = action {
        edit(&mut s, vec![gate(false)]).unwrap();
        if !undo {
            step(&mut s, true);
        }
    }
    p.process(&mut [0.; 512], 2);
    drain(&c, 0);
    while c.lock().unwrap().send(Command::Stop).is_ok() {}
    let before = (
        s.project().clone(),
        s.mixer_stamp(),
        s.history_usage(),
        s.view(),
        s.needs_confirmation(),
    );
    let state = c.lock().unwrap().state().clone();
    if let Some(undo) = action {
        assert!(history::step(&mut s, undo, Instant::now()).is_err());
    } else {
        assert!(matches!(
            edit(&mut s, vec![gate(false)]),
            Err(session::SessionError::Engine(engine::ControlError::Full))
        ));
    }
    assert_eq!(
        before,
        (
            s.project().clone(),
            s.mixer_stamp(),
            s.history_usage(),
            s.view(),
            s.needs_confirmation()
        )
    );
    assert_eq!(c.lock().unwrap().state(), &state);
    p.process(&mut [0.; 4096], 2);
    if let Some(undo) = action {
        step(&mut s, undo);
    } else {
        edit(&mut s, vec![gate(false)]).unwrap();
    }
    assert_eq!(s.view().channels[0].step_audible, action == Some(true));
}
#[test]
fn refused_commit_keeps_state() {
    refusal(None)
}
#[test]
fn refused_undo_keeps_state() {
    refusal(Some(true))
}
#[test]
fn refused_redo_keeps_state() {
    refusal(Some(false))
}

#[test]
fn a_different_installed_route_forces_full_publication() {
    let (mut s, c, mut p) = setup();
    let mut other = s.project().clone();
    other.mixer.sources[0].destination = 2;
    let mix = mixer_compile::compile_mix(&other).unwrap();
    c.lock().unwrap().set_mix(mix).unwrap();
    p.process(&mut [0.; 512], 2);
    drain(&c, 0);
    edit(&mut s, vec![fader()]).unwrap();
    p.process(&mut [0.; 512], 2);
    drain(&c, 1);
    assert_eq!(
        c.lock().unwrap().state().mix,
        mixer_compile::compile_mix(s.project()).unwrap()
    );
}

#[test]
fn controls_still_require_save_admission() {
    let (mut s, c, mut p) = setup();
    let old = s.project().clone();
    s.set_precommit_validator(Some(Arc::new(|_| Err("refuse candidate".into()))));
    assert!(
        matches!(edit(&mut s,vec![fader()]),Err(session::SessionError::InvalidValue(reason)) if reason=="refuse candidate")
    );
    assert_eq!(s.project(), &old);
    p.process(&mut [0.; 512], 2);
    drain(&c, 0);
}

#[test]
fn committing_a_held_fader_allows_undo_back_to_direct_playback() {
    let (control, mut p) = engine::engine(EngineConfig {
        sample_rate: 48000.,
    });
    let c = Arc::new(Mutex::new(control));
    let mut s = Session::new(c.clone());
    edit(&mut s, vec![fader()]).unwrap();
    p.process(&mut [0.; 1024], 2);
    assert!(c.lock().unwrap().check_health().is_empty());

    let movement = FaderMove::Level(Some(Level::Db(-3.)));
    s.fader_live(s.generation(), 0, movement).unwrap();
    assert!(matches!(
        s.release_fader(s.generation(), 0, movement, Instant::now()).unwrap(),
        mixer_edit::FaderRelease::Complete(ack) if ack.changed
    ));
    p.process(&mut [0.; 1024], 2);
    drain(&c, 0);
    step(&mut s, true);
    p.process(&mut [0.; 1024], 2);
    drain(&c, 0);
    step(&mut s, true);
    assert_eq!(s.project().mixer.mode, Mode::LegacyDirect);
    assert_eq!(
        c.lock().unwrap().state().mix,
        engine::mixer::MixSetup::LegacyDirect
    );
}

// The bank identity check is defensive. No session operation is known to
// leave a mismatched bank, but a live tempo preview can change the engine BPM.
#[test]
fn a_live_tempo_preview_requires_the_full_timeline_on_fader_commit() {
    let (mut s, c, mut p) = setup();
    s.tempo_live(s.generation(), Some(140.)).unwrap();
    assert_eq!(c.lock().unwrap().state().bpm, 140.);
    assert_eq!(s.project().bpm, 120.);
    edit(&mut s, vec![fader()]).unwrap();
    p.process(&mut [0.; 512], 2);
    drain(&c, 1);
    assert_eq!(c.lock().unwrap().state().bpm, s.project().bpm);
}
