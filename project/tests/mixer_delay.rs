use grooviq_engine::{Controller, EngineConfig, EngineState, engine, engine_with, mixer::*};
use grooviq_project::mixer_delay::{Input, MixerDelay, TrackDelay};

const CONFIG: EngineConfig = EngineConfig {
    sample_rate: 48_000.0,
};

fn read(controller: &Controller) -> MixerDelay {
    let snapshot = controller.mixer_latency_snapshot();
    let report = MixerDelay::read(snapshot.as_ref()).unwrap();
    assert_eq!(
        report.master_frames as u64,
        snapshot
            .as_ref()
            .map_or(0, MixerLatencySnapshot::master_frames)
    );
    report
}

fn row(report: &MixerDelay, track: u32) -> &TrackDelay {
    report.tracks.iter().find(|t| t.track == track).unwrap()
}

#[test]
fn direct_and_dry_routed_projects_have_no_delaying_path() {
    let (mut controller, _p) = engine(CONFIG);
    let direct = read(&controller);
    assert_eq!(direct.master_frames, 0);
    assert!(!row(&direct, 0).critical);
    controller
        .set_mix(MixSetup::Routed(RoutedMix {
            mixer: Mixer {
                tracks: vec![
                    Track {
                        id: MASTER,
                        output: None,
                        inserts: vec![],
                    },
                    Track {
                        id: MixerTrackId(1),
                        output: Some(MASTER),
                        inserts: vec![],
                    },
                ],
                sources: vec![
                    Source {
                        id: SourceId::Channel(1),
                        destination: MixerTrackId(1),
                    },
                    Source {
                        id: SourceId::AudioTrack(1),
                        destination: MASTER,
                    },
                ],
                ..Default::default()
            },
            gains: vec![],
            devices: vec![],
        }))
        .unwrap();
    let dry = read(&controller);
    assert_eq!(dry.master_frames, 0);
    assert!(
        dry.tracks
            .iter()
            .all(|r| !r.critical && r.output_frames == 0)
    );
    assert!(matches!(row(&dry, 1).inputs[0].source, Input::Channel(1)));
    assert!(matches!(
        row(&dry, 0).inputs[1].source,
        Input::AudioTrack(1)
    ));
}

fn sidechain_mix(first: &str) -> EngineState {
    let mut devices = Vec::new();
    let mut track = |id, slots: &[(u64, &str)]| Track {
        id: MixerTrackId(id),
        output: (id != 0).then_some(MASTER),
        inserts: slots
            .iter()
            .map(|&(slot, kind)| {
                let insert = InsertId(slot);
                let mut params = vec![];
                if kind == "drive" {
                    params = vec![1.0, 6.0, 0.0, 1.0, 0.0, if slot == 30 { 1.0 } else { 2.0 }];
                }
                devices.push(InsertDevice {
                    insert,
                    kind: kind.into(),
                    params,
                    seed: 1,
                });
                describe_builtin_insert(insert, kind).unwrap()
            })
            .collect(),
    };
    let mixer = Mixer {
        tracks: vec![
            track(0, &[(1, "drive")]),
            track(1, &[(10, "limiter")]),
            track(2, &[(20, "limiter")]),
            track(3, &[(30, first), (31, "comp"), (32, "limiter")]),
            track(4, &[(40, "drive")]),
        ],
        sources: (1..=4)
            .map(|id| Source {
                id: SourceId::Channel(id),
                destination: MixerTrackId(id),
            })
            .collect(),
        sidechains: [1, 2, 4]
            .map(|id| Sidechain {
                from: MixerTrackId(id),
                to: InsertId(31),
                tap: Tap::PreFader,
            })
            .into(),
        sends: vec![Send {
            id: SendId(5),
            from: MixerTrackId(3),
            to: MASTER,
            tap: Tap::PostFader,
            gain: 0.5,
        }],
    };
    EngineState {
        mix: MixSetup::Controlled {
            mix: RoutedMix {
                mixer,
                devices,
                gains: vec![],
            },
            controls: MixerControls {
                bypass: vec![InsertBypass {
                    insert: InsertId(10),
                    bypassed: true,
                }],
                ..Default::default()
            },
        },
        ..Default::default()
    }
}

#[test]
fn later_keys_replace_only_the_earlier_part_of_the_chain_and_keep_all_ties() {
    let (mut controller, mut processor) = engine_with(CONFIG, sidechain_mix("drive"));
    for (rate, lookahead) in [(48_000.0, 71), (44_100.0, 65), (96_000.0, 143)] {
        if rate != CONFIG.sample_rate {
            assert!(controller.reconfigure(&mut processor, EngineConfig { sample_rate: rate }));
        }
        let report = read(&controller);
        // Two equally late keys and the program meet at the compressor. A second
        // limiter follows it, then a 49-frame drive on Master.
        assert_eq!(report.master_frames, 2 * lookahead + 49);
        let master = row(&report, 0);
        assert!(master.critical);
        assert_eq!(master.input_frames, 2 * lookahead);
        assert_eq!(master.effect_frames, 49);
        assert_eq!(master.inputs.len(), 5);
        assert_eq!(master.inputs[0].arrival_frames, lookahead);
        assert_eq!(master.inputs[0].wait_frames, lookahead);
        assert!(!master.inputs[0].critical);
        assert!(matches!(master.inputs[2].source, Input::Main(3)));
        assert!(matches!(
            master.inputs[4].source,
            Input::Send { id: 5, from: 3 }
        ));
        assert!(master.inputs[2].critical && master.inputs[4].critical);
        assert!(row(&report, 1).critical && row(&report, 2).critical);
        assert!(!row(&report, 4).critical);
        assert_eq!(
            row(&report, 1).effect_frames,
            lookahead,
            "bypass keeps compensation"
        );
        let program = row(&report, 3);
        assert_eq!(program.effect_frames, 43 + lookahead);
        assert_eq!(program.stage_wait_frames, lookahead - 43);
        assert_eq!(program.output_frames, 2 * lookahead);
        assert!(!program.stages[0].critical);
        assert!(program.stages[1].critical && program.stages[2].critical);
        let comp = &program.stages[1];
        assert_eq!(comp.arrival_frames, 43);
        assert_eq!(comp.wait_frames, lookahead - 43);
        assert_eq!(comp.detectors.len(), 3);
        assert_eq!(
            comp.detectors
                .iter()
                .filter(|d| d.critical)
                .map(|d| d.from)
                .collect::<Vec<_>>(),
            [1, 2]
        );
        assert_eq!(comp.detectors[2].arrival_frames, 49);
        assert_eq!(comp.detectors[2].wait_frames, lookahead - 49);
    }
}

#[test]
fn a_tie_with_a_detector_keeps_the_audio_chain_on_the_path() {
    let (controller, _p) = engine_with(CONFIG, sidechain_mix("limiter"));
    let report = read(&controller);
    let program = row(&report, 3);
    assert_eq!(program.stage_wait_frames, 0);
    assert!(program.stages.iter().all(|s| s.critical));
    assert!(row(&report, 1).critical && row(&report, 2).critical);
    assert_eq!(report.master_frames, 191);
}

#[test]
fn dry_inputs_and_a_dry_first_detector_do_not_set_the_master_delay() {
    let mix = MixSetup::Routed(RoutedMix {
        mixer: Mixer {
            tracks: vec![
                Track {
                    id: MASTER,
                    output: None,
                    inserts: vec![
                        describe_builtin_insert(InsertId(1), "comp").unwrap(),
                        describe_builtin_insert(InsertId(2), "limiter").unwrap(),
                    ],
                },
                Track {
                    id: MixerTrackId(1),
                    output: Some(MASTER),
                    inserts: vec![],
                },
                Track {
                    id: MixerTrackId(2),
                    output: Some(MASTER),
                    inserts: vec![],
                },
            ],
            sidechains: vec![Sidechain {
                from: MixerTrackId(2),
                to: InsertId(1),
                tap: Tap::PostFader,
            }],
            sources: vec![
                Source {
                    id: SourceId::Channel(1),
                    destination: MixerTrackId(1),
                },
                Source {
                    id: SourceId::Channel(2),
                    destination: MixerTrackId(2),
                },
            ],
            ..Default::default()
        },
        gains: vec![],
        devices: [(1, "comp"), (2, "limiter")]
            .map(|(id, kind)| InsertDevice {
                insert: InsertId(id),
                kind: kind.into(),
                params: vec![],
                seed: 1,
            })
            .into(),
    });
    let (controller, _p) = engine_with(
        CONFIG,
        EngineState {
            mix,
            ..Default::default()
        },
    );
    let report = read(&controller);
    let master = row(&report, 0);
    assert_eq!(report.master_frames, 71);
    assert!(master.critical && master.stages[1].critical);
    assert_eq!(master.inputs.len(), 2);
    assert!(
        master
            .inputs
            .iter()
            .all(|i| i.arrival_frames == 0 && i.wait_frames == 0 && !i.critical)
    );
    let key = &master.stages[0].detectors[0];
    assert_eq!(
        (key.arrival_frames, key.wait_frames, key.critical),
        (0, 0, false)
    );
    assert!(!row(&report, 1).critical && !row(&report, 2).critical);
}
