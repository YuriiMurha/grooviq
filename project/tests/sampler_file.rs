use grooviq_project::{
    Project, ProjectKey, SampleFile, SampleFiles, decode_samples, engine_state, load,
    sampler_edit::{Accepted, Playback, Provenance, SamplerEdit, SliceSettings},
    save, save_with, validate_save,
};
use serde_json::{Value, json};
use std::{io::Write, path::Path, sync::Arc};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

fn original() -> SampleFile {
    let mut wav = b"RIFF".to_vec();
    wav.extend(548u32.to_le_bytes());
    wav.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\xbb\0\0\x00\x77\x01\0\x02\0\x10\0data");
    wav.extend(512u32.to_le_bytes());
    for i in 0..256i16 {
        wav.extend((i * 64).to_le_bytes());
    }
    SampleFile {
        name: "loop.wav".into(),
        bytes: Arc::new(wav),
    }
}

fn fixture() -> (Project, SampleFiles) {
    let file = original();
    let mut project = Project::new();
    project.channels.push(
        serde_json::from_value(
            json!({"id":1,"name":"Loop","sample":{"path":"loop.wav"},"sampler":{"declick":0.0}}),
        )
        .unwrap(),
    );
    project.patterns[0]
        .notes
        .push(serde_json::from_value(json!({"id":1,"channel":1,"tick":0,"key":61})).unwrap());
    project.patterns[0].next_note_id = 2;
    let mut second = project.patterns[0].clone();
    second.id = 2;
    project.patterns.push(second);
    project.next_id = 3;
    let mut edit = SamplerEdit::new(&file, 48000, 256).unwrap();
    edit.map = edit
        .map
        .recut(&[0, 64, 128], 0)
        .unwrap()
        .join(64)
        .unwrap()
        .split(96, 2)
        .unwrap()
        .trim(16..240)
        .unwrap();
    edit.map = edit
        .map
        .with_settings(
            0,
            SliceSettings {
                reverse: true,
                fade_out: 8,
                cents: -100,
                gain: 0.5,
                ..Default::default()
            },
        )
        .unwrap();
    edit.mode = Playback::Slices;
    edit.fade_in = 8;
    edit.fade_out = 12;
    edit.level = 2.;
    edit.tempo = Some(Accepted {
        value: 124.,
        provenance: Provenance::LoopTag,
    });
    edit.key = Some(Accepted {
        value: ProjectKey {
            root: 2,
            scale: "minor".into(),
        },
        provenance: Provenance::Manual,
    });
    edit.triggers = vec![0, 80, 150];
    project.sampler_edits.insert(1, edit);
    (project, SampleFiles::from([(1, file)]))
}

fn manifest(path: &Path) -> Value {
    let mut archive = ZipArchive::new(std::fs::File::open(path).unwrap()).unwrap();
    assert_eq!(archive.len(), 2);
    serde_json::from_reader(archive.by_name("project.json").unwrap()).unwrap()
}

fn rewrite(path: &Path, change: impl FnOnce(&mut Value)) {
    let mut doc = manifest(path);
    change(&mut doc);
    let name = doc["channels"][0]["sample"]["file"].as_str().unwrap();
    let mut zip = ZipWriter::new(std::fs::File::create(path).unwrap());
    zip.start_file("project.json", SimpleFileOptions::default())
        .unwrap();
    serde_json::to_writer(&mut zip, &doc).unwrap();
    zip.start_file(name, SimpleFileOptions::default()).unwrap();
    zip.write_all(&original().bytes).unwrap();
    zip.finish().unwrap();
}

#[test]
fn older_reader_refuses_saved_slice_map() {
    let (project, files) = fixture();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chop.grooviq");
    save(&project, &files, &path).unwrap();
    // The previous reader checks only the envelope before typing any fields.
    let mut zip = ZipArchive::new(std::fs::File::open(&path).unwrap()).unwrap();
    #[derive(serde::Deserialize)]
    struct Header {
        format: String,
        version: u32,
    }
    let header: Header = serde_json::from_reader(zip.by_name("project.json").unwrap()).unwrap();
    assert_eq!(header.format, grooviq_project::FORMAT);
    assert!(header.version > 5);
}

#[test]
fn a_joined_key_stays_reserved_across_patterns_and_an_interrupted_save() {
    let (project, files) = fixture();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chop.grooviq");
    save(&project, &files, &path).unwrap();
    let original = std::fs::read(&path).unwrap();
    assert!(save_with(&Project::new(), &SampleFiles::new(), &path, true).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), original);
    let loaded = load(&path).unwrap();
    assert!(loaded.warnings.is_empty(), "{:?}", loaded.warnings);
    assert_eq!(loaded.project.sampler_edits, project.sampler_edits);
    assert_eq!(loaded.project.patterns, project.patterns);
    assert_eq!(loaded.samples[&1].bytes, files[&1].bytes);
    let edit = loaded.project.sampler_edits.get(1).unwrap();
    assert_eq!(edit.map.range_for_key(61), None);
    let split = edit.map.split(200, 2).unwrap();
    assert_eq!(split.range_for_key(61), None);
    assert_eq!(split.range_for_key(64), Some(200..240));
    assert_eq!(
        manifest(&path)["samplerEdits"]["1"]["triggers"],
        json!([0, 80, 150])
    );
}

#[test]
fn invalid_edits_do_not_erase_notes_or_substitute_the_original() {
    let (project, files) = fixture();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("bad.grooviq");
    let cases: &[(&str, Value)] = &[
        ("/version", json!(99)),
        ("/mode", json!("unknown")),
        ("/map/slices/1/id", json!(0)),
        ("/map/slices/1/key", json!(60)),
        ("/map/slices/1/key", json!(59)),
        ("/map/slices/1/key", json!(124)),
        ("/map/slices/1/start", json!(129)),
        ("/map/nextId", json!(3)),
        ("/map/trim/end", json!(257)),
        ("/source/sha256/0", json!(999)),
        ("/source/frames", json!(u64::MAX)),
        ("/source/rate", json!(0)),
        ("/map/slices/0/settings/gain", json!(null)),
        ("/level", json!(-1)),
        ("/triggers", json!([0, 100, 100])),
        ("/key/value/root", json!(12)),
        ("/tempo/value", json!(401)),
        ("/fadeOut", json!(u64::MAX)),
    ];
    for (field, bad) in cases {
        save(&project, &files, &path).unwrap();
        rewrite(&path, |doc| {
            *doc["samplerEdits"]["1"].pointer_mut(field).unwrap() = bad.clone();
        });
        let loaded = load(&path).unwrap();
        assert_eq!(loaded.project.patterns, project.patterns);
        assert_eq!(loaded.samples[&1].bytes, files[&1].bytes);
        assert!(loaded.project.sampler_edits.quarantined(1), "{field}");
        assert!(!loaded.warnings.is_empty());
        assert!(validate_save(&loaded.project, &loaded.samples).is_err());
        let decoded = decode_samples(&loaded);
        let state = engine_state(&loaded.project, &decoded.samples).unwrap();
        assert!(state.channels[0].instrument.sample().is_none(), "{field}");
    }
}

#[test]
fn the_previous_format_ignores_future_edits_and_keeps_legacy_audio() {
    let (mut project, files) = fixture();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("old.grooviq");
    save(&project, &files, &path).unwrap();
    rewrite(&path, |doc| {
        doc["version"] = json!(5);
        doc["samplerEdits"] = json!({"1":{"version":99}});
    });
    let loaded = load(&path).unwrap();
    assert!(loaded.project.sampler_edits.is_empty());
    assert!(loaded.warnings.is_empty());
    let pcm = decode_samples(&loaded);
    project.sampler_edits.remove(1);
    let expected = engine_state(&project, &pcm.samples).unwrap();
    assert!(expected.channels[0].instrument.sample().is_some());
    assert_eq!(
        engine_state(&loaded.project, &pcm.samples).unwrap(),
        expected
    );
    save(&loaded.project, &loaded.samples, &path).unwrap();
    assert!(manifest(&path).get("samplerEdits").is_none());
}

#[test]
fn oversized_recipes_and_wrong_originals_are_quarantined_without_losing_other_channels() {
    let (mut project, mut files) = fixture();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("broken.grooviq");
    let mut second = project.channels[0].clone();
    second.id = 3;
    project.channels.push(second);
    project.next_id = 4;
    files.insert(3, original());
    project
        .sampler_edits
        .insert(3, project.sampler_edits.get(1).unwrap().clone());
    for case in 0..4 {
        save(&project, &files, &path).unwrap();
        rewrite(&path, |doc| {
            let edit = &mut doc["samplerEdits"]["1"];
            match case {
                0 => {
                    edit["map"]["slices"] = Value::Array(vec![edit["map"]["slices"][0].clone(); 65])
                }
                1 => edit["triggers"] = json!(vec![0; 65]),
                2 => edit["source"]["sha256"] = json!(vec![0; 32]),
                _ => edit["key"]["value"]["scale"] = json!("x".repeat(40000)),
            }
        });
        let loaded = load(&path).unwrap();
        assert!(loaded.project.sampler_edits.quarantined(1));
        assert!(loaded.project.sampler_edits.get(3).is_some());
        let state = engine_state(&loaded.project, &decode_samples(&loaded).samples).unwrap();
        assert!(state.channels[0].instrument.sample().is_none());
        assert!(state.channels[1].instrument.sampler_revision().is_some());
        assert_eq!(loaded.project.patterns, project.patterns);
        assert_eq!(loaded.samples[&1].bytes, files[&1].bytes);
    }
}

#[test]
fn invalid_in_memory_values_cannot_replace_a_good_file() {
    let (project, files) = fixture();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("previous.grooviq");
    save(&project, &files, &path).unwrap();
    let before = std::fs::read(&path).unwrap();
    for case in 0..5 {
        let mut bad = project.clone();
        let mut edit = bad.sampler_edits.get(1).unwrap().clone();
        match case {
            0 => edit.level = f32::NAN,
            1 => edit.tempo.as_mut().unwrap().value = f32::INFINITY,
            2 => edit.source.sha256[0] ^= 1,
            3 => edit.mode = Playback::One(1),
            _ => {
                edit.map = edit
                    .map
                    .with_settings(
                        0,
                        SliceSettings {
                            gain: f32::NEG_INFINITY,
                            ..Default::default()
                        },
                    )
                    .unwrap()
            }
        }
        bad.sampler_edits.insert(1, edit);
        assert!(validate_save(&bad, &files).is_err());
        assert!(save(&bad, &files, &path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
}

#[test]
fn decoded_geometry_mismatch_is_silent_and_blocks_export_and_save() {
    use grooviq_engine::{EngineConfig, engine};
    use grooviq_project::session::Session;
    let (project, files) = fixture();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("wrong-rate.grooviq");
    save(&project, &files, &path).unwrap();
    rewrite(&path, |doc| {
        doc["samplerEdits"]["1"]["source"]["rate"] = json!(44100)
    });
    let loaded = load(&path).unwrap();
    let pcm = decode_samples(&loaded);
    let (controller, _processor) = engine(EngineConfig {
        sample_rate: 48000.,
    });
    let controller = Arc::new(std::sync::Mutex::new(controller));
    let mut session = Session::new(controller.clone());
    let opened = session.open(&path, loaded, pcm).unwrap();
    assert!(!opened.warnings.is_empty());
    assert!(
        controller.lock().unwrap().state().channels[0]
            .instrument
            .sample()
            .is_none()
    );
    assert_eq!(session.sample(1).unwrap().len(), 256);
    assert_eq!(
        session.project().patterns[0].notes,
        project.patterns[0].notes
    );
    assert!(session.checked_export_state().is_err());
    assert!(session.save(None, dir.path()).is_err());
}

#[test]
fn a_new_whole_buffer_needs_room_before_the_session_changes() {
    use grooviq_engine::{EngineConfig, engine, media_budget::MediaBudget};
    use grooviq_project::session::Session;
    let (mut project, files) = fixture();
    let mut edit = project.sampler_edits.get(1).unwrap().clone();
    edit.mode = Playback::Whole;
    project.sampler_edits.insert(1, edit);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("edited.grooviq");
    save(&project, &files, &path).unwrap();
    let loaded = load(&path).unwrap();
    let pcm = decode_samples(&loaded);
    let input = &pcm.samples[&1];
    let input_bytes =
        loaded.samples[&1].bytes.capacity() + (input.l.capacity() + input.r.capacity()) * 4;
    let (controller, _processor) = engine(EngineConfig {
        sample_rate: 48000.,
    });
    let controller = Arc::new(std::sync::Mutex::new(controller));
    let mut session = Session::new(controller.clone());
    session.set_media_budget(MediaBudget::with_limit(input_bytes + 256 * 8 - 1));
    let before = session.project().clone();
    let previous = controller.lock().unwrap().state().clone();
    assert!(session.open(&path, loaded, pcm).is_err());
    assert_eq!(session.project(), &before);
    assert_eq!(controller.lock().unwrap().state(), &previous);
}

#[test]
fn every_mode_opens_and_exports_the_same_bank_with_trim_applied_once() {
    use grooviq_engine::{EngineConfig, engine};
    use grooviq_project::session::Session;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("playable.grooviq");
    for mode in [Playback::Whole, Playback::Slices, Playback::One(2)] {
        let (mut project, files) = fixture();
        let mut edit = project.sampler_edits.get(1).unwrap().clone();
        edit.mode = mode;
        project.sampler_edits.insert(1, edit);
        save(&project, &files, &path).unwrap();
        let loaded = load(&path).unwrap();
        let pcm = decode_samples(&loaded);
        let (controller, _processor) = engine(EngineConfig {
            sample_rate: 48000.,
        });
        let controller = Arc::new(std::sync::Mutex::new(controller));
        let mut session = Session::new(controller.clone());
        session.open(&path, loaded, pcm).unwrap();
        let exported = session.checked_export_state().unwrap();
        let live = controller.lock().unwrap().state().clone();
        assert_eq!(exported.channels, live.channels);
        let instrument = &live.channels[0].instrument;
        assert_eq!(&instrument.params()[3..5], &[0.0625, 0.9375]);
        let bank = instrument.sampler_revision().unwrap();
        match mode {
            Playback::Whole => assert!(!Arc::ptr_eq(bank.audio(), instrument.sample().unwrap())),
            Playback::One(id) => assert_eq!(bank.lookup(70).unwrap().id, id),
            Playback::Slices => {
                assert!(bank.lookup(61).is_none());
                assert_eq!(bank.lookup(60).unwrap().source, 0..96);
                assert_eq!(bank.lookup(63).unwrap().slot_frames, 70);
            }
        }
    }
}

use grooviq_engine::{AudioProcessor, Controller, EngineConfig, engine};
use grooviq_project::session::{Edit, Session};
use std::{sync::Mutex, time::Instant};

fn open_session(path: &Path) -> (Session, Arc<Mutex<Controller>>, AudioProcessor) {
    let loaded = load(path).unwrap();
    let decoded = decode_samples(&loaded);
    let (controller, mut p) = engine(EngineConfig {
        sample_rate: 48000.,
    });
    let c = Arc::new(Mutex::new(controller));
    let mut session = Session::new(c.clone());
    session.open(path, loaded, decoded).unwrap();
    p.process(&mut [0.; 128], 2);
    (session, c, p)
}

fn broken_archive(path: &Path) {
    let (mut project, files) = fixture();
    project.patterns[0].notes.clear();
    save(&project, &files, path).unwrap();
    rewrite(path, |doc| {
        doc["samplerEdits"]["1"]["version"] = json!(999);
    });
}

#[test]
fn damaged_recipe_does_not_block_note_edits_or_autosave() {
    use grooviq_project::{
        autosave::{AutosaveTick, autosave_tick},
        recovery::RecoveryDir,
        session::AUTOSAVE_PERIOD,
    };
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("broken.grooviq");
    broken_archive(&path);
    let mut doc = manifest(&path);
    let original = doc["samplerEdits"]["1"].take();
    let (mut session, c, _p) = open_session(&path);
    assert!(
        c.lock().unwrap().state().channels[0]
            .instrument
            .sample()
            .is_none()
    );
    let now = Instant::now();
    session
        .apply(
            Edit::ToggleStep {
                channel: 1,
                step: 2,
            },
            now,
        )
        .unwrap();
    session.apply(Edit::SetTempo { bpm: 121. }, now).unwrap();
    assert!(session.checked_export_state().is_err());
    let session = Mutex::new(session);
    let root = dir.path().join("recovery");
    let (recovery, _) = RecoveryDir::start(&root).unwrap();
    let recovery = Mutex::new(Some(recovery));
    assert!(matches!(
        autosave_tick(&session, &recovery, now + AUTOSAVE_PERIOD),
        AutosaveTick::Written(_)
    ));
    drop(recovery);
    let (_recovery, found) = RecoveryDir::start(&root).unwrap();
    let manual = dir.path().join("manual.grooviq");
    session
        .lock()
        .unwrap()
        .save(Some(&manual), dir.path())
        .unwrap();
    for file in [&manual, &found[0].file] {
        assert_eq!(manifest(file)["samplerEdits"]["1"], original);
        let loaded = load(file).unwrap();
        assert_eq!(loaded.project.bpm, 121.);
        assert_eq!(loaded.project.patterns[0].notes[0].tick, 480);
        assert_eq!(loaded.samples[&1].bytes, super_original().bytes);
        assert!(loaded.project.sampler_edits.quarantined(1));
    }
}

fn super_original() -> SampleFile {
    original()
}

#[test]
fn remove_and_undo_restore_the_edited_sampler() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("remove.grooviq");
    let (project, files) = fixture();
    save(&project, &files, &path).unwrap();
    let (mut s, c, mut p) = open_session(&path);
    let before = c.lock().unwrap().state().channels[0].clone();
    assert!(before.instrument.sampler_revision().is_some());
    s.apply(Edit::RemoveChannel { channel: 1 }, Instant::now())
        .unwrap();
    assert!(s.project().channels.is_empty());
    p.process(&mut [0.; 1024], 2);
    let (g, r) = s.mixer_stamp();
    s.step_project_history(g, r, true, Instant::now()).unwrap();
    assert_eq!(c.lock().unwrap().state().channels[0], before);
    assert_eq!(s.project().patterns[0].notes, project.patterns[0].notes);
}

#[test]
fn same_bytes_relink_keeps_the_live_and_exported_bank_identical() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("original.grooviq");
    let (project, files) = fixture();
    save(&project, &files, &path).unwrap();
    let (mut s, c, mut p) = open_session(&path);
    let expected = s.checked_export_state().unwrap();
    assert!(expected.channels[0].instrument.sampler_revision().is_some());
    s.set_channel_sample(
        1,
        Path::new("relocated.wav"),
        original(),
        s.sample(1).unwrap(),
        Instant::now(),
    )
    .unwrap();
    assert_eq!(c.lock().unwrap().state().channels, expected.channels);
    let exported = s.checked_export_state().unwrap();
    assert_eq!(exported.channels, expected.channels);
    let note = grooviq_engine::Command::ChannelNote {
        channel: grooviq_engine::ChannelId(1),
        key: 60,
        on: true,
        velocity: 1.,
        id: grooviq_engine::NoteId(101),
    };
    c.lock().unwrap().send(note).unwrap();
    let mut out = [0.; 512];
    p.process(&mut out, 2);
    let reference = grooviq_engine::render_offline_with(
        EngineConfig {
            sample_rate: 48000.,
        },
        exported,
        &[(0, note)],
        256,
        64,
    );
    assert!(reference.iter().any(|s| s.abs() > 0.01));
    assert_eq!(&out[..], reference);
}
