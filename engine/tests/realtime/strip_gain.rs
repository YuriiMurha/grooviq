use grooviq_engine::mixer::*;
use grooviq_engine::*;

const STRIP: MixerTrackId = MixerTrackId(73);

fn tone() -> (Controller, AudioProcessor) {
    let (mut c, p) = engine_with(
        EngineConfig {
            sample_rate: 48_000.0,
        },
        EngineState {
            mix: MixSetup::Routed(RoutedMix {
                mixer: Mixer {
                    tracks: vec![
                        Track {
                            id: MASTER,
                            output: None,
                            inserts: vec![],
                        },
                        Track {
                            id: STRIP,
                            output: Some(MASTER),
                            inserts: vec![],
                        },
                    ],
                    sources: vec![Source {
                        id: SourceId::System(SystemSource::Tone),
                        destination: STRIP,
                    }],
                    ..Mixer::default()
                },
                gains: vec![],
                devices: vec![],
            }),
            ..Default::default()
        },
    );
    c.send(Command::TestTone {
        on: true,
        hz: 367.,
        gain_db: -12.,
    })
    .unwrap();
    (c, p)
}

#[test]
fn live_strip_and_master_follow_the_installed_ramp_without_rebuilding() {
    let (mut c, mut p) = tone();
    let (mut reference, mut installed) = tone();
    let revision = c.mix_revision();
    let mut actual = [0.; BLOCK * 2];
    let mut expected = [0.; BLOCK * 2];
    for i in 0..15 {
        let target = match i {
            2 => Some((STRIP, 0.1, 0.7)),
            3 => Some((STRIP, 0.5, 0.4)),
            4 => Some((MASTER, 0.75, 0.)),
            9 => Some((MASTER, 1., 1.)),
            _ => None,
        };
        if let Some((track, left, right)) = target {
            let gain = TrackGain { track, left, right };
            c.send(Command::SetTrackGain(gain)).unwrap();
            let MixSetup::Routed(mut mix) = reference.state().mix.clone() else {
                unreachable!()
            };
            mix.gains.retain(|g| g.track != track);
            mix.gains.push(gain);
            reference.set_mix(MixSetup::Routed(mix)).unwrap();
        }
        super::realtime(|| p.process(&mut actual, 2));
        super::realtime(|| installed.process(&mut expected, 2));
        assert_eq!(actual, expected, "block {i}");
        if i == 8 {
            assert!(actual.as_chunks::<2>().0.iter().all(|pair| pair[1] == 0.));
            assert!(actual.iter().any(|v| v.abs() > 0.01));
        }
        assert_eq!(c.mix_revision(), revision);
        assert!(reference.check_health().is_empty());
    }
    assert_eq!(c.state().mix, reference.state().mix);
}

#[test]
fn refused_targets_leave_the_mirror_intact_and_rebuild_uses_the_newest_accepted_gain() {
    let (mut c, mut p) = tone();
    let before = c.state().mix.clone();
    let cmd = |track, left| {
        Command::SetTrackGain(TrackGain {
            track,
            left,
            right: 1.,
        })
    };
    for bad in [cmd(STRIP, f32::NAN), cmd(MixerTrackId(91), 0.)] {
        assert!(c.send(bad).is_err());
    }
    assert_eq!(c.state().mix, before);
    c.send(cmd(STRIP, 0.5)).unwrap();
    c.send(cmd(STRIP, 0.)).unwrap();
    let accepted = c.state().mix.clone();
    while c.send(Command::Stop).is_ok() {}
    assert!(matches!(
        c.send_at(0, cmd(STRIP, 1.)),
        Err(ControlError::Full)
    ));
    assert_eq!(c.state().mix, accepted);
    assert!(c.reconfigure(
        &mut p,
        EngineConfig {
            sample_rate: 44_100.
        }
    ));
    let mut actual = [0.; BLOCK * 2];
    for _ in 0..8 {
        super::realtime(|| p.process(&mut actual, 2));
    }
    assert!(actual.as_chunks::<2>().0.iter().all(|pair| pair[0] == 0.));
    assert!(actual.iter().any(|v| v.abs() > 0.01));
}

fn with_limiter(c: &Controller) -> RoutedMix {
    let MixSetup::Routed(mut mix) = c.state().mix.clone() else {
        unreachable!()
    };
    let insert = InsertId(42);
    mix.mixer.tracks[1]
        .inserts
        .push(describe_builtin_insert(insert, "limiter").unwrap());
    mix.devices.push(InsertDevice {
        insert,
        kind: "limiter".into(),
        seed: 1,
        params: vec![],
    });
    mix
}

#[test]
fn live_pan_and_silence_match_installs_with_solo_and_latency() {
    let (mut c, mut p) = tone();
    let (mut reference, mut installed) = tone();
    let mut mix = with_limiter(&c);
    let solo = |mix| MixSetup::Controlled {
        mix,
        controls: MixerControls {
            soloed_tracks: vec![STRIP],
            ..Default::default()
        },
    };
    c.set_mix(solo(mix.clone())).unwrap();
    reference.set_mix(solo(mix.clone())).unwrap();
    let revision = c.mix_revision();
    let mut actual = [0.; BLOCK * 2];
    let mut expected = [0.; BLOCK * 2];
    for i in 0..30 {
        if i == 15 || i == 22 {
            let gain = TrackGain {
                track: STRIP,
                left: 0.,
                right: if i == 15 { 1. } else { 0. },
            };
            c.send(Command::SetTrackGain(gain)).unwrap();
            mix.gains = vec![gain];
            reference.set_mix(solo(mix.clone())).unwrap();
        }
        super::realtime(|| p.process(&mut actual, 2));
        super::realtime(|| installed.process(&mut expected, 2));
        assert_eq!(actual, expected, "block {i}");
        if i == 21 {
            assert!(actual.as_chunks::<2>().0.iter().all(|pair| pair[0] == 0.));
            assert!(actual.iter().any(|v| v.abs() > 0.01));
        }
    }
    assert_eq!(actual, [0.; BLOCK * 2]);
    assert_eq!(revision, c.mix_revision());
    assert!(c.reconfigure(
        &mut p,
        EngineConfig {
            sample_rate: 48_000.
        }
    ));
    assert!(c.check_health().is_empty());
}

#[test]
fn moving_during_a_latency_transition_ramps_the_outgoing_audio_too() {
    let (mut c, mut p) = tone();
    let mut block = [0.; BLOCK * 2];
    for _ in 0..8 {
        super::realtime(|| p.process(&mut block, 2));
    }
    c.set_mix(MixSetup::Routed(with_limiter(&c))).unwrap();
    super::realtime(|| p.process(&mut block, 2));
    assert_eq!(c.set_mix(c.state().mix.clone()), Err(ControlError::Busy));
    c.send(Command::SetTrackGain(TrackGain {
        track: STRIP,
        left: 0.,
        right: 1.,
    }))
    .unwrap();
    // Mono input. The right side hears the unmodified transition, including
    // the outgoing dry path while the limiter warms up.
    for i in 0..12 {
        super::realtime(|| p.process(&mut block, 2));
        assert!(block.iter().any(|v| v.abs() > 0.01));
        for (j, &[left, right]) in block.as_chunks::<2>().0.iter().enumerate() {
            let frame = i * BLOCK + j + 1;
            let gain = (1. - frame.min(240) as f64 / 240.) as f32;
            assert!(
                (left - right * gain).abs() < 1e-7,
                "frame {frame}: {left} vs {}",
                right * gain
            );
        }
    }
    c.set_mix(c.state().mix.clone()).unwrap();
    assert!(c.check_health().is_empty());
}

#[test]
fn strip_moves_neither_create_nor_clear_a_master_return_fence() {
    let (mut c, _p) = tone();
    let mut gain = |track, value| {
        c.send(Command::SetTrackGain(TrackGain {
            track,
            left: value,
            right: value,
        }))
        .unwrap();
        c.master_ramp_pending()
    };
    assert!(!gain(STRIP, 1.));
    assert!(!gain(MASTER, 0.5));
    assert!(gain(MASTER, 1.));
    assert!(gain(STRIP, 0.5));
}
