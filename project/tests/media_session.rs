use grooviq_engine::{self as e, media_budget::MediaBudget};
use grooviq_project::{
    arrangement_edit::ArrangementEdit,
    audio_assets::{AudioAssets, PreparedAudio},
    session::{MediaTarget, Session},
    *,
};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Instant,
};
fn wav(frames: u32) -> Vec<u8> {
    let data = frames * 2;
    let mut b = vec![];
    b.extend_from_slice(b"RIFF");
    b.extend_from_slice(&(36 + data).to_le_bytes());
    b.extend_from_slice(b"WAVEfmt ");
    b.extend_from_slice(&16u32.to_le_bytes());
    b.extend_from_slice(&1u16.to_le_bytes());
    b.extend_from_slice(&1u16.to_le_bytes());
    b.extend_from_slice(&48000u32.to_le_bytes());
    b.extend_from_slice(&96000u32.to_le_bytes());
    b.extend_from_slice(&2u16.to_le_bytes());
    b.extend_from_slice(&16u16.to_le_bytes());
    b.extend_from_slice(b"data");
    b.extend_from_slice(&data.to_le_bytes());
    for i in 0..frames {
        b.extend_from_slice(&((i % 300) as i16 * 50).to_le_bytes());
    }
    b.shrink_to_fit();
    b
}
fn rig(
    limit: usize,
) -> (
    Session,
    AudioAssets,
    e::AudioProcessor,
    Arc<Mutex<e::Controller>>,
) {
    let (c, mut p) = e::engine(e::EngineConfig {
        sample_rate: 48000.0,
    });
    let c = Arc::new(Mutex::new(c));
    let mut s = Session::new(c.clone());
    let budget = MediaBudget::with_limit(limit);
    s.set_media_budget(budget.clone());
    let assets = AudioAssets::with_budget(budget);
    let v = s.arrangement_view();
    s.edit_arrangement(
        v.generation,
        v.revision,
        vec![ArrangementEdit::CreateTrack {
            name: "T".into(),
            color: 0,
        }],
        Instant::now(),
    )
    .unwrap();
    p.process(&mut [0.0; 128], 2);
    (s, assets, p, c)
}
fn prepare(
    s: &mut Session,
    assets: &AudioAssets,
    target: MediaTarget,
    file: SampleFile,
) -> (grooviq_project::session::MediaIntent, Arc<PreparedAudio>) {
    let v = s.arrangement_view();
    let intent = s.media_intent(v.generation, v.revision, target).unwrap();
    let request = assets
        .submit_cancellable(
            0,
            intent.key(),
            intent.request(),
            file,
            intent.cancellation(),
        )
        .unwrap();
    s.accept_media_request(&intent).unwrap();
    let prepared = request.receive().unwrap();
    (intent, prepared)
}
fn import(track: u32) -> MediaTarget {
    MediaTarget::Import {
        track,
        start_tick: 0,
        name: "Audio".into(),
    }
}
fn file(frames: u32) -> SampleFile {
    SampleFile {
        name: "generated.wav".into(),
        bytes: Arc::new(wav(frames)),
    }
}

fn arrange(s: &mut Session, operations: Vec<ArrangementEdit>) -> Vec<u32> {
    let v = s.arrangement_version();
    s.edit_arrangement(v.generation, v.revision, operations, Instant::now())
        .unwrap()
        .created_ids
}

fn occupied(track: u32, pattern: u32, start_tick: u64) -> ArrangementEdit {
    ArrangementEdit::CreateClip {
        track,
        name: "Existing".into(),
        start_tick,
        muted: true,
        content: ClipContent::Pattern {
            pattern,
            offset_tick: 0,
            length_ticks: 240,
        },
    }
}

#[test]
fn audio_room_uses_decoded_frames_and_allows_touching_edges() {
    // At 120 BPM the first 6,000 frames end exactly at tick 240.
    for frames in [6000, 6001] {
        let (mut s, assets, _processor, _) = rig(1 << 22);
        let first = s.project().arrangement.tracks[0].id;
        let pattern = s.project().patterns[0].id;
        let lower = arrange(
            &mut s,
            vec![
                ArrangementEdit::CreateTrack {
                    name: "B".into(),
                    color: 2,
                },
                ArrangementEdit::CreateTrack {
                    name: "C".into(),
                    color: 3,
                },
            ],
        );
        arrange(
            &mut s,
            vec![
                occupied(first, pattern, 240),
                occupied(lower[0], pattern, 0),
            ],
        );
        let (intent, prepared) = prepare(&mut s, &assets, import(first), file(frames));
        s.apply(session::Edit::SetTempo { bpm: 120. }, Instant::now())
            .unwrap();
        let ack = s.publish_media(&intent, prepared, Instant::now()).unwrap();
        let row = s.project().arrangement.clips.last().unwrap();
        assert_eq!(row.start_tick, 0);
        assert_eq!(row.track, if frames == 6000 { first } else { lower[1] });
        assert_eq!(row.id, ack.created_ids[1]);
        assert!(
            matches!(row.content, ClipContent::Audio {source_end, ..} if source_end == u64::from(frames))
        );
        assert_eq!(s.project().arrangement.tracks.len(), 3);
    }
}

#[test]
fn audio_room_browser_uses_the_current_project_and_appends_in_one_undo() {
    let (mut s, assets, _processor, _) = rig(1 << 22);
    let first = s.project().arrangement.tracks[0].id;
    let pattern = s.project().patterns[0].id;
    let prepared = assets
        .submit(0, 0, 1, file(4800))
        .unwrap()
        .receive()
        .unwrap();
    // A clip arrived while the browser sound was being prepared.
    let second = arrange(
        &mut s,
        vec![ArrangementEdit::CreateTrack {
            name: "Second".into(),
            color: 2,
        }],
    )[0];
    arrange(
        &mut s,
        vec![
            occupied(first, pattern, 130),
            occupied(second, pattern, 120),
        ],
    );
    let prior = s.project().arrangement.clone();
    let v = s.arrangement_version();
    s.set_precommit_validator(Some(Arc::new(|_| Err("reject".into()))));
    let before = s.project().clone();
    assert!(
        s.place_clip(v.generation, first, 120, prepared.clone(), Instant::now())
            .is_err()
    );
    assert_eq!(s.project(), &before);
    s.set_precommit_validator(None);
    let ack = s
        .place_clip(v.generation, first, 120, prepared, Instant::now())
        .unwrap();
    let after = s.project().arrangement.clone();
    assert_eq!(ack.created_ids.len(), 2);
    assert_eq!(after.tracks.len(), 3);
    assert_eq!(after.tracks[..2], prior.tracks);
    assert_eq!(after.tracks[2].name, "Track 3");
    assert_eq!(after.clips[2].track, after.tracks[2].id);
    assert_eq!(after.clips[2].start_tick, 120);
    assert_eq!(after.audio_assets[0].id, ack.created_ids[0]);
    assert_eq!(after.clips[2].id, ack.created_ids[1]);
    for undo in [true, false] {
        let v = s.arrangement_version();
        s.step_project_history(v.generation, v.revision, undo, Instant::now())
            .unwrap();
        assert_eq!(&s.project().arrangement, if undo { &prior } else { &after });
        assert_eq!(s.has_decoded_audio_asset(ack.created_ids[0]), !undo);
    }
    let dir = tempfile::tempdir().unwrap();
    let path = s
        .save(Some(&dir.path().join("placed.grooviq")), dir.path())
        .unwrap();
    let loaded = load_budgeted(&path, &s.media_budget()).unwrap();
    let decoded = decode_samples_budgeted(&loaded, &s.media_budget());
    s.open(&path, loaded, decoded).unwrap();
    assert_eq!(s.project().arrangement.tracks, after.tracks);
    assert_eq!(s.project().arrangement.clips, after.clips);
    assert!(s.has_decoded_audio_asset(ack.created_ids[0]));
}

#[test]
fn audio_room_uses_the_trimmed_span_of_an_existing_sound() {
    let (mut s, assets, _processor, _) = rig(1 << 22);
    let first = s.project().arrangement.tracks[0].id;
    let (intent, prepared) = prepare(&mut s, &assets, import(first), file(4800));
    let ack = s.publish_media(&intent, prepared, Instant::now()).unwrap();
    // At 140 BPM the 1,200-frame trim ends at tick 56. The source ends at 224.
    let mut content = s.project().arrangement.clips[0].content.clone();
    if let ClipContent::Audio {
        source_start,
        source_end,
        ..
    } = &mut content
    {
        *source_start = 100;
        *source_end = 1300;
    }
    arrange(
        &mut s,
        vec![ArrangementEdit::Resize {
            clip: ack.created_ids[1],
            start_tick: 0,
            content,
        }],
    );
    let v = s.arrangement_version();
    let sound = assets
        .submit(0, 0, 2, file(480))
        .unwrap()
        .receive()
        .unwrap();
    s.place_clip(v.generation, first, 56, sound.clone(), Instant::now())
        .unwrap();
    assert_eq!(s.project().arrangement.clips[1].track, first);
    s.place_clip(v.generation, first, 55, sound, Instant::now())
        .unwrap();
    assert_ne!(s.project().arrangement.clips[2].track, first);
}

#[test]
fn audio_room_never_moves_up_or_consumes_ids_at_the_track_limit() {
    let (mut s, assets, _processor, _) = rig(1 << 22);
    let pattern = s.project().patterns[0].id;
    let tracks = arrange(
        &mut s,
        (1..MAX_TRACKS)
            .map(|row| ArrangementEdit::CreateTrack {
                name: format!("T {row}"),
                color: 0,
            })
            .collect(),
    );
    let last = *tracks.last().unwrap();
    arrange(&mut s, vec![occupied(last, pattern, 0)]);
    let (intent, prepared) = prepare(&mut s, &assets, import(last), file(4800));
    let before = s.project().clone();
    let history = s.history_usage();
    let err = s
        .publish_media(&intent, prepared, Instant::now())
        .unwrap_err();
    assert!(err.contains("256"), "{err}");
    assert_eq!(s.project(), &before);
    assert_eq!(s.history_usage(), history);
}

#[test]
fn sampler_removal_history_holds_media_until_shared_history_evicts_it() {
    use grooviq_project::session::Edit;
    use std::path::Path;

    let (mut s, _, mut processor, c) = rig(1 << 20);
    let budget = s.media_budget();
    let file = file(4096);
    let sample = e::decode_sample_budgeted(&file.bytes, Some("wav"), 600.0, &budget).unwrap();
    let original = Arc::downgrade(&file.bytes);
    let pcm = Arc::downgrade(&sample);
    let now = Instant::now();
    s.add_channel(Path::new("/generated/sample.wav"), file, sample, now)
        .unwrap();
    let channel = s.project().channels[0].id;
    let used = budget.used();
    let tick = |processor: &mut e::AudioProcessor| processor.process(&mut [0.0; 2048], 2);
    tick(&mut processor);
    s.apply(Edit::RemoveChannel { channel }, now).unwrap();
    tick(&mut processor);
    tick(&mut processor);
    c.lock().unwrap().check_health();
    assert_eq!(budget.used(), used);
    assert!(original.upgrade().is_some() && pcm.upgrade().is_some());

    s.set_history_limits(HistoryLimits {
        steps: 1,
        ..HistoryLimits::default()
    });
    s.apply(Edit::SetTimeSignature { beats: 3, unit: 4 }, now)
        .unwrap();
    assert!(original.upgrade().is_none() && pcm.upgrade().is_none());
    assert_eq!(budget.used(), 0);
}

#[test]
fn an_import_keeps_a_pending_relink_and_both_cancellation_tokens_live() {
    let (mut s, assets, _processor, _) = rig(1 << 20);
    let track = s.project().arrangement.tracks[0].id;
    let (first, prepared) = prepare(&mut s, &assets, import(track), file(128));
    let asset = s
        .publish_media(&first, prepared, Instant::now())
        .unwrap()
        .created_ids[0];

    let (relink, _) = prepare(&mut s, &assets, MediaTarget::Relink { asset }, file(256));
    let (addition, _) = prepare(&mut s, &assets, import(track), file(512));
    let mut pending = s.pending_media_requests();
    pending.sort_unstable();
    assert_eq!(pending, [relink.request(), addition.request()]);
    for intent in [relink, addition] {
        assert!(
            !intent
                .cancellation()
                .load(std::sync::atomic::Ordering::Acquire)
        );
        s.check_media_intent(&intent).unwrap();
    }
}

#[test]
fn media_ticket_cancel_after_admission_prevents_publication() {
    let (mut s, assets, _, _) = rig(1 << 20);
    let track = s.project().arrangement.tracks[0].id;
    let before = s.project().clone();
    let history = s.history_usage();
    let (intent, prepared) = prepare(&mut s, &assets, import(track), file(128));
    s.register_media_ticket(1, &intent).unwrap();
    assert_eq!(s.pending_media_requests(), vec![intent.request()]);
    assert!(s.cancel_media_ticket(1));
    assert!(s.publish_media(&intent, prepared, Instant::now()).is_err());
    assert_eq!(s.project(), &before);
    assert_eq!(s.history_usage(), history);
}

#[test]
fn media_ticket_rejects_out_of_range_and_duplicate_live_values() {
    let (mut s, _, _, _) = rig(1 << 20);
    let v = s.arrangement_view();
    let target = import(s.project().arrangement.tracks[0].id);
    let intent = s
        .media_intent(v.generation, v.revision, target.clone())
        .unwrap();
    let duplicate = s.media_intent(v.generation, v.revision, target).unwrap();
    assert!(s.register_media_ticket(0, &intent).is_err());
    assert!(s.register_media_ticket(1 << 53, &intent).is_err());
    let max = (1 << 53) - 1;
    s.register_media_ticket(max, &intent).unwrap();
    assert!(s.register_media_ticket(max, &duplicate).is_err());
    assert!(s.cancel_media_ticket(max));
    assert!(s.check_media_intent(&intent).is_err());
    assert!(s.check_media_intent(&duplicate).is_ok());
    s.release_media_ticket(max, &intent);
    s.register_media_ticket(max, &duplicate).unwrap();
}

#[test]
fn media_ticket_tombstones_evict_only_the_oldest_at_capacity() {
    let (mut s, _, _, _) = rig(1 << 20);
    let v = s.arrangement_view();
    let intent = s
        .media_intent(
            v.generation,
            v.revision,
            import(s.project().arrangement.tracks[0].id),
        )
        .unwrap();
    for ticket in 1..=65 {
        assert!(!s.cancel_media_ticket(ticket));
    }
    s.register_media_ticket(1, &intent).unwrap();
    for ticket in 2..=65 {
        assert!(s.register_media_ticket(ticket, &intent).is_err());
    }
}

#[test]
fn media_ticket_invalid_or_repeated_cancels_keep_an_early_cancel() {
    let (mut s, _, _, _) = rig(1 << 20);
    let v = s.arrangement_view();
    let intent = s
        .media_intent(
            v.generation,
            v.revision,
            import(s.project().arrangement.tracks[0].id),
        )
        .unwrap();
    // Fill the ring exactly: the early cancel 9 is the oldest entry.
    assert!(!s.cancel_media_ticket(9));
    for ticket in 10..=72 {
        assert!(!s.cancel_media_ticket(ticket));
    }
    assert!(!s.cancel_media_ticket(0));
    assert!(!s.cancel_media_ticket(1 << 53));
    assert!(!s.cancel_media_ticket(10));
    assert!(s.register_media_ticket(9, &intent).is_err());
}

#[test]
fn media_ticket_release_after_replacement_keeps_the_new_imports_ticket() {
    let (mut s, _, _, _) = rig(1 << 20);
    let v = s.arrangement_view();
    let old = s
        .media_intent(
            v.generation,
            v.revision,
            import(s.project().arrangement.tracks[0].id),
        )
        .unwrap();
    s.register_media_ticket(7, &old).unwrap();
    s.new_project().unwrap();
    let v = s.arrangement_view();
    let track = s
        .edit_arrangement(
            v.generation,
            v.revision,
            vec![ArrangementEdit::CreateTrack {
                name: "T".into(),
                color: 0,
            }],
            Instant::now(),
        )
        .unwrap()
        .created_ids[0];
    let v = s.arrangement_view();
    let new = s
        .media_intent(v.generation, v.revision, import(track))
        .unwrap();
    s.register_media_ticket(7, &new).unwrap();
    // The old import finishing late must not release the new project's ticket.
    s.release_media_ticket(7, &old);
    assert!(s.cancel_media_ticket(7));
    assert!(s.check_media_intent(&new).is_err());
    s.release_media_ticket(7, &new);
    assert!(!s.cancel_media_ticket(7));
}

#[test]
fn refused_replacement_preserves_live_media_ticket_and_tombstone() {
    let (mut s, _, _, controller) = rig(1 << 20);
    let v = s.arrangement_view();
    let intent = s
        .media_intent(
            v.generation,
            v.revision,
            import(s.project().arrangement.tracks[0].id),
        )
        .unwrap();
    s.register_media_ticket(1, &intent).unwrap();
    assert!(!s.cancel_media_ticket(2));
    while controller
        .lock()
        .unwrap()
        .send(e::Command::SetTempo { bpm: 140.0 })
        .is_ok()
    {}
    assert!(s.new_project().is_err());
    assert_eq!(s.generation(), v.generation);
    assert!(s.cancel_media_ticket(1), "refusal cleared a live ticket");
    assert!(s.check_media_intent(&intent).is_err());
    assert!(
        s.register_media_ticket(2, &intent).is_err(),
        "refusal cleared a tombstone"
    );
}

#[test]
fn successful_replacement_clears_live_media_ticket_and_tombstone() {
    let (mut s, _, _, _) = rig(1 << 20);
    let v = s.arrangement_view();
    let target = import(s.project().arrangement.tracks[0].id);
    let old = s.media_intent(v.generation, v.revision, target).unwrap();
    s.register_media_ticket(1, &old).unwrap();
    assert!(!s.cancel_media_ticket(2));
    s.new_project().unwrap();

    let v = s.arrangement_view();
    let track = s
        .edit_arrangement(
            v.generation,
            v.revision,
            vec![ArrangementEdit::CreateTrack {
                name: "New track".into(),
                color: 0,
            }],
            Instant::now(),
        )
        .unwrap()
        .created_ids[0];
    let v = s.arrangement_view();
    let current = s
        .media_intent(v.generation, v.revision, import(track))
        .unwrap();
    s.register_media_ticket(1, &current).unwrap();
    s.register_media_ticket(2, &current).unwrap();
}

fn sound(s: &Session) -> Vec<f32> {
    e::render_offline_with(
        e::EngineConfig {
            sample_rate: 48000.0,
        },
        s.checked_export_state().unwrap(),
        &[(0, e::Command::Play)],
        5000,
        64,
    )
}
#[test]
fn original_aliases_distinct_allocations_and_snapshot_lifetime_share_one_budget() {
    let budget = MediaBudget::with_limit(100);
    let a = Arc::new(vec![0u8; 40]);
    budget.original(&a).unwrap();
    budget.original(&a.clone()).unwrap();
    assert_eq!(budget.used(), 40);
    let b = Arc::new(vec![0u8; 40]);
    budget.original(&b).unwrap();
    assert_eq!(budget.used(), 80);
    assert!(budget.reserve(21).is_err());
    let exact = budget.reserve(20).unwrap();
    assert_eq!(budget.used(), 100);
    drop(exact);
    drop(b);
    let snapshot = a.clone();
    drop(a);
    assert_eq!(budget.used(), 40);
    drop(snapshot);
    assert_eq!(budget.used(), 0);
}
#[test]
fn early_decode_and_peak_refusal_release_without_overshoot() {
    let bytes = wav(4096);
    let budget = MediaBudget::with_limit(8192);
    assert!(e::decode_sample_budgeted(&bytes, Some("wav"), 600.0, &budget).is_err());
    assert!(budget.high_water() <= 8192);
    assert_eq!(budget.used(), 0);
    let budget = MediaBudget::with_limit(65536);
    let sample = e::decode_sample_budgeted(&bytes, Some("wav"), 600.0, &budget).unwrap();
    let used = budget.used();
    assert!(used > 0);
    let blocker = budget.reserve(65536 - used).unwrap();
    assert!(e::waveform::PeakPyramid::budgeted(sample.clone(), &budget).is_err());
    assert_eq!(budget.used(), 65536);
    drop(blocker);
    let peaks = e::waveform::PeakPyramid::budgeted(sample, &budget).unwrap();
    assert!(budget.used() > used);
    drop(peaks);
    assert_eq!(budget.used(), 0);
}
#[test]
fn final_publication_fence_rejects_received_results_after_new_revision_cancel_and_supersession() {
    for scenario in 0..7 {
        let (mut s, assets, mut processor, _) = rig(1 << 20);
        let track = s.project().arrangement.tracks[0].id;
        let (intent, prepared) = prepare(&mut s, &assets, import(track), file(128));
        match scenario {
            0 => {
                s.new_project().unwrap();
            }
            1 => {
                let v = s.arrangement_view();
                s.edit_arrangement(
                    v.generation,
                    v.revision,
                    vec![ArrangementEdit::SetTrack {
                        track,
                        name: "Changed".into(),
                        color: 0,
                        mute: false,
                    }],
                    Instant::now(),
                )
                .unwrap();
            }
            2 => {
                s.cancel_media_request(intent.request());
            }
            3 => {
                let (_new, _prepared) = prepare(&mut s, &assets, import(track), file(129));
            }
            5 | 6 => {
                let loaded = Loaded {
                    project: Project::new(),
                    samples: HashMap::new(),
                    warnings: vec![],
                };
                if scenario == 5 {
                    s.open(
                        std::path::Path::new("generated-replacement.grooviq"),
                        loaded,
                        DecodedSamples::default(),
                    )
                    .unwrap();
                } else {
                    s.open_recovered(None, loaded, DecodedSamples::default(), Instant::now())
                        .unwrap();
                }
            }
            _ => {
                let v = s.arrangement_view();
                s.edit_arrangement(
                    v.generation,
                    v.revision,
                    vec![ArrangementEdit::DeleteTrack { track }],
                    Instant::now(),
                )
                .unwrap();
            }
        }
        let before = s.project().clone();
        let view = s.view();
        let usage = s.history_usage();
        assert!(s.publish_media(&intent, prepared, Instant::now()).is_err());
        assert_eq!(s.project(), &before);
        assert_eq!(s.view(), view);
        assert_eq!(s.history_usage(), usage);
        processor.process(&mut [0.0; 128], 2);
    }
}
#[test]
fn import_relink_history_snapshot_retirement_and_original_save_reopen_export() {
    let (mut s, assets, mut processor, c) = rig(1 << 20);
    let track = s.project().arrangement.tracks[0].id;
    let (intent, prepared) = prepare(&mut s, &assets, import(track), file(4800));
    let ack = s.publish_media(&intent, prepared, Instant::now()).unwrap();
    let asset = ack.created_ids[0];
    s.set_play_mode(PlayMode::Song, Instant::now()).unwrap();
    let before = sound(&s);
    assert!(before.iter().any(|x| *x != 0.0));
    processor.process(&mut [0.0; 128], 2);
    let snapshot = s.checked_export_state().unwrap();
    let budget = s.media_budget();
    let used = budget.used();
    let (intent, prepared) = prepare(&mut s, &assets, MediaTarget::Relink { asset }, file(4000));
    s.publish_media(&intent, prepared, Instant::now()).unwrap();
    let after = sound(&s);
    assert_ne!(before, after);
    assert!(s.media_warnings().iter().any(|w| w.contains("provenance")));
    assert!(budget.used() > used);
    let v = s.arrangement_view();
    s.step_project_history(v.generation, v.revision, true, Instant::now())
        .unwrap();
    assert_eq!(sound(&s), before);
    let v = s.arrangement_view();
    s.step_project_history(v.generation, v.revision, false, Instant::now())
        .unwrap();
    assert_eq!(sound(&s), after);
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("audio.grooviq");
    let job = s.begin_save(Some(&path)).unwrap();
    let result = job.write(&d.path().join("backups"));
    s.end_save(&job, result).unwrap();
    let loaded = load_budgeted(&path, &budget).unwrap();
    assert_eq!(*loaded.samples[&asset].bytes, wav(4000));
    let metadata = loaded.project.arrangement.audio_assets[0].clone();
    assert_eq!(
        metadata.source_frames, 4800,
        "relink preserves saved source provenance"
    );
    let decoded = decode_samples_budgeted(&loaded, &budget);
    let report = s.open(&path, loaded, decoded).unwrap();
    assert!(report.warnings.iter().any(|w| w.contains("geometry")));
    assert_eq!(sound(&s), after);
    let export = s.checked_export_state().unwrap();
    let options = e::ExportOptions {
        max_tail_seconds: 0.0,
        ..Default::default()
    };
    let exported = e::export_wav(
        export,
        &options,
        &d.path().join("audio.wav"),
        &mut |_| {},
        &std::sync::atomic::AtomicBool::new(false),
    )
    .unwrap();
    assert!(exported.frames > 0);
    s.new_project().unwrap();
    assert!(
        budget.used() > 0,
        "old save/export/engine retains allocations"
    );
    drop(job);
    drop(snapshot);
    processor.process(&mut [0.0; 128], 2);
    c.lock().unwrap().check_health();
    assert_eq!(budget.used(), 0);
}
#[test]
fn queue_refusal_media_does_not_burn_ids_or_history_and_valid_retry_works() {
    let (mut s, assets, mut processor, c) = rig(1 << 20);
    let track = s.project().arrangement.tracks[0].id;
    let (intent, prepared) = prepare(&mut s, &assets, import(track), file(128));
    while c
        .lock()
        .unwrap()
        .send(e::Command::SetTempo { bpm: 140.0 })
        .is_ok()
    {}
    let before = s.project().clone();
    let usage = s.history_usage();
    assert!(
        s.publish_media(&intent, prepared.clone(), Instant::now())
            .is_err()
    );
    assert_eq!(s.project(), &before);
    assert_eq!(s.history_usage(), usage);
    processor.process(&mut [0.0; 128], 2);
    s.publish_media(&intent, prepared, Instant::now()).unwrap();
    assert_eq!(s.project().arrangement.clips.len(), 1);
}
#[test]
fn original_read_and_embedded_load_reserve_before_growth() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("generated.wav");
    std::fs::write(&path, wav(128)).unwrap();
    let tiny = MediaBudget::with_limit(100);
    assert!(read_sample_file_budgeted(&path, &tiny).is_err());
    assert_eq!(tiny.used(), 0);
    assert!(tiny.high_water() <= 100);
    let shared = MediaBudget::with_limit(4096);
    let original = read_sample_file_budgeted(&path, &shared).unwrap();
    let mut p = Project::new();
    p.arrangement.audio_assets.push(AudioAsset {
        id: 1,
        sample: SampleRef {
            path: "original.wav".into(),
            file: None,
        },
        source_rate: 48000,
        source_frames: 128,
        original_tempo: None,
        original_key: None,
    });
    p.next_id = 2;
    let zip = d.path().join("p.grooviq");
    save(&p, &HashMap::from([(1, original)]), &zip).unwrap();
    assert!(load_budgeted(&zip, &tiny).is_err());
    assert_eq!(tiny.used(), 0);
}

#[test]
fn removed_asset_history_pins_media_until_eviction_and_retired_bank_release() {
    let (mut s, assets, mut processor, c) = rig(1 << 20);
    let track = s.project().arrangement.tracks[0].id;
    let (intent, prepared) = prepare(&mut s, &assets, import(track), file(1024));
    let ack = s.publish_media(&intent, prepared, Instant::now()).unwrap();
    let asset = ack.created_ids[0];
    let clip = ack.created_ids[1];
    processor.process(&mut [0.0; 128], 2);
    c.lock().unwrap().check_health();
    let budget = s.media_budget();
    let usage = budget.used();
    let v = s.arrangement_view();
    s.edit_arrangement(
        v.generation,
        v.revision,
        vec![
            ArrangementEdit::DeleteClip { clip },
            ArrangementEdit::DeleteAudioAsset { asset },
        ],
        Instant::now(),
    )
    .unwrap();
    assert_eq!(budget.used(), usage);
    let v = s.arrangement_view();
    s.step_project_history(v.generation, v.revision, true, Instant::now())
        .unwrap();
    assert!(s.waveform_source(s.generation(), asset).is_ok());
    let v = s.arrangement_view();
    s.step_project_history(v.generation, v.revision, false, Instant::now())
        .unwrap();
    s.set_history_limits(HistoryLimits {
        steps: 1,
        ..Default::default()
    });
    let v = s.arrangement_view();
    s.edit_arrangement(
        v.generation,
        v.revision,
        vec![ArrangementEdit::CreateTrack {
            name: "Evict".into(),
            color: 0,
        }],
        Instant::now(),
    )
    .unwrap();
    processor.process(&mut [0.0; 128], 2);
    c.lock().unwrap().check_health();
    assert_eq!(budget.used(), 0);
}
#[test]
fn cache_hit_alias_near_quota_uses_existing_decoded_and_peak_allocations() {
    let budget = MediaBudget::with_limit(1 << 20);
    let assets = AudioAssets::with_budget(budget.clone());
    let original = file(1024);
    let first = assets
        .submit(0, 1, 1, original.clone())
        .unwrap()
        .receive()
        .unwrap();
    let used = budget.used();
    let block = budget.reserve((1 << 20) - used).unwrap();
    let second = assets.submit(0, 2, 2, original).unwrap().receive().unwrap();
    assert!(Arc::ptr_eq(&first.peaks, &second.peaks));
    assert_eq!(budget.used(), 1 << 20);
    drop(block);
    drop(first);
    drop(second);
    assert_eq!(budget.used(), 0);
}

#[test]
fn generated_flac_import_preserves_original_and_waveform_actual_geometry() {
    let (mut s, assets, _, _) = rig(1 << 20);
    let track = s.project().arrangement.tracks[0].id;
    let bytes = Arc::new(include_bytes!("../../engine/tests/data/blip.flac").to_vec());
    let (intent, prepared) = prepare(
        &mut s,
        &assets,
        import(track),
        SampleFile {
            name: "generated.flac".into(),
            bytes: bytes.clone(),
        },
    );
    let ack = s.publish_media(&intent, prepared, Instant::now()).unwrap();
    let asset = ack.created_ids[0];
    let (sample, peaks) = s.waveform_source(s.generation(), asset).unwrap();
    assert_eq!(sample.rate, 44100.0);
    assert_eq!(sample.len(), 4410);
    let packet = peaks
        .unwrap()
        .encode(s.generation(), 123, asset, 0, sample.len(), 16)
        .unwrap();
    assert_eq!(&packet[..4], b"WFP1");
    assert_eq!(u64::from_le_bytes(packet[24..32].try_into().unwrap()), 4410);
    assert_eq!(packet.len(), 64 + 16 * 16);
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("flac.grooviq");
    let job = s.begin_save(Some(&path)).unwrap();
    job.write(&d.path().join("backups")).unwrap();
    assert_eq!(load(&path).unwrap().samples[&asset].bytes, bytes);
}
#[test]
fn combined_live_channel_and_asset_quota_cannot_be_evaded_by_new_project() {
    let (mut s, assets, mut processor, c) = rig(1 << 20);
    let track = s.project().arrangement.tracks[0].id;
    let original = file(1024);
    let sample =
        e::decode_sample_budgeted(&original.bytes, Some("wav"), 600.0, &s.media_budget()).unwrap();
    let own = s
        .add_channel(
            std::path::Path::new("channel.wav"),
            original.clone(),
            sample.clone(),
            Instant::now(),
        )
        .unwrap();
    assert_eq!(own.channels.len(), 1);
    let charged = s.media_budget().used();
    assert!(charged >= original.bytes.capacity() + sample.l.capacity() * 8);
    let (intent, prepared) = prepare(&mut s, &assets, import(track), original);
    assert!(
        !Arc::ptr_eq(&sample, prepared.peaks.sample()),
        "independent decode is a distinct allocation"
    );
    s.publish_media(&intent, prepared, Instant::now()).unwrap();
    let budget = s.media_budget();
    assert!(budget.used() > charged);
    let snapshot = s.export_state().unwrap();
    s.new_project().unwrap();
    assert!(budget.used() > 0);
    drop(snapshot);
    drop(sample);
    processor.process(&mut [0.0; 128], 2);
    c.lock().unwrap().check_health();
    assert_eq!(budget.used(), 0);
}

#[test]
fn failed_media_limit_import_is_atomic_and_later_small_import_succeeds() {
    let (mut s, assets, _, _) = rig(8192);
    let track = s.project().arrangement.tracks[0].id;
    let before = s.project().clone();
    let v = s.arrangement_view();
    let intent = s
        .media_intent(v.generation, v.revision, import(track))
        .unwrap();
    let request = assets.submit_cancellable(
        0,
        intent.key(),
        intent.request(),
        file(4096),
        intent.cancellation(),
    );
    assert!(request.is_err() || request.unwrap().receive().is_err());
    assert_eq!(s.project(), &before);
    let (intent, prepared) = prepare(&mut s, &assets, import(track), file(32));
    s.publish_media(&intent, prepared, Instant::now()).unwrap();
    assert_eq!(s.project().arrangement.clips.len(), 1);
}

#[test]
fn later_busy_submission_does_not_cancel_accepted_session_request() {
    let (mut s, assets, _, _) = rig(65536);
    let track = s.project().arrangement.tracks[0].id;
    let (intent, prepared) = prepare(&mut s, &assets, import(track), file(128));
    let budget = s.media_budget();
    let used = budget.used();
    let hold = budget.reserve(65536 - used).unwrap();
    let v = s.arrangement_view();
    let later = s
        .media_intent(v.generation, v.revision, import(track))
        .unwrap();
    let refused = assets.submit_cancellable(
        0,
        later.key(),
        later.request(),
        file(129),
        later.cancellation(),
    );
    assert!(refused.is_err());
    drop(hold);
    s.publish_media(&intent, prepared, Instant::now()).unwrap();
    assert_eq!(s.project().arrangement.clips.len(), 1);
}
#[test]
fn decoder_quota_failure_on_embedded_open_is_refusal_not_missing_media_repair() {
    let loaded = Loaded {
        project: Project::new(),
        samples: HashMap::new(),
        warnings: vec![],
    };
    assert!(decode_samples_budgeted_checked(&loaded, &MediaBudget::with_limit(0)).is_ok());
    let mut project = Project::new();
    project.arrangement.audio_assets.push(AudioAsset {
        id: 1,
        sample: SampleRef {
            path: "large.wav".into(),
            file: None,
        },
        source_rate: 48000,
        source_frames: 4096,
        original_tempo: None,
        original_key: None,
    });
    project.next_id = 2;
    let loaded = Loaded {
        project,
        samples: HashMap::from([(1, file(4096))]),
        warnings: vec![],
    };
    let budget = MediaBudget::with_limit(10000);
    assert!(decode_samples_budgeted_checked(&loaded, &budget).is_err());
    assert!(budget.high_water() <= 10000);
}

#[test]
fn older_file_read_cannot_supersede_a_newer_accepted_request_even_after_failure_cancel() {
    let (mut s, assets, _, _) = rig(1 << 20);
    let track = s.project().arrangement.tracks[0].id;
    let v = s.arrangement_view();
    let older = s
        .media_intent(v.generation, v.revision, import(track))
        .unwrap();
    let newer = s
        .media_intent(v.generation, v.revision, import(track))
        .unwrap();
    let request = assets
        .submit_cancellable(
            0,
            newer.key(),
            newer.request(),
            file(128),
            newer.cancellation(),
        )
        .unwrap();
    s.accept_media_request(&newer).unwrap();
    s.cancel_media_request(newer.request());
    assert!(s.check_media_intent(&older).is_err());
    drop(request);
}

fn float_wav(path: &std::path::Path) -> Vec<f32> {
    let bytes = std::fs::read(path).unwrap();
    let mut at = 12;
    while at + 8 <= bytes.len() {
        let n = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize;
        if &bytes[at..at + 4] == b"data" {
            return bytes[at + 8..at + 8 + n]
                .as_chunks::<4>()
                .0
                .iter()
                .map(|c| f32::from_le_bytes(*c))
                .collect();
        }
        at += 8 + n + (n & 1);
    }
    panic!("missing WAV data")
}
#[test]
fn final_generated_song_native_media_history_automation_export_and_crash_recovery() {
    use grooviq_project::{
        autosave::{AutosaveTick, autosave_tick},
        pattern_edit::PatternEdit,
        recovery::RecoveryDir,
        session::Edit,
    };
    let (mut s, assets, mut processor, c) = rig(8 << 20);
    let track = s.project().arrangement.tracks[0].id;
    let (intent, prepared) = prepare(&mut s, &assets, import(track), file(4800));
    let imported = s.publish_media(&intent, prepared, Instant::now()).unwrap();
    let asset = imported.created_ids[0];
    s.apply(Edit::SetTempo { bpm: 120.0 }, Instant::now())
        .unwrap();
    let channel = s
        .add_synth_channel("Init", Instant::now())
        .unwrap()
        .channels[0]
        .id;
    s.apply(Edit::ToggleStep { channel, step: 0 }, Instant::now())
        .unwrap();
    let patterns = s.patterns();
    s.edit_patterns(
        patterns.generation,
        patterns.revision,
        PatternEdit::Duplicate { pattern: 0 },
        Instant::now(),
    )
    .unwrap();
    let second = s.project().patterns[1].id;
    let v = s.arrangement_view();
    let ack = s
        .edit_arrangement(
            v.generation,
            v.revision,
            vec![
                ArrangementEdit::CreateClip {
                    track,
                    name: "Linked1".into(),
                    start_tick: 0,
                    muted: false,
                    content: ClipContent::Pattern {
                        pattern: 0,
                        offset_tick: 0,
                        length_ticks: 1920,
                    },
                },
                ArrangementEdit::CreateClip {
                    track,
                    name: "Linked2".into(),
                    start_tick: 1920,
                    muted: false,
                    content: ClipContent::Pattern {
                        pattern: 0,
                        offset_tick: 0,
                        length_ticks: 1920,
                    },
                },
                ArrangementEdit::CreateClip {
                    track,
                    name: "Independent".into(),
                    start_tick: 0,
                    muted: false,
                    content: ClipContent::Pattern {
                        pattern: second,
                        offset_tick: 0,
                        length_ticks: 960,
                    },
                },
                ArrangementEdit::CreateClip {
                    track,
                    name: "Audible pan".into(),
                    start_tick: 0,
                    muted: false,
                    content: ClipContent::Automation {
                        target: AutomationTarget::ChannelPan { channel },
                        priority: 0,
                        offset_tick: 0,
                        length_ticks: 3840,
                        points: vec![AutomationPoint {
                            tick: 0,
                            value: 1.0,
                            mode: SegmentMode::Hold,
                        }]
                        .into(),
                    },
                },
                ArrangementEdit::SetLoop {
                    region: Some(LoopRegion {
                        start_tick: 480,
                        end_tick: 1920,
                        enabled: true,
                    }),
                },
            ],
            Instant::now(),
        )
        .unwrap();
    let automation = *ack.created_ids.last().unwrap();
    s.set_play_mode(PlayMode::Song, Instant::now()).unwrap();
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("acceptance.grooviq");
    let job = s.begin_save(Some(&path)).unwrap();
    let mut project = job.project.clone();
    project.arrangement.audio_assets[0].original_tempo = Some(123.0);
    project.arrangement.audio_assets[0].original_key = Some(ProjectKey {
        root: 3,
        scale: "minor".into(),
    });
    let samples = job.samples.clone();
    s.end_save(&job, job.write(&d.path().join("backups")))
        .unwrap();
    save(&project, &samples, &path).unwrap();
    let loaded = load_budgeted(&path, &s.media_budget()).unwrap();
    let decoded = decode_samples_budgeted_checked(&loaded, &s.media_budget()).unwrap();
    s.open(&path, loaded, decoded).unwrap();
    let expected_project = s.project().clone();
    let state = s.checked_export_state().unwrap();
    let mut whole = state.clone();
    whole.song_loop = None;
    let expected = e::render_offline_with(
        e::EngineConfig {
            sample_rate: 48000.0,
        },
        whole,
        &[(0, e::Command::Play)],
        96000,
        127,
    );
    assert!(expected.iter().any(|v| *v != 0.0));
    // With audio finished and a sustained synth note still sounding, full pan changes
    // the intended channel's actual left/right samples, not just its compiled target.
    let energy = |data: &[f32], ch: usize| {
        data[12000..24000]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|f| f[ch].abs() as f64)
            .sum::<f64>()
    };
    assert!(energy(&expected, 1) > energy(&expected, 0) * 1.2);
    let v = s.arrangement_view();
    s.edit_arrangement(
        v.generation,
        v.revision,
        vec![ArrangementEdit::SetClip {
            clip: automation,
            name: "Audible pan".into(),
            muted: true,
        }],
        Instant::now(),
    )
    .unwrap();
    let muted = sound(&s);
    let v = s.arrangement_view();
    s.step_project_history(v.generation, v.revision, true, Instant::now())
        .unwrap();
    let mut restored = s.checked_export_state().unwrap();
    restored.song_loop = None;
    assert_eq!(
        e::render_offline_with(
            e::EngineConfig {
                sample_rate: 48000.0
            },
            restored,
            &[(0, e::Command::Play)],
            96000,
            64
        ),
        expected
    );
    assert_ne!(muted[..2000], expected[..2000]);
    let (whole, region) = s.export_selection(false).unwrap();
    assert!(region.is_none());
    let options = e::ExportOptions {
        format: e::WavFormat::Float32,
        max_tail_seconds: 0.0,
        ..Default::default()
    };
    let whole_path = d.path().join("whole.wav");
    e::export_wav(
        whole,
        &options,
        &whole_path,
        &mut |_| {},
        &std::sync::atomic::AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(float_wav(&whole_path), expected);
    let (mut region_state, region) = s.export_selection(true).unwrap();
    let region = region.unwrap();
    region_state.song_loop = None;
    let region_expected = e::render_offline_with(
        e::EngineConfig {
            sample_rate: 48000.0,
        },
        region_state,
        &[
            (0, e::Command::Play),
            (
                0,
                e::Command::Seek {
                    tick: region.start_tick,
                },
            ),
        ],
        36000,
        64,
    );
    let (state, region) = s.export_selection(true).unwrap();
    let region_path = d.path().join("region.wav");
    e::export_wav(
        state,
        &e::ExportOptions {
            song_region: region,
            ..options
        },
        &region_path,
        &mut |_| {},
        &std::sync::atomic::AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(float_wav(&region_path), region_expected);
    // Structural edit schedules autosave; simulate a crash after the actual tick, then
    // recover the generated project and compare original bytes/metadata/mode/sound.
    let now = Instant::now();
    let v = s.arrangement_view();
    s.edit_arrangement(
        v.generation,
        v.revision,
        vec![ArrangementEdit::SetTrack {
            track,
            name: "Recovered".into(),
            color: 2,
            mute: false,
        }],
        now,
    )
    .unwrap();
    let expected_arrangement = s.project().arrangement.clone();
    processor.process(&mut [0.0; 128], 2);
    c.lock().unwrap().check_health();
    let session = Mutex::new(s);
    let root = d.path().join("recovery");
    let (dir, old) = RecoveryDir::start(&root).unwrap();
    assert!(old.is_empty());
    let recovery = Mutex::new(Some(dir));
    assert!(matches!(
        autosave_tick(&session, &recovery, now + std::time::Duration::from_secs(3)),
        AutosaveTick::Written(_)
    ));
    drop(recovery);
    let (dir, found) = RecoveryDir::start(&root).unwrap();
    assert_eq!(found.len(), 1);
    let found = &found[0];
    let loaded = load_budgeted(&found.file, &session.lock().unwrap().media_budget()).unwrap();
    assert_eq!(*loaded.samples[&asset].bytes, wav(4800));
    assert_eq!(
        loaded.project.arrangement.audio_assets[0].original_tempo,
        Some(123.0)
    );
    assert_eq!(
        loaded.project.arrangement.audio_assets[0].original_key,
        expected_project.arrangement.audio_assets[0].original_key
    );
    let mut s = session.lock().unwrap();
    let decoded = decode_samples_budgeted_checked(&loaded, &s.media_budget()).unwrap();
    s.open_recovered(found.original.as_deref(), loaded, decoded, Instant::now())
        .unwrap();
    assert_eq!(s.project().arrangement, expected_arrangement);
    assert_eq!(s.project().play_mode, PlayMode::Song);
    let mut state = s.checked_export_state().unwrap();
    state.song_loop = None;
    assert_eq!(
        e::render_offline_with(
            e::EngineConfig {
                sample_rate: 48000.0
            },
            state,
            &[(0, e::Command::Play)],
            96000,
            64
        ),
        expected
    );
    drop(s);
    dir.clean_exit().unwrap();
}

#[test]
fn replacing_a_sampler_keeps_both_versions_charged_until_the_inverse_leaves_history() {
    use grooviq_project::session::Edit;
    use std::path::Path;
    let (mut session, _, mut processor, controller) = rig(1 << 20);
    let budget = session.media_budget();
    let now = Instant::now();
    let first = file(4096);
    let sample = e::decode_sample_budgeted(&first.bytes, Some("wav"), 600.0, &budget).unwrap();
    let old_data = Arc::downgrade(&first.bytes);
    let old_pcm = Arc::downgrade(&sample);
    let id = session
        .add_channel(Path::new("first.wav"), first, sample, now)
        .unwrap()
        .channels[0]
        .id;
    let first_bytes = budget.used();
    let second = file(8192);
    let next = e::decode_sample_budgeted(&second.bytes, Some("wav"), 600.0, &budget).unwrap();
    let drain = |p: &mut e::AudioProcessor| {
        p.process(&mut [0.0; 1024], 2);
        controller.lock().unwrap().check_health();
    };
    drain(&mut processor);
    let before = session.history_head(true);
    session.set_precommit_validator(Some(Arc::new(|_| Err("writer refused".into()))));
    assert!(
        session
            .set_channel_sample(
                id,
                Path::new("second.wav"),
                second.clone(),
                next.clone(),
                now
            )
            .is_err()
    );
    assert_eq!(session.history_head(true), before);
    assert!(Arc::ptr_eq(
        &session.sample(id).unwrap(),
        &old_pcm.upgrade().unwrap()
    ));
    session.set_precommit_validator(None);
    session
        .set_channel_sample(id, Path::new("second.wav"), second, next.clone(), now)
        .unwrap();
    drain(&mut processor);
    let both = budget.used();
    assert!(both > first_bytes);
    for undo in [true, false] {
        let v = session.arrangement_version();
        session
            .step_project_history(v.generation, v.revision, undo, now)
            .unwrap();
        drain(&mut processor);
        let expected = if undo {
            old_pcm.upgrade().unwrap()
        } else {
            next.clone()
        };
        assert!(Arc::ptr_eq(&session.sample(id).unwrap(), &expected));
        assert_eq!(budget.used(), both);
    }
    session.set_history_limits(HistoryLimits {
        steps: 1,
        ..HistoryLimits::default()
    });
    session.apply(Edit::SetTempo { bpm: 123.0 }, now).unwrap();
    drain(&mut processor);
    assert!(old_data.upgrade().is_none() && old_pcm.upgrade().is_none());
    assert_eq!(budget.used(), both - first_bytes);
    assert!(Arc::ptr_eq(&session.sample(id).unwrap(), &next));
}

#[test]
fn a_direct_master_hold_survives_rename_audio_import_and_channel_removal() {
    use grooviq_project::{
        mixer::{Level, MASTER},
        mixer_edit::FaderMove,
        session::Edit,
    };
    let (mut s, assets, mut p, c) = rig(1 << 22);
    let mut project = s.project().clone();
    let channel = project.take_id().unwrap();
    project.channels.push(
        serde_json::from_value(serde_json::json!({
            "id": channel, "name": "Loaded", "instrument": "synth"
        }))
        .unwrap(),
    );
    let loaded = Loaded {
        project,
        samples: Default::default(),
        warnings: vec![],
    };
    let decoded = decode_samples(&loaded);
    s.open("legacy.grooviq".as_ref(), loaded, decoded).unwrap();
    let now = Instant::now();
    let generation = s.generation();
    let track = s.project().arrangement.tracks[0].id;
    assert_eq!(
        c.lock().unwrap().state().mix,
        e::mixer::MixSetup::LegacyDirect
    );
    s.fader_live(generation, MASTER, FaderMove::Level(Some(Level::Db(-9.))))
        .unwrap();
    let heard = || {
        let c = c.lock().unwrap();
        let e::mixer::MixSetup::Controlled { mix, .. } = &c.state().mix else {
            panic!("lost routing")
        };
        *mix.gains
            .iter()
            .find(|g| g.track == e::mixer::MASTER)
            .unwrap()
    };
    let held = heard();
    assert!(held.left > 0. && held.left < 0.4);
    s.edit_arrangement(
        generation,
        s.arrangement_view().revision,
        vec![ArrangementEdit::SetTrack {
            track,
            name: "Renamed".into(),
            color: 0,
            mute: false,
        }],
        now,
    )
    .unwrap();
    assert_eq!(heard(), held);
    let (intent, prepared) = prepare(&mut s, &assets, import(track), file(4800));
    s.publish_media(&intent, prepared, now).unwrap();
    assert_eq!(heard(), held);
    s.apply(Edit::RemoveChannel { channel }, now).unwrap();
    assert_eq!(heard(), held);
    p.process(&mut [0.; 1024], 2);
    assert!(c.lock().unwrap().check_health().is_empty());
}
