//! Advisory serial engine sweep. No device, priority promotion or wall-clock pacing.
use std::time::Instant;

use grooviq_dsp::{saturation, synth};
use grooviq_engine::mixer::{
    InsertDevice, InsertId, MASTER, MixSetup, Mixer, MixerTrackId, RoutedMix, Source, SourceId,
    Track, describe_builtin_insert,
};
use grooviq_engine::{
    ChannelId, ChannelMix, ChannelSetup, Command, EngineConfig, EngineState, NoteId, engine_with,
};
use grooviq_golden::SAMPLE_RATE;

const BLOCK: usize = 64;
const SAMPLES: usize = 500;
const DEADLINE_NS: u64 = BLOCK as u64 * 1_000_000_000 / SAMPLE_RATE as u64;

fn state(count: u32) -> EngineState {
    let mut params: Vec<_> = synth::SPEC.iter().map(|p| p.2).collect();
    for (index, value) in synth::preset("Dark Pad").unwrap() {
        params[index as usize] = value;
    }
    let mut mixer = Mixer {
        tracks: vec![Track {
            id: MASTER,
            output: None,
            inserts: vec![],
        }],
        ..Mixer::default()
    };
    let mut devices = Vec::new();
    let mut channels = Vec::new();
    for i in 1..=count {
        let id = u64::from(i);
        channels.push(ChannelSetup::synth(
            ChannelId(i),
            params.clone(),
            ChannelMix::default(),
        ));
        mixer.sources.push(Source {
            id: SourceId::Channel(id),
            destination: MixerTrackId(id),
        });
        mixer.tracks.push(Track {
            id: MixerTrackId(id),
            output: Some(MASTER),
            inserts: vec![describe_builtin_insert(InsertId(id), "saturation").unwrap()],
        });
        devices.push(InsertDevice {
            insert: InsertId(id),
            kind: "saturation".into(),
            seed: id,
            params: saturation::preset("Amber filament")
                .unwrap()
                .into_iter()
                .map(|(_, v)| v)
                .collect(),
        });
    }
    EngineState {
        channels,
        mix: MixSetup::Routed(RoutedMix {
            mixer,
            gains: vec![],
            devices,
        }),
        ..EngineState::default()
    }
}

pub fn sweep() {
    if cfg!(debug_assertions) {
        panic!("use an optimized bench");
    }
    println!(
        "Serial Dark Pad (16 held notes) + Amber filament per pair, {SAMPLE_RATE} Hz, {BLOCK} frames, {SAMPLES} timed blocks after 750 warm blocks, deadline {DEADLINE_NS} ns"
    );
    for run in 1..=5 {
        for pairs in 1..=48 {
            let config = EngineConfig {
                sample_rate: SAMPLE_RATE as f32,
            };
            let (mut controller, mut processor) = engine_with(config, state(pairs));
            for channel in 1..=pairs {
                for key in 48..64 {
                    controller
                        .send(Command::ChannelNote {
                            channel: ChannelId(channel),
                            key,
                            velocity: 0.6,
                            on: true,
                            id: NoteId(u64::from(channel) * 128 + u64::from(key)),
                        })
                        .unwrap();
                }
            }
            let mut out = [0.0; BLOCK * 2];
            for _ in 0..750 {
                processor.process(&mut out, 2);
            }
            let mut times = [0u64; SAMPLES];
            for ns in &mut times {
                let start = Instant::now();
                processor.process(&mut out, 2);
                *ns = start.elapsed().as_nanos() as u64;
                assert!(out.iter().all(|v| v.is_finite()) && out.iter().any(|v| *v != 0.0));
            }
            assert!(controller.check_health().is_empty());
            let misses = times.iter().filter(|&&ns| ns > DEADLINE_NS).count();
            println!("run={run} pairs={pairs} misses={misses} block_ns={times:?}");
            if misses >= SAMPLES / 2 {
                break;
            }
        }
    }
}
