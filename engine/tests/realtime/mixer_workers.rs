use super::*;
use grooviq_engine::mixer::*;
use grooviq_engine::{BLOCK, try_engine_with_mixer_pool_for_test};
use std::sync::atomic::AtomicUsize;

#[test]
fn live_mixer_publishes_and_recovers_under_the_callback_and_worker_guards() {
    static WORKER: AtomicUsize = AtomicUsize::new(0);
    static BEFORE: AtomicUsize = AtomicUsize::new(0);
    static SETTLED: AtomicUsize = AtomicUsize::new(0);
    static REQUIRE_WORKER: AtomicBool = AtomicBool::new(true);
    static HOLD: AtomicBool = AtomicBool::new(false);
    static RELEASE: AtomicBool = AtomicBool::new(true);

    fn worker_guard(poll: &mut dyn FnMut() -> bool) -> bool {
        let ran = realtime(poll);
        if ran {
            SETTLED.store(WORKER.load(Ordering::Acquire), Ordering::Release);
        }
        ran
    }

    fn wait_for(mut ready: impl FnMut() -> bool) {
        let start = Instant::now();
        while !ready() {
            assert!(
                start.elapsed() < Duration::from_secs(5),
                "worker rendezvous"
            );
            std::hint::spin_loop();
        }
    }

    fn witness(job: usize, slot: usize) {
        if slot != 0 {
            assert!(grooviq_engine::in_audio_callback());
            let held = HOLD.swap(false, Ordering::AcqRel);
            WORKER.fetch_add(1, Ordering::Release);
            if held {
                wait_for(|| RELEASE.load(Ordering::Acquire));
            }
        } else if job == 0 && REQUIRE_WORKER.load(Ordering::Acquire) {
            let before = BEFORE.load(Ordering::Acquire);
            wait_for(|| WORKER.load(Ordering::Acquire) > before);
        }
    }

    struct ReleaseWorker;
    impl Drop for ReleaseWorker {
        fn drop(&mut self) {
            RELEASE.store(true, Ordering::Release);
        }
    }

    let insert = InsertId(8);
    let state = EngineState {
        mix: MixSetup::Routed(RoutedMix {
            mixer: Mixer {
                tracks: [
                    (MASTER, None),
                    (MixerTrackId(1), Some(MASTER)),
                    (MixerTrackId(2), Some(MASTER)),
                ]
                .into_iter()
                .map(|(id, output)| Track {
                    id,
                    output,
                    inserts: if id == MixerTrackId(2) {
                        vec![describe_builtin_insert(insert, "utility").unwrap()]
                    } else {
                        vec![]
                    },
                })
                .collect(),
                sources: vec![Source {
                    id: SourceId::System(SystemSource::Tone),
                    destination: MixerTrackId(2),
                }],
                ..Mixer::default()
            },
            devices: vec![InsertDevice {
                insert,
                kind: "utility".into(),
                seed: 0,
                params: vec![],
            }],
            gains: vec![],
        }),
        ..EngineState::default()
    };
    let audible = state.mix.clone();
    let mut silent = audible.clone();
    let MixSetup::Routed(silent_mix) = &mut silent else {
        unreachable!()
    };
    silent_mix.mixer.sources.clear();
    let (mut controller, mut processor) = try_engine_with_mixer_pool_for_test(
        EngineConfig { sample_rate: SR },
        state,
        Some(worker_guard),
        witness,
    )
    .unwrap();
    let _release = ReleaseWorker;
    controller
        .send(Command::TestTone {
            on: true,
            hz: 280.0,
            gain_db: -6.0,
        })
        .unwrap();
    let mut audio = [0.0f32; BLOCK * 2];
    let mut render = || {
        let before = WORKER.load(Ordering::Acquire);
        BEFORE.store(before, Ordering::Release);
        realtime(|| processor.process(&mut audio, 2));
        (
            WORKER.load(Ordering::Acquire) > before,
            audio.iter().any(|&sample| sample != 0.0),
        )
    };
    assert_eq!(render(), (true, true));
    for (mix, expected) in [
        (silent.clone(), (true, false)),
        (MixSetup::LegacyDirect, (false, true)),
        (audible, (true, true)),
    ] {
        controller.set_mix(mix).unwrap();
        assert_eq!(render(), expected);
        assert!(controller.check_health().is_empty());
    }

    // Resume a short loss under the same guards, including the first-block fade.
    RELEASE.store(false, Ordering::Release);
    HOLD.store(true, Ordering::Release);
    assert_eq!(render(), (true, false));
    assert_eq!(controller.live().faults, 1);
    let held = WORKER.load(Ordering::Acquire);
    RELEASE.store(true, Ordering::Release);
    wait_for(|| SETTLED.load(Ordering::Acquire) == held);
    assert_eq!(render(), (true, true));
    assert_eq!(controller.live().faults, 1);
    assert!(controller.check_health().is_empty());

    RELEASE.store(false, Ordering::Release);
    HOLD.store(true, Ordering::Release);
    assert_eq!(render(), (true, false));
    REQUIRE_WORKER.store(false, Ordering::Release);
    let revision = controller.set_mix(silent).unwrap();
    for _ in 1..75 {
        assert_eq!(render(), (false, false));
    }
    assert_eq!(controller.live().faults, 76);
    assert_eq!(
        controller.check_health(),
        [grooviq_engine::HealthEvent::Restarted { faults: 1 }]
    );
    // Request the fresh revision before rendering so its first block proves publication.
    let tracks = [MixerTrackId(2)];
    assert!(controller.mixer_meter(&tracks).is_none());
    // The old worker remains in its guarded job. The fresh graph must still
    // publish and complete its first block via the callback fallback.
    assert_eq!(render(), (false, false));
    let meter = controller.mixer_meter(&tracks).unwrap();
    assert_eq!(
        (meter.mix_revision, meter.frames),
        (revision, controller.live().frames)
    );
    assert_eq!(controller.live().faults, 76);
}
