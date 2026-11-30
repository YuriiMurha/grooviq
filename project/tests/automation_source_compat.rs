use grooviq_engine as engine;
use grooviq_project::{
    AutomationPoint, AutomationTarget, Clip, ClipContent, CurvePoints, DecodedSamples, Note,
    PlayMode, PlaylistTrack, Project, SampleFiles, SegmentMode,
    arrangement_edit::{ArrangementAck, ArrangementEdit, HistoryEffect, parse_batch},
    load, save,
    session::Session,
};
use std::{
    fs::File,
    io::Write,
    path::Path,
    sync::{Arc, Mutex},
    time::Instant,
};

const CONFIG: engine::EngineConfig = engine::EngineConfig {
    sample_rate: 48_000.0,
};
const ORIGINAL: u32 = 3;
const INDEPENDENT: u32 = 5;

fn point(value: f32) -> AutomationPoint {
    AutomationPoint {
        tick: 0,
        value,
        mode: SegmentMode::Hold,
    }
}

fn project() -> Project {
    let mut project = Project::new();
    project.bpm = 120.0;
    project.play_mode = PlayMode::Song;
    project.channels.push(
        serde_json::from_str(r#"{"id":1,"name":"Synth","color":0,"instrument":"synth"}"#).unwrap(),
    );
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
    project.arrangement.tracks.push(PlaylistTrack {
        id: 2,
        name: "Track".into(),
        color: 0,
        mute: false,
    });
    for (id, start_tick) in [(ORIGINAL, 0), (INDEPENDENT, 1920)] {
        project.arrangement.clips.push(Clip {
            id,
            track: 2,
            name: format!("Curve {id}"),
            start_tick,
            muted: false,
            content: ClipContent::Automation {
                target: AutomationTarget::ChannelVolume { channel: 1 },
                priority: 4,
                offset_tick: 0,
                length_ticks: 960,
                points: vec![point(0.25)].into(),
            },
        });
    }
    project.arrangement.clips.push(Clip {
        id: 6,
        track: 2,
        name: "Notes".into(),
        start_tick: 0,
        muted: false,
        content: ClipContent::Pattern {
            pattern: 0,
            offset_tick: 0,
            length_ticks: 960,
        },
    });
    project.next_id = 7;
    project
}

fn points(project: &Project, id: u32) -> &CurvePoints {
    let clip = project
        .arrangement
        .clips
        .iter()
        .find(|clip| clip.id == id)
        .unwrap();
    let ClipContent::Automation { points, .. } = &clip.content else {
        panic!("expected an automation clip");
    };
    points
}

fn open_session(path: &Path) -> Session {
    let (control, _processor) = engine::engine(CONFIG);
    let mut session = Session::new(Arc::new(Mutex::new(control)));
    session
        .open(path, load(path).unwrap(), DecodedSamples::default())
        .unwrap();
    session
}

fn edit(session: &mut Session, operations: Vec<ArrangementEdit>) -> ArrangementAck {
    let at = session.arrangement_view();
    session
        .edit_arrangement(at.generation, at.revision, operations, Instant::now())
        .unwrap()
}

fn copy(session: &mut Session) -> u32 {
    edit(
        session,
        vec![ArrangementEdit::Copy {
            clip: ORIGINAL,
            track: 2,
            start_tick: 3840,
        }],
    )
    .created_ids[0]
}

fn write_manifest(path: &Path, manifest: &serde_json::Value) {
    let mut zip = zip::ZipWriter::new(File::create(path).unwrap());
    zip.start_file("project.json", zip::write::SimpleFileOptions::default())
        .unwrap();
    zip.write_all(&serde_json::to_vec(manifest).unwrap())
        .unwrap();
    zip.finish().unwrap();
}

#[test]
fn legacy_equal_curves_with_a_shared_priority_remain_independent() {
    let dir = tempfile::tempdir().unwrap();
    for version in [3, 4] {
        let path = dir.path().join(format!("legacy-v{version}.grooviq"));
        let mut manifest = serde_json::to_value(project()).unwrap();
        manifest["format"] = "grooviq-project".into();
        manifest["version"] = version.into();
        if version == 3 {
            manifest.as_object_mut().unwrap().remove("mixer");
        }
        // This was an unknown field in older files, including a value of another type.
        manifest["arrangement"]["clips"][0]["content"]["sourceId"] = "legacy metadata".into();
        manifest["arrangement"]["clips"][1]["content"]["sourceId"] = 3.into();
        write_manifest(&path, &manifest);

        let mut session = open_session(&path);
        let left = points(session.project(), ORIGINAL);
        let right = points(session.project(), INDEPENDENT);
        assert_eq!(&**left, &**right);
        assert!(!left.shares_allocation(right), "legacy v{version}");
        edit(
            &mut session,
            vec![ArrangementEdit::SetAutomationPoints {
                clip: ORIGINAL,
                points: vec![point(0.5)],
            }],
        );
        assert_eq!(&**points(session.project(), ORIGINAL), &[point(0.5)]);
        assert_eq!(&**points(session.project(), INDEPENDENT), &[point(0.25)]);
    }
}

#[test]
fn linked_sources_reject_inconsistent_file_declarations() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("conflicting-links.grooviq");
    let mut manifest = serde_json::to_value(project()).unwrap();
    manifest["format"] = "grooviq-project".into();
    manifest["version"] = 5.into();
    let clips = &mut manifest["arrangement"]["clips"];
    for index in [0, 1] {
        clips[index]["content"]["sourceId"] = 3.into();
        clips[index]["content"]["points"][0]["value"] = serde_json::json!(0.0);
    }
    clips[1]["content"]["priority"] = 7.into();
    manifest["nextId"] = 8.into();
    write_manifest(&path, &manifest);
    let decoded = load(&path).unwrap().project;
    assert!(points(&decoded, ORIGINAL).shares_allocation(points(&decoded, INDEPENDENT)));

    for (field, conflicting) in [
        (
            "points",
            serde_json::json!([{ "tick": 0, "value": -0.0, "mode": "hold" }]),
        ),
        (
            "target",
            serde_json::json!({ "type": "channelPan", "channel": 1 }),
        ),
    ] {
        let mut tampered = manifest.clone();
        tampered["arrangement"]["clips"][1]["content"][field] = conflicting;
        write_manifest(&path, &tampered);
        let err = load(&path)
            .err()
            .expect("a conflicting link must be refused");
        assert!(
            err.to_string().contains("conflicting targets or points"),
            "{err}"
        );
    }
}

#[test]
fn create_commands_cannot_import_saved_curve_identity() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("create.grooviq");
    save(&project(), &SampleFiles::new(), &path).unwrap();
    let mut session = open_session(&path);
    let linked = copy(&mut session);
    let first_id = session.project().next_id;
    let ops = serde_json::json!([
        {
            "kind": "createClip", "track": 2, "name": "Independent", "startTick": 5760,
            "muted": false, "content": {
                "type": "automation", "target": {"type": "channelVolume", "channel": 1},
                "priority": 0, "offsetTick": 0, "lengthTicks": 960, "points": [point(0.25)],
                "sourceId": linked
            }
        },
        {"kind": "createTrack", "name": "Track 2", "color": 0},
        {
            "kind": "createClipOnCreatedTrack", "trackOperation": 1, "name": "Independent",
            "startTick": 7680, "muted": false, "content": {
                "type": "automation", "target": {"type": "channelVolume", "channel": 1},
                "priority": 0, "offsetTick": 0, "lengthTicks": 960, "points": [point(0.25)],
                "sourceId": first_id + 20
            }
        }
    ]);
    let ops = parse_batch(&ops.to_string()).unwrap();
    for op in [&ops[0], &ops[2]] {
        let content = match op {
            ArrangementEdit::CreateClip { content, .. }
            | ArrangementEdit::CreateClipOnCreatedTrack { content, .. } => content,
            _ => panic!("expected a clip creation"),
        };
        let ClipContent::Automation { points, .. } = content else {
            panic!("expected an automation clip");
        };
        assert_eq!(points.source_id(), None);
    }
    let created = edit(&mut session, ops);
    assert_eq!(created.created_ids, [first_id, first_id + 2, first_id + 3]);
    for id in [first_id, first_id + 3] {
        assert_eq!(points(session.project(), id).source_id(), None);
    }
    assert_eq!(session.project().next_id, first_id + 5);

    let content = session.project().arrangement.clips[0].content.clone();
    let created = edit(
        &mut session,
        vec![ArrangementEdit::CreateClip {
            track: 2,
            name: "Created from typed content".into(),
            start_tick: 9600,
            muted: false,
            content,
        }],
    );
    assert_eq!(created.created_ids, [first_id + 5]);
    assert_eq!(points(session.project(), first_id + 5).source_id(), None);
    assert_eq!(session.project().next_id, first_id + 7);

    edit(
        &mut session,
        vec![ArrangementEdit::SetAutomationPoints {
            clip: ORIGINAL,
            points: vec![point(0.5)],
        }],
    );
    assert_eq!(&**points(session.project(), linked), &[point(0.5)]);
    for id in [first_id, first_id + 3, first_id + 5] {
        assert_eq!(&**points(session.project(), id), &[point(0.25)]);
    }
    session.save(None, &dir.path().join("backups")).unwrap();
    let loaded = load(&path).unwrap();
    assert!(loaded.warnings.is_empty(), "{:?}", loaded.warnings);
    assert_eq!(loaded.project.next_id, first_id + 7);
}

#[test]
fn saved_copy_and_slice_stay_linked_after_removing_the_original() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("linked.grooviq");
    save(&project(), &SampleFiles::new(), &path).unwrap();
    let mut session = open_session(&path);
    let copy = copy(&mut session);
    let slice = edit(
        &mut session,
        vec![ArrangementEdit::Slice {
            clip: ORIGINAL,
            tick: 480,
            audio_first_frames: None,
        }],
    )
    .created_ids[0];
    let linked =
        |project: &Project| points(project, copy).shares_allocation(points(project, slice));
    assert!(linked(session.project()));
    edit(
        &mut session,
        vec![ArrangementEdit::DeleteClip { clip: ORIGINAL }],
    );
    session.save(None, &dir.path().join("backups")).unwrap();

    let mut reopened = open_session(&path);
    assert!(
        linked(reopened.project()),
        "Save/Open must preserve an intentional link"
    );
    assert!(
        !points(reopened.project(), copy)
            .shares_allocation(points(reopened.project(), INDEPENDENT))
    );
    edit(
        &mut reopened,
        vec![ArrangementEdit::SetAutomationPoints {
            clip: copy,
            points: vec![point(0.5)],
        }],
    );
    assert_eq!(&**points(reopened.project(), slice), &[point(0.5)]);
    assert_eq!(&**points(reopened.project(), INDEPENDENT), &[point(0.25)]);
}

#[test]
fn equal_content_detach_is_one_global_edit_and_preserves_offline_output() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("detach.grooviq");
    save(&project(), &SampleFiles::new(), &path).unwrap();
    let mut session = open_session(&path);
    let copy = copy(&mut session);
    session.save(None, &dir.path().join("backups")).unwrap();
    let before = session.arrangement_view();
    assert!(!session.view().dirty);

    let render = |session: &Session| {
        engine::render_offline_with(
            CONFIG,
            session.checked_export_state().unwrap(),
            &[(0, engine::Command::Play)],
            4096,
            64,
        )
    };
    let reference = render(&session);
    assert!(reference.iter().any(|sample| sample.abs() > 0.01));
    let assert_output = |session: &Session| {
        assert!(
            render(session)
                .iter()
                .map(|x| x.to_bits())
                .eq(reference.iter().map(|x| x.to_bits()))
        );
    };

    let ack = edit(
        &mut session,
        vec![ArrangementEdit::MakeUnique { clip: ORIGINAL }],
    );
    assert!(ack.changed);
    assert_eq!(ack.state.revision, before.revision + 1);
    assert_eq!(ack.state.next_id, before.next_id);
    assert_eq!(session.project().current_pattern, 0);
    assert_eq!(
        &**points(session.project(), ORIGINAL),
        &**points(session.project(), copy)
    );
    assert!(
        !points(session.project(), ORIGINAL).shares_allocation(points(session.project(), copy))
    );
    assert!(session.view().dirty);
    assert_output(&session);
    assert!(
        session
            .edit_arrangement(
                before.generation,
                before.revision,
                vec![ArrangementEdit::MakeUnique { clip: copy }],
                Instant::now(),
            )
            .is_err()
    );
    for undo in [true, false] {
        let at = session.arrangement_view();
        let ack = session
            .step_project_history(at.generation, at.revision, undo, Instant::now())
            .unwrap();
        assert!(matches!(ack.effect, HistoryEffect::Arrangement));
        assert_eq!(
            points(session.project(), ORIGINAL).shares_allocation(points(session.project(), copy)),
            undo
        );
        assert_eq!(session.view().dirty, !undo);
        assert_eq!(session.project().next_id, before.next_id);
        assert_output(&session);
    }
}
