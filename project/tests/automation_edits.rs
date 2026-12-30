use grooviq_engine as engine;
use grooviq_project::{
    arrangement_edit::{self, ArrangementEdit as Op, HistoryEffect, parse_batch},
    session::Session,
    *,
};
use std::{
    sync::{Arc, Mutex},
    time::Instant,
};

const CLIP: u32 = 3;
const CONFIG: engine::EngineConfig = engine::EngineConfig {
    sample_rate: 48_000.0,
};

fn volume() -> AutomationTarget {
    AutomationTarget::ChannelVolume { channel: 1 }
}

fn point(tick: u64, value: f32, mode: SegmentMode) -> AutomationPoint {
    AutomationPoint { tick, value, mode }
}

fn project() -> Project {
    let mut p = Project::new();
    p.bpm = 120.0;
    p.play_mode = PlayMode::Song;
    p.channels.push(
        serde_json::from_str(r#"{"id":1,"name":"Synth","color":0,"instrument":"synth"}"#).unwrap(),
    );
    p.patterns[0].notes.push(Note {
        id: 1,
        channel: 1,
        tick: 0,
        length: 240,
        key: 60,
        velocity: 0.8,
        slide: false,
    });
    p.patterns[0].next_note_id = 2;
    p.arrangement.tracks.push(PlaylistTrack {
        id: 2,
        name: "Track".into(),
        color: 0,
        mute: false,
    });
    p.arrangement.clips.extend([
        Clip {
            id: CLIP,
            track: 2,
            name: "Volume".into(),
            start_tick: 0,
            muted: false,
            content: ClipContent::Automation {
                target: volume(),
                priority: 4,
                offset_tick: 10,
                length_ticks: 100,
                points: vec![point(10, 0.0, SegmentMode::Hold)].into(),
            },
        },
        Clip {
            id: 5,
            track: 2,
            name: "Notes".into(),
            start_tick: 0,
            muted: false,
            content: ClipContent::Pattern {
                pattern: 0,
                offset_tick: 0,
                length_ticks: 960,
            },
        },
    ]);
    p.next_id = 6;
    p
}

fn session(p: Project, dir: &std::path::Path) -> Session {
    let (controller, _processor) = engine::engine(CONFIG);
    let mut session = Session::new(Arc::new(Mutex::new(controller)));
    session
        .open(
            &dir.join("source.grooviq"),
            Loaded {
                project: p,
                samples: Default::default(),
                warnings: vec![],
            },
            DecodedSamples::default(),
        )
        .unwrap();
    session
}

fn edit(session: &mut Session, ops: Vec<Op>) -> Result<Vec<u32>, String> {
    let at = session.arrangement_view();
    session
        .edit_arrangement(at.generation, at.revision, ops, Instant::now())
        .map(|ack| ack.created_ids)
        .map_err(|refusal| refusal.message)
}

fn set_points(clip: u32, points: Vec<AutomationPoint>) -> Op {
    Op::SetAutomationPoints { clip, points }
}

fn points(clip: &Clip) -> &CurvePoints {
    let ClipContent::Automation { points, .. } = &clip.content else {
        panic!("expected an automation clip");
    };
    points
}

#[test]
fn refuses_unsorted_points_atomically() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = session(project(), dir.path());
    let before = s.project().clone();
    let view = s.view();
    let batch = parse_batch(
        r#"[
          {"clip":3,"target":{"type":"channelPan","channel":1},"priority":6,"kind":"setAutomationClip"},
          {"points":[{"tick":30,"value":0.2,"mode":"linear"},{"tick":10,"value":0.1,"mode":"hold"}],
           "clip":3,"kind":"setAutomationPoints"}
        ]"#,
    )
    .unwrap();
    assert!(edit(&mut s, batch).is_err());
    assert_eq!(s.project(), &before);
    assert_eq!(s.view(), view);
}

#[test]
fn refuses_values_outside_the_targets_native_range() {
    let mut p = project();
    for value in [-0.1, 2.01, f32::NAN] {
        assert!(
            arrangement_edit::apply(
                &mut p.clone(),
                vec![set_points(CLIP, vec![point(10, value, SegmentMode::Hold)])],
            )
            .is_err(),
            "volume accepted {value}"
        );
    }
    arrangement_edit::apply(
        &mut p,
        vec![set_points(CLIP, vec![point(10, 1.5, SegmentMode::Hold)])],
    )
    .unwrap();
    assert!(
        arrangement_edit::apply(
            &mut p,
            vec![Op::SetAutomationClip {
                clip: CLIP,
                target: AutomationTarget::ChannelPan { channel: 1 },
                priority: 4,
            }],
        )
        .is_err()
    );
}

#[test]
fn refuses_ticks_outside_the_selected_clips_source_window() {
    for tick in [9, 110] {
        assert!(
            arrangement_edit::apply(
                &mut project(),
                vec![set_points(CLIP, vec![point(tick, 1.0, SegmentMode::Hold)])],
            )
            .is_err(),
            "accepted out-of-window tick {tick}"
        );
    }
    arrangement_edit::apply(
        &mut project(),
        vec![set_points(
            CLIP,
            vec![
                point(10, 0.0, SegmentMode::Linear),
                point(109, 1.0, SegmentMode::Hold),
            ],
        )],
    )
    .unwrap();
}

#[test]
fn refuses_per_clip_limit_in_parser_and_native_admission() {
    let oversized: Vec<_> = (10..=10 + MAX_AUTOMATION_POINTS as u64)
        .map(|tick| point(tick, 1.0, SegmentMode::Hold))
        .collect();
    let encoded = serde_json::to_string(&[set_points(CLIP, oversized.clone())]).unwrap();
    assert!(
        parse_batch(&encoded)
            .unwrap_err()
            .contains("arrangement list limit exceeded")
    );
    let mut p = project();
    let ClipContent::Automation { length_ticks, .. } = &mut p.arrangement.clips[0].content else {
        unreachable!();
    };
    *length_ticks = oversized.len() as u64;
    assert!(arrangement_edit::apply(&mut p, vec![set_points(CLIP, oversized)]).is_err());
}

#[test]
fn refuses_total_limit_in_parser_and_native_admission() {
    let limit = MAX_TOTAL_AUTOMATION_POINTS;
    let full = vec![point(10, 0.5, SegmentMode::Hold); MAX_AUTOMATION_POINTS];
    let remaining = limit % MAX_AUTOMATION_POINTS;
    let full_count = limit / MAX_AUTOMATION_POINTS;
    let mut ops = vec![set_points(CLIP, full.clone()); full_count];
    ops.push(set_points(CLIP, vec![full[0].clone(); remaining]));
    let encoded = serde_json::to_string(&ops).unwrap();
    assert_eq!(parse_batch(&encoded).unwrap().len(), ops.len());
    drop(encoded);
    ops.push(set_points(CLIP, vec![full[0].clone()]));
    let encoded = serde_json::to_string(&ops).unwrap();
    assert!(
        parse_batch(&encoded)
            .unwrap_err()
            .contains("total automation point limit exceeded")
    );

    let mut p = project();
    let mut template = p.arrangement.clips[0].clone();
    let ClipContent::Automation { length_ticks, .. } = &mut p.arrangement.clips[0].content else {
        unreachable!();
    };
    *length_ticks = remaining as u64 + 1;
    if let ClipContent::Automation { points, .. } = &mut template.content {
        *points = full.into();
    }
    for index in 0..full_count {
        let mut clip = template.clone();
        clip.id = 10 + index as u32;
        if let ClipContent::Automation { priority, .. } = &mut clip.content {
            *priority = 100 + index as u32;
        }
        p.arrangement.clips.push(clip);
    }
    p.next_id = 100 + full_count as u32;
    let fill = |count| {
        set_points(
            CLIP,
            (10..10 + count as u64)
                .map(|tick| point(tick, 0.5, SegmentMode::Hold))
                .collect(),
        )
    };
    arrangement_edit::apply(&mut p, vec![fill(remaining)]).unwrap();
    assert!(arrangement_edit::apply(&mut p, vec![fill(remaining + 1)]).is_err());
}

#[test]
fn refuses_duplicate_ticks_at_any_point_count() {
    for count in [2, MAX_AUTOMATION_POINTS] {
        let message = arrangement_edit::apply(
            &mut project(),
            vec![set_points(
                CLIP,
                vec![point(10, 0.5, SegmentMode::Hold); count],
            )],
        )
        .unwrap_err();
        assert!(message.contains("strictly increasing"), "{message}");
    }
}

#[test]
fn refuses_invalid_targets_priorities_and_non_automation_clips() {
    for (clip, target, priority) in [
        (CLIP, AutomationTarget::ChannelVolume { channel: 99 }, 4),
        (
            CLIP,
            AutomationTarget::InstrumentParam {
                channel: 1,
                instrument: "sampler".into(),
                param: "gain".into(),
            },
            4,
        ),
        (
            CLIP,
            AutomationTarget::InstrumentParam {
                channel: 1,
                instrument: "synth".into(),
                param: "missing".into(),
            },
            4,
        ),
        (CLIP, volume(), u32::MAX),
        (CLIP, volume(), 5),
        (5, volume(), 4),
    ] {
        assert!(
            arrangement_edit::apply(
                &mut project(),
                vec![Op::SetAutomationClip {
                    clip,
                    target,
                    priority,
                }]
            )
            .is_err()
        );
    }
    assert!(arrangement_edit::apply(&mut project(), vec![set_points(5, vec![])]).is_err());
}

#[test]
fn refuses_a_layer_taken_by_an_earlier_operation_atomically() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = session(project(), dir.path());
    let before = s.project().clone();
    let view = s.view();
    let at = s.arrangement_view();
    let priority = at.next_id;
    let create_track = Op::CreateTrack {
        name: "New track".into(),
        color: 0,
    };
    let refusal = s
        .edit_arrangement(
            at.generation,
            at.revision,
            vec![
                create_track.clone(),
                Op::SetAutomationClip {
                    clip: CLIP,
                    target: volume(),
                    priority,
                },
            ],
            Instant::now(),
        )
        .unwrap_err();

    assert_eq!(refusal.state.generation, at.generation);
    assert_eq!(refusal.state.revision, at.revision);
    assert_eq!(s.project().arrangement, at.arrangement);
    assert_eq!(s.project().next_id, priority);
    assert_eq!(s.arrangement_view().revision, at.revision);
    assert_eq!(s.project(), &before);
    assert_eq!(s.view(), view);
    assert_eq!(edit(&mut s, vec![create_track]).unwrap(), [priority]);
}

#[test]
fn accepts_current_shared_and_unused_priorities() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = session(project(), dir.path());
    let set_priority = |clip, priority| Op::SetAutomationClip {
        clip,
        target: volume(),
        priority,
    };
    let at = s.arrangement_view();
    let unchanged = s
        .edit_arrangement(
            at.generation,
            at.revision,
            vec![set_priority(CLIP, 4)],
            Instant::now(),
        )
        .unwrap();
    assert!(!unchanged.changed);
    assert_eq!(unchanged.state.revision, at.revision);
    assert_eq!(s.project().next_id, at.next_id);

    let copy = edit(
        &mut s,
        vec![Op::Copy {
            clip: CLIP,
            track: 2,
            start_tick: 480,
        }],
    )
    .unwrap()[0];
    let ClipContent::Automation {
        priority: copy_priority,
        ..
    } = s.project().arrangement.clips[2].content
    else {
        panic!("expected an automation copy");
    };
    let next_id = s.project().next_id;
    assert_ne!(copy_priority, 4);
    assert!(copy_priority < next_id);
    for priority in [4, copy_priority] {
        edit(&mut s, vec![set_priority(copy, priority)]).unwrap();
        assert!(matches!(
            s.project().arrangement.clips[2].content,
            ClipContent::Automation { priority: actual, .. } if actual == priority
        ));
        assert_eq!(s.project().next_id, next_id);
    }
}

#[test]
fn refusing_a_huge_priority_keeps_project_ids_available() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = session(project(), dir.path());
    let next_id = s.project().next_id;
    edit(
        &mut s,
        vec![Op::SetAutomationClip {
            clip: CLIP,
            target: volume(),
            priority: u32::MAX - 1,
        }],
    )
    .unwrap_err();
    assert_eq!(s.project().next_id, next_id);
    let created = edit(
        &mut s,
        vec![Op::CreateTrack {
            name: "New track".into(),
            color: 0,
        }],
    )
    .unwrap();
    assert_eq!(created, [next_id]);
}

#[test]
fn refuses_retargeting_a_shared_curve_until_it_is_unique() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = session(project(), dir.path());
    let linked = edit(
        &mut s,
        vec![Op::Copy {
            clip: CLIP,
            track: 2,
            start_tick: 480,
        }],
    )
    .unwrap()[0];
    let retarget = Op::SetAutomationClip {
        clip: CLIP,
        target: AutomationTarget::ChannelPan { channel: 1 },
        priority: 4,
    };
    let before = s.project().clone();
    let message = edit(&mut s, vec![retarget.clone()]).unwrap_err();
    assert!(
        message.contains(&format!("clip {linked} (Volume)")),
        "{message}"
    );
    assert!(message.contains("make it unique first"), "{message}");
    assert_eq!(s.project(), &before);
    edit(&mut s, vec![Op::DeleteClip { clip: linked }, retarget]).unwrap();
    assert!(matches!(
        s.project().arrangement.clips[0].content,
        ClipContent::Automation {
            target: AutomationTarget::ChannelPan { channel: 1 },
            ..
        }
    ));
}

#[test]
fn linked_points_and_clip_settings_share_a_single_reversible_batch() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = project();
    let mut independent = p.arrangement.clips[0].clone();
    independent.id = 6;
    let ClipContent::Automation {
        points: independent_points,
        priority,
        ..
    } = &mut independent.content
    else {
        unreachable!();
    };
    *independent_points = independent_points.to_vec().into();
    *priority = 7;
    p.arrangement.clips.push(independent);
    p.next_id = 8;
    let mut s = session(p, dir.path());
    let linked = edit(
        &mut s,
        vec![Op::Copy {
            clip: CLIP,
            track: 2,
            start_tick: 480,
        }],
    )
    .unwrap()[0];
    let before = s.project().arrangement.clone();
    assert!(points(&before.clips[0]).shares_allocation(points(&before.clips[3])));
    let batch = parse_batch(
        r#"[
          {"kind":"setAutomationPoints","clip":3,"points":[{"tick":10,"value":0.4,"mode":"linear"}]},
          {"kind":"setAutomationClip","clip":3,"target":{"type":"channelVolume","channel":1},"priority":10}
        ]"#,
    )
    .unwrap();
    assert_eq!(linked, before.clips[3].id);
    assert!(edit(&mut s, batch).unwrap().is_empty());
    let after = s.project().arrangement.clone();
    let original = &after.clips[0];
    let copy = &after.clips[3];
    assert!(points(original).shares_allocation(points(copy)));
    assert_eq!(points(copy)[0].value, 0.4);
    assert_eq!(after.clips[2], before.clips[2]);
    assert!(matches!(
        original.content,
        ClipContent::Automation {
            target: AutomationTarget::ChannelVolume { channel: 1 },
            priority: 10,
            ..
        }
    ));
    assert!(matches!(
        copy.content,
        ClipContent::Automation {
            target: AutomationTarget::ChannelVolume { channel: 1 },
            priority: 9,
            ..
        }
    ));
    assert_eq!(s.project().next_id, 11);
    for (undo, expected) in [(true, &before), (false, &after)] {
        let at = s.arrangement_view();
        let ack = s
            .step_project_history(at.generation, at.revision, undo, Instant::now())
            .unwrap();
        assert!(matches!(ack.effect, HistoryEffect::Arrangement));
        let current = &s.project().arrangement;
        assert_eq!(current, expected);
        assert!(points(&current.clips[0]).shares_allocation(points(&current.clips[3])));
        assert_eq!(s.project().next_id, 11);
    }
    let path = dir.path().join("edited.grooviq");
    let backups = dir.path().join("backups");
    s.save(Some(&path), &backups).unwrap();
    let original_bytes = std::fs::read(&path).unwrap();
    let loaded = load(&path).unwrap();
    assert_eq!(loaded.project.arrangement, s.project().arrangement);
    assert_eq!(loaded.project.next_id, 11);
    s.open(&path, loaded, DecodedSamples::default()).unwrap();
    let reopened_dir = dir.path().join("reopened");
    std::fs::create_dir(&reopened_dir).unwrap();
    let reopened_path = reopened_dir.join("edited.grooviq");
    s.save(Some(&reopened_path), &backups).unwrap();
    assert!(std::fs::read(reopened_path).unwrap() == original_bytes);
}

#[test]
fn reverting_points_inside_a_batch_preserves_slice_links_after_redo() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = project();
    let ClipContent::Automation { points: source, .. } = &mut p.arrangement.clips[0].content else {
        unreachable!();
    };
    source.make_mut().push(point(60, 1.25, SegmentMode::Linear));
    let mut s = session(p, dir.path());
    let fragment = edit(
        &mut s,
        vec![Op::Slice {
            clip: CLIP,
            tick: 50,
            audio_first_frames: None,
        }],
    )
    .unwrap()[0];
    let original_window = points(&s.project().arrangement.clips[0])[..1].to_vec();
    let linked = edit(
        &mut s,
        vec![
            set_points(CLIP, vec![point(10, 0.75, SegmentMode::Hold)]),
            set_points(CLIP, original_window),
            Op::Copy {
                clip: CLIP,
                track: 2,
                start_tick: 480,
            },
        ],
    )
    .unwrap()[0];
    for undo in [true, true, false, false] {
        let at = s.arrangement_view();
        s.step_project_history(at.generation, at.revision, undo, Instant::now())
            .unwrap();
    }
    edit(
        &mut s,
        vec![set_points(
            fragment,
            vec![point(60, 0.4, SegmentMode::Hold)],
        )],
    )
    .unwrap();
    for id in [CLIP, fragment, linked] {
        let clip = s
            .project()
            .arrangement
            .clips
            .iter()
            .find(|clip| clip.id == id)
            .unwrap();
        assert_eq!(
            &**points(clip),
            &[
                point(10, 0.0, SegmentMode::Hold),
                point(60, 0.4, SegmentMode::Hold),
            ],
            "clip {id} lost points or its source link"
        );
        assert!(points(clip).shares_allocation(points(&s.project().arrangement.clips[0])));
    }
}

#[test]
fn editing_a_slice_preserves_its_siblings_points_through_undo_and_redo() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = project();
    let original = vec![
        point(10, 0.0, SegmentMode::Linear),
        point(60, 2.0, SegmentMode::Hold),
        point(90, 1.5, SegmentMode::Linear),
    ];
    let ClipContent::Automation { points: source, .. } = &mut p.arrangement.clips[0].content else {
        unreachable!();
    };
    *source = original.clone().into();
    let mut s = session(p, dir.path());
    edit(
        &mut s,
        vec![Op::Slice {
            clip: CLIP,
            tick: 50,
            audio_first_frames: None,
        }],
    )
    .unwrap();
    let before = s.project().arrangement.clone();
    let window = vec![
        point(10, 0.5, SegmentMode::Linear),
        point(59, 1.0, SegmentMode::Hold),
    ];
    edit(&mut s, vec![set_points(CLIP, window.clone())]).unwrap();
    let after = s.project().arrangement.clone();
    let mut expected = window;
    expected.extend_from_slice(&original[1..]);
    assert_eq!(&**points(&after.clips[2]), expected.as_slice());
    assert!(points(&after.clips[0]).shares_allocation(points(&after.clips[2])));
    for (undo, expected) in [(true, before), (false, after)] {
        let at = s.arrangement_view();
        s.step_project_history(at.generation, at.revision, undo, Instant::now())
            .unwrap();
        let current = &s.project().arrangement;
        assert_eq!(current, &expected);
        assert!(points(&current.clips[0]).shares_allocation(points(&current.clips[2])));
    }
}

#[test]
fn extending_after_trim_and_edit_reveals_the_hidden_point() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = project();
    let ClipContent::Automation { points: source, .. } = &mut p.arrangement.clips[0].content else {
        unreachable!();
    };
    let hidden = point(90, 2.0, SegmentMode::Hold);
    source.make_mut().push(hidden.clone());
    let mut s = session(p, dir.path());
    let resize = |s: &Session, length| {
        let mut content = s.project().arrangement.clips[0].content.clone();
        let ClipContent::Automation { length_ticks, .. } = &mut content else {
            unreachable!();
        };
        *length_ticks = length;
        Op::Resize {
            clip: CLIP,
            start_tick: 0,
            content,
        }
    };
    let trim = resize(&s, 50);
    edit(&mut s, vec![trim]).unwrap();
    let replacement = point(10, 0.5, SegmentMode::Hold);
    edit(&mut s, vec![set_points(CLIP, vec![replacement.clone()])]).unwrap();
    let target = engine::AutomationTarget::ChannelVolume(engine::ChannelId(1));
    let trimmed = s.checked_export_state().unwrap();
    assert_eq!(trimmed.song.automation.value_at(target, 80.0), None);

    let extend = resize(&s, 100);
    edit(&mut s, vec![extend]).unwrap();
    assert_eq!(
        &**points(&s.project().arrangement.clips[0]),
        &[replacement, hidden]
    );
    let extended = s.checked_export_state().unwrap();
    assert_eq!(extended.song.automation.value_at(target, 80.0), Some(2.0));
}

#[test]
fn edited_point_modes_reach_offline_render() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = session(project(), dir.path());
    let before = s.checked_export_state().unwrap();
    edit(
        &mut s,
        vec![set_points(
            CLIP,
            vec![
                point(10, 0.0, SegmentMode::Linear),
                point(50, 1.0, SegmentMode::Hold),
                point(90, 0.5, SegmentMode::Linear),
            ],
        )],
    )
    .unwrap();
    let after = s.checked_export_state().unwrap();
    let target = engine::AutomationTarget::ChannelVolume(engine::ChannelId(1));
    assert_eq!(before.song.automation.value_at(target, 20.0), Some(0.0));
    for (tick, value) in [(20.0, 0.5), (40.0, 1.0), (60.0, 1.0), (80.0, 0.5)] {
        assert_eq!(after.song.automation.value_at(target, tick), Some(value));
    }
    assert_eq!(after.song.automation.value_at(target, 100.0), None);

    let render =
        |state| engine::render_offline_with(CONFIG, state, &[(0, engine::Command::Play)], 2496, 64);
    let before = render(before);
    let after = render(after);
    assert!(before[2048..].iter().all(|sample| *sample == 0.0));
    assert!(after[2048..].iter().any(|sample| sample.abs() > 0.001));
}

#[test]
fn instrument_created_through_arrangement_restores_manual_output_on_stop() {
    let dir = tempfile::tempdir().unwrap();
    let mut project = project();
    project.channels[0].synth.insert("master".into(), 0.0);
    project.arrangement.clips.clear();
    let (control, mut processor) = engine::engine(CONFIG);
    let control = Arc::new(Mutex::new(control));
    let mut session = Session::new(Arc::clone(&control));
    session
        .open(
            &dir.path().join("instrument.grooviq"),
            Loaded {
                project,
                samples: Default::default(),
                warnings: vec![],
            },
            DecodedSamples::default(),
        )
        .unwrap();
    let created = edit(
        &mut session,
        vec![Op::CreateClip {
            track: 2,
            name: "Master".into(),
            start_tick: 0,
            muted: false,
            content: ClipContent::Automation {
                target: AutomationTarget::InstrumentParam {
                    channel: 1,
                    instrument: "synth".into(),
                    param: "master".into(),
                },
                priority: 0,
                offset_tick: 0,
                length_ticks: 7680,
                points: vec![point(0, -36.0, SegmentMode::Hold)].into(),
            },
        }],
    )
    .unwrap();
    let send = |command| control.lock().unwrap().send(command).unwrap();
    let note = |id, on| engine::Command::ChannelNote {
        channel: engine::ChannelId(1),
        key: 60,
        velocity: 0.8,
        on,
        id: engine::NoteId(id),
    };
    let mut measure = |blocks: usize| {
        let mut block = [0.0_f32; 128];
        let mut peak = 0.0_f32;
        for index in 0..blocks {
            processor.process(&mut block, 2);
            if index >= blocks / 2 {
                peak = block.iter().map(|sample| sample.abs()).fold(peak, f32::max);
            }
        }
        peak
    };
    session.play().unwrap();
    measure(96); // Let the automated gain settle before the first fresh note.
    send(note(60, true));
    let automated = measure(96);
    assert!(control.lock().unwrap().live().playing);
    assert!(automated > 0.0001, "the automated note must sound");

    send(note(60, false));
    measure(576);
    assert!(control.lock().unwrap().live().playing);
    send(engine::Command::Stop);
    measure(96);
    assert!(!control.lock().unwrap().live().playing);
    send(note(61, true));
    let restored = measure(96);
    assert!(
        restored > 0.02 && restored > automated * 20.0,
        "Stop must restore manual synth gain: automated {automated}, restored {restored}"
    );
    assert_eq!(session.project().channels[0].synth["master"], 0.0);
    let clip = &session.project().arrangement.clips[0];
    assert_eq!(clip.id, created[0]);
    assert_eq!(&**points(clip), &[point(0, -36.0, SegmentMode::Hold)]);
}

#[test]
fn parameter_readback_is_read_only_and_fenced_across_reused_channel_ids() {
    let (controller, mut processor) = engine::engine(CONFIG);
    let mut s = Session::new(Arc::new(Mutex::new(controller)));
    let mut previous = None;
    for (instrument, param, raw, value) in [
        ("synth", "osc1_octave", -1.5, -2.),
        ("sampler", "root", 70.5, 71.),
    ] {
        let mut p = project();
        p.channels[0] = serde_json::from_value(
            serde_json::json!({"id":1,"name":"Voice","instrument":instrument}),
        )
        .unwrap();
        p.arrangement.clips[0].content = ClipContent::Automation {
            target: AutomationTarget::InstrumentParam {
                channel: 1,
                instrument: instrument.into(),
                param: param.into(),
            },
            priority: 4,
            offset_tick: 10,
            length_ticks: 100,
            points: vec![point(10, raw, SegmentMode::Hold)].into(),
        };
        s.open(
            "automation.grooviq".as_ref(),
            Loaded {
                project: p,
                samples: Default::default(),
                warnings: vec![],
            },
            DecodedSamples::default(),
        )
        .unwrap();
        let generation = s.generation();
        let before = (s.view(), s.history_usage(), s.arrangement_version());
        assert!(s.automated_values(generation, 1, None).is_none());
        s.play().unwrap();
        processor.process(&mut [0.; 2048], 2);
        let capture = s.automated_values(generation, 1, None).unwrap();
        assert_eq!(
            capture.parameters().collect::<Vec<_>>(),
            vec![(param, value)]
        );
        assert!(s.automated_values(generation, 2, None).is_none());
        assert!(s.automated_values(generation - 1, 1, None).is_none());
        if let Some(old) = previous {
            assert_ne!(capture.instance, old);
            assert!(s.automated_values(generation, 1, Some(old)).is_none());
        }
        assert!(
            s.automated_values(generation, 1, Some(capture.instance))
                .is_some()
        );
        assert_eq!(
            before,
            (s.view(), s.history_usage(), s.arrangement_version())
        );
        previous = Some(capture.instance);
    }
}

#[test]
fn ordering_rejects_unknown_and_non_automation_ids_without_partial_edits() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = session(project(), dir.path());
    let copy = edit(
        &mut s,
        vec![Op::Copy {
            clip: CLIP,
            track: 2,
            start_tick: 0,
        }],
    )
    .unwrap()[0];
    let before = s.project().clone();
    let stamp = s.arrangement_version();
    let undo = s.history_head(true);
    for invalid in [5, u32::MAX] {
        // Pattern clip, then an unknown ID.
        for op in [
            Op::BringAutomationToFront {
                clips: vec![CLIP, invalid],
            },
            Op::SendAutomationToBack {
                clips: vec![invalid, copy],
            },
        ] {
            assert!(edit(&mut s, vec![op]).is_err());
            assert_eq!(s.project(), &before);
            assert_eq!(s.arrangement_version(), stamp);
            assert_eq!(s.history_head(true), undo);
        }
    }
}

#[test]
fn ordering_reads_only_bounded_numeric_clip_ids() {
    let batch = |ids: &str| format!(r#"[{{"kind":"sendAutomationToBack","clips":[{ids}]}}]"#);
    let ids = "3,".repeat(MAX_CLIPS - 1) + "3";
    let ops = parse_batch(&batch(&ids)).unwrap();
    assert!(
        matches!(ops.as_slice(), [Op::SendAutomationToBack { clips }] if clips.len() == MAX_CLIPS)
    );
    assert!(parse_batch(&batch(&(ids + ",3"))).is_err());
    for invalid in ["-1", "4294967296", "[3]", "{}", "null"] {
        assert!(parse_batch(&batch(invalid)).is_err());
    }
}

#[test]
fn bounded_project_records_still_require_named_fields() {
    assert!(serde_json::from_str::<Arrangement>(r#"{"tracks":[[2,"Lane",0,false]]}"#).is_err());
    assert!(
        parse_batch(r#"[{"kind":"setAutomationPoints","clip":3,"points":[[10,1.0,"hold"]]}]"#)
            .is_err()
    );
}

fn rank(c: &Clip) -> u32 {
    let ClipContent::Automation { priority, .. } = c.content else {
        panic!()
    };
    priority
}

#[test]
fn ordering_matches_every_overlapping_pair_and_keeps_fragments_together() {
    use std::collections::BTreeSet;
    let mut seed = 1556_u32;
    let mut random = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        seed >> 10
    };
    for count in [1, 2, 7, 40, 200] {
        for _ in 0..15 {
            let mut p = project();
            let template = p.arrangement.clips[0].clone();
            p.arrangement.clips.clear();
            p.arrangement.tracks.push(PlaylistTrack {
                id: 8,
                ..p.arrangement.tracks[0].clone()
            });
            let mut ids = vec![];
            let mut chosen = BTreeSet::new();
            for i in 0..count {
                let layer = i / 2;
                let priority = 1000 + layer;
                let id = i + 10;
                if random() % 3 == 0 {
                    ids.push(id);
                    chosen.insert(priority);
                }
                p.arrangement.clips.push(Clip {
                    id,
                    track: if random() % 2 == 0 { 2 } else { 8 },
                    start_tick: u64::from(random() % 100 + (i % 2) * 144),
                    content: ClipContent::Automation {
                        target: if layer % 3 == 0 {
                            volume()
                        } else {
                            AutomationTarget::ChannelPan { channel: 1 }
                        },
                        priority,
                        offset_tick: 0,
                        length_ticks: u64::from(1 + random() % 45),
                        points: points(&template).clone(),
                    },
                    ..template.clone()
                });
            }
            p.next_id = u32::MAX;
            p.arrangement.clips.reverse();
            for front in [true, false] {
                let op = if front {
                    Op::BringAutomationToFront { clips: ids.clone() }
                } else {
                    Op::SendAutomationToBack { clips: ids.clone() }
                };
                let mut next = p.clone();
                arrangement_edit::apply(&mut next, vec![op.clone()]).unwrap();
                let before = &p.arrangement.clips;
                let after = &next.arrangement.clips;
                assert_eq!(next.next_id, p.next_id);
                assert_eq!(
                    before.iter().map(rank).collect::<BTreeSet<_>>(),
                    after.iter().map(rank).collect()
                );
                let mut change = false;
                for (i, a) in before.iter().enumerate() {
                    let ClipContent::Automation {
                        target,
                        length_ticks,
                        ..
                    } = &a.content
                    else {
                        unreachable!()
                    };
                    assert_eq!(a.id, after[i].id);
                    for (j, b) in before[..i].iter().enumerate() {
                        let ClipContent::Automation {
                            target: other,
                            length_ticks: length,
                            ..
                        } = &b.content
                        else {
                            unreachable!()
                        };
                        if target != other {
                            continue;
                        }
                        let x = chosen.contains(&rank(a));
                        let y = chosen.contains(&rank(b));
                        let overlap = a.start_tick < b.start_tick + length
                            && b.start_tick < a.start_tick + length_ticks;
                        let expected = if x == y {
                            rank(a).cmp(&rank(b))
                        } else if overlap {
                            (x == front).cmp(&(y == front))
                        } else {
                            continue;
                        };
                        change |= expected != rank(a).cmp(&rank(b));
                        assert_eq!(rank(&after[i]).cmp(&rank(&after[j])), expected);
                    }
                }
                assert_eq!(p != next, change);
                let once = next.clone();
                arrangement_edit::apply(&mut next, vec![op]).unwrap();
                assert_eq!(once, next);
            }
        }
    }
}

#[test]
fn order_roundtrips_with_one_named_step_and_changes_the_song_render() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = project();
    let mut other = p.arrangement.clips[0].clone();
    other.id = 6;
    other.name = "Rise".into();
    let ClipContent::Automation {
        priority, points, ..
    } = &mut other.content
    else {
        unreachable!()
    };
    *priority = 7;
    *points = vec![point(10, 1., SegmentMode::Hold)].into();
    p.arrangement.clips.push(other);
    p.next_id = 8;
    let mut s = session(p, dir.path());
    let path = dir.path().join("song.grooviq");
    let backups = dir.path().join("backups");
    s.save(Some(&path), &backups).unwrap();
    let bytes = std::fs::read(&path).unwrap();
    s.open(&path, load(&path).unwrap(), DecodedSamples::default())
        .unwrap();
    let render = |s: &Session| {
        engine::render_offline_with(
            CONFIG,
            s.checked_export_state().unwrap(),
            &[(0, engine::Command::Play)],
            2496,
            64,
        )
    };
    let initial = s.project().clone();
    let before = render(&s);
    assert!(before[2048..].iter().any(|x| x.abs() > 0.001));
    let front = parse_batch(r#"[{"kind":"bringAutomationToFront","clips":[3]}]"#).unwrap();
    let back = parse_batch(r#"[{"kind":"sendAutomationToBack","clips":[3]}]"#).unwrap();
    edit(&mut s, back.clone()).unwrap();
    assert!(s.history_head(true).is_none());
    edit(&mut s, front.clone()).unwrap();
    let changed = s.project().clone();
    let after = render(&s);
    assert!(after[2048..].iter().all(|x| *x == 0.));
    let head = s.history_head(true).unwrap();
    assert_eq!(head.label, "Bring Volume to front");
    edit(&mut s, front).unwrap();
    assert_eq!(s.history_head(true).unwrap(), head);
    for undo in [true, false] {
        let at = s.arrangement_version();
        s.step_project_history(at.generation, at.revision, undo, Instant::now())
            .unwrap();
        assert_eq!(s.project(), if undo { &initial } else { &changed });
        assert_eq!(&render(&s), if undo { &before } else { &after });
        assert_eq!(s.history_head(!undo).unwrap().label, head.label);
    }
    edit(&mut s, back).unwrap();
    assert_eq!(s.history_head(true).unwrap().label, "Send Volume to back");
    assert_eq!(s.project(), &initial);
    s.save(Some(&path), &backups).unwrap();
    assert!(std::fs::read(&path).unwrap() == bytes);
}
