//! Single-threaded built-in stand-in for plug-in capacity, including the live mixer.
use grooviq_engine::mixer::{
    InsertDevice, InsertId, MASTER, MixSetup, Mixer, MixerTrackId, RoutedMix, Source, SourceId,
    Track, describe_builtin_insert,
};
use grooviq_engine::{ChannelId, ChannelSetup, Command, EngineState, MAX_CHANNELS, SeqNote};
use grooviq_golden::{
    SAMPLE_RATE,
    perf::{PerfScene, hash, measure},
};

const BLOCK: usize = 64;
const BLOCKS: usize = 128;
const FRAMES: usize = BLOCK * BLOCKS;
const RUNS: usize = 7;

fn scene(pairs: usize) -> PerfScene {
    let mut state = EngineState::default();
    let mut mixer = Mixer::default();
    mixer.tracks.push(Track {
        id: MASTER,
        output: None,
        inserts: vec![],
    });
    let mut devices = Vec::new();
    for n in 1..=pairs {
        let channel = ChannelId(n as u32);
        state
            .channels
            .push(ChannelSetup::synth(channel, vec![], Default::default()));
        for key in 48..64 {
            state.pattern.notes.push(SeqNote {
                channel,
                key,
                tick: 0,
                length: state.pattern.length,
                velocity: 0.8,
                slide: false,
            });
        }
        let id = MixerTrackId(n as u64);
        let insert = InsertId(n as u64);
        mixer.sources.push(Source {
            id: SourceId::Channel(n as u64),
            destination: id,
        });
        mixer.tracks.push(Track {
            id,
            output: Some(MASTER),
            inserts: vec![describe_builtin_insert(insert, "saturation").unwrap()],
        });
        devices.push(InsertDevice {
            insert,
            kind: "saturation".into(),
            seed: 0,
            params: vec![],
        });
    }
    state.mix = MixSetup::Routed(RoutedMix {
        mixer,
        devices,
        gains: vec![],
    });
    PerfScene {
        name: "capacity",
        state,
        start: vec![Command::Play],
    }
}

pub fn run() {
    if cfg!(debug_assertions) {
        panic!("use an optimized bench build");
    }
    let deadline = BLOCK as f64 * 1e9 / f64::from(SAMPLE_RATE);
    println!(
        "{RUNS} offline sweeps at {SAMPLE_RATE} Hz, {BLOCK} frames ({deadline:.3} ns deadline)"
    );
    println!(
        "Per pair: one Init synth holding 16 notes into one Saturation insert. One warm render then {BLOCKS} timed process calls including note-on. All wall misses count."
    );
    let silence = hash(&[0.0; FRAMES * 2]);
    let mut results = [0; RUNS];
    for (i, passed) in results.iter_mut().enumerate() {
        let mut previous = silence;
        for pairs in 1..=MAX_CHANNELS {
            let m = measure(&scene(pairs), BLOCK, FRAMES, 1).unwrap();
            assert_ne!(m.hash, silence, "silent workload");
            assert_ne!(m.hash, previous, "adding a pair did not change the output");
            previous = m.hash;
            let peak = m.block_ns.iter().max().unwrap();
            if let Some(miss) = m.block_ns.iter().position(|&ns| ns as f64 > deadline) {
                println!(
                    "Run {}: {passed} pairs passed, {pairs} pairs missed at block {} ({} ns, peak {peak} ns)",
                    i + 1,
                    miss + 1,
                    m.block_ns[miss]
                );
                break;
            }
            *passed = pairs;
        }
        assert!(*passed < MAX_CHANNELS, "channel cap reached without a miss");
    }
    results.sort_unstable();
    println!(
        "Pairs before first miss: median {}, range {}..{}",
        results[RUNS / 2],
        results[0],
        results[RUNS - 1]
    );
}
