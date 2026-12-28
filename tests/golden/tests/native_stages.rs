use grooviq_engine::{EngineConfig, engine};
use grooviq_project::{
    Clip, ClipContent, Loaded, PlayMode, PlaylistTrack, Project,
    session::{Session, decode_samples, edit_marks},
};
use serde_json::json;
use std::{
    path::Path,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Instant,
};

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
#[allow(unused_imports, dead_code, unexpected_cfgs)]
mod core {
    include!("native_stages.inc");
}

fn fixture(count: u32, channels: u32, populated: bool) -> Project {
    let mut project = Project::new();
    project.play_mode = PlayMode::Song;
    for id in 1..=channels {
        project.channels.push(
            serde_json::from_value(
                json!({"id":id,"name":format!("Synth {id}"),"color":2,"instrument":"synth"}),
            )
            .unwrap(),
        );
    }
    if populated {
        for i in 0..4 {
            project.patterns[0].notes.push(grooviq_project::Note {
                id: i + 1,
                channel: 1,
                tick: i * 240,
                length: 120,
                key: 60,
                velocity: 0.5,
                slide: false,
            });
        }
        project.patterns[0].next_note_id = 5;
    }
    for id in 100..228 {
        project.arrangement.tracks.push(PlaylistTrack {
            id,
            name: format!("Track {id}"),
            color: 1,
            mute: false,
        });
    }
    for i in 0..count {
        project.arrangement.clips.push(Clip {
            id: i + 1000,
            track: 100 + i % 128,
            name: format!("Clip {i}"),
            start_tick: if i == 0 {
                960
            } else {
                (10 + u64::from(i / 128)) * 3840
            },
            muted: false,
            content: ClipContent::Pattern {
                pattern: 0,
                offset_tick: 0,
                length_ticks: 1920,
            },
        });
    }
    project.next_id = 20_000;
    project
}

fn trial(project: &Project, draw: bool) -> serde_json::Value {
    let (controller, mut processor) = engine(EngineConfig {
        sample_rate: 48000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(controller)));
    let loaded = Loaded {
        project: project.clone(),
        samples: Default::default(),
        warnings: vec![],
    };
    let decoded = decode_samples(&loaded);
    let opened = session
        .open(Path::new("probe.grooviq"), loaded, decoded)
        .unwrap();
    assert!(opened.warnings.is_empty(), "{:?}", opened.warnings);
    let generation = session.generation();
    let session = Mutex::new(session);
    let request = if draw {
        r#"[{"kind":"createClip","track":100,"name":"Pattern 1","startTick":7680,"muted":false,"content":{"type":"pattern","pattern":0,"offsetTick":0,"lengthTicks":3840}}]"#
    } else {
        r#"[{"kind":"resize","clip":1000,"startTick":960,"content":{"type":"pattern","pattern":0,"offsetTick":0,"lengthTicks":2880}}]"#
    };
    processor.process(&mut [0.; 128], 2);
    let start = Instant::now();
    let reply = core::arrangement_edit(&session, generation, 0, request);
    let ready = Instant::now();
    let wire = serde_json::to_vec(&reply).unwrap();
    let done = Instant::now();
    let decoded: serde_json::Value = serde_json::from_slice(&wire).unwrap();
    let patched = decoded.get("patch").is_some();
    assert_eq!(patched, std::env::var("EXPECT_PATCH").unwrap() == "1");
    if patched {
        assert_eq!(decoded["patch"]["rows"].as_array().unwrap().len(), 1);
        assert_eq!(
            decoded["patch"]["view"]["channels"]
                .as_array()
                .unwrap()
                .len(),
            project.channels.len()
        );
    }
    assert!(reply.changed && reply.revision == 1);
    let marks = edit_marks();
    let notes = lock(&session)
        .checked_export_state()
        .unwrap()
        .song
        .arrangement
        .notes
        .len();
    assert_eq!(
        notes,
        project.patterns[0].notes.len() * (project.arrangement.clips.len() + usize::from(draw))
    );
    let original = &project.arrangement.clips;
    let edited = lock(&session).project().arrangement.clips.clone();
    if draw {
        assert_eq!(&edited[..original.len()], original);
        assert_eq!(edited.last().unwrap().id, 20000);
    } else {
        assert_eq!(&edited[1..], &original[1..]);
        assert!(matches!(
            edited[0].content,
            ClipContent::Pattern {
                length_ticks: 2880,
                ..
            }
        ));
    }
    let history = |undo: bool, revision: u64| {
        let start = Instant::now();
        let reply = core::arrangement_history(&session, generation, revision, undo);
        let wire = serde_json::to_vec(&reply).unwrap();
        let elapsed = start.elapsed().as_nanos() as u64;
        assert_eq!(json!(reply)["revision"], revision + 1);
        assert_eq!(json!(reply)["status"], "applied");
        (elapsed, wire.len())
    };
    processor.process(&mut [0.; 128], 2);
    let undo = history(true, 1);
    assert!(&lock(&session).project().arrangement.clips == original);
    processor.process(&mut [0.; 128], 2);
    let redo = history(false, 2);
    assert!(lock(&session).project().arrangement.clips == edited);
    let view_start = Instant::now();
    let view = lock(&session).view();
    let view_built = Instant::now();
    let view_wire = serde_json::to_vec(&view).unwrap();
    let view_done = Instant::now();
    let ns = |a: Instant, b: Instant| (b - a).as_nanos() as u64;
    let mut row = json!({"edit":ns(start,done),"parse":ns(start,marks[0]),"serialize":ns(ready,done),"bytes":wire.len(),"undo":undo.0,"undo_bytes":undo.1,"redo":redo.0,"redo_bytes":redo.1,"view":ns(view_start,view_built),"view_encode":ns(view_built,view_done),"view_bytes":view_wire.len(),"expanded_notes":notes});
    let labels = include!("native_labels.inc");
    assert_eq!(marks.len(), labels.len());
    for (i, key) in labels.into_iter().enumerate() {
        let end = marks.get(i + 1).copied().unwrap_or(ready);
        assert!(marks[i] <= end);
        row[key] = json!(ns(marks[i], end));
    }
    row
}

#[test]
fn native_playlist_costs() {
    let mut report = vec![];
    for count in [100, 1_000, 10_000] {
        for channels in [1, 64] {
            for populated in [false, true] {
                let p = fixture(count, channels, populated);
                for draw in [false, true] {
                    trial(&p, draw);
                    let samples: Vec<_> = (0..21).map(|_| trial(&p, draw)).collect();
                    report.push(json!({"clips":count,"channels":channels,"populated":populated,"draw":draw,"samples":samples}));
                }
            }
        }
    }
    std::fs::write(
        std::env::var("PROBE_REPORT").unwrap(),
        serde_json::to_vec(&report).unwrap(),
    )
    .unwrap();
}
