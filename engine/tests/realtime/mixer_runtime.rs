use grooviq_dsp::{
    Device, HostDomain, HostTransport, NoteEvent, comp::Comp, saturation::Saturation,
    utility::Utility,
};
use grooviq_engine::mixer::*;

/// Writes NaN into its next block once armed through parameter 0.
#[derive(Default)]
struct Fault(bool);
impl Device for Fault {
    fn set_param(&mut self, _: u32, value: f32) {
        self.0 = value > 0.5;
    }
    fn process(
        &mut self,
        l: &mut [f32],
        _: &mut [f32],
        _: Option<(&[f32], &[f32])>,
        _: &[NoteEvent],
    ) {
        if std::mem::take(&mut self.0) {
            l[0] = f32::NAN;
        }
    }
    fn reset(&mut self) {}
}

fn track(id: u64, output: Option<u64>, inserts: &[u64]) -> Track {
    Track {
        id: MixerTrackId(id),
        output: output.map(MixerTrackId),
        inserts: inserts
            .iter()
            .map(|&i| Insert {
                id: InsertId(i),
                latency_frames: 0,
                memory_bytes: 0,
            })
            .collect(),
    }
}
fn source(id: u64, to: u64) -> Source {
    Source {
        id: SourceId::Channel(id),
        destination: MixerTrackId(to),
    }
}
fn transport(sr: f32, frame: u64, frames: usize) -> HostTransport {
    HostTransport {
        domain: HostDomain::Song,
        frame,
        frames: frames as u32,
        sample_rate: sr,
        bpm: 120.0,
        playing: true,
        anchor_frame: 0,
        anchor_tick: 0.0,
        shift: 0,
        loop_start: 0,
        loop_end: 0,
        stream_generation: 0,
        discontinuity: 0,
        changed: false,
    }
}
fn comp(sr: f32) -> Comp {
    let mut c = Comp::new(sr);
    for (i, v) in [(0, -30.0), (1, 8.0), (2, 1.0), (7, 1.0)] {
        c.set_param(i, v);
    }
    c
}
fn sat(sr: f32) -> Saturation {
    let mut s = Saturation::new(sr);
    s.set_param(1, 14.0);
    s
}
fn util(sr: f32) -> Utility {
    let mut u = Utility::new(sr);
    u.set_param(0, -4.0);
    u.set_param(2, 1.3);
    u
}

/// Every `render`, refusal, empty call, `reset`, keyed parameter and fault path runs inside
/// the guard. The guarded output is checked outside it against a manual device chain.
#[test]
fn mixer_runtime_realtime() {
    const SPANS: [usize; 6] = [1, 7, 37, 64, 127, 128];
    let frames: usize = SPANS.iter().sum::<usize>() * 3;
    for sr in [22050.0, 48000.0, 192000.0] {
        // Master <- track 1 [comp keyed by track 2 pre], track 2 [saturation] x0.5; master [utility].
        let m = Mixer {
            tracks: vec![
                track(0, None, &[3]),
                track(1, Some(0), &[1]),
                track(2, Some(0), &[2]),
            ],
            sidechains: vec![Sidechain {
                from: MixerTrackId(2),
                to: InsertId(1),
                tap: Tap::PreFader,
            }],
            sources: vec![source(1, 1), source(2, 2)],
            ..Mixer::default()
        };
        let devices = vec![
            PreparedInsert::new(InsertId(1), Box::new(comp(sr))),
            PreparedInsert::new(InsertId(2), Box::new(sat(sr))),
            PreparedInsert::new(InsertId(3), Box::new(util(sr))),
        ];
        let gains = [TrackGain {
            track: MixerTrackId(2),
            left: 0.5,
            right: 0.5,
        }];
        let cfg = PrepareConfig {
            sample_rate: sr,
            max_frames: 128,
            max_bytes: 1 << 20,
        };
        let mut k = PreparedMixer::prepare(
            compile(&m, Budget::default()).unwrap(),
            devices,
            &gains,
            cfg,
        )
        .unwrap();
        let input = |f: f32, a: f32| -> Vec<f32> {
            (0..frames)
                .map(|i| libm::sinf(i as f32 * f) * if (i / 200) % 2 == 0 { a } else { 0.1 })
                .collect()
        };
        let (s1l, s1r, s2l, s2r) = (
            input(0.07, 0.6),
            input(0.05, 0.5),
            input(0.21, 0.9),
            input(0.13, 0.8),
        );
        let (mut ol, mut or) = (vec![0.0f32; frames], vec![0.0f32; frames]);
        let mut cold_refusals = [None; 4];
        let mut warmed_refusals = [None; 4];
        let mut reports = [RenderReport::default(); 18];
        let mut unknown = Ok(());
        let reset_at = SPANS.iter().sum::<usize>();
        let warmed_at = reset_at + SPANS[..4].iter().sum::<usize>();
        let param_at = reset_at * 2;

        super::realtime(|| {
            let mut at = 0;
            let mut call = 0;
            for _ in 0..3 {
                for n in SPANS {
                    if at == reset_at {
                        k.reset();
                    }
                    if at == param_at {
                        k.set_param(InsertId(1), 0, -18.0).unwrap();
                        unknown = k.set_param(InsertId(42), 0, 0.0);
                    }
                    let blocks = [
                        SourceBlock {
                            id: SourceId::Channel(1),
                            left: &s1l[at..at + n],
                            right: &s1r[at..at + n],
                        },
                        SourceBlock {
                            id: SourceId::Channel(2),
                            left: &s2l[at..at + n],
                            right: &s2r[at..at + n],
                        },
                    ];
                    let t = transport(sr, at as u64, n);
                    let refusals = if at == 0 {
                        Some(&mut cold_refusals)
                    } else if at == warmed_at {
                        Some(&mut warmed_refusals)
                    } else {
                        None
                    };
                    if let Some(refusals) = refusals {
                        let swapped = [blocks[1], blocks[0]];
                        let none: [SourceBlock; 0] = [];
                        *refusals = [
                            k.render(&t, &swapped, &mut ol[at..at + n], &mut or[at..at + n])
                                .err(),
                            k.render(&t, &none, &mut ol[at..at + n], &mut or[at..at + n])
                                .err(),
                            k.render(&transport(sr, at as u64, 129), &blocks, &mut ol, &mut or)
                                .err(),
                            k.render(
                                &transport(sr * 2.0, at as u64, n),
                                &blocks,
                                &mut ol[at..at + n],
                                &mut or[at..at + n],
                            )
                            .err(),
                        ];
                        let empty = [
                            SourceBlock {
                                id: SourceId::Channel(1),
                                left: &[],
                                right: &[],
                            },
                            SourceBlock {
                                id: SourceId::Channel(2),
                                left: &[],
                                right: &[],
                            },
                        ];
                        k.render(&transport(sr, at as u64, 0), &empty, &mut [], &mut [])
                            .unwrap();
                    }
                    reports[call] = k
                        .render(&t, &blocks, &mut ol[at..at + n], &mut or[at..at + n])
                        .unwrap();
                    at += n;
                    call += 1;
                }
            }
        });

        let expected_refusals = [
            Some(RenderError::SourceOrder { index: 0 }),
            Some(RenderError::SourceCount {
                expected: 2,
                got: 0,
            }),
            Some(RenderError::TooManyFrames {
                frames: 129,
                max: 128,
            }),
            Some(RenderError::SampleRate),
        ];
        assert_eq!(cold_refusals, expected_refusals, "{sr} Hz, cold");
        assert_eq!(warmed_refusals, expected_refusals, "{sr} Hz, warmed");
        assert_eq!(unknown, Err(ParamError::UnknownInsert(InsertId(42))));
        assert!(reports.iter().all(|r| r.silenced == 0 && r.frames > 0));

        // Independent manual chain over the same spans, outside the guard.
        let (mut c, mut s, mut u) = (comp(sr), sat(sr), util(sr));
        let (mut rl, mut rr) = (vec![0.0f32; frames], vec![0.0f32; frames]);
        let mut at = 0;
        for _ in 0..3 {
            for n in SPANS {
                if at == reset_at {
                    c.reset();
                    s.reset();
                    u.reset();
                }
                if at == param_at {
                    c.set_param(0, -18.0);
                }
                let span = at..at + n;
                let (mut l2, mut r2) = (s2l[span.clone()].to_vec(), s2r[span.clone()].to_vec());
                s.process(&mut l2, &mut r2, None, &[]);
                let (mut l1, mut r1) = (s1l[span.clone()].to_vec(), s1r[span.clone()].to_vec());
                c.process(&mut l1, &mut r1, Some((&l2, &r2)), &[]);
                let mut ml: Vec<f32> = (0..n)
                    .map(|i| 0.0 + l1[i] * 1.0 + l2[i] * 0.5 * 1.0)
                    .collect();
                let mut mr: Vec<f32> = (0..n)
                    .map(|i| 0.0 + r1[i] * 1.0 + r2[i] * 0.5 * 1.0)
                    .collect();
                u.process(&mut ml, &mut mr, None, &[]);
                rl[span.clone()].copy_from_slice(&ml);
                rr[span].copy_from_slice(&mr);
                at += n;
            }
        }
        for (channel, actual, expected) in [("left", &ol, &rl), ("right", &or, &rr)] {
            for (frame, (actual, expected)) in actual.iter().zip(expected).enumerate() {
                assert_eq!(
                    actual.to_bits(),
                    expected.to_bits(),
                    "{sr} Hz, {channel} frame {frame} (warmed refusals at {warmed_at})"
                );
            }
        }
        let dry: Vec<f32> = s1l.iter().zip(&s2l).map(|(a, b)| a + b).collect();
        assert_ne!(ol, dry);
        assert!(ol.iter().any(|x| x.abs() > 0.05));

        // Fault path: a NaN block on track 1 is zeroed and its chain reset, inside the guard.
        let m = Mixer {
            tracks: vec![track(0, None, &[]), track(1, Some(0), &[1, 2])],
            sources: vec![source(1, 1)],
            ..Mixer::default()
        };
        let devices = vec![
            PreparedInsert::new(InsertId(1), Box::new(sat(sr))),
            PreparedInsert::new(InsertId(2), Box::new(Fault::default())),
        ];
        let mut k =
            PreparedMixer::prepare(compile(&m, Budget::default()).unwrap(), devices, &[], cfg)
                .unwrap();
        let mut silenced = [0; 3];
        let (mut fl, mut fr) = ([1.0f32; 128], [1.0f32; 128]);
        let mut after = [0.0f32; 128];
        super::realtime(|| {
            for (b, slot) in silenced.iter_mut().enumerate() {
                if b == 1 {
                    k.set_param(InsertId(2), 0, 1.0).unwrap();
                }
                let blocks = [SourceBlock {
                    id: SourceId::Channel(1),
                    left: &s1l[..128],
                    right: &s1r[..128],
                }];
                *slot = k
                    .render(
                        &transport(sr, b as u64 * 128, 128),
                        &blocks,
                        &mut fl,
                        &mut fr,
                    )
                    .unwrap()
                    .silenced;
                if b == 1 {
                    after = fl;
                }
            }
        });
        assert_eq!(silenced, [0, 1, 0]);
        assert_eq!(after, [0.0; 128]);
        // The block after the fault is a fresh saturation of the same input.
        let mut fresh = sat(sr);
        let (mut l, mut r) = (s1l[..128].to_vec(), s1r[..128].to_vec());
        fresh.process(&mut l, &mut r, None, &[]);
        assert_eq!(fl.to_vec(), l);
        assert_ne!(fl.to_vec(), s1l[..128].to_vec());
    }
}

#[test]
fn mixer_bypass_realtime_transfer_render_fault_and_reset() {
    const SR: f32 = 48_000.0;
    let (drive, fault) = (InsertId(1), InsertId(2));
    let mut master = track(0, None, &[drive.0, fault.0]);
    master.inserts[0].latency_frames = 49;
    let mixer = Mixer {
        tracks: vec![master],
        sources: vec![source(1, 0)],
        ..Mixer::default()
    };
    let prepare = |bypassed, armed| {
        let mut device = grooviq_dsp::create("drive", SR).unwrap();
        device.set_param(5, 2.0);
        PreparedMixer::prepare_compensated_with_bypass(
            compile(&mixer, Budget::default()).unwrap(),
            vec![
                PreparedInsert::new(drive, device),
                PreparedInsert::new(fault, Box::new(Fault(armed))),
            ],
            &[],
            &[
                InsertBypass {
                    insert: drive,
                    bypassed,
                },
                InsertBypass {
                    insert: fault,
                    bypassed: true,
                },
            ],
            PrepareConfig {
                sample_rate: SR,
                max_frames: 64,
                max_bytes: 1 << 20,
            },
        )
        .unwrap()
    };
    let mut active = prepare(false, false);
    let mut candidate = prepare(true, true);
    let warm = [0.5; 64];
    let source = |right| {
        [SourceBlock {
            id: SourceId::Channel(1),
            left: &[0.0; 64],
            right,
        }]
    };
    let [mut left, mut right] = [[0.0; 64]; 2];
    let mut reports = [RenderReport::default(); 3];
    super::realtime(|| {
        reports[0] = active
            .render(&transport(SR, 0, 64), &source(&warm), &mut left, &mut right)
            .unwrap();
        candidate.transfer_from(&mut active, &[drive]).unwrap();
        reports[1] = candidate
            .render(
                &transport(SR, 64, 64),
                &source(&warm),
                &mut left,
                &mut right,
            )
            .unwrap();
        reports[2] = candidate
            .render(
                &transport(SR, 128, 64),
                &source(&warm),
                &mut left,
                &mut right,
            )
            .unwrap();
    });
    assert_eq!(reports.map(|report| report.silenced), [0, 1, 0]);
    assert_eq!(left, [0.0; 64]);
    assert_eq!(right[..49], [0.0; 49], "fault clears the warm dry history");
    assert_eq!(
        right[49..],
        [0.5; 15],
        "fault snaps to the admitted dry endpoint"
    );
    super::realtime(|| candidate.reset());
}

#[test]
fn insert_removal_render_stop_and_backpressure_are_realtime_safe() {
    use grooviq_engine::{BLOCK, Command, ControlError, EngineConfig, EngineState, engine_with};

    let insert = InsertId(1);
    let mut m = Mixer {
        tracks: vec![track(0, None, &[])],
        sources: vec![Source {
            id: SourceId::System(SystemSource::Tone),
            destination: MASTER,
        }],
        ..Mixer::default()
    };
    let dry = MixSetup::Routed(RoutedMix {
        mixer: m.clone(),
        gains: vec![],
        devices: vec![],
    });
    let gain = grooviq_dsp::utility::SPEC
        .iter()
        .map(|&(_, _, default)| default)
        .collect();
    m.tracks[0]
        .inserts
        .push(describe_builtin_insert(insert, "utility").unwrap());
    let wet = MixSetup::Routed(RoutedMix {
        mixer: m,
        gains: vec![],
        devices: vec![InsertDevice {
            insert,
            kind: "utility".into(),
            seed: 0,
            params: gain,
        }],
    });
    for stop in [false, true] {
        let config = EngineConfig {
            sample_rate: 48_000.0,
        };
        let (mut control, mut audio) = engine_with(
            config,
            EngineState {
                mix: wet.clone(),
                ..EngineState::default()
            },
        );
        control
            .send(Command::TestTone {
                on: true,
                hz: 440.0,
                gain_db: -12.0,
            })
            .unwrap();
        let mut out = [0.0; BLOCK * 2];
        super::realtime(|| audio.process(&mut out, 2));
        assert!(out.iter().any(|x| x.abs() > 0.01));
        control.set_mix(dry.clone()).unwrap();
        // Queue retirement messages behind the edit so its receipt can be
        // consumed while another payload occupies the callback's parking slot.
        while control.set_pattern(Default::default()).is_ok() {}
        super::realtime(|| audio.process(&mut out, 2));
        if stop {
            // Let the queued trash-producing commands drain before the stop.
            for _ in 0..20 {
                assert!(control.check_health().is_empty());
                super::realtime(|| audio.process(&mut out, 2));
            }
            control.set_mix(wet.clone()).unwrap();
            control.set_mix(dry.clone()).unwrap();
            control.send(Command::AllSoundOff).unwrap();
            super::realtime(|| audio.process(&mut out, 2));
            assert!(control.set_mix(wet.clone()).is_ok());
        } else {
            for _ in 0..5 {
                super::realtime(|| audio.process(&mut out, 2));
            }
            assert_eq!(control.set_mix(wet.clone()), Err(ControlError::Busy));
            for _ in 0..20 {
                super::realtime(|| audio.process(&mut out, 2));
                assert!(control.check_health().is_empty());
            }
            assert!(control.set_mix(wet.clone()).is_ok());
        }
    }
}

#[test]
fn compensated_half_time_projects_and_restarts_inside_the_realtime_boundary() {
    const SR: f32 = 48_000.0;
    const N: usize = 64;
    let mut master = track(0, None, &[1, 2]);
    master.inserts[0].latency_frames = 49;
    let mixer = Mixer {
        tracks: vec![master],
        sources: vec![source(1, 0)],
        ..Mixer::default()
    };
    let mut half_time = grooviq_dsp::half_time::HalfTime::new(SR);
    half_time.set_param(3, 1.0);
    let mut kernel = PreparedMixer::prepare_compensated(
        compile(&mixer, Budget::default()).unwrap(),
        vec![
            PreparedInsert::new(InsertId(1), Box::new(sat(SR))),
            PreparedInsert::new(InsertId(2), Box::new(half_time)),
        ],
        &[],
        PrepareConfig {
            sample_rate: SR,
            max_frames: N,
            max_bytes: 1 << 20,
        },
    )
    .unwrap();
    let inputs = [SourceBlock {
        id: SourceId::Channel(1),
        left: &std::array::from_fn::<_, N, _>(|i| i as f32 * 0.003 - 0.16),
        right: &std::array::from_fn::<_, N, _>(|i| 0.18 - i as f32 * 0.002),
    }];
    let epochs = [
        transport(SR, 0, N),
        HostTransport {
            bpm: 107.0,
            anchor_frame: N as u64,
            anchor_tick: 317.0,
            discontinuity: 1,
            changed: true,
            ..transport(SR, N as u64, N)
        },
        HostTransport {
            stream_generation: 1,
            ..transport(SR, 3 * N as u64, N)
        },
    ];
    let [mut left, mut right] = [[0.0; N]; 2];
    let mut reports = [RenderReport::default(); 3];
    super::realtime(|| {
        for (host, report) in epochs.iter().zip(&mut reports) {
            *report = kernel.render(host, &inputs, &mut left, &mut right).unwrap();
        }
    });
    assert_eq!(reports.map(|report| report.silenced), [0; 3]);
    assert_eq!(left[..49], [0.0; 49]);
    assert_eq!(right[..49], [0.0; 49]);
    assert!(left[49..].iter().any(|&sample| sample != 0.0));
    assert_ne!(left[49..], right[49..]);
}
