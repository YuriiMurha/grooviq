use super::*;
use crate::BLOCK;
use crate::insert_meter::SAMPLE_READS;
use crate::mixer::live::{self, MixInstall};
use crate::mixer::{
    Budget, Insert, InsertBypass, InsertDevice, MixSetup, Mixer, RoutedMix, Sidechain, Source,
    Track, compile, describe_builtin_insert,
};
use grooviq_dsp::{Device, HostDomain, NoteEvent, drum_shaper::DrumShaper, saturation::Saturation};

const RATE: f32 = 48_000.0;
const TRACK: MixerTrackId = MixerTrackId(5);
const DETECTOR: MixerTrackId = MixerTrackId(6);
const INPUT: SourceId = SourceId::Channel(4);
const PRE: InsertId = InsertId(14);
const TARGET: InsertMeterTarget = InsertMeterTarget {
    track: TRACK,
    insert: InsertId(8),
};
const POST: InsertId = InsertId(2);
const LATE: InsertId = InsertId(10);

struct Gain([f32; 2]);

impl Device for Gain {
    fn set_param(&mut self, _: u32, _: f32) {}
    fn reset(&mut self) {}
    fn process(
        &mut self,
        l: &mut [f32],
        r: &mut [f32],
        _: Option<(&[f32], &[f32])>,
        _: &[NoteEvent],
    ) {
        for (channel, gain) in [l, r].into_iter().zip(self.0) {
            for sample in channel {
                *sample *= gain;
            }
        }
    }
}

struct Delay3 {
    history: [[f32; 2]; 3],
    at: usize,
}

impl Device for Delay3 {
    fn set_param(&mut self, _: u32, _: f32) {}
    fn reset(&mut self) {
        self.history.fill([0.0; 2]);
        self.at = 0;
    }
    fn latency_frames(&self) -> u32 {
        3
    }
    fn process(
        &mut self,
        l: &mut [f32],
        r: &mut [f32],
        _: Option<(&[f32], &[f32])>,
        _: &[NoteEvent],
    ) {
        for (l, r) in l.iter_mut().zip(r) {
            [*l, *r] = std::mem::replace(&mut self.history[self.at], [*l, *r]);
            self.at = (self.at + 1) % self.history.len();
        }
    }
}

fn fixture(stage: Box<dyn Device>, bypassed: bool, align: bool) -> (PreparedMixer, SourceBuffers) {
    let stage_latency = stage.latency_frames();
    // Keep the declared upper bound distinct from the actual processing delay.
    let declared_latency = stage_latency + u32::from(stage_latency != 0);
    let insert = |id, latency_frames| Insert {
        id,
        latency_frames,
        memory_bytes: 0,
    };
    let mut mixer = Mixer {
        tracks: vec![
            Track {
                id: MASTER,
                output: None,
                inserts: vec![],
            },
            Track {
                id: TRACK,
                output: Some(MASTER),
                inserts: vec![
                    insert(PRE, 0),
                    insert(TARGET.insert, declared_latency),
                    insert(POST, 0),
                ],
            },
            // No audible feeds; this node can still set the detector arrival time.
            Track {
                id: DETECTOR,
                output: Some(MASTER),
                inserts: if align { vec![insert(LATE, 3)] } else { vec![] },
            },
        ],
        sources: vec![Source {
            id: INPUT,
            destination: TRACK,
        }],
        ..Mixer::default()
    };
    let mut bindings = vec![
        PreparedInsert::new(PRE, Box::new(Gain([2.0, -0.5]))),
        PreparedInsert::new(TARGET.insert, stage),
        PreparedInsert::new(POST, Box::new(Gain([-0.25, 2.0]))),
    ];
    if align {
        mixer.sidechains.push(Sidechain {
            from: DETECTOR,
            to: TARGET.insert,
            tap: Tap::PreFader,
        });
        bindings.push(PreparedInsert::new(
            LATE,
            Box::new(Delay3 {
                history: [[0.0; 2]; 3],
                at: 0,
            }),
        ));
    }
    let kernel = PreparedMixer::prepare_compensated_with_bypass(
        compile(&mixer, Budget::default()).unwrap(),
        bindings,
        &[TrackGain {
            track: TRACK,
            left: 0.25,
            right: 0.5,
        }],
        &[InsertBypass {
            insert: TARGET.insert,
            bypassed,
        }],
        PrepareConfig {
            sample_rate: RATE,
            max_frames: BLOCK,
            max_bytes: 1 << 20,
        },
    )
    .unwrap();
    let sources = kernel.source_buffers().unwrap();
    (kernel, sources)
}

fn host() -> HostTransport {
    HostTransport {
        domain: HostDomain::Pattern,
        frame: 0,
        frames: BLOCK as u32,
        sample_rate: RATE,
        bpm: 120.0,
        playing: false,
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

fn peak(samples: &[f32]) -> f32 {
    samples.iter().map(|x| x.abs()).fold(0.0, f32::max)
}

#[test]
fn pair_matches_aligned_stereo_insert_boundaries_and_preserves_pcm_bits() {
    for (attack, bypassed) in [(0.0, false), (10.0, false), (10.0, true)] {
        let shaper = || {
            let mut device = DrumShaper::new(RATE);
            device.set_param(0, attack);
            device
        };
        let mut reference = shaper();
        let (mut kernel, mut sources) = fixture(Box::new(shaper()), bypassed, false);
        let (mut opt_out, _) = fixture(Box::new(shaper()), bypassed, false);
        let mut capture = InsertCapture {
            target: TARGET,
            peaks: None,
        };
        for block in 0..16 {
            let (l, r) = sources.block_mut(0);
            let mut before_l = [0.0; BLOCK];
            let mut before_r = [0.0; BLOCK];
            for i in 0..BLOCK {
                let frame = block * BLOCK + i;
                l[i] = (((frame * 17) % 113) as f32 - 56.0) / 128.0;
                r[i] = (((frame * 3) % 43) as f32 - 21.0) / 128.0;
                before_l[i] = l[i] * 2.0;
                before_r[i] = r[i] * -0.5;
            }
            let (mut wet_l, mut wet_r) = (before_l, before_r);
            reference.process(&mut wet_l, &mut wet_r, None, &[]);
            let (effective_l, effective_r) = if bypassed {
                (before_l, before_r)
            } else {
                (wet_l, wet_r)
            };
            let before = [peak(&before_l), peak(&before_r)];
            let after = [peak(&effective_l), peak(&effective_r)];
            if attack != 0.0 && !bypassed && block == 0 {
                assert_ne!(before, after);
            }

            let (mut out_l, mut out_r) = ([0.0; BLOCK], [0.0; BLOCK]);
            let (mut plain_l, mut plain_r) = ([0.0; BLOCK], [0.0; BLOCK]);
            SAMPLE_READS.set(0);
            opt_out
                .render_pulled(&host(), &sources, &mut plain_l, &mut plain_r)
                .unwrap();
            assert_eq!(SAMPLE_READS.get(), 0, "unleased");
            kernel
                .render_pulled_with_insert(
                    &host(),
                    &sources,
                    &mut out_l,
                    &mut out_r,
                    Some(&mut capture),
                )
                .unwrap();
            assert_eq!(SAMPLE_READS.get(), 4 * BLOCK, "selected slot only");
            let peaks = capture.peaks.take().unwrap();
            assert_eq!(peaks.before, before);
            assert_eq!(peaks.after, after);
            assert_eq!(out_l.map(f32::to_bits), plain_l.map(f32::to_bits));
            assert_eq!(out_r.map(f32::to_bits), plain_r.map(f32::to_bits));
            assert_eq!(out_l, effective_l.map(|x| x * -0.0625));
            assert_eq!(out_r, effective_r);
        }
    }
}

#[test]
fn saturation_meter_pair_aligns_active_output() {
    saturation_meter_pair(false, false);
}

#[test]
fn saturation_meter_pair_aligns_bypassed_output() {
    saturation_meter_pair(true, true);
}

#[test]
fn saturation_meter_pair_aligns_through_adopted_bypass_ramps() {
    saturation_meter_pair(false, true);
    saturation_meter_pair(true, false);
}

fn saturation_meter_pair(initial_bypass: bool, target_bypass: bool) {
    const LATENCY: usize = 49;
    let saturation = || Saturation::new(RATE);
    let mut reference = saturation();
    assert_eq!(reference.latency_frames() as usize, LATENCY);
    let (mut kernel, mut sources) = fixture(Box::new(saturation()), initial_bypass, false);
    let (mut unleased, _) = fixture(Box::new(saturation()), initial_bypass, false);
    let mut capture = InsertCapture {
        target: TARGET,
        peaks: None,
    };

    let mut source_l = [-0.125; 2 * BLOCK];
    let mut source_r = [0.25; 2 * BLOCK];
    // The aligned window's first and last frames carry the peaks, across the seam.
    // Either one-frame shift misses one peak, and undelayed input sees later peaks.
    source_l[BLOCK - LATENCY] = -0.5;
    source_r[2 * BLOCK - LATENCY - 1] = -0.5;
    source_l[2 * BLOCK - 1] = 0.75;
    source_r[2 * BLOCK - 2] = 0.75;
    let input_l = source_l.map(|sample| sample * 2.0);
    let input_r = source_r.map(|sample| sample * -0.5);

    for first in [0, BLOCK] {
        let end = first + BLOCK;
        let (l, r) = sources.block_mut(0);
        l.copy_from_slice(&source_l[first..end]);
        r.copy_from_slice(&source_r[first..end]);
        let mut wet_l: [f32; BLOCK] = input_l[first..end].try_into().unwrap();
        let mut wet_r: [f32; BLOCK] = input_r[first..end].try_into().unwrap();
        reference.process(&mut wet_l, &mut wet_r, None, &[]);

        let transport = HostTransport {
            frame: first as u64,
            ..host()
        };
        let (mut plain_l, mut plain_r) = ([0.0; BLOCK], [0.0; BLOCK]);
        let (mut out_l, mut out_r) = ([0.0; BLOCK], [0.0; BLOCK]);
        SAMPLE_READS.set(0);
        let plain = unleased
            .render_pulled(&transport, &sources, &mut plain_l, &mut plain_r)
            .unwrap();
        assert_eq!(plain.silenced, 0);
        assert_eq!(SAMPLE_READS.get(), 0, "unleased");
        rtsan_standalone::realtime_enter();
        let selected = kernel.render_pulled_with_insert(
            &transport,
            &sources,
            &mut out_l,
            &mut out_r,
            Some(&mut capture),
        );
        rtsan_standalone::realtime_exit();
        assert_eq!(selected.unwrap().silenced, 0);
        assert_eq!(out_l.map(f32::to_bits), plain_l.map(f32::to_bits));
        assert_eq!(out_r.map(f32::to_bits), plain_r.map(f32::to_bits));

        if first == 0 {
            assert!(capture.peaks.is_none(), "partly zero-padded dry history");
            assert_eq!(SAMPLE_READS.get(), 0, "cold history");
            if initial_bypass != target_bypass {
                for previous in [&mut kernel, &mut unleased] {
                    let (mut next, _) = fixture(Box::new(saturation()), target_bypass, false);
                    next.transfer_from(previous, &[POST, TARGET.insert, PRE])
                        .unwrap();
                    *previous = next;
                }
            }
            continue;
        }

        let aligned = (first - LATENCY)..(end - LATENCY);
        let (dry_l, dry_r) = (&input_l[aligned.clone()], &input_r[aligned]);
        let before = [peak(dry_l), peak(dry_r)];
        assert_eq!(before, [1.0, 0.25]);
        assert_eq!(
            [peak(&input_l[first..end]), peak(&input_r[first..end])],
            [1.5, 0.375]
        );
        let peaks = capture
            .peaks
            .take()
            .expect("warmed Saturation must capture a meter pair");
        let after = match (initial_bypass, target_bypass) {
            (false, false) => [peak(&wet_l), peak(&wet_r)],
            (true, true) => before,
            _ => {
                // The first adopted block is inside the 240-frame ramp at 48 kHz.
                for i in 0..BLOCK {
                    let progress = (i + 1) as f64 / 240.0;
                    let weight = if target_bypass {
                        progress
                    } else {
                        1.0 - progress
                    };
                    let dry = f64::from(weight as f32);
                    let wet = 1.0 - dry;
                    wet_l[i] = (f64::from(wet_l[i]) * wet + f64::from(dry_l[i]) * dry) as f32;
                    wet_r[i] = (f64::from(wet_r[i]) * wet + f64::from(dry_r[i]) * dry) as f32;
                }
                [peak(&wet_l), peak(&wet_r)]
            }
        };
        if !initial_bypass || !target_bypass {
            assert_ne!(
                before, after,
                "the active reference must distinguish the two boundaries"
            );
        }
        assert_eq!(peaks.before, before);
        assert_eq!(peaks.after, after);
        assert!(SAMPLE_READS.get() <= 4 * BLOCK, "two stereo peak scans");
    }
}

#[test]
fn saturation_meter_pair_rewarms_after_reset_or_uncarried_install() {
    for reset in [true, false] {
        let saturation = || Box::new(Saturation::new(RATE));
        let (mut kernel, mut sources) = fixture(saturation(), true, false);
        let (l, r) = sources.block_mut(0);
        l.fill(0.25);
        r.fill(-0.25);
        let (mut out_l, mut out_r) = ([0.0; BLOCK], [0.0; BLOCK]);
        let mut capture = InsertCapture {
            target: TARGET,
            peaks: None,
        };
        for (block, warm) in [false, true, false, true].into_iter().enumerate() {
            if block == 2 {
                if reset {
                    kernel.reset();
                } else {
                    let (mut next, _) = fixture(saturation(), true, false);
                    next.transfer_from(&mut kernel, &[]).unwrap();
                    kernel = next;
                }
            }
            SAMPLE_READS.set(0);
            let report = kernel
                .render_pulled_with_insert(
                    &host(),
                    &sources,
                    &mut out_l,
                    &mut out_r,
                    Some(&mut capture),
                )
                .unwrap();
            assert_eq!(report.silenced, 0);
            if warm {
                let peaks = capture.peaks.as_ref().unwrap();
                assert_eq!(peaks.before, [0.5, 0.125]);
                assert_eq!(peaks.after, peaks.before);
            } else {
                assert!(capture.peaks.is_none(), "cold block {block}, reset={reset}");
                assert_eq!(SAMPLE_READS.get(), 0);
            }
        }
    }
}

#[test]
fn saturation_meter_pair_skips_topology_transition_tail() {
    let target = InsertMeterTarget {
        track: MASTER,
        ..TARGET
    };
    let devices = [(target.insert, "saturation"), (LATE, "drum_shaper")];
    let old = RoutedMix {
        mixer: Mixer {
            tracks: vec![Track {
                id: MASTER,
                output: None,
                inserts: devices
                    .iter()
                    .map(|&(id, kind)| describe_builtin_insert(id, kind).unwrap())
                    .collect(),
            }],
            sources: vec![Source {
                id: INPUT,
                destination: MASTER,
            }],
            ..Mixer::default()
        },
        gains: vec![],
        devices: devices
            .iter()
            .map(|&(insert, kind)| InsertDevice {
                insert,
                kind: kind.into(),
                seed: 0,
                params: vec![],
            })
            .collect(),
    };
    let mut new = old.clone();
    new.mixer.tracks[0].inserts.pop();
    new.devices.pop();
    let setup = |mix| MixSetup::Controlled {
        mix,
        controls: MixerControls {
            bypass: vec![InsertBypass {
                insert: target.insert,
                bypassed: true,
            }],
            ..MixerControls::default()
        },
    };
    let (old, new) = (setup(old), setup(new));
    let memory = Default::default();
    let prepare = |mix| {
        live::prepare(mix, RATE, std::iter::empty(), &memory)
            .unwrap()
            .unwrap()
    };
    let mut previous = prepare(&old);
    let mut install = MixInstall {
        generation: 0,
        base: 0,
        revision: 1,
        live: Some(prepare(&new)),
        changes: live::plan(&old, &new, RATE, &memory).unwrap(),
        transition: None,
        installed_at: None,
    };
    install
        .prepare_transition(&old, &new, RATE, &memory, || true)
        .unwrap();
    let mut transition = install.transition.take().unwrap();
    let next = install.live.as_mut().unwrap();
    let (mut out_l, mut out_r) = ([0.0; BLOCK], [0.0; BLOCK]);
    previous
        .kernel
        .render_pulled(&host(), &previous.sources, &mut out_l, &mut out_r)
        .unwrap();
    next.adopt(&mut previous, &install.changes, Some(&mut transition));
    let TransitionKind::RemoveInsert { dry, .. } = &mut transition.kind else {
        panic!("expected a removal ramp")
    };
    let remaining = dry.remaining();
    assert!(remaining > 0, "removal must survive adoption");
    dry.advance(remaining - 1);
    transition.outgoing = Some(previous);
    let (l, r) = next.sources.block_mut(0);
    l.fill(0.25);
    r.fill(-0.125);
    let mut capture = InsertCapture {
        target,
        peaks: None,
    };
    for transitioning in [true, false] {
        assert_eq!(transition.done(), !transitioning);
        SAMPLE_READS.set(0);
        let report = next
            .kernel
            .render_pulled_with_transition(
                &host(),
                &next.sources,
                &mut out_l,
                &mut out_r,
                Some(&mut capture),
                Some(&mut transition),
            )
            .unwrap();
        assert_eq!(report.silenced, 0);
        assert!(
            transition.done(),
            "the first block finished the topology ramp"
        );
        if transitioning {
            assert!(capture.peaks.is_none());
            assert_eq!(SAMPLE_READS.get(), 0);
        } else {
            let peaks = capture.peaks.as_ref().unwrap();
            assert_eq!(peaks.before, [0.25, 0.125]);
            assert_eq!(peaks.after, peaks.before);
        }
    }
}

#[test]
fn stage_alignment_precedes_sampling_and_invalid_targets_never_scan() {
    let (mut kernel, mut sources) = fixture(Box::new(Gain([1.0; 2])), false, true);
    let (l, r) = sources.block_mut(0);
    l[BLOCK - 3] = -0.25;
    r[BLOCK - 1] = 0.125;
    let (mut out_l, mut out_r) = ([0.0; BLOCK], [0.0; BLOCK]);
    let mut render = |host: &HostTransport, capture: &mut InsertCapture| {
        SAMPLE_READS.set(0);
        kernel.render_pulled_with_insert(host, &sources, &mut out_l, &mut out_r, Some(capture))
    };
    let mut capture = InsertCapture {
        target: TARGET,
        peaks: None,
    };
    assert_eq!(render(&host(), &mut capture).unwrap().silenced, 0);
    assert_eq!(SAMPLE_READS.get(), 4 * BLOCK);
    assert_eq!(capture.peaks.as_ref().unwrap().before, [0.0; 2]);

    // The preceding slot has no stage alignment, but the selected slot's detector
    // arrives three frames later. The pair sees the preceding block's delayed tail.
    assert_eq!(render(&host(), &mut capture).unwrap().silenced, 0);
    let peaks = capture.peaks.as_ref().unwrap();
    assert_eq!(peaks.before, [0.5, 0.0625]);
    assert_eq!(peaks.after, peaks.before);

    let mut invalid_host = host();
    invalid_host.sample_rate *= 2.0;
    assert_eq!(
        render(&invalid_host, &mut capture),
        Err(RenderError::SampleRate)
    );
    assert_eq!(SAMPLE_READS.get(), 0);
    assert!(capture.peaks.is_none());

    for target in [
        InsertMeterTarget {
            track: MASTER,
            ..TARGET
        },
        InsertMeterTarget {
            insert: InsertId(99),
            ..TARGET
        },
        // The owned latent slot has no bypass history to supply its dry boundary.
        InsertMeterTarget {
            track: DETECTOR,
            insert: LATE,
        },
    ] {
        capture.target = target;
        assert_eq!(render(&host(), &mut capture).unwrap().silenced, 0);
        assert!(capture.peaks.is_none());
        assert_eq!(SAMPLE_READS.get(), 0, "{target:?}");
    }
}

#[test]
fn hidden_wet_fault_and_selected_node_guard_discard_the_pair() {
    for (stage, bypassed) in [
        (Gain([f32::NAN, 1.0]), true),
        (Gain([f32::INFINITY, 1.0]), false),
    ] {
        let (mut kernel, mut sources) = fixture(Box::new(stage), bypassed, false);
        let (l, r) = sources.block_mut(0);
        l.fill(0.25);
        r.fill(-0.125);
        let (mut out_l, mut out_r) = ([0.0; BLOCK], [0.0; BLOCK]);
        let mut capture = InsertCapture {
            target: TARGET,
            peaks: None,
        };
        let report = kernel
            .render_pulled_with_insert(
                &host(),
                &sources,
                &mut out_l,
                &mut out_r,
                Some(&mut capture),
            )
            .unwrap();
        assert_eq!(report.silenced, 1);
        assert_eq!((out_l, out_r), ([0.0; BLOCK], [0.0; BLOCK]));
        assert!(capture.peaks.is_none());
    }
}

struct Clear;
impl Device for Clear {
    fn set_param(&mut self, _: u32, _: f32) {}
    fn reset(&mut self) {}
    fn process(
        &mut self,
        l: &mut [f32],
        r: &mut [f32],
        _: Option<(&[f32], &[f32])>,
        _: &[NoteEvent],
    ) {
        l.fill(0.0);
        r.fill(0.0);
    }
}

#[test]
fn nonfinite_samples_at_either_boundary_discard_the_pair_even_if_a_slot_clears_them() {
    for on_input in [true, false] {
        let stage: Box<dyn Device> = if on_input {
            Box::new(Clear)
        } else {
            Box::new(Gain([f32::NAN, 1.0]))
        };
        let (mut kernel, mut sources) = fixture(stage, false, false);
        let (l, r) = sources.block_mut(0);
        l.fill(0.25);
        r.fill(-0.125);
        if on_input {
            l[0] = f32::NAN;
        } else {
            let post = find(&kernel.keys, POST).unwrap();
            kernel.inserts[post].device = Box::new(Clear);
        }
        let (mut out_l, mut out_r) = ([0.0; BLOCK], [0.0; BLOCK]);
        let mut capture = InsertCapture {
            target: TARGET,
            peaks: None,
        };
        let report = kernel
            .render_pulled_with_insert(
                &host(),
                &sources,
                &mut out_l,
                &mut out_r,
                Some(&mut capture),
            )
            .unwrap();
        assert_eq!(report.silenced, 0, "existing final node guard");
        assert_eq!((out_l, out_r), ([0.0; BLOCK], [0.0; BLOCK]));
        assert!(capture.peaks.is_none());
    }
}
