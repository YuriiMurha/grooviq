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
    open_with_channels(session, count, 0)
}

fn paging_project(count: u32, channels: u32) -> Project {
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
    for id in 20_000..20_000 + channels {
        project.channels.push(
            serde_json::from_value(json!({
                "id":id, "name":format!("Synth {id}"), "color":1, "instrument":"synth"
            }))
            .unwrap(),
        );
    }
    project.next_id = 20_000 + channels;
    project
}

fn open_with_channels(session: &Mutex<Session>, count: u32, channels: u32) {
    let loaded = Loaded {
        project: paging_project(count, channels),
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
        "requested bytes for page, parse refusal, stale curve, stale edit and empty Undo"
    );
}

#[test]
fn single_pattern_changes_reconstruct_the_native_rows_in_both_directions() {
    let (controller, mut processor) = engine(EngineConfig {
        sample_rate: 48_000.0,
    });
    let session = Mutex::new(Session::new(Arc::new(Mutex::new(controller))));
    open(&session, 3);
    let read = || json!(arrangement_view(&session, 0, 10).unwrap());
    let mut before = read();
    let generation = before["generation"].as_u64().unwrap();
    let pattern = json!({"type":"pattern","pattern":0,"offsetTick":0,"lengthTicks":1920});
    for op in [
        json!({"kind":"move","clip":3,"track":1,"startTick":4800}),
        json!({"kind":"resize","clip":3,"startTick":4800,"content":pattern}),
        json!({"kind":"deleteClip","clip":3}),
        json!({"kind":"createClip","track":1,"startTick":0,"name":"New","muted":false,"content":pattern}),
    ] {
        for undo in [None, Some(true), Some(false)] {
            processor.process(&mut [0.; 128], 2);
            let revision = before["revision"].as_u64().unwrap();
            let reply = match undo {
                None => json!(arrangement_edit(
                    &session,
                    generation,
                    revision,
                    &json!([op]).to_string()
                )),
                Some(undo) => json!(arrangement_history(&session, generation, revision, undo)),
            };
            assert_eq!(reply["status"], "applied", "{reply}");
            let patch = &reply["patch"];
            let after = read();
            assert_eq!(patch["baseGeneration"], generation);
            assert_eq!(patch["baseRevision"], revision);
            assert_eq!(reply["revision"], revision + 1);
            assert_eq!(reply["revision"], after["revision"]);
            assert_eq!(patch["view"], json!(session.lock().unwrap().view()));
            assert_eq!(patch["previousTotal"], before["total"]);
            assert_eq!(patch["total"], after["total"]);
            assert_eq!(patch["rows"].as_array().unwrap().len(), 1);
            let row = &patch["rows"][0];
            let index = row["index"].as_u64().unwrap() as usize;
            let mut reconstructed = before["clips"].as_array().unwrap().clone();
            if !row["previousId"].is_null() {
                assert_eq!(reconstructed.remove(index)["id"], row["previousId"]);
            }
            if !row["replacement"].is_null() {
                reconstructed.insert(index, row["replacement"].clone());
            }
            assert_eq!(json!(reconstructed), after["clips"]);
            before = after;
        }
    }
}

#[test]
fn ambiguous_commands_and_their_history_require_a_full_read() {
    let (controller, mut processor) = engine(EngineConfig {
        sample_rate: 48_000.0,
    });
    let session = Mutex::new(Session::new(Arc::new(Mutex::new(controller))));
    open(&session, 3);
    let generation = session.lock().unwrap().generation();
    let command = |rev, ops| json!(arrangement_edit(&session, generation, rev, ops));
    let noop = command(0, r#"[{"kind":"move","clip":2,"track":1,"startTick":0}]"#);
    assert_eq!(noop["changed"], false);
    assert!(noop.get("patch").is_none());
    let stale = command(1, r#"[{"kind":"deleteClip","clip":2}]"#);
    assert_eq!(stale["status"], "refused");
    assert!(stale.get("patch").is_none());
    let multi = command(
        0,
        r#"[{"kind":"move","clip":2,"track":1,"startTick":0},{"kind":"deleteClip","clip":3}]"#,
    );
    assert_eq!(multi["changed"], true);
    assert!(multi.get("patch").is_none());
    processor.process(&mut [0.; 128], 2);
    let undo = json!(arrangement_history(&session, generation, 1, true));
    assert_eq!(undo["status"], "applied");
    assert!(undo.get("patch").is_none());
}

#[test]
fn patch_size_only_grows_by_the_extra_count_digits() {
    let size = |count, channels| {
        let (controller, _processor) = engine(EngineConfig {
            sample_rate: 48_000.0,
        });
        let session = Mutex::new(Session::new(Arc::new(Mutex::new(controller))));
        open_with_channels(&session, count, channels);
        let generation = session.lock().unwrap().generation();
        let reply = arrangement_edit(
            &session,
            generation,
            0,
            r#"[{"kind":"resize","clip":2,"startTick":0,"content":{"type":"pattern","pattern":0,"offsetTick":0,"lengthTicks":1920}}]"#,
        );
        let wire = serde_json::to_vec(&reply).unwrap();
        let patch = &json!(reply)["patch"];
        assert_eq!(patch["rows"].as_array().unwrap().len(), 1);
        assert_eq!(
            patch["view"]["channels"].as_array().unwrap().len(),
            channels as usize
        );
        assert_eq!(patch["total"], count);
        eprintln!("{count} clips, {channels} channels: {} bytes", wire.len());
        wire.len()
    };
    for channels in [1, 64] {
        let small = size(100, channels);
        let dense = size(10_000, channels);
        // previousTotal and total each grow by two decimal digits.
        assert_eq!(dense, small + 4);
    }
}

fn open_mixed_song(session: &Mutex<Session>) {
    use grooviq_project::{AudioAsset, LoopRegion, SampleRef};
    let mut project = paging_project(257, 1);
    let mut second = project.patterns[0].clone();
    second.id = 800;
    second.name = "Other".into();
    project.patterns.push(second);
    let song = &mut project.arrangement;
    song.tracks.push(PlaylistTrack {
        id: 801,
        name: "Muted".into(),
        color: 2,
        mute: true,
    });
    song.clips[2].track = 801;
    song.loop_region = Some(LoopRegion {
        start_tick: 0,
        end_tick: 3840,
        enabled: true,
    });
    song.audio_assets.push(AudioAsset {
        id: 802,
        sample: SampleRef {
            path: "original.wav".into(),
            file: Some("samples/802-original.wav".into()),
        },
        source_rate: 32_000,
        source_frames: 8,
        original_tempo: None,
        original_key: None,
    });
    song.clips[0].content = ClipContent::Audio {
        asset: 802,
        source_start: 0,
        source_end: 8,
        gain: 0.75,
        reverse: false,
        fade_in: 0,
        fade_out: 0,
    };
    song.clips[256].content = serde_json::from_value(json!({
        "type":"automation", "target":{"type":"channelVolume","channel":20000},
        "priority":803,"offsetTick":0,"lengthTicks":960,
        "points":[{"tick":0,"value":0.5,"mode":"linear"},{"tick":480,"value":0.8,"mode":"hold"}]
    }))
    .unwrap();
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/arrangement-media-replay.json"
    ))
    .unwrap();
    let file = grooviq_project::SampleFile {
        name: "original.wav".into(),
        bytes: Arc::new(
            serde_json::from_value(fixture["files"]["/qa/generated.wav"].clone()).unwrap(),
        ),
    };
    let loaded = Loaded {
        project,
        samples: [(802, file)].into_iter().collect(),
        warnings: vec![],
    };
    let decoded = decode_samples(&loaded);
    let report = session
        .lock()
        .unwrap()
        .open(Path::new("mixed.grooviq"), loaded, decoded)
        .unwrap();
    assert!(report.warnings.is_empty(), "{:?}", report.warnings);
}

#[test]
fn playlist_pages_are_identical_across_neutral_edits_and_both_history_directions() {
    use grooviq_project::{
        mixer::{Level, MASTER, SourceKey},
        mixer_edit::{IdRef, MixerEdit},
        notes::{NewNote, NotesEdit, sampler_write::WriteMode},
        session::{Edit, SamplerChange, SamplerDecision},
    };
    use std::time::Instant;

    // Include a second page. Only the guard may differ in the serialized replies.
    fn pages(session: &Mutex<Session>, revision: u64) -> Vec<u8> {
        let mut bytes = vec![];
        for offset in [0, 256] {
            let mut page = json!(arrangement_view(session, offset, 256).unwrap());
            assert_eq!(page["revision"], revision);
            assert_eq!(page["total"], 257);
            page["revision"] = json!(0);
            serde_json::to_writer(&mut bytes, &page).unwrap();
        }
        bytes
    }

    let (controller, mut processor) = engine(EngineConfig {
        sample_rate: 48_000.0,
    });
    let session = Mutex::new(Session::new(Arc::new(Mutex::new(controller))));
    open_mixed_song(&session);
    let file = grooviq_project::SampleFile {
        name: "blip.flac".into(),
        bytes: Arc::new(include_bytes!("../../../engine/tests/data/blip.flac").to_vec()),
    };
    let pcm = grooviq_engine::decode_sample(&file.bytes, Some("flac"), 600.).unwrap();
    let cut = pcm.len() as u64 / 2;
    let sampler = session
        .lock()
        .unwrap()
        .add_channel(Path::new("blip.flac"), file, Arc::new(pcm), Instant::now())
        .unwrap()
        .channels[1]
        .id;
    let strip = {
        let mut s = session.lock().unwrap();
        s.apply(
            Edit::ToggleStep {
                channel: sampler,
                step: 0,
            },
            Instant::now(),
        )
        .unwrap();
        let mixer = &s.project().mixer;
        let strip = mixer.destination(SourceKey::Channel(sampler));
        assert_ne!(strip, MASTER);
        assert_eq!(mixer.destination(SourceKey::AudioTrack(1)), MASTER);
        IdRef::Id(strip)
    };
    let initial = session.lock().unwrap().patterns();
    let generation = initial.generation;
    let channel = initial.view.channels[0].id;
    let mut revision = initial.arrangement_revision;
    let original = pages(&session, revision);
    let marker = initial.playlist_changed_at.unwrap();

    let mut check = |edit: &dyn Fn(&mut Session, u64)| {
        edit(&mut session.lock().unwrap(), revision);
        for undo in [None, Some(true), Some(false)] {
            if let Some(undo) = undo {
                let reply = arrangement_history(&session, generation, revision, undo);
                assert_eq!(json!(reply)["status"], "applied");
            }
            processor.process(&mut [0.0; 128], 2);
            revision += 1;
            let bank = session.lock().unwrap().patterns();
            assert_eq!(bank.arrangement_revision, revision);
            assert_eq!(bank.playlist_changed_at, Some(marker));
            assert_eq!(pages(&session, revision), original);
        }
    };
    for edit in [
        Edit::SetChannelMix {
            channel,
            volume: 0.7,
            pan: 0.25,
            mute: true,
            solo: false,
        },
        Edit::SetTempo { bpm: 121.0 },
        Edit::LoadSynthPreset {
            channel,
            preset: "808 Glide".into(),
        },
        Edit::SetChoke {
            channel: sampler,
            group: 1,
        },
        Edit::SetProjectKey {
            key: Some(grooviq_project::ProjectKey {
                root: 1,
                scale: "minor".into(),
            }),
        },
        Edit::SetSamplerParam {
            channel: sampler,
            param: "tune".into(),
            value: 2.0,
        },
        Edit::SetInstrumentParam {
            channel,
            param: "filter_cutoff".into(),
            value: 1234.0,
        },
        Edit::SetInstrumentParams {
            channel,
            values: vec![grooviq_project::session::InstrumentParam {
                param: "filter_cutoff".into(),
                value: 500.0,
            }],
        },
        Edit::ToggleStep { channel, step: 0 },
        Edit::SetStepVelocity {
            channel,
            step: 0,
            velocity: 0.4,
        },
        Edit::ClearStep { channel, step: 0 },
        Edit::SetPatternLength { steps: 32 },
    ] {
        check(&|s, _| {
            s.apply(edit.clone(), Instant::now()).unwrap();
        });
    }
    check(&|s, _| {
        s.edit_notes(
            NotesEdit {
                generation,
                pattern_id: initial.selected,
                base_revision: s.notes_revision(),
                add: vec![NewNote {
                    channel,
                    tick: 480,
                    length: 240,
                    key: 62,
                    velocity: 0.7,
                    slide: false,
                }],
                update: vec![],
                delete: vec![],
            },
            Instant::now(),
        )
        .unwrap();
    });
    for edit in [
        MixerEdit::SetFader {
            track: IdRef::Id(MASTER),
            level: Level::Db(-3.0),
            pan: 0.0,
        },
        // Solo silences the direct audio clip, then mute silences the pattern's sampler.
        MixerEdit::SetTrackSolo {
            track: strip,
            solo: true,
        },
        MixerEdit::SetTrackMute {
            track: strip,
            mute: true,
        },
    ] {
        check(&|s, at| {
            s.edit_mixer(generation, at, vec![edit.clone()], Instant::now())
                .unwrap();
        });
    }

    // Selection moves the guard and the marker. Undo still targets the previous pattern.
    {
        let mut s = session.lock().unwrap();
        s.apply(
            Edit::ToggleStep {
                channel: sampler,
                step: 4,
            },
            Instant::now(),
        )
        .unwrap();
        let bank = s.patterns();
        s.edit_patterns(
            generation,
            bank.revision,
            grooviq_project::pattern_edit::PatternEdit::Select { pattern: 800 },
            Instant::now(),
        )
        .unwrap();
    }
    revision += 2;
    let selected_at = revision;
    assert_eq!(
        session.lock().unwrap().patterns().playlist_changed_at,
        Some(selected_at)
    );
    for undo in [true, false] {
        let reply = json!(arrangement_history(&session, generation, revision, undo));
        assert_eq!(
            reply["effect"],
            json!({"kind":"notes","pattern":initial.selected})
        );
        revision += 1;
        let bank = session.lock().unwrap().patterns();
        assert_eq!(bank.selected, 800);
        assert_eq!(bank.playlist_changed_at, Some(selected_at));
        assert_eq!(pages(&session, revision), original);
        processor.process(&mut [0.0; 128], 2);
    }

    // Creating a strip still invalidates the pages on submission. A mixer-only history delta
    // also proves that the pages stayed intact for other mixer operations.
    session
        .lock()
        .unwrap()
        .edit_mixer(
            generation,
            revision,
            vec![MixerEdit::CreateTrack {
                name: "Bus".into(),
                output: IdRef::Id(MASTER),
            }],
            Instant::now(),
        )
        .unwrap();
    revision += 1;
    let created_at = revision;
    assert_eq!(pages(&session, revision), original);
    assert_eq!(
        session.lock().unwrap().patterns().playlist_changed_at,
        Some(created_at)
    );
    for undo in [true, false] {
        let reply = json!(arrangement_history(&session, generation, revision, undo));
        assert_eq!(reply["effect"]["kind"], "arrangement");
        revision += 1;
        assert_eq!(
            session.lock().unwrap().patterns().playlist_changed_at,
            Some(created_at)
        );
        assert_eq!(pages(&session, revision), original);
        processor.process(&mut [0.0; 128], 2);
    }

    // Steps copies the source route but also adds channels. Neither history
    // direction may reuse the previous pages, even with identical clips.
    let (before, written) = {
        let mut s = session.lock().unwrap();
        let recut = s
            .plan_sampler_edit(
                &s.sampler_stamp(sampler).unwrap(),
                SamplerChange::Recut {
                    starts: vec![0, cut],
                    mode: None,
                },
            )
            .unwrap();
        let before = s
            .apply_sampler_edit(recut, SamplerDecision::Confirm, Instant::now())
            .unwrap();
        revision = s.arrangement_version().revision;
        let plan = s
            .plan_slice_write(s.arrangement_version(), sampler, WriteMode::Steps)
            .unwrap();
        let written = s
            .write_slices(plan, SamplerDecision::Confirm, Instant::now())
            .unwrap();
        assert_eq!(written.channels.len(), before.channels.len() + 2);
        (before.channels, written.channels)
    };
    for (undo, expected) in [
        (None, &written),
        (Some(true), &before),
        (Some(false), &written),
    ] {
        if let Some(undo) = undo {
            let reply = json!(arrangement_history(&session, generation, revision, undo));
            assert_eq!(reply["effect"]["kind"], "arrangement");
            assert!(reply.get("patch").is_none());
        }
        revision += 1;
        let bank = session.lock().unwrap().patterns();
        assert_eq!(bank.arrangement_revision, revision);
        assert_eq!(bank.playlist_changed_at, Some(revision));
        // A restored sampler is a new drop target, so its revision alone moves on.
        let mut channels = bank.view.channels;
        for (channel, expected) in channels.iter_mut().zip(expected) {
            channel
                .sample_revision
                .clone_from(&expected.sample_revision);
        }
        assert_eq!(&channels, expected);
        assert_eq!(pages(&session, revision), original);
        processor.process(&mut [0.0; 128], 2);
    }

    let rename = r#"[{"kind":"setClip","clip":3,"name":"Renamed","muted":true}]"#;
    let stale = arrangement_edit(&session, generation, revision - 1, rename);
    assert_eq!(json!(stale)["status"], "refused");
    let applied = arrangement_edit(&session, generation, revision, rename);
    assert_eq!(json!(applied)["status"], "applied");
    for undo in [None, Some(true), Some(false)] {
        if let Some(undo) = undo {
            let reply = arrangement_history(&session, generation, revision, undo);
            assert_eq!(json!(reply)["status"], "applied");
        }
        revision += 1;
        assert_eq!(
            session.lock().unwrap().patterns().playlist_changed_at,
            Some(revision)
        );
    }

    let mut s = session.lock().unwrap();
    s.new_project().unwrap();
    let fresh = s.patterns();
    assert_ne!(fresh.generation, generation);
    assert_eq!(fresh.arrangement_revision, 0);
    assert_eq!(fresh.playlist_changed_at, Some(0));
}
