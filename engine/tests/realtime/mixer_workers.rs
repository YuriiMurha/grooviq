use super::*;
use grooviq_engine::mixer::*;
use grooviq_engine::{BLOCK, try_engine_with_mixer_pool_for_test};
use std::sync::atomic::AtomicUsize;

#[test]
fn live_mixer_destination_runs_under_the_callback_and_worker_guards() {
    static WORKER: AtomicUsize = AtomicUsize::new(0);

    fn worker_guard(poll: &mut dyn FnMut() -> bool) -> bool {
        realtime(poll)
    }

    fn witness(job: usize, slot: usize) {
        if slot != 0 {
            assert!(grooviq_engine::in_audio_callback());
            WORKER.fetch_add(1, Ordering::Release);
        } else if job == 0 {
            let start = Instant::now();
            while WORKER.load(Ordering::Acquire) == 0 {
                assert!(
                    start.elapsed() < Duration::from_secs(5),
                    "worker never claimed the mixer job"
                );
                std::hint::spin_loop();
            }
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
    let (mut controller, mut processor) = try_engine_with_mixer_pool_for_test(
        EngineConfig { sample_rate: SR },
        state,
        Some(worker_guard),
        witness,
    )
    .unwrap();
    controller
        .send(Command::TestTone {
            on: true,
            hz: 280.0,
            gain_db: -6.0,
        })
        .unwrap();
    let mut audio = [0.0f32; BLOCK * 2];
    realtime(|| processor.process(&mut audio, 2));
    assert_ne!(WORKER.load(Ordering::Acquire), 0);
    assert!(audio.iter().any(|&sample| sample != 0.0));
    assert_eq!(controller.live().faults, 0);
}
