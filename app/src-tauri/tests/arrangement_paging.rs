//! Keep the allocation counter isolated from other test binaries.
use grooviq_app::arrangement_core::{
    arrangement_curve, arrangement_edit, arrangement_history, arrangement_view,
};
use grooviq_engine::{EngineConfig, engine};
use grooviq_project::{
    Clip, ClipContent, Loaded, PlaylistTrack, Project,
    session::{Session, decode_samples},
};
use serde_json::json;
use std::{
    alloc::{GlobalAlloc, Layout, System},
    cell::Cell,
    path::Path,
    sync::{Arc, Mutex},
};

#[global_allocator]
static ALLOCATOR: Meter = Meter;
struct Meter;
thread_local! {
    static BYTES: Cell<Option<usize>> = const { Cell::new(None) };
}

// SAFETY: forward the allocator contract unchanged. The thread-local counter owns no heap.
unsafe impl GlobalAlloc for Meter {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        // SAFETY: forward the caller's valid layout.
        let ptr = unsafe { System.alloc(layout) };
        let _ = BYTES.try_with(|b| b.set(b.get().map(|n| n.saturating_add(layout.size()))));
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        // SAFETY: forward the original pointer and layout.
        unsafe { System.dealloc(ptr, layout) }
    }
}

fn measured<T>(read: impl FnOnce() -> T) -> (T, usize) {
    BYTES.set(Some(0));
    let value = read();
    (value, BYTES.replace(None).unwrap())
}

fn open(session: &Mutex<Session>, count: u32) {
    let mut project = Project::new();
    project.arrangement.tracks.push(PlaylistTrack {
        id: 1,
        name: "Track".into(),
        color: 0,
        mute: false,
    });
    for i in 0..count {
        project.arrangement.clips.push(Clip {
            id: i + 2,
            track: 1,
            name: format!("Clip {i}"),
            start_tick: u64::from(i) * 960,
            muted: false,
            content: ClipContent::Pattern {
                pattern: 0,
                offset_tick: 0,
                length_ticks: 960,
            },
        });
    }
    project.next_id = count + 2;
    let loaded = Loaded {
        project,
        samples: Default::default(),
        warnings: vec![],
    };
    let decoded = decode_samples(&loaded);
    let report = session
        .lock()
        .unwrap()
        .open(Path::new("paging.grooviq"), loaded, decoded)
        .unwrap();
    assert!(report.warnings.is_empty(), "{:?}", report.warnings);
}

#[test]
fn unrelated_clips_do_not_increase_page_or_refusal_allocations() {
    let (controller, mut processor) = engine(EngineConfig {
        sample_rate: 48_000.0,
    });
    let session = Mutex::new(Session::new(Arc::new(Mutex::new(controller))));
    let mut costs = |count| {
        open(&session, count);
        processor.process(&mut [0.0; 128], 2);
        let (page, page_bytes) = measured(|| arrangement_view(&session, 0, 256).unwrap());
        let page = json!(page);
        assert_eq!(page["total"], count);
        assert_eq!(page["clips"].as_array().unwrap().len(), 256);
        let generation = page["generation"].as_u64().unwrap();
        let revision = page["revision"].as_u64().unwrap();
        // Fail parsing before Session builds an edit candidate. Only the reply needs the stamp.
        let (reply, reply_bytes) =
            measured(|| arrangement_edit(&session, generation, revision, "["));
        let reply = json!(reply);
        assert_eq!(reply["status"], "refused");
        assert_eq!(reply["generation"], generation);
        assert_eq!(reply["revision"], revision);
        let (error, curve_bytes) =
            measured(|| arrangement_curve(&session, generation, revision + 1, 2).err());
        assert_eq!(error.as_deref(), Some("Stale curve request; reload"));
        let edit = r#"[{"kind":"setClip","clip":3,"name":"Renamed","muted":true}]"#;
        let (stale, stale_bytes) =
            measured(|| arrangement_edit(&session, generation, revision + 1, edit));
        assert_eq!(json!(stale)["status"], "refused");
        let (empty, empty_bytes) =
            measured(|| arrangement_history(&session, generation, revision, true));
        assert_eq!(json!(empty)["effect"]["kind"], "empty");

        // These totals include the candidate project, history and publication, which still
        // scale with project size. Report separately from the fixed-size stamp checks.
        let (applied, edit_bytes) =
            measured(|| arrangement_edit(&session, generation, revision, edit));
        assert_eq!(json!(applied)["revision"], revision + 1);
        assert!(session.lock().unwrap().project().arrangement.clips[1].muted);
        processor.process(&mut [0.0; 128], 2);
        let (undo, undo_bytes) =
            measured(|| arrangement_history(&session, generation, revision + 1, true));
        assert_eq!(json!(undo)["revision"], revision + 2);
        assert!(!session.lock().unwrap().project().arrangement.clips[1].muted);
        processor.process(&mut [0.0; 128], 2);
        eprintln!("{count} clips: edit {edit_bytes} bytes, Undo {undo_bytes} bytes");
        [
            page_bytes,
            reply_bytes,
            curve_bytes,
            stale_bytes,
            empty_bytes,
        ]
    };
    let small = costs(256);
    let dense = costs(10_000);
    eprintln!(
        "Requested bytes [page, parse refusal, stale curve, stale edit, empty Undo] at 256 clips {small:?}, at 10,000 clips {dense:?}"
    );
    assert_eq!(
        dense, small,
        "requested bytes for page, reply and stale curve"
    );
}
