#[path = "common/history.rs"]
mod history;
use grooviq_engine::{
    AudioProcessor, Command, ControlError, Controller, EngineConfig, engine,
    mixer::{MixSetup, TrackGain},
};
use grooviq_project::{
    mixer::{Level, MASTER},
    mixer_edit::{FaderMove, FaderRelease, IdRef, MixerAck, MixerEdit},
    session::{Session, SessionError},
};
use std::sync::{Arc, Mutex};
use std::time::Instant;

fn rig() -> (Session, Arc<Mutex<Controller>>, AudioProcessor) {
    let (c, p) = engine(EngineConfig {
        sample_rate: 48_000.,
    });
    let c = Arc::new(Mutex::new(c));
    (Session::new(c.clone()), c, p)
}

fn gain(mix: &MixSetup, id: u32) -> TrackGain {
    let (MixSetup::Controlled { mix, .. } | MixSetup::Routed(mix)) = mix else {
        panic!("expected routed setup")
    };
    *mix.gains
        .iter()
        .find(|g| g.track.0 == u64::from(id))
        .unwrap()
}

fn pan(value: f32) -> FaderMove {
    FaderMove::Pan(Some(value))
}
fn db(value: f32) -> FaderMove {
    FaderMove::Level(Some(Level::Db(value)))
}

#[test]
fn live_axes_survive_another_edit_commit_from_the_latest_value_and_stay_out_of_save_and_export() {
    let (mut s, c, mut p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let id = s
        .project()
        .mixer
        .tracks
        .iter()
        .find(|track| track.id != MASTER)
        .unwrap()
        .id;
    let generation = s.generation();
    let heard = || gain(&c.lock().unwrap().state().mix, id);
    let initial = heard();
    let revision = c.lock().unwrap().mix_revision();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("mix.grooviq");
    let backups = dir.path().join("backups");
    s.save(Some(&path), &backups).unwrap();
    let before = std::fs::read(&path).unwrap();
    let steps = s.history_usage().0;
    for movement in [db(-3.), db(-6.), pan(-1.)] {
        s.fader_live(generation, id, movement).unwrap();
    }
    let held = heard();
    assert_eq!(held.right, 0.);
    assert!(held.left > 0. && held.left < initial.left);
    assert_eq!(c.lock().unwrap().mix_revision(), revision);
    assert_eq!(s.history_usage().0, steps);
    assert_eq!(gain(&s.checked_export_state().unwrap().mix, id), initial);
    s.save(None, &backups).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), before);
    s.edit_mixer(
        generation,
        s.mixer_stamp().1,
        vec![MixerEdit::RenameTrack {
            track: IdRef::Id(id),
            name: "Lead".into(),
        }],
        now,
    )
    .unwrap();
    assert_eq!(heard(), held);
    s.release_fader(generation, id, db(-6.), now).unwrap();
    assert_eq!(s.history_usage().0, steps + 2);
    assert_eq!(heard(), held);
    let exported = gain(&s.checked_export_state().unwrap().mix, id);
    assert_eq!(exported.right, exported.left);
    s.fader_live(generation, id, FaderMove::Pan(None)).unwrap();
    assert_eq!(heard(), exported);
    history::step(&mut s, true, now).unwrap();
    assert_eq!(heard(), initial);
    history::step(&mut s, true, now).unwrap();
    assert_eq!(heard(), initial);
    p.process(&mut [0.; 1024], 2);
    assert!(c.lock().unwrap().check_health().is_empty());
}

#[test]
fn a_direct_master_promotes_once_and_cancellation_finishes_its_ramp() {
    let (mut s, c, mut p) = rig();
    let generation = s.generation();
    assert_eq!(c.lock().unwrap().state().mix, MixSetup::LegacyDirect);
    c.lock()
        .unwrap()
        .send(Command::TestTone {
            on: true,
            hz: 355.,
            gain_db: -12.,
        })
        .unwrap();
    let mut block = [0.; 128];
    p.process(&mut block, 2);
    let original = c.lock().unwrap().mix_revision();
    s.fader_live(generation, MASTER, pan(0.5)).unwrap();
    s.fader_live(generation, MASTER, pan(1.)).unwrap();
    assert_eq!(c.lock().unwrap().mix_revision(), original + 1);
    assert_eq!(
        s.checked_export_state().unwrap().mix,
        MixSetup::LegacyDirect
    );
    for _ in 0..5 {
        p.process(&mut block, 2);
    }
    assert!(block.as_chunks::<2>().0.iter().all(|pair| pair[0] == 0.));
    assert!(block.iter().any(|s| s.abs() > 0.01));
    s.fader_live(generation, MASTER, FaderMove::Pan(None))
        .unwrap();
    assert_eq!(c.lock().unwrap().mix_revision(), original + 2);
    assert!(c.lock().unwrap().master_ramp_pending());
    for _ in 0..3 {
        p.process(&mut block, 2);
    }
    assert!(c.lock().unwrap().master_ramp_pending());
    p.process(&mut block, 2);
    assert!(!c.lock().unwrap().master_ramp_pending());
    assert!(
        block
            .as_chunks::<2>()
            .0
            .iter()
            .skip(48)
            .all(|pair| pair[0] == pair[1])
    );
    assert_eq!(s.history_usage().0, 0);
}

#[test]
fn queue_pressure_retries_only_the_latest_move_and_commits_the_release_once() {
    let (mut s, c, mut p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let generation = s.generation();
    let heard = || gain(&c.lock().unwrap().state().mix, MASTER);
    let initial = heard();
    while c.lock().unwrap().send(Command::Stop).is_ok() {}
    for value in [0.5, 0., -1.] {
        s.fader_live(generation, MASTER, pan(value)).unwrap();
        s.collect_recorded(&[], now);
    }
    assert_eq!(heard(), initial);
    p.process(&mut [0.; 128], 2);
    s.collect_recorded(&[], now);
    assert_eq!(heard().right, 0.);
    let steps = s.history_usage().0;
    while c.lock().unwrap().send(Command::Stop).is_ok() {}
    assert!(matches!(
        s.release_fader(generation, MASTER, pan(-1.), now).unwrap(),
        FaderRelease::NotYet(ControlError::Full, _)
    ));
    s.collect_recorded(&[], now);
    assert_eq!(s.history_usage().0, steps);
    assert_eq!(heard().right, 0.);
    p.process(&mut [0.; 128], 2);
    s.collect_recorded(&[], now);
    assert_eq!(s.history_usage().0, steps);
    assert!(matches!(
        s.release_fader(generation, MASTER, pan(-1.), now).unwrap(),
        FaderRelease::Complete(MixerAck { changed: true, .. })
    ));
    s.collect_recorded(&[], now);
    assert_eq!(s.history_usage().0, steps + 1);
    assert_eq!(s.project().mixer.tracks[0].pan, -1.);
    assert_eq!(
        heard(),
        gain(&s.checked_export_state().unwrap().mix, MASTER)
    );
    history::step(&mut s, true, now).unwrap();
    assert_eq!(heard(), initial);
    assert!(s.fader_live(generation, MASTER, pan(f32::NAN)).is_err());
    assert!(s.fader_live(generation, MASTER, db(-60.)).is_err());
    assert!(matches!(
        s.fader_live(generation + 1, MASTER, pan(1.)),
        Err(SessionError::ProjectReplaced)
    ));
}

#[test]
fn cancel_then_remove_in_the_same_block_carries_the_return_to_unity() {
    use grooviq_project::{Loaded, Project, decode_samples, session::Edit};
    let (mut s, c, mut p) = rig();
    let mut project = Project::new();
    project.channels.push(
        serde_json::from_value(serde_json::json!({
            "id": 1, "name": "Loaded", "instrument": "synth"
        }))
        .unwrap(),
    );
    project.next_id = 2;
    let loaded = Loaded {
        project,
        samples: Default::default(),
        warnings: vec![],
    };
    let decoded = decode_samples(&loaded);
    s.open("legacy.grooviq".as_ref(), loaded, decoded).unwrap();
    let generation = s.generation();
    c.lock()
        .unwrap()
        .send(Command::TestTone {
            on: true,
            hz: 355.,
            gain_db: -12.,
        })
        .unwrap();
    s.fader_live(generation, MASTER, pan(1.)).unwrap();
    p.process(&mut [0.; 1024], 2);
    s.fader_live(generation, MASTER, pan(0.)).unwrap();
    s.fader_live(generation, MASTER, FaderMove::Pan(None))
        .unwrap();
    s.apply(Edit::RemoveChannel { channel: 1 }, Instant::now())
        .unwrap();
    assert_eq!(
        s.checked_export_state().unwrap().mix,
        MixSetup::LegacyDirect
    );
    assert_ne!(c.lock().unwrap().state().mix, MixSetup::LegacyDirect);
    let mut audio = [0.; 1024];
    p.process(&mut audio, 2);
    for (i, pair) in audio.as_chunks::<2>().0.iter().enumerate() {
        // Hard right starts at [0, sqrt(2)]. Both channels ramp back to unity.
        let t = (i + 1).min(240) as f32 / 240.;
        let expected = pair[1] * t / (std::f32::consts::SQRT_2 * (1. - t) + t);
        assert!(
            (pair[0] - expected).abs() < 1e-6,
            "frame {i}: {pair:?} expected {expected}"
        );
    }
    assert!(audio.iter().any(|v| v.abs() > 0.01));
    assert!(c.lock().unwrap().check_health().is_empty());
    history::step(&mut s, true, Instant::now()).unwrap();
    assert_eq!(c.lock().unwrap().state().mix, MixSetup::LegacyDirect);
}

#[test]
fn removing_a_held_strip_ends_the_preview_even_if_undo_restores_the_id() {
    use grooviq_project::session::Edit;
    let (mut s, c, mut p) = rig();
    let now = Instant::now();
    let id = s.add_synth_channel("Init", now).unwrap().channels[0].id;
    let strip = s.view().channels[0].mixer_track.unwrap();
    let generation = s.generation();
    let unity = gain(&c.lock().unwrap().state().mix, strip);
    s.fader_live(generation, strip, db(-9.)).unwrap();
    s.live_note_on(id, 60, 0.8).unwrap();
    p.process(&mut [0.; 1024], 2);
    s.apply(Edit::RemoveChannel { channel: id }, now).unwrap();
    assert!(s.release_fader(generation, strip, db(-3.), now).is_err());
    p.process(&mut [0.; 1024], 2);
    c.lock().unwrap().check_health();
    history::step(&mut s, true, now).unwrap();
    assert_eq!(gain(&c.lock().unwrap().state().mix, strip), unity);
}

#[test]
fn undo_during_a_hold_changes_its_cancel_target_and_an_unchanged_release_retires_it() {
    let (mut s, c, _p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let generation = s.generation();
    let heard = || gain(&c.lock().unwrap().state().mix, MASTER);
    let initial = heard();
    s.release_fader(generation, MASTER, db(-4.), now).unwrap();
    let stored = heard();
    s.fader_live(generation, MASTER, db(-10.)).unwrap();
    let held = heard();
    assert_ne!(held, stored);
    history::step(&mut s, true, now).unwrap();
    assert_eq!(heard(), held);
    s.fader_live(generation, MASTER, FaderMove::Level(None))
        .unwrap();
    assert_eq!(heard(), initial);
    history::step(&mut s, false, now).unwrap();
    assert_eq!(heard(), stored);
    let usage = s.history_usage();
    s.fader_live(generation, MASTER, FaderMove::Level(Some(Level::Silence)))
        .unwrap();
    assert_eq!(heard().left, 0.);
    s.fader_live(generation, MASTER, db(-4.)).unwrap();
    assert!(matches!(
        s.release_fader(generation, MASTER, db(-4.), now).unwrap(),
        FaderRelease::Complete(MixerAck { changed: false, .. })
    ));
    assert_eq!(heard(), stored);
    assert_eq!(s.history_usage(), usage);
}

#[test]
fn retiring_a_held_strip_sounds_like_its_stored_level_through_the_whole_fade() {
    fn render(level: Level, live: bool, overlapping: bool) -> [f32; 1024] {
        let (mut s, c, mut p) = rig();
        let now = Instant::now();
        let id = s.add_synth_channel("Init", now).unwrap().channels[0].id;
        s.add_synth_channel("Pluck", now).unwrap();
        let strip = s.view().channels[0].mixer_track.unwrap();
        let generation = s.generation();
        let survivor = s.view().channels[1].mixer_track.unwrap();
        if overlapping {
            // Moving the first strip must also update the prepared mix that
            // still contains this third strip.
            let channel = s.add_synth_channel("Init", now).unwrap().channels[2].id;
            s.apply(
                grooviq_project::session::Edit::RemoveChannel { channel },
                now,
            )
            .unwrap();
        }
        let movement = FaderMove::Level(Some(level));
        if live {
            s.fader_live(generation, strip, movement).unwrap();
        } else {
            s.release_fader(generation, strip, movement, now).unwrap();
        }
        s.live_note_on(id, 60, 1.).unwrap();
        let mut warm = [0.; 1024];
        let samples = if overlapping { 512 } else { 1024 };
        p.process(&mut warm[..samples], 2);
        s.apply(
            grooviq_project::session::Edit::RemoveChannel { channel: id },
            now,
        )
        .unwrap();
        let mut audio = [0.; 1024];
        p.process(&mut audio[..128], 2);
        if overlapping {
            s.fader_live(generation, survivor, pan(0.5)).unwrap();
            assert!(matches!(
                s.release_fader(generation, survivor, pan(0.5), now)
                    .unwrap(),
                FaderRelease::Complete(MixerAck { changed: true, .. })
            ));
        }
        p.process(&mut audio[128..], 2);
        assert!(c.lock().unwrap().check_health().is_empty());
        audio
    }
    let peak = |a: &[f32]| a.iter().map(|x| x.abs()).fold(0., f32::max);
    let unity = render(Level::Db(0.), false, false);
    assert!(peak(&unity) > 0.01);
    let mut differences = 0;
    for level in [Level::Silence, Level::Db(-9.)] {
        let actual = render(level, true, false);
        let expected = render(level, false, false);
        assert!(
            render(level, true, true) == render(level, false, true),
            "overlapping retirement at {level:?}"
        );
        let error = actual
            .iter()
            .zip(expected)
            .map(|(x, y)| (x - y).abs())
            .fold(0., f32::max);
        eprintln!(
            "{level:?} unity={} held={} stored={} max_diff={error}",
            peak(&unity),
            peak(&actual),
            peak(&expected)
        );
        if level == Level::Silence {
            assert_eq!(peak(&expected), 0.);
        } else {
            assert!(peak(&expected) > 0.01 && peak(&expected) < peak(&unity));
        }
        differences += actual
            .iter()
            .zip(expected)
            .filter(|(x, y)| **x != *y)
            .count();
    }
    assert_eq!(differences, 0);
}

#[test]
fn busy_transition_keeps_both_released_axes_until_each_commits_once() {
    let (mut s, c, mut p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let generation = s.generation();
    p.process(&mut [0.; 1024], 2);
    s.edit_mixer(
        generation,
        s.mixer_stamp().1,
        vec![MixerEdit::AddInsert {
            track: IdRef::Id(s.view().channels[0].mixer_track.unwrap()),
            index: 0,
            device: "limiter".into(),
            params: grooviq_dsp::limiter::SPEC
                .iter()
                .map(|&(_, _, v)| v)
                .collect(),
            preset: None,
        }],
        now,
    )
    .unwrap();
    let steps = s.history_usage().0;
    let heard = || gain(&c.lock().unwrap().state().mix, MASTER);
    let initial = heard();
    for movement in [db(-6.), pan(0.75)] {
        s.fader_live(generation, MASTER, movement).unwrap();
        let held = heard();
        assert!(matches!(
            s.release_fader(generation, MASTER, movement, now).unwrap(),
            FaderRelease::NotYet(ControlError::Busy, _)
        ));
        s.collect_recorded(&[], now);
        assert_eq!(heard(), held);
        assert_eq!(s.history_usage().0, steps);
    }
    let held = heard();
    assert_ne!(held, initial);
    p.process(&mut [0.; 4096], 2);
    s.collect_recorded(&[], now);
    assert_eq!(s.history_usage().0, steps);
    for movement in [db(-6.), pan(0.75)] {
        assert!(matches!(
            s.release_fader(generation, MASTER, movement, now).unwrap(),
            FaderRelease::Complete(MixerAck { changed: true, .. })
        ));
    }
    assert_eq!(s.history_usage().0, steps + 2);
    assert_eq!(heard(), held);
    assert_eq!(gain(&s.checked_export_state().unwrap().mix, MASTER), held);
    history::step(&mut s, true, now).unwrap();
    history::step(&mut s, true, now).unwrap();
    assert_eq!(heard(), initial);
}

#[test]
fn a_matching_release_refused_before_publication_restores_the_stored_gain() {
    let (mut s, c, _p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let generation = s.generation();
    let heard = || gain(&c.lock().unwrap().state().mix, MASTER);
    let initial = heard();
    let steps = s.history_usage();
    s.fader_live(generation, MASTER, db(-9.)).unwrap();
    assert_ne!(heard(), initial);
    s.set_precommit_validator(Some(Arc::new(|_| Err("admission refused".into()))));
    assert!(matches!(
        s.release_fader(generation, MASTER, db(-9.), now),
        Err(SessionError::InvalidValue(message)) if message == "admission refused"
    ));
    assert_eq!(heard(), initial);
    assert_eq!(s.history_usage(), steps);
}

#[test]
fn an_external_fader_edit_supersedes_only_the_fields_it_changes() {
    let (mut s, c, _p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let generation = s.generation();
    let heard = || gain(&c.lock().unwrap().state().mix, MASTER);
    let set = |s: &mut Session, db, pan| {
        s.edit_mixer(
            generation,
            s.mixer_stamp().1,
            vec![MixerEdit::SetFader {
                track: IdRef::Id(MASTER),
                level: Level::Db(db),
                pan,
            }],
            now,
        )
    };
    s.fader_live(generation, MASTER, db(-9.)).unwrap();
    s.fader_live(generation, MASTER, pan(-1.)).unwrap();
    let held = heard();
    assert!(set(&mut s, -6., 2.).is_err());
    assert_eq!(heard(), held);
    set(&mut s, -6., 0.).unwrap();
    assert!(heard().left > held.left);
    assert_eq!(heard().right, 0.);
    set(&mut s, -6., 0.5).unwrap();
    assert_eq!(
        heard(),
        gain(&s.checked_export_state().unwrap().mix, MASTER)
    );
    // A late preview must not override an explicit reset to the saved pair.
    s.fader_live(generation, MASTER, db(-9.)).unwrap();
    s.fader_live(generation, MASTER, pan(-1.)).unwrap();
    assert!(!set(&mut s, -6., 0.5).unwrap().changed);
    assert_eq!(
        heard(),
        gain(&s.checked_export_state().unwrap().mix, MASTER)
    );
}

#[test]
fn opening_a_project_with_the_same_ids_drops_holds_after_a_refused_attempt() {
    use grooviq_project::{Loaded, decode_samples};
    let (mut s, c, mut p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let strip = s.view().channels[0].mixer_track.unwrap();
    let generation = s.generation();
    let loaded = Loaded {
        project: s.project().clone(),
        samples: Default::default(),
        warnings: vec![],
    };
    let decoded = decode_samples(&loaded);
    s.fader_live(generation, strip, db(-9.)).unwrap();
    while c.lock().unwrap().send(Command::Stop).is_ok() {}
    s.release_fader(generation, strip, pan(-1.), now).unwrap();
    p.process(&mut [0.; 1024], 2);
    s.open("same.grooviq".as_ref(), loaded, decoded).unwrap();
    let steps = s.history_usage();
    s.collect_recorded(&[], now);
    assert_eq!(s.history_usage(), steps);
    s.release_fader(s.generation(), MASTER, db(-3.), now)
        .unwrap();
    assert_eq!(
        gain(&c.lock().unwrap().state().mix, strip),
        gain(&s.checked_export_state().unwrap().mix, strip)
    );
    assert!(matches!(
        s.release_fader(generation, strip, pan(1.), now),
        Err(SessionError::ProjectReplaced)
    ));
}

#[test]
fn page_load_restores_holds_and_retries_under_pressure() {
    let (mut s, c, mut p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let strip = s.view().channels[0].mixer_track.unwrap();
    let generation = s.generation();
    let stored = c.lock().unwrap().state().mix.clone();
    s.fader_live(generation, strip, db(-9.)).unwrap();
    s.fader_live(generation, MASTER, pan(1.)).unwrap();
    while c.lock().unwrap().send(Command::Stop).is_ok() {}
    s.cancel_fader_previews();
    p.process(&mut [0.; 1024], 2);
    s.collect_recorded(&[], now);
    assert_eq!(c.lock().unwrap().state().mix, stored);
    s.fader_live(generation, strip, pan(-1.)).unwrap();
    s.cancel_fader_previews();
    assert_eq!(c.lock().unwrap().state().mix, stored);
}

#[test]
fn older_release_commits_without_ending_a_newer_hold() {
    let (mut s, c, _p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let generation = s.generation();
    s.fader_live(generation, MASTER, db(-9.)).unwrap();
    let held = gain(&c.lock().unwrap().state().mix, MASTER);
    s.release_fader(generation, MASTER, db(-3.), now).unwrap();
    assert_eq!(s.project().mixer.tracks[0].level, Level::Db(-3.));
    assert_eq!(gain(&c.lock().unwrap().state().mix, MASTER), held);
    s.cancel_fader_previews();
    assert_eq!(
        gain(&c.lock().unwrap().state().mix, MASTER),
        gain(&s.checked_export_state().unwrap().mix, MASTER)
    );
}

#[test]
fn an_unadmitted_release_is_never_an_edit_on_the_poll() {
    let (mut s, c, mut p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let generation = s.generation();
    s.fader_live(generation, MASTER, pan(0.5)).unwrap();
    let steps = s.history_usage();
    while c.lock().unwrap().send(Command::Stop).is_ok() {}
    s.release_fader(generation, MASTER, pan(0.5), now).unwrap();
    p.process(&mut [0.; 1024], 2);
    s.collect_recorded(&[], now);
    assert_eq!(s.history_usage(), steps);
    assert_eq!(s.project().mixer.tracks[0].pan, 0.);
}

#[test]
fn no_op_batch_restores_all_strips_even_when_one_restore_is_rejected() {
    let (mut s, c, _p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let first = s.view().channels[0].mixer_track.unwrap();
    s.add_synth_channel("Pluck", now).unwrap();
    let second = s.view().channels[1].mixer_track.unwrap();
    let generation = s.generation();
    for id in [first, second] {
        s.fader_live(generation, id, db(-9.)).unwrap();
    }
    let mut engine = c.lock().unwrap().state().clone();
    let MixSetup::Controlled { mix, .. } = &mut engine.mix else {
        unreachable!()
    };
    mix.mixer.tracks.retain(|t| t.id.0 != u64::from(first));
    mix.gains.retain(|g| g.track.0 != u64::from(first));
    for source in &mut mix.mixer.sources {
        if source.destination.0 == u64::from(first) {
            source.destination = grooviq_engine::mixer::MASTER;
        }
    }
    c.lock().unwrap().load_state(engine).unwrap();
    let reset = [first, second].map(|id| MixerEdit::SetFader {
        track: IdRef::Id(id),
        level: Level::Db(0.),
        pan: 0.,
    });
    let result = s.edit_mixer(generation, s.mixer_stamp().1, reset.into(), now);
    assert_eq!(gain(&c.lock().unwrap().state().mix, second).left, 1.);
    assert!(!result.unwrap().changed);
}

#[test]
fn mixer_memory_pressure_leaves_release_held_until_retry_or_timeout() {
    let (mut s, c, mut p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let generation = s.generation();
    let steps = s.history_usage();
    let heard = || gain(&c.lock().unwrap().state().mix, MASTER);
    let initial = heard();
    let busy = c.lock().unwrap().hold_mixer_headroom();
    s.fader_live(generation, MASTER, db(-9.)).unwrap();
    let held = heard();
    assert_ne!(held, initial);
    assert!(matches!(
        s.release_fader(generation, MASTER, db(-9.), now).unwrap(),
        FaderRelease::NotYet(ControlError::MixerMemoryBusy { .. }, _)
    ));
    s.collect_recorded(&[], now);
    assert_eq!(s.history_usage(), steps);
    assert_eq!(heard(), held);
    s.expire_fader_release(generation, MASTER, db(-3.));
    assert_eq!(heard(), held);
    s.expire_fader_release(generation, MASTER, db(-9.));
    assert_eq!(heard(), initial);
    drop(busy);
    p.process(&mut [0.; 1024], 2);
    s.collect_recorded(&[], now);
    assert_eq!(s.history_usage(), steps);
    assert_eq!(heard(), initial);
}

#[test]
fn retry_after_undo_preserves_the_newer_field_and_redo() {
    for (first, target) in [(db(-3.), db(-9.)), (pan(0.25), pan(0.75))] {
        let (mut s, c, mut p) = rig();
        let now = Instant::now();
        s.add_synth_channel("Init", now).unwrap();
        let generation = s.generation();
        let heard = || gain(&c.lock().unwrap().state().mix, MASTER);
        let initial = heard();
        s.release_fader(generation, MASTER, first, now).unwrap();
        s.fader_live(generation, MASTER, target).unwrap();
        while c.lock().unwrap().send(Command::Stop).is_ok() {}
        let FaderRelease::NotYet(ControlError::Full, retry) =
            s.release_fader(generation, MASTER, target, now).unwrap()
        else {
            panic!("release must wait")
        };
        p.process(&mut [0.; 1024], 2);
        history::step(&mut s, true, now).unwrap();
        let steps = s.history_usage();
        assert_ne!(heard(), initial);
        assert!(matches!(
            s.retry_fader_release(retry, now).unwrap(),
            FaderRelease::Complete(MixerAck { changed: false, .. })
        ));
        assert_eq!(s.history_usage(), steps);
        assert_eq!(heard(), initial);
        history::step(&mut s, false, now).unwrap();
        assert_ne!(heard(), initial);
    }
}

#[test]
fn retry_after_an_unrelated_field_change_uses_the_current_pair() {
    let (mut s, c, mut p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let generation = s.generation();
    s.fader_live(generation, MASTER, pan(-0.75)).unwrap();
    while c.lock().unwrap().send(Command::Stop).is_ok() {}
    let FaderRelease::NotYet(_, retry) = s
        .release_fader(generation, MASTER, pan(-0.75), now)
        .unwrap()
    else {
        panic!("release must wait")
    };
    p.process(&mut [0.; 1024], 2);
    s.release_fader(generation, MASTER, db(-3.), now).unwrap();
    assert!(matches!(
        s.retry_fader_release(retry, now).unwrap(),
        FaderRelease::Complete(MixerAck { changed: true, .. })
    ));
    let master = &s.project().mixer.tracks[0];
    assert_eq!((master.level, master.pan), (Level::Db(-3.), -0.75));
}

#[test]
fn a_newer_pan_hold_survives_release_and_only_its_own_expiry_ends_it() {
    let (mut s, c, _p) = rig();
    let now = Instant::now();
    s.add_synth_channel("Init", now).unwrap();
    let generation = s.generation();
    let heard = || gain(&c.lock().unwrap().state().mix, MASTER);
    s.fader_live(generation, MASTER, pan(1.)).unwrap();
    let held = heard();
    s.release_fader(generation, MASTER, pan(-0.5), now).unwrap();
    assert_eq!(s.project().mixer.tracks[0].pan, -0.5);
    assert_eq!(heard(), held);
    s.expire_fader_release(generation, MASTER, pan(-0.5));
    assert_eq!(heard(), held);
    s.expire_fader_release(generation + 1, MASTER, pan(1.));
    assert_eq!(heard(), held);
    s.expire_fader_release(generation, MASTER, pan(1.));
    assert_eq!(
        heard(),
        gain(&s.checked_export_state().unwrap().mix, MASTER)
    );
}

#[test]
fn a_direct_restore_stops_retrying_and_missing_release_values_are_refused() {
    let (mut s, c, mut p) = rig();
    let now = Instant::now();
    let generation = s.generation();
    s.fader_live(generation, MASTER, pan(1.)).unwrap();
    assert!(matches!(
        s.release_fader(generation, MASTER, FaderMove::Pan(None), now),
        Err(SessionError::InvalidValue(_))
    ));
    while c.lock().unwrap().send(Command::Stop).is_ok() {}
    s.fader_live(generation, MASTER, FaderMove::Pan(None))
        .unwrap();
    let before = c.lock().unwrap().mix_revision();
    p.process(&mut [0.; 1024], 2);
    s.collect_recorded(&[], now);
    assert_eq!(c.lock().unwrap().mix_revision(), before + 1);
    p.process(&mut [0.; 1024], 2);
    s.collect_recorded(&[], now);
    assert_eq!(c.lock().unwrap().mix_revision(), before + 1);
}
