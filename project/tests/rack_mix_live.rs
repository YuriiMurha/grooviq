//! Rack knob previews use the regular offline audio path. No output device.
#[path = "common/history.rs"]
mod history;
use grooviq_engine::{AudioProcessor, ChannelMix, Command, Controller, EngineConfig, engine};
use grooviq_project::session::{Edit, Session};
use std::sync::{Arc, Mutex};
use std::time::Instant;

fn rig() -> (Session, Arc<Mutex<Controller>>, AudioProcessor, u32) {
    let (control, mut processor) = engine(EngineConfig {
        sample_rate: 48_000.0,
    });
    let control = Arc::new(Mutex::new(control));
    let mut session = Session::new(control.clone());
    let channel = session
        .add_synth_channel("Init", Instant::now())
        .unwrap()
        .channels[0]
        .id;
    processor.process(&mut [0.0; 128], 2);
    (session, control, processor, channel)
}

fn edit(channel: u32, mix: ChannelMix) -> Edit {
    Edit::SetChannelMix {
        channel,
        volume: mix.volume,
        pan: mix.pan,
        mute: mix.mute,
        solo: mix.solo,
    }
}

#[test]
fn preview_ramps_like_a_stored_edit_through_a_note_change_and_commits_once() {
    let render = |preview: bool| {
        let (mut s, c, mut p, id) = rig();
        let now = Instant::now();
        let base = s.project().clone();
        let usage = s.history_usage();
        s.live_note_on(id, 60, 0.8).unwrap();
        p.process(&mut [0.0; 1024], 2);
        let target = ChannelMix {
            volume: 0.5,
            pan: -1.0,
            ..Default::default()
        };
        if preview {
            s.channel_mix_live(id, "volume", Some(0.75)).unwrap();
            s.channel_mix_live(id, "volume", Some(target.volume))
                .unwrap();
            s.channel_mix_live(id, "pan", Some(target.pan)).unwrap();
            assert_eq!(s.project(), &base);
            assert_eq!(s.history_usage(), usage);
            assert_eq!(
                s.checked_export_state().unwrap().channels[0].mix,
                ChannelMix::default()
            );
        } else {
            s.apply(edit(id, target), now).unwrap();
        }
        let mut audio = [0.0; 1536];
        p.process(&mut audio[..128], 2);
        s.apply(
            Edit::ToggleStep {
                channel: id,
                step: 4,
            },
            now,
        )
        .unwrap();
        p.process(&mut audio[128..1024], 2);
        assert_eq!(c.lock().unwrap().state().channels[0].mix, target);
        assert!(
            audio[..128]
                .as_chunks::<2>()
                .0
                .iter()
                .any(|frame| frame[1].abs() > 1e-5)
        );
        assert!(
            audio[512..1024]
                .as_chunks::<2>()
                .0
                .iter()
                .any(|frame| frame[0].abs() > 1e-5)
        );
        assert!(
            audio[512..1024]
                .as_chunks::<2>()
                .0
                .iter()
                .all(|frame| frame[1] == 0.0)
        );
        if preview {
            let count = s.history_usage().0;
            s.apply(edit(id, ChannelMix { pan: 0., ..target }), now)
                .unwrap();
            assert_eq!(c.lock().unwrap().state().channels[0].mix, target);
            s.apply(edit(id, target), now).unwrap();
            assert_eq!(s.history_usage().0, count + 2);
        }
        p.process(&mut audio[1024..], 2);
        if preview {
            history::step(&mut s, true, now).unwrap();
            assert_eq!(
                s.checked_export_state().unwrap().channels[0].mix,
                ChannelMix { pan: 0., ..target }
            );
            history::step(&mut s, true, now).unwrap();
            assert_eq!(
                c.lock().unwrap().state().channels[0].mix,
                ChannelMix::default()
            );
            assert_eq!(s.project().patterns[0].notes.len(), 1);
        }
        audio.map(f32::to_bits)
    };
    assert_eq!(render(true), render(false));
}

#[test]
fn cancel_follows_undo_and_preserves_a_held_sibling_and_current_switches() {
    let (mut s, c, _p, id) = rig();
    let now = Instant::now();
    let stored = ChannelMix {
        volume: 0.6,
        ..Default::default()
    };
    s.apply(edit(id, stored), now).unwrap();
    s.channel_mix_live(id, "volume", Some(1.3)).unwrap();
    s.channel_mix_live(id, "pan", Some(-0.4)).unwrap();
    let muted = ChannelMix {
        mute: true,
        solo: true,
        ..stored
    };
    s.apply(edit(id, muted), now).unwrap();
    let heard = || c.lock().unwrap().state().channels[0].mix;
    assert_eq!(
        heard(),
        ChannelMix {
            volume: 1.3,
            pan: -0.4,
            ..muted
        }
    );
    history::step(&mut s, true, now).unwrap();
    assert_eq!(
        heard(),
        ChannelMix {
            volume: 1.3,
            pan: -0.4,
            ..stored
        }
    );
    history::step(&mut s, true, now).unwrap();
    s.channel_mix_live(id, "volume", Some(1.6)).unwrap();
    s.channel_mix_live(id, "volume", None).unwrap();
    assert_eq!(
        heard(),
        ChannelMix {
            pan: -0.4,
            ..Default::default()
        }
    );
    s.channel_mix_live(id, "pan", None).unwrap();
    assert_eq!(heard(), ChannelMix::default());
    assert!(s.history_head(false).is_some());
    assert!(s.channel_mix_live(id, "volume", Some(f32::NAN)).is_err());
    assert!(s.channel_mix_live(id, "mute", Some(1.)).is_err());
    assert_eq!(heard(), ChannelMix::default());
}

#[test]
fn a_full_queue_retries_cancellation_unless_a_newer_preview_won() {
    for replace in [false, true] {
        let (mut s, c, mut p, id) = rig();
        s.channel_mix_live(id, "pan", Some(0.7)).unwrap();
        while c.lock().unwrap().send(Command::Stop).is_ok() {}
        s.channel_mix_live(id, "pan", None).unwrap();
        assert_eq!(c.lock().unwrap().state().channels[0].mix.pan, 0.7);
        p.process(&mut [0.0; 128], 2);
        if replace {
            s.channel_mix_live(id, "pan", Some(-0.8)).unwrap();
        }
        s.collect_recorded(&[], Instant::now());
        assert_eq!(
            c.lock().unwrap().state().channels[0].mix.pan,
            if replace { -0.8 } else { 0.0 }
        );
    }
}

#[test]
fn a_playing_automation_clip_wins_then_returns_to_the_live_pan() {
    use grooviq_engine::{
        AutomationClip, AutomationPoint, AutomationSchedule, AutomationSegment, AutomationTarget,
        ChannelId, PlaybackMode, SongData,
    };
    let (mut s, c, mut p, id) = rig();
    {
        let mut controller = c.lock().unwrap();
        let automation = AutomationSchedule::build(
            vec![AutomationClip {
                target: AutomationTarget::ChannelPan(ChannelId(id)),
                priority: 1,
                start_tick: 0,
                offset_tick: 0,
                length_ticks: 64,
                points: vec![AutomationPoint {
                    tick: 0,
                    value: 1.0,
                    segment: AutomationSegment::Hold,
                }],
            }],
            &controller.state().channels,
        )
        .unwrap();
        controller
            .set_song(SongData {
                end_tick: 9600,
                automation,
                ..Default::default()
            })
            .unwrap();
        controller
            .send(Command::SetPlaybackMode {
                mode: PlaybackMode::Song,
            })
            .unwrap();
        controller.send(Command::Play).unwrap();
    }
    s.live_note_on(id, 60, 0.8).unwrap();
    p.process(&mut [0.0; 1024], 2);
    s.channel_mix_live(id, "pan", Some(-1.0)).unwrap();
    let mut during = [0.0; 512];
    p.process(&mut during, 2);
    assert!(
        during
            .as_chunks::<2>()
            .0
            .iter()
            .all(|frame| frame[0] == 0.0)
    );
    assert!(
        during
            .as_chunks::<2>()
            .0
            .iter()
            .any(|frame| frame[1].abs() > 1e-5)
    );
    p.process(&mut [0.0; 4096], 2);
    let mut after = [0.0; 512];
    p.process(&mut after, 2);
    assert!(
        after
            .as_chunks::<2>()
            .0
            .iter()
            .any(|frame| frame[0].abs() > 1e-5)
    );
    assert!(after.as_chunks::<2>().0.iter().all(|frame| frame[1] == 0.0));
}

#[test]
fn saving_a_held_knob_keeps_the_stored_mix_and_the_preview() {
    let (mut s, c, _p, id) = rig();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("preview.grooviq");
    let backups = dir.path().join("backups");
    s.save(Some(&path), &backups).unwrap();
    let before = std::fs::read(&path).unwrap();
    let usage = s.history_usage();
    s.channel_mix_live(id, "volume", Some(0.5)).unwrap();
    assert!(!s.view().dirty);
    s.save(None, &backups).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(s.history_usage(), usage);
    assert_eq!(c.lock().unwrap().state().channels[0].mix.volume, 0.5);
    assert_eq!(
        s.checked_export_state().unwrap().channels[0].mix.volume,
        1.0
    );
}
