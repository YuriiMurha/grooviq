//! Shared semantic transcripts: the browser mock must produce these same replies and bytes.
use grooviq_engine::{EngineConfig, engine};
use grooviq_project::{
    notes::NotesEdit,
    session::{Edit, PatternStamp, Session},
};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::Instant,
};

// Serialize through the actual JSON wire format: to_value widens f32 to f64.
fn wire(value: impl serde::Serialize) -> Value {
    serde_json::from_str(&serde_json::to_string(&value).unwrap()).unwrap()
}

#[test]
fn session_matches_shared_semantic_replay() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../tests/fixtures/session-replay.json"
    );
    let mut fixture: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let (controller, _processor) = engine(EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(controller)));
    let mut actual = Vec::new();
    for step in fixture["steps"].as_array().unwrap() {
        let a = &step["args"];
        let generation = || {
            a["generation"]
                .as_u64()
                .expect("command requires generation")
        };
        let now = Instant::now();
        let result = match step["command"].as_str().unwrap() {
            "project_view" => Ok(wire(session.view())),
            "project_edit" => {
                let edit = serde_json::from_value::<Edit>(a["edit"].clone()).unwrap();
                let scoped = matches!(
                    edit,
                    Edit::ToggleStep { .. }
                        | Edit::SetStepVelocity { .. }
                        | Edit::ClearStep { .. }
                        | Edit::SetPatternLength { .. }
                        | Edit::SetSwing { .. }
                );
                if generation() != session.generation() || !scoped {
                    session.apply_in(generation(), edit, now).map(wire)
                } else {
                    session
                        .apply_stamped(
                            serde_json::from_value::<PatternStamp>(a["stamp"].clone()).unwrap(),
                            edit,
                            now,
                        )
                        .map(wire)
                }
            }
            "channel_add_synth" => session
                .add_synth_channel_in(generation(), a["preset"].as_str().unwrap(), now)
                .map(wire),
            "notes_edit" => session
                .edit_notes(
                    serde_json::from_value::<NotesEdit>(a["edit"].clone()).unwrap(),
                    now,
                )
                .map(wire),
            "arrangement_history" => Ok(
                match session.step_project_history(
                    generation(),
                    a["revision"].as_u64().unwrap(),
                    a["undo"].as_bool().unwrap(),
                    now,
                ) {
                    Ok(ack) => {
                        let mut reply = wire(&ack);
                        reply.as_object_mut().unwrap().remove("state");
                        reply["status"] = json!("applied");
                        reply["generation"] = json!(ack.state.generation);
                        reply["revision"] = json!(ack.state.revision);
                        reply
                    }
                    Err(err) => json!({"status":"refused","generation":err.state.generation,
                    "revision":err.state.revision,"message":err.message,"reload":err.reload}),
                },
            ),
            "project_new" => session.new_project().map(wire),
            other => panic!("unhandled replay command {other}"),
        };
        let reply = match result {
            Ok(v) => json!({"ok":v}),
            Err(e) => json!({"error":e.to_string()}),
        };
        actual.push(json!({"reply":reply,"view":wire(session.view()),"notes":session.notes()}));
    }
    // Explicit maintenance mode; ordinary cargo tests only verify, never bless drift.
    if std::env::var("GROOVIQ_UPDATE_REPLAY").as_deref() == Ok("1") {
        fixture["expected"] = json!(actual);
        std::fs::write(path, serde_json::to_string_pretty(&fixture).unwrap() + "\n").unwrap();
    }
    assert_eq!(
        json!(actual),
        fixture["expected"],
        "real Session replay drift"
    );
}

#[test]
fn same_name_relink_refuses_a_plan_from_an_old_session_snapshot() {
    use grooviq_project::{
        SampleFile,
        sampler_edit::{Accepted, SourceView, suggest},
        session::{SamplerChange, SamplerDecision},
    };
    use std::path::Path;

    let fixture: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/sampler-replay.json")).unwrap();
    let name = fixture["name"].as_str().unwrap();
    let wav: Vec<u8> = serde_json::from_value(fixture["wav"].clone()).unwrap();
    let source = || {
        (
            SampleFile {
                name: name.into(),
                bytes: Arc::new(wav.clone()),
            },
            Arc::new(grooviq_engine::decode_sample(&wav, Some("wav"), 600.).unwrap()),
        )
    };
    let (controller, _processor) = engine(EngineConfig {
        sample_rate: 48000.,
    });
    let mut session = Session::new(Arc::new(Mutex::new(controller)));
    let (file, pcm) = source();
    let now = Instant::now();
    let channel = session
        .add_channel(Path::new(name), file, pcm.clone(), now)
        .unwrap()
        .channels[0]
        .id;
    let stamp = session.sampler_stamp(channel).unwrap();
    let plan = session
        .plan_sampler_edit(
            &stamp,
            SamplerChange::Level(fixture["level"].as_f64().unwrap() as f32),
        )
        .unwrap();
    session
        .apply_sampler_edit(plan, SamplerDecision::Apply, now)
        .unwrap();
    let old = session.sampler_stamp(channel).unwrap();
    let snapshot = session.sampler_plan_snapshot(&old).unwrap();
    let timing = (session.project().bpm, session.project().time_signature);
    let (file, replacement) = source();
    session
        .set_channel_sample_checked(
            &old,
            &Path::new("relocated").join(name),
            file,
            replacement,
            now,
        )
        .unwrap();
    let relinked = session.arrangement_version();
    let tempo = suggest(
        SourceView {
            left: &pcm.l,
            right: &pcm.r,
            rate: 48000,
            filename: name,
            one_shot: false,
            loop_bpm: None,
        },
        timing.0,
        timing.1,
    )
    .unwrap()
    .tempo
    .unwrap();
    let late = snapshot
        .plan(SamplerChange::Tempo(Some(Accepted {
            value: tempo.value,
            provenance: tempo.provenance,
        })))
        .unwrap();
    let result = session.apply_sampler_edit(late, SamplerDecision::Apply, now);
    let recipe = session.project().channels[0].recipe().unwrap();
    assert!(recipe.tempo.is_none());
    assert_eq!(
        json!({
            "stale": if result.is_err() { "refused" } else { "applied" },
            "stampChanged": old != session.sampler_stamp(channel).unwrap(),
            "revisionPreserved": relinked == session.arrangement_version(),
            "level": recipe.level
        }),
        fixture["expected"]
    );
}

#[path = "common/sampler.rs"]
mod sampler;

#[test]
fn trim_of_a_cut_sound_preserves_notes_and_confirms_only_lost_keys() {
    use grooviq_project::session::{SamplerChange, SamplerDecision};
    use std::path::Path;

    let fixture: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/sampler-replay.json")).unwrap();
    let cases = fixture["editor"]["trims"].as_array().unwrap();
    assert_eq!(cases.len(), 2);
    for case in cases {
        let (controller, _processor) = engine(EngineConfig {
            sample_rate: 48000.,
        });
        let mut s = Session::new(Arc::new(Mutex::new(controller)));
        let (file, pcm) = sampler::sample(8000);
        let now = Instant::now();
        let channel = s
            .add_channel(Path::new(sampler::NAME), file, pcm, now)
            .unwrap()
            .channels[0]
            .id;
        sampler::cut_and_write(&mut s, channel);
        let notes = s.current_pattern().notes;
        let before = s.arrangement_version();
        let stamp = s.sampler_stamp(channel).unwrap();
        let range =
            case["action"]["start"].as_u64().unwrap()..case["action"]["end"].as_u64().unwrap();
        let plan = |s: &Session| {
            s.plan_sampler_edit(&stamp, SamplerChange::Trim(range.clone()))
                .unwrap()
        };
        let preview = plan(&s);
        assert_eq!(case["affectedNotes"], preview.affected_notes());
        assert_eq!(preview.recipe().unwrap().map.trim_range(), range);
        let applied = s.apply_sampler_edit(preview, SamplerDecision::Apply, now);
        if case["refusal"].is_null() {
            applied.unwrap();
        } else {
            assert!(applied.is_err());
            assert_eq!(s.arrangement_version(), before);
            assert_eq!(s.sampler_stamp(channel).unwrap(), stamp);
            s.apply_sampler_edit(plan(&s), SamplerDecision::Confirm, now)
                .unwrap();
        }
        let map = &s.project().channels[0].recipe().unwrap().map;
        assert_eq!(map.trim_range(), range);
        let silent = notes
            .iter()
            .filter(|n| map.range_for_key(n.key).is_none())
            .count();
        assert_eq!(case["affectedNotes"], silent);
        assert_eq!(s.current_pattern().notes, notes);
        assert_eq!(s.arrangement_version().revision, before.revision + 1);
    }
}
