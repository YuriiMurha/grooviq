use grooviq_engine::mixer::*;
use grooviq_engine::{
    BLOCK, Command, EngineConfig, EngineState, MixerRenderMode, engine_with,
    try_engine_with_mixer_mode,
};

const PROGRAM: MixerTrackId = MixerTrackId(1);
const OLD: MixerTrackId = MixerTrackId(2);
const NEW: MixerTrackId = MixerTrackId(3);

fn mix(to: MixerTrackId, compensated: bool) -> MixSetup {
    let tracks = [
        (MASTER, None),
        (PROGRAM, Some(to)),
        (OLD, Some(MASTER)),
        (NEW, Some(MASTER)),
        (MixerTrackId(4), Some(MASTER)),
    ];
    let insert = InsertId(10);
    let mut tracks: Vec<_> = tracks
        .into_iter()
        .map(|(id, output)| Track {
            id,
            output,
            inserts: vec![],
        })
        .collect();
    let mut devices = Vec::new();
    if compensated {
        tracks[2]
            .inserts
            .push(describe_builtin_insert(insert, "limiter").unwrap());
        devices.push(InsertDevice {
            insert,
            kind: "limiter".into(),
            seed: 0,
            params: vec![],
        });
    }
    MixSetup::Routed(RoutedMix {
        mixer: Mixer {
            tracks,
            sources: vec![
                Source {
                    id: SourceId::System(SystemSource::Tone),
                    destination: PROGRAM,
                },
                Source {
                    id: SourceId::System(SystemSource::Synth),
                    destination: MixerTrackId(4),
                },
            ],
            ..Mixer::default()
        },
        gains: vec![TrackGain {
            track: NEW,
            left: 0.4,
            right: 0.7,
        }],
        devices,
    })
}

#[cfg(feature = "test-hooks")]
mod witness {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    static BEFORE_CHUNK: AtomicUsize = AtomicUsize::new(0);
    static CLAIMS: AtomicUsize = AtomicUsize::new(0);

    pub fn claims() -> usize {
        CLAIMS.load(Ordering::Acquire)
    }

    pub fn before_chunk() {
        BEFORE_CHUNK.store(claims(), Ordering::Release);
    }

    pub fn job(job: usize, slot: usize) {
        if slot != 0 {
            CLAIMS.fetch_add(1, Ordering::Release);
        } else if job == 0 {
            let before = BEFORE_CHUNK.load(Ordering::Acquire);
            let start = Instant::now();
            while claims() == before {
                assert!(
                    start.elapsed() < Duration::from_secs(5),
                    "worker rendezvous"
                );
                std::hint::spin_loop();
            }
        }
    }
}

#[test]
fn live_pool_matches_serial_across_partitions_and_reroutes() {
    for rate in [44_100.0, 48_000.0, 96_000.0] {
        for compensated in [false, true] {
            let config = EngineConfig { sample_rate: rate };
            let state = EngineState {
                mix: mix(OLD, compensated),
                ..EngineState::default()
            };
            let (mut serial, mut a) = engine_with(config, state.clone());
            #[cfg(not(feature = "test-hooks"))]
            let (mut pool, mut b) =
                try_engine_with_mixer_mode(config, state, MixerRenderMode::Pool).unwrap();
            #[cfg(feature = "test-hooks")]
            let (mut pool, mut b) = grooviq_engine::try_engine_with_mixer_pool_for_test(
                config,
                state,
                None,
                witness::job,
            )
            .unwrap();
            let tone = Command::TestTone {
                on: true,
                hz: 340.0,
                gain_db: -12.0,
            };
            serial.send(tone).unwrap();
            pool.send(tone).unwrap();
            for edit in [
                None,
                Some(mix(NEW, compensated)),
                Some(MixSetup::LegacyDirect),
                Some(mix(OLD, compensated)),
            ] {
                #[cfg(feature = "test-hooks")]
                let (claims_before, routed) = (
                    witness::claims(),
                    !matches!(&edit, Some(MixSetup::LegacyDirect)),
                );
                if let Some(edit) = edit {
                    serial.set_mix(edit.clone()).unwrap();
                    pool.set_mix(edit).unwrap();
                }
                let mut expected = [0.0f32; BLOCK * 56];
                let mut actual = [0.0f32; BLOCK * 56];
                a.process(&mut expected, 2);
                for chunk in actual.chunks_mut(46) {
                    #[cfg(feature = "test-hooks")]
                    witness::before_chunk();
                    b.process(chunk, 2);
                }
                #[cfg(feature = "test-hooks")]
                assert_eq!(witness::claims() > claims_before, routed);
                assert!(expected.iter().any(|&sample| sample != 0.0));
                assert!(
                    actual
                        .iter()
                        .zip(expected)
                        .all(|(&x, y)| x.to_bits() == y.to_bits())
                );
                assert_eq!(pool.live().faults, 0);
                assert!(pool.check_health().is_empty());
                let _ = serial.check_health();
            }
        }
    }
}

#[test]
fn live_pool_reconfigures_with_queued_mixer_and_transport_edits() {
    let config = EngineConfig {
        sample_rate: 48_000.0,
    };
    let next_rate = EngineConfig {
        sample_rate: 44_100.0,
    };
    let state = EngineState {
        mix: mix(OLD, true),
        ..EngineState::default()
    };
    let (mut serial, mut a) = engine_with(config, state.clone());
    let (mut pool, mut b) =
        try_engine_with_mixer_mode(config, state, MixerRenderMode::Pool).unwrap();
    let mut expected = [0.0f32; BLOCK * 20];
    let mut actual = [0.0f32; BLOCK * 20];
    for (controller, processor) in [(&mut serial, &mut a), (&mut pool, &mut b)] {
        controller
            .send(Command::TestTone {
                on: true,
                hz: 340.0,
                gain_db: -12.0,
            })
            .unwrap();
        processor.process(&mut expected, 2);
        controller.set_mix(mix(NEW, true)).unwrap();
        controller.send(Command::SetTempo { bpm: 115.0 }).unwrap();
        controller.send(Command::Play).unwrap();
        assert!(controller.reconfigure(processor, next_rate));
    }
    a.process(&mut expected, 2);
    b.process(&mut actual, 2);
    assert!(expected.iter().any(|&sample| sample != 0.0));
    assert!(
        expected
            .iter()
            .zip(actual)
            .all(|(&x, y)| x.to_bits() == y.to_bits())
    );
    assert_eq!(serial.live().frames, pool.live().frames);
}
