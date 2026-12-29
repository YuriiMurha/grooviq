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
    edit.map = edit.map.with_triggers(&[0, 80, 150]).unwrap();
    project.channels[0].sampler_edit = Some(Box::new(edit.into()));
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
fn saved_slice_map_declares_the_chop_version() {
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
    assert_eq!(header.version, 7);
    use sha2::{Digest, Sha256};
    let hash = format!("{:x}", Sha256::digest(&*files[&1].bytes));
    assert_eq!(
        manifest(&path)["channels"][0]["samplerEdit"]["source"]["sha256"],
        hash
    );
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
    assert_eq!(
        loaded.project.channels[0].sampler_edit,
        project.channels[0].sampler_edit
    );
    assert_eq!(loaded.project.patterns, project.patterns);
    assert_eq!(loaded.samples[&1].bytes, files[&1].bytes);
    let edit = loaded.project.channels[0].recipe().unwrap();
    assert_eq!(edit.map.range_for_key(61), None);
    let split = edit.map.split(200, 2).unwrap();
    assert_eq!(split.range_for_key(61), None);
    assert_eq!(split.range_for_key(64), Some(200..240));
    assert_eq!(edit.map.triggers().unwrap(), [0, 80, 150]);
    assert_eq!(edit.source.channels, 1);
    let doc = manifest(&path);
    let map = &doc["channels"][0]["samplerEdit"]["map"];
    assert!(map.get("frames").is_none());
    assert_eq!(map["slices"][1]["triggerOffset"], -16);
    assert_eq!(split.triggers().unwrap(), [0, 80, 150, 222]);
    assert_eq!(split.join(200).unwrap().triggers().unwrap(), [0, 80, 150]);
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
        ("/source/sha256", json!(vec![0; 32])),
        ("/source/sha256", json!("A".repeat(64))),
        ("/source/sha256", json!("a".repeat(63))),
        ("/source/frames", json!(u64::MAX)),
        ("/source/rate", json!(0)),
        ("/map/slices/0/settings/gain", json!(null)),
        ("/map/slices/0/settings/fadeOut", json!(97)),
        ("/map/slices/0/settings/cents", json!(1201)),
        ("/key/value/scale", json!("ultra")),
        ("/fadeIn", json!(257)),
        ("/level", json!(-1)),
        ("/level", json!(10_000.0_f32.next_up())),
        ("/map/slices/1/triggerOffset", json!(54)),
        ("/source/channels", json!(2)),
        ("/key/value/root", json!(12)),
        ("/tempo/value", json!(401)),
        ("/fadeOut", json!(u64::MAX)),
    ];
    for (field, bad) in cases {
        save(&project, &files, &path).unwrap();
        rewrite(&path, |doc| {
            *doc["channels"][0]["samplerEdit"]
                .pointer_mut(field)
                .unwrap() = bad.clone();
        });
        let loaded = load(&path).unwrap();
        assert_eq!(loaded.project.patterns, project.patterns);
        assert_eq!(loaded.samples[&1].bytes, files[&1].bytes);
        assert!(loaded.project.channels[0].sampler_quarantined(), "{field}");
        assert!(!loaded.warnings.is_empty());
        validate_save(&loaded.project, &loaded.samples).unwrap();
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
    for version in 1..=6 {
        rewrite(&path, |doc| {
            doc["version"] = json!(version);
            doc["channels"][0]["samplerEdit"] = json!({"version":99});
        });
        let old = load(&path).unwrap();
        assert!(old.project.channels[0].sampler_edit.is_none());
    }
    let loaded = load(&path).unwrap();
    assert!(loaded.project.channels[0].sampler_edit.is_none());
    assert!(loaded.warnings.is_empty());
    let pcm = decode_samples(&loaded);
    project.channels[0].sampler_edit = None;
    let expected = engine_state(&project, &pcm.samples).unwrap();
    assert!(expected.channels[0].instrument.sample().is_some());
    assert_eq!(
        engine_state(&loaded.project, &pcm.samples).unwrap(),
        expected
    );
    save(&loaded.project, &loaded.samples, &path).unwrap();
    assert!(manifest(&path)["channels"][0].get("samplerEdit").is_none());
}

#[test]
fn oversized_recipes_and_wrong_originals_are_quarantined_without_losing_other_channels() {
    let (mut project, mut files) = fixture();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("broken.grooviq");
    let mut second = project.channels[0].clone();
    second.id = 3;
    second.name = "Other".into();
    project.channels.push(second);
    project.next_id = 4;
    files.insert(3, original());
    for case in 0..5 {
        save(&project, &files, &path).unwrap();
        rewrite(&path, |doc| {
            let edit = &mut doc["channels"][0]["samplerEdit"];
            match case {
                0 => {
                    edit["map"]["slices"] = Value::Array(vec![edit["map"]["slices"][0].clone(); 65])
                }
                1 => edit["map"]["slices"][1]["triggerOffset"] = json!(i64::MAX),
                2 => edit["source"]["sha256"] = json!("0".repeat(64)),
                3 => edit["level"] = json!(1e30),
                _ => edit["key"]["value"]["scale"] = json!("x".repeat(40000)),
            }
        });
        let loaded = load(&path).unwrap();
        assert!(loaded.project.channels[0].sampler_quarantined());
        assert!(loaded.warnings.iter().any(|w| w.contains("Loop")));
        assert!(loaded.project.channels[1].recipe().is_some());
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
        let mut edit = bad.channels[0].recipe().unwrap().clone();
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
        bad.channels[0].sampler_edit = Some(Box::new(edit.into()));
        assert!(validate_save(&bad, &files).is_err());
        assert!(save(&bad, &files, &path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
}

#[test]
fn decoded_geometry_mismatch_is_silent_and_blocks_only_export() {
    use grooviq_engine::{EngineConfig, engine};
    use grooviq_project::session::Session;
    let (project, files) = fixture();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("wrong-rate.grooviq");
    save(&project, &files, &path).unwrap();
    rewrite(&path, |doc| {
        doc["channels"][0]["samplerEdit"]["source"]["rate"] = json!(44100)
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
    assert!(!session.view().channels[0].step_audible);
    assert_eq!(
        session.project().patterns[0].notes,
        project.patterns[0].notes
    );
    assert!(session.checked_export_state().is_err());
    session.save(None, dir.path()).unwrap();
}

#[test]
fn moved_cuts_alone_charge_one_whole_buffer_at_the_level_limit() {
    let (mut project, files) = fixture();
    let (mut edit, _) = moved();
    edit.level = 10_000.;
    project.channels[0].sampler_edit = Some(Box::new(edit.into()));
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("moved.grooviq");
    save(&project, &files, &path).unwrap();
    let loaded = load(&path).unwrap();
    assert_eq!(loaded.project.channels[0].recipe().unwrap().level, 10_000.);
    let pcm = decode_samples(&loaded);
    let input = &pcm.samples[&1];
    let input_bytes =
        loaded.samples[&1].bytes.capacity() + (input.l.capacity() + input.r.capacity()) * 4;
    let (c, _p) = engine(EngineConfig {
        sample_rate: 48000.,
    });
    let mut s = Session::new(Arc::new(Mutex::new(c)));
    s.open(&path, loaded, pcm).unwrap();
    assert_eq!(s.media_budget().used(), input_bytes + 256 * 8);
}

#[test]
fn a_new_whole_buffer_needs_room_before_the_session_changes() {
    use grooviq_engine::{EngineConfig, engine, media_budget::MediaBudget};
    use grooviq_project::session::Session;
    let (mut project, files) = fixture();
    let mut edit = project.channels[0].recipe().unwrap().clone();
    edit.mode = Playback::Whole;
    project.channels[0].sampler_edit = Some(Box::new(edit.into()));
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
    let error = session.open(&path, loaded, pcm).err().unwrap();
    assert_eq!(
        error.to_string(),
        grooviq_project::mixer::MixerError::SamplerMemory("Loop".into()).to_string()
    );
    assert_eq!(session.project(), &before);
    assert_eq!(controller.lock().unwrap().state(), &previous);
    assert_eq!(session.media_budget().used(), 0);
    session.set_media_budget(MediaBudget::with_limit(input_bytes + 256 * 8));
    let loaded = load(&path).unwrap();
    let pcm = decode_samples(&loaded);
    session.open(&path, loaded, pcm).unwrap();
    assert_eq!(session.media_budget().used(), input_bytes + 256 * 8);
}

#[test]
fn every_mode_opens_and_exports_the_same_bank_with_trim_applied_once() {
    use grooviq_engine::{EngineConfig, engine};
    use grooviq_project::session::Session;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("playable.grooviq");
    for mode in [Playback::Whole, Playback::Slices, Playback::One(2)] {
        let (mut project, files) = fixture();
        let mut edit = project.channels[0].recipe().unwrap().clone();
        edit.mode = mode;
        project.channels[0].sampler_edit = Some(Box::new(edit.into()));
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
        assert_eq!(&instrument.params()[3..5], &[0., 1.]);
        let bank = instrument.sampler_revision().unwrap();
        assert_eq!(
            bank.trim(),
            Some(if mode == Playback::Whole {
                17..256
            } else {
                16..240
            })
        );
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
use grooviq_project::session::{Edit, InstrumentParam, Session};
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

const BROKEN: &str = r#"{ "version" : 999,  "nested": [1.50,  2], "extra" : "recover" }"#;

fn broken_archive(path: &Path) {
    let (mut project, files) = fixture();
    project.patterns[0].notes.clear();
    save(&project, &files, path).unwrap();
    write_raw_recipe(path, BROKEN);
}

fn write_raw_recipe(path: &Path, raw: &str) {
    let mut doc = manifest(path);
    doc["channels"][0]["samplerEdit"] = json!("replace");
    let json = serde_json::to_string(&doc)
        .unwrap()
        .replace(r#""replace""#, raw);
    let mut zip = ZipWriter::new(std::fs::File::create(path).unwrap());
    zip.start_file("project.json", SimpleFileOptions::default())
        .unwrap();
    zip.write_all(json.as_bytes()).unwrap();
    zip.start_file(
        doc["channels"][0]["sample"]["file"].as_str().unwrap(),
        SimpleFileOptions::default(),
    )
    .unwrap();
    zip.write_all(&original().bytes).unwrap();
    zip.finish().unwrap();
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
    let error = session.checked_export_state().unwrap_err().to_string();
    assert!(error.contains("Loop"));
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
        use std::io::Read;
        let mut archive = ZipArchive::new(std::fs::File::open(file).unwrap()).unwrap();
        let mut text = String::new();
        archive
            .by_name("project.json")
            .unwrap()
            .read_to_string(&mut text)
            .unwrap();
        assert!(text.contains(BROKEN));
        let loaded = load(file).unwrap();
        assert_eq!(loaded.project.bpm, 121.);
        assert_eq!(loaded.project.patterns[0].notes[0].tick, 480);
        assert_eq!(loaded.samples[&1].bytes, original().bytes);
        assert!(loaded.project.channels[0].sampler_quarantined());
    }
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

#[test]
fn duplicate_plays_the_same_edit_and_keeps_independent_settings() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("dupe.grooviq");
    let (project, files) = fixture();
    save(&project, &files, &path).unwrap();
    let (mut s, c, _p) = open_session(&path);
    let (g, r) = s.mixer_stamp();
    let (copy, _) = s.duplicate_instrument(g, r, 1, Instant::now()).unwrap();
    let before = s.checked_export_state().unwrap();
    assert!(before.channels[0].instrument.sampler_revision().is_some());
    assert_eq!(before.channels[0].instrument, before.channels[1].instrument);
    assert_eq!(c.lock().unwrap().state().channels, before.channels);
    s.apply(
        Edit::SetSamplerParam {
            channel: copy,
            param: "gain".into(),
            value: -6.,
        },
        Instant::now(),
    )
    .unwrap();
    let after = s.checked_export_state().unwrap();
    assert_eq!(after.channels[0], before.channels[0]);
    assert_ne!(after.channels[1].instrument, before.channels[1].instrument);
    let mut independent = s.project().clone();
    let mut changed = independent.channels[1].recipe().unwrap().clone();
    changed.level = 0.25;
    independent.channels[1].sampler_edit = Some(Box::new(changed.into()));
    assert_eq!(independent.channels[0].recipe().unwrap().level, 2.);
    assert_eq!(independent.channels[1].recipe().unwrap().level, 0.25);
}

#[test]
fn correct_bytes_recover_a_missing_recipe_without_accepting_a_different_sound() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("missing.grooviq");
    let (project, files) = fixture();
    save(&project, &files, &path).unwrap();
    let pcm = decode_samples(&load(&path).unwrap())
        .samples
        .remove(&1)
        .unwrap();
    let doc = manifest(&path);
    let mut zip = ZipWriter::new(std::fs::File::create(&path).unwrap());
    zip.start_file("project.json", SimpleFileOptions::default())
        .unwrap();
    serde_json::to_writer(&mut zip, &doc).unwrap();
    zip.finish().unwrap();
    let (mut s, c, _p) = open_session(&path);
    assert!(s.project().channels[0].sampler_quarantined());
    let before = s.project().clone();
    let mut other = original();
    Arc::make_mut(&mut other.bytes)[64] ^= 1;
    assert!(
        s.set_channel_sample(
            1,
            Path::new("other.wav"),
            other,
            pcm.clone(),
            Instant::now()
        )
        .is_err()
    );
    assert_eq!(s.project(), &before);
    assert!(s.checked_export_state().is_err());
    s.set_channel_sample(1, Path::new("found.wav"), original(), pcm, Instant::now())
        .unwrap();
    let state = s.checked_export_state().unwrap();
    assert_eq!(state.channels, c.lock().unwrap().state().channels);
    assert!(state.channels[0].instrument.sampler_revision().is_some());
    assert_eq!(
        s.project().channels[0].recipe(),
        project.channels[0].recipe()
    );
    s.save(None, dir.path()).unwrap();
    assert_eq!(
        load(&path).unwrap().project.channels[0].recipe(),
        project.channels[0].recipe()
    );
}

#[test]
fn an_edit_owns_trim_even_with_conflicting_legacy_values() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("trim.grooviq");
    let (mut project, files) = fixture();
    project.channels[0].sampler.insert("start".into(), 0.5);
    save(&project, &files, &path).unwrap();
    let (mut s, c, _p) = open_session(&path);
    let before = c.lock().unwrap().state().clone();
    let view = s.sampler_trim_view(1).unwrap();
    assert_eq!((view.start, view.end), (0.0625, 0.9375));
    assert!(
        s.sampler_trim_reset(1, &view.stamp, Instant::now())
            .is_err()
    );
    for name in ["start", "end"] {
        assert!(s.param_live(1, name, 0.4).is_err());
        for command in [
            Edit::SetSamplerParam {
                channel: 1,
                param: name.into(),
                value: 0.4,
            },
            Edit::SetInstrumentParam {
                channel: 1,
                param: name.into(),
                value: 0.4,
            },
            Edit::SetInstrumentParams {
                channel: 1,
                values: vec![
                    InstrumentParam {
                        param: "gain".into(),
                        value: -6.,
                    },
                    InstrumentParam {
                        param: name.into(),
                        value: 0.4,
                    },
                ],
            },
        ] {
            assert!(s.apply(command, Instant::now()).is_err());
        }
    }
    assert_eq!(c.lock().unwrap().state(), &before);
    assert!(s.history_head(true).is_none());
    assert_eq!(s.project().channels[0].sampler, project.channels[0].sampler);
    assert_eq!(
        before.channels[0]
            .instrument
            .sampler_revision()
            .unwrap()
            .trim(),
        Some(16..240)
    );
}

#[test]
fn a_synth_ignores_a_sampler_recipe_and_remains_playable() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("synth.grooviq");
    let (project, files) = fixture();
    save(&project, &files, &path).unwrap();
    rewrite(&path, |doc| {
        doc["channels"][0]["instrument"] = json!("synth");
        doc["channels"][0]["samplerEdit"] = json!({"version":999});
    });
    let loaded = load(&path).unwrap();
    assert!(!loaded.project.channels[0].sampler_quarantined());
    assert!(!loaded.warnings.iter().any(|w| w.contains("sampler edit")));
    let (mut s, _, _) = open_session(&path);
    assert!(s.checked_export_state().is_ok());
    s.save(None, dir.path()).unwrap();
    assert_eq!(
        manifest(&path)["channels"][0]["samplerEdit"],
        json!({"version":999})
    );
}

#[test]
fn a_split_limits_only_the_inherited_offset_and_explicit_crossings_are_refused() {
    use grooviq_project::sampler_edit::{MapError, SliceMap};
    let map = SliceMap::new(300, ())
        .unwrap()
        .recut(&[0, 100, 200], 0)
        .unwrap()
        .with_triggers(&[0, 150, 180])
        .unwrap();
    let split = map.split(199, 0).unwrap();
    assert_eq!(split.triggers().unwrap(), [0, 150, 179, 180]);
    assert_eq!(split.slices()[2].trigger_offset, -20);
    assert_eq!(split.join(199).unwrap().triggers().unwrap(), [0, 150, 180]);
    assert_eq!(
        split.with_triggers(&[0, 150, 180, 180]),
        Err(MapError::InvalidBoundary)
    );
    assert_eq!(
        split.with_triggers(&[0, 150, 181, 180]),
        Err(MapError::InvalidBoundary)
    );
    let many = map.recut(&[0, 100, 197, 198, 199, 200], 0).unwrap();
    assert_eq!(many.triggers().unwrap(), [0, 150, 177, 178, 179, 180]);
    assert_eq!(map.triggers().unwrap(), [0, 150, 180]);
}

#[test]
fn null_is_an_absent_edit_and_size_alone_can_quarantine_valid_text() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("limits.grooviq");
    let (project, files) = fixture();
    save(&project, &files, &path).unwrap();
    let text = manifest(&path)["channels"][0]["samplerEdit"].to_string();
    write_raw_recipe(&path, "null");
    let (s, c, _) = open_session(&path);
    assert!(s.project().channels[0].sampler_edit.is_none());
    assert!(
        c.lock().unwrap().state().channels[0]
            .instrument
            .sample()
            .is_some()
    );
    assert!(s.checked_export_state().is_ok());
    for bytes in [32768, 32769] {
        let padded = text.replacen('{', &format!("{{{}", " ".repeat(bytes - text.len())), 1);
        assert_eq!(padded.len(), bytes);
        write_raw_recipe(&path, &padded);
        let loaded = load(&path).unwrap();
        assert_eq!(
            loaded.project.channels[0].sampler_quarantined(),
            bytes > 32768
        );
    }
}

#[test]
fn removal_history_accounts_for_kept_text_and_verified_recipes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("history.grooviq");
    let (project, files) = fixture();
    save(&project, &files, &path).unwrap();
    let text = manifest(&path)["channels"][0]["samplerEdit"].to_string();
    let usage = |raw: &str| {
        write_raw_recipe(&path, raw);
        let (mut session, _controller, _processor) = open_session(&path);
        session
            .apply(Edit::RemoveChannel { channel: 1 }, Instant::now())
            .unwrap();
        session.history_usage().2
    };
    let cut_usage = |count: u64| {
        let mut edit = SamplerEdit::new(&original(), 48000, 256).unwrap();
        let starts: Vec<_> = (0..count).map(|i| i * 4).collect();
        edit.map = edit.map.recut(&starts, 0).unwrap();
        usage(&serde_json::to_string(&edit).unwrap())
    };
    assert_eq!(
        cut_usage(60) - cut_usage(1),
        59 * std::mem::size_of::<grooviq_project::sampler_edit::Slice<SliceSettings>>()
    );
    let plain = usage("null");
    assert!(usage(&text) > plain + std::mem::size_of::<SamplerEdit>());
    let padded = BROKEN.replacen('{', &format!("{{{}", " ".repeat(512)), 1);
    assert_eq!(usage(&padded) - usage(BROKEN), 512);
}

#[test]
fn a_geometry_mismatch_without_original_text_can_still_be_saved() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("memory.grooviq");
    let (project, files) = fixture();
    save(&project, &files, &path).unwrap();
    let before = manifest(&path)["channels"][0]["samplerEdit"].clone();
    let mut loaded = load(&path).unwrap();
    loaded.project.channels[0].sampler_edit = project.channels[0].sampler_edit.clone();
    let mut decoded = decode_samples(&loaded);
    let pcm = &decoded.samples[&1];
    decoded.samples.insert(
        1,
        Arc::new(grooviq_engine::SampleBuf::try_new(44100., pcm.l.clone(), pcm.r.clone()).unwrap()),
    );
    let (c, _p) = engine(EngineConfig {
        sample_rate: 48000.,
    });
    let mut s = Session::new(Arc::new(Mutex::new(c)));
    s.open(&path, loaded, decoded).unwrap();
    assert!(s.project().channels[0].sampler_quarantined());
    s.save(None, dir.path()).unwrap();
    assert_eq!(manifest(&path)["channels"][0]["samplerEdit"], before);
}

fn damaged_float_wav() -> SampleFile {
    let mut wav = b"RIFF".to_vec();
    wav.extend(1060u32.to_le_bytes());
    wav.extend(b"WAVEfmt \x10\0\0\0\x03\0\x01\0\x80\xbb\0\0\0\xee\x02\0\x04\0\x20\0data");
    wav.extend(1024u32.to_le_bytes());
    for i in 0..256 {
        wav.extend(
            match i {
                23 => f32::NAN,
                128 => f32::INFINITY,
                _ => 0.25,
            }
            .to_le_bytes(),
        );
    }
    SampleFile {
        name: "broken.wav".into(),
        bytes: Arc::new(wav),
    }
}

#[test]
fn a_damaged_playlist_only_clip_warns_once_and_preserves_song_export_and_original_bytes() {
    use grooviq_project::{AudioAsset, Clip, ClipContent, PlayMode, PlaylistTrack, SampleRef};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("playlist.grooviq");
    let file = damaged_float_wav();
    let mut project = Project::new();
    project.play_mode = PlayMode::Song;
    project.next_id = 4;
    project.arrangement.tracks.push(PlaylistTrack {
        id: 1,
        name: "Track".into(),
        color: 0,
        mute: false,
    });
    project.arrangement.audio_assets.push(AudioAsset {
        id: 2,
        sample: SampleRef {
            path: file.name.clone().into(),
            file: None,
        },
        source_rate: 48000,
        source_frames: 256,
        original_tempo: None,
        original_key: None,
    });
    project.arrangement.clips.push(Clip {
        id: 3,
        track: 1,
        name: "Loop".into(),
        start_tick: 0,
        muted: false,
        content: ClipContent::Audio {
            asset: 2,
            source_start: 0,
            source_end: 256,
            gain: 1.,
            reverse: false,
            fade_in: 0,
            fade_out: 0,
        },
    });
    save(&project, &SampleFiles::from([(2, file.clone())]), &path).unwrap();
    let loaded = load(&path).unwrap();
    let decoded = decode_samples(&loaded);
    let (c, _p) = engine(EngineConfig {
        sample_rate: 48000.,
    });
    let mut session = Session::new(Arc::new(Mutex::new(c)));
    let report = session.open(&path, loaded, decoded).unwrap();
    assert_eq!(report.warnings.len(), 1, "{:?}", report.warnings);
    assert!(report.warnings[0].contains(&file.name));
    assert_eq!(session.project().play_mode, PlayMode::Song);
    let export = session.checked_export_state().unwrap();
    assert_eq!(export.playback_mode, grooviq_engine::PlaybackMode::Song);
    assert!(!export.song.audio.is_empty());
    let pcm = session.sample(2).unwrap();
    assert_eq!((pcm.l[22], pcm.l[23], pcm.l[128]), (0.25, 0., 0.));
    session.save(None, dir.path()).unwrap();
    assert_eq!(load(&path).unwrap().samples[&2].bytes, file.bytes);
}

#[test]
fn embedded_invalid_values_are_repaired_once_without_changing_original_bytes_or_edits() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("nan.grooviq");
    let (mut project, mut files) = fixture();
    let mut plain = project.channels[0].clone();
    plain.id = 3;
    plain.name = "Plain".into();
    plain.sampler_edit = None;
    project.channels.push(plain);
    project.next_id = 4;

    let file = damaged_float_wav();
    let edit = SamplerEdit::new(&file, 48000, 256).unwrap();
    let text = serde_json::to_string(&edit).unwrap();
    project.channels[0].sampler_edit = Some(Box::new(edit.into()));
    files.insert(1, file.clone());
    files.insert(3, file.clone());
    save(&project, &files, &path).unwrap();
    let loaded = load(&path).unwrap();
    let decoded = decode_samples(&loaded);
    assert_eq!(decoded.warnings.len(), 1);
    assert!(decoded.missing.is_empty());
    assert!(Arc::ptr_eq(&decoded.samples[&1], &decoded.samples[&3]));
    for plane in [&decoded.samples[&1].l, &decoded.samples[&1].r] {
        for (i, x) in plane.iter().enumerate() {
            assert_eq!(*x, if matches!(i, 23 | 128) { 0. } else { 0.25 });
        }
    }
    let (c, mut p) = engine(EngineConfig {
        sample_rate: 48000.,
    });
    let c = Arc::new(Mutex::new(c));
    let mut s = Session::new(c.clone());
    let report = s.open(&path, loaded, decoded).unwrap();
    assert!(report.warnings.iter().any(|w| w.contains("Loop")));
    assert!(!s.project().channels[0].sampler_quarantined());
    assert!(s.checked_export_state().is_ok());
    assert!(
        c.lock().unwrap().state().channels[0]
            .instrument
            .sample()
            .is_some()
    );
    p.process(&mut [0.; 128], 2);
    c.lock()
        .unwrap()
        .send(grooviq_engine::Command::ChannelNote {
            channel: grooviq_engine::ChannelId(1),
            key: 60,
            on: true,
            velocity: 1.,
            id: grooviq_engine::NoteId(200),
        })
        .unwrap();
    let mut out = [0.; 256];
    p.process(&mut out, 2);
    assert!(out.iter().all(|v| v.is_finite()));
    assert!(out.iter().any(|v| v.abs() > 0.01));
    s.save(None, dir.path()).unwrap();
    let saved = load(&path).unwrap();
    assert_eq!(saved.samples[&1].bytes, file.bytes);
    assert_eq!(saved.samples[&3].bytes, file.bytes);
    let mut archive = ZipArchive::new(std::fs::File::open(&path).unwrap()).unwrap();
    let doc = std::io::read_to_string(archive.by_name("project.json").unwrap()).unwrap();
    assert!(doc.contains(&text));
    let decoded =
        grooviq_project::decode_samples_budgeted_checked(&saved, &s.media_budget()).unwrap();
    let recovery = s
        .open_recovered(Some(&path), saved, decoded, Instant::now())
        .unwrap();
    assert_eq!(recovery.warnings, report.warnings);
    assert_eq!(s.sample(3).unwrap().l[128], 0.);
    assert!(s.checked_export_state().is_ok());
}

fn play_edit(
    edit: &SamplerEdit,
    pcm: Arc<grooviq_dsp::sampler::SampleBuf>,
    key: u8,
    looping: bool,
) -> Vec<f32> {
    play_direction(edit, pcm, key, looping, false)
}

fn play_direction(
    edit: &SamplerEdit,
    pcm: Arc<grooviq_dsp::sampler::SampleBuf>,
    key: u8,
    looping: bool,
    reverse: bool,
) -> Vec<f32> {
    use grooviq_dsp::{Device, NoteEvent, sampler::Sampler};
    let bank = grooviq_project::sampler_edit::compile_edit(edit, pcm).unwrap();
    let mut device = Sampler::new(48000.);
    device.set_revision(Arc::new(bank));
    device.set_param(5, if reverse { 1. } else { 0. });
    device.set_param(14, 0.);
    device.set_param(15, if looping { 1. } else { 0. });
    let mut l = vec![0.; 256];
    device.process(
        &mut l,
        &mut [0.; 256],
        None,
        &[NoteEvent {
            offset: 0,
            key,
            velocity: 1.,
            on: true,
            slide: false,
            id: 1,
        }],
    );
    l
}

fn moved() -> (SamplerEdit, Arc<grooviq_dsp::sampler::SampleBuf>) {
    let mut edit = SamplerEdit::new(&original(), 48000, 256).unwrap();
    edit.map = edit
        .map
        .recut(&[0, 64, 160], 0)
        .unwrap()
        .with_triggers(&[0, 80, 192])
        .unwrap();
    let l: Vec<_> = (0..256).map(|i| (i + 1) as f32 / 512.).collect();
    let pcm = Arc::new(grooviq_dsp::sampler::SampleBuf::try_new(48000., l.clone(), l).unwrap());
    (edit, pcm)
}

#[test]
fn source_cuts_follow_moved_triggers_and_keep_the_loop_period() {
    let (mut edit, pcm) = moved();
    edit.map = edit.map.trim(64..160).unwrap();
    assert_eq!(edit.off_timing(120.).unwrap().trim(), 80..192);
    let looped = play_edit(&edit, pcm.clone(), 60, true);
    assert_eq!(looped[0], pcm.l[64]);
    assert_eq!(&looped[..112], &looped[112..224]);
    assert_ne!(looped[96], looped[0]);
    edit.map = edit.map.trim(64..256).unwrap();
    let full = play_edit(&edit, pcm.clone(), 60, false);
    edit.map = edit.map.trim(80..256).unwrap();
    let shortened = play_edit(&edit, pcm.clone(), 60, false);
    assert_eq!(&full[16..176], &shortened[..160]);
    edit.map = edit.map.trim(244..253).unwrap();
    let bank = grooviq_project::sampler_edit::compile_edit(&edit, pcm.clone()).unwrap();
    assert_eq!(bank.trim(), Some(255..256));
    assert!(play_edit(&edit, pcm, 60, true).iter().all(|&x| x == 0.));
}

fn replace_hidden_frames(pcm: &grooviq_engine::SampleBuf) -> grooviq_engine::SampleBuf {
    let (mut l, mut r) = (pcm.l.clone(), pcm.r.clone());
    for channel in [&mut l, &mut r] {
        channel[..80].fill(-0.75);
        channel[144..].fill(-0.75);
    }
    grooviq_engine::SampleBuf::try_new(pcm.rate, l, r).unwrap()
}

#[test]
fn visible_whole_matches_the_slice_key_at_both_pitched_and_reversed_edges() {
    for cents in [0, 1200] {
        for reverse in [false, true] {
            let (mut edit, pcm) = moved();
            edit.map = edit
                .map
                .with_settings(
                    1,
                    SliceSettings {
                        cents,
                        reverse,
                        fade_out: 12,
                        ..Default::default()
                    },
                )
                .unwrap()
                .trim(80..144)
                .unwrap();
            let timing = edit.off_timing(120.).unwrap();
            let bounds = if cents == 1200 { 88..120 } else { 96..160 };
            assert_eq!(timing.trim(), bounds);
            assert_eq!(timing.map_frame(64), Ok(80));
            assert_eq!(timing.map_frame(160), Ok(192));
            let bank = grooviq_project::sampler_edit::compile_edit(&edit, pcm.clone()).unwrap();
            assert_eq!(
                bank.trim(),
                Some(bounds.start as usize..bounds.end as usize)
            );
            let whole = play_edit(&edit, pcm.clone(), 60, false);
            let hidden = replace_hidden_frames(&pcm);
            assert_eq!(whole, play_edit(&edit, Arc::new(hidden), 60, false));
            edit.mode = Playback::Slices;
            let slice = play_edit(&edit, pcm, 61, false);
            assert!(slice[0] > 0.1);
            assert_eq!(whole, slice, "cents {cents}, reverse {reverse}");
        }
    }
}

#[test]
fn shared_whole_reads_only_visible_frames_at_fractional_pitches() {
    let (mut edit, pcm) = moved();
    edit.map = edit
        .map
        .with_triggers(&[0, 64, 160])
        .unwrap()
        .trim(80..144)
        .unwrap();
    let bank = grooviq_project::sampler_edit::compile_edit(&edit, pcm.clone()).unwrap();
    assert!(Arc::ptr_eq(bank.audio(), &pcm));
    let hidden = replace_hidden_frames(&pcm);
    let hidden = Arc::new(hidden);
    for reverse in [false, true] {
        for key in [59, 61] {
            let expected = play_direction(&edit, pcm.clone(), key, false, reverse);
            let actual = play_direction(&edit, hidden.clone(), key, false, reverse);
            assert!(expected.iter().any(|&v| v > 0.1));
            assert_eq!(expected, actual, "key {key}, reverse {reverse}");
        }
    }
}

#[test]
fn mismatched_frame_claims_cannot_charge_the_budget_or_displace_a_valid_bank() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("claims.grooviq");
    let (mut project, files) = fixture();
    let mut edit = project.channels[0].recipe().unwrap().clone();
    edit.mode = Playback::Whole;
    project.channels[0].sampler_edit = Some(Box::new(edit.into()));
    save(&project, &files, &path).unwrap();
    rewrite(&path, |doc| {
        let channels = doc["channels"].as_array_mut().unwrap();
        let mut bad = channels[0].clone();
        // Four 512 MiB claims fill the entire project allowance on paper.
        bad["samplerEdit"]["source"]["rate"] = json!(192000);
        bad["samplerEdit"]["source"]["frames"] = json!(67_108_864);
        for id in 3..=6 {
            bad["id"] = json!(id);
            channels.insert(0, bad.clone());
        }
        doc["nextId"] = json!(7);
    });
    let loaded = load(&path).unwrap();
    assert_eq!(loaded.project.channels.len(), 5);
    assert!(loaded.project.channels.iter().all(|c| c.recipe().is_some()));
    let decoded = decode_samples(&loaded);
    let (c, _p) = engine(EngineConfig {
        sample_rate: 48000.,
    });
    let c = Arc::new(Mutex::new(c));
    let mut s = Session::new(c.clone());
    s.set_media_budget(grooviq_engine::media_budget::MediaBudget::with_limit(
        64 * 1024,
    ));
    let report = s.open(&path, loaded, decoded).unwrap();
    assert!(report.warnings.len() >= 4);
    assert!(
        s.project().channels[..4]
            .iter()
            .all(|c| c.sampler_quarantined())
    );
    assert!(
        c.lock().unwrap().state().channels[4]
            .instrument
            .sampler_revision()
            .is_some()
    );
    s.save(None, dir.path()).unwrap();
}

#[test]
fn verified_recipe_without_decoded_audio_is_kept_silent_and_warned() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("undecoded.grooviq");
    let (project, files) = fixture();
    save(&project, &files, &path).unwrap();
    let before = manifest(&path)["channels"][0]["samplerEdit"].clone();
    let loaded = load(&path).unwrap();
    assert!(loaded.project.channels[0].recipe().is_some());
    let mut decoded = decode_samples(&loaded);
    decoded.samples.remove(&1).unwrap();
    let (c, _p) = engine(EngineConfig {
        sample_rate: 48000.,
    });
    let c = Arc::new(Mutex::new(c));
    let mut s = Session::new(c.clone());
    let report = s.open(&path, loaded, decoded).unwrap();
    assert!(report.warnings.iter().any(|w| w.contains("Loop")));
    assert!(s.project().channels[0].sampler_quarantined());
    assert!(s.checked_export_state().is_err());
    assert!(
        c.lock().unwrap().state().channels[0]
            .instrument
            .sample()
            .is_none()
    );
    s.save(None, dir.path()).unwrap();
    assert_eq!(manifest(&path)["channels"][0]["samplerEdit"], before);
}

#[test]
fn bank_refusals_identify_the_edited_channel_and_leave_history_intact() {
    use grooviq_engine::media_budget::MediaBudget;
    use grooviq_project::mixer::MixerError;
    let (mut project, files) = fixture();
    let mut edit = project.channels[0].recipe().unwrap().clone();
    edit.mode = Playback::Whole;
    project.channels[0].sampler_edit = Some(Box::new(edit.into()));
    assert_eq!(
        engine_state(&project, &Default::default()).unwrap_err(),
        MixerError::SamplerPreparation("Loop".into())
    );
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("budget.grooviq");
    save(&project, &files, &path).unwrap();
    let (mut s, c, mut p) = open_session(&path);
    let input_bytes = s.media_budget().used() - 256 * 8;
    s.set_media_budget(MediaBudget::with_limit(input_bytes));
    let before = s.project().clone();
    let state = c.lock().unwrap().state().clone();
    let usage = s.history_usage();
    let expected = MixerError::SamplerMemory("Loop".into()).to_string();
    assert_eq!(s.checked_export_state().unwrap_err().to_string(), expected);
    let (g, r) = s.mixer_stamp();
    assert_eq!(
        s.duplicate_instrument(g, r, 1, Instant::now())
            .err()
            .unwrap()
            .to_string(),
        MixerError::SamplerMemory("Loop copy".into()).to_string()
    );
    let refused = s.set_channel_sample(
        1,
        Path::new("other.wav"),
        original(),
        s.sample(1).unwrap(),
        Instant::now(),
    );
    assert_eq!(refused.err().unwrap().to_string(), expected);
    assert_eq!(s.project(), &before);
    assert_eq!(c.lock().unwrap().state(), &state);
    assert_eq!(s.history_usage(), usage);
    s.apply(Edit::RemoveChannel { channel: 1 }, Instant::now())
        .unwrap();
    p.process(&mut [0.; 1024], 2);
    let (g, r) = s.mixer_stamp();
    let usage = s.history_usage();
    let refused = s.step_project_history(g, r, true, Instant::now());
    assert_eq!(refused.unwrap_err().message, expected);
    assert!(s.project().channels.is_empty());
    assert_eq!(s.history_usage(), usage);
    s.set_media_budget(MediaBudget::default());
    s.step_project_history(g, r, true, Instant::now()).unwrap();
    assert_eq!(s.project().channels, before.channels);
}

fn history_step(s: &mut Session, undo: bool) {
    let (g, r) = s.mixer_stamp();
    s.step_project_history(g, r, undo, Instant::now()).unwrap();
}

#[test]
fn recovering_a_missing_sound_is_one_step_and_undo_keeps_exact_text() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("missing-history.grooviq");
    let (project, files) = fixture();
    save(&project, &files, &path).unwrap();
    let pcm = decode_samples(&load(&path).unwrap())
        .samples
        .remove(&1)
        .unwrap();
    let mut doc = manifest(&path);
    let recipe = doc["channels"][0]["samplerEdit"].to_string();
    doc["channels"][0]["samplerEdit"] = json!("replace");
    let mut sizes = Vec::new();
    for (extra, wrong_audio) in [(0, false), (512, false), (0, true)] {
        let raw = recipe.replacen('{', &format!("{{\n{}", " ".repeat(extra)), 1);
        let text = doc.to_string().replace(r#""replace""#, &raw);
        let mut zip = ZipWriter::new(std::fs::File::create(&path).unwrap());
        zip.start_file("project.json", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(text.as_bytes()).unwrap();
        if wrong_audio {
            // A playable file with a different digest must also stay silent on Undo.
            let name = doc["channels"][0]["sample"]["file"].as_str().unwrap();
            zip.start_file(name, SimpleFileOptions::default()).unwrap();
            let mut other = original();
            Arc::make_mut(&mut other.bytes)[64] ^= 1;
            zip.write_all(&other.bytes).unwrap();
        }
        zip.finish().unwrap();
        let (mut s, c, mut p) = open_session(&path);
        let hear = |p: &mut AudioProcessor, id| {
            c.lock()
                .unwrap()
                .send(grooviq_engine::Command::ChannelNote {
                    channel: grooviq_engine::ChannelId(1),
                    key: 60,
                    on: true,
                    velocity: 1.,
                    id: grooviq_engine::NoteId(id),
                })
                .unwrap();
            let mut out = [0.; 1024];
            p.process(&mut out, 2);
            out
        };
        assert_eq!(hear(&mut p, 1), [0.; 1024]);
        assert!(!s.view().channels[0].step_audible);
        assert!(s.history_head(true).is_none());
        s.set_channel_sample(
            1,
            Path::new("recovered.wav"),
            original(),
            pcm.clone(),
            Instant::now(),
        )
        .unwrap();
        let expected = hear(&mut p, 2);
        assert!(s.view().channels[0].step_audible);
        assert!(expected.iter().any(|x| x.abs() > 0.01));
        assert_eq!(s.history_usage().0, 1);
        sizes.push(s.history_usage().2);
        assert_eq!(s.history_head(true).unwrap().channel, Some(1));
        assert!(s.history_head(false).is_none());
        history_step(&mut s, true);
        assert!(s.history_head(true).is_none());
        assert_eq!(s.history_head(false).unwrap().channel, Some(1));
        assert_eq!(hear(&mut p, 3), [0.; 1024]);
        assert!(!s.view().channels[0].step_audible);
        assert_eq!(s.sample(1).is_some(), wrong_audio);
        assert!(s.project().channels[0].sampler_quarantined());
        assert!(s.checked_export_state().is_err());
        s.save(None, dir.path()).unwrap();
        let mut zip = ZipArchive::new(std::fs::File::open(&path).unwrap()).unwrap();
        let saved = std::io::read_to_string(zip.by_name("project.json").unwrap()).unwrap();
        assert!(saved.contains(&raw));
        drop(zip);
        history_step(&mut s, false);
        assert_eq!(hear(&mut p, 4), expected);
        assert!(s.view().channels[0].step_audible);
        assert_eq!(
            s.checked_export_state().unwrap().channels,
            c.lock().unwrap().state().channels
        );
        assert_eq!(s.project().patterns[0].notes, project.patterns[0].notes);
    }
    assert_eq!(sizes[1] - sizes[0], 512);
}

#[test]
fn relink_and_history_refusals_do_not_advance_the_sample_or_undo_position() {
    use grooviq_engine::media_budget::MEDIA_BYTES;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("refused.grooviq");
    let (mut project, files) = fixture();
    let mut edit = project.channels[0].recipe().unwrap().clone();
    edit.mode = Playback::Whole;
    project.channels[0].sampler_edit = Some(Box::new(edit.into()));
    save(&project, &files, &path).unwrap();
    let (mut s, c, mut p) = open_session(&path);
    let snapshot = |s: &Session| {
        (
            s.project().clone(),
            s.mixer_stamp(),
            s.history_head(true),
            s.history_head(false),
            s.history_usage(),
            s.needs_confirmation(),
            s.sampler_trim_view(1).unwrap().stamp,
            c.lock().unwrap().state().clone(),
        )
    };
    let relink = |s: &mut Session| {
        s.set_channel_sample(
            1,
            Path::new("relinked.wav"),
            original(),
            s.sample(1).unwrap(),
            Instant::now(),
        )
    };
    let before = snapshot(&s);
    let budget = s.media_budget();
    let fill = || budget.reserve(MEDIA_BYTES - budget.used()).unwrap();
    let reservation = fill();
    assert!(relink(&mut s).is_err());
    assert_eq!(snapshot(&s), before);
    drop(reservation);
    s.set_precommit_validator(Some(Arc::new(|_| Err("refused".into()))));
    assert!(relink(&mut s).is_err());
    assert_eq!(snapshot(&s), before);
    s.set_precommit_validator(None);
    relink(&mut s).unwrap();
    for undo in [true, false] {
        p.process(&mut [0.; 512], 2);
        c.lock().unwrap().check_health();
        let before = snapshot(&s);
        let (g, r) = s.mixer_stamp();
        let reservation = fill();
        assert!(s.step_project_history(g, r, undo, Instant::now()).is_err());
        assert_eq!(snapshot(&s), before);
        drop(reservation);
        s.set_precommit_validator(Some(Arc::new(|_| Err("refused".into()))));
        assert!(s.step_project_history(g, r, undo, Instant::now()).is_err());
        assert_eq!(snapshot(&s), before);
        s.set_precommit_validator(None);
        let fill = grooviq_engine::Command::SetTempo {
            bpm: s.project().bpm,
        };
        while c.lock().unwrap().send(fill).is_ok() {}
        assert!(s.step_project_history(g, r, undo, Instant::now()).is_err());
        assert_eq!(snapshot(&s), before);
        p.process(&mut [0.; 512], 2);
        history_step(&mut s, undo);
        assert_ne!(s.history_head(true), before.2);
        assert_eq!(
            s.checked_export_state().unwrap().channels,
            c.lock().unwrap().state().channels
        );
    }
}

#[test]
fn one_source_check_for_256_edited_channels_clips_and_exports() {
    use grooviq_engine::{SampleBuf, media_budget::MediaBudget, waveform::PeakPyramid};
    use grooviq_project::{AudioAsset, Loaded, SampleRef, decode_samples_budgeted_checked};
    let (mut project, mut files) = fixture();
    for id in 3..=257 {
        let mut row = project.channels[0].clone();
        row.id = id;
        project.channels.push(row);
        files.insert(id, files[&1].clone());
    }
    project.next_id = 261;
    project
        .arrangement
        .tracks
        .push(grooviq_project::PlaylistTrack {
            id: 259,
            name: "Track".into(),
            color: 0,
            mute: false,
        });
    project.arrangement.clips.push(grooviq_project::Clip {
        id: 260,
        track: 259,
        name: "Loop".into(),
        start_tick: 0,
        muted: false,
        content: grooviq_project::ClipContent::Audio {
            asset: 258,
            source_start: 0,
            source_end: 256,
            gain: 1.,
            reverse: false,
            fade_in: 0,
            fade_out: 0,
        },
    });
    project.arrangement.audio_assets.push(AudioAsset {
        id: 258,
        sample: SampleRef {
            path: "loop.wav".into(),
            file: None,
        },
        source_rate: 48000,
        source_frames: 256,
        original_tempo: None,
        original_key: None,
    });
    files.insert(258, files[&1].clone());
    let loaded = Loaded {
        project,
        samples: files,
        warnings: vec![],
    };
    let budget = MediaBudget::default();
    let (sources, renders) = SampleBuf::validation_counts();
    let decoded = decode_samples_budgeted_checked(&loaded, &budget).unwrap();
    assert_eq!(decoded.samples.len(), 257);
    assert!(
        decoded
            .samples
            .values()
            .all(|v| Arc::ptr_eq(v, &decoded.samples[&1]))
    );
    let pcm = decoded.samples[&1].clone();
    assert_eq!(SampleBuf::validation_counts(), (sources + 1, renders));
    for _ in 0..2 {
        PeakPyramid::new(pcm.clone()).unwrap();
        grooviq_project::compile_song::compile_song(&loaded.project, &decoded.samples, None, 1000)
            .unwrap();
    }
    let (c, _p) = engine(EngineConfig {
        sample_rate: 48000.,
    });
    let mut s = Session::new(Arc::new(Mutex::new(c)));
    s.set_media_budget(budget);
    s.open(Path::new("shared.grooviq"), loaded, decoded)
        .unwrap();
    for level in [1., 0.5] {
        use grooviq_project::session::{SamplerChange, SamplerDecision};
        let stamp = s.sampler_stamp(1).unwrap();
        let plan = s
            .plan_sampler_edit(&stamp, SamplerChange::Level(level))
            .unwrap();
        s.apply_sampler_edit(plan, SamplerDecision::Apply, Instant::now())
            .unwrap();
        let state = s.checked_export_state().unwrap();
        assert_eq!(state.channels.len(), 256);
        assert!(!state.song.audio.is_empty());
        assert!(
            state
                .channels
                .iter()
                .all(|c| Arc::ptr_eq(c.instrument.sampler_revision().unwrap().audio(), &pcm))
        );
    }
    assert_eq!(SampleBuf::validation_counts(), (sources + 1, renders));
}
