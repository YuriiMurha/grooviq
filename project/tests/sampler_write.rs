use WriteMode::{Notes, Steps};
use grooviq_engine::{
    AudioProcessor, ChannelId, Command, Controller, EngineConfig, MAX_CHANNELS, NoteId,
    RecordEvent, STEP_TICKS, engine,
};
use grooviq_project::{
    DEFAULT_KEY, DEFAULT_VELOCITY, HistoryLimits, Loaded, MAX_NOTES_PER_PATTERN, MAX_STEPS, Note,
    Pattern, Project, SampleFile, TimeSignature, decode_samples, is_plain_step, load,
    mixer::{Assignment, MASTER, Mode, SourceKey, Track},
    notes::sampler_write::{WriteError, WriteMode, plan},
    pattern_edit::PatternEdit,
    sampler_edit::{
        Accepted, ChannelEdit, Playback, Provenance, SamplerEdit, SliceSettings, TimingError,
    },
    session::{Edit, SamplerChange, SamplerDecision, Session, SessionError, SliceWritePlan},
};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Instant,
};

fn blip() -> SampleFile {
    SampleFile {
        name: "blip.flac".into(),
        bytes: Arc::new(include_bytes!("../../engine/tests/data/blip.flac").to_vec()),
    }
}

// Use synthetic geometry for timing boundaries and a real file for the source identity.
fn cuts(frames: u64, starts: &[u64]) -> Project {
    let mut edit = SamplerEdit::new(&blip(), 48_000, frames).unwrap();
    edit.map = edit.map.recut(starts, 0).unwrap();
    edit.mode = Playback::Slices;
    let mut project = Project::new();
    project.bpm = 120.;
    let mut source: grooviq_project::Channel = serde_json::from_str(
        r#"{"id":1,"name":"Loop","sample":{"path":"blip.flac"},"choke":3,"sampler":{"root":71,"gain":-3}}"#,
    ).unwrap();
    source.sampler_edit = Some(Box::new(edit.into()));
    project.channels.push(source);
    project.next_id = 2;
    project
}

fn recipe(project: &mut Project) -> &mut SamplerEdit {
    let Some(ChannelEdit::Verified(edit)) = project.channels[0].sampler_edit.as_deref_mut() else {
        panic!()
    };
    edit
}

fn note(id: u32, channel: u32) -> Note {
    Note {
        id,
        channel,
        tick: 0,
        length: 240,
        key: 60,
        velocity: 0.6,
        slide: false,
    }
}

fn reject(p: &Project, mode: WriteMode, error: WriteError) {
    let before = p.clone();
    assert_eq!(plan(p, 1, mode).unwrap_err(), error);
    assert_eq!(p, &before);
}

#[test]
fn notes_use_surviving_keys_moved_hits_and_trim_without_closing_silent_gaps() {
    let mut p = cuts(48_000, &[0, 6_000, 12_000, 24_000, 36_000]);
    let e = recipe(&mut p);
    e.map = e
        .map
        .join(6_000)
        .unwrap()
        .split(18_000, 1 << 1)
        .unwrap()
        .with_triggers(&[0, 10_000, 18_000, 26_000, 36_000])
        .unwrap()
        .trim(2_000..46_000)
        .unwrap();
    e.map = e
        .map
        .with_settings(
            0,
            SliceSettings {
                muted: true,
                ..Default::default()
            },
        )
        .unwrap()
        .with_settings(
            3,
            SliceSettings {
                gain: 0.,
                ..Default::default()
            },
        )
        .unwrap();
    let result = plan(&p, 1, Notes).unwrap();
    assert_eq!(result.added_notes, 3);
    assert!(result.new_channels.is_empty());
    assert_eq!(result.project.channels, p.channels);
    let notes = &result.project.patterns[0].notes;
    assert_eq!(
        notes
            .iter()
            .map(|n| (n.key, n.tick, n.length))
            .collect::<Vec<_>>(),
        [(62, 320, 320), (65, 640, 320), (64, 1360, 400)]
    );
    assert!(
        notes
            .iter()
            .all(|n| n.channel == 1 && !n.slide && n.velocity == DEFAULT_VELOCITY)
    );
    assert!(p.patterns[0].notes.is_empty());
}

#[test]
fn absolute_rounding_does_not_accumulate_and_accepted_tempo_overrides_song_tempo() {
    let mut p = cuts(1000, &[0, 125, 375, 625, 875]);
    p.bpm = 60.;
    let slow = plan(&p, 1, Notes).unwrap().project;
    let notes = &slow.patterns[0].notes;
    assert_eq!(
        notes.iter().map(|n| (n.tick, n.length)).collect::<Vec<_>>(),
        [(0, 3), (3, 5), (8, 5), (13, 5), (18, 2)]
    );
    recipe(&mut p).tempo = Some(Accepted {
        value: 120.,
        provenance: Provenance::Manual,
    });
    let fitted = plan(&p, 1, Notes).unwrap().project;
    assert_eq!(fitted.patterns[0].notes.last().unwrap().tick, 35);
    p.bpm = 240.;
    assert_eq!(
        plan(&p, 1, Notes).unwrap().project.patterns,
        fitted.patterns
    );
    assert_eq!(notes.last().unwrap().tick, 18);
}

#[test]
fn steps_snap_once_and_create_independent_one_rows_with_the_original_route() {
    let mut p = cuts(24_000, &[0, 2_999, 9_000]);
    recipe(&mut p).mode = Playback::Whole;
    p.mixer.mode = Mode::Routed;
    let bus = p.mixer.take_track_id().unwrap();
    p.mixer.tracks.push(Track {
        id: bus,
        output: Some(MASTER),
        ..Track::master()
    });
    p.mixer.sources.push(Assignment {
        source: SourceKey::Channel(1),
        destination: bus,
    });
    let write = plan(&p, 1, Steps).unwrap();
    assert_eq!(write.new_channels, [2, 3, 4]);
    let mut after = write.project;
    let notes = &after.patterns[0].notes;
    assert_eq!(
        notes.iter().map(|n| n.tick).collect::<Vec<_>>(),
        [0, 0, 480]
    );
    assert!(notes.iter().all(is_plain_step));
    assert_eq!(after.channels[0], p.channels[0]);
    for (i, (row, n)) in after.channels[1..].iter().zip(notes).enumerate() {
        assert_eq!(row.id, n.channel);
        assert_eq!(row.recipe().unwrap().mode, Playback::One(i as u64));
        assert_eq!(row.choke, 0);
        assert_eq!(row.sample, p.channels[0].sample);
        assert_eq!(row.sampler["root"], f32::from(DEFAULT_KEY));
        assert_eq!(row.sampler["gain"], -3.);
        assert_eq!(after.mixer.destination(SourceKey::Channel(row.id)), bus);
    }
    let Some(ChannelEdit::Verified(first)) = after.channels[1].sampler_edit.as_deref_mut() else {
        panic!()
    };
    first.level = 0.25;
    assert_eq!(after.channels[2].recipe().unwrap().level, 1.);
    assert_eq!(after.channels[0], p.channels[0]);
}

#[test]
fn either_write_only_replaces_the_source_in_the_selected_pattern_and_grows_by_bars() {
    let mut p = cuts(96_000, &[0, 78_000]);
    p.time_signature = TimeSignature { beats: 3, unit: 4 };
    p.channels
        .push(serde_json::from_str(r#"{"id":2}"#).unwrap());
    p.patterns[0].notes.push(note(1, 1));
    p.patterns[0].next_note_id = 2;
    let mut selected = Pattern::new(3, "Selected");
    selected.steps = 8;
    selected.notes = vec![
        note(1, 1),
        note(2, 2),
        Note {
            slide: true,
            ..note(3, 1)
        },
    ];
    selected.next_note_id = 4;
    p.patterns.push(selected);
    p.current_pattern = 3;
    p.next_id = 4;
    for mode in [Notes, Steps] {
        let write = plan(&p, 1, mode).unwrap();
        assert_eq!((write.replaced_notes, write.added_notes), (2, 2));
        let out = &write.project;
        assert_eq!(out.patterns[0], p.patterns[0]);
        let pattern = &out.patterns[1];
        assert_eq!(pattern.steps, 24);
        assert_eq!(pattern.notes[0], note(2, 2));
        assert_eq!(
            pattern.notes.iter().map(|n| n.id).collect::<Vec<_>>(),
            [2, 4, 5]
        );
        assert_eq!(pattern.next_note_id, 6);
        if mode == Steps {
            assert!(pattern.notes.iter().all(|n| n.channel != 1));
            assert!(out.mixer.sources.is_empty());
            let repeated = plan(out, 1, Steps).unwrap();
            assert_eq!(repeated.new_channels, [6, 7]);
            assert_eq!(repeated.replaced_notes, 0);
            assert!(
                repeated.project.patterns[1]
                    .notes
                    .starts_with(&pattern.notes)
            );
        }
    }
}

#[test]
fn reject_modes_empty_results_and_collapsed_intervals() {
    let mut p = cuts(24_000, &[0, 12_000]);
    for mode in [Playback::Whole, Playback::One(1)] {
        recipe(&mut p).mode = mode;
        reject(&p, Notes, WriteError::NeedsSlices);
        assert_eq!(plan(&p, 1, Steps).unwrap().added_notes, 2);
    }
    let e = recipe(&mut p);
    e.mode = Playback::Slices;
    e.map = e
        .map
        .trim(12_000..24_000)
        .unwrap()
        .with_settings(
            1,
            SliceSettings {
                muted: true,
                ..Default::default()
            },
        )
        .unwrap();
    for mode in [Notes, Steps] {
        reject(&p, mode, WriteError::NoPlayableSlices);
        reject(&cuts(24_000, &[0]), mode, WriteError::NoCuts);
        reject(
            &cuts(24_000, &[0, 12_000, 12_001]),
            mode,
            WriteError::Timing(TimingError::Collision { interval: 1 }),
        );
    }
}

#[test]
fn extent_and_bar_growth_are_checked_before_the_paste_clamp() {
    let limit = u64::from(MAX_STEPS * STEP_TICKS) * 25;
    for mode in [Notes, Steps] {
        reject(&cuts(2 * limit, &[0, 6_000]), mode, WriteError::TooLong);
        let mut p = cuts(limit, &[0, limit - 6000]);
        assert_eq!(
            plan(&p, 1, mode).unwrap().project.patterns[0].steps,
            MAX_STEPS
        );
        p.time_signature = TimeSignature { beats: 3, unit: 4 };
        reject(&p, mode, WriteError::TooLong);
        p.patterns[0].steps = MAX_STEPS;
        assert_eq!(
            plan(&p, 1, mode).unwrap().project.patterns[0].steps,
            MAX_STEPS
        );
    }
    let last = plan(&cuts(limit, &[0, limit - 3000]), 1, Steps).unwrap();
    assert_eq!(
        last.project.patterns[0].notes[1].tick,
        (MAX_STEPS - 1) * STEP_TICKS
    );
}

#[test]
fn step_rows_and_channel_ids_are_all_or_nothing() {
    let starts: Vec<_> = (0..17).map(|i| i * 6000).collect();
    let mut p = cuts(17 * 6000, &starts);
    reject(&p, Steps, WriteError::TooManyRows);
    let e = recipe(&mut p);
    e.map = e.map.trim(6_000..17 * 6_000).unwrap();
    assert_eq!(plan(&p, 1, Steps).unwrap().new_channels.len(), 16);
    for id in 2..=MAX_CHANNELS - 16 {
        p.channels
            .push(serde_json::from_value(serde_json::json!({"id":id})).unwrap());
    }
    p.next_id = p.channels.len() as u32 + 1;
    let full = plan(&p, 1, Steps).unwrap();
    assert_eq!(full.project.channels.len(), MAX_CHANNELS);
    assert_eq!(
        full.project.channels[MAX_CHANNELS - 16]
            .recipe()
            .unwrap()
            .mode,
        Playback::One(1)
    );
    p.next_id = u32::MAX - 15;
    reject(&p, Steps, WriteError::ChannelIdsExhausted);
    p.channels
        .push(serde_json::from_str(r#"{"id":241}"#).unwrap());
    reject(
        &p,
        Steps,
        WriteError::TooManyChannels {
            requested: 16,
            available: 15,
        },
    );
}

#[test]
fn note_cap_counts_replacements_and_id_exhaustion_cannot_drop_old_notes() {
    let mut p = cuts(12_000, &[0, 6000]);
    p.channels
        .push(serde_json::from_str(r#"{"id":2}"#).unwrap());
    p.next_id = 3;
    p.patterns[0].next_note_id = u32::MAX - 1;
    p.patterns[0].notes.push(note(1, 1));
    reject(&p, Steps, WriteError::NoteIdsExhausted);
    let cap = MAX_NOTES_PER_PATTERN as u32;
    p.patterns[0].notes = (1..=cap)
        .map(|id| note(id, if id <= 2 { 1 } else { 2 }))
        .collect();
    p.patterns[0].next_note_id = cap + 1;
    for mode in [Notes, Steps] {
        assert_eq!(
            plan(&p, 1, mode).unwrap().project.patterns[0].notes.len(),
            MAX_NOTES_PER_PATTERN
        );
    }
    p.patterns[0].notes[1].channel = 2;
    reject(&p, Notes, WriteError::TooManyNotes);
    reject(&p, Steps, WriteError::TooManyNotes);
}

#[test]
fn recut_rows_compile_with_their_own_slice_and_shared_original_audio() {
    let file = blip();
    let pcm = Arc::new(grooviq_engine::decode_sample(&file.bytes, Some("flac"), 600.).unwrap());
    let mut p = cuts(pcm.len() as u64, &[0, 1000, 2000, 3000]);
    let e = recipe(&mut p);
    e.source.rate = pcm.rate as u32;
    e.map = e
        .map
        .join(1000)
        .unwrap()
        .split(1500, 1 << 1)
        .unwrap()
        .with_settings(
            2,
            SliceSettings {
                muted: true,
                ..Default::default()
            },
        )
        .unwrap();
    let write = plan(&p, 1, Steps).unwrap();
    let mut files = grooviq_project::SampleFiles::from([(1, file.clone())]);
    for &id in &write.new_channels {
        files.insert(id, file.clone());
    }
    grooviq_project::validate_save(&write.project, &files).unwrap();
    let decoded = files.keys().map(|&id| (id, pcm.clone())).collect();
    let state = grooviq_project::engine_state(&write.project, &decoded).unwrap();
    assert_eq!(state.channels.len(), 4);
    for (row, (id, range)) in
        state.channels[1..]
            .iter()
            .zip([(0, 0..1500), (4, 1500..2000), (3, 3000..4410)])
    {
        let bank = row.instrument.sampler_revision().unwrap();
        assert!(Arc::ptr_eq(bank.audio(), &pcm));
        let region = bank.lookup(DEFAULT_KEY).unwrap();
        assert_eq!(region.id, id);
        assert_eq!(region.source, range);
    }
}

#[test]
fn notes_only_shorten_the_last_crossing_under_half_a_step() {
    // At 120 BPM and 48 kHz one tick is 25 frames.
    for (beats, unit, bar) in [(4, 4, 3840_u64), (7, 8, 3360)] {
        for extra in [1, 119, 120, 121] {
            let mut p = cuts((bar + extra) * 25, &[0, 25 * 600, 25 * (bar - 1)]);
            p.time_signature = TimeSignature { beats, unit };
            p.patterns[0].steps = 1;
            let write = plan(&p, 1, Notes).unwrap();
            let pattern = &write.project.patterns[0];
            let line = bar as u32;
            assert_eq!(pattern.notes[0].length, 600);
            assert_eq!(pattern.notes[1].tick, 600);
            assert_eq!(pattern.notes[1].length, line - 601);
            assert_eq!(pattern.notes[2].tick, line - 1);
            let short = extra < 120;
            assert_eq!(
                pattern.notes[2].length,
                if short { 1 } else { extra as u32 + 1 }
            );
            assert_eq!(
                pattern.steps,
                if short { line / 240 } else { 2 * line / 240 }
            );
        }
    }
}

#[test]
fn a_new_hit_on_or_after_the_bar_line_keeps_its_duration() {
    for tick in [3840, 3841] {
        let p = cuts(3900 * 25, &[0, tick * 25]);
        let write = plan(&p, 1, Notes).unwrap();
        let pattern = &write.project.patterns[0];
        assert_eq!(pattern.steps, 32);
        assert_eq!(pattern.notes[0].length, tick as u32);
        assert_eq!(pattern.notes[1].tick, tick as u32);
        assert_eq!(pattern.notes[1].length, (3900 - tick) as u32);
    }
}

#[test]
fn late_steps_stay_inside_the_rounded_loop_even_below_one_sixteenth() {
    for (end, hit, expected) in [
        (3840, 3744, 15),
        (3841, 3744, 15),
        (3959, 3744, 15),
        (3960, 3744, 16),
        (3961, 3744, 16),
        (200, 150, 0),
        (100, 70, 0),
    ] {
        let mut p = cuts(end * 25, &[0, hit * 25]);
        p.patterns[0].steps = 1;
        let write = plan(&p, 1, Steps).unwrap();
        let pattern = &write.project.patterns[0];
        assert_eq!(pattern.notes[1].tick, expected * STEP_TICKS, "{end} ticks");
        assert!(pattern.notes.iter().all(is_plain_step));
        assert_eq!(
            pattern.steps,
            match expected {
                0 => 1,
                15 => 16,
                _ => 32,
            }
        );
    }
}

struct WriteRig {
    s: Session,
    controller: Arc<Mutex<Controller>>,
    audio: AudioProcessor,
}

fn fixture(starts: &[u64], replace: bool) -> Loaded {
    let mut project = cuts(4410, starts);
    recipe(&mut project).source.rate = 44_100;
    project.bpm = 300.;
    project.patterns[0].steps = 1;
    project.patterns.push(Pattern::new(2, "Other"));
    project
        .channels
        .push(serde_json::from_str(r#"{"id":3,"name":"Other"}"#).unwrap());
    project.next_id = 4;
    for pattern in &mut project.patterns {
        pattern.notes.push(note(1, 3));
        if replace || pattern.id == 2 {
            pattern.notes.push(note(2, 1));
        }
        pattern.next_note_id = 3;
    }
    let bus = project.mixer.take_track_id().unwrap();
    project.mixer.mode = Mode::Routed;
    project.mixer.tracks.push(Track {
        id: bus,
        output: Some(MASTER),
        ..Track::master()
    });
    project.mixer.sources.push(Assignment {
        source: SourceKey::Channel(1),
        destination: bus,
    });
    Loaded {
        project,
        samples: [(1, blip())].into(),
        warnings: vec![],
    }
}

impl WriteRig {
    fn new(replace: bool) -> Self {
        let (c, audio) = engine(EngineConfig {
            sample_rate: 48_000.,
        });
        let controller = Arc::new(Mutex::new(c));
        let s = Session::new(controller.clone());
        let mut rig = Self {
            s,
            controller,
            audio,
        };
        rig.open(fixture(&[0, 1103, 3308], replace));
        rig
    }
    fn open(&mut self, loaded: Loaded) {
        let decoded = decode_samples(&loaded);
        let report = self
            .s
            .open(Path::new("/generated/pattern.grooviq"), loaded, decoded)
            .unwrap();
        assert!(report.warnings.is_empty(), "{:?}", report.warnings);
        self.drain();
    }
    fn drain(&mut self) {
        self.audio.process(&mut [0.; 8192], 2);
        self.controller.lock().unwrap().check_health();
    }
    fn preview(&self, mode: WriteMode) -> Result<SliceWritePlan, SessionError> {
        self.s
            .plan_slice_write(self.s.arrangement_version(), 1, mode)
    }
    fn confirm(&mut self, mode: WriteMode) {
        self.s
            .write_slices(
                self.preview(mode).unwrap(),
                SamplerDecision::Confirm,
                Instant::now(),
            )
            .unwrap();
        self.drain();
    }
    fn history(&mut self, undo: bool) {
        let (g, r) = self.s.mixer_stamp();
        self.s
            .step_project_history(g, r, undo, Instant::now())
            .unwrap();
        self.drain();
    }
    fn snapshot(&self) -> impl PartialEq + std::fmt::Debug + use<> {
        (
            self.s.project().clone(),
            self.s.view(),
            self.s.history_usage(),
            self.s.mixer_stamp(),
            self.s.history_head(true),
            self.s.history_head(false),
            self.controller.lock().unwrap().state().clone(),
        )
    }
    fn check_live(&self) {
        let export = self.s.checked_export_state().unwrap();
        let c = self.controller.lock().unwrap();
        assert_eq!(export.channels, c.state().channels);
        assert_eq!(export.pattern, c.state().pattern);
        assert_eq!(export.mix, c.state().mix);
    }
}

#[test]
fn preview_is_private_and_a_single_undo_restores_the_pattern_rows_and_route() {
    for mode in [Notes, Steps] {
        let mut r = WriteRig::new(true);
        let original = r.s.project().clone();
        let before = r.snapshot();
        let preview = r.preview(mode).unwrap();
        assert_eq!((preview.replaced_notes(), preview.added_notes()), (1, 3));
        let rows = if mode == Steps { 3 } else { 0 };
        assert_eq!(preview.new_channels(), rows);
        assert!(preview.needs_confirmation());
        assert!(
            r.s.write_slices(preview, SamplerDecision::Apply, Instant::now())
                .is_err()
        );
        r.s.write_slices(
            r.preview(mode).unwrap(),
            SamplerDecision::Discard,
            Instant::now(),
        )
        .unwrap();
        assert_eq!(r.snapshot(), before);

        r.confirm(mode);
        r.check_live();
        let written = r.s.project().clone();
        let p = &written.patterns[0];
        assert_eq!(p.steps, 16);
        assert_eq!(p.notes.len(), 4);
        assert_eq!(p.notes[0], note(1, 3));
        assert_eq!(written.patterns[1], original.patterns[1]);
        assert_eq!(r.s.history_usage().0, 1);
        assert_eq!(r.s.history_head(true).unwrap().pattern, Some(p.id));
        assert_eq!(written.channels.len(), original.channels.len() + rows);
        let source = r.s.sample(1).unwrap();
        if mode == Steps {
            let bus = original.mixer.destination(SourceKey::Channel(1));
            assert_ne!(bus, MASTER);
            for (id, n) in (4..=6).zip(&p.notes[1..]) {
                assert!(is_plain_step(n));
                assert_eq!(n.channel, id);
                assert!(Arc::ptr_eq(&source, &r.s.sample(id).unwrap()));
                assert_eq!(written.mixer.destination(SourceKey::Channel(id)), bus);
            }
        } else {
            assert_eq!(
                p.notes[1..]
                    .iter()
                    .map(|n| (n.channel, n.key, n.tick))
                    .collect::<Vec<_>>(),
                [(1, 60, 0), (1, 61, 120), (1, 62, 360)]
            );
        }
        let stamp = (mode == Steps).then(|| r.s.sampler_stamp(4).unwrap());
        r.history(true);
        r.check_live();
        let restored = r.s.project();
        assert_eq!(restored.channels, original.channels);
        assert_eq!(restored.mixer, original.mixer);
        assert_eq!(restored.patterns[0].notes, original.patterns[0].notes);
        assert_eq!(restored.patterns[0].steps, 1);
        assert_eq!(restored.patterns[1], original.patterns[1]);
        assert!(restored.patterns[0].revision > p.revision);
        assert!(restored.patterns[0].next_note_id >= p.next_note_id);
        assert!(restored.next_id >= written.next_id);
        assert!(r.s.history_head(true).is_none());
        for id in 4..=6 {
            assert!(r.s.sample(id).is_none());
        }
        r.history(false);
        r.check_live();
        assert_eq!(r.s.project().channels, written.channels);
        assert_eq!(r.s.project().mixer, written.mixer);
        assert_eq!(r.s.current_pattern().notes, p.notes);
        assert_eq!(r.s.current_pattern().steps, p.steps);
        if let Some(old) = stamp {
            assert_ne!(r.s.sampler_stamp(4).unwrap(), old);
            assert!(Arc::ptr_eq(&source, &r.s.sample(4).unwrap()));
        }
    }
}

#[test]
fn repeat_steps_after_reopen_requires_confirmation_and_preserves_hand_edits() {
    let mut r = WriteRig::new(false);
    r.confirm(Steps);
    r.s.apply(
        Edit::ToggleStep {
            channel: 4,
            step: 7,
        },
        Instant::now(),
    )
    .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("steps.grooviq");
    r.s.save(Some(&path), dir.path()).unwrap();
    let saved = load(&path).unwrap();
    assert_eq!(saved.samples.len(), 4);
    for channel in &saved.project.channels[2..] {
        assert!(matches!(channel.recipe().unwrap().mode, Playback::One(_)));
    }
    r.open(saved);
    r.check_live();
    let old = r.s.current_pattern().notes;
    assert!(
        old.iter()
            .any(|n| n.channel == 4 && n.tick == 7 * STEP_TICKS)
    );
    let before = r.snapshot();
    let preview = r.preview(Steps).unwrap();
    assert_eq!((preview.replaced_notes(), preview.new_channels()), (0, 3));
    assert_eq!(preview.existing_channels(), 3);
    assert!(preview.needs_confirmation());
    assert!(
        r.s.write_slices(preview, SamplerDecision::Apply, Instant::now())
            .is_err()
    );
    assert_eq!(r.snapshot(), before);
    r.confirm(Steps);
    assert_eq!(r.s.project().channels.len(), 8);
    assert!(r.s.current_pattern().notes.starts_with(&old));
    r.history(true);
    assert_eq!(r.s.current_pattern().notes, old);
    assert_eq!(r.s.project().channels.len(), 5);
}

#[test]
fn fresh_writes_are_immediate_and_repeats_count_other_one_rows_only() {
    for mode in [Notes, Steps] {
        let mut r = WriteRig::new(false);
        let preview = r.preview(mode).unwrap();
        assert_eq!(preview.existing_channels(), 0);
        assert!(!preview.needs_confirmation());
        r.s.write_slices(preview, SamplerDecision::Apply, Instant::now())
            .unwrap();
        r.drain();
        let other = r
            .preview(if mode == Notes { Steps } else { Notes })
            .unwrap();
        assert_eq!(other.existing_channels(), 0);
        assert_eq!(other.needs_confirmation(), mode == Notes);
        if mode == Steps {
            let from_one =
                r.s.plan_slice_write(r.s.arrangement_version(), 4, Steps)
                    .unwrap();
            assert_eq!(from_one.existing_channels(), 2);
            r.s.apply(
                Edit::ToggleStep {
                    channel: 1,
                    step: 3,
                },
                Instant::now(),
            )
            .unwrap();
            let both = r.preview(Steps).unwrap();
            assert_eq!(
                (
                    both.replaced_notes(),
                    both.existing_channels(),
                    both.new_channels()
                ),
                (1, 3, 3)
            );
            assert!(both.needs_confirmation());
        }
    }
}

#[test]
fn stale_writes_cannot_cross_sessions_pattern_switches_edits_or_reopening() {
    let mut r = WriteRig::new(true);
    let stale = |r: &mut WriteRig, plan| {
        let before = r.snapshot();
        assert!(
            r.s.write_slices(plan, SamplerDecision::Confirm, Instant::now())
                .is_err()
        );
        assert_eq!(r.snapshot(), before);
    };
    stale(&mut r, WriteRig::new(true).preview(Steps).unwrap());
    let select = |r: &mut WriteRig, pattern| {
        let view = r.s.patterns();
        r.s.edit_patterns(
            view.generation,
            view.revision,
            PatternEdit::Select { pattern },
            Instant::now(),
        )
        .unwrap();
        r.drain();
    };
    let plan = r.preview(Steps).unwrap();
    select(&mut r, 2);
    select(&mut r, 0);
    stale(&mut r, plan);
    let stamp = r.s.arrangement_version();
    let plan = r.preview(Notes).unwrap();
    r.s.apply(Edit::SetTempo { bpm: 200. }, Instant::now())
        .unwrap();
    stale(&mut r, plan);
    assert!(r.s.plan_slice_write(stamp, 1, Steps).is_err());
    let plan = r.preview(Steps).unwrap();
    r.s.apply(
        Edit::ToggleStep {
            channel: 1,
            step: 0,
        },
        Instant::now(),
    )
    .unwrap();
    stale(&mut r, plan);
    let plan = r.preview(Steps).unwrap();
    let edit =
        r.s.plan_sampler_edit(&r.s.sampler_stamp(1).unwrap(), SamplerChange::Level(0.5))
            .unwrap();
    r.s.apply_sampler_edit(edit, SamplerDecision::Apply, Instant::now())
        .unwrap();
    stale(&mut r, plan);
    let plan = r.preview(Steps).unwrap();
    r.open(fixture(&[0, 1103, 3308], true));
    stale(&mut r, plan);
}

#[test]
fn refused_writes_preserve_the_redo_branch_media_and_live_graph() {
    let mut r = WriteRig::new(true);
    r.confirm(Steps);
    r.history(true);
    let before = r.snapshot();
    let check = |r: &mut WriteRig, plan| {
        assert!(r.preview(Steps).is_err());
        assert!(
            r.s.write_slices(plan, SamplerDecision::Confirm, Instant::now())
                .is_err()
        );
        assert_eq!(r.snapshot(), before);
    };
    let plan = r.preview(Steps).unwrap();
    r.s.set_history_limits(HistoryLimits {
        bytes: 1,
        ..Default::default()
    });
    check(&mut r, plan);
    r.s.set_history_limits(HistoryLimits::default());
    let plan = r.preview(Steps).unwrap();
    let budget = r.s.media_budget();
    // The banks fit by themselves. Counting the original file as well must
    // refuse this preview, including for Notes which creates no new bank.
    let sample = r.s.sample(1).unwrap();
    let pcm_bytes = (sample.l.capacity() + sample.r.capacity()) * size_of::<f32>();
    r.s.set_media_budget(grooviq_engine::media_budget::MediaBudget::with_limit(
        pcm_bytes,
    ));
    assert!(r.preview(Notes).is_err());
    check(&mut r, plan);
    r.s.set_media_budget(budget);
    let plan = r.preview(Steps).unwrap();
    r.s.set_precommit_validator(Some(Arc::new(|p| {
        assert_eq!(p.channels.len(), 5);
        assert_eq!(p.patterns[0].notes.len(), 4);
        Err("refused".into())
    })));
    check(&mut r, plan);
    r.s.set_precommit_validator(None);
    let plan = r.preview(Steps).unwrap();
    let fill = Command::SetTempo {
        bpm: r.s.project().bpm,
    };
    while r.controller.lock().unwrap().send(fill).is_ok() {}
    assert!(matches!(
        r.s.write_slices(plan, SamplerDecision::Confirm, Instant::now()),
        Err(SessionError::Engine(grooviq_engine::ControlError::Full))
    ));
    assert_eq!(r.snapshot(), before);
    assert!(r.s.sample(7).is_none());
    r.drain();
    r.history(false);
    r.check_live();
    assert_eq!(r.s.project().channels.len(), 5);
}

#[test]
fn full_sixteen_row_write_and_undo_work_from_another_pattern() {
    let mut r = WriteRig::new(false);
    let starts: Vec<_> = (0..17).map(|i| i * 250).collect();
    r.open(fixture(&starts, false));
    let before = r.snapshot();
    assert!(r.preview(Steps).is_err());
    assert_eq!(r.snapshot(), before);
    r.open(fixture(&starts[..16], false));
    r.confirm(Steps);
    r.check_live();
    assert_eq!(r.s.project().channels.len(), 18);
    let view = r.s.patterns();
    r.s.edit_patterns(
        view.generation,
        view.revision,
        PatternEdit::Select { pattern: 2 },
        Instant::now(),
    )
    .unwrap();
    r.drain();
    let other = r.s.current_pattern();
    r.history(true);
    r.check_live();
    assert_eq!(r.s.current_pattern(), other);
    assert_eq!(r.s.project().channels.len(), 2);
    assert_eq!(r.s.project().patterns[0].notes, [note(1, 3)]);
    r.history(false);
    r.check_live();
    assert_eq!(r.s.current_pattern(), other);
    assert_eq!(r.s.project().channels.len(), 18);
}

#[test]
fn same_audio_in_another_format_does_not_count_as_the_same_original() {
    let mut r = WriteRig::new(false);
    let mut loaded = fixture(&[0, 1103, 3308], false);
    let file = SampleFile {
        name: "blip.aif".into(),
        bytes: Arc::new(include_bytes!("../../engine/tests/data/blip.aif").to_vec()),
    };
    let pcm = grooviq_engine::decode_sample(&file.bytes, Some("aif"), 600.).unwrap();
    let mut edit = SamplerEdit::new(&file, pcm.rate as u32, pcm.len() as u64).unwrap();
    edit.map = edit.map.recut(&[0, 1103, 3308], 0).unwrap();
    edit.mode = Playback::One(0);
    let mut row = loaded.project.channels[0].clone();
    row.id = 4;
    row.sample.as_mut().unwrap().path = file.name.clone().into();
    row.sampler_edit = Some(Box::new(edit.into()));
    loaded.samples.insert(4, file);
    loaded.project.channels.push(row);
    loaded.project.next_id = 5;
    r.open(loaded);
    let preview = r.preview(Steps).unwrap();
    assert_eq!(preview.existing_channels(), 0);
    assert!(!preview.needs_confirmation());
}

#[test]
fn hand_edits_and_sound_changes_undo_separately_and_do_not_rewrite_the_pattern() {
    let mut r = WriteRig::new(false);
    r.confirm(Steps);
    let written = r.s.current_pattern().notes;
    let edit =
        r.s.plan_sampler_edit(&r.s.sampler_stamp(4).unwrap(), SamplerChange::Level(0.5))
            .unwrap();
    r.s.apply_sampler_edit(edit, SamplerDecision::Apply, Instant::now())
        .unwrap();
    assert_eq!(r.s.project().channels[2].recipe().unwrap().level, 0.5);
    assert_eq!(r.s.project().channels[3].recipe().unwrap().level, 1.);
    assert_eq!(r.preview(Steps).unwrap().existing_channels(), 3);
    assert_eq!(r.s.current_pattern().notes, written);
    r.s.apply(
        Edit::ToggleStep {
            channel: 4,
            step: 7,
        },
        Instant::now(),
    )
    .unwrap();
    let modified = r.s.current_pattern().notes;
    assert_eq!(modified.len(), written.len() + 1);
    r.history(true);
    assert_eq!(r.s.current_pattern().notes, written);
    r.history(true);
    assert_eq!(r.s.project().channels[2].recipe().unwrap().level, 1.);
    r.history(true);
    assert!(r.s.sample(4).is_none());
    assert!(!r.s.view().can_redo);
    r.history(false);
    r.history(false);
    r.history(false);
    assert_eq!(r.s.current_pattern().notes, modified);
    assert_eq!(r.s.project().channels[2].recipe().unwrap().level, 0.5);
    r.check_live();
}

#[test]
fn exact_write_history_budget_accounts_for_the_new_rows() {
    let mut probe = WriteRig::new(true);
    probe.confirm(Steps);
    let (_, notes, bytes) = probe.s.history_usage();
    let mut notes_only = WriteRig::new(true);
    notes_only.confirm(Notes);
    // Each One row retains an instrument and its independent three-slice recipe.
    let row = size_of::<grooviq_project::Channel>()
        + size_of::<SamplerEdit>()
        + 3 * size_of::<grooviq_project::sampler_edit::Slice<SliceSettings>>();
    assert!(bytes >= notes_only.s.history_usage().2 + 3 * row);
    let mut r = WriteRig::new(true);
    let before = r.snapshot();
    for (notes, bytes) in [(notes - 1, bytes), (notes, bytes - 1)] {
        r.s.set_history_limits(HistoryLimits {
            steps: 1,
            notes,
            bytes,
        });
        assert!(r.preview(Steps).is_err());
        assert_eq!(r.snapshot(), before);
    }
    r.s.set_history_limits(HistoryLimits {
        steps: 1,
        notes,
        bytes,
    });
    r.confirm(Steps);
    assert_eq!(r.s.history_usage(), (1, notes, bytes));
    r.history(true);
    r.history(false);
}

#[test]
fn session_accepts_the_last_note_and_channel_and_refuses_one_more() {
    let mut r = WriteRig::new(false);
    let mut loaded = fixture(&[0, 1103, 3308], false);
    let p = &mut loaded.project;
    while p.channels.len() < MAX_CHANNELS - 3 {
        let id = p.next_id;
        p.channels
            .push(serde_json::from_value(serde_json::json!({"id":id})).unwrap());
        p.next_id += 1;
    }
    let pattern = &mut p.patterns[0];
    pattern.notes = (1..=MAX_NOTES_PER_PATTERN as u32 - 3)
        .map(|id| note(id, 3))
        .collect();
    pattern.next_note_id = pattern.notes.len() as u32 + 1;
    r.open(loaded);
    r.confirm(Steps);
    assert_eq!(r.s.project().channels.len(), MAX_CHANNELS);
    assert_eq!(r.s.project().patterns[0].notes.len(), MAX_NOTES_PER_PATTERN);
    let full = r.snapshot();
    for mode in [Steps, Notes] {
        assert!(matches!(
            r.preview(mode),
            Err(SessionError::InvalidValue(_))
        ));
        assert_eq!(r.snapshot(), full);
    }
    r.history(true);
    assert_eq!(r.s.project().channels.len(), MAX_CHANNELS - 3);
    assert_eq!(
        r.s.project().patterns[0].notes.len(),
        MAX_NOTES_PER_PATTERN - 3
    );
}

#[test]
fn evicting_undone_rows_also_retires_dependent_redo() {
    let mut r = WriteRig::new(false);
    r.confirm(Steps);
    r.s.apply(
        Edit::ToggleStep {
            channel: 4,
            step: 7,
        },
        Instant::now(),
    )
    .unwrap();
    r.history(true);
    r.history(true);
    assert_eq!(r.s.history_usage().0, 2);
    r.s.set_history_limits(HistoryLimits {
        steps: 1,
        ..Default::default()
    });
    let view = r.s.patterns();
    r.s.edit_patterns(
        view.generation,
        view.revision,
        PatternEdit::Select { pattern: 2 },
        Instant::now(),
    )
    .unwrap();
    assert!(r.s.history_head(false).is_none());
    assert_eq!(r.s.history_usage().0, 0);
    r.check_live();
}

#[test]
fn preview_and_commit_check_the_expanded_song_before_publishing() {
    use grooviq_project::{Clip, ClipContent, PlaylistTrack};
    let mut r = WriteRig::new(false);
    let mut loaded = fixture(&[0, 1103, 3308], false);
    let p = &mut loaded.project;
    p.patterns[0].steps = 16;
    p.arrangement.tracks.push(PlaylistTrack {
        id: 4,
        name: "Loop".into(),
        color: 0,
        mute: false,
    });
    p.arrangement.clips.push(Clip {
        id: 5,
        track: 4,
        name: "Loop".into(),
        start_tick: 0,
        muted: false,
        content: ClipContent::Pattern {
            pattern: 0,
            offset_tick: 0,
            length_ticks: 7680,
        },
    });
    p.next_id = 6;
    r.open(loaded);
    let before = r.snapshot();
    // Two loops of one existing note and three new hits.
    for mode in [Notes, Steps] {
        r.s.set_song_note_limit(8);
        let preview = r.preview(mode).unwrap();
        r.s.set_song_note_limit(7);
        assert!(r.preview(mode).is_err());
        assert!(
            r.s.write_slices(preview, SamplerDecision::Apply, Instant::now())
                .is_err()
        );
        assert_eq!(r.snapshot(), before);
    }
    r.s.set_song_note_limit(8);
    r.confirm(Steps);
    assert_eq!(
        r.s.checked_export_state().unwrap().song,
        r.controller.lock().unwrap().state().song
    );
    r.history(true);
    assert_eq!(
        r.s.checked_export_state().unwrap().song,
        r.controller.lock().unwrap().state().song
    );
}

#[test]
fn a_muted_tail_neither_extends_the_last_note_nor_hides_a_small_overrun() {
    for (end, tail, expected) in [(3000, 3843, 3000), (3843, 3990, 3840), (3960, 3990, 3960)] {
        let mut p = cuts(tail * 25, &[0, 1000 * 25, end * 25]);
        let e = recipe(&mut p);
        e.map = e
            .map
            .with_settings(
                2,
                SliceSettings {
                    muted: true,
                    ..Default::default()
                },
            )
            .unwrap();
        let write = plan(&p, 1, Notes).unwrap();
        let pattern = &write.project.patterns[0];
        let last = pattern.notes.last().unwrap();
        assert_eq!(last.tick, 1000);
        assert_eq!(last.tick + last.length, expected);
        assert_eq!(pattern.steps, if expected > 3840 { 32 } else { 16 });
    }
}

#[test]
fn trim_slivers_under_half_a_tick_are_skipped_on_either_edge() {
    for mode in [Notes, Steps] {
        for (trim, count) in [
            (588..1212, 1),
            (587..1225, 3),
            (588..1213, 2),
            (587..1212, 2),
        ] {
            let mut p = cuts(1800, &[0, 600, 1200]);
            let e = recipe(&mut p);
            e.map = e.map.trim(trim).unwrap();
            let write = plan(&p, 1, mode).unwrap();
            assert_eq!(write.added_notes, count);
            if mode == Steps {
                assert_eq!(write.new_channels.len(), count);
            }
        }
        // At 125 BPM the first 12 frames are exactly half a tick.
        let mut p = cuts(1800, &[0, 600, 1200]);
        p.bpm = 125.;
        let e = recipe(&mut p);
        e.map = e.map.trim(588..1800).unwrap();
        assert_eq!(plan(&p, 1, mode).unwrap().added_notes, 3);
    }
}

#[test]
fn blank_source_names_use_slice_numbers_and_steps_keep_solo_but_clear_mute() {
    let mut p = cuts(12000, &[0, 6000]);
    p.channels[0].name = "  ".into();
    p.channels[0].mute = true;
    p.channels[0].solo = true;
    let write = plan(&p, 1, Steps).unwrap();
    assert_eq!(write.project.channels[0], p.channels[0]);
    for (i, c) in write.project.channels[1..].iter().enumerate() {
        assert_eq!(c.name, format!("Slice {}", i + 1));
        assert!(c.solo && !c.mute);
    }
}

fn recorded(channel: u32, id: NoteId, on: bool) -> RecordEvent {
    let position = if on { 0 } else { 100 };
    RecordEvent::Note {
        channel: ChannelId(channel),
        key: 65,
        velocity: 0.7,
        on,
        tick: u64::from(position),
        position,
        take: 9,
        id,
    }
}

impl WriteRig {
    fn mark(&self) -> RecordEvent {
        RecordEvent::Mark {
            id: self.controller.lock().unwrap().record_mark(),
        }
    }
}

#[test]
fn a_late_release_after_a_write_starts_a_separate_undo_step() {
    let mut r = WriteRig::new(false);
    let first = NoteId::live();
    let late = NoteId::live();
    let events = [
        r.mark(),
        recorded(3, first, true),
        recorded(3, late, true),
        recorded(3, first, false),
    ];
    assert!(
        r.s.collect_recorded(&events, Instant::now())
            .revision
            .is_some()
    );
    let initial = r.s.current_pattern().notes;
    r.confirm(Steps);
    let written = r.s.current_pattern().notes;
    assert!(
        r.s.collect_recorded(&[recorded(3, late, false)], Instant::now())
            .revision
            .is_some()
    );
    assert_eq!(r.s.current_pattern().notes.len(), written.len() + 1);
    r.history(true);
    assert_eq!(r.s.current_pattern().notes, written);
    r.history(true);
    assert_eq!(r.s.current_pattern().notes, initial);
    r.history(false);
    r.history(false);
    assert_eq!(r.s.current_pattern().notes.len(), written.len() + 1);
}

#[test]
fn a_gesture_captured_before_the_write_cannot_edit_the_new_pattern() {
    for mode in [Notes, Steps] {
        let mut r = WriteRig::new(true);
        let stamp = r.s.pattern_stamp();
        r.confirm(mode);
        let before = r.snapshot();
        assert!(
            r.s.apply_stamped(
                stamp,
                Edit::ToggleStep {
                    channel: 3,
                    step: 2
                },
                Instant::now()
            )
            .is_err()
        );
        assert_eq!(r.snapshot(), before);
    }
}

#[test]
fn undo_forgets_a_press_held_on_a_written_row() {
    let mut r = WriteRig::new(false);
    r.confirm(Steps);
    let events = [r.mark(), recorded(4, NoteId::live(), true)];
    r.s.collect_recorded(&events, Instant::now());
    assert!(matches!(
        r.s.settle_recording(),
        Err(SessionError::RecordingSettling)
    ));
    r.history(true);
    r.s.settle_recording().unwrap();
}

#[test]
fn redo_ignores_events_from_the_previous_row_instance_but_records_new_presses() {
    let mut r = WriteRig::new(false);
    r.confirm(Steps);
    let old = NoteId::live();
    r.history(true);
    r.history(false);
    let before = r.snapshot();
    let events = [r.mark(), recorded(4, old, true), recorded(4, old, false)];
    assert!(
        r.s.collect_recorded(&events, Instant::now())
            .revision
            .is_none()
    );
    assert_eq!(r.snapshot(), before);
    let new = NoteId::live();
    assert!(
        r.s.collect_recorded(
            &[recorded(4, new, true), recorded(4, new, false)],
            Instant::now()
        )
        .revision
        .is_some()
    );
}

#[test]
fn a_written_row_can_return_to_original_repair_its_trim_and_replay_every_step() {
    let mut r = WriteRig::new(false);
    r.confirm(Steps);
    let stamp = r.s.sampler_stamp(4).unwrap();
    let original =
        r.s.plan_sampler_edit(&stamp, SamplerChange::Original)
            .unwrap();
    r.s.apply_sampler_edit(original, SamplerDecision::Confirm, Instant::now())
        .unwrap();
    r.s.apply(
        Edit::SetSamplerParam {
            channel: 4,
            param: "start".into(),
            value: 0.25,
        },
        Instant::now(),
    )
    .unwrap();
    let trim = r.s.sampler_trim_view(4).unwrap();
    assert!(
        r.s.sampler_trim_reset(4, &trim.stamp, Instant::now())
            .unwrap()
            .changed
    );
    let repaired = r.s.project().channels.clone();
    r.drain();
    for _ in 0..4 {
        r.history(true);
    }
    assert_eq!(r.s.project().channels.len(), 2);
    for _ in 0..4 {
        r.history(false);
    }
    assert_eq!(r.s.project().channels, repaired);
    let current = r.s.sampler_trim_view(4).unwrap();
    assert_ne!(current.stamp, trim.stamp);
    r.s.sampler_trim_undo(4, &current.stamp, &current.undo.unwrap(), Instant::now())
        .unwrap();
    assert_eq!(r.s.sampler_trim_view(4).unwrap().start, 0.25);
}

#[test]
fn trim_remnant_with_equal_rounded_endpoints_does_not_cancel_other_hits() {
    let mut p = cuts(1800, &[0, 600, 1190]);
    let e = recipe(&mut p);
    e.map = e.map.trim(0..1204).unwrap();
    // The last 14 frames span more than half a tick. Both edges round to 48.
    for mode in [Notes, Steps] {
        let written = plan(&p, 1, mode).unwrap();
        assert_eq!(written.added_notes, 2);
        assert_eq!(
            written.new_channels.len(),
            if mode == Steps { 2 } else { 0 }
        );
    }
}

#[test]
fn notes_use_the_full_last_slice_if_the_pattern_has_room() {
    let mut p = cuts(3843 * 25, &[0, 1000 * 25]);
    p.patterns[0].steps = 32;
    let write = plan(&p, 1, Notes).unwrap();
    let pattern = &write.project.patterns[0];
    assert_eq!(pattern.steps, 32);
    let last = pattern.notes.last().unwrap();
    assert_eq!(last.tick + last.length, 3843);
}
