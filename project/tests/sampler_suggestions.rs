use grooviq_project::{ProjectKey, SCALES, sampler_edit::match_shift};

fn key(root: u8, scale: &str) -> ProjectKey {
    ProjectKey {
        root,
        scale: scale.into(),
    }
}

#[test]
fn exact_scale_or_no_match() {
    let c_major = key(0, "major");
    let a_minor = key(9, "minor");
    let c_blues = key(0, "blues");
    assert_eq!(match_shift(&c_major, &a_minor), Some(0));
    assert_eq!(match_shift(&c_major, &c_blues), None);
    assert_eq!(match_shift(&c_major, &key(6, "major")), Some(6));
    assert_eq!(match_shift(&c_major, &key(11, "major")), Some(-1));
    for (name, _) in SCALES {
        assert_eq!(
            match_shift(&key(11, name), &key(1, name)),
            Some(2),
            "{name}"
        );
    }
    assert_eq!(match_shift(&key(12, "major"), &c_major), None);
    assert_eq!(match_shift(&c_major, &key(0, "unknown")), None);
}

use grooviq_project::{
    AudioAsset, Note, Project, SampleFiles, SampleRef, TimeSignature,
    sampler_edit::{Confidence, KeyHint, Provenance, SourceView, suggest},
};

fn view<'a>(pcm: &'a [f32], filename: &'a str) -> SourceView<'a> {
    SourceView {
        left: pcm,
        right: pcm,
        rate: 48000,
        filename,
        loop_bpm: None,
        one_shot: false,
    }
}

#[test]
fn explicit_tag_beats_filename_then_resolves_half_and_double_time() {
    let pcm = vec![0.; 96000];
    let mut source = view(&pcm, "drums_130BPM_Dbmin.wav");
    source.loop_bpm = Some(76.);
    let s = suggest(source, 150., TimeSignature::default()).unwrap();
    let bpm = s.tempo.unwrap();
    assert_eq!(bpm.value, 152.);
    assert_eq!(bpm.provenance, Provenance::LoopTag);
    assert_eq!(bpm.confidence, Confidence::High);
    let name = s.key.unwrap();
    assert_eq!(name.value, KeyHint::Scale(key(1, "minor")));
    assert_eq!(name.provenance, Provenance::Filename);
    source.loop_bpm = None;
    let bpm = suggest(source, 70., TimeSignature::default())
        .unwrap()
        .tempo
        .unwrap();
    assert_eq!(bpm.value, 65.);
    assert_eq!(bpm.provenance, Provenance::Filename);
    source.filename = "Chords_BPM 122.5_F# major.wav";
    let s = suggest(source, 124., TimeSignature::default()).unwrap();
    assert_eq!(s.tempo.unwrap().value, 122.5);
    assert_eq!(s.key.unwrap().value, KeyHint::Scale(key(6, "major")));
}

#[test]
fn whole_bars_use_the_written_meter_and_unpitched_drums_have_no_key() {
    let mut drums = vec![0.; 72000];
    for i in [0, 24000, 48000] {
        drums[i] = 0.5;
    }
    for meter in [
        TimeSignature { beats: 3, unit: 4 },
        TimeSignature { beats: 6, unit: 8 },
    ] {
        let s = suggest(view(&drums, "kit_808_take2.wav"), 121., meter).unwrap();
        let bpm = s.tempo.unwrap();
        assert_eq!(bpm.provenance, Provenance::WholeBars);
        assert_eq!(bpm.value, 120.);
        assert!(s.key.is_none());
    }
}

#[test]
fn off_grid_excerpt_can_use_repeated_attacks_instead_of_the_file_length() {
    let mut drums = vec![0.; 82400];
    for i in [2400, 26400, 50400, 74400] {
        drums[i] = 0.5;
    }
    let s = suggest(view(&drums, "break.wav"), 123., TimeSignature::default()).unwrap();
    let bpm = s.tempo.unwrap();
    assert_eq!(bpm.provenance, Provenance::Signal);
    assert_eq!(bpm.value, 120.);
    assert!(s.key.is_none());
}

#[test]
fn pitched_single_hits_target_only_the_root_and_never_require_a_project_key() {
    // A4 as a triangle wave, with inverted stereo.
    let a: Vec<_> = (0..12000)
        .map(|i| ((i * 440 % 48000) as f32 / 24000. - 1.).abs() - 0.5)
        .collect();
    let opposite: Vec<_> = a.iter().map(|x| -x).collect();
    let mut src = view(&a, "pluck.wav");
    src.one_shot = true;
    src.right = &opposite;
    let s = suggest(src, 120., TimeSignature::default()).unwrap();
    assert!(s.tempo.is_none());
    let pitch = s.key.unwrap();
    assert_eq!(pitch.provenance, Provenance::Signal);
    assert_eq!(pitch.value, KeyHint::Root(9));
    assert_eq!(pitch.value.shift_to(None), None);
    assert_eq!(pitch.value.shift_to(Some(&key(3, "blues"))), Some(6));
    src.filename = "pluck_G#.wav";
    let pitch = suggest(src, 120., TimeSignature::default())
        .unwrap()
        .key
        .unwrap();
    assert_eq!(pitch.value, KeyHint::Root(8));
    assert_eq!(pitch.provenance, Provenance::Filename);
}

#[test]
fn bad_sources_and_meter_do_not_create_guesses() {
    let common = TimeSignature::default();
    let silence = vec![0.; 48000];
    let s = suggest(view(&silence, "amazing-808.wav"), 120., common).unwrap();
    assert!(s.key.is_none());
    assert!(s.tempo.is_none());
    assert!(suggest(view(&[f32::NAN], "beat_120bpm.wav"), 120., common).is_err());
    assert!(suggest(view(&silence, ""), f32::INFINITY, common).is_err());
    assert!(
        suggest(
            view(&silence, ""),
            120.,
            TimeSignature { beats: 3, unit: 0 }
        )
        .is_err()
    );
}

#[test]
fn tonal_evidence_needs_an_unambiguous_root_and_mode() {
    let mut pcm = Vec::new();
    for hz in [262, 262, 330, 392] {
        pcm.extend((0..4800).map(|i| ((i * hz % 48000) as f32 / 24000. - 1.).abs() - 0.5));
    }
    let estimate = suggest(view(&pcm, "chords.wav"), 120., TimeSignature::default())
        .unwrap()
        .key
        .unwrap();
    assert_eq!(estimate.value, KeyHint::Scale(key(0, "major")));
    assert_eq!(estimate.provenance, Provenance::Signal);
    assert_eq!(estimate.confidence, Confidence::Low);
    let ambiguous = suggest(
        view(&pcm[4800..], "chords.wav"),
        120.,
        TimeSignature::default(),
    )
    .unwrap();
    assert!(ambiguous.key.is_none());
    let tagged = suggest(
        view(&pcm, "808_BPM_100_G_minor_pentatonic.wav"),
        120.,
        TimeSignature::default(),
    )
    .unwrap();
    assert_eq!(
        tagged.key.unwrap().value,
        KeyHint::Scale(key(7, "minor_pentatonic"))
    );
    assert_eq!(tagged.tempo.unwrap().value, 100.);
}

#[test]
fn noise_is_not_a_pitched_hit_and_directory_tags_do_not_leak() {
    let mut seed = 903u32;
    let noise: Vec<_> = (0..48000)
        .map(|_| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            seed as f32 / u32::MAX as f32 - 0.5
        })
        .collect();
    let mut v = view(&noise, "C_minor_120bpm/hats.wav");
    v.one_shot = true;
    let suggestions = suggest(v, 122., TimeSignature::default()).unwrap();
    assert!(suggestions.key.is_none());
    assert!(suggestions.tempo.is_none());
}

#[test]
fn suggestions_and_project_key_changes_preserve_accepted_metadata_and_notes_after_open() {
    use grooviq_engine::{EngineConfig, engine};
    use grooviq_project::{
        SampleFile, decode_samples, load, save,
        session::{Edit, Session},
    };
    use std::{
        sync::{Arc, Mutex},
        time::Instant,
    };

    let mut project = Project::new();
    project
        .channels
        .push(serde_json::from_str(r#"{"id":1,"name":"Hit"}"#).unwrap());
    project.patterns[0].notes.push(Note {
        id: 1,
        channel: 1,
        tick: 240,
        length: 180,
        key: 67,
        velocity: 0.75,
        slide: false,
    });
    project.patterns[0].next_note_id = 2;
    project.arrangement.audio_assets.push(AudioAsset {
        id: 2,
        sample: SampleRef {
            path: "beat_128bpm_Dm.wav".into(),
            file: None,
        },
        source_rate: 48000,
        source_frames: 4,
        original_tempo: Some(100.),
        original_key: Some(key(0, "major")),
    });
    project.next_id = 3;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ideas.grooviq");
    // Four frames of generated mono PCM at 48 kHz.
    let bytes=Arc::new(b"RIFF\x2c\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\xbb\0\0\x00\x77\x01\0\x02\0\x10\0data\x08\0\0\0\0\x10\0\x20\0\x30\0\x40".to_vec());
    let mut files = SampleFiles::new();
    files.insert(
        2,
        SampleFile {
            name: "beat_128bpm_Dm.wav".into(),
            bytes: bytes.clone(),
        },
    );
    save(&project, &files, &path).unwrap();
    let loaded = load(&path).unwrap();
    let decoded = decode_samples(&loaded);
    let audio = decoded.samples[&2].clone();
    assert_eq!(audio.l, [0.125, 0.25, 0.375, 0.5]);
    let (controller, _processor) = engine(EngineConfig {
        sample_rate: 48000.,
    });
    let mut session = Session::new(Arc::new(Mutex::new(controller)));
    session.open(&path, loaded, decoded).unwrap();
    let before = session.project().clone();
    assert_eq!(
        before.arrangement.audio_assets[0].original_tempo,
        Some(100.)
    );
    assert_eq!(
        before.arrangement.audio_assets[0].original_key,
        Some(key(0, "major"))
    );
    assert_eq!(before.patterns[0].notes, project.patterns[0].notes);
    let proposals = suggest(
        view(
            &audio.l,
            before.arrangement.audio_assets[0]
                .sample
                .path
                .to_str()
                .unwrap(),
        ),
        before.bpm,
        before.time_signature,
    )
    .unwrap();
    assert_eq!(proposals.tempo.unwrap().value, 128.);
    assert_eq!(
        proposals.key.unwrap().value,
        KeyHint::Scale(key(2, "minor"))
    );
    assert_eq!(session.project(), &before);
    for target in [Some(key(9, "minor")), None] {
        session
            .apply(
                Edit::SetProjectKey {
                    key: target.clone(),
                },
                Instant::now(),
            )
            .unwrap();
        assert_eq!(session.project().key, target);
        assert_eq!(
            session.project().arrangement.audio_assets,
            before.arrangement.audio_assets
        );
        assert_eq!(session.project().patterns, before.patterns);
    }
    let saved = session
        .save(Some(&dir.path().join("after.grooviq")), dir.path())
        .unwrap();
    let reopened = load(&saved).unwrap();
    assert_eq!(reopened.samples[&2].bytes, bytes);
    assert_eq!(
        reopened.project.arrangement.audio_assets,
        before.arrangement.audio_assets
    );
    assert_eq!(reopened.project.patterns[0].notes, before.patterns[0].notes);
}
