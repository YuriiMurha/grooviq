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
        Self::with_controller(Arc::new(Mutex::new(controller)))
    }

    fn with_controller(controller: Arc<Mutex<grooviq_engine::Controller>>) -> Self {
        let session = Arc::new(Mutex::new(Session::new(controller)));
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
        let mut session = lock(&self.session);
        let stamp = session.arrangement_version();
        session
            .edit_arrangement(
                stamp.generation,
                stamp.revision,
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
fn shortened_patterns_refuse_at_commit_and_before_a_new_read() {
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

#[test]
fn replacing_a_project_releases_the_old_ticket_before_another_prepare() {
    use grooviq_engine::{AudioOutput, OutputChoice, null_backend};
    let (controller, processor) = engine(EngineConfig {
        sample_rate: 48000.0,
    });
    let controller = Arc::new(Mutex::new(controller));
    let r = Rig::with_controller(controller.clone());
    let output = AudioOutput::start(
        null_backend(),
        controller,
        processor,
        OutputChoice::SystemDefault,
        false,
        Box::new(|_| {}),
    );
    let mut args = r.args(json!({"kind":"append"}));
    let old = r.prepare(args.clone()).unwrap();
    let exit = crate::exit::ExitState::default();
    let refused = crate::project_cmds::replace_session(
        &mut lock(&r.session),
        &output,
        &r.state,
        &exit,
        |_| Err::<(), _>("refused".into()),
    );
    assert!(refused.is_err());
    assert_eq!(
        r.prepare(args.clone()),
        Err(PlacementFailure::Library {
            reason: Error::Busy
        })
    );
    let (view, _, _) = crate::project_cmds::replace_session(
        &mut lock(&r.session),
        &output,
        &r.state,
        &exit,
        |session| session.new_project().map_err(|e| e.to_string()),
    )
    .unwrap();
    assert_eq!(
        r.prepare(args.clone()),
        Err(PlacementFailure::ProjectChanged)
    );
    args["generation"] = json!(view.generation);
    let next = r.prepare(args).unwrap();
    assert!(matches!(
        r.commit(old),
        Err(PlacementFailure::InvalidTicket)
    ));
    assert!(matches!(r.commit(next), Ok(PlacementReply::Sampler { .. })));
    assert_eq!(lock(&r.session).project().channels.len(), 1);
}

fn load_rack(r: &Rig, count: usize, notes: u32) {
    use grooviq_project::{Loaded, Note, Project};
    let mut project = Project::new();
    for id in 1..=count as u32 {
        project.channels.push(
            serde_json::from_value(json!({
                "id": id, "name": format!("Row {id}"), "color": 0, "instrument": "synth"
            }))
            .unwrap(),
        );
    }
    project.next_id = count as u32 + 1;
    project.patterns[0].notes = (1..=notes)
        .map(|id| Note {
            id,
            channel: 1,
            key: 60,
            tick: 0,
            length: grooviq_engine::STEP_TICKS,
            velocity: 0.8,
            slide: false,
        })
        .collect();
    project.patterns[0].next_note_id = notes + 1;
    let loaded = Loaded {
        project,
        samples: Default::default(),
        warnings: vec![],
    };
    lock(&r.session)
        .open(Path::new("generated.grooviq"), loaded, Default::default())
        .unwrap();
}

#[test]
fn a_rack_that_fills_during_preparation_refuses_commit_and_skips_later_reads() {
    use grooviq_engine::MAX_CHANNELS;
    let r = Rig::new();
    load_rack(&r, MAX_CHANNELS - 1, 0);
    let mut args = r.args(json!({"kind":"append"}));
    args["generation"] = json!(lock(&r.session).generation());
    let ticket = r.prepare(args.clone()).unwrap();
    lock(&r.session)
        .add_synth_channel("Init", Now::now())
        .unwrap();
    let head = lock(&r.session).history_head(true);
    assert!(matches!(r.commit(ticket), Err(PlacementFailure::RackFull)));
    assert_eq!(lock(&r.session).history_head(true), head);
    let mut clip = args.clone();
    clip["destination"] = json!({"kind":"clip","track":r.track(),"startTick":0});
    let ready = r.prepare(clip).unwrap();
    r.state.clear(Some(ready));
    let head = lock(&r.session).history_head(true);
    fs::remove_file(&r.f.path).unwrap();
    assert_eq!(r.prepare(args.clone()), Err(PlacementFailure::RackFull));
    args["destination"] = json!({"kind":"hit","pattern":0,"step":1});
    assert_eq!(r.prepare(args), Err(PlacementFailure::RackFull));
    assert_eq!(lock(&r.session).history_head(true), head);
}

#[test]
fn a_full_pattern_refuses_commit_without_adding_a_channel() {
    let r = Rig::new();
    load_rack(&r, 1, grooviq_project::MAX_NOTES_PER_PATTERN as u32);
    let mut args = r.args(json!({"kind":"hit","pattern":0,"step":3}));
    args["generation"] = json!(lock(&r.session).generation());
    let ticket = r.prepare(args).unwrap();
    assert!(matches!(
        r.commit(ticket),
        Err(PlacementFailure::PatternFull)
    ));
    let s = lock(&r.session);
    assert_eq!(s.project().channels.len(), 1);
    assert!(s.history_head(true).is_none());
}

#[test]
fn deleting_the_target_pattern_after_preparation_refuses_commit() {
    let r = Rig::new();
    let pattern = lock(&r.session)
        .edit_patterns(
            0,
            0,
            PatternEdit::Create {
                name: "Extra".into(),
            },
            Now::now(),
        )
        .unwrap()
        .patterns[1]
        .id;
    let ticket = r
        .prepare(r.args(json!({"kind":"hit","pattern":pattern,"step":1})))
        .unwrap();
    lock(&r.session)
        .edit_patterns(0, 1, PatternEdit::Delete { pattern }, Now::now())
        .unwrap();
    assert!(matches!(
        r.commit(ticket),
        Err(PlacementFailure::PatternChanged)
    ));
    assert!(lock(&r.session).project().channels.is_empty());
}

#[test]
fn an_expired_preparation_has_a_distinct_commit_refusal() {
    let r = Rig::new();
    let ticket = r.prepare(r.args(json!({"kind":"append"}))).unwrap();
    {
        let mut state = lock(&r.state.preparations().state);
        let entry = state.active.as_mut().unwrap();
        entry.ready.as_mut().unwrap().expires = Instant::now();
    }
    assert!(matches!(r.commit(ticket), Err(PlacementFailure::Expired)));
    assert!(lock(&r.session).history_head(true).is_none());
}

fn swap_request(r: &Rig, channel: u32) -> Value {
    let s = lock(&r.session);
    let view = s.view();
    let row = view.channels.iter().find(|row| row.id == channel).unwrap();
    let mut args = r.args(json!({"kind":"swap","channel":channel,
        "sampleRevision":row.sample_revision.as_deref().unwrap_or_default(),"confirmed":0}));
    args["generation"] = json!(s.generation());
    args
}

fn append_bell(r: &Rig) -> u32 {
    let mut args = r.args(json!({"kind":"append"}));
    args["generation"] = json!(lock(&r.session).generation());
    let PlacementReply::Sampler { view, .. } = r.commit(r.prepare(args).unwrap()).unwrap() else {
        panic!()
    };
    view.channels.last().unwrap().id
}

#[test]
fn same_name_swap_in_a_full_rack_invalidates_both_old_tickets_and_old_plates() {
    let r = Rig::new();
    load_rack(&r, grooviq_engine::MAX_CHANNELS - 1, 0);
    let id = append_bell(&r);
    assert_eq!(
        r.prepare(swap_request(&r, 1)),
        Err(PlacementFailure::SamplerChanged)
    );
    let args = swap_request(&r, id);
    let old = lock(&r.session).sample(id).unwrap();
    let ticket = r.prepare(args.clone()).unwrap();
    let PlacementReply::Sampler {
        view,
        pattern: None,
        undo: Some(_),
    } = r.commit(ticket).unwrap()
    else {
        panic!()
    };
    assert_eq!(view.channels.len(), grooviq_engine::MAX_CHANNELS);
    assert_eq!(view.channels.last().unwrap().id, id);
    assert_eq!(
        lock(&r.session).project().channels.last().unwrap().sample,
        Some(grooviq_project::SampleRef {
            path: "Bell 04.WaV".into(),
            file: None
        })
    );
    assert!(!Arc::ptr_eq(&old, &lock(&r.session).sample(id).unwrap()));
    assert_eq!(r.prepare(args), Err(PlacementFailure::SamplerChanged));
    let ticket = r.prepare(swap_request(&r, id)).unwrap();
    let head = {
        let mut s = lock(&r.session);
        let (g, rev) = s.mixer_stamp();
        s.step_project_history(g, rev, true, Now::now()).unwrap();
        assert!(Arc::ptr_eq(&old, &s.sample(id).unwrap()));
        s.history_head(false)
    };
    assert!(matches!(
        r.commit(ticket),
        Err(PlacementFailure::SamplerChanged)
    ));
    assert_eq!(lock(&r.session).history_head(false), head);
}

#[test]
fn a_preview_does_not_retarget_a_swap_and_a_concurrent_load_cannot_overwrite_it() {
    let (controller, mut processor) = engine(EngineConfig {
        sample_rate: 48000.0,
    });
    let r = Rig::with_controller(Arc::new(Mutex::new(controller)));
    let id = append_bell(&r);
    let args = swap_request(&r, id);
    let ticket = r.prepare(args).unwrap();
    let press = lock(&r.session).preview_on(id).unwrap();
    let mut out = [0.; 128];
    processor.process(&mut out, 2);
    assert!(out.iter().any(|v| *v != 0.));
    let prior = lock(&r.session).sampler_stamp(id).unwrap();
    r.commit(ticket).unwrap();
    let mut s = lock(&r.session);
    s.preview_off(id, press).unwrap();
    let sample = s.sample(id).unwrap();
    let bytes = Arc::new(wav(-12345));
    let pcm = grooviq_engine::decode_sample(&bytes, Some("wav"), 600.).unwrap();
    let file = SampleFile {
        name: "another.wav".into(),
        bytes,
    };
    assert!(
        s.set_channel_sample_checked(
            &prior,
            Path::new("another.wav"),
            file,
            Arc::new(pcm),
            Now::now()
        )
        .is_err()
    );
    assert!(Arc::ptr_eq(&sample, &s.sample(id).unwrap()));
}

#[test]
fn only_the_previewed_slice_note_count_can_authorize_a_swap() {
    use grooviq_project::{
        sampler_edit::Playback,
        session::{SamplerChange, SamplerDecision},
    };
    let r = Rig::new();
    let id = append_bell(&r);
    let step = |at| Edit::ToggleStep {
        channel: id,
        step: at,
    };
    {
        let mut s = lock(&r.session);
        s.apply(step(0), Now::now()).unwrap();
        let plan = s
            .plan_sampler_edit(
                &s.sampler_stamp(id).unwrap(),
                SamplerChange::Recut {
                    starts: vec![0, 128],
                    mode: Some(Playback::Slices),
                },
            )
            .unwrap();
        s.apply_sampler_edit(plan, SamplerDecision::Confirm, Now::now())
            .unwrap();
    }
    let mut args = swap_request(&r, id);
    let head = lock(&r.session).history_head(true);
    assert_eq!(
        r.prepare(args.clone()),
        Err(PlacementFailure::ConfirmSwap { notes: 1 })
    );
    assert_eq!(lock(&r.session).history_head(true), head);
    args["destination"]["confirmed"] = json!(1);
    let ticket = r.prepare(args.clone()).unwrap();
    lock(&r.session).apply(step(1), Now::now()).unwrap();
    assert!(matches!(
        r.commit(ticket),
        Err(PlacementFailure::SamplerChanged)
    ));
    assert_eq!(
        r.prepare(args.clone()),
        Err(PlacementFailure::SamplerChanged)
    );
    args["destination"]["confirmed"] = json!(2);
    r.commit(r.prepare(args).unwrap()).unwrap();
    let mut s = lock(&r.session);
    assert!(s.project().channels[0].sampler_edit.is_none());
    let (g, rev) = s.mixer_stamp();
    s.step_project_history(g, rev, true, Now::now()).unwrap();
    assert!(s.project().channels[0].sampler_edit.is_some());
    assert_eq!(s.project().patterns[0].notes.len(), 2);
}

#[test]
fn starter_hits_swaps_and_clips_travel_in_the_saved_project_without_the_pack() {
    let r = Rig::new();
    let pack = r.f.root.join("starter-sounds");
    fs::create_dir(&pack).unwrap();
    let original = wav(-8192);
    fs::write(pack.join("Kick.wav"), &original).unwrap();
    fs::write(
        pack.join("manifest.txt"),
        "Grooviq starter sounds v1\n7\nKick.wav\n",
    )
    .unwrap();
    r.f.library.install_starter(&r.f.root).unwrap();
    let library = &r.f.library;
    let id = library.search(0, 7, "kick", None, 0).unwrap().hits[0].id;
    let prepare = |mut args: Value| {
        args["root"] = json!(0);
        args["revision"] = json!("7");
        args["id"] = json!(format!("{:032x}", u128::from_be_bytes(id.0)));
        r.prepare(args).unwrap()
    };
    let other = append_bell(&r);
    let added = r
        .state
        .commit(
            library,
            prepare(r.args(json!({"kind":"hit","pattern":0,"step":4}))),
            |_, _| {},
        )
        .unwrap();
    let PlacementReply::Sampler { view, .. } = added else {
        panic!()
    };
    let kick = view.channels.last().unwrap().id;
    r.commit(prepare(swap_request(&r, other))).unwrap();
    let track = r.track();
    r.commit(prepare(
        r.args(json!({"kind":"clip","track":track,"startTick":0})),
    ))
    .unwrap();
    let path = r.f.root.parent().unwrap().join("song.grooviq");
    lock(&r.session)
        .save(Some(&path), path.parent().unwrap())
        .unwrap();
    fs::remove_dir_all(&pack).unwrap();
    let loaded = grooviq_project::load(&path).unwrap();
    let asset = loaded.project.arrangement.audio_assets[0].id;
    for id in [other, kick, asset] {
        assert_eq!(*loaded.samples[&id].bytes, original);
    }
    assert_eq!(loaded.project.patterns[0].notes[0].channel, kick);
    let decoded = grooviq_project::decode_samples(&loaded);
    let mut s = lock(&r.session);
    s.open(&path, loaded, decoded).unwrap();
    assert_eq!(s.sample(kick).unwrap().l[0], -0.25);
    assert_eq!(s.sample(other).unwrap().l[0], -0.25);
}
