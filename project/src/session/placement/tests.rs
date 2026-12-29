use super::*;
use crate::{arrangement_edit::ArrangementEdit, pattern_edit::PatternEdit};
use grooviq_engine::{
    EngineConfig, MAX_SAMPLE_SECONDS, decode_sample, engine, waveform::PeakPyramid,
};
use std::sync::atomic::Ordering;

fn session() -> Session {
    let (controller, _processor) = engine(EngineConfig {
        sample_rate: 48000.0,
    });
    Session::new(Arc::new(Mutex::new(controller)))
}

fn sound() -> (crate::SampleFile, Arc<SampleBuf>) {
    let mut bytes = b"RIFF".to_vec();
    bytes.extend(548_u32.to_le_bytes());
    bytes.extend(b"WAVEfmt ");
    bytes.extend(16_u32.to_le_bytes());
    bytes.extend([1, 0, 1, 0]);
    bytes.extend(48000_u32.to_le_bytes());
    bytes.extend(96000_u32.to_le_bytes());
    bytes.extend([2, 0, 16, 0]);
    bytes.extend(b"data");
    bytes.extend(512_u32.to_le_bytes());
    for _ in 0..256 {
        bytes.extend(16384_i16.to_le_bytes());
    }
    let sample = decode_sample(&bytes, Some("wav"), MAX_SAMPLE_SECONDS).unwrap();
    (
        crate::SampleFile {
            name: "Bell 04.WaV".into(),
            bytes: Arc::new(bytes),
        },
        Arc::new(sample),
    )
}

fn clip(s: &Session) -> Arc<PreparedAudio> {
    let (file, sample) = sound();
    let budget = s.media_budget();
    budget.original(&file.bytes).unwrap();
    let peaks = PeakPyramid::try_budgeted(sample, &budget).unwrap();
    Arc::new(PreparedAudio::from_browser(file, peaks))
}

fn track(s: &mut Session) -> u32 {
    s.edit_arrangement(
        s.generation,
        s.arrangement_revision,
        vec![ArrangementEdit::CreateTrack {
            name: "Target".into(),
            color: 0,
        }],
        Instant::now(),
    )
    .unwrap()
    .created_ids[0]
}

fn place(s: &mut Session, hit: Option<(u32, u32)>) -> Result<SamplerPlacement, SessionError> {
    let (file, sample) = sound();
    s.place_sampler(s.generation, file, sample, hit, Instant::now())
}

fn history(s: &mut Session, undo: bool) {
    let head = s.history_head(undo).unwrap();
    s.step_history_head(s.generation, undo, &head.token, Instant::now())
        .unwrap();
}

#[test]
fn enter_and_ordinary_add_use_the_same_defaults_and_one_undo() {
    let mut direct = session();
    let mut browser = session();
    for s in [&mut direct, &mut browser] {
        s.add_synth_channel("Init", Instant::now()).unwrap();
    }
    let (file, sample) = sound();
    let path = Path::new("pack").join(&file.name);
    let ordinary = direct
        .add_channel(&path, file, sample, Instant::now())
        .unwrap();
    let revision = browser.patterns().revision;
    let added = place(&mut browser, None).unwrap();
    assert!(added.pattern.is_none());
    assert_eq!(browser.patterns().revision, revision);
    assert_eq!(added.view.pattern_revision, revision);
    assert_eq!(
        direct.project.channels[1].sample.as_ref().unwrap().path,
        path
    );
    let row = &ordinary.channels[1];
    assert_eq!(row.name, "Bell 04");
    assert_eq!(row.color, 1);
    assert_eq!(row.kind, ChannelKind::Sampler);
    assert_eq!(row.mixer_number, Some(2));
    assert_eq!(row.id, added.view.channels[1].id);
    assert_eq!(row.color, added.view.channels[1].color);
    assert_eq!(row.name, added.view.channels[1].name);
    assert_eq!(row.mixer_track, added.view.channels[1].mixer_track);
    assert_eq!(browser.project.mixer, direct.project.mixer);
    for s in [&mut direct, &mut browser] {
        assert!(s.current().notes.is_empty());
        assert_eq!(s.history_usage().0, 2);
        history(s, true);
        assert_eq!(s.project.channels.len(), 1);
        assert_eq!(s.project.mixer.tracks.len(), 2);
        assert!(s.files.is_empty() && s.decoded.is_empty());
    }
}

#[test]
fn undo_removes_later_hit_then_volume_then_placement_then_settled_control() {
    let mut s = session();
    let now = Instant::now();
    let original = s.project.bpm;
    s.tempo_live(0, Some(91.0)).unwrap();
    assert!(s.history_head(true).is_none());
    s.apply(Edit::SetTempo { bpm: 91.0 }, now).unwrap();
    let control = s.history_head(true).unwrap();
    let before = s.pattern_stamp();
    let result = place(&mut s, Some((before.pattern_id, 3))).unwrap();
    let id = result.view.channels[0].id;
    let track = result.view.channels[0].mixer_track.unwrap();
    let sample = s.sample(id).unwrap();
    let added = s.history_head(true).unwrap();
    assert_ne!(control.token, added.token);
    assert!(s.step_history_head(0, true, &control.token, now).is_err());
    assert_eq!(s.history_usage().0, 2);
    assert_eq!(result.view.notes_revision, before.revision + 1);
    assert_eq!(result.view.pattern_revision, s.patterns().revision);
    assert_eq!(s.current().notes[0].tick, 3 * STEP_TICKS);
    assert_eq!(s.project.mixer.tracks[1].id, track);
    s.apply(
        Edit::SetChannelMix {
            channel: id,
            volume: 0.25,
            pan: 0.,
            mute: false,
            solo: false,
        },
        now,
    )
    .unwrap();
    s.apply(
        Edit::ToggleStep {
            channel: id,
            step: 5,
        },
        now,
    )
    .unwrap();
    assert_eq!(s.current().notes[0].velocity, s.current().notes[1].velocity);
    history(&mut s, true);
    assert_eq!(s.current().notes.len(), 1);
    assert_eq!(s.project.channels[0].volume, 0.25);
    history(&mut s, true);
    assert_eq!(s.project.channels[0].volume, 1.0);
    assert_eq!(s.history_head(true).unwrap().token, added.token);
    history(&mut s, true);
    assert!(s.project.channels.is_empty() && s.current().notes.is_empty());
    assert!(s.files.is_empty() && s.decoded.is_empty());
    assert!(s.project.mixer.sources.is_empty());
    assert_eq!(s.project.mixer.tracks.len(), 1);
    assert_eq!(s.history_head(true).unwrap().token, control.token);
    history(&mut s, true);
    assert_eq!(s.project.bpm, original);
    history(&mut s, false);
    history(&mut s, false);
    assert!(Arc::ptr_eq(&s.sample(id).unwrap(), &sample));
    assert_eq!(s.current().notes.len(), 1);
    assert_eq!(s.view().channels[0].mixer_track, Some(track));
    assert_eq!(s.project.bpm, 91.0);
}

#[test]
fn captured_pattern_can_be_renamed_and_left_without_retargeting_the_hit() {
    let mut s = session();
    let now = Instant::now();
    let target = s.current().id;
    let other = s
        .edit_patterns(0, 0, PatternEdit::Create { name: "B".into() }, now)
        .unwrap()
        .patterns[1]
        .id;
    s.edit_patterns(
        0,
        s.patterns_revision,
        PatternEdit::Select { pattern: other },
        now,
    )
    .unwrap();
    s.edit_patterns(
        0,
        s.patterns_revision,
        PatternEdit::Rename {
            pattern: target,
            name: "New A".into(),
        },
        now,
    )
    .unwrap();
    let selected = s.pattern_stamp();
    let revision = s.patterns_revision;
    let placed = place(&mut s, Some((target, 2))).unwrap();
    let hit = placed.pattern.unwrap();
    assert_eq!((hit.id, hit.name.as_str()), (target, "New A"));
    assert_eq!(placed.view.pattern_revision, revision + 1);
    assert_eq!(hit.revision, s.project.patterns[0].revision);
    assert_eq!(hit.steps, s.project.patterns[0].steps);
    assert_eq!(s.project.patterns[0].notes.len(), 1);
    for (undo, count) in [(true, 0), (false, 1)] {
        history(&mut s, undo);
        assert_eq!(s.pattern_stamp(), selected);
        assert!(s.current().notes.is_empty());
        assert_eq!(s.project.patterns[0].notes.len(), count);
    }
}

#[test]
fn exhausted_mixer_still_adds_with_a_master_notice_and_undo() {
    for dest in [None, Some((0, 0))] {
        let (controller, mut processor) = engine(EngineConfig {
            sample_rate: 48000.0,
        });
        let mut s = Session::new(Arc::new(Mutex::new(controller)));
        let mut project = Project::new();
        use crate::mixer::{Mode, Track};
        let count = grooviq_engine::mixer::Budget::default().nodes as u32 - 4;
        let mixer = &mut project.mixer;
        mixer.mode = Mode::Routed;
        mixer.tracks.extend((1..count).map(|id| Track {
            id,
            name: format!("Bus {id}"),
            output: Some(0),
            ..Track::master()
        }));
        mixer.next_track_id = count;
        let old = mixer.clone();
        s.open(
            Path::new("full.grooviq"),
            Loaded {
                project,
                samples: HashMap::new(),
                warnings: vec![],
            },
            Default::default(),
        )
        .unwrap();
        processor.process(&mut [0.0; 128], 2);
        let added = place(&mut s, dest).unwrap();
        assert_eq!(added.view.mixer_fallback, Some(added.view.channels[0].id));
        assert_eq!(s.project.mixer, old);
        assert_eq!(s.current().notes.len(), usize::from(dest.is_some()));
        assert_eq!(s.history_usage().0, 1);
        processor.process(&mut [0.0; 128], 2);
        history(&mut s, true);
        assert!(s.project.channels.is_empty() && s.current().notes.is_empty());
        // The retiring source occupies the last graph slot until the fade ends.
        processor.process(&mut [0.0; 1024], 2);
        lock(&s.controller).check_health();
        history(&mut s, false);
        assert_eq!(s.project.mixer, old);
        assert_eq!(s.current().notes.len(), usize::from(dest.is_some()));
    }
}

#[test]
fn refused_sampler_keeps_redo_routing_and_the_live_project() {
    let mut s = session();
    s.apply(Edit::SetTempo { bpm: 93.0 }, Instant::now())
        .unwrap();
    history(&mut s, true);
    let redo = s.history_head(false).unwrap();
    let before = s.project.clone();
    let view = s.view();
    let (file, sample) = sound();
    assert!(matches!(
        s.place_sampler(1, file, sample, None, Instant::now()),
        Err(SessionError::ProjectReplaced)
    ));
    assert!(matches!(
        place(&mut s, Some((777, 0))),
        Err(SessionError::Pattern(PatternError::UnknownPattern(777)))
    ));
    let end = s.current().steps;
    assert!(matches!(
        place(&mut s, Some((0, end))),
        Err(SessionError::StepOutOfRange { .. })
    ));
    s.set_precommit_validator(Some(Arc::new(|_| Err("injected refusal".into()))));
    assert!(place(&mut s, Some((0, 3))).is_err());
    s.set_precommit_validator(None);
    s.set_history_limits(crate::HistoryLimits {
        steps: 0,
        ..Default::default()
    });
    assert!(place(&mut s, None).is_err());
    s.set_history_limits(Default::default());
    assert_eq!(s.project, before);
    assert_eq!(s.view(), view);
    assert!(s.files.is_empty() && s.decoded.is_empty());
    assert_eq!(s.media_budget().used(), 0);
    assert_eq!(s.history_head(false), Some(redo));
    history(&mut s, false);
    assert_eq!(s.project.bpm, 93.);
}

#[test]
fn a_browser_clip_preserves_the_pending_import_and_has_one_history_item() {
    let mut s = session();
    let id = track(&mut s);
    let before = s.history_head(true).unwrap();
    let pending = s
        .media_intent(
            0,
            s.arrangement_revision,
            MediaTarget::Import {
                track: id,
                start_tick: 0,
                name: "other".into(),
            },
        )
        .unwrap();
    s.accept_media_request(&pending).unwrap();
    let prepared = clip(&s);
    let ack = s
        .place_clip(0, id, 960, prepared.clone(), Instant::now())
        .unwrap();
    assert_ne!(before.token, s.history_head(true).unwrap().token);
    let asset = ack.created_ids[0];
    let row = &s.project.arrangement.clips[0];
    assert_eq!(
        (row.id, row.track, row.start_tick, row.name.as_str()),
        (ack.created_ids[1], id, 960, "Bell 04")
    );
    assert_eq!(s.pending_media_requests(), vec![pending.request()]);
    assert!(!pending.cancellation().load(Ordering::Acquire));
    assert_eq!(
        s.publish_media(&pending, prepared.clone(), Instant::now())
            .unwrap_err(),
        "Stale arrangement revision; reload arrangement"
    );
    assert!(s.cancel_media_request(pending.request()));
    assert_eq!(s.history_usage().0, 2);
    history(&mut s, true);
    assert_eq!(s.history_head(true), Some(before));
    assert!(
        s.project.arrangement.audio_assets.is_empty() && s.project.arrangement.clips.is_empty()
    );
    assert!(
        !s.files.contains_key(&asset)
            && !s.decoded.contains_key(&asset)
            && !s.media_peaks.contains_key(&asset)
    );
    history(&mut s, false);
    assert_eq!(s.project.arrangement.clips.len(), 1);
    assert!(Arc::ptr_eq(&s.media_peaks[&asset], &prepared.peaks));
    assert!(Arc::ptr_eq(
        &s.files[&asset].bytes,
        &prepared.original.bytes
    ));
}

#[test]
fn failed_clip_leaves_pending_playlist_request_and_redo_intact() {
    let mut s = session();
    let id = track(&mut s);
    s.apply(Edit::SetTempo { bpm: 94.0 }, Instant::now())
        .unwrap();
    history(&mut s, true);
    let redo = s.history_head(false).unwrap();
    let before = s.project.clone();
    let pending = s
        .media_intent(
            0,
            s.arrangement_revision,
            MediaTarget::Import {
                track: id,
                start_tick: 0,
                name: "other".into(),
            },
        )
        .unwrap();
    s.accept_media_request(&pending).unwrap();
    for (generation, track, tick) in [
        (1, id, 0),
        (0, 777, 0),
        (0, id, crate::MAX_SONG_TICKS),
        (0, id, crate::MAX_SONG_TICKS - 1),
    ] {
        assert!(
            s.place_clip(generation, track, tick, clip(&s), Instant::now())
                .is_err()
        );
    }
    s.set_precommit_validator(Some(Arc::new(|_| Err("reject".into()))));
    assert!(s.place_clip(0, id, 0, clip(&s), Instant::now()).is_err());
    assert!(s.check_media_intent(&pending).is_ok());
    assert_eq!(s.pending_media_requests(), vec![pending.request()]);
    assert_eq!(s.project, before);
    assert_eq!(s.history_head(false), Some(redo));
    assert_eq!(s.media_budget().used(), 0);
    s.set_precommit_validator(None);
    history(&mut s, false);
    assert_eq!(s.project.bpm, 94.);
}

#[test]
fn engine_refusal_keeps_both_destinations_empty_and_redo_available() {
    let (controller, mut processor) = engine(EngineConfig {
        sample_rate: 48000.0,
    });
    let controller = Arc::new(Mutex::new(controller));
    let mut s = Session::new(controller.clone());
    let id = track(&mut s);
    s.apply(Edit::SetTempo { bpm: 105.0 }, Instant::now())
        .unwrap();
    history(&mut s, true);
    let redo = s.history_head(false);
    let before = s.project.clone();
    let stamp = s.arrangement_version();
    while lock(&controller)
        .send(Command::SetTempo { bpm: 140.0 })
        .is_ok()
    {}
    assert!(matches!(
        place(&mut s, Some((0, 0))),
        Err(SessionError::Engine(_))
    ));
    assert!(s.place_clip(0, id, 0, clip(&s), Instant::now()).is_err());
    assert_eq!(s.arrangement_version(), stamp);
    assert_eq!(s.project, before);
    assert!(s.pending_media_requests().is_empty());
    assert_eq!(s.history_head(false), redo);
    assert_eq!(s.media_budget().used(), 0);
    processor.process(&mut [0.0; 128], 2);
    history(&mut s, false);
    assert_eq!(s.project.bpm, 105.);
}

#[test]
fn no_channel_or_hit_is_installed_if_ids_or_pattern_capacity_run_out() {
    let mut s = session();
    s.project.next_id = u32::MAX;
    assert!(matches!(
        place(&mut s, None),
        Err(SessionError::Pattern(PatternError::IdExhausted))
    ));
    s.project.next_id = 1;
    s.project.patterns[0].next_note_id = u32::MAX;
    assert!(matches!(
        place(&mut s, Some((0, 0))),
        Err(SessionError::NoteIdsUsedUp)
    ));
    s.project.patterns[0].next_note_id = 1;
    s.project.patterns[0].revision = u32::MAX;
    assert!(matches!(
        place(&mut s, Some((0, 0))),
        Err(SessionError::InvalidValue(_))
    ));
    assert!(s.current().notes.is_empty());
    s.project.patterns[0].notes = vec![hit(1, 1, 0, DEFAULT_VELOCITY); MAX_NOTES_PER_PATTERN];
    assert!(matches!(
        place(&mut s, Some((0, 0))),
        Err(SessionError::TooManyNotes)
    ));
    assert_eq!(s.project.next_id, 1);
    assert!(s.project.channels.is_empty());
    assert!(s.history_head(true).is_none());
    assert!(s.files.is_empty() && s.decoded.is_empty());
}

#[test]
fn placed_sampler_and_clip_reopen_from_embedded_media() {
    let mut s = session();
    let id = track(&mut s);
    let sampler = place(&mut s, Some((0, 3))).unwrap().view.channels[0].id;
    let asset = s
        .place_clip(0, id, 0, clip(&s), Instant::now())
        .unwrap()
        .created_ids[0];
    let dir = tempfile::tempdir().unwrap();
    let path = s
        .save(Some(&dir.path().join("beat.grooviq")), dir.path())
        .unwrap();
    let mut restored = session();
    let loaded = crate::file::load_for_open(&path, &restored.media_budget()).unwrap();
    let decoded = decode_samples(loaded.loaded());
    restored.open(&path, loaded, decoded).unwrap();
    for key in [sampler, asset] {
        assert_eq!(restored.files[&key].bytes, s.files[&key].bytes);
        assert_eq!(restored.decoded[&key].l, s.decoded[&key].l);
        assert_eq!(restored.decoded[&key].r, s.decoded[&key].r);
    }
    assert_eq!(restored.current().notes, s.current().notes);
    assert_eq!(
        restored.project.arrangement.clips,
        s.project.arrangement.clips
    );
}

#[test]
fn a_settled_knob_keeps_its_own_token_before_placement() {
    let mut s = session();
    let now = Instant::now();
    let first = place(&mut s, None).unwrap().view.channels[0].id;
    let original = s.history_head(true);
    s.param_live(first, "tune", 2.0).unwrap();
    s.param_live(first, "tune", 4.0).unwrap();
    assert_eq!(s.history_head(true), original);
    s.apply(
        Edit::SetInstrumentParam {
            channel: first,
            param: "tune".into(),
            value: 4.0,
        },
        now,
    )
    .unwrap();
    let knob = s.history_head(true).unwrap();
    place(&mut s, Some((0, 2))).unwrap();
    assert_ne!(s.history_head(true).unwrap().token, knob.token);
    history(&mut s, true);
    assert_eq!(s.project.channels[0].sampler["tune"], 4.0);
    assert_eq!(s.history_head(true), Some(knob));
    history(&mut s, true);
    assert!(!s.project.channels[0].sampler.contains_key("tune"));
    assert_eq!(s.history_head(true), original);
}

#[test]
fn a_shortened_or_removed_target_refuses_the_whole_placement() {
    let mut s = session();
    let now = Instant::now();
    let a = s.current().id;
    let last = s.current().steps - 1;
    s.apply(Edit::SetPatternLength { steps: last }, now)
        .unwrap();
    assert!(matches!(
        place(&mut s, Some((a, last))),
        Err(SessionError::StepOutOfRange { .. })
    ));
    let b = s
        .edit_patterns(
            0,
            s.patterns_revision,
            PatternEdit::Create { name: "B".into() },
            now,
        )
        .unwrap()
        .patterns[1]
        .id;
    s.edit_patterns(
        0,
        s.patterns_revision,
        PatternEdit::Select { pattern: b },
        now,
    )
    .unwrap();
    s.edit_patterns(
        0,
        s.patterns_revision,
        PatternEdit::Delete { pattern: a },
        now,
    )
    .unwrap();
    let before = s.view();
    assert!(matches!(
        place(&mut s, Some((a, 0))),
        Err(SessionError::Pattern(PatternError::UnknownPattern(_)))
    ));
    assert_eq!(s.view(), before);
    assert!(s.files.is_empty() && s.project.channels.is_empty());
}
