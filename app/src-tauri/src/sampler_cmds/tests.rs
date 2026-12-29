use super::*;
use grooviq_engine::{
    AudioSlot, Command, EngineConfig, OutputBackend, OutputChoice, OutputInfo, OutputKind, engine,
};
use grooviq_project::{
    sampler_edit::{Playback, Provenance},
    session::Edit,
};
use serde_json::{from_value, json, to_value};
use std::path::Path;

struct Device(Arc<Mutex<Option<Arc<AudioSlot>>>>);
impl OutputBackend for Device {
    fn outputs(&self) -> Vec<OutputInfo> {
        vec![OutputInfo {
            id: "test".into(),
            name: "Test".into(),
            kind: OutputKind::Headphones,
            is_default: true,
            sample_rate: 48000,
        }]
    }
    fn open(&mut self, info: &OutputInfo, slot: Arc<AudioSlot>) -> Result<u32, String> {
        *lock(&self.0) = Some(slot);
        Ok(info.sample_rate)
    }
    fn close(&mut self) {
        *lock(&self.0) = None;
    }
}

#[path = "../../../../project/tests/common/sampler.rs"]
mod sampler;
use sampler::{NAME, sample};

struct Rig {
    api: SamplerState,
    slot: Arc<AudioSlot>,
    channel: u32,
}
impl Rig {
    fn new() -> Self {
        let (c, p) = engine(EngineConfig {
            sample_rate: 48000.,
        });
        let c = Arc::new(Mutex::new(c));
        let session = Arc::new(Mutex::new(Session::new(c.clone())));
        let slot = Arc::new(Mutex::new(None));
        let out = AudioOutput::start(
            Box::new(Device(slot.clone())),
            c.clone(),
            p,
            OutputChoice::SystemDefault,
            false,
            Box::new(|_| {}),
        );
        let (file, pcm) = sample(8000);
        let channel = lock(&session)
            .add_channel(Path::new(NAME), file, pcm, Instant::now())
            .unwrap()
            .channels[0]
            .id;
        let slot = lock(&slot).clone().unwrap();
        slot.process(&mut [0.; 4096], 2);
        let api = SamplerState::new(session, c, Arc::new(out));
        Self { api, slot, channel }
    }
    fn generation(&self) -> u64 {
        lock(&self.api.session).generation()
    }
    fn target(&self) -> SamplerTarget {
        SamplerTarget {
            channel: self.channel,
            stamp: lock(&self.api.session)
                .sampler_trim_view(self.channel)
                .unwrap()
                .stamp,
        }
    }
    fn request(&self, request: SamplerRequest) -> SamplerReply {
        self.api
            .command(self.api.page.load(Ordering::Acquire), request, |_, _| {})
    }
    fn plan(&self, action: SamplerAction) -> String {
        match self
            .request(SamplerRequest::Plan {
                target: self.target(),
                action,
            })
            .result
        {
            SamplerResult::Planned { ticket, .. } => ticket,
            other => panic!("{other:?}"),
        }
    }
    fn apply(&self, ticket: String, decision: SamplerChoice) -> SamplerResult {
        self.request(SamplerRequest::Apply {
            target: self.target(),
            ticket,
            decision,
        })
        .result
    }
    fn analyse(&self) -> (SamplerTarget, String, Snapshot) {
        let target = self.target();
        let SamplerResult::AnalysisReady { ticket } = self
            .request(SamplerRequest::PrepareAnalysis {
                target: target.clone(),
                one_shot: false,
            })
            .result
        else {
            panic!()
        };
        let s = lock(&self.api.session);
        let snapshot = lock(&self.api.editor)
            .snapshot(&s, &target, &ticket)
            .unwrap();
        (target, ticket, snapshot)
    }
    fn finish(
        &self,
        t: &SamplerTarget,
        id: String,
        snapshot: &Snapshot,
    ) -> Result<SamplerResult, String> {
        let result = snapshot.run(|| false)?;
        let s = lock(&self.api.session);
        lock(&self.api.editor).finish(&s, t, id, snapshot, result)
    }
    fn snapshot(&self) -> impl PartialEq + std::fmt::Debug + use<> {
        let s = lock(&self.api.session);
        (
            s.project().clone(),
            s.view(),
            s.history_usage(),
            s.arrangement_version(),
            lock(&self.api.controller).state().clone(),
        )
    }
}

#[test]
fn same_name_replacement_refuses_late_analysis_and_keeps_new_edits() {
    let r = Rig::new();
    let (target, id, snapshot) = r.analyse();
    let (file, pcm) = sample(-4000);
    {
        let mut s = lock(&r.api.session);
        let stamp = s.sampler_stamp(r.channel).unwrap();
        s.set_channel_sample_checked(&stamp, Path::new(NAME), file, pcm, Instant::now())
            .unwrap();
    }
    let edit = r.plan(SamplerAction::Level { gain: 0.5 });
    assert!(matches!(
        r.apply(edit, SamplerChoice::Apply),
        SamplerResult::Applied { .. }
    ));
    let before = r.snapshot();
    assert!(r.finish(&target, id.clone(), &snapshot).is_err());
    let refused = r.request(SamplerRequest::Plan {
        target: r.target(),
        action: SamplerAction::Accept {
            ticket: id,
            proposal: SamplerProposal::Tempo,
        },
    });
    assert!(matches!(refused.result, SamplerResult::Refused { .. }));
    assert!(refused.state.unwrap().recipe.is_some());
    assert_eq!(r.snapshot(), before);
}

#[test]
fn only_an_explicit_acceptance_can_commit_a_native_proposal() {
    let r = Rig::new();
    let steps = lock(&r.api.session).history_usage().0;
    let before = r.snapshot();
    let (target, id, snapshot) = r.analyse();
    let result = r.finish(&target, id.clone(), &snapshot).unwrap();
    let public = to_value(result).unwrap();
    assert_eq!(public["suggestions"]["tempo"]["bpm"], 120.);
    assert_eq!(r.snapshot(), before);
    let plan = r.plan(SamplerAction::Accept {
        ticket: id,
        proposal: SamplerProposal::Tempo,
    });
    assert_eq!(r.snapshot(), before);
    assert!(matches!(
        r.apply(plan.clone(), SamplerChoice::Apply),
        SamplerResult::Applied { .. }
    ));
    assert!(matches!(
        r.apply(plan, SamplerChoice::Confirm),
        SamplerResult::Refused { .. }
    ));
    let s = lock(&r.api.session);
    let tempo = s.project().channels[0]
        .recipe()
        .unwrap()
        .tempo
        .as_ref()
        .unwrap();
    assert_eq!(
        (tempo.value, tempo.provenance),
        (120., Provenance::Filename)
    );
    assert_eq!(s.history_usage().0, steps + 1);
}

#[test]
fn superseded_cancelled_or_retimed_jobs_cannot_win() {
    let r = Rig::new();
    let (target, first, old) = r.analyse();
    let (_, second, new) = r.analyse();
    assert!(r.finish(&target, first.clone(), &old).is_err());
    r.request(SamplerRequest::CancelAnalysis {
        target: target.clone(),
        ticket: first,
    });
    r.finish(&target, second.clone(), &new).unwrap();
    let plan = r.plan(SamplerAction::Accept {
        ticket: second.clone(),
        proposal: SamplerProposal::Tempo,
    });
    r.request(SamplerRequest::CancelAnalysis {
        target: target.clone(),
        ticket: second,
    });
    assert!(matches!(
        r.apply(plan, SamplerChoice::Apply),
        SamplerResult::Refused { .. }
    ));
    let (_, id, snapshot) = r.analyse();
    lock(&r.api.session)
        .apply(Edit::SetTempo { bpm: 77. }, Instant::now())
        .unwrap();
    let before = r.snapshot();
    assert!(r.finish(&target, id, &snapshot).is_err());
    assert_eq!(r.snapshot(), before);
}

#[test]
fn a_plan_cannot_be_substituted_and_refusing_confirmation_keeps_the_pattern() {
    let r = Rig::new();
    lock(&r.api.session)
        .apply(
            Edit::ToggleStep {
                channel: r.channel,
                step: 1,
            },
            Instant::now(),
        )
        .unwrap();
    let before = r.snapshot();
    let first = r.plan(SamplerAction::Level { gain: 2. });
    let cut = r.plan(SamplerAction::Recut {
        starts: vec![0, 12000],
    });
    for (id, choice) in [
        (first, SamplerChoice::Confirm),
        (cut.clone(), SamplerChoice::Apply),
    ] {
        assert!(matches!(r.apply(id, choice), SamplerResult::Refused { .. }));
        assert_eq!(r.snapshot(), before);
    }
    assert!(matches!(
        r.apply(cut, SamplerChoice::Confirm),
        SamplerResult::Applied { .. }
    ));
    let view = r
        .request(SamplerRequest::View {
            channel: r.channel,
            generation: r.generation(),
        })
        .state
        .unwrap();
    let plan = r.request(SamplerRequest::PlanWrite {
        target: r.target(),
        revision: view.revision,
        mode: SamplerWriteMode::Steps,
    });
    let SamplerResult::WritePlanned {
        ticket,
        confirmation: Some(_),
        replaced_notes: 1,
        new_channels: 2,
        ..
    } = plan.result
    else {
        panic!("{plan:?}")
    };
    let steps = lock(&r.api.session).history_usage().0;
    let before = r.snapshot();
    assert!(matches!(
        r.apply(ticket.clone(), SamplerChoice::Confirm),
        SamplerResult::Refused { .. }
    ));
    let write = |decision| {
        r.request(SamplerRequest::Write {
            target: r.target(),
            ticket: ticket.clone(),
            decision,
        })
        .result
    };
    assert!(matches!(
        write(SamplerChoice::Apply),
        SamplerResult::Refused { .. }
    ));
    assert_eq!(r.snapshot(), before);
    assert!(matches!(
        write(SamplerChoice::Confirm),
        SamplerResult::Applied { .. }
    ));
    let s = lock(&r.api.session);
    assert_eq!(s.history_usage().0, steps + 1);
    assert_eq!(s.project().channels.len(), 3);
    assert!(matches!(
        s.project().channels[1].recipe().unwrap().mode,
        Playback::One(_)
    ));
}

#[test]
fn note_write_matches_the_browser_fixture() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/sampler-replay.json"
    ))
    .unwrap();
    let expected = &fixture["write"];
    let r = Rig::new();
    let cut = r.plan(SamplerAction::Recut {
        starts: vec![0, 12000],
    });
    assert!(matches!(
        r.apply(cut, SamplerChoice::Apply),
        SamplerResult::Applied { .. }
    ));
    let revision = lock(&r.api.session)
        .arrangement_version()
        .revision
        .to_string();
    let plan = r
        .request(SamplerRequest::PlanWrite {
            target: r.target(),
            revision,
            mode: SamplerWriteMode::Notes,
        })
        .result;
    let counts = to_value(&plan).unwrap();
    for field in [
        "addedNotes",
        "replacedNotes",
        "newChannels",
        "existingChannels",
        "confirmation",
    ] {
        assert_eq!(counts[field], expected[field], "{field}");
    }
    let SamplerResult::WritePlanned { ticket, .. } = plan else {
        panic!()
    };
    let written = r.request(SamplerRequest::Write {
        target: r.target(),
        ticket,
        decision: SamplerChoice::Apply,
    });
    let SamplerResult::Applied { view } = written.result else {
        panic!()
    };
    assert_eq!(*view, lock(&r.api.session).view());
    let pattern = lock(&r.api.session).current_pattern();
    let notes: Vec<_> = pattern
        .notes
        .iter()
        .map(|n| {
            json!({
                "channel": n.channel, "key": n.key, "tick": n.tick, "length": n.length,
                "velocity": f64::from(n.velocity), "slide": n.slide,
            })
        })
        .collect();
    let mut expected = expected["notes"].clone();
    for note in expected.as_array_mut().unwrap() {
        note["velocity"] = json!(note["velocity"].as_f64().unwrap() as f32);
    }
    assert_eq!(json!(notes), expected);
}

#[test]
fn fresh_steps_need_no_confirmation_but_a_second_set_requires_a_decision() {
    let r = Rig::new();
    let cut = r.plan(SamplerAction::Recut {
        starts: vec![0, 12000],
    });
    assert!(matches!(
        r.apply(cut, SamplerChoice::Apply),
        SamplerResult::Applied { .. }
    ));
    let plan = || {
        let revision = lock(&r.api.session)
            .arrangement_version()
            .revision
            .to_string();
        r.request(SamplerRequest::PlanWrite {
            target: r.target(),
            revision,
            mode: SamplerWriteMode::Steps,
        })
        .result
    };
    let write = |ticket, decision| {
        r.request(SamplerRequest::Write {
            target: r.target(),
            ticket,
            decision,
        })
        .result
    };
    let SamplerResult::WritePlanned {
        ticket,
        confirmation: None,
        replaced_notes: 0,
        existing_channels: 0,
        ..
    } = plan()
    else {
        panic!("unexpected confirmation for a clean pattern")
    };
    assert!(matches!(
        write(ticket, SamplerChoice::Apply),
        SamplerResult::Applied { .. }
    ));
    let before = r.snapshot();
    let SamplerResult::WritePlanned {
        ticket,
        confirmation: Some(_),
        replaced_notes: 0,
        existing_channels: 2,
        ..
    } = plan()
    else {
        panic!("existing One channels must be reported")
    };
    assert!(matches!(
        write(ticket.clone(), SamplerChoice::Apply),
        SamplerResult::Refused { .. }
    ));
    assert!(matches!(
        write(ticket.clone(), SamplerChoice::Discard),
        SamplerResult::Current
    ));
    assert!(matches!(
        write(ticket, SamplerChoice::Confirm),
        SamplerResult::Refused { .. }
    ));
    assert_eq!(before, r.snapshot());
}

#[test]
fn stalled_output_release_is_token_scoped_and_never_uses_the_note_queue() {
    let r = Rig::new();
    let start = || {
        let SamplerResult::Preview { token, .. } = r
            .request(SamplerRequest::Preview {
                target: r.target(),
                sound: SamplerAudition::Original,
                repeat: true,
            })
            .result
        else {
            panic!()
        };
        token
    };
    let stop = |token| r.request(SamplerRequest::Stop { token });
    let old = start();
    let current = start();
    stop(old);
    let mut out = [0.; 128];
    r.slot.process(&mut out, 2);
    assert!(out.iter().any(|&x| x != 0.));
    while lock(&r.api.controller)
        .send(Command::SetTempo { bpm: 120. })
        .is_ok()
    {}
    stop(current);
    for _ in 0..5 {
        r.slot.process(&mut out, 2);
    }
    assert_eq!(out, [0.; 128]);
}

#[test]
fn malformed_or_incomplete_requests_cannot_create_edits() {
    let r = Rig::new();
    let target = r.target();
    let before = r.snapshot();
    for invalid in [
        json!({"kind":"write","target":target,"ticket":"1"}),
        json!({"kind":"plan","target":target,"action":{"kind":"level"}}),
        json!({"kind":"plan","target":target,"action":{"kind":"trim","start":0}}),
        json!({"kind":"plan","target":target,"action":{"kind":"tempo","bpm":96,"provenance":"filename"}}),
        json!({"kind":"preview","target":target,"sound":{"kind":"original"}}),
        json!({"kind":"view","channel":-1,"generation":0}),
        json!({"kind":"view","channel":1}),
    ] {
        assert!(from_value::<SamplerRequest>(invalid).is_err());
    }
    for id in ["-1", "00", "1.5", "18446744073709551616", "999"] {
        let req = from_value(
            json!({"kind":"plan","target":target,"action":{"kind":"moveCut","slice":id,"frame":1}}),
        )
        .unwrap();
        assert!(matches!(
            r.request(req).result,
            SamplerResult::Refused { .. }
        ));
    }
    let missing = r.request(SamplerRequest::View {
        channel: 99,
        generation: r.generation(),
    });
    assert!(missing.state.is_none());
    assert!(matches!(missing.result, SamplerResult::Refused { .. }));
    assert_eq!(r.snapshot(), before);
}

#[test]
fn same_name_relink_preserves_an_accepted_edit_and_expires_the_old_snapshot() {
    let r = Rig::new();
    let plan = r.plan(SamplerAction::Level { gain: 0.5 });
    assert!(matches!(
        r.apply(plan, SamplerChoice::Apply),
        SamplerResult::Applied { .. }
    ));
    let (target, id, snapshot) = r.analyse();
    let (file, pcm) = sample(8000);
    {
        let mut s = lock(&r.api.session);
        let stamp = s.sampler_stamp(r.channel).unwrap();
        s.set_channel_sample_checked(
            &stamp,
            Path::new("relocated").join(NAME).as_path(),
            file,
            pcm,
            Instant::now(),
        )
        .unwrap();
        assert_eq!(s.project().channels[0].recipe().unwrap().level, 0.5);
    }
    assert_ne!(target, r.target());
    let before = r.snapshot();
    assert!(r.finish(&target, id, &snapshot).is_err());
    assert_eq!(r.snapshot(), before);
}

#[test]
fn view_is_scoped_and_peaks_are_bounded() {
    let r = Rig::new();
    let stale = r.request(SamplerRequest::View {
        channel: r.channel,
        generation: r.generation() + 1,
    });
    assert!(matches!(stale.result, SamplerResult::Refused { .. }));
    assert!(stale.state.is_none());
    let peaks = |start, end, bins| {
        r.request(SamplerRequest::Peaks {
            target: r.target(),
            start,
            end,
            bins,
        })
        .result
    };
    let SamplerResult::Peaks { pairs } = peaks(0, 24000, 4096) else {
        panic!()
    };
    assert_eq!(pairs.len(), 4096);
    let SamplerResult::Peaks { pairs } = peaks(1799, 1802, 3) else {
        panic!()
    };
    assert_eq!(pairs[0], [4000. / 32768., 8000. / 32768.]);
    assert_eq!(&pairs[1..], &[[0., 0.]; 2]);
    for (start, end, bins) in [
        (0, 24000, 4097),
        (0, 24001, 1),
        (12, 12, 1),
        (1, 0, 1),
        (0, 1, 0),
        (1, 2, 2),
    ] {
        assert!(matches!(
            peaks(start, end, bins),
            SamplerResult::Refused { .. }
        ));
    }
}

#[test]
fn offline_scan_stops_when_its_owner_is_gone() {
    for action in 0..4 {
        let r = Rig::new();
        let (target, ticket, snapshot) = r.analyse();
        assert!(r.api.scan(&snapshot, &target, &ticket).is_ok());
        {
            let mut session = lock(&r.api.session);
            match action {
                0 => {
                    session
                        .apply(Edit::RemoveChannel { channel: r.channel }, Instant::now())
                        .unwrap();
                }
                1 => {
                    let (file, pcm) = sample(-4000);
                    session
                        .set_channel_sample(r.channel, Path::new(NAME), file, pcm, Instant::now())
                        .unwrap();
                }
                2 => {
                    session.new_project().unwrap();
                }
                _ => r.api.close(),
            }
        }
        // Check the scan itself, independently of the final publication guard.
        assert!(r.api.scan(&snapshot, &target, &ticket).is_err());
    }
}

#[test]
fn cancellation_and_retry_leave_the_accepted_edit_alone() {
    let r = Rig::new();
    let target = r.target();
    let before = r.snapshot();
    let SamplerResult::AnalysisReady { ticket } = r
        .request(SamplerRequest::PrepareAnalysis {
            target: target.clone(),
            one_shot: false,
        })
        .result
    else {
        panic!()
    };
    let run = || {
        r.request(SamplerRequest::Analyse {
            target: target.clone(),
            ticket: ticket.clone(),
        })
    };
    let wave = lock(&r.api.jobs.waveform);
    let analysis = lock(&r.api.jobs.analysis);
    let plan = r.plan(SamplerAction::Level { gain: 0.5 });
    assert!(matches!(
        r.apply(plan, SamplerChoice::Discard),
        SamplerResult::Current
    ));
    assert!(matches!(run().result, SamplerResult::Refused { .. }));
    drop(analysis);
    assert!(matches!(run().result, SamplerResult::Analysed { .. }));
    assert!(matches!(run().result, SamplerResult::Refused { .. }));
    drop(wave);
    r.request(SamplerRequest::CancelAnalysis {
        target: target.clone(),
        ticket: ticket.clone(),
    });
    assert!(matches!(run().result, SamplerResult::Refused { .. }));
    assert_eq!(before, r.snapshot());
}

#[test]
fn page_loss_releases_the_key_and_invalidates_a_queued_start() {
    let r = Rig::new();
    let request = || SamplerRequest::Preview {
        target: r.target(),
        sound: SamplerAudition::OriginalKey { key: 60 },
        repeat: true,
    };
    let page = r.api.page.load(Ordering::Acquire);
    let SamplerResult::Preview { token, .. } = r.request(request()).result else {
        panic!()
    };
    let progress = |token| r.request(SamplerRequest::Progress { token }).result;
    let mut out = [0.; 128];
    r.slot.process(&mut out, 2);
    assert!(matches!(
        progress(token.clone()),
        SamplerResult::Preview {
            position: Some(_),
            ..
        }
    ));
    assert!(matches!(
        progress("999".into()),
        SamplerResult::Preview { position: None, .. }
    ));
    // A late release must not discard the page's ownership of the live key.
    r.request(SamplerRequest::Stop {
        token: "999".into(),
    });
    r.api.close();
    assert!(matches!(
        progress(token),
        SamplerResult::Preview { position: None, .. }
    ));
    assert!(matches!(
        r.api.command(page, request(), |_, _| {}).result,
        SamplerResult::Refused { .. }
    ));
    for _ in 0..5 {
        r.slot.process(&mut out, 2);
    }
    assert_eq!(out, [0.; 128]);
}

#[test]
fn a_token_release_does_not_wait_for_session_access() {
    let r = Rig::new();
    let SamplerResult::Preview { token, .. } = r
        .request(SamplerRequest::Preview {
            target: r.target(),
            sound: SamplerAudition::Original,
            repeat: true,
        })
        .result
    else {
        panic!()
    };
    std::thread::scope(|scope| {
        let session = lock(&r.api.session);
        let (send, receive) = std::sync::mpsc::channel();
        let rig = &r;
        scope.spawn(move || {
            let result = rig.request(SamplerRequest::Stop { token });
            let _ = send.send(result);
        });
        let result = receive.recv_timeout(std::time::Duration::from_secs(2));
        drop(session);
        assert!(matches!(
            result.unwrap().result,
            SamplerResult::Preview { position: None, .. }
        ));
    });
}

fn accepted(ticket: &str, proposal: SamplerProposal) -> SamplerAction {
    SamplerAction::Accept {
        ticket: ticket.into(),
        proposal,
    }
}

#[test]
fn one_analysis_accepts_tempo_cuts_and_key_across_an_undo_but_not_a_stale_edit() {
    let r = Rig::new();
    let (original, ticket, snapshot) = r.analyse();
    r.finish(&original, ticket.clone(), &snapshot).unwrap();
    let accept = |proposal| {
        let plan = r.plan(accepted(&ticket, proposal));
        assert!(matches!(
            r.apply(plan, SamplerChoice::Apply),
            SamplerResult::Applied { .. }
        ));
    };
    accept(SamplerProposal::Tempo);
    assert!(matches!(
        r.request(SamplerRequest::Plan {
            target: original,
            action: accepted(&ticket, SamplerProposal::Cuts),
        })
        .result,
        SamplerResult::Refused { .. }
    ));
    accept(SamplerProposal::Cuts);
    {
        let mut s = lock(&r.api.session);
        let version = s.arrangement_version();
        s.step_project_history(version.generation, version.revision, true, Instant::now())
            .unwrap();
        assert_eq!(
            s.project().channels[0].recipe().unwrap().map.slices().len(),
            1
        );
    }
    accept(SamplerProposal::Cuts);
    accept(SamplerProposal::Key);
    let s = lock(&r.api.session);
    let recipe = s.project().channels[0].recipe().unwrap();
    assert!(recipe.tempo.is_some() && recipe.key.is_some() && recipe.map.slices().len() > 1);
}

#[test]
fn a_level_change_during_analysis_keeps_the_scan_and_returns_the_new_view() {
    let r = Rig::new();
    let (target, ticket, snapshot) = r.analyse();
    let edit = r.plan(SamplerAction::Level { gain: 0.5 });
    assert!(matches!(
        r.apply(edit, SamplerChoice::Apply),
        SamplerResult::Applied { .. }
    ));
    let suggestions = r.api.scan(&snapshot, &target, &ticket).unwrap();
    let result = {
        let s = lock(&r.api.session);
        lock(&r.api.editor).finish(&s, &target, ticket, &snapshot, suggestions)
    };
    let reply = r.api.publish(&target, result);
    assert!(matches!(reply.result, SamplerResult::Analysed { .. }));
    assert_eq!(to_value(reply.state).unwrap()["recipe"]["level"], 0.5);
}

#[test]
fn cuts_outside_a_new_trim_are_refused_without_losing_the_tempo() {
    let r = Rig::new();
    let (target, ticket, snapshot) = r.analyse();
    r.finish(&target, ticket.clone(), &snapshot).unwrap();
    let edit = r.plan(SamplerAction::Trim {
        start: 0,
        end: 1000,
    });
    assert!(matches!(
        r.apply(edit, SamplerChoice::Apply),
        SamplerResult::Applied { .. }
    ));
    let before = r.snapshot();
    let cuts = r.request(SamplerRequest::Plan {
        target: r.target(),
        action: accepted(&ticket, SamplerProposal::Cuts),
    });
    assert!(matches!(cuts.result, SamplerResult::Refused { .. }));
    assert_eq!(before, r.snapshot());
    r.plan(accepted(&ticket, SamplerProposal::Tempo));
}

#[test]
fn finished_suggestions_expire_on_relink_retiming_or_open_even_with_fresh_targets() {
    for action in 0..3 {
        let r = Rig::new();
        let (target, ticket, snapshot) = r.analyse();
        r.finish(&target, ticket.clone(), &snapshot).unwrap();
        {
            let mut s = lock(&r.api.session);
            let (file, pcm) = sample(8000);
            match action {
                0 => {
                    s.set_channel_sample(r.channel, Path::new(NAME), file, pcm, Instant::now())
                        .unwrap();
                }
                1 => {
                    s.apply(Edit::SetTempo { bpm: 91. }, Instant::now())
                        .unwrap();
                }
                _ => {
                    let loaded = grooviq_project::Loaded {
                        project: s.project().clone(),
                        samples: [(r.channel, file)].into(),
                        warnings: vec![],
                    };
                    let decoded = grooviq_project::decode_samples(&loaded);
                    s.open(Path::new("/generated/again.grooviq"), loaded, decoded)
                        .unwrap();
                }
            }
        }
        let before = r.snapshot();
        assert!(matches!(
            r.request(SamplerRequest::Plan {
                target: r.target(),
                action: accepted(&ticket, SamplerProposal::Tempo),
            })
            .result,
            SamplerResult::Refused { .. }
        ));
        assert_eq!(before, r.snapshot());
    }
}

#[test]
fn busy_session_does_not_cancel_a_scan() {
    let r = Rig::new();
    let (target, ticket, snapshot) = r.analyse();
    let _saving = lock(&r.api.session);
    assert!(r.api.scan(&snapshot, &target, &ticket).is_ok());
}

#[test]
fn a_queued_edit_cannot_prepare_analysis_on_the_next_page() {
    let r = Rig::new();
    let page = r.api.page.load(Ordering::Acquire);
    r.api.close();
    let (target, ticket, snapshot) = r.analyse();
    let stale = r.api.command(
        page,
        SamplerRequest::PrepareAnalysis {
            target: target.clone(),
            one_shot: false,
        },
        |_, _| {},
    );
    assert!(matches!(stale.result, SamplerResult::Refused { .. }));
    r.finish(&target, ticket, &snapshot).unwrap();
}

// Run the competing operation at a precise point, without scheduler timing.
#[derive(Default)]
pub(super) struct Gate(Mutex<Option<Box<dyn FnOnce() + Send>>>);

impl Gate {
    fn set(&self, action: impl FnOnce() + Send + 'static) {
        *lock(&self.0) = Some(Box::new(action));
    }
    pub(super) fn run(&self) {
        let action = lock(&self.0).take();
        if let Some(action) = action {
            action();
        }
    }
}

#[test]
fn preview_waiting_for_audition_rechecks_page_under_the_lock() {
    let r = Rig::new();
    let api = r.api.clone();
    r.api.jobs.before_audition.set(move || {
        // Close can revoke this page before it can take the busy editor lock.
        let _current = lock(&api.audition);
        api.page.fetch_add(1, Ordering::Release);
    });
    let reply = r.request(SamplerRequest::Preview {
        target: r.target(),
        sound: SamplerAudition::Original,
        repeat: true,
    });
    assert!(matches!(reply.result, SamplerResult::Refused { .. }));
    assert!(lock(&r.api.audition).is_none());
}

#[test]
fn publication_rejects_stale_peaks_plans_and_relinked_analysis() {
    let r = Rig::new();
    let (target, ticket, snapshot) = r.analyse();
    let analysis = r.finish(&target, ticket, &snapshot);
    let peaks = r.api.peaks(&target, 0, 24000, 1);
    let plan = r
        .api
        .plan(0, target.clone(), SamplerAction::Level { gain: 0.75 });
    let (file, pcm) = sample(8000);
    lock(&r.api.session)
        .set_channel_sample(r.channel, Path::new(NAME), file, pcm, Instant::now())
        .unwrap();
    for result in [peaks, plan, analysis] {
        assert!(result.is_ok());
        let reply = r.api.publish(&target, result);
        assert!(matches!(reply.result, SamplerResult::Refused { .. }));
        assert_eq!(reply.state.unwrap().trim.stamp, r.target().stamp);
    }
}

#[test]
fn repeated_discard_leaves_the_next_plan_alone_and_no_op_has_no_undo() {
    let r = Rig::new();
    let before = r.snapshot();
    let absent = r.request(SamplerRequest::Write {
        target: SamplerTarget {
            channel: 99,
            stamp: "expired".into(),
        },
        ticket: "unknown".into(),
        decision: SamplerChoice::Discard,
    });
    assert!(matches!(absent.result, SamplerResult::Current));
    assert!(absent.state.is_none());
    let unchanged = r.plan(SamplerAction::Original);
    assert!(matches!(
        r.apply(unchanged.clone(), SamplerChoice::Apply),
        SamplerResult::Current
    ));
    let next = r.plan(SamplerAction::Level { gain: 0.25 });
    assert!(matches!(
        r.apply(unchanged, SamplerChoice::Discard),
        SamplerResult::Current
    ));
    assert_eq!(before, r.snapshot());
    let reply = r.apply(next, SamplerChoice::Apply);
    assert_eq!(
        to_value(reply).unwrap()["view"],
        to_value(lock(&r.api.session).view()).unwrap()
    );
}

#[test]
fn navigation_finish_stops_a_late_preview_but_preserves_new_page_work() {
    let r = Rig::new();
    r.api.page_load(PageLoadEvent::Started);
    let page = r.api.page.load(Ordering::Acquire);
    let (target, ticket, snapshot) = r.analyse();
    let plan = r.plan(SamplerAction::Level { gain: 0.75 });
    let SamplerResult::Preview { token, .. } = r
        .request(SamplerRequest::Preview {
            target: target.clone(),
            sound: SamplerAudition::Original,
            repeat: true,
        })
        .result
    else {
        panic!()
    };
    r.slot.process(&mut [0.; 128], 2);
    r.api.page_load(PageLoadEvent::Finished);
    assert_eq!(page, r.api.page.load(Ordering::Acquire));
    assert!(matches!(
        r.request(SamplerRequest::Progress { token }).result,
        SamplerResult::Preview { position: None, .. }
    ));
    r.finish(&target, ticket, &snapshot).unwrap();
    assert!(matches!(
        r.apply(plan, SamplerChoice::Apply),
        SamplerResult::Applied { .. }
    ));
}

#[test]
fn a_new_plan_drops_the_old_confirmation_even_if_planning_fails() {
    let r = Rig::new();
    let old = r.plan(SamplerAction::Level { gain: 0.25 });
    let failed = r.request(SamplerRequest::Plan {
        target: r.target(),
        action: SamplerAction::Level { gain: 0. },
    });
    assert!(matches!(failed.result, SamplerResult::Refused { .. }));
    assert!(matches!(
        r.apply(old, SamplerChoice::Confirm),
        SamplerResult::Refused { .. }
    ));
}

#[test]
fn a_write_plan_supersedes_an_edit_in_flight() {
    let r = Rig::new();
    let cut = r.plan(SamplerAction::Recut {
        starts: vec![0, 12000],
    });
    assert!(matches!(
        r.apply(cut, SamplerChoice::Apply),
        SamplerResult::Applied { .. }
    ));
    let api = r.api.clone();
    let target = r.target();
    let revision = lock(&api.session)
        .arrangement_version()
        .revision
        .to_string();
    let (send, receive) = std::sync::mpsc::channel();
    r.api.jobs.after_plan_snapshot.set(move || {
        let reply = api.command(
            0,
            SamplerRequest::PlanWrite {
                target,
                revision,
                mode: SamplerWriteMode::Notes,
            },
            |_, _| {},
        );
        let SamplerResult::WritePlanned { ticket, .. } = reply.result else {
            panic!()
        };
        send.send(ticket).unwrap();
    });
    let edit = r.request(SamplerRequest::Plan {
        target: r.target(),
        action: SamplerAction::Level { gain: 0.25 },
    });
    assert!(matches!(edit.result, SamplerResult::Refused { .. }));
    let write = r.request(SamplerRequest::Write {
        target: r.target(),
        ticket: receive.try_recv().unwrap(),
        decision: SamplerChoice::Apply,
    });
    assert!(matches!(write.result, SamplerResult::Applied { .. }));
}

#[test]
fn cut_settings_and_peaks_match_the_browser_fixture() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/sampler-replay.json"
    ))
    .unwrap();
    let r = Rig::new();
    let state = r
        .request(SamplerRequest::View {
            channel: r.channel,
            generation: r.generation(),
        })
        .state
        .unwrap();
    let frames = state.trim.frames.unwrap() as u32;
    let bins = 16;
    let SamplerResult::Peaks { pairs } = r
        .request(SamplerRequest::Peaks {
            target: r.target(),
            start: 0,
            end: frames,
            bins,
        })
        .result
    else {
        panic!()
    };
    let commit = |action: serde_json::Value| {
        let ticket = r.plan(from_value(action.clone()).unwrap());
        let reply = r.request(SamplerRequest::Apply {
            target: r.target(),
            ticket,
            decision: SamplerChoice::Apply,
        });
        assert!(matches!(reply.result, SamplerResult::Applied { .. }));
        json!({"action":action,"recipe":reply.state.unwrap().recipe.unwrap()})
    };
    let cut = commit(json!({"kind":"recut","starts":[0,12000]}));
    let settings = commit(json!({"kind":"settings","values":[{
        "slice":cut["recipe"]["slices"][1]["settings"]["slice"],
        "gain":0.5,"cents":100,"muted":false,"reverse":true,"fadeOut":120
    }]}));
    let actual = json!({"channel":r.channel,"frames":frames,"cut":cut,"settings":settings,
        "peaks":{"start":0,"end":frames,"bins":bins,"pairs":pairs}});
    for (field, value) in actual.as_object().unwrap() {
        assert_eq!(value, &fixture["editor"][field], "{field}");
    }
}

#[test]
fn applying_trim_advances_the_edit_stamp_but_keeps_the_windows_sound_identity() {
    let r = Rig::new();
    let before = lock(&r.api.session).view();
    let old = &before.channels[0];
    assert!(old.sample_revision.is_some());
    let target = r.target();
    let ticket = r.plan(SamplerAction::Trim {
        start: 3000,
        end: 21000,
    });
    let reply = r.request(SamplerRequest::Apply {
        target: target.clone(),
        ticket,
        decision: SamplerChoice::Apply,
    });
    let SamplerResult::Applied { view } = reply.result else {
        panic!("{reply:?}")
    };
    let current = &view.channels[0];
    assert_ne!(reply.state.unwrap().trim.stamp, target.stamp);
    assert_ne!(current.sampler["start"], old.sampler["start"]);
    assert_eq!(current.sample_revision, old.sample_revision);
    assert_eq!(current.sample_reference, old.sample_reference);

    let (file, pcm) = sample(8000);
    let moved = lock(&r.api.session)
        .set_channel_sample(r.channel, Path::new(NAME), file, pcm, Instant::now())
        .unwrap();
    assert_eq!(moved.channels[0].sample_reference, old.sample_reference);
    assert_ne!(moved.channels[0].sample_revision, old.sample_revision);
}

#[test]
fn trim_replies_match_the_browser_fixture_on_both_sides_of_a_cut() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/sampler-replay.json"
    ))
    .unwrap();
    let mut cases = Vec::new();
    for end in [21000, 12000] {
        let r = Rig::new();
        sampler::cut_and_write(&mut lock(&r.api.session), r.channel);
        let before = r.snapshot();
        let target = r.target();
        let action = json!({"kind":"trim","start":3000,"end":end});
        let plan = r.request(SamplerRequest::Plan {
            target: target.clone(),
            action: from_value(action.clone()).unwrap(),
        });
        let SamplerResult::Planned {
            ticket,
            affected_notes,
            recipe,
        } = plan.result
        else {
            panic!("{plan:?}")
        };
        assert_eq!(before, r.snapshot());
        let apply = |decision| {
            r.request(SamplerRequest::Apply {
                target: target.clone(),
                ticket: ticket.clone(),
                decision,
            })
        };
        let first = apply(SamplerChoice::Apply);
        let (refusal, reply) = if let SamplerResult::Refused { message } = first.result {
            assert_eq!(before, r.snapshot());
            assert_eq!(first.state.unwrap().trim.stamp, target.stamp);
            (Some(message), apply(SamplerChoice::Confirm))
        } else {
            (None, first)
        };
        let SamplerResult::Applied { view } = reply.result else {
            panic!("{reply:?}")
        };
        let state = reply.state.unwrap();
        assert_ne!(state.trim.stamp, target.stamp);
        assert_eq!(to_value(&recipe).unwrap(), to_value(state.recipe).unwrap());
        assert_eq!(view.channels[0].sampler["start"], state.trim.start);
        assert_eq!(view.channels[0].sampler["end"], state.trim.end);
        cases.push(
            json!({"action":action,"affectedNotes":affected_notes,"refusal":refusal,"recipe":recipe,
            "trim":{"start":state.trim.start,"end":state.trim.end}}),
        );
    }
    assert_eq!(json!(cases), fixture["editor"]["trims"]);
}

#[test]
fn analysed_loop_matches_the_browser_fixture() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/sampler-replay.json"
    ))
    .unwrap();
    let r = Rig::new();
    let target = r.target();
    let SamplerResult::AnalysisReady { ticket } = r
        .request(SamplerRequest::PrepareAnalysis {
            target: target.clone(),
            one_shot: false,
        })
        .result
    else {
        panic!()
    };
    let reply = r.request(SamplerRequest::Analyse {
        target,
        ticket: ticket.clone(),
    });
    // Record wire precision and leave the page's unique ticket out of the replay.
    let mut result: serde_json::Value =
        serde_json::from_slice(&serde_json::to_vec(&reply.result).unwrap()).unwrap();
    assert_eq!(
        result.as_object_mut().unwrap().remove("ticket"),
        Some(json!(ticket))
    );
    assert!(!result["suggestions"]["hits"].as_array().unwrap().is_empty());
    let state = reply.state.unwrap();
    let analysis = json!({"filename":NAME,"bpm":state.bpm,"beats":state.beats,"unit":state.unit,"result":result});
    assert_eq!(analysis, fixture["editor"]["analysis"]);
}

#[test]
fn navigation_start_revokes_the_old_page_plan_and_analysis() {
    let r = Rig::new();
    let page = r.api.page.load(Ordering::Acquire);
    let plan = r.plan(SamplerAction::Level { gain: 0.5 });
    let (target, ticket, snapshot) = r.analyse();
    let before = r.snapshot();
    r.api.page_load(PageLoadEvent::Started);
    let queued = r.api.command(
        page,
        SamplerRequest::View {
            channel: r.channel,
            generation: r.generation(),
        },
        |_, _| {},
    );
    assert!(matches!(queued.result, SamplerResult::Refused { .. }));
    assert!(matches!(
        r.apply(plan, SamplerChoice::Apply),
        SamplerResult::Refused { .. }
    ));
    assert!(r.finish(&target, ticket, &snapshot).is_err());
    let (current, ticket, snapshot) = r.analyse();
    r.api.page_load(PageLoadEvent::Finished);
    r.finish(&current, ticket, &snapshot).unwrap();
    assert_eq!(before, r.snapshot());
}

#[test]
fn suggested_hits_inside_a_nonzero_trim_keep_the_frame_zero_anchor() {
    let r = Rig::new();
    let (target, ticket, snapshot) = r.analyse();
    let result = r.finish(&target, ticket.clone(), &snapshot).unwrap();
    let analysis = to_value(result).unwrap();
    let hits = analysis["suggestions"]["hits"].as_array().unwrap();
    let trim = r.plan(SamplerAction::Trim {
        start: 1000,
        end: 21000,
    });
    assert!(matches!(
        r.apply(trim, SamplerChoice::Apply),
        SamplerResult::Applied { .. }
    ));
    let cuts = r.plan(accepted(&ticket, SamplerProposal::Cuts));
    assert!(matches!(
        r.apply(cuts, SamplerChoice::Apply),
        SamplerResult::Applied { .. }
    ));
    let s = lock(&r.api.session);
    let map = &s.project().channels[0].recipe().unwrap().map;
    assert_eq!(map.trim_range(), 1000..21000);
    assert_eq!(map.slices()[0].start, 0);
    assert_eq!(map.slices().len(), hits.len() + 1);
    for (slice, hit) in map.slices()[1..].iter().zip(hits) {
        assert_eq!(hit["frame"], slice.start);
    }
}

#[test]
fn cut_join_and_trigger_paths_match_the_browser_fixture() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/sampler-replay.json"
    ))
    .unwrap();
    let mut recipes = json!({});
    let mut steps = Vec::new();
    let cut = json!({"kind":"recut","starts":[0,12000]});
    let keep = json!({"kind":"recutAs","starts":[0,12000],"mode":{"kind":"whole"}});
    let split = json!({"kind":"recut","starts":[0,6000,12000]});
    let join = json!({"kind":"recut","starts":[0]});
    let join_right = json!({"kind":"recut","starts":[0,6000]});
    let timing = json!({"kind":"triggers","frames":[0,10286]});
    let one = json!({"kind":"playback","mode":{"kind":"one","slice":"2"}});
    let replace = json!({"kind":"recutAs","starts":[0,12000],"mode":{"kind":"one","slice":"0"}});
    let hit = json!({"kind":"recut","starts":[0,1800]});
    let right = json!({"kind":"triggers","frames":[0,18000]});
    let scissors = json!({"kind":"recut","starts":[0,12000,17143]});
    let dashed = json!({"kind":"recut","starts":[0,12000,13800]});
    let left = json!({"kind":"triggers","frames":[0,5143]});
    let audible = json!({"kind":"recut","starts":[0,1800,6000,7800,12000,13800]});
    let settings = |slice: &str, key: &str, value: serde_json::Value| {
        let mut v =
            json!({"slice":slice,"gain":1.0,"cents":0,"muted":false,"reverse":false,"fadeOut":0});
        v[key] = value;
        v
    };
    let single = |key, value| json!({"kind":"settings","values":[settings("0",key,value)]});
    let pitch = single("cents", json!(300));
    let gain = single("gain", json!(0.5));
    let fade = single("fadeOut", json!(480));
    let reverse = single("reverse", json!(true));
    let muted = single("muted", json!(true));
    let all = json!({"kind":"settings","values":[settings("0","cents",json!(100)),settings("1","cents",json!(100))]});
    let tighten = json!({"kind":"triggers","frames":[0,5143,10286]});
    for path in [
        vec![("hit", &hit)],
        vec![
            ("cut", &cut),
            ("split", &split),
            ("cut", &cut),
            ("moved", &timing),
        ],
        vec![
            ("keep", &keep),
            ("splitWhole", &split),
            ("keep", &cut),
            ("movedWhole", &timing),
        ],
        vec![
            ("cut", &cut),
            ("split", &split),
            ("one", &one),
            ("reassigned", &replace),
        ],
        vec![
            ("cut", &cut),
            ("split", &split),
            ("joinedRight", &join_right),
        ],
        vec![("cut", &cut), ("whole", &join)],
        vec![("keep", &keep), ("whole", &join)],
        vec![("cut", &cut), ("right", &right), ("dashed", &dashed)],
        vec![("cut", &cut), ("moved", &timing), ("scissors", &scissors)],
        vec![("cut", &cut), ("moved", &timing), ("left", &left)],
        vec![("cut", &cut), ("right", &right), ("audible", &audible)],
        vec![("cut", &cut), ("pitch", &pitch)],
        vec![("cut", &cut), ("gain", &gain)],
        vec![("cut", &cut), ("fade", &fade)],
        vec![("cut", &cut), ("reverse", &reverse)],
        vec![("cut", &cut), ("muted", &muted)],
        vec![("cut", &cut), ("allPitch", &all)],
        vec![("cut", &cut), ("split", &split), ("tighten", &tighten)],
    ] {
        let r = Rig::new();
        let mut session = lock(&r.api.session);
        session
            .apply(Edit::SetTempo { bpm: 140. }, Instant::now())
            .unwrap();
        session
            .apply(
                Edit::ToggleStep {
                    channel: r.channel,
                    step: 1,
                },
                Instant::now(),
            )
            .unwrap();
        drop(session);
        let mut from = None;
        for (to, action) in path {
            let target = r.target();
            let plan = r.request(SamplerRequest::Plan {
                target: target.clone(),
                action: from_value(action.clone()).unwrap(),
            });
            let SamplerResult::Planned {
                ticket,
                affected_notes,
                recipe,
            } = plan.result
            else {
                panic!("{plan:?}")
            };
            let reply = r.request(SamplerRequest::Apply {
                target,
                ticket,
                decision: if affected_notes == 0 {
                    SamplerChoice::Apply
                } else {
                    SamplerChoice::Confirm
                },
            });
            assert!(
                matches!(reply.result, SamplerResult::Applied { .. }),
                "{reply:?}"
            );
            let state = reply.state.unwrap();
            assert_eq!(state.bpm, 140.);
            assert_eq!(json!(state.recipe), json!(recipe));
            if !recipes[to].is_null() {
                assert_eq!(recipes[to], json!(recipe));
            }
            recipes[to] = json!(recipe);
            let step = json!({"from":from,"action":action,"to":to,"affectedNotes":affected_notes});
            if !steps.contains(&step) {
                steps.push(step);
            }
            from = Some(to);
        }
    }
    assert_eq!(recipes["cut"], fixture["editor"]["cut"]["recipe"]);
    let actual = json!({"recipes":recipes,"steps":steps});
    assert_eq!(actual, fixture["editor"]["gestures"]);
}
