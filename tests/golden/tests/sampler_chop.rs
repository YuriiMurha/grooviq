use grooviq_engine::{ChannelId, Command, EngineConfig, NoteId, render_offline_with};
use grooviq_golden::{SAMPLE_RATE, compare_exact, read_wav, write_wav};
use grooviq_project::{
    Project, SampleFiles, SampleRef, decode_samples, engine_state, load, read_sample_file,
    sampler_edit::{Playback, SamplerEdit, SliceSettings},
    save,
};

#[test]
fn saved_chop_matches_the_reference_and_callback_sizes() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("generated.wav");
    let samples: Vec<_> = (0..4096)
        .flat_map(|i| {
            let phase = std::f64::consts::TAU * 213. * f64::from(i) / f64::from(SAMPLE_RATE);
            [
                (libm::sin(phase) * 0.4) as f32,
                (libm::cos(phase * 1.7) * 0.3) as f32,
            ]
        })
        .collect();
    write_wav(&source, &samples);
    let file = read_sample_file(&source).unwrap();
    let mut edit = SamplerEdit::new(&file, SAMPLE_RATE, 4096).unwrap();
    edit.map = edit
        .map
        .recut(&[0, 1111, 2024], 0)
        .unwrap()
        .trim(80..4000)
        .unwrap();
    edit.map = edit
        .map
        .with_settings(
            0,
            SliceSettings {
                reverse: true,
                cents: 325,
                fade_out: 120,
                gain: 0.75,
                ..Default::default()
            },
        )
        .unwrap();
    edit.map = edit
        .map
        .with_settings(
            1,
            SliceSettings {
                muted: true,
                ..Default::default()
            },
        )
        .unwrap();
    edit.map = edit.map.with_triggers(&[0, 982, 2100]).unwrap();
    edit.fade_in = 180;
    edit.fade_out = 340;
    edit.level = 1.5;
    let mut project = Project::new();
    let mut channel: grooviq_project::Channel =
        serde_json::from_str(r#"{"id":1,"name":"Generated"}"#).unwrap();
    channel.sample = Some(SampleRef {
        path: "generated.wav".into(),
        file: None,
    });
    project.channels.push(channel);
    project.next_id = 2;
    let files = SampleFiles::from([(1, file)]);
    let path = dir.path().join("sampler.grooviq");
    let mut all = Vec::new();
    for mode in [Playback::Slices, Playback::One(0), Playback::Whole] {
        edit.mode = mode;
        project.channels[0].sampler_edit = Some(Box::new(edit.clone().into()));
        save(&project, &files, &path).unwrap();
        let loaded = load(&path).unwrap();
        assert!(loaded.warnings.is_empty());
        let state = engine_state(&loaded.project, &decode_samples(&loaded).samples).unwrap();
        assert!(state.channels[0].instrument.sampler_revision().is_some());
        let note = |key| Command::ChannelNote {
            channel: ChannelId(1),
            key,
            velocity: 1.,
            on: true,
            id: NoteId(u64::from(key)),
        };
        let events = if mode == Playback::Slices {
            vec![(0, note(60)), (1300, note(61)), (2100, note(62))]
        } else {
            vec![(0, note(if mode == Playback::Whole { 60 } else { 65 }))]
        };
        let render = |block| {
            render_offline_with(
                EngineConfig {
                    sample_rate: SAMPLE_RATE as f32,
                },
                state.clone(),
                &events,
                4096,
                block,
            )
        };
        let audio = render(64);
        compare_exact(&audio, &render(512)).unwrap();
        assert!(audio.iter().all(|v| v.is_finite()));
        assert!(audio[..1200].iter().any(|v| v.abs() > 0.05));
        if mode != Playback::One(0) {
            assert!(audio[3000..4000].iter().all(|&v| v == 0.));
            assert!(audio[5000..6000].iter().any(|v| v.abs() > 0.05));
        }
        all.extend(audio);
    }
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/refs/sampler_chop.wav");
    if std::env::var("GOLDEN_UPDATE").as_deref() == Ok("1") {
        write_wav(path, &all);
    }
    compare_exact(&all, &read_wav(path)).unwrap();
}
