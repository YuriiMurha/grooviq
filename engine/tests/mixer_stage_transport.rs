//! A compensated insert follows the clock of the samples at its input.

use grooviq_dsp::{
    Device, HostDomain, HostTransport, MAX_BLOCK, half_time::HalfTime, saturation::Saturation,
};
use grooviq_engine::mixer::*;
use std::ops::Range;

const RATE: f32 = 48_000.0;
const BPM: f32 = 120.0;
const ANCHOR: u64 = 1_000;
const START: usize = 128;
const EDGE: usize = 24_000 - START;
const TOTAL: usize = EDGE + 2_304;
const SAT_LATENCY: u32 = 49;
const STRIP: MixerTrackId = MixerTrackId(1);
const BUS: MixerTrackId = MixerTrackId(2);
const SAT: InsertId = InsertId(10);
const HALF: InsertId = InsertId(20);
const PRIMARY: SourceId = SourceId::Channel(1);
const DIRECT: SourceId = SourceId::Channel(2);

type Stereo = [Vec<f32>; 2];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Route {
    Zero,
    Serial,
    Routed,
    Detector,
}

fn mixer(route: Route) -> Mixer {
    let track = |id, output, inserts| Track {
        id,
        output,
        inserts,
    };
    let insert = |id, latency_frames| Insert {
        id,
        latency_frames,
        memory_bytes: 0,
    };
    let mut tracks = vec![track(MASTER, None, vec![])];
    let mut sources = vec![Source {
        id: PRIMARY,
        destination: STRIP,
    }];
    let mut sidechains = Vec::new();
    let sat = insert(SAT, SAT_LATENCY);
    let half = insert(HALF, 0);
    match route {
        Route::Zero => tracks.push(track(STRIP, Some(MASTER), vec![half])),
        Route::Serial => tracks.push(track(STRIP, Some(MASTER), vec![sat, half])),
        Route::Routed => {
            tracks.push(track(STRIP, Some(BUS), vec![sat]));
            tracks.push(track(BUS, Some(MASTER), vec![half]));
            sources.push(Source {
                id: DIRECT,
                destination: BUS,
            });
        }
        Route::Detector => {
            tracks.push(track(STRIP, Some(MASTER), vec![half]));
            tracks.push(track(BUS, Some(MASTER), vec![sat]));
            sources.push(Source {
                id: DIRECT,
                destination: BUS,
            });
            sidechains.push(Sidechain {
                from: BUS,
                to: HALF,
                tap: Tap::PreFader,
            });
        }
    }
    Mixer {
        tracks,
        sources,
        sidechains,
        ..Mixer::default()
    }
}

fn half_time(mix: f32) -> HalfTime {
    let mut effect = HalfTime::new(RATE);
    for (param, value) in [(0, 0.0), (1, 0.0), (2, 0.0), (3, mix)] {
        effect.set_param(param, value);
    }
    effect
}

fn saturation() -> Saturation {
    Saturation::new(RATE)
}

fn prepared(route: Route, mix: f32, arrival: usize) -> PreparedMixer {
    let compiled = compile(
        &mixer(route),
        Budget {
            block_frames: MAX_BLOCK as u32,
            ..Budget::default()
        },
    )
    .unwrap();
    let mut bindings = vec![PreparedInsert::new(HALF, Box::new(half_time(mix)))];
    if route != Route::Zero {
        bindings.push(PreparedInsert::new(SAT, Box::new(saturation())));
    }
    let actual: Vec<_> = bindings
        .iter()
        .map(|binding| ActualLatency {
            insert: binding.id,
            frames: binding.device.latency_frames(),
        })
        .collect();
    let plan = plan_latency(
        &compiled,
        &actual,
        PdcBudget {
            descriptors: 128,
            ring_samples: 1024,
            memory_bytes: 64 << 10,
        },
    )
    .unwrap();
    let target = if route == Route::Routed { BUS } else { STRIP };
    let track = plan.tracks.iter().find(|t| t.track == target).unwrap();
    let prior = if route == Route::Serial {
        u64::from(actual.iter().find(|i| i.insert == SAT).unwrap().frames)
    } else {
        0
    };
    let delay = |point| plan.delays.iter().find(|d| d.at == point).unwrap().frames;
    let half_delay = delay(PdcPoint::Stage {
        track: target,
        insert: HALF,
    });
    assert_eq!(
        half_delay,
        if route == Route::Detector {
            arrival as u64
        } else {
            0
        }
    );
    assert_eq!(track.gather + prior + half_delay, arrival as u64);
    if route == Route::Routed {
        assert_eq!(
            delay(PdcPoint::Audible {
                track: BUS,
                input: InputId::Source(DIRECT),
            }),
            arrival as u64,
        );
        assert_eq!(
            delay(PdcPoint::Audible {
                track: BUS,
                input: InputId::Main(STRIP),
            }),
            0,
        );
    }
    let muted_detector = [TrackGain {
        track: BUS,
        left: 0.0,
        right: 0.0,
    }];
    let gains = if route == Route::Detector {
        &muted_detector[..]
    } else {
        &[]
    };
    let kernel = PreparedMixer::prepare_compensated(
        compiled,
        bindings,
        gains,
        PrepareConfig {
            sample_rate: RATE,
            max_frames: MAX_BLOCK,
            max_bytes: 64 << 20,
        },
    )
    .unwrap();
    assert_eq!(kernel.master_latency_frames(), Some(arrival as u64));
    kernel
}

fn epoch() -> HostTransport {
    HostTransport {
        domain: HostDomain::Song,
        frame: ANCHOR,
        frames: (START + TOTAL) as u32,
        sample_rate: RATE,
        bpm: BPM,
        playing: true,
        anchor_frame: ANCHOR,
        anchor_tick: 0.0,
        shift: 0,
        loop_start: 0,
        loop_end: 0,
        stream_generation: 1,
        discontinuity: 1,
        changed: true,
    }
}

fn spans(partition: &[usize], arrival: usize, seek: bool) -> Vec<(Range<usize>, HostTransport)> {
    let epoch = epoch();
    let boundary = ANCHOR + (START + EDGE) as u64;
    let later = HostTransport {
        frame: boundary,
        frames: (TOTAL - EDGE) as u32,
        bpm: 96.0,
        anchor_frame: boundary,
        anchor_tick: 1_140.0,
        loop_start: 960,
        loop_end: 1_200,
        discontinuity: epoch.discontinuity + 1,
        ..epoch
    };
    let mut result = Vec::new();
    let mut start = 0;
    for &len in partition.iter().cycle() {
        let end = (start + len).min(TOTAL);
        let mut offset = start.max(arrival);
        while offset < end {
            let source = offset - arrival;
            let (clock, clock_offset, span_end) = if !seek {
                (epoch, START + source, end)
            } else if source < EDGE {
                (epoch, START + source, end.min(EDGE + arrival))
            } else {
                (later, source - EDGE, end)
            };
            let host = clock
                .span(clock_offset as u32, (span_end - offset) as u32)
                .unwrap();
            result.push((offset..span_end, host));
            offset = span_end;
        }
        if end == TOTAL {
            break;
        }
        start = end;
    }
    result
}

fn signal(seed: u32) -> Stereo {
    std::array::from_fn(|ch| {
        (0..TOTAL)
            .map(|i| {
                let bits = (i as u32).wrapping_mul(0x9e37_79b9) ^ seed.rotate_left(11 * ch as u32);
                let noise = (bits >> 9) as f32 * (1.0 / (1 << 23) as f32) - 0.5;
                let marker = if (EDGE..EDGE + 97).contains(&i) {
                    if ch == 0 { 0.31 } else { -0.23 }
                } else {
                    0.0
                };
                noise * 0.35 + marker
            })
            .collect()
    })
}

fn render(
    mut kernel: PreparedMixer,
    primary: &Stereo,
    direct: &Stereo,
    spans: &[(Range<usize>, HostTransport)],
) -> Stereo {
    let mut out = [vec![0.0; TOTAL], vec![0.0; TOTAL]];
    let [left, right] = &mut out;
    for (range, host) in spans {
        let blocks = [(PRIMARY, primary), (DIRECT, direct)].map(|(id, pcm)| SourceBlock {
            id,
            left: &pcm[0][range.clone()],
            right: &pcm[1][range.clone()],
        });
        let count = kernel.source_order().len();
        assert_eq!(
            kernel
                .render(
                    host,
                    &blocks[..count],
                    &mut left[range.clone()],
                    &mut right[range.clone()]
                )
                .unwrap(),
            RenderReport {
                frames: host.frames,
                silenced: 0,
            }
        );
    }
    out
}

fn process(
    mut device: impl Device,
    mut pcm: Stereo,
    spans: &[(Range<usize>, HostTransport)],
) -> Stereo {
    let [left, right] = &mut pcm;
    for (range, host) in spans {
        device.set_transport(host);
        device.set_tempo(host.bpm);
        device.process(
            &mut left[range.clone()],
            &mut right[range.clone()],
            None,
            &[],
        );
    }
    pcm
}

fn at(pcm: &Stereo, i: usize) -> [f32; 2] {
    [pcm[0][i], pcm[1][i]]
}

fn first_difference(a: &Stereo, b: &Stereo, mut range: Range<usize>) -> Option<u64> {
    range
        .find(|&i| at(a, i).map(f32::to_bits) != at(b, i).map(f32::to_bits))
        .map(|i| ANCHOR + (START + i) as u64)
}

#[test]
fn half_time_retriggers_when_compensated_audio_reaches_the_grid() {
    check_retrigger(false);
}

#[test]
fn half_time_keeps_the_old_clock_until_delayed_seek_audio_arrives() {
    check_retrigger(true);
}

fn check_retrigger(seek: bool) {
    let actual = saturation().latency_frames();
    assert_eq!(actual, SAT_LATENCY);
    let actual = actual as usize;
    let primary = signal(0xdac6_3af1);
    let direct = signal(0x9f4e_12ba);
    let mut fixed = None;
    let mut mismatches = Vec::new();
    for partition in [&[64][..], &[7, 113, 1, 64, 3, 127, 30][..]] {
        let source = spans(partition, 0, seek);
        let earlier = spans(partition, actual, seek);
        let wet_sat = process(saturation(), primary.clone(), &source);
        let mut routed = wet_sat.clone();
        for (sum, direct) in routed.iter_mut().zip(&direct) {
            for (sum, direct) in sum[actual..].iter_mut().zip(direct) {
                *sum += *direct;
            }
        }
        let mut detector_aligned = [vec![0.0; TOTAL], vec![0.0; TOTAL]];
        for (delayed, input) in detector_aligned.iter_mut().zip(&primary) {
            delayed[actual..].copy_from_slice(&input[..TOTAL - actual]);
        }
        for (route, input, arrival, audio_clock) in [
            (Route::Zero, &primary, 0, &source),
            (Route::Serial, &wet_sat, actual, &earlier),
            (Route::Routed, &routed, actual, &earlier),
            (Route::Detector, &detector_aligned, actual, &earlier),
        ] {
            // Dry Half-time exposes the actual compensated stage PCM at unity master gain.
            let stage = render(prepared(route, 0.0, arrival), &primary, &direct, &source);
            assert_eq!(
                first_difference(&stage, input, 0..TOTAL),
                None,
                "{route:?} stage input"
            );
            let output = render(prepared(route, 1.0, arrival), &primary, &direct, &source);
            let audio_ref = process(half_time(1.0), stage.clone(), audio_clock);
            assert_eq!(
                at(&audio_ref, EDGE + arrival),
                at(&stage, EDGE + arrival),
                "{route:?} independently predicted recapture at {}",
                25_000 + arrival,
            );
            if seek {
                // 60 ticks at 96 BPM and 48 kHz is exactly 1,875 frames.
                let wrap = EDGE + arrival + 1_875;
                assert_eq!(
                    at(&audio_ref, wrap),
                    at(&stage, wrap),
                    "{route:?} loop wrap"
                );
            }
            let compare_from = if arrival == 0 { 0 } else { EDGE };
            if let Some(frame) = first_difference(&output, &audio_ref, compare_from..TOTAL) {
                mismatches.push((route, partition, frame, 25_000 + arrival));
            }
            let outputs = fixed.get_or_insert_with(Vec::new);
            if let Some((_, baseline)) = outputs.iter().find(|(saved, _)| *saved == route) {
                assert_eq!(first_difference(&output, baseline, 0..TOTAL), None);
            } else {
                outputs.push((route, output));
            }
        }
    }
    assert!(
        mismatches.is_empty(),
        "(route, partition, first differing frame, expected capture frame): {mismatches:?}"
    );
}
