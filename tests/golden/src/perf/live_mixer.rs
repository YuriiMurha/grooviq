//! Routed `beat_16ch` for the live callback diagnostic. No reference WAV is generated.

use grooviq_engine::mixer::{
    ActualLatency, Budget, InputId, InsertDevice, InsertId, MASTER, MixSetup, Mixer, MixerTrackId,
    PdcBudget, PdcPoint, RoutedMix, Send, SendId, Source, SourceId, SystemSource, Tap, Track,
    TrackGain, compile, describe_builtin_insert, plan_latency,
};

use super::{PerfScene, perf_scenes};
use crate::SAMPLE_RATE;

const DRUMS_A: MixerTrackId = MixerTrackId(1);
const DRUMS_B: MixerTrackId = MixerTrackId(2);
const PAD: MixerTrackId = MixerTrackId(3);
const RETURN: MixerTrackId = MixerTrackId(4);
const POST_SEND: SendId = SendId(2);

pub const NAME: &str = "live_routed_beat_16ch";
pub const WITNESS_NAME: &str = "live_routed_beat_16ch_worker_witness";
pub const WITNESS_REVERBS: usize = 64;

pub struct Reference {
    pub scene: PerfScene,
    pub levels: Vec<Vec<u64>>,
    pub master_latency_frames: u64,
    pub return_post_send_delay_frames: u64,
}

pub fn reference(worker_witness: bool) -> Reference {
    let mut scene = perf_scenes()
        .into_iter()
        .find(|scene| scene.name == "beat_16ch")
        .expect("the live reference uses beat_16ch");
    assert_eq!(scene.state.channels.len(), 16);
    scene.name = if worker_witness { WITNESS_NAME } else { NAME };

    let mut devices = Vec::new();
    let mut latencies = Vec::new();
    let mut track = |id, kinds: &[&str]| Track {
        id,
        output: (id != MASTER).then_some(MASTER),
        inserts: kinds
            .iter()
            .map(|&kind| {
                let insert = InsertId(devices.len() as u64 + 1);
                let seed = insert.0;
                let params: Vec<_> = grooviq_dsp::param_spec(kind)
                    .unwrap()
                    .iter()
                    .map(|&(_, _, default)| default)
                    .collect();
                let device = grooviq_dsp::create_insert(kind, SAMPLE_RATE as f32, seed, &params)
                    .expect("reference inserts run at 48 kHz");
                latencies.push(ActualLatency {
                    insert,
                    frames: device.latency_frames(),
                });
                devices.push(InsertDevice {
                    insert,
                    kind: kind.into(),
                    seed,
                    params,
                });
                describe_builtin_insert(insert, kind).unwrap()
            })
            .collect(),
    };

    // The first level has three independent destinations with inserts. The first
    // eight samplers feed A, the other eight feed B; the held legacy synth feeds Pad.
    // A also feeds the delay return pre-fader and B feeds it post-fader. The
    // limiter on A forces real compensation at the return and master gathers.
    let mut callback_inserts = vec!["drum_shaper", "limiter"];
    if worker_witness {
        // The first job stays on the callback. Give each offered sibling time
        // to claim while keeping the worker jobs and dependency levels small.
        callback_inserts.extend(["algorithmic_reverb"; WITNESS_REVERBS]);
    }
    let mixer = Mixer {
        tracks: vec![
            track(DRUMS_A, &callback_inserts),
            track(DRUMS_B, &["saturation"]),
            track(PAD, &["algorithmic_reverb"]),
            track(RETURN, &["delay"]),
            track(MASTER, &[]),
        ],
        sources: scene
            .state
            .channels
            .iter()
            .enumerate()
            .map(|(index, channel)| Source {
                id: SourceId::Channel(u64::from(channel.id.0)),
                destination: if index < 8 { DRUMS_A } else { DRUMS_B },
            })
            .chain([Source {
                id: SourceId::System(SystemSource::Synth),
                destination: PAD,
            }])
            .collect(),
        sends: vec![
            Send {
                id: SendId(1),
                from: DRUMS_A,
                to: RETURN,
                tap: Tap::PreFader,
                gain: 0.125,
            },
            Send {
                id: POST_SEND,
                from: DRUMS_B,
                to: RETURN,
                tap: Tap::PostFader,
                gain: 0.25,
            },
        ],
        sidechains: vec![],
    };
    let compiled = compile(&mixer, Budget::default()).expect("reference mixer compiles");
    assert_eq!(
        compiled.levels,
        [vec![DRUMS_A, DRUMS_B, PAD], vec![RETURN], vec![MASTER]]
    );
    let pdc = plan_latency(
        &compiled,
        &latencies,
        PdcBudget {
            descriptors: 256,
            ring_samples: 32_768,
            memory_bytes: 262_144,
        },
    )
    .expect("reference mixer compensation is bounded");
    let post_send_delay = pdc
        .delays
        .iter()
        .find(|delay| {
            delay.at
                == PdcPoint::Audible {
                    track: RETURN,
                    input: InputId::Send(POST_SEND),
                }
        })
        .expect("post-fader send joins the return");
    assert!(post_send_delay.frames > 0);

    scene.state.mix = MixSetup::Routed(RoutedMix {
        mixer,
        devices,
        gains: [(DRUMS_A, 0.75), (DRUMS_B, 0.75), (MASTER, 0.25)]
            .map(|(track, gain)| TrackGain {
                track,
                left: gain,
                right: gain,
            })
            .to_vec(),
    });
    Reference {
        scene,
        levels: compiled
            .levels
            .into_iter()
            .map(|level| level.into_iter().map(|track| track.0).collect())
            .collect(),
        master_latency_frames: pdc.master_frames,
        return_post_send_delay_frames: post_send_delay.frames,
    }
}
