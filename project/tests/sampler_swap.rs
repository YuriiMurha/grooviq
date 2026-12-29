//! Exercise the first hit queued immediately behind a browser sound replacement.
use grooviq_engine::{
    AudioProcessor, ChannelId, Command, Controller, EngineConfig, NoteId, engine,
    render_offline_with,
};
use grooviq_project::{
    Loaded, Project, SampleFile, SampleRef, decode_samples,
    mixer::{Assignment, Level, MASTER, Mode, SourceKey, Track},
    session::{Edit, SamplerDecision, Session},
};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Instant,
};

const RATE: EngineConfig = EngineConfig {
    sample_rate: 48_000.,
};

// Both files have the same name and length. Only the new file starts negative.
// Keeping the old Start marker on the new sound would play the positive tail.
fn sound(first: i16) -> SampleFile {
    let mut wav = b"RIFF".to_vec();
    wav.extend(4132u32.to_le_bytes());
    wav.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\xbb\0\0\x00\x77\x01\0\x02\0\x10\0data");
    // 48 kHz mono, signed 16-bit PCM.
    wav.extend(4096u32.to_le_bytes());
    for i in 0..2048 {
        wav.extend(if i < 512 { first } else { 8192 }.to_le_bytes());
    }
    SampleFile {
        name: "kick.wav".into(),
        bytes: Arc::new(wav),
    }
}

#[derive(Clone, Copy)]
enum Original {
    Loaded,
    Missing,
    Empty,
}

fn fixture(original: Original) -> Loaded {
    let mut project = Project::new();
    project.channels.push(
        serde_json::from_value(serde_json::json!({
            "id":1, "name":"My kick", "color":3, "volume":0.75, "pan":0.3, "solo":true,
            "choke":5, "sample":{"path":"kick.wav"},
            "sampler":{"start":0.25,"end":0.5,"loop_start":0.4,"declick":0.0,"gain":-2.0}
        }))
        .unwrap(),
    );
    project.next_id = 2;
    project.mixer.mode = Mode::Routed;
    let bus = project.mixer.take_track_id().unwrap();
    project.mixer.tracks.push(Track {
        id: bus,
        output: Some(MASTER),
        level: Level::Db(-6.),
        ..Track::master()
    });
    project.mixer.sources.push(Assignment {
        source: SourceKey::Channel(1),
        destination: bus,
    });
    let mut samples = grooviq_project::SampleFiles::new();
    match original {
        Original::Loaded => {
            samples.insert(1, sound(4096));
        }
        Original::Missing => {}
        Original::Empty => project.channels[0].sample = None,
    }
    Loaded {
        project,
        samples,
        warnings: vec![],
    }
}

fn history(session: &mut Session, undo: bool) {
    let (generation, revision) = session.mixer_stamp();
    session
        .step_project_history(generation, revision, undo, Instant::now())
        .unwrap();
}

fn hit(
    session: &Session,
    c: &Mutex<Controller>,
    p: &mut AudioProcessor,
    callback: usize,
) -> Vec<f32> {
    let note = Command::ChannelNote {
        channel: ChannelId(1),
        key: 60,
        on: true,
        velocity: 1.,
        id: NoteId::live(),
    };
    let config = {
        let mut controller = c.lock().unwrap();
        controller.send(note).unwrap();
        EngineConfig {
            sample_rate: controller.sample_rate(),
        }
    };
    let mut live = vec![0.; 8192];
    for frames in live.chunks_mut(2 * callback) {
        p.process(frames, 2);
    }
    let export = render_offline_with(
        config,
        session.checked_export_state().unwrap(),
        &[(0, note)],
        4096,
        callback,
    );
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
    live
}

#[test]
fn first_hit_after_swap_undo_redo_and_rebuild_uses_the_right_sound_and_region() {
    for source in [Original::Loaded, Original::Missing, Original::Empty] {
        let silent = !matches!(source, Original::Loaded);
        for callback in [64, 512] {
            let (c, mut p) = engine(RATE);
            let c = Arc::new(Mutex::new(c));
            let mut session = Session::new(c.clone());
            let loaded = fixture(source);
            let decoded = decode_samples(&loaded);
            session
                .open(Path::new("/generated/swap.grooviq"), loaded, decoded)
                .unwrap();
            p.process(&mut [0.; 128], 2);
            let old = session.project().clone();
            let original = hit(&session, &c, &mut p, callback);
            if silent {
                assert!(original.iter().all(|&x| x == 0.));
            } else {
                assert!(original[0] > 0.);
                assert!(original[2 * 512..].iter().all(|&x| x == 0.));
            }
            let stamp = session.sampler_stamp(1).unwrap();
            let old_revision = session.sample_revision(1);
            let file = sound(-16384);
            let pcm = grooviq_engine::decode_sample(&file.bytes, Some("wav"), 600.).unwrap();
            session
                .replace_sampler_sound(
                    session.plan_sampler_replacement(&stamp).unwrap(),
                    SamplerDecision::Apply,
                    Path::new("kick.wav"),
                    file,
                    Arc::new(pcm),
                    Instant::now(),
                )
                .unwrap();
            let swapped_revision = session.sample_revision(1);
            assert_ne!(swapped_revision, old_revision);
            let mut expected = old.clone();
            expected.channels[0].sample = Some(SampleRef {
                path: "kick.wav".into(),
                file: None,
            });
            for key in ["start", "end", "loop_start"] {
                expected.channels[0].sampler.remove(key);
            }
            assert_eq!(session.project(), &expected);
            assert_eq!(session.history_usage().0, 1);
            let swapped = hit(&session, &c, &mut p, callback);
            assert!(swapped[0] < 0. && swapped[1] < swapped[0] && swapped[2 * 1536] > 0.);
            history(&mut session, true);
            assert_eq!(session.project(), &old);
            let restored = session.sample_revision(1);
            assert_ne!(restored, swapped_revision);
            assert_ne!(restored, old_revision);
            assert!(session.plan_sampler_replacement(&stamp).is_err());
            assert_eq!(hit(&session, &c, &mut p, callback), original);
            history(&mut session, false);
            assert_ne!(session.sample_revision(1), swapped_revision);
            assert_eq!(hit(&session, &c, &mut p, callback), swapped);
            // Rebuild with the history publication still queued in each direction.
            for undo in [true, false] {
                history(&mut session, undo);
                let rate = EngineConfig {
                    sample_rate: 96_000.,
                };
                assert!(c.lock().unwrap().reconfigure(&mut p, rate));
                let rebuilt = hit(&session, &c, &mut p, callback);
                if undo && silent {
                    assert!(rebuilt.iter().all(|&x| x == 0.));
                } else if undo {
                    assert!(rebuilt[0] > 0. && rebuilt[2 * 1536] == 0.);
                } else {
                    assert!(rebuilt[0] < 0. && rebuilt[2 * 3072] > 0.);
                }
            }
        }
    }
}

#[test]
fn paired_trims_follow_their_own_sound_in_both_history_directions() {
    let (controller, mut processor) = engine(RATE);
    let mut session = Session::new(Arc::new(Mutex::new(controller)));
    let loaded = fixture(Original::Loaded);
    let decoded = decode_samples(&loaded);
    session
        .open(Path::new("/generated/swap.grooviq"), loaded, decoded)
        .unwrap();
    let now = Instant::now();
    let reset = |s: &mut Session| {
        let trim = s.sampler_trim_view(1).unwrap();
        s.sampler_trim_reset(1, &trim.stamp, now).unwrap().state
    };
    let original = session.project().clone();
    let revision = session.sample_revision(1);
    let first = reset(&mut session);
    assert_eq!(session.sample_revision(1), revision);
    let before = session.project().clone();
    let plan = session
        .plan_sampler_replacement(&session.sampler_stamp(1).unwrap())
        .unwrap();
    let file = sound(-16384);
    let pcm = grooviq_engine::decode_sample(&file.bytes, Some("wav"), 600.).unwrap();
    session
        .replace_sampler_sound(
            plan,
            SamplerDecision::Apply,
            Path::new("kick.wav"),
            file,
            Arc::new(pcm),
            now,
        )
        .unwrap();
    let swapped = session.project().clone();
    session
        .apply(
            Edit::SetSamplerParam {
                channel: 1,
                param: "start".into(),
                value: 0.125,
            },
            now,
        )
        .unwrap();
    let trimmed = session.project().clone();
    let second = reset(&mut session);
    let end = session.project().clone();
    for (undo, states) in [
        (true, [&trimmed, &swapped, &before, &original]),
        (false, [&before, &swapped, &trimmed, &end]),
    ] {
        for expected in states {
            history(&mut session, undo);
            assert_eq!(session.project(), expected);
            for obsolete in [&first, &second] {
                assert!(
                    session
                        .sampler_trim_undo(1, &obsolete.stamp, obsolete.undo.as_ref().unwrap(), now)
                        .is_err()
                );
            }
            processor.process(&mut [0.; 128], 2);
        }
    }
    let prior = session.sample_revision(1);
    session
        .apply(Edit::RemoveChannel { channel: 1 }, now)
        .unwrap();
    history(&mut session, true);
    assert_eq!(session.project(), &end);
    assert_ne!(session.sample_revision(1), prior);
}
