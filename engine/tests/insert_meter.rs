use grooviq_engine::mixer::*;
use grooviq_engine::*;
use std::num::NonZeroU64;

const TRACK: MixerTrackId = MixerTrackId(7);
const INSERT: InsertId = InsertId(12);
const LEASE: NonZeroU64 = NonZeroU64::MIN;
const CONFIG: EngineConfig = EngineConfig {
    sample_rate: 48_000.0,
};
const TARGET: InsertMeterTarget = InsertMeterTarget {
    track: TRACK,
    insert: INSERT,
};

fn state() -> EngineState {
    EngineState {
        mix: MixSetup::Routed(RoutedMix {
            mixer: Mixer {
                tracks: vec![
                    Track {
                        id: TRACK,
                        output: Some(MASTER),
                        inserts: vec![Insert {
                            id: INSERT,
                            latency_frames: 0,
                            memory_bytes: 0,
                        }],
                    },
                    Track {
                        id: MASTER,
                        output: None,
                        inserts: vec![],
                    },
                ],
                sources: vec![Source {
                    id: SourceId::System(SystemSource::Tone),
                    destination: TRACK,
                }],
                ..Mixer::default()
            },
            gains: vec![],
            devices: vec![InsertDevice {
                insert: INSERT,
                kind: "drum_shaper".into(),
                seed: 0,
                params: vec![],
            }],
        }),
        ..EngineState::default()
    }
}

fn render(processor: &mut AudioProcessor) -> [f32; 2 * BLOCK] {
    let mut out = [0.0; 2 * BLOCK];
    processor.process(&mut out, 2);
    out
}

#[test]
fn valid_selection_returns_a_complete_block_even_when_silent() {
    let (mut c, mut p) = engine_with(CONFIG, state());
    assert!(c.insert_meter(TARGET, LEASE).is_none());
    assert_eq!(render(&mut p), [0.0; 2 * BLOCK]);
    let meter = c
        .insert_meter(TARGET, LEASE)
        .expect("completed silent insert block");
    assert_eq!(meter.target, TARGET);
    assert_eq!(meter.mix_revision, c.mix_revision());
    assert_eq!(meter.frames, BLOCK as u64);
    assert_eq!(meter.before, [0.0; 2]);
    assert_eq!(meter.after, [0.0; 2]);
}

#[test]
fn canceled_or_replaced_editor_cannot_resume_even_for_the_same_target() {
    let (mut c, mut p) = engine_with(CONFIG, state());
    let next = LEASE.checked_add(1).unwrap();
    let wrong = InsertMeterTarget {
        track: MASTER,
        ..TARGET
    };
    assert!(c.insert_meter(TARGET, LEASE).is_none());
    render(&mut p);
    let first = c.insert_meter(TARGET, LEASE).unwrap();
    assert!(c.insert_meter(wrong, next).is_none());
    c.cancel_insert_meter(wrong, LEASE);
    assert_eq!(c.insert_meter(TARGET, LEASE), Some(first));

    c.cancel_insert_meter(TARGET, LEASE);
    assert!(c.insert_meter(TARGET, LEASE).is_none());
    render(&mut p);
    assert!(
        c.insert_meter(TARGET, LEASE).is_none(),
        "canceled token renewed"
    );
    assert!(c.insert_meter(TARGET, next).is_none());
    c.cancel_insert_meter(TARGET, LEASE);
    assert!(c.insert_meter(TARGET, LEASE).is_none());
    render(&mut p);
    assert_eq!(
        c.insert_meter(TARGET, next).unwrap().frames,
        3 * BLOCK as u64
    );

    let latest = next.checked_add(1).unwrap();
    assert!(c.insert_meter(TARGET, latest).is_none());
    assert!(c.insert_meter(TARGET, next).is_none());
    render(&mut p);
    assert_eq!(
        c.insert_meter(TARGET, latest).unwrap().frames,
        4 * BLOCK as u64
    );
}

#[test]
fn expired_revision_and_graph_results_cannot_be_renewed() {
    let (mut c, mut p) = engine_with(CONFIG, state());
    assert!(c.insert_meter(TARGET, LEASE).is_none());
    for _ in 0..=375 {
        render(&mut p);
    }
    assert!(c.insert_meter(TARGET, LEASE).is_none());
    render(&mut p);
    assert!(c.insert_meter(TARGET, LEASE).is_some());

    let revision = c.set_mix(state().mix).unwrap();
    assert!(c.insert_meter(TARGET, LEASE).is_none());
    render(&mut p);
    assert_eq!(
        c.insert_meter(TARGET, LEASE).unwrap().mix_revision,
        revision
    );

    c.load_state(state()).unwrap();
    assert!(c.insert_meter(TARGET, LEASE).is_none());
    render(&mut p);
    let replaced = c.insert_meter(TARGET, LEASE).unwrap();
    assert_eq!(replaced.mix_revision, c.mix_revision());

    assert!(c.reconfigure(
        &mut p,
        EngineConfig {
            sample_rate: 96_000.0
        }
    ));
    assert!(c.insert_meter(TARGET, LEASE).is_none());
    render(&mut p);
    let rebuilt = c.insert_meter(TARGET, LEASE).unwrap();
    assert_eq!(rebuilt.mix_revision, replaced.mix_revision);
    assert_eq!(rebuilt.frames, replaced.frames + BLOCK as u64);

    c.send(Command::AllSoundOff).unwrap();
    render(&mut p);
    assert_eq!(
        c.insert_meter(TARGET, LEASE).unwrap().frames,
        rebuilt.frames + BLOCK as u64
    );
    drop(p);
    assert!(c.insert_meter(TARGET, LEASE).is_none());
}

#[cfg(feature = "test-hooks")]
#[test]
fn processor_fault_retires_the_pair_before_recovery_can_capture() {
    let (mut c, mut p) = engine_with(CONFIG, state());
    assert!(c.insert_meter(TARGET, LEASE).is_none());
    render(&mut p);
    assert!(c.insert_meter(TARGET, LEASE).is_some());
    c.send(Command::InjectPanic).unwrap();
    for _ in 0..2 {
        assert_eq!(render(&mut p), [0.0; 2 * BLOCK]);
        assert!(c.insert_meter(TARGET, LEASE).is_none());
    }
    assert!(
        c.check_health()
            .iter()
            .any(|event| matches!(event, HealthEvent::Restarted { .. }))
    );
    assert!(c.insert_meter(TARGET, LEASE).is_none());
    render(&mut p);
    assert_eq!(
        c.insert_meter(TARGET, LEASE).unwrap().frames,
        4 * BLOCK as u64
    );
}

#[test]
fn processor_partitions_and_observation_preserve_exact_pcm() {
    let mut scene = state();
    let MixSetup::Routed(mix) = &mut scene.mix else {
        unreachable!()
    };
    mix.devices[0].params = vec![10.0];
    let (mut c, mut observed) = engine_with(CONFIG, scene.clone());
    let (mut reference, mut plain) = engine_with(CONFIG, scene);
    let start = Command::TestTone {
        on: true,
        hz: 90.0,
        gain_db: -12.0,
    };
    c.send(start).unwrap();
    reference.send(start).unwrap();
    assert!(c.insert_meter(TARGET, LEASE).is_none());
    let mut expected = [0.0; 16 * BLOCK * 2];
    let mut actual = [0.0; 16 * BLOCK * 2];
    plain.process(&mut expected, 2);
    for cb in actual.chunks_mut(74) {
        observed.process(cb, 2);
    }
    assert!(expected.iter().any(|&sample| sample != 0.0));
    assert_eq!(actual.map(f32::to_bits), expected.map(f32::to_bits));
    assert_eq!(
        c.insert_meter(TARGET, LEASE).unwrap().frames,
        (16 * BLOCK) as u64
    );
}
