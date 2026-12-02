use grooviq_engine::mixer::*;
use grooviq_engine::{BLOCK, Command, EngineConfig, EngineState, engine_with};
#[cfg(not(feature = "test-hooks"))]
use grooviq_engine::{MixerRenderMode, try_engine_with_mixer_mode};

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
    use std::fmt;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    pub const RENDEZVOUS_TIMEOUT: Duration = Duration::from_secs(5);

    pub struct Witness {
        before_chunk: AtomicUsize,
        claims: AtomicUsize,
        settled: AtomicUsize,
    }

    impl Witness {
        pub const fn new() -> Self {
            Self {
                before_chunk: AtomicUsize::new(0),
                claims: AtomicUsize::new(0),
                settled: AtomicUsize::new(0),
            }
        }

        pub fn claims(&self) -> usize {
            self.claims.load(Ordering::Acquire)
        }

        pub fn poll(&self, poll: &mut dyn FnMut() -> bool) -> bool {
            let worked = poll();
            if worked {
                // A successful poll returns after publishing IDLE, which can lag
                // the job result the callback collected in the previous block.
                self.settled.store(self.claims(), Ordering::Release);
            }
            worked
        }

        pub fn before_chunk(&self, case: fmt::Arguments<'_>, timeout: Duration) {
            let entry = self.claims();
            let start = Instant::now();
            while self.settled.load(Ordering::Acquire) < entry {
                assert!(
                    start.elapsed() < timeout,
                    "worker readiness before {case}: previous entry {entry} has not settled"
                );
                std::thread::yield_now();
            }
            self.before_chunk.store(entry, Ordering::Release);
        }

        pub fn job(&self, job: usize, slot: usize) {
            if slot != 0 {
                self.claims.fetch_add(1, Ordering::Release);
            } else if job == 0 {
                let before = self.before_chunk.load(Ordering::Acquire);
                let start = Instant::now();
                while self.claims() == before {
                    assert!(
                        start.elapsed() < RENDEZVOUS_TIMEOUT,
                        "worker rendezvous: no new entry after the mailbox settled entry {before}"
                    );
                    std::hint::spin_loop();
                }
            }
        }
    }

    #[test]
    #[should_panic(
        expected = "worker readiness before forced busy block: previous entry 1 has not settled"
    )]
    fn rendezvous_checks_previous_worker_settlement_before_callback() {
        let witness = Witness::new();
        witness.job(1, 1);
        witness.before_chunk(format_args!("forced busy block"), Duration::ZERO);
    }
}

#[test]
fn live_pool_matches_serial_across_partitions_and_reroutes() {
    #[cfg(feature = "test-hooks")]
    static WITNESS: witness::Witness = witness::Witness::new();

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
                Some(|poll| WITNESS.poll(poll)),
                |job, slot| WITNESS.job(job, slot),
            )
            .unwrap();
            let tone = Command::TestTone {
                on: true,
                hz: 340.0,
                gain_db: -12.0,
            };
            serial.send(tone).unwrap();
            pool.send(tone).unwrap();
            for (edit_index, edit) in [
                None,
                Some(mix(NEW, compensated)),
                Some(MixSetup::LegacyDirect),
                Some(mix(OLD, compensated)),
            ]
            .into_iter()
            .enumerate()
            {
                #[cfg(feature = "test-hooks")]
                let (claims_before, routed) = (
                    WITNESS.claims(),
                    !matches!(&edit, Some(MixSetup::LegacyDirect)),
                );
                if let Some(edit) = edit {
                    serial.set_mix(edit.clone()).unwrap();
                    pool.set_mix(edit).unwrap();
                }
                let mut expected = [0.0f32; BLOCK * 56];
                let mut actual = [0.0f32; BLOCK * 56];
                a.process(&mut expected, 2);
                for (chunk_index, chunk) in actual.chunks_mut(46).enumerate() {
                    #[cfg(feature = "test-hooks")]
                    WITNESS.before_chunk(
                        format_args!("{rate} Hz, compensated={compensated}, edit {edit_index}, chunk {chunk_index}"),
                        witness::RENDEZVOUS_TIMEOUT,
                    );
                    b.process(chunk, 2);
                    assert_eq!(
                        pool.live().faults,
                        0,
                        "{rate} Hz, compensated={compensated}, edit {edit_index}, chunk {chunk_index}"
                    );
                }
                #[cfg(feature = "test-hooks")]
                assert_eq!(WITNESS.claims() > claims_before, routed);
                assert!(expected.iter().any(|&sample| sample != 0.0));
                assert!(
                    actual
                        .iter()
                        .zip(expected)
                        .all(|(&x, y)| x.to_bits() == y.to_bits())
                );
                assert!(pool.check_health().is_empty());
                let _ = serial.check_health();
            }
        }
    }
}

#[cfg(feature = "test-hooks")]
#[test]
fn live_pool_reconfigures_with_queued_mixer_and_transport_edits() {
    use std::cell::Cell;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static WITNESS: witness::Witness = witness::Witness::new();
    static CONTEXT_CLAIMS: AtomicUsize = AtomicUsize::new(0);
    thread_local! {
        static IN_CONTEXT: Cell<bool> = const { Cell::new(false) };
    }

    fn worker_context(poll: &mut dyn FnMut() -> bool) -> bool {
        IN_CONTEXT.set(true);
        let worked = WITNESS.poll(poll);
        IN_CONTEXT.set(false);
        worked
    }

    fn job(job: usize, slot: usize) {
        if slot != 0 && IN_CONTEXT.get() {
            CONTEXT_CLAIMS.fetch_add(1, Ordering::Release);
        }
        WITNESS.job(job, slot);
    }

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
    let (mut pool, mut b) = grooviq_engine::try_engine_with_mixer_pool_for_test(
        config,
        state,
        Some(worker_context),
        job,
    )
    .unwrap();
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
        for (index, block) in expected
            .as_chunks_mut::<{ BLOCK * 2 }>()
            .0
            .iter_mut()
            .enumerate()
        {
            WITNESS.before_chunk(
                format_args!("before rate change, block {index}"),
                witness::RENDEZVOUS_TIMEOUT,
            );
            processor.process(block, 2);
        }
        controller.set_mix(mix(NEW, true)).unwrap();
        controller.send(Command::SetTempo { bpm: 115.0 }).unwrap();
        controller.send(Command::Play).unwrap();
        assert!(controller.reconfigure(processor, next_rate));
    }

    let before = CONTEXT_CLAIMS.load(Ordering::Acquire);
    assert!(
        before > 0,
        "the initial pool ran jobs inside the worker context"
    );
    a.process(&mut expected, 2);
    for (index, block) in actual
        .as_chunks_mut::<{ BLOCK * 2 }>()
        .0
        .iter_mut()
        .enumerate()
    {
        WITNESS.before_chunk(
            format_args!("after rate change, block {index}"),
            witness::RENDEZVOUS_TIMEOUT,
        );
        b.process(block, 2);
        assert_eq!(pool.live().faults, 0, "after rate change, block {index}");
    }
    assert!(
        CONTEXT_CLAIMS.load(Ordering::Acquire) > before,
        "the replacement pool must run jobs with the original hook and worker context"
    );
    assert_eq!(pool.sample_rate(), next_rate.sample_rate);
    assert!(expected.iter().any(|&sample| sample != 0.0));
    assert!(
        expected
            .iter()
            .zip(actual)
            .all(|(&x, y)| x.to_bits() == y.to_bits())
    );
    assert_eq!(serial.live().frames, pool.live().frames);
}
