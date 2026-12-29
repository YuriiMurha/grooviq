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

#[test]
fn live_pan_survives_solo_and_an_insert_with_latency() {
    let (mut c, mut p) = tone();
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
    let config = EngineConfig {
        sample_rate: 48_000.,
    };
    let setup = MixSetup::Controlled {
        mix,
        controls: MixerControls {
            soloed_tracks: vec![STRIP],
            ..Default::default()
        },
    };
    c.set_mix(setup).unwrap();
    let mut block = [0.; BLOCK * 2];
    for _ in 0..15 {
        super::realtime(|| p.process(&mut block, 2));
    }
    assert!(block.iter().any(|v| v.abs() > 0.01));
    let revision = c.mix_revision();
    c.send(Command::SetTrackGain(TrackGain {
        track: STRIP,
        left: 0.,
        right: 1.,
    }))
    .unwrap();
    for _ in 0..5 {
        super::realtime(|| p.process(&mut block, 2));
    }
    assert_eq!(revision, c.mix_revision());
    assert!(block.as_chunks::<2>().0.iter().all(|pair| pair[0] == 0.));
    assert!(block.iter().any(|v| v.abs() > 0.01));
    assert!(c.reconfigure(&mut p, config));
    assert!(c.check_health().is_empty());
}
