use grooviq_engine::*;

#[global_allocator]
static ALLOC: assert_no_alloc::AllocDisabler = assert_no_alloc::AllocDisabler;

fn channel() -> ChannelSetup {
    ChannelSetup::sampler(ChannelId(1), None, vec![], ChannelMix::default())
}
fn clip() -> AutomationClip {
    AutomationClip {
        target: AutomationTarget::ChannelVolume(ChannelId(1)),
        priority: 3,
        start_tick: 0,
        offset_tick: 0,
        length_ticks: 960,
        points: vec![
            AutomationPoint {
                tick: 0,
                value: 0.0,
                segment: AutomationSegment::Linear,
            },
            AutomationPoint {
                tick: 960,
                value: 2.0,
                segment: AutomationSegment::Hold,
            },
        ],
    }
}
#[test]
fn native_linear_hold_and_duplicates() {
    let mut c = clip();
    c.points.insert(
        0,
        AutomationPoint {
            tick: 0,
            value: 1.0,
            segment: AutomationSegment::Hold,
        },
    );
    let s = AutomationSchedule::build(vec![c.clone()], &[channel()]).unwrap();
    assert_eq!(s.value_at(c.target, 0.0), Some(0.0));
    assert_eq!(s.value_at(c.target, 480.0), Some(1.0));
    assert_eq!(s.value_at(c.target, 960.0), None);
    c.points[2].segment = AutomationSegment::Hold;
    c.points[2].tick = 400;
    let s = AutomationSchedule::build(vec![c.clone()], &[channel()]).unwrap();
    assert_eq!(s.value_at(c.target, 800.0), Some(2.0));
}
#[test]
fn priority_slices_and_rejection() {
    let a = clip();
    let mut b = a.clone();
    b.start_tick = 100;
    b.length_ticks = 100;
    b.priority = 4;
    b.points[0].value = 1.5;
    b.points[0].segment = AutomationSegment::Hold;
    for clips in [vec![a.clone(), b.clone()], vec![b.clone(), a.clone()]] {
        let s = AutomationSchedule::build(clips, &[channel()]).unwrap();
        assert_eq!(s.value_at(a.target, 100.0), Some(1.5));
        assert_eq!(s.value_at(a.target, 200.0), Some(2.0 * 200.0 / 960.0));
    }
    b.priority = 3;
    assert!(AutomationSchedule::build(vec![a.clone(), b], &[channel()]).is_err());
    let mut left = a.clone();
    left.length_ticks = 400;
    let mut right = a.clone();
    right.start_tick = 400;
    right.offset_tick = 400;
    right.length_ticks = 560;
    let whole = AutomationSchedule::build(vec![a.clone()], &[channel()]).unwrap();
    let split = AutomationSchedule::build(vec![right, left], &[channel()]).unwrap();
    for tick in 0..960 {
        assert_eq!(
            whole.value_at(a.target, tick as f64),
            split.value_at(a.target, tick as f64)
        );
    }
}
#[test]
fn validation_is_independent() {
    for value in [f32::NAN, f32::INFINITY, -0.1, 2.1] {
        let mut c = clip();
        c.points[0].value = value;
        assert!(AutomationSchedule::build(vec![c], &[channel()]).is_err());
    }
    for value in [0.0, 2.0] {
        let mut c = clip();
        c.points[0].value = value;
        assert!(AutomationSchedule::build(vec![c], &[channel()]).is_ok());
    }
    let mut c = clip();
    c.length_ticks = 0;
    assert!(AutomationSchedule::build(vec![c], &[channel()]).is_err());
    assert!(AutomationSchedule::build(vec![clip()], &[]).is_err());
}
#[test]
fn fixed_grid_smoothing_is_callback_partition_invariant() {
    use std::sync::Arc;
    fn render(size: usize) -> Vec<f32> {
        let mut ch = channel();
        ch.instrument = Instrument::Sampler {
            sample: Some(Arc::new(SampleBuf {
                rate: 48000.0,
                l: vec![0.3; 48000],
                r: vec![0.3; 48000],
            })),
            params: vec![],
        };
        let schedule = AutomationSchedule::build(vec![clip()], std::slice::from_ref(&ch)).unwrap();
        let state = EngineState {
            bpm: 120.0,
            channels: vec![ch],
            playback_mode: PlaybackMode::Song,
            song: SongData {
                automation: schedule,
                end_tick: 1000,
                ..Default::default()
            },
            ..Default::default()
        };
        let (mut control, mut processor) = engine_with(
            EngineConfig {
                sample_rate: 48000.0,
            },
            state,
        );
        control.send(Command::Play).unwrap();
        control
            .send(Command::ChannelNote {
                channel: ChannelId(1),
                key: 60,
                velocity: 1.0,
                on: true,
                id: NoteId::live(),
            })
            .unwrap();
        let mut out = vec![0.0; 30000 * 2];
        for chunk in out.chunks_mut(size * 2) {
            processor.process(chunk, 2);
        }
        out
    }
    let reference = render(64);
    assert!(reference.iter().any(|s| *s != 0.0));
    for size in [1, 63, 127, 128, 255, 256, 511] {
        assert_eq!(reference, render(size));
    }
}
#[test]
fn accepted_dense_and_sparse_admission_profile() {
    let channel = channel();
    for dense in [false, true] {
        let clips = (0..100_000)
            .map(|i| {
                let mut c = clip();
                c.priority = i;
                c.start_tick = if dense { 0 } else { u64::from(i) * 2 };
                c.length_ticks = 1;
                c.points.truncate(1);
                c
            })
            .collect();
        let start = std::time::Instant::now();
        let s = AutomationSchedule::build(clips, std::slice::from_ref(&channel)).unwrap();
        eprintln!("100000 clips dense={dense} build={:?}", start.elapsed());
        let start = std::time::Instant::now();
        let mut sum = 0.0;
        let target = clip().target;
        for i in 0..100_000 {
            sum += s.value_at(target, f64::from(i)).unwrap_or(0.0);
        }
        eprintln!("100000 indexed queries={:?} sum={sum}", start.elapsed());
    }
}
#[test]
fn automation_replacement_and_render_never_allocate_or_free() {
    let ch = channel();
    let s = AutomationSchedule::build(vec![clip()], std::slice::from_ref(&ch)).unwrap();
    let state = EngineState {
        channels: vec![ch],
        song: SongData {
            automation: s,
            end_tick: 1000,
            ..Default::default()
        },
        playback_mode: PlaybackMode::Song,
        ..Default::default()
    };
    let (mut controller, mut processor) = engine_with(
        EngineConfig {
            sample_rate: 48000.0,
        },
        state,
    );
    controller.send(Command::Play).unwrap();
    let mut output = [0.0; 128];
    for _ in 0..80 {
        let song = controller.state().song.clone();
        controller.set_song(song).unwrap();
        assert_no_alloc::assert_no_alloc(|| processor.process(&mut output, 2));
    }
    controller.send(Command::Stop).unwrap();
    assert_no_alloc::assert_no_alloc(|| processor.process(&mut output, 2));
}
#[test]
fn referenced_channel_removal_and_wrong_instrument_are_atomic() {
    let ch = channel();
    let schedule = AutomationSchedule::build(vec![clip()], std::slice::from_ref(&ch)).unwrap();
    let (mut c, _) = engine_with(
        EngineConfig {
            sample_rate: 48000.0,
        },
        EngineState {
            channels: vec![ch.clone()],
            song: SongData {
                automation: schedule,
                end_tick: 1000,
                ..Default::default()
            },
            ..Default::default()
        },
    );
    assert!(c.remove_channel(ch.id).is_err());
    assert_eq!(c.state().channels.len(), 1);
    c.set_song(SongData::default()).unwrap();
    c.remove_channel(ch.id).unwrap();
    assert!(c.state().channels.is_empty());
    let mut bad = clip();
    bad.target = AutomationTarget::InstrumentParam {
        channel: ch.id,
        instrument: InstrumentKind::Synth,
        param: 0,
    };
    assert!(AutomationSchedule::build(vec![bad], &[ch]).is_err());
}
#[test]
fn subquantum_clip_is_visible_only_at_contained_control_starts() {
    let mut c = clip();
    c.start_tick = 1;
    c.length_ticks = 1;
    c.points[0].value = 0.25;
    c.points.truncate(1);
    let schedule = AutomationSchedule::build(vec![c.clone()], &[channel()]).unwrap();
    // 120BPM/48kHz: 64-frame starts are 0,2.56,5.12 ticks.
    for frame in [0, 64, 128] {
        let tick = frame as f64 / (48000.0 * 60.0 / (120.0 * 960.0));
        assert_eq!(schedule.value_at(c.target, tick), None);
    }
    c.start_tick = 0;
    let schedule = AutomationSchedule::build(vec![c.clone()], &[channel()]).unwrap();
    assert_eq!(schedule.value_at(c.target, 0.0), Some(0.25));
    assert_eq!(schedule.value_at(c.target, 2.56), None);
}
#[test]
fn empty_curve_is_inert_and_source_bounds_match_project_contract() {
    let mut empty = clip();
    empty.priority = 10;
    empty.points.clear();
    let base = clip();
    let schedule = AutomationSchedule::build(vec![base.clone(), empty], &[channel()]).unwrap();
    assert_eq!(schedule.value_at(base.target, 480.0), Some(1.0));
    let mut c = clip();
    c.offset_tick = MAX_SONG_TICKS as u32;
    c.length_ticks = 1;
    assert!(AutomationSchedule::build(vec![c], &[channel()]).is_err());
    let mut c = clip();
    c.points[0].tick = MAX_SONG_TICKS as u32 + 1;
    assert!(AutomationSchedule::build(vec![c], &[channel()]).is_err());
}

#[test]
fn leased_parameter_readback_tracks_the_device_without_changing_samples() {
    for (instrument, index, low, high) in [
        (InstrumentKind::Sampler, 0, 60.2, 65.6),
        (InstrumentKind::Synth, 1, -1.2, 1.5),
    ] {
        let id = ChannelId(1);
        let instrument_setup = match instrument {
            InstrumentKind::Sampler => ChannelSetup::sampler(
                id,
                Some(std::sync::Arc::new(SampleBuf {
                    rate: 48000.0,
                    l: vec![0.25; 48000],
                    r: vec![0.25; 48000],
                })),
                vec![],
                ChannelMix::default(),
            ),
            InstrumentKind::Synth => ChannelSetup::synth(id, vec![], ChannelMix::default()),
        };
        let target = AutomationTarget::InstrumentParam {
            channel: id,
            instrument,
            param: index,
        };
        let hold = |tick, value| AutomationPoint {
            tick,
            value,
            segment: AutomationSegment::Hold,
        };
        let schedule = AutomationSchedule::build(
            vec![
                AutomationClip {
                    target,
                    priority: 1,
                    start_tick: 0,
                    offset_tick: 0,
                    length_ticks: 220,
                    points: vec![hold(0, low)],
                },
                AutomationClip {
                    target,
                    priority: 2,
                    start_tick: 50,
                    offset_tick: 80,
                    length_ticks: 60,
                    points: vec![hold(0, low), hold(80, high)],
                },
            ],
            std::slice::from_ref(&instrument_setup),
        )
        .unwrap();
        let state = EngineState {
            bpm: 120.,
            channels: vec![instrument_setup],
            playback_mode: PlaybackMode::Song,
            pattern: PatternData {
                length: 3840,
                notes: vec![],
            },
            song: SongData {
                automation: schedule,
                end_tick: 1000,
                ..Default::default()
            },
            ..Default::default()
        };
        let config = EngineConfig {
            sample_rate: 48000.,
        };
        let (mut c, mut p) = engine_with(config, state.clone());
        let (mut control, mut reference) = engine_with(
            EngineConfig {
                sample_rate: 48000.,
            },
            state.clone(),
        );
        let live = c.live_shared();
        let instance = c.channel_instance(id).unwrap();
        assert!(live.automation_meter(instance).is_none());
        for ctl in [&mut c, &mut control] {
            ctl.send(Command::Play).unwrap();
            ctl.send(Command::ChannelNote {
                channel: id,
                key: 60,
                velocity: 0.8,
                on: true,
                id: NoteId::live(),
            })
            .unwrap();
        }
        let mut out = [0.0; 128];
        let mut dry = [0.0; 128];
        let mut heard = false;
        for block in 1..=96 {
            if block == 17 {
                for ctl in [&mut c, &mut control] {
                    ctl.send(Command::SetChannelParam {
                        channel: id,
                        index,
                        value: low + 1.,
                    })
                    .unwrap();
                }
            }
            assert_no_alloc::assert_no_alloc(|| p.process(&mut out, 2));
            reference.process(&mut dry, 2);
            assert_eq!(out.map(f32::to_bits), dry.map(f32::to_bits));
            heard |= out.iter().any(|&v| v != 0.);
            let meter = live.automation_meter(instance);
            if block < 16 {
                assert!(meter.is_none());
                continue;
            }
            let m = meter.unwrap();
            assert_eq!(m.frames, block / 16 * 1024);
            assert_eq!(m.kind, instrument);
            let expected = match block / 16 {
                1 | 3..=5 => Some(low.round()),
                2 => Some(high.round()),
                _ => None,
            };
            assert_eq!(
                m.values[index as usize], expected,
                "{instrument:?} block {block}"
            );
            assert_eq!(
                m.values.iter().flatten().count(),
                usize::from(expected.is_some())
            );
        }
        assert!(heard);
        let seek = c.seek_song(50).unwrap();
        assert_no_alloc::assert_no_alloc(|| p.process(&mut out, 2));
        assert!(live.automation_meter(instance).is_none());
        for _ in 1..16 {
            p.process(&mut out, 2);
        }
        let m = live.automation_meter(instance).unwrap();
        assert_eq!(m.applied_seek_id, seek.get());
        assert_eq!(m.values[index as usize], Some(high.round()));
        c.send(Command::Stop).unwrap();
        p.process(&mut out, 2);
        assert!(live.automation_meter(instance).is_none());
        c.send(Command::Play).unwrap();
        p.process(&mut out, 2);
        assert!(live.automation_meter(instance).is_none());
        for _ in 2..16 {
            p.process(&mut out, 2);
        }
        assert!(live.automation_meter(instance).is_some());
        c.load_state(state).unwrap();
        let replacement = c.channel_instance(id).unwrap();
        assert_ne!(replacement, instance);
        assert!(live.automation_meter(replacement).is_none());
        p.process(&mut out, 2);
        assert!(live.automation_meter(instance).is_none());
    }
}

#[test]
fn one_live_lease_switches_between_instruments_in_a_full_rack() {
    let synth = ChannelId(MAX_CHANNELS as u32);
    let sampler = ChannelId(synth.0 - 1);
    let mut channels: Vec<_> = (1..synth.0)
        .map(|id| ChannelSetup::sampler(ChannelId(id), None, vec![], ChannelMix::default()))
        .collect();
    channels.push(ChannelSetup::synth(synth, vec![], ChannelMix::default()));
    let mut clips = Vec::new();
    for (channel, instrument) in [
        (synth, InstrumentKind::Synth),
        (sampler, InstrumentKind::Sampler),
    ] {
        for (i, &(_, _, value)) in instrument.spec().iter().enumerate() {
            clips.push(AutomationClip {
                target: AutomationTarget::InstrumentParam {
                    channel,
                    instrument,
                    param: i as u32,
                },
                priority: clips.len() as u32 + 1,
                points: vec![AutomationPoint {
                    tick: 0,
                    value,
                    segment: AutomationSegment::Hold,
                }],
                ..clip()
            });
        }
    }
    let automation = AutomationSchedule::build(clips, &channels).unwrap();
    let (mut controller, mut processor) = engine_with(
        EngineConfig {
            sample_rate: 48000.,
        },
        EngineState {
            channels,
            playback_mode: PlaybackMode::Song,
            song: SongData {
                automation,
                end_tick: 960,
                ..Default::default()
            },
            ..Default::default()
        },
    );
    let live = controller.live_shared();
    controller.send(Command::Play).unwrap();
    for (channel, kind, frames) in [
        (synth, InstrumentKind::Synth, 1024),
        (sampler, InstrumentKind::Sampler, 2048),
        (synth, InstrumentKind::Synth, 3072),
    ] {
        let instance = controller.channel_instance(channel).unwrap();
        assert!(live.automation_meter(instance).is_none());
        for _ in 0..16 {
            assert_no_alloc::assert_no_alloc(|| processor.process(&mut [0.; 128], 2));
        }
        let capture = live.automation_meter(instance).unwrap();
        assert_eq!(capture.instance, instance);
        assert_eq!(capture.kind, kind);
        assert_eq!(capture.frames, frames);
        assert_eq!(capture.parameters().count(), kind.spec().len());
        assert_eq!(capture.values.iter().flatten().count(), kind.spec().len());
    }
}

fn playing_meter(mode: PlaybackMode, end_tick: u64) -> (Controller, AudioProcessor, u64) {
    let (mut controller, mut processor) = engine_with(
        EngineConfig {
            sample_rate: 48000.,
        },
        EngineState {
            bpm: 120.,
            playback_mode: mode,
            channels: vec![channel()],
            song: SongData {
                end_tick,
                ..Default::default()
            },
            ..Default::default()
        },
    );
    let instance = controller.channel_instance(ChannelId(1)).unwrap();
    controller.send(Command::Play).unwrap();
    assert!(
        controller
            .live_shared()
            .automation_meter(instance)
            .is_none()
    );
    processor.process(&mut [0.; 2048], 2);
    (controller, processor, instance)
}

#[test]
fn automation_does_not_survive_the_song_end_or_appear_in_pattern_playback() {
    // At 120 BPM the song finishes just after the first capture, before the next one.
    let (controller, mut processor, instance) = playing_meter(PlaybackMode::Song, 42);
    let live = controller.live_shared();
    assert!(live.automation_meter(instance).is_some());
    processor.process(&mut [0.; 128], 2);
    assert!(!controller.live().playing);
    assert!(live.automation_meter(instance).is_none());

    let (controller, _processor, instance) = playing_meter(PlaybackMode::Pattern, 960);
    assert!(controller.live().playing);
    assert!(
        controller
            .live_shared()
            .automation_meter(instance)
            .is_none()
    );
}

#[test]
fn changing_the_song_loop_clears_the_capture_until_the_next_boundary() {
    let (mut controller, mut processor, instance) = playing_meter(PlaybackMode::Song, 960);
    let live = controller.live_shared();
    let before = live.automation_meter(instance).unwrap();
    controller
        .send(Command::SetSongLoop {
            region: Some(SongLoop {
                start_tick: 240,
                end_tick: 720,
            }),
        })
        .unwrap();
    for _ in 1..16 {
        processor.process(&mut [0.; 128], 2);
        assert!(live.automation_meter(instance).is_none());
    }
    processor.process(&mut [0.; 128], 2);
    let after = live.automation_meter(instance).unwrap();
    assert_eq!(after.frames, before.frames + 1024);
    assert_eq!(after.applied_seek_id, before.applied_seek_id);
}

#[test]
fn renewing_after_a_lapse_waits_for_a_new_automation_capture() {
    let (controller, mut processor, instance) = playing_meter(PlaybackMode::Song, 3840);
    let live = controller.live_shared();
    assert!(live.automation_meter(instance).is_some());
    // Let two capture boundaries pass after the 24,000-frame lease ends.
    for _ in 0..400 {
        processor.process(&mut [0.; 128], 2);
    }
    assert!(controller.live().playing);
    assert!(live.automation_meter(instance).is_none());
    assert!(live.automation_meter(instance).is_none());
    for _ in 0..16 {
        processor.process(&mut [0.; 128], 2);
    }
    assert_eq!(live.automation_meter(instance).unwrap().frames, 27 * 1024);
}

#[cfg(feature = "test-hooks")]
#[test]
fn a_fault_retires_the_capture_even_during_an_active_lease() {
    let (mut controller, mut processor, instance) = playing_meter(PlaybackMode::Song, 960);
    let live = controller.live_shared();
    assert!(live.automation_meter(instance).is_some());
    controller.send(Command::InjectPanic).unwrap();
    processor.process(&mut [0.; 128], 2);
    assert_eq!(controller.live().faults, 1);
    assert!(live.automation_meter(instance).is_none());
    processor.process(&mut [0.; 2048], 2);
    assert!(live.automation_meter(instance).is_none());
}
