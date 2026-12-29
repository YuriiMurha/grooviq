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

#[test]
fn accidentals_case_and_conflicting_keys_are_distinct() {
    let pcm = [0.; 128];
    let named = |file| {
        suggest(view(&pcm, file), 120., TimeSignature::default())
            .unwrap()
            .key
    };
    for (name, root) in [
        ("Pad_F♯m_120bpm", 6),
        ("Bass_B♭_minor", 10),
        ("Lead_C♯_Minor", 1),
        ("Bass_B_♭_minor", 10),
        ("F_sharp_minor", 6),
        ("A_flat_Min", 8),
        ("Vocal_Loop_I_Am_Free_128bpm_Cmin", 0),
        ("Am", 9),
        ("Fm", 5),
        ("Gm", 7),
    ] {
        let proposal = named(name).unwrap_or_else(|| panic!("{name}"));
        assert_eq!(proposal.value, KeyHint::Scale(key(root, "minor")), "{name}");
        assert_eq!(proposal.confidence, Confidence::High);
    }
    for name in [
        "FM_Bass",
        "AM_Radio",
        "GM_Drum",
        "I_Am_Free",
        "Em_Dm",
        "Am-F-C-G",
        "Dm_Key_of_F",
        "C_major_C_minor",
        "F##m",
        "F♮_minor",
        "B_flat_sharp_minor",
    ] {
        assert!(named(name).is_none(), "{name}");
    }
    assert_eq!(named("keys_am_loop").unwrap().confidence, Confidence::Low);
}

#[test]
fn pack_names_support_a_single_tempo_and_octave_but_not_drum_variants() {
    let silence = [0.; 128];
    let named = |name, one_shot| {
        let mut v = view(&silence, name);
        v.one_shot = one_shot;
        suggest(v, 120., TimeSignature::default()).unwrap()
    };
    for (name, expected) in [
        ("XY_128_Am_Synth_Loop", 128.),
        ("140_Gm_Guitar", 140.),
        ("Guitar Loop - 100 - E minor", 100.),
    ] {
        let bpm = named(name, false).tempo.unwrap();
        assert_eq!((bpm.value, bpm.confidence), (expected, Confidence::Low));
    }
    for file in ["808", "59", "201", "128_140", "01_take_2"] {
        assert!(named(file, false).tempo.is_none(), "{file}");
    }
    for (name, root) in [
        ("808_F#1", 6),
        ("Bell_Eb5", 3),
        ("Tom_Low_E2", 4),
        ("Bass_F_sharp_minor_140", 6),
    ] {
        let k = named(name, true).key.unwrap();
        assert_eq!(
            (k.value, k.confidence),
            (KeyHint::Root(root), Confidence::High)
        );
    }
    for name in ["Clap_A", "Hat_C", "Kick_D", "Snare_E", "a.wav", "b.wav"] {
        assert!(named(name, true).key.is_none(), "{name}");
    }
    let tone = tones(&[440, 440]);
    let mut v = view(&tone, "pluck_A_120BPM.wav");
    v.one_shot = true;
    v.loop_bpm = Some(120.);
    let s = suggest(v, 120., TimeSignature::default()).unwrap();
    assert!(s.tempo.is_none());
    assert_eq!(s.key.unwrap().provenance, Provenance::Filename);
    v.filename = "pluck_C.wav";
    let k = suggest(v, 120., TimeSignature::default())
        .unwrap()
        .key
        .unwrap();
    assert_eq!(
        (k.value, k.provenance),
        (KeyHint::Root(9), Provenance::Signal)
    );
    assert_eq!(KeyHint::Root(9).shift_to(Some(&key(1, "unknown"))), None);
}

fn tones(notes: &[i32]) -> Vec<f32> {
    notes
        .iter()
        .flat_map(|&hz| (0..4800).map(move |i| ((i * hz % 48000) as f32 / 24000. - 1.).abs() - 0.5))
        .collect()
}

#[test]
fn unpitched_detuned_and_incomplete_signal_evidence_is_rejected() {
    let estimate = |notes: &[i32], one_shot| {
        let pcm = tones(notes);
        let mut v = view(&pcm, "test.wav");
        v.one_shot = one_shot;
        suggest(v, 120., TimeSignature::default())
            .unwrap()
            .key
            .map(|p| p.value)
    };
    for notes in [
        &[262, 262, 392][..],
        &[262, 262, 330],
        &[262, 262, 311, 330, 392],
        &[262, 262, 330, 392, 277],
        &[262, 330, 392],
    ] {
        assert!(estimate(notes, false).is_none(), "{notes:?}");
    }
    assert_eq!(
        estimate(&[262, 262, 311, 392], false),
        Some(KeyHint::Scale(key(0, "minor")))
    );
    assert!(estimate(&[440, 440, 330], true).is_none());
    assert_eq!(
        estimate(&[440, 440, 440, 330], true),
        Some(KeyHint::Root(9))
    );
    for hz in [30, 452, 429, 1976] {
        assert!(estimate(&[hz], true).is_none(), "{hz}");
    }
    assert_eq!(estimate(&[448], true), Some(KeyHint::Root(9)));
}

fn clicks(frames: usize, step: usize, accent: usize) -> Vec<f32> {
    let mut x = vec![0.; frames];
    for (i, s) in x.iter_mut().step_by(step).enumerate() {
        *s = if i % accent == 0 { 1. } else { 0.25 };
    }
    x
}

#[test]
fn a_long_pulse_is_measured_before_ranking_the_strongest_63_hits() {
    let mut x = clicks(48000 * 60, 30968, 1);
    // Vary the strength so the 63 retained hits do not form a steady rhythm.
    for (i, s) in x.iter_mut().step_by(30968).enumerate() {
        *s = 0.25 + ((i * 37) % 97) as f32 / 150.;
    }
    let s = suggest(view(&x, "beat.wav"), 120., TimeSignature::default()).unwrap();
    assert_eq!(s.cuts.hits.len(), 63);
    assert!(s.cuts.omitted > 20);
    let b = s.tempo.unwrap();
    assert!((b.value - 93.).abs() < 0.01);
    assert_eq!(
        (b.provenance, b.confidence),
        (Provenance::Signal, Confidence::Low)
    );
}

#[test]
fn pulse_and_duration_must_agree_before_proposing_whole_bars() {
    let estimate = |pcm: &[f32]| {
        suggest(view(pcm, "kit.wav"), 120., TimeSignature::default())
            .unwrap()
            .tempo
    };
    let quiet = vec![0.; 96000];
    assert!(estimate(&quiet).is_none());
    let sound = vec![0.25; 96000];
    let b = estimate(&sound).unwrap();
    assert_eq!((b.value, b.confidence), (120., Confidence::Low));
    assert!(estimate(&vec![0.25; 94001]).is_none());
    assert!(estimate(&vec![0.25; 82400]).is_none());
    let exact = estimate(&clicks(512000, 32000, 1)).unwrap();
    assert_eq!(
        (exact.value, exact.provenance, exact.confidence),
        (90., Provenance::WholeBars, Confidence::Medium)
    );
    let contrary = estimate(&clicks(192000, 28800, 1)).unwrap();
    assert_eq!(
        (contrary.value, contrary.provenance),
        (100., Provenance::Signal)
    );
    for (step, accent) in [(7200, 4), (9600, 3), (7200, 1)] {
        let b = estimate(&clicks(480000, step, accent)).unwrap();
        assert_eq!(b.value, 100., "{step} / {accent}");
    }
    let mut uneven = vec![0.; 82400];
    for i in [1000, 12000, 33000, 44000, 69000] {
        uneven[i] = 0.5;
    }
    assert!(estimate(&uneven).is_none());
}

#[test]
fn plausible_whole_bars_have_limited_tolerance_and_confidence() {
    let estimate = |seconds: f64| {
        let wav = vec![0.1; (seconds * 48000.).round() as usize];
        suggest(view(&wav, "untagged"), 120., TimeSignature::default())
            .unwrap()
            .tempo
    };
    let close = estimate(240. / 120.8).unwrap();
    assert_eq!(close.confidence, Confidence::Low);
    assert!((close.value - 120.8).abs() < 0.01);
    assert!(estimate(240. / 122.4).is_none());
    assert!(estimate(240. / 90.015).is_some());
    assert!(estimate(240. / 90.035).is_none());
    assert!(estimate(0.1).is_none());
    assert!(estimate(16.).is_some());
    assert!(estimate(64.).is_none());
    assert!(estimate(500.).is_none());
}

#[test]
fn accented_downbeats_do_not_halve_quarter_note_loops() {
    for bpm in [120., 128., 140.] {
        for bars in [4, 8] {
            let period = 48_000. * 60. / bpm;
            let mut pcm = vec![0.; (period * f64::from(4 * bars)).round() as usize];
            for i in 0..4 * bars {
                pcm[(period * f64::from(i)).round() as usize] = if i % 4 == 0 { 1. } else { 0.7 };
            }
            let t = suggest(view(&pcm, "loop"), bpm as f32, TimeSignature::default())
                .unwrap()
                .tempo
                .unwrap();
            assert!(
                (f64::from(t.value) - bpm).abs() < 0.01,
                "{bpm} {bars} {t:?}"
            );
            assert_eq!(
                (t.provenance, t.confidence),
                (Provenance::WholeBars, Confidence::Medium)
            );
        }
    }
}

#[test]
fn groups_of_three_are_interpreted_in_the_written_meter() {
    for (beats, unit, step, accent) in [
        (3, 4, 24_000, 0),
        (3, 4, 24_000, 1),
        (6, 8, 12_000, 0),
        (4, 4, 8_000, 0),
    ] {
        let mut pcm = vec![0.; if beats == 4 { 384_000 } else { 288_000 }];
        for (n, sample) in pcm.iter_mut().step_by(step).enumerate() {
            *sample = if n % 3 == accent { 1. } else { 0.25 };
        }
        let t = suggest(view(&pcm, "beat"), 120., TimeSignature { beats, unit })
            .unwrap()
            .tempo
            .unwrap();
        assert_eq!(
            (t.value, t.provenance, t.confidence),
            (120., Provenance::WholeBars, Confidence::Medium),
            "{beats}/{unit}, accent {accent}"
        );
    }
    // With no matching bar count, 240 pulses/min could mean either 80 or 120 BPM.
    let x = clicks(43_200, 12_000, 1);
    for song in [80., 100.] {
        assert!(
            suggest(view(&x, "fill"), song, TimeSignature::default())
                .unwrap()
                .tempo
                .is_none()
        );
    }
}

#[test]
fn long_loops_require_a_pulse() {
    for bars in [16, 32] {
        let pcm = clicks(96_000 * bars, 24_000, 1);
        let t = suggest(view(&pcm, "loop"), 120., TimeSignature::default())
            .unwrap()
            .tempo
            .unwrap();
        assert_eq!(
            (t.value, t.provenance, t.confidence),
            (120., Provenance::WholeBars, Confidence::Medium)
        );
    }
    let mut swing = vec![0.; 48_000 * 60];
    for beat in swing.chunks_mut(20_571) {
        beat[0] = 1.;
        if let Some(off) = beat.get_mut(13_714) {
            *off = 0.5;
        }
    }
    assert!(
        suggest(view(&swing, "swing"), 140., TimeSignature::default())
            .unwrap()
            .tempo
            .is_none()
    );
}

#[test]
fn plain_numbers_need_support_and_do_not_override_the_sound() {
    let beats = clicks(512_000, 32_000, 1);
    let common = TimeSignature::default();
    for file in [
        "Take 64.wav",
        "Kick_073.wav",
        "Loop_24bit_96.wav",
        "Pack_Vol_120.wav",
    ] {
        let t = suggest(view(&beats, file), 120., common)
            .unwrap()
            .tempo
            .unwrap();
        assert_eq!(
            (t.value, t.provenance, t.confidence),
            (90., Provenance::WholeBars, Confidence::Medium),
            "{file}"
        );
    }
    for (pcm, file) in [
        (&beats[..], "Loop 90"),
        (&beats[..], "Loop 180"),
        (&beats[..210_001], "Loop 90"),
    ] {
        let t = suggest(view(pcm, file), 120., common)
            .unwrap()
            .tempo
            .unwrap();
        assert_eq!(
            (t.value, t.provenance, t.confidence),
            (90., Provenance::Filename, Confidence::Medium),
            "{file}"
        );
    }
    for name in ["Kick_073.wav", "073BPM.wav", "BPM_0120", "Pad_120.5.wav"] {
        assert!(
            suggest(view(&[0.; 128], name), 120., common)
                .unwrap()
                .tempo
                .is_none(),
            "{name}"
        );
    }
}

#[test]
fn case_words_and_variant_letters_do_not_change_a_written_key() {
    let named = |file| {
        suggest(view(&[0.; 128], file), 120., TimeSignature::default())
            .unwrap()
            .key
    };
    for file in [
        "EBM_Bass_Loop_125.wav",
        "Synth_DBM",
        "Pad_BB_minor",
        "Synth_CM_Chord.wav",
        "ebm_loop",
        "Who_Am_I_Vox",
        "Am_I_Dreaming",
        "I_am_here",
    ] {
        assert!(named(file).is_none(), "{file}");
    }
    for (file, root) in [
        ("Loop_Side_A_C_minor", 0),
        ("Loop_Part_B_Em", 4),
        ("Loop_A_Section_Dm", 2),
        ("Loop.Am.120.wav", 9),
        ("LOOP_CM.WAV", 0),
        ("Bass_Ebm", 3),
        ("Am_I_Dreaming_Em", 4),
    ] {
        assert_eq!(
            named(file).unwrap().value,
            KeyHint::Scale(key(root, "minor")),
            "{file}"
        );
    }
    let t = suggest(
        view(&[0.; 128], "Loop.Am.122.5BPM.wav"),
        120.,
        TimeSignature::default(),
    )
    .unwrap()
    .tempo
    .unwrap();
    assert_eq!(t.value, 122.5);
    assert_eq!(
        suggest(
            view(&[0.; 128], "Loop.Am.120"),
            120.,
            TimeSignature::default()
        )
        .unwrap()
        .tempo
        .unwrap()
        .value,
        120.
    );
}

#[test]
fn conflicting_or_unreadable_keys_block_even_a_clear_signal() {
    let pcm = tones(&[262, 262, 330, 392]);
    for file in [
        "Em_Dm.wav",
        "C_major_C_minor.wav",
        "C𝄪_minor.wav",
        "B𝄫_minor.wav",
        "F##m",
        "Fbbm",
        "Lead_#",
        "C#bad",
        "C#rock",
    ] {
        assert!(
            suggest(view(&pcm, file), 120., TimeSignature::default())
                .unwrap()
                .key
                .is_none(),
            "{file}"
        );
    }
    let mut v = view(&pcm, "Bell_C4_D5.wav");
    v.one_shot = true;
    assert!(
        suggest(v, 120., TimeSignature::default())
            .unwrap()
            .key
            .is_none()
    );
    v.filename = "Bell_A_C4.wav";
    assert_eq!(
        suggest(v, 120., TimeSignature::default())
            .unwrap()
            .key
            .unwrap()
            .value,
        KeyHint::Root(0)
    );
}

#[test]
fn progressions_and_conflicting_hit_names_do_not_choose_a_key() {
    let chord = tones(&[262, 262, 330, 392]);
    for file in [
        "Dm_G_C",
        "Am_D_G",
        "Em_A_D",
        "Gm_C_F",
        "Bm_E_A",
        "Fm_Bb_Eb",
        "F_G_Em",
        "Dm.G.C.wav",
        "key_of_F",
        "key_of_B_flat",
    ] {
        assert!(
            suggest(view(&chord, file), 120., TimeSignature::default())
                .unwrap()
                .key
                .is_none(),
            "{file}"
        );
    }
    let tone = tones(&[440, 440]);
    for file in ["Bb_F#_kick", "Kick_A_Bb"] {
        let mut v = view(&tone, file);
        v.one_shot = true;
        assert!(
            suggest(v, 120., TimeSignature::default())
                .unwrap()
                .key
                .is_none(),
            "{file}"
        );
    }
}

#[test]
fn uncertain_case_lowers_only_the_key_it_qualifies() {
    let named = |file, one_shot| {
        let mut v = view(&[0.; 128], file);
        v.one_shot = one_shot;
        suggest(v, 120., TimeSignature::default()).unwrap().key
    };
    for (name, root) in [("kick_bb", 10), ("kick_f#", 6), ("Hit_eb", 3)] {
        let proposal = named(name, true).unwrap();
        assert_eq!(
            (proposal.value, proposal.confidence),
            (KeyHint::Root(root), Confidence::Low),
            "{name}"
        );
    }
    for (name, root) in [
        ("SYNTH_CM_CHORD", 0),
        ("BASS_LOOP_CM", 0),
        ("PAD_BM_90", 11),
        ("E_M.wav", 4),
        ("C_M", 0),
    ] {
        let proposal = named(name, false).unwrap();
        assert_eq!(
            (proposal.value, proposal.confidence),
            (KeyHint::Scale(key(root, "minor")), Confidence::Low),
            "{name}"
        );
    }
    assert_eq!(named("Kick_Bb", true).unwrap().confidence, Confidence::High);
    assert!(named("Loop_C_M.wav", false).is_none());
    assert!(named("Bass_F#", false).is_none());
    let specific = named("kick_bb_C4.wav", true).unwrap();
    assert_eq!(
        (specific.value, specific.confidence),
        (KeyHint::Root(0), Confidence::High)
    );
    let dotted = suggest(
        view(&[0.; 128], "Loop_120.Am.wav"),
        120.,
        TimeSignature::default(),
    )
    .unwrap();
    assert_eq!(dotted.tempo.unwrap().value, 120.);
    assert_eq!(dotted.key.unwrap().value, KeyHint::Scale(key(9, "minor")));
}

#[test]
fn a_plain_number_needs_a_matching_pulse_for_medium_confidence() {
    let estimate = |pcm: &[f32], file, song| {
        suggest(view(pcm, file), song, TimeSignature::default())
            .unwrap()
            .tempo
    };
    for (file, seconds, bpm) in [
        ("Sample_96.wav", 5, 96.),
        ("Vol_120", 8, 120.),
        ("Kit_80", 6, 80.),
    ] {
        let pad = vec![0.25; seconds * 48000];
        let t = estimate(&pad, file, bpm).unwrap();
        assert_eq!(
            (t.value, t.confidence, t.provenance),
            (bpm, Confidence::Low, Provenance::Filename)
        );
    }
    let pad = vec![0.25; 96000];
    let contradicted = estimate(&pad, "Take 95", 120.).unwrap();
    assert_eq!(
        (contradicted.value, contradicted.provenance),
        (120., Provenance::WholeBars)
    );
    assert!(estimate(&vec![0.25; 16 * 96000], "pad", 120.).is_none());
    // Neither a binary reading nor a whole bar resolves this pulse on its own.
    let fill = clicks(43_200, 12_000, 1);
    assert!(estimate(&fill, "fill", 80.).is_none());
    assert!(estimate(&fill, "fill_95", 80.).is_none());
    let pulse = estimate(&fill, "fill_120", 80.).unwrap();
    assert_eq!(
        (pulse.confidence, pulse.provenance),
        (Confidence::Medium, Provenance::Filename)
    );
    // A whole-bar reading also corroborates a label when the pulses are sixteenths.
    let sixteenths = clicks(384_000, 6_000, 1);
    // A second fold would incorrectly admit a 60 BPM bar reading.
    assert_eq!(estimate(&sixteenths, "loop", 70.).unwrap().value, 120.);
    let labeled = estimate(&sixteenths, "loop_120", 120.).unwrap();
    assert_eq!(
        (labeled.provenance, labeled.confidence),
        (Provenance::Filename, Confidence::Medium)
    );
    let quarters = clicks(96_000, 24_000, 1);
    let nearby = estimate(&quarters, "loop_122", 120.).unwrap();
    assert_eq!(
        (nearby.value, nearby.confidence),
        (122., Confidence::Medium)
    );
    let outside = estimate(&fill, "fill", 81.).unwrap();
    assert_eq!((outside.value, outside.confidence), (60., Confidence::Low));
}
