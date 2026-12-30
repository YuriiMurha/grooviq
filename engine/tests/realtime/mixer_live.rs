//! Live mixer installs, survivor transfers, pulled sources, track-only audio moves, tail
//! resets and full-trash backpressure, all through the real callback.

use grooviq_engine::mixer::*;
use grooviq_engine::*;
use std::sync::Arc;

fn track(id: u64, output: Option<u64>, inserts: &[(u64, u32)]) -> Track {
    Track {
        id: MixerTrackId(id),
        output: output.map(MixerTrackId),
        inserts: inserts
            .iter()
            .map(|&(id, latency_frames)| Insert {
                id: InsertId(id),
                latency_frames,
                memory_bytes: 0,
            })
            .collect(),
    }
}

fn device(insert: u64, kind: &str, params: Vec<f32>) -> InsertDevice {
    InsertDevice {
        insert: InsertId(insert),
        kind: kind.into(),
        seed: 7,
        params,
    }
}

/// `variant` changes gains, parameters and the chain, so installs exercise survivors,
/// parameter deltas, fresh devices and displaced ones.
fn mix(variant: u32) -> MixSetup {
    let mut t2 = vec![(20, 0)];
    let mut devices = vec![
        device(10, "algorithmic_reverb", vec![]),
        device(20, "comp", vec![-20.0 - variant as f32, 4.0]),
        device(30, "delay", vec![]),
        // Alternating 43 and 49 frames rebuilds histories at the detector and Master,
        // even when the synth is quiet.
        device(
            31,
            "drive",
            vec![
                1.0,
                variant as f32 % 12.0,
                0.0,
                0.5,
                0.0,
                1.0 + (variant % 2) as f32,
            ],
        ),
    ];
    if variant % 2 == 1 {
        t2.push((40, 0));
        devices.push(device(40, "eq", vec![]));
    }
    MixSetup::Routed(RoutedMix {
        mixer: Mixer {
            tracks: vec![
                track(0, None, &[]),
                track(1, Some(0), &[(10, 0)]),
                track(2, Some(0), &t2),
                track(3, Some(0), &[(30, 0), (31, 49)]),
            ],
            sends: vec![Send {
                id: SendId(1),
                from: MixerTrackId(1),
                to: MixerTrackId(3),
                tap: Tap::PreFader,
                gain: 0.3,
            }],
            sidechains: [1, 3]
                .into_iter()
                .map(|from| Sidechain {
                    from: MixerTrackId(from),
                    to: InsertId(20),
                    tap: Tap::PostFader,
                })
                .collect(),
            sources: vec![
                Source {
                    id: SourceId::Channel(3),
                    destination: MixerTrackId(1),
                },
                Source {
                    id: SourceId::Channel(7),
                    destination: MixerTrackId(2),
                },
                Source {
                    id: SourceId::AudioTrack(1),
                    destination: MixerTrackId(1),
                },
                Source {
                    id: SourceId::AudioTrack(2),
                    destination: MixerTrackId(2),
                },
                Source {
                    id: SourceId::System(SystemSource::Synth),
                    destination: MixerTrackId(3),
                },
            ],
        },
        gains: vec![TrackGain {
            track: MixerTrackId(0),
            left: 0.5 + variant as f32 * 0.01,
            right: 0.5,
        }],
        devices,
    })
}

#[test]
fn live_mixer_installs_and_pulled_sources_never_allocate() {
    let buf = Arc::new(SampleBuf {
        rate: 48_000.0,
        l: (0..48_000)
            .map(|i| ((i % 89) as f32 - 44.0) / 100.0)
            .collect(),
        r: (0..48_000)
            .map(|i| ((i % 53) as f32 - 26.0) / 90.0)
            .collect(),
    });
    let clip = |id, start_tick| AudioClip {
        id,
        asset: 1,
        start_tick,
        source_start: 0,
        source_end: 40_000,
        gain: 0.8,
        reverse: id % 2 == 0,
        fade_in: 32,
        fade_out: 32,
    };
    let audio = AudioSchedule::build(
        vec![AudioAsset {
            id: 1,
            source_rate: 48_000,
            source_frames: 48_000,
            decoded: Some(buf.clone()),
        }],
        vec![clip(9, 0), clip(4, 30), clip(6, 90)],
    )
    .unwrap()
    .0
    .with_tracks(&[(9, 1), (4, 2), (6, 1)])
    .unwrap();
    let state = EngineState {
        bpm: 120.0,
        playback_mode: PlaybackMode::Song,
        channels: vec![
            ChannelSetup::sampler(ChannelId(3), Some(buf), vec![], ChannelMix::default()),
            ChannelSetup::synth(ChannelId(7), vec![], ChannelMix::default()),
        ],
        song: SongData {
            audio,
            end_tick: 100_000,
            end_frame: 2_500_000,
            frame_rate: 48_000.0,
            frame_extent: None,
            ..SongData::default()
        },
        mix: mix(0),
        ..EngineState::default()
    };
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48_000.0,
        },
        state,
    );
    let note = |channel, on| Command::ChannelNote {
        channel: ChannelId(channel),
        key: 60,
        velocity: 0.9,
        on,
        id: NoteId(u64::from(channel)),
    };
    c.send(Command::Play).unwrap();
    c.send(note(3, true)).unwrap();
    c.send(note(7, true)).unwrap();
    c.send(Command::Note {
        key: 50,
        velocity: 1.0,
        on: true,
        id: NoteId(1),
    })
    .unwrap();
    let mut out = [0.0; 128];
    let mut odd = [0.0; 74];
    for block in 0..400u32 {
        match block % 50 {
            5 => {
                c.set_mix(mix(block / 50 + 1)).unwrap();
            }
            15 => {
                let mut song = c.state().song.clone();
                let moved = if block % 100 == 15 {
                    [(9, 2), (4, 1), (6, 2)]
                } else {
                    [(9, 1), (4, 2), (6, 1)]
                };
                song.audio = song.audio.with_tracks(&moved).unwrap();
                c.set_song(song).unwrap();
            }
            20 => {
                c.remove_channel(ChannelId(3)).unwrap();
                c.add_channel(ChannelSetup::sampler(
                    ChannelId(3),
                    None,
                    vec![],
                    ChannelMix::default(),
                ))
                .unwrap();
            }
            25 => c.send(Command::Seek { tick: 40 }).unwrap(),
            30 if block == 230 => c.set_mix(MixSetup::LegacyDirect).map(|_| ()).unwrap(),
            31 if block == 231 => c.set_mix(mix(9)).map(|_| ()).unwrap(),
            35 => c.send(Command::AllSoundOff).unwrap(),
            // Replace a sounding channel, move clips and change the mix in one transaction.
            40 | 41 => {
                let s = c.state();
                let mut song = s.song.clone();
                let flip = block % 2 == 0;
                song.audio = song
                    .audio
                    .with_tracks(&if flip {
                        [(9, 2), (4, 1), (6, 2)]
                    } else {
                        [(9, 1), (4, 2), (6, 1)]
                    })
                    .unwrap();
                let edit = SourceEdit {
                    remove: vec![ChannelId(7)],
                    add: vec![ChannelSetup::synth(
                        ChannelId(7),
                        vec![],
                        ChannelMix::default(),
                    )],
                    timeline: Some(TimelineUpdate {
                        pattern: Box::new(s.pattern.clone()),
                        song: Box::new(song),
                        bpm: s.bpm,
                        mode: s.playback_mode,
                        region: s.song_loop,
                        remove_channel: None,
                    }),
                    mix: mix(block / 50 + 20),
                };
                c.set_sources_and_mix(edit).unwrap();
                c.send(note(7, true)).unwrap();
            }
            36 => {
                c.send(Command::Play).unwrap();
                c.send(note(7, true)).unwrap();
            }
            _ => {}
        }
        if block % 3 == 0 {
            realtime_process(&mut p, &mut odd);
        }
        realtime_process(&mut p, &mut out);
        // Retirement is freed here, on the control thread, except in a stretch where the
        // trash queue fills and installs must wait in the command queue.
        if !(300..340).contains(&block) {
            let _ = c.check_health();
        }
    }
    // A burst with the trash never freed: installs park and wait, nothing is dropped live.
    for v in 0..80 {
        let _ = c.set_mix(mix(v));
        realtime_process(&mut p, &mut out);
    }
    for _ in 0..200 {
        realtime_process(&mut p, &mut out);
        let _ = c.check_health();
    }
    assert!(out.iter().all(|x| x.is_finite()));
}

fn realtime_process(p: &mut AudioProcessor, out: &mut [f32]) {
    super::realtime(|| p.process(out, 2));
}

#[test]
fn active_fader_install_render_and_retirement_are_realtime_safe() {
    let strip = MixerTrackId(1);
    let initial = RoutedMix {
        mixer: Mixer {
            tracks: vec![track(0, None, &[]), track(1, Some(0), &[])],
            sources: vec![Source {
                id: SourceId::System(SystemSource::Tone),
                destination: strip,
            }],
            ..Mixer::default()
        },
        gains: vec![],
        devices: vec![],
    };
    let tone = || {
        let (mut c, p) = engine_with(
            EngineConfig {
                sample_rate: 48_000.0,
            },
            EngineState {
                mix: MixSetup::Routed(initial.clone()),
                ..EngineState::default()
            },
        );
        c.send(Command::TestTone {
            on: true,
            hz: 437.0,
            gain_db: -12.0,
        })
        .unwrap();
        (c, p)
    };
    let (mut c, mut p) = tone();
    let (_reference_controller, mut reference) = tone();
    let mut out = [0.0; BLOCK * 2];
    let mut dry = [0.0; BLOCK * 2];
    for _ in 0..5 {
        realtime_process(&mut p, &mut out);
        realtime_process(&mut reference, &mut dry);
    }
    let mut edit = initial.clone();
    edit.gains.push(TrackGain {
        track: strip,
        left: 0.0,
        right: 0.5,
    });
    for block in 0..4 {
        if block <= 1 {
            c.set_mix(MixSetup::Routed(edit.clone())).unwrap();
        }
        realtime_process(&mut p, &mut out);
        realtime_process(&mut reference, &mut dry);
        for (frame, (&[l, r], &[dl, dr])) in out
            .as_chunks::<2>()
            .0
            .iter()
            .zip(dry.as_chunks::<2>().0)
            .enumerate()
        {
            let elapsed = (BLOCK * block + frame + 1).min(240) as f64;
            assert_eq!(l, dl * (1.0 - elapsed / 240.0) as f32);
            assert_eq!(r, dr * (1.0 - elapsed / 480.0) as f32);
        }
        // Drain the old owning box on the control thread before the next edit.
        assert!(c.check_health().is_empty());
    }
}

#[test]
fn track_reroute_install_render_and_retirement_are_realtime_safe() {
    reroute_install_render_and_retirement(false);
}

#[test]
fn delayed_main_reroute_warmup_and_retirement_are_realtime_safe() {
    reroute_install_render_and_retirement(true);
}

fn reroute_install_render_and_retirement(delayed_main: bool) {
    let program = MixerTrackId(1);
    let mut old = RoutedMix {
        mixer: Mixer {
            tracks: vec![
                track(0, None, &[]),
                track(1, Some(2), &[]),
                track(2, Some(0), &[(20, 0)]),
                track(3, Some(0), &[(30, 0)]),
                track(4, Some(1), &[]),
                track(5, Some(0), &[(50, 575)]),
            ],
            sources: vec![Source {
                id: SourceId::System(SystemSource::Tone),
                destination: program,
            }],
            ..Mixer::default()
        },
        gains: vec![],
        devices: vec![
            device(20, "delay", vec![]),
            device(30, "delay", vec![]),
            device(50, "limiter", vec![]),
        ],
    };
    let warm = if delayed_main {
        for to in [2, 3] {
            old.mixer.sends.push(Send {
                id: SendId(to),
                from: MixerTrackId(5),
                to: MixerTrackId(to),
                tap: Tap::PostFader,
                gain: 1.0,
            });
        }
        grooviq_dsp::Device::latency_frames(&grooviq_dsp::limiter::Limiter::new(48_000.0)) as usize
    } else {
        0
    };
    let mut new = old.clone();
    new.mixer.tracks[1].output = Some(MixerTrackId(3));
    let controls = MixerControls {
        bypass: vec![
            InsertBypass {
                insert: InsertId(20),
                bypassed: false,
            },
            InsertBypass {
                insert: InsertId(30),
                bypassed: true,
            },
            InsertBypass {
                insert: InsertId(50),
                bypassed: false,
            },
        ],
        ..MixerControls::default()
    };
    let setup = |mix| MixSetup::Controlled {
        mix,
        controls: controls.clone(),
    };
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48_000.0,
        },
        EngineState {
            mix: setup(old.clone()),
            ..EngineState::default()
        },
    );
    c.send(Command::TestTone {
        on: true,
        hz: 437.0,
        gain_db: -12.0,
    })
    .unwrap();
    let mut out = [0.0; BLOCK * 2];
    for _ in 0..8 {
        realtime_process(&mut p, &mut out);
    }
    c.set_mix(setup(new.clone())).unwrap();
    // The ticket covers the full FIFO warm-up and 5 ms overlap.
    let blocks = (warm + 240).div_ceil(BLOCK);
    for _ in 1..blocks {
        realtime_process(&mut p, &mut out);
        assert_eq!(c.set_mix(setup(old.clone())), Err(ControlError::Busy));
    }
    realtime_process(&mut p, &mut out);
    c.set_mix(setup(old)).unwrap();
    if delayed_main {
        realtime_process(&mut p, &mut out);
        assert_eq!(c.set_mix(setup(new.clone())), Err(ControlError::Busy));
    }
    c.send(Command::AllSoundOff).unwrap();
    realtime_process(&mut p, &mut out);
    assert!(c.check_health().is_empty());
    c.set_mix(setup(new)).unwrap();
}

#[test]
fn retired_instance_history_demotes_compound_reroute_and_returns_its_ticket() {
    retired_instance_reroute(false);
}

#[test]
fn retired_instance_history_demotes_delayed_main_reroute() {
    retired_instance_reroute(true);
}

fn retired_instance_reroute(delayed_main: bool) {
    let channel = ChannelId(1);
    let mut old = RoutedMix {
        mixer: Mixer {
            tracks: vec![
                track(0, None, &[]),
                track(1, Some(2), &[]),
                track(2, Some(0), &[]),
                track(3, Some(0), &[]),
                track(4, Some(0), &[(40, 575)]),
            ],
            sources: vec![
                Source {
                    id: SourceId::Channel(u64::from(channel.0)),
                    destination: MASTER,
                },
                Source {
                    id: SourceId::System(SystemSource::Tone),
                    destination: MixerTrackId(1),
                },
            ],
            ..Mixer::default()
        },
        gains: vec![TrackGain {
            track: MixerTrackId(3),
            left: 0.25,
            right: 0.25,
        }],
        devices: vec![device(40, "limiter", vec![])],
    };
    if delayed_main {
        for to in [2, 3] {
            old.mixer.sends.push(Send {
                id: SendId(to),
                from: MixerTrackId(4),
                to: MixerTrackId(to),
                tap: Tap::PostFader,
                gain: 1.0,
            });
        }
    }
    let mut new = old.clone();
    new.mixer.tracks[1].output = Some(MixerTrackId(3));
    let mut ordinary = new.clone();
    // Disqualify the transition with a gain change on the silent limiter bus.
    ordinary.gains.push(TrackGain {
        track: MixerTrackId(4),
        left: 0.5,
        right: 0.5,
    });
    let old = MixSetup::Routed(old);
    let new = MixSetup::Routed(new);
    let setup = || {
        let (mut c, mut p) = engine_with(
            EngineConfig {
                sample_rate: 48_000.0,
            },
            EngineState {
                mix: old.clone(),
                channels: vec![ChannelSetup::sampler(
                    channel,
                    Some(Arc::new(SampleBuf {
                        rate: 48_000.0,
                        l: vec![0.5; 2048],
                        r: vec![0.5; 2048],
                    })),
                    vec![],
                    ChannelMix::default(),
                )],
                ..EngineState::default()
            },
        );
        c.send(start_note(channel.0, 1)).unwrap();
        c.send(Command::TestTone {
            on: true,
            hz: 437.0,
            gain_db: -12.0,
        })
        .unwrap();
        let mut out = [0.0; BLOCK * 2];
        for _ in 0..8 {
            realtime_process(&mut p, &mut out);
        }
        c.remove_channel(channel).unwrap();
        for _ in 0..4 {
            realtime_process(&mut p, &mut out);
        }
        // The channel's 240-frame fade finished, but Master has 71 frames of PDC.
        // Draining trash now omits its instance from the next preparation.
        assert!(c.check_health().is_empty());
        (c, p)
    };
    let (mut c, mut p) = setup();
    let (mut reference, mut reference_p) = setup();
    let (_kept, mut kept_p) = setup();
    let state = c.state();
    let timeline = TimelineUpdate {
        pattern: Box::new(state.pattern.clone()),
        song: Box::new(state.song.clone()),
        bpm: state.bpm,
        mode: state.playback_mode,
        region: state.song_loop,
        remove_channel: None,
    };
    let revision = c
        .set_sources_and_mix(SourceEdit {
            remove: vec![],
            add: vec![],
            mix: new.clone(),
            timeline: Some(timeline.clone()),
        })
        .unwrap();
    assert_eq!(c.set_mix(old.clone()), Err(ControlError::Busy));
    assert_eq!(c.mix_revision(), revision);
    assert_eq!(c.state().mix, new);
    reference.set_mix(MixSetup::Routed(ordinary)).unwrap();

    let mut actual = [0.0; BLOCK * 2];
    let mut expected = [0.0; BLOCK * 2];
    let mut kept = [0.0; BLOCK * 2];
    realtime_process(&mut p, &mut actual);
    realtime_process(&mut reference_p, &mut expected);
    realtime_process(&mut kept_p, &mut kept);
    assert_ne!(
        kept[0], expected[0],
        "the retired alias still has queued PCM"
    );
    assert_eq!(actual.map(f32::to_bits), expected.map(f32::to_bits));
    assert_eq!(c.mix_revision(), revision);
    assert_eq!(c.state().mix, new);
    assert!(c.state().channels.is_empty());
    assert_eq!(c.state().song, *timeline.song);
    assert_eq!(c.state().pattern, *timeline.pattern);
    c.set_mix(new.clone())
        .expect("fallback owner was returned after one block");
    for _ in 0..5 {
        realtime_process(&mut p, &mut actual);
        realtime_process(&mut reference_p, &mut expected);
        assert_eq!(actual.map(f32::to_bits), expected.map(f32::to_bits));
    }
    assert!(c.check_health().is_empty());
}

const FADING_CAPACITY: u32 = MAX_CHANNELS as u32;

fn synth(id: u32) -> ChannelSetup {
    ChannelSetup::synth(ChannelId(id), vec![], ChannelMix::default())
}

fn edit(remove: Vec<u32>, add: Vec<u32>) -> SourceEdit {
    SourceEdit {
        remove: remove.into_iter().map(ChannelId).collect(),
        add: add.into_iter().map(synth).collect(),
        timeline: None,
        mix: MixSetup::LegacyDirect,
    }
}

fn start_note(channel: u32, id: u64) -> Command {
    Command::ChannelNote {
        channel: ChannelId(channel),
        key: 60,
        velocity: 0.8,
        on: true,
        id: NoteId(id),
    }
}

fn neutral_master(ids: impl IntoIterator<Item = u32>) -> RoutedMix {
    RoutedMix {
        mixer: Mixer {
            tracks: vec![track(0, None, &[])],
            sources: ids
                .into_iter()
                .map(|id| SourceId::Channel(id.into()))
                .chain([SystemSource::Tone, SystemSource::Synth].map(SourceId::System))
                .map(|id| Source {
                    id,
                    destination: MASTER,
                })
                .collect(),
            ..Mixer::default()
        },
        gains: vec![],
        devices: vec![],
    }
}

#[test]
fn full_master_restores_a_channel_without_cutting_the_old_fade_or_lending_nodes_to_tracks() {
    let count = Budget::default().nodes - 4;
    let routed = |ids: &[u32], tracks: u64| {
        let mut mix = neutral_master(ids.iter().copied());
        mix.mixer
            .tracks
            .extend((1..tracks).map(|id| track(id, Some(0), &[])));
        MixSetup::Routed(mix)
    };
    let render = |restore: bool| {
        let (mut c, mut p) = engine_with(
            EngineConfig {
                sample_rate: 48_000.0,
            },
            EngineState {
                channels: vec![synth(1)],
                mix: routed(&[1], count),
                ..Default::default()
            },
        );
        c.send(start_note(1, 1)).unwrap();
        realtime_process(&mut p, &mut [0.0; BLOCK * 16]);
        c.set_sources_and_mix(SourceEdit {
            mix: routed(&[], count),
            ..edit(vec![1], vec![])
        })
        .unwrap();
        realtime_process(&mut p, &mut [0.0; BLOCK * 2]);
        if restore {
            c.set_sources_and_mix(SourceEdit {
                mix: routed(&[1], count),
                ..edit(vec![], vec![1])
            })
            .unwrap();
            let revision = c.mix_revision();
            assert_eq!(
                c.set_mix(routed(&[1], count + 1)),
                Err(ControlError::Rejected)
            );
            assert_eq!(c.mix_revision(), revision);
        }
        let mut tail = [0.0; BLOCK * 8];
        realtime_process(&mut p, &mut tail[..2 * BLOCK]);
        if restore {
            // The old instance is still fading on Master. Moving an empty bus
            // must keep its crossfade ticket without changing the voice tail.
            assert!(c.check_health().is_empty());
            let MixSetup::Routed(mut moved) = c.state().mix.clone() else {
                unreachable!()
            };
            moved.mixer.tracks[1].output = Some(MixerTrackId(2));
            c.set_mix(MixSetup::Routed(moved)).unwrap();
        }
        realtime_process(&mut p, &mut tail[2 * BLOCK..]);
        if restore {
            // Three blocks are shorter than the 240-frame route crossfade.
            let small = MixSetup::Routed(neutral_master([1]));
            assert_eq!(c.set_mix(small.clone()), Err(ControlError::Busy));
            realtime_process(&mut p, &mut [0.0; BLOCK * 2]);
            c.set_mix(small).unwrap();
        }
        assert!(tail[..2 * BLOCK].iter().any(|v| v.abs() > 0.001));
        assert!(tail[6 * BLOCK..].iter().all(|v| *v == 0.0));
        assert!(c.check_health().is_empty());
        tail.map(f32::to_bits)
    };
    assert_eq!(render(true), render(false));
}

#[test]
fn channel_strips_install_sum_and_retire_without_allocating_or_cutting_the_fade() {
    let strips = |ids: &[u32]| {
        let mut mix = neutral_master(ids.iter().copied());
        for (i, &id) in ids.iter().enumerate() {
            mix.mixer.tracks.push(track(id.into(), Some(0), &[]));
            mix.mixer.sources[i].destination = MixerTrackId(id.into());
        }
        MixSetup::Controlled {
            mix,
            controls: MixerControls::default(),
        }
    };
    let (mut c, mut p) = engine(EngineConfig {
        sample_rate: 48_000.0,
    });
    c.set_sources_with_channel_strips(SourceEdit {
        mix: strips(&[1, 2]),
        ..edit(vec![], vec![1, 2])
    })
    .unwrap();
    c.send(start_note(1, 1)).unwrap();
    let mut warm = [0.0; 8 * BLOCK * 2];
    realtime_process(&mut p, &mut warm);
    assert!(warm.iter().any(|v| v.abs() > 0.001));
    c.set_sources_with_channel_strips(SourceEdit {
        mix: strips(&[2]),
        ..edit(vec![1], vec![])
    })
    .unwrap();
    let mut fade = [0.0; 2 * BLOCK];
    realtime_process(&mut p, &mut fade);
    assert!(fade.iter().any(|v| v.abs() > 0.001));
    // Drop the final strip and restore it before either instance has retired.
    c.set_sources_with_channel_strips(edit(vec![2], vec![]))
        .unwrap();
    c.set_sources_with_channel_strips(SourceEdit {
        mix: strips(&[2]),
        ..edit(vec![], vec![2])
    })
    .unwrap();
    realtime_process(&mut p, &mut warm);
    assert!(warm[..2 * BLOCK].iter().any(|v| v.abs() > 0.001));
    assert!(warm[6 * BLOCK..].iter().all(|v| *v == 0.0));
    let _ = c.check_health();
    c.send(start_note(2, 2)).unwrap();
    realtime_process(&mut p, &mut warm);
    assert!(warm.iter().any(|v| v.abs() > 0.001));
}

#[test]
fn neutral_master_hands_off_both_fades_under_guard() {
    let channels = [(1, -1.0), (2, 1.0)].map(|(id, pan)| {
        ChannelSetup::synth(
            ChannelId(id),
            vec![],
            ChannelMix {
                pan,
                ..ChannelMix::default()
            },
        )
    });
    let started = || {
        let (mut c, mut p) = engine_with(
            EngineConfig {
                sample_rate: 48_000.0,
            },
            EngineState {
                channels: channels.to_vec(),
                mix: MixSetup::Routed(neutral_master([1, 2])),
                ..EngineState::default()
            },
        );
        c.send(start_note(1, 1)).unwrap();
        c.send(start_note(2, 2)).unwrap();
        let mut warm = [0.0; 8 * BLOCK * 2];
        realtime_process(&mut p, &mut warm);
        assert!(warm.as_chunks::<2>().0.iter().any(|f| f[0].abs() > 0.001));
        assert!(warm.as_chunks::<2>().0.iter().any(|f| f[1].abs() > 0.001));
        c.remove_channel(ChannelId(1)).unwrap();
        realtime_process(&mut p, &mut [0.0; BLOCK * 2]);
        (c, p)
    };
    let (mut c, mut p) = started();
    let (mut reference, mut renderer) = started();
    reference.remove_channel(ChannelId(2)).unwrap();
    c.set_sources_and_mix(edit(vec![2], vec![])).unwrap();
    c.set_sources_and_mix(edit(vec![], vec![3])).unwrap();
    let routed = MixSetup::Routed(neutral_master([3]));
    assert_eq!(c.set_mix(routed.clone()), Err(ControlError::Busy));

    let mut actual = [0.0; 4 * BLOCK * 2];
    let mut expected = [0.0; 4 * BLOCK * 2];
    realtime_process(&mut p, &mut actual);
    realtime_process(&mut renderer, &mut expected);
    assert_eq!(actual, expected, "both fades agree with staying routed");
    assert!(actual.as_chunks::<2>().0.iter().any(|f| f[0].abs() > 0.001));
    assert!(actual.as_chunks::<2>().0.iter().any(|f| f[1].abs() > 0.001));
    for (i, frame) in actual.as_chunks::<2>().0.iter().enumerate() {
        if i >= 239 - BLOCK {
            assert_eq!(frame[0], 0.0);
        }
        if i >= 239 {
            assert_eq!(frame[1], 0.0);
        }
    }
    assert!(c.check_health().is_empty());
    c.set_mix(routed).unwrap();
    realtime_process(&mut p, &mut [0.0; BLOCK * 2]);
}

#[test]
fn master_handoff_waits_for_carried_fader_and_gate_ramps() {
    let neutral = MixSetup::Controlled {
        mix: neutral_master([1]),
        controls: MixerControls::default(),
    };
    let mut attenuated = neutral_master([1]);
    attenuated.gains.push(TrackGain {
        track: MASTER,
        left: 0.5,
        right: 0.25,
    });
    for old in [
        MixSetup::Routed(attenuated),
        MixSetup::Controlled {
            mix: neutral_master([1]),
            controls: MixerControls {
                muted_tracks: vec![MASTER],
                ..MixerControls::default()
            },
        },
    ] {
        let (mut c, mut p) = engine_with(
            EngineConfig {
                sample_rate: 48_000.0,
            },
            EngineState {
                channels: vec![synth(1)],
                mix: old,
                ..EngineState::default()
            },
        );
        let refuse = |c: &mut Controller| {
            let before = (c.state().clone(), c.mix_revision());
            assert_eq!(
                c.set_sources_and_mix(edit(vec![1], vec![])),
                Err(ControlError::Busy)
            );
            assert_eq!((c.state().clone(), c.mix_revision()), before);
        };
        refuse(&mut c);
        c.send(start_note(1, 1)).unwrap();
        c.set_mix(neutral.clone()).unwrap();
        refuse(&mut c); // The neutral targets are still queued.
        realtime_process(&mut p, &mut [0.0; BLOCK * 2]);
        c.set_sources_and_mix(SourceEdit {
            mix: neutral.clone(),
            ..edit(vec![], vec![])
        })
        .unwrap();
        realtime_process(&mut p, &mut [0.0; 2 * BLOCK * 2]);
        refuse(&mut c); // 192 frames cannot finish the 240-frame ramp.
        realtime_process(&mut p, &mut [0.0; BLOCK * 2]);
        c.set_sources_and_mix(edit(vec![1], vec![])).unwrap();
        let mut faded = [0.0; 4 * BLOCK * 2];
        realtime_process(&mut p, &mut faded);
        assert!(faded.iter().any(|x| x.abs() > 0.001));
        assert!(faded[239 * 2..].iter().all(|&x| x == 0.0));
    }
}

#[test]
fn master_handoff_waits_for_a_ramp_started_by_a_source_edit() {
    let mut attenuated = neutral_master([1]);
    attenuated.gains.push(TrackGain {
        track: MASTER,
        left: 0.5,
        right: 0.25,
    });
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48_000.0,
        },
        EngineState {
            channels: vec![synth(1)],
            mix: MixSetup::Routed(attenuated),
            ..EngineState::default()
        },
    );
    let refuse = |c: &mut Controller| {
        let before = (c.state().clone(), c.mix_revision());
        assert_eq!(
            c.set_sources_and_mix(edit(vec![1], vec![])),
            Err(ControlError::Busy)
        );
        assert_eq!((c.state().clone(), c.mix_revision()), before);
    };
    c.send(start_note(1, 1)).unwrap();
    realtime_process(&mut p, &mut [0.0; 4 * BLOCK * 2]);
    assert_eq!(c.live().frames, 4 * BLOCK as u64);
    c.set_sources_and_mix(SourceEdit {
        mix: MixSetup::Routed(neutral_master([1, 2])),
        ..edit(vec![], vec![2])
    })
    .unwrap();
    refuse(&mut c); // The source edit restoring unity is still queued.
    realtime_process(&mut p, &mut [0.0; 3 * BLOCK * 2]);
    refuse(&mut c); // Frame 448 is before the deadline at 256 + 240.
    realtime_process(&mut p, &mut [0.0; BLOCK * 2]);
    c.set_sources_and_mix(edit(vec![1], vec![]))
        .expect("the source edit's completed Master ramp releases Busy");
    let mut faded = [0.0; 4 * BLOCK * 2];
    realtime_process(&mut p, &mut faded);
    assert!(faded.iter().any(|x| x.abs() > 0.001));
    assert!(faded[239 * 2..].iter().all(|&x| x == 0.0));
}

#[test]
fn master_handoff_refuses_incomplete_routes_or_a_different_sink() {
    let mut incomplete = neutral_master([1]);
    incomplete.mixer.sources.pop(); // Direct would unmute the system synth.
    let mut bus = neutral_master([1]);
    bus.mixer.tracks.push(track(1, Some(0), &[]));
    bus.mixer.sources[0].destination = MixerTrackId(1);
    let mut delayed = neutral_master([1]);
    let limiter = describe_builtin_insert(InsertId(1), "limiter").unwrap();
    assert!(limiter.latency_frames > 0);
    delayed.mixer.tracks[0].inserts.push(limiter);
    delayed.devices.push(device(1, "limiter", vec![]));
    let solo = MixSetup::Controlled {
        mix: neutral_master([1]),
        controls: MixerControls {
            soloed_tracks: vec![MASTER],
            ..MixerControls::default()
        },
    };
    for mix in [
        MixSetup::Routed(incomplete),
        MixSetup::Routed(bus),
        MixSetup::Routed(delayed),
        solo,
    ] {
        let (mut c, _p) = engine_with(
            EngineConfig {
                sample_rate: 48_000.0,
            },
            EngineState {
                channels: vec![synth(1)],
                mix,
                ..EngineState::default()
            },
        );
        let before = (c.state().clone(), c.mix_revision());
        assert_eq!(
            c.set_sources_and_mix(edit(vec![1], vec![])),
            Err(ControlError::Busy)
        );
        assert_eq!((c.state().clone(), c.mix_revision()), before);
    }
}

#[test]
fn neutral_master_handoff_waits_for_an_unrelated_route_to_retire() {
    let mut bus = neutral_master([1]);
    bus.mixer.tracks.push(track(1, Some(0), &[]));
    bus.mixer.sources[0].destination = MixerTrackId(1);
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48_000.0,
        },
        EngineState {
            channels: vec![synth(1)],
            mix: MixSetup::Routed(bus),
            ..EngineState::default()
        },
    );
    c.remove_channel(ChannelId(1)).unwrap();
    c.load_state(EngineState {
        channels: vec![synth(2)],
        mix: MixSetup::Routed(neutral_master([2])),
        ..EngineState::default()
    })
    .unwrap();
    let before = (c.state().clone(), c.mix_revision());
    assert_eq!(
        c.set_sources_and_mix(edit(vec![2], vec![])),
        Err(ControlError::Busy)
    );
    assert_eq!((c.state().clone(), c.mix_revision()), before);
    realtime_process(&mut p, &mut [0.0; BLOCK * 2]);
    c.set_sources_and_mix(edit(vec![2], vec![])).unwrap();
    realtime_process(&mut p, &mut [0.0; 4 * BLOCK * 2]);
}

#[test]
fn neutral_master_handoff_needs_fade_capacity() {
    let remaining = FADING_CAPACITY - 1;
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48_000.0,
        },
        EngineState {
            channels: (0..FADING_CAPACITY).map(synth).collect(),
            mix: MixSetup::Routed(neutral_master(0..FADING_CAPACITY)),
            ..EngineState::default()
        },
    );
    c.set_sources_and_mix(SourceEdit {
        mix: MixSetup::Routed(neutral_master([remaining, 1000])),
        ..edit((0..remaining).collect(), vec![1000])
    })
    .unwrap();
    c.remove_channel(ChannelId(1000)).unwrap();
    let before = (c.state().clone(), c.mix_revision());
    assert_eq!(
        c.set_sources_and_mix(edit(vec![remaining], vec![])),
        Err(ControlError::Busy)
    );
    assert_eq!((c.state().clone(), c.mix_revision()), before);
    realtime_process(&mut p, &mut [0.0; 4 * BLOCK * 2]);
    c.set_sources_and_mix(edit(vec![remaining], vec![]))
        .unwrap();
    realtime_process(&mut p, &mut [0.0; 4 * BLOCK * 2]);
}

#[test]
fn full_fading_room_refuses_until_retirement_under_guard() {
    let state = EngineState {
        channels: (0..FADING_CAPACITY).map(synth).collect(),
        ..EngineState::default()
    };
    let config = EngineConfig {
        sample_rate: 48_000.0,
    };
    let (mut c, mut p) = engine_with(config, state);
    let mut out = [0.0; BLOCK * 2];
    c.set_sources_and_mix(edit((0..FADING_CAPACITY).collect(), vec![1000]))
        .unwrap();
    c.send(start_note(1000, 1)).unwrap();
    assert_eq!(
        c.set_sources_and_mix(edit(vec![1000], vec![])),
        Err(ControlError::Busy),
        "all the accepted but still queued removals are charged"
    );

    // Occupy the trash queue and its parked slot before the fades turn silent.
    for _ in 0..64 {
        c.set_pattern(PatternData::default()).unwrap();
    }
    let (mut reference, mut renderer) = engine_with(
        config,
        EngineState {
            channels: vec![synth(1000)],
            ..EngineState::default()
        },
    );
    reference.send(start_note(1000, 1)).unwrap();
    let mut expected = [0.0; BLOCK * 2];
    for _ in 0..4 {
        realtime_process(&mut p, &mut out);
        realtime_process(&mut renderer, &mut expected);
        assert!(expected.iter().any(|x| x.abs() > 1e-6));
        assert_eq!(out, expected);
    }
    assert_eq!(
        c.set_sources_and_mix(edit(vec![1000], vec![])),
        Err(ControlError::Busy),
        "collecting the preceding envelopes does not reclaim the silent nodes in the graph"
    );
    realtime_process(&mut p, &mut out);
    realtime_process(&mut renderer, &mut expected);
    assert_eq!(out, expected);

    c.set_sources_and_mix(edit(vec![1000], vec![])).unwrap();
    realtime_process(&mut p, &mut out);
    assert!(
        out.iter().any(|x| x.abs() > 1e-6),
        "the retry starts a fade"
    );
    for _ in 0..8 {
        let _ = c.check_health();
        realtime_process(&mut p, &mut out);
    }
    assert!(c.state().channels.is_empty());
    assert_eq!(out, [0.0; BLOCK * 2]);
}

/// A source transaction reaching a faulted graph is refused whole inside the callback and
/// returns every owned node in its envelope.
#[test]
#[cfg(feature = "test-hooks")]
fn faulted_graph_returns_refused_sources_under_guard() {
    let mut initial = mix(0);
    let MixSetup::Routed(routed) = &mut initial else {
        unreachable!()
    };
    routed.mixer.sources.push(Source {
        id: SourceId::Channel(1),
        destination: MixerTrackId(1),
    });
    let state = EngineState {
        mix: initial.clone(),
        channels: vec![synth(1)],
        ..EngineState::default()
    };
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48_000.0,
        },
        state,
    );
    let mut out = [0.0; 128];
    super::realtime(|| p.process(&mut out, 2));
    c.send(Command::InjectPanic).unwrap();
    // The panic itself allocates its payload: outside the guard, as a fault is.
    p.process(&mut out, 2);
    // The controller has not collected the fault yet: it admits the edit.
    let mut update = edit(vec![1], vec![1, 2, 3]);
    let MixSetup::Routed(routed) = &mut initial else {
        unreachable!()
    };
    routed.mixer.sources.push(Source {
        id: SourceId::Channel(2),
        destination: MixerTrackId(2),
    });
    update.mix = initial;
    c.set_sources_and_mix(update).unwrap();
    super::realtime(|| p.process(&mut out, 2));
    super::realtime(|| p.process(&mut out, 2));
    let events = c.check_health();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, HealthEvent::Restarted { .. })),
        "{events:?}"
    );
    for _ in 0..20 {
        super::realtime(|| p.process(&mut out, 2));
        let _ = c.check_health();
    }
    assert_eq!(c.state().channels.len(), 3);
    assert!(out.iter().all(|x| x.is_finite()));
}

#[test]
fn mixer_meter_full_lease_and_invalidation_never_allocate() {
    let tracks: Vec<_> = (1..=MIXER_METER_MAX_TRACKS as u64)
        .map(MixerTrackId)
        .collect();
    let setup = MixSetup::Routed(RoutedMix {
        mixer: Mixer {
            tracks: std::iter::once(track(0, None, &[]))
                .chain(tracks.iter().map(|id| track(id.0, Some(0), &[])))
                .collect(),
            sends: vec![],
            sidechains: vec![],
            sources: vec![Source {
                id: SourceId::System(SystemSource::Tone),
                destination: tracks[0],
            }],
        },
        gains: vec![],
        devices: vec![],
    });
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48_000.0,
        },
        EngineState {
            mix: setup,
            ..EngineState::default()
        },
    );
    let mut out = [0.0; 2 * BLOCK];
    c.send(Command::TestTone {
        on: true,
        hz: 440.0,
        gain_db: -6.0,
    })
    .unwrap();
    assert!(c.mixer_meter(&tracks).is_none());
    for _ in 0..4 {
        realtime_process(&mut p, &mut out);
    }
    let snapshot = c.mixer_meter(&tracks).unwrap();
    assert_eq!(snapshot.tracks.len(), MIXER_METER_MAX_TRACKS);
    assert!(snapshot.tracks[0].peak[0] > 0.0);
    c.set_mix(MixSetup::LegacyDirect).unwrap();
    realtime_process(&mut p, &mut out);
    assert!(c.mixer_meter(&tracks).is_none());
}

#[test]
fn controlled_mix_adopts_and_retires_with_no_callback_allocation() {
    let drive = InsertId(31);
    let detector = DetectorFeed {
        from: MixerTrackId(1),
        insert: InsertId(20),
        tap: Tap::PreFader,
    };
    let scene = |closed| MixSetup::Controlled {
        mix: RoutedMix {
            mixer: Mixer {
                tracks: vec![track(0, None, &[(20, 0)]), track(1, Some(0), &[(31, 49)])],
                sends: vec![],
                sidechains: vec![Sidechain {
                    from: detector.from,
                    to: detector.insert,
                    tap: detector.tap,
                }],
                sources: vec![Source {
                    id: SourceId::System(SystemSource::Tone),
                    destination: MixerTrackId(1),
                }],
            },
            devices: vec![
                device(20, "comp", vec![-30.0, 8.0, 1.0, 5.0, 0.0, 0.0, 1.0, 1.0]),
                device(31, "drive", vec![1.0, 6.0, 0.0, 0.75, 0.0, 2.0]),
            ],
            gains: vec![],
        },
        controls: MixerControls {
            muted_tracks: if closed {
                vec![MixerTrackId(1)]
            } else {
                vec![]
            },
            soloed_tracks: vec![MASTER],
            muted_detectors: if closed { vec![detector] } else { vec![] },
            bypass: vec![InsertBypass {
                insert: drive,
                bypassed: closed,
            }],
        },
    };
    let (mut controller, mut processor) = engine_with(
        EngineConfig {
            sample_rate: 48_000.0,
        },
        EngineState {
            mix: scene(false),
            ..EngineState::default()
        },
    );
    controller
        .send(Command::TestTone {
            on: true,
            hz: 437.0,
            gain_db: -12.0,
        })
        .unwrap();
    let mut output = [0.0; BLOCK * 2];
    super::realtime(|| processor.process(&mut output, 2));
    assert!(output.iter().any(|sample| *sample != 0.0));
    controller.set_mix(scene(true)).unwrap();
    for _ in 0..5 {
        super::realtime(|| processor.process(&mut output, 2));
    }
    assert_eq!(output, [0.0; BLOCK * 2]);
    controller.set_mix(scene(false)).unwrap();
    super::realtime(|| processor.process(&mut output, 2));
    assert!(output.iter().any(|sample| *sample != 0.0));
    // Allow backpressure to retain owning transactions until a control-side drain.
    for i in 0..80 {
        let _ = controller.set_mix(scene(i % 2 == 0));
        super::realtime(|| processor.process(&mut output, 2));
    }
    let _ = controller.check_health();
    controller.set_mix(scene(true)).unwrap();
    for _ in 0..8 {
        super::realtime(|| processor.process(&mut output, 2));
        let _ = controller.check_health();
    }
    assert_eq!(output, [0.0; BLOCK * 2]);
}

fn strip_route(owner: bool, rerouted: bool) -> MixSetup {
    let mut mix = neutral_master(if owner { vec![1, 2] } else { vec![2] });
    for source in &mut mix.mixer.sources {
        if let SourceId::Channel(id) = source.id {
            source.destination = MixerTrackId(id);
        }
    }
    if owner {
        mix.mixer.tracks.push(track(1, Some(0), &[]));
    }
    mix.mixer.tracks.extend([
        track(2, Some(0), &[]),
        track(30, Some(if rerouted { 40 } else { 0 }), &[]),
        track(40, Some(0), &[]),
    ]);
    MixSetup::Routed(mix)
}

#[test]
fn rerouting_a_bus_uses_the_prepared_indices_during_and_after_strip_retirement() {
    let render = |after_collection: bool, reroute: bool| {
        let (mut c, mut p) = engine_with(
            EngineConfig {
                sample_rate: 48_000.0,
            },
            EngineState {
                channels: vec![synth(1), synth(2)],
                mix: strip_route(true, false),
                ..Default::default()
            },
        );
        c.send(start_note(1, 1)).unwrap();
        c.send(start_note(2, 2)).unwrap();
        realtime_process(&mut p, &mut [0.0; 8 * BLOCK * 2]);
        c.set_sources_with_channel_strips(SourceEdit {
            mix: strip_route(false, false),
            ..edit(vec![1], vec![])
        })
        .unwrap();
        let mut block = [0.0; BLOCK * 2];
        realtime_process(&mut p, &mut block);
        if after_collection {
            realtime_process(&mut p, &mut [0.0; 8 * BLOCK * 2]);
            let _ = c.check_health();
        }
        if reroute {
            c.set_mix(strip_route(false, true)).unwrap();
        }
        realtime_process(&mut p, &mut block);
        assert!(block.iter().any(|v| v.abs() > 0.001));
        block.map(f32::to_bits)
    };
    for collected in [false, true] {
        assert_eq!(render(collected, true), render(collected, false));
    }
}

/// A reroute to a silent bus must fade down from the current signal. Planning
/// against the extra retiring strip instead would miss the move and hard-switch.
fn compare_reroute_after_rebuild(
    rate: f32,
    rebuild: impl FnOnce(&mut Controller, &mut AudioProcessor),
) {
    let mix = |owner: bool, redirected: bool| {
        let MixSetup::Routed(mut mix) = strip_route(owner, false) else {
            unreachable!()
        };
        mix.gains.push(TrackGain {
            track: MixerTrackId(40),
            left: 0.0,
            right: 0.0,
        });
        if redirected {
            mix.mixer
                .tracks
                .iter_mut()
                .find(|t| t.id == MixerTrackId(2))
                .unwrap()
                .output = Some(MixerTrackId(40));
        }
        MixSetup::Routed(mix)
    };
    let state = |owner| EngineState {
        channels: if owner {
            vec![synth(1), synth(2)]
        } else {
            vec![synth(2)]
        },
        mix: mix(owner, false),
        ..Default::default()
    };
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48_000.0,
        },
        state(true),
    );
    c.send(start_note(1, 1)).unwrap();
    realtime_process(&mut p, &mut [0.0; 8 * BLOCK * 2]);
    c.set_sources_with_channel_strips(SourceEdit {
        mix: mix(false, false),
        ..edit(vec![1], vec![])
    })
    .unwrap();
    let mut fading = [0.0; BLOCK * 2];
    realtime_process(&mut p, &mut fading);
    assert!(fading.iter().any(|v| v.abs() > 0.001));
    rebuild(&mut c, &mut p);
    let render = |mut control: Controller, mut processor: AudioProcessor| {
        realtime_process(&mut processor, &mut [0.0; BLOCK * 2]);
        // Release the outgoing graph before editing the freshly built one.
        let _ = control.check_health();
        control.send(start_note(2, 2)).unwrap();
        realtime_process(&mut processor, &mut [0.0; 8 * BLOCK * 2]);
        control.set_mix(mix(false, true)).unwrap();
        let mut output = [0.0; BLOCK * 2];
        realtime_process(&mut processor, &mut output);
        let mut settled = [0.0; 8 * BLOCK * 2];
        realtime_process(&mut processor, &mut settled);
        assert!(settled[7 * BLOCK * 2..].iter().all(|v| *v == 0.0));
        output.map(f32::to_bits)
    };
    let (fresh, processor) = engine_with(EngineConfig { sample_rate: rate }, state(false));
    let expected = render(fresh, processor);
    assert!(expected.iter().any(|v| f32::from_bits(*v).abs() > 0.001));
    assert_eq!(render(c, p), expected);
}

#[test]
fn reroute_after_loading_during_strip_retirement_matches_a_fresh_graph() {
    compare_reroute_after_rebuild(48_000.0, |c, _| c.load_state(c.state().clone()).unwrap());
}

#[test]
fn reroute_after_reconfiguring_during_strip_retirement_matches_a_fresh_graph() {
    compare_reroute_after_rebuild(44_100.0, |c, p| {
        assert!(c.reconfigure(
            p,
            EngineConfig {
                sample_rate: 44_100.0
            }
        ));
    });
}

#[test]
#[cfg(feature = "test-hooks")]
fn reroute_after_health_restart_during_strip_retirement_matches_a_fresh_graph() {
    compare_reroute_after_rebuild(48_000.0, |c, p| {
        c.send(Command::InjectPanic).unwrap();
        // The injected panic allocates its payload, outside the realtime guard.
        p.process(&mut [0.0; BLOCK * 2], 2);
        assert!(
            c.check_health()
                .iter()
                .any(|e| matches!(e, HealthEvent::Restarted { .. }))
        );
    });
}

#[test]
fn undo_during_a_strip_fade_keeps_the_old_voice_in_the_first_block() {
    let mut mix = neutral_master([1]);
    mix.mixer.tracks.push(track(1, Some(0), &[]));
    mix.mixer.sources[0].destination = MixerTrackId(1);
    let mix = MixSetup::Routed(mix);
    let render = |restore: bool| {
        let (mut c, mut p) = engine_with(
            EngineConfig {
                sample_rate: 48_000.0,
            },
            EngineState {
                channels: vec![synth(1)],
                mix: mix.clone(),
                ..Default::default()
            },
        );
        c.send(start_note(1, 1)).unwrap();
        realtime_process(&mut p, &mut [0.0; BLOCK * 16]);
        c.set_sources_with_channel_strips(edit(vec![1], vec![]))
            .unwrap();
        if restore {
            c.set_sources_with_channel_strips(SourceEdit {
                mix: mix.clone(),
                ..edit(vec![], vec![1])
            })
            .unwrap();
        }
        let mut block = [0.0; BLOCK * 2];
        realtime_process(&mut p, &mut block);
        assert!(block.iter().any(|v| v.abs() > 0.001));
        block.map(f32::to_bits)
    };
    assert_eq!(render(true), render(false));
}

#[test]
fn removing_a_duplicate_then_its_owner_hands_both_fades_to_master() {
    let mut mix = neutral_master([1, 2]);
    mix.mixer.tracks.push(track(1, Some(0), &[]));
    for source in &mut mix.mixer.sources[..2] {
        source.destination = MixerTrackId(1);
    }
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48_000.0,
        },
        EngineState {
            channels: vec![synth(1), synth(2)],
            mix: MixSetup::Routed(mix.clone()),
            ..Default::default()
        },
    );
    c.send(start_note(1, 1)).unwrap();
    c.send(start_note(2, 2)).unwrap();
    realtime_process(&mut p, &mut [0.0; BLOCK * 16]);
    mix.mixer.sources.remove(1);
    c.set_sources_and_mix(SourceEdit {
        mix: MixSetup::Routed(mix),
        ..edit(vec![2], vec![])
    })
    .unwrap();
    c.set_sources_with_channel_strips(edit(vec![1], vec![]))
        .unwrap();
    let mut block = [0.0; BLOCK * 16];
    realtime_process(&mut p, &mut block);
    assert!(block[..BLOCK * 2].iter().any(|v| v.abs() > 0.001));
    assert!(block[BLOCK * 8..].iter().all(|v| *v == 0.0));
}
#[test]
fn a_departing_instance_uses_its_old_tap_even_if_live_ids_now_match_strip_order() {
    // The logical source for 1 can be reassigned before its old voice leaves.
    // The two nodes still match the new strip order by ID, but not by instance.
    let setup = |flipped| {
        let mut mix = neutral_master([1, 2]);
        mix.mixer
            .tracks
            .extend([track(1, Some(0), &[]), track(2, Some(0), &[])]);
        mix.mixer.sources[0].destination = MixerTrackId(if flipped { 2 } else { 1 });
        mix.mixer.sources[1].destination = MixerTrackId(if flipped { 1 } else { 2 });
        MixSetup::Routed(mix)
    };
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48_000.0,
        },
        EngineState {
            channels: vec![synth(2), synth(1)],
            mix: setup(false),
            ..Default::default()
        },
    );
    c.send(start_note(1, 1)).unwrap();
    realtime_process(&mut p, &mut [0.0; BLOCK * 16]);
    c.remove_channel(ChannelId(1)).unwrap();
    c.set_mix(setup(true)).unwrap();
    let ids = [MixerTrackId(1), MixerTrackId(2)];
    let _ = c.mixer_meter(&ids);
    let mut block = [0.0; BLOCK * 2];
    realtime_process(&mut p, &mut block);
    let meter = c.mixer_meter(&ids).unwrap();
    assert!(block.iter().any(|v| v.abs() > 0.001));
    assert!(meter.tracks[0].peak[0] > 0.001);
    assert_eq!(meter.tracks[1].peak, [0.0; 2]);
}

#[test]
fn held_strip_keeps_minus_nine_db_across_removal_and_another_set_mix() {
    fn render(value: f32) -> [f32; BLOCK * 8] {
        let mut mix = neutral_master([1]);
        mix.mixer.tracks.push(track(1, Some(0), &[]));
        mix.mixer.sources[0].destination = MixerTrackId(1);
        let (mut c, mut p) = engine_with(
            EngineConfig {
                sample_rate: 48_000.,
            },
            EngineState {
                channels: vec![synth(1)],
                mix: MixSetup::Routed(mix),
                ..Default::default()
            },
        );
        c.send(Command::SetTrackGain(TrackGain {
            track: MixerTrackId(1),
            left: value,
            right: value,
        }))
        .unwrap();
        c.send(start_note(1, 1)).unwrap();
        realtime_process(&mut p, &mut [0.; BLOCK * 16]);
        let next = MixSetup::Routed(neutral_master([]));
        c.set_sources_with_channel_strips(SourceEdit {
            mix: next.clone(),
            ..edit(vec![1], vec![])
        })
        .unwrap();
        let mut audio = [0.; BLOCK * 8];
        realtime_process(&mut p, &mut audio[..2 * BLOCK]);
        c.set_mix(next).unwrap();
        realtime_process(&mut p, &mut audio[2 * BLOCK..]);
        assert!(c.check_health().is_empty());
        audio
    }
    let amount = grooviq_dsp::db_to_gain(-9.);
    let unity = render(1.);
    assert!(unity[2 * BLOCK..].iter().any(|v| v.abs() > 0.01));
    assert_eq!(render(amount), unity.map(|v| v * amount));
}
