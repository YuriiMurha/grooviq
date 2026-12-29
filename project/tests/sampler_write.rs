use WriteMode::{Notes, Steps};
use grooviq_engine::{MAX_CHANNELS, STEP_TICKS};
use grooviq_project::{
    DEFAULT_KEY, DEFAULT_VELOCITY, MAX_NOTES_PER_PATTERN, MAX_STEPS, Note, Pattern, Project,
    SampleFile, TimeSignature, is_plain_step,
    mixer::{Assignment, MASTER, Mode, SourceKey, Track},
    notes::sampler_write::{WriteError, WriteMode, plan},
    sampler_edit::{
        Accepted, ChannelEdit, Playback, Provenance, SamplerEdit, SliceSettings, TimingError,
    },
};
use std::sync::Arc;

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
    reject(&p, Steps, WriteError::TooManyChannels);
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
