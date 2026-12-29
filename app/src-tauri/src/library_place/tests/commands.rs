use super::*;
use crate::library_place_cmds::{
    PlacementFailure, PlacementReply, PlacementRequest, PlacementState,
};
use grooviq_engine::{EngineConfig, engine};
use grooviq_project::{
    arrangement_edit::ArrangementEdit,
    pattern_edit::PatternEdit,
    session::{Edit, Session},
};
use serde_json::{Value, json};
use std::time::Instant as Now;

struct Rig {
    f: Fixture,
    session: Arc<Mutex<Session>>,
    state: PlacementState,
}

impl Rig {
    fn new() -> Self {
        let (controller, _processor) = engine(EngineConfig {
            sample_rate: 48000.0,
        });
        let session = Arc::new(Mutex::new(Session::new(Arc::new(Mutex::new(controller)))));
        Self {
            f: Fixture::new(),
            state: PlacementState::new(session.clone()),
            session,
        }
    }

    fn args(&self, destination: Value) -> Value {
        let source = self.f.source;
        json!({
            "root":source.root,
            "revision":source.revision.to_string(),
            "id":format!("{:032x}",u128::from_be_bytes(source.id.0)),
            "generation":0,
            "destination":destination,
        })
    }

    fn prepare(&self, request: Value) -> Result<u32, PlacementFailure> {
        block_on(
            self.state
                .prepare(&self.f.library, serde_json::from_value(request).unwrap()),
        )
    }

    fn commit(&self, ticket: u32) -> Result<PlacementReply, PlacementFailure> {
        self.state.commit(&self.f.library, ticket, |_, _| {
            panic!("unexpected note notification")
        })
    }

    fn track(&self) -> u32 {
        lock(&self.session)
            .edit_arrangement(
                0,
                0,
                vec![ArrangementEdit::CreateTrack {
                    name: "Target".into(),
                    color: 0,
                }],
                Now::now(),
            )
            .unwrap()
            .created_ids[0]
    }
}

#[test]
fn the_window_cannot_supply_a_path_name_or_another_destination() {
    let r = Rig::new();
    let mut args = r.args(json!({"kind":"append"}));
    for field in ["path", "name", "ticket"] {
        args[field] = json!("foreign");
        assert!(serde_json::from_value::<PlacementRequest>(args.clone()).is_err());
        args.as_object_mut().unwrap().remove(field);
    }
    for destination in [
        json!({"kind":"append","path":"foreign.wav"}),
        json!({"kind":"clip","track":1,"startTick":0,"name":"other"}),
        json!({"kind":"hit","pattern":0,"step":1,"track":2}),
    ] {
        assert!(serde_json::from_value::<PlacementRequest>(r.args(destination)).is_err());
    }
    args["id"] = json!("../other.wav");
    assert_eq!(
        r.prepare(args),
        Err(PlacementFailure::Library {
            reason: Error::InvalidId
        })
    );
    assert!(lock(&r.session).history_head(true).is_none());
}

#[test]
fn the_ticket_binds_one_step_and_notifies_only_after_unlock() {
    let r = Rig::new();
    let args = r.args(json!({"kind":"hit","pattern":0,"step":3}));
    let ticket = r.prepare(args.clone()).unwrap();
    assert_eq!(
        r.prepare(args),
        Err(PlacementFailure::Library {
            reason: Error::Busy
        })
    );
    assert!(matches!(
        r.commit(ticket + 1),
        Err(PlacementFailure::InvalidTicket)
    ));
    fs::remove_file(&r.f.path).unwrap();
    let mut called = false;
    let reply = r
        .state
        .commit(&r.f.library, ticket, |before, after| {
            assert_eq!(after, before + 1);
            assert!(r.session.try_lock().is_ok());
            assert!(r.f.library.0.state.try_lock().is_ok());
            called = true;
        })
        .unwrap();
    assert!(called);
    let response = serde_json::to_value(reply).unwrap();
    let session = lock(&r.session);
    let id = session.project().channels[0].id;
    assert_eq!(
        response["undo"]["token"],
        session.history_head(true).unwrap().token
    );
    assert_eq!(response["pattern"]["id"], 0);
    assert_eq!(response["view"]["channels"][0]["id"], id);
    assert_eq!(
        session.current_pattern().notes[0].tick,
        3 * grooviq_engine::STEP_TICKS
    );
    drop(session);
    assert!(matches!(
        r.commit(ticket),
        Err(PlacementFailure::InvalidTicket)
    ));
    assert_eq!(lock(&r.session).history_usage().0, 1);
}

#[test]
fn an_inactive_target_is_reported_without_selecting_it_or_signalling_current_notes() {
    let r = Rig::new();
    let ticket = r
        .prepare(r.args(json!({"kind":"hit","pattern":0,"step":3})))
        .unwrap();
    let other = {
        let mut session = lock(&r.session);
        let other = session
            .edit_patterns(0, 0, PatternEdit::Create { name: "B".into() }, Now::now())
            .unwrap()
            .patterns[1]
            .id;
        session
            .edit_patterns(0, 1, PatternEdit::Select { pattern: other }, Now::now())
            .unwrap();
        other
    };
    let PlacementReply::Sampler {
        view,
        pattern: Some(target),
        ..
    } = r.commit(ticket).unwrap()
    else {
        panic!()
    };
    assert_eq!(view.pattern.id, other);
    assert_eq!(target.id, 0);
    let session = lock(&r.session);
    assert_eq!(target.name, session.project().patterns[0].name);
    assert_eq!(session.project().patterns[0].notes.len(), 1);
    assert!(session.current_pattern().notes.is_empty());
}

#[test]
fn changed_destinations_and_projects_cannot_publish() {
    let r = Rig::new();
    let args = r.args(json!({"kind":"hit","pattern":0,"step":7}));
    let ticket = r.prepare(args.clone()).unwrap();
    lock(&r.session)
        .apply(Edit::SetPatternLength { steps: 4 }, Now::now())
        .unwrap();
    assert!(matches!(
        r.commit(ticket),
        Err(PlacementFailure::PatternChanged)
    ));
    assert_eq!(r.prepare(args), Err(PlacementFailure::PatternChanged));
    let append = r.args(json!({"kind":"append"}));
    let ticket = r.prepare(append.clone()).unwrap();
    lock(&r.session).new_project().unwrap();
    assert!(matches!(
        r.commit(ticket),
        Err(PlacementFailure::ProjectChanged)
    ));
    assert_eq!(r.prepare(append), Err(PlacementFailure::ProjectChanged));
    let session = lock(&r.session);
    assert!(session.project().channels.is_empty());
    assert_eq!(session.media_budget().used(), 0);
}

#[test]
fn clearing_a_page_or_a_matching_folder_releases_only_the_expected_placement() {
    let r = Rig::new();
    let args = r.args(json!({"kind":"append"}));
    let old = r.prepare(args.clone()).unwrap();
    r.state.clear(None);
    let ready = r.prepare(args.clone()).unwrap();
    r.state.clear(Some(old));
    r.state.forget_folder(r.f.source.root + 1);
    assert!(matches!(
        r.commit(ready),
        Ok(PlacementReply::Sampler { pattern: None, .. })
    ));
    let last = r.prepare(args).unwrap();
    r.state.forget_folder(r.f.source.root);
    assert!(matches!(
        r.commit(last),
        Err(PlacementFailure::InvalidTicket)
    ));
    assert_eq!(lock(&r.session).project().channels.len(), 1);
}

#[test]
fn commit_returns_the_playlist_reply_and_undo_for_the_same_clip() {
    let r = Rig::new();
    let id = r.track();
    let request = r.args(json!({"kind":"clip","track":id,"startTick":960}));
    let ticket = r.prepare(request).unwrap();
    let reply = serde_json::to_value(r.commit(ticket).unwrap()).unwrap();
    let session = lock(&r.session);
    let clip = &session.project().arrangement.clips[0];
    assert_eq!(clip.name, "Bell 04");
    assert_eq!((clip.track, clip.start_tick), (id, 960));
    assert_eq!(reply["arrangement"]["createdIds"][1], clip.id);
    assert_eq!(
        reply["arrangement"]["revision"],
        session.arrangement_version().revision
    );
    assert_eq!(
        reply["undo"]["token"],
        session.history_head(true).unwrap().token
    );
    assert!(session.project().channels.is_empty());
}

#[test]
fn a_deleted_track_invalidates_the_prepared_clip_without_creating_an_asset() {
    let r = Rig::new();
    let track = r.track();
    let args = r.args(json!({"kind":"clip","track":track,"startTick":0}));
    let ticket = r.prepare(args.clone()).unwrap();
    let removal = {
        let mut s = lock(&r.session);
        let stamp = s.arrangement_version();
        s.edit_arrangement(
            stamp.generation,
            stamp.revision,
            vec![ArrangementEdit::DeleteTrack { track }],
            Now::now(),
        )
        .unwrap();
        s.history_head(true)
    };
    assert!(matches!(
        r.commit(ticket),
        Err(PlacementFailure::TrackChanged)
    ));
    assert!(matches!(
        r.commit(ticket),
        Err(PlacementFailure::InvalidTicket)
    ));
    assert_eq!(r.prepare(args), Err(PlacementFailure::TrackChanged));
    let s = lock(&r.session);
    assert_eq!(s.history_head(true), removal);
    assert!(s.project().arrangement.audio_assets.is_empty());
    assert_eq!(s.media_budget().used(), 0);
}

#[test]
fn a_rescan_after_preparation_consumes_the_ticket_but_never_publishes_it() {
    let r = Rig::new();
    let args = r.args(json!({"kind":"append"}));
    let ticket = r.prepare(args.clone()).unwrap();
    r.f.library.refresh(r.f.source.root).unwrap();
    until(|| r.f.library.folders()[0].revision != r.f.source.revision);
    assert!(matches!(
        r.commit(ticket),
        Err(PlacementFailure::Library {
            reason: Error::StalePage
        })
    ));
    assert!(matches!(
        r.commit(ticket),
        Err(PlacementFailure::InvalidTicket)
    ));
    assert_eq!(
        r.prepare(args),
        Err(PlacementFailure::Library {
            reason: Error::StalePage
        })
    );
    let s = lock(&r.session);
    assert!(s.history_head(true).is_none());
    assert_eq!(s.media_budget().used(), 0);
}
