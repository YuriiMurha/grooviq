use super::*;
use grooviq_engine::{
    AudioSlot, Command, EngineConfig, OutputBackend, OutputChoice, OutputInfo, OutputKind, engine,
};
use grooviq_project::{
    SampleFile,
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

const NAME: &str = "drums 120bpm C minor.wav";

fn sample(amplitude: i16) -> (SampleFile, Arc<SampleBuf>) {
    let mut wav = b"RIFF".to_vec();
    wav.extend(48036u32.to_le_bytes());
    wav.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\xbb\0\0\x00\x77\x01\0\x02\0\x10\0data");
    wav.extend(48000u32.to_le_bytes());
    for i in 0..24000 {
        wav.extend((if i % 6000 < 1800 { amplitude } else { 0 }).to_le_bytes());
    }
    let audio = grooviq_engine::decode_sample(&wav, Some("wav"), 600.).unwrap();
    (
        SampleFile {
            name: NAME.into(),
            bytes: Arc::new(wav),
        },
        Arc::new(audio),
    )
}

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
        SamplerResult::Applied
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
        SamplerResult::Applied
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
        SamplerResult::Applied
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
        SamplerResult::Applied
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
        SamplerResult::Applied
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
    assert!(matches!(written.result, SamplerResult::Applied));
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
        SamplerResult::Applied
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
        SamplerResult::Applied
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
        SamplerResult::Applied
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
    assert!(pairs[0][0] > 0.);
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
