//! Exercise the same session lock and wire replies used by the desktop commands.
use grooviq_app::arrangement_core::{arrangement_history, step_history_head};
use grooviq_engine::{EngineConfig, engine};
use grooviq_project::{
    pattern_edit::PatternEdit,
    session::{Edit, Session},
};
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::Instant;

#[test]
fn settling_a_selected_pattern_removal_returns_the_original_token() {
    for changed in [false, true] {
        let (controller, mut processor) = engine(EngineConfig {
            sample_rate: 48_000.0,
        });
        let controller = Arc::new(Mutex::new(controller));
        let mut s = Session::new(controller.clone());
        let now = Instant::now();
        let p = s
            .edit_patterns(
                0,
                0,
                PatternEdit::Create {
                    name: "Second".into(),
                },
                now,
            )
            .unwrap();
        let id = p.patterns[1].id;
        s.edit_patterns(
            p.generation,
            p.revision,
            PatternEdit::Select { pattern: id },
            now,
        )
        .unwrap();
        let head = s.history_head(true).unwrap();
        s.set_recording(true).unwrap();
        let at = s.arrangement_version();
        let session = Mutex::new(s);
        let first = json!(arrangement_history(
            &session,
            at.generation,
            at.revision,
            true
        ));
        assert_eq!(first["status"], "refused");
        assert_eq!(first["reason"], "recordingSettling");
        assert_eq!(first["token"], head.token);
        assert!(!session.lock().unwrap().view().recording);

        processor.process(&mut [0.0; 512], 2);
        let mut events = vec![];
        controller.lock().unwrap().take_recorded(&mut events);
        session.lock().unwrap().collect_recorded(&events, now);
        if changed {
            session
                .lock()
                .unwrap()
                .apply(Edit::SetTempo { bpm: 105.0 }, now)
                .unwrap();
        }
        let reply = json!(step_history_head(
            &session,
            at.generation,
            true,
            &head.token
        ));
        let s = session.lock().unwrap();
        if changed {
            assert_eq!(reply["status"], "refused");
            assert!(reply.get("token").is_none());
            assert_eq!(s.project().bpm, 105.);
            assert_eq!(s.project().current_pattern, id);
        } else {
            assert_eq!(reply["status"], "applied");
            assert_eq!(s.project().patterns.len(), 1);
            assert_eq!(s.project().current_pattern, 0);
        }
    }
}

#[test]
fn rename_reply_identifies_the_inactive_pattern_without_selecting_it() {
    let (controller, _processor) = engine(EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut s = Session::new(Arc::new(Mutex::new(controller)));
    let now = Instant::now();
    let p = s
        .edit_patterns(
            0,
            0,
            PatternEdit::Create {
                name: "Second".into(),
            },
            now,
        )
        .unwrap();
    let id = p.patterns[1].id;
    s.edit_patterns(
        p.generation,
        p.revision,
        PatternEdit::Rename {
            pattern: id,
            name: "Changed".into(),
        },
        now,
    )
    .unwrap();
    let selected = s.pattern_stamp();
    let session = Mutex::new(s);
    for undo in [true, false] {
        let head = session.lock().unwrap().history_head(undo).unwrap();
        let reply = json!(step_history_head(&session, p.generation, undo, &head.token));
        assert_eq!(
            reply["effect"],
            json!({ "kind": "patternList", "pattern": id })
        );
        assert_eq!(reply["pattern"], id);
        assert_eq!(session.lock().unwrap().pattern_stamp(), selected);
    }
}
