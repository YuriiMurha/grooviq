//! Removal and Undo can give the controller a different row order from the project.
use grooviq_engine::{
    AudioProcessor, ChannelId, Command, Controller, EngineConfig, NoteId, engine,
    render_offline_with,
};
use grooviq_project::{
    Loaded, Project, SampleFile, decode_samples,
    mixer::{Assignment, Level, MASTER, Mode, SourceKey, Track},
    session::{Edit, Session},
};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Instant,
};

fn fixture(routed: bool) -> Loaded {
    let mut project = Project::new();
    let file = SampleFile {
        name: "blip.flac".into(),
        bytes: Arc::new(include_bytes!("../../engine/tests/data/blip.flac").to_vec()),
    };
    let mut samples = grooviq_project::SampleFiles::new();
    for (id, volume) in [(1, 0.11), (2, 0.27), (3, 0.43)] {
        project.channels.push(
            serde_json::from_value(serde_json::json!({
                "id":id, "name":"Loop", "volume":volume, "sample":{"path":"blip.flac"}
            }))
            .unwrap(),
        );
        samples.insert(id, file.clone());
    }
    project.next_id = 4;
    if routed {
        project.mixer.mode = Mode::Routed;
        let bus = project.mixer.take_track_id().unwrap();
        project.mixer.tracks.push(Track {
            id: bus,
            output: Some(MASTER),
            level: Level::Db(-6.),
            ..Track::master()
        });
        for id in 1..=3 {
            project.mixer.sources.push(Assignment {
                source: SourceKey::Channel(id),
                destination: bus,
            });
        }
    }
    Loaded {
        project,
        samples,
        warnings: Vec::new(),
    }
}

fn history(session: &mut Session, undo: bool) {
    let (generation, revision) = session.mixer_stamp();
    session
        .step_project_history(generation, revision, undo, Instant::now())
        .unwrap();
}

fn compare(
    controller: &Mutex<Controller>,
    processor: &mut AudioProcessor,
    session: &Session,
    config: EngineConfig,
    callback: usize,
) {
    let events = [1, 2, 3].map(|id| {
        (
            0,
            Command::ChannelNote {
                channel: ChannelId(id),
                key: 60,
                velocity: 1.,
                on: true,
                id: NoteId(u64::from(id)),
            },
        )
    });
    for &(_, command) in &events {
        controller.lock().unwrap().send(command).unwrap();
    }
    let mut live = [0.; 4096];
    for chunk in live.chunks_mut(2 * callback) {
        processor.process(chunk, 2);
    }
    let export = render_offline_with(
        config,
        session.checked_export_state().unwrap(),
        &events,
        2048,
        callback,
    );
    assert!(export.iter().any(|s| s.abs() > 0.01));
    if let Some(i) = live
        .iter()
        .zip(&export)
        .position(|(a, b)| a.to_bits() != b.to_bits())
    {
        panic!(
            "callback {callback}, sample {i}: live {}, export {}",
            live[i], export[i]
        );
    }
}

fn remove_restore(routed: bool) {
    for callback in [64, 512] {
        let config = EngineConfig {
            sample_rate: 48_000.,
        };
        let (c, mut p) = engine(config);
        let c = Arc::new(Mutex::new(c));
        let mut session = Session::new(c.clone());
        let loaded = fixture(routed);
        let decoded = decode_samples(&loaded);
        session
            .open(Path::new("/generated/order.grooviq"), loaded, decoded)
            .unwrap();
        let original = session.project().channels.clone();
        p.process(&mut [0.; 1024], 2);

        session
            .apply(Edit::RemoveChannel { channel: 1 }, Instant::now())
            .unwrap();
        p.process(&mut [0.; 1024], 2);
        history(&mut session, true);
        assert_eq!(session.project().channels, original);
        compare(&c, &mut p, &session, config, callback);

        // All three are still playing. Undo again after just 64 of the 240 fade frames.
        history(&mut session, false);
        assert_eq!(session.project().channels, original[1..]);
        let mut fading = [0.; 128];
        p.process(&mut fading, 2);
        assert!(fading.iter().any(|s| s.abs() > 0.01));
        history(&mut session, true);
        assert_eq!(session.project().channels, original);
        // Let the old hits finish before comparing the next attack to a fresh export.
        p.process(&mut [0.; 8192], 2);
        compare(&c, &mut p, &session, config, callback);

        let rebuilt = EngineConfig {
            sample_rate: 44_100.,
        };
        assert!(c.lock().unwrap().reconfigure(&mut p, rebuilt));
        compare(&c, &mut p, &session, rebuilt, callback);
    }
}

#[test]
fn restored_direct_channels_match_export_before_and_after_a_rebuild() {
    remove_restore(false);
}

#[test]
fn restored_routed_channels_match_export_before_and_after_a_rebuild() {
    remove_restore(true);
}
