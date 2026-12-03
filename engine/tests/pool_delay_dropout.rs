//! A dropped Pool block must not shift a zero-latency Delay’s musical history.
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering::*};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use grooviq_engine::{mixer::*, *};

const RATE: f32 = 48_000.0;
const LOSS: usize = 192 * BLOCK;
const RESUME: usize = LOSS + BLOCK;
const DELAY: usize = 4_800;
const BEFORE: usize = LOSS - 120;
const INSIDE: usize = LOSS + 16;
const AFTER: usize = RESUME + 144;
const FEEDBACK_MARKER: usize = INSIDE - DELAY;
const TOTAL: usize = 360 * BLOCK;
const PARAMS: [f32; 9] = [0.0, 4.0, 100.0, 0.0, 0.0, 20.0, 20_000.0, 0.5, 120.0];
const SLOT: InsertId = InsertId(10);
const PROGRAM: MixerTrackId = MixerTrackId(2);
type Stereo = [f32; 2];

const RELEASED: u8 = 0;
const ARMED: u8 = 1;
const CLAIMED: u8 = 2;
static GATE: AtomicU8 = AtomicU8::new(RELEASED);
static CLAIMS: AtomicUsize = AtomicUsize::new(0);
static SETTLED: AtomicUsize = AtomicUsize::new(0);
static HELD_JOB: AtomicUsize = AtomicUsize::new(usize::MAX);
static MASTER_CALLS: AtomicUsize = AtomicUsize::new(0);
static POOL_FIXTURE: Mutex<()> = Mutex::new(());

fn await_condition(mut ready: impl FnMut() -> bool) {
    let start = Instant::now();
    while !ready() {
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "worker rendezvous"
        );
        std::hint::spin_loop();
    }
}

fn worker_context(poll: &mut dyn FnMut() -> bool) -> bool {
    let ran = realtime(poll);
    if ran {
        SETTLED.store(CLAIMS.load(Acquire), Release);
    }
    ran
}

fn realtime<T>(f: impl FnOnce() -> T) -> T {
    rtsan_standalone::realtime_enter();
    let result = f();
    rtsan_standalone::realtime_exit();
    result
}

fn job_hook(job: usize, slot: usize) {
    if job == 2 {
        MASTER_CALLS.fetch_add(1, Relaxed);
    }
    if slot != 0 {
        assert!(in_audio_callback());
        CLAIMS.fetch_add(1, Release);
        if GATE
            .compare_exchange(ARMED, CLAIMED, AcqRel, Acquire)
            .is_ok()
        {
            HELD_JOB.store(job, Release);
            await_condition(|| GATE.load(Acquire) == RELEASED);
        }
    } else if job == 0 && GATE.load(Acquire) == ARMED {
        await_condition(|| GATE.load(Acquire) == CLAIMED);
    }
}

struct ReleaseWorker;
impl Drop for ReleaseWorker {
    fn drop(&mut self) {
        GATE.store(RELEASED, Release);
    }
}

fn input(frame: usize, markers: &[usize]) -> Stereo {
    let tri = |period: usize, offset: usize| {
        let at = (frame + offset) % period;
        let slope = at.min(period - at) as f32 / (period / 2) as f32;
        slope * 2.0 - 1.0
    };
    let mut pcm = [0.17 + 0.18 * tri(512, 0), -0.07 + 0.13 * tri(416, 53)];
    if markers.contains(&frame) {
        pcm[0] += 0.45;
        pcm[1] -= 0.35;
    }
    pcm
}

fn state(feedback: f32, markers: &[usize], delay_track: MixerTrackId) -> EngineState {
    let mut params = PARAMS;
    params[3] = feedback;
    let frames = TOTAL + BLOCK;
    let (left, right) = (0..frames)
        .map(|i| {
            let [l, r] = input(i, markers);
            (l, r)
        })
        .unzip();
    let (audio, diagnostics) = AudioSchedule::build(
        vec![AudioAsset {
            id: 1,
            source_rate: RATE as u32,
            source_frames: frames as u64,
            decoded: Some(Arc::new(SampleBuf {
                rate: RATE,
                l: left,
                r: right,
            })),
        }],
        vec![AudioClip {
            id: 1,
            asset: 1,
            start_tick: 0,
            source_start: 0,
            source_end: frames as u64,
            gain: 1.0,
            reverse: false,
            fade_in: 0,
            fade_out: 0,
        }],
    )
    .unwrap();
    assert!(diagnostics.is_empty());
    let slot = describe_builtin_insert(SLOT, "delay").unwrap();
    assert_eq!(slot.latency_frames, 0);
    EngineState {
        bpm: 120.0,
        playback_mode: PlaybackMode::Song,
        song: SongData {
            audio: audio.with_tracks(&[(1, 1)]).unwrap(),
            end_tick: 960,
            end_frame: 48_000,
            frame_rate: RATE,
            ..SongData::default()
        },
        mix: MixSetup::Routed(RoutedMix {
            mixer: Mixer {
                tracks: [MASTER, MixerTrackId(1), PROGRAM]
                    .map(|id| Track {
                        id,
                        output: (id != MASTER).then_some(MASTER),
                        inserts: if id == delay_track {
                            vec![slot.clone()]
                        } else {
                            vec![]
                        },
                    })
                    .to_vec(),
                sources: vec![Source {
                    id: SourceId::AudioTrack(1),
                    destination: if delay_track == MASTER {
                        PROGRAM
                    } else {
                        delay_track
                    },
                }],
                ..Mixer::default()
            },
            devices: vec![InsertDevice {
                insert: SLOT,
                kind: "delay".into(),
                seed: 0,
                params: params.to_vec(),
            }],
            gains: vec![],
        }),
        ..EngineState::default()
    }
}

#[derive(Clone, Copy)]
enum Mode {
    Serial,
    Pool,
    Drop { blocks: usize },
    DropAndEnablePingPong,
}

fn render(feedback: f32, markers: &[usize], mode: Mode) -> Vec<Stereo> {
    render_with_delay(feedback, markers, mode, MASTER)
}

fn render_with_delay(
    feedback: f32,
    markers: &[usize],
    mode: Mode,
    delay_track: MixerTrackId,
) -> Vec<Stereo> {
    render_state(state(feedback, markers, delay_track), mode)
}

fn render_state(state: EngineState, mode: Mode) -> Vec<Stereo> {
    let config = EngineConfig { sample_rate: RATE };
    let mut resume_edit = matches!(mode, Mode::DropAndEnablePingPong).then(|| state.mix.clone());
    let (mut control, mut processor) = if matches!(mode, Mode::Serial) {
        engine_with(config, state)
    } else {
        try_engine_with_mixer_pool_for_test(config, state, Some(worker_context), job_hook).unwrap()
    };
    let _release = ReleaseWorker;
    control.send(Command::Play).unwrap();
    let lost = match mode {
        Mode::Drop { blocks } => blocks,
        Mode::DropAndEnablePingPong => 1,
        _ => 0,
    };
    let resume = LOSS + lost * BLOCK;
    let mut pcm = vec![[0.0; 2]; TOTAL];
    for (i, dst) in pcm.as_chunks_mut::<BLOCK>().0.iter_mut().enumerate() {
        let at = i * BLOCK;
        let before = MASTER_CALLS.load(Relaxed);
        if lost != 0 && at == LOSS {
            let previous = CLAIMS.load(Acquire);
            await_condition(|| SETTLED.load(Acquire) == previous);
            HELD_JOB.store(usize::MAX, Relaxed);
            GATE.store(ARMED, Release);
        } else if lost != 0 && at == resume {
            if let Some(MixSetup::Routed(mut edit)) = resume_edit.take() {
                edit.devices[0].params[4] = 1.0;
                assert_eq!(control.set_mix(MixSetup::Routed(edit)), Ok(1));
            }
            let held = CLAIMS.load(Acquire);
            GATE.store(RELEASED, Release);
            await_condition(|| SETTLED.load(Acquire) == held);
        }
        realtime(|| processor.process(dst.as_flattened_mut(), 2));
        if (LOSS..resume).contains(&at) {
            assert_eq!(GATE.load(Acquire), CLAIMED);
            assert_eq!(
                HELD_JOB.load(Acquire),
                1,
                "second leaf holds the dependent Master"
            );
            assert_eq!(MASTER_CALLS.load(Relaxed), before, "Master did not run");
        }
        let faults = if at < LOSS {
            0
        } else {
            ((at - LOSS) / BLOCK + 1).min(lost) as u32
        };
        assert_eq!(control.live().faults, faults, "frame {at}");
        assert_eq!(control.live().guard_hits, 0);
    }
    let fault = control.live_shared().last_worker_fault();
    if lost != 0 {
        assert_eq!(
            fault,
            Some(WorkerFault {
                first_fault: 1,
                muted_frames: ((lost - 1) * BLOCK + 2) as u32
            })
        );
    } else {
        assert!(fault.is_none());
    }
    assert!(control.check_health().is_empty());
    pcm
}

fn difference(a: Stereo, b: Stereo) -> f32 {
    (a[0] - b[0]).abs().max((a[1] - b[1]).abs())
}

fn peak_step(pcm: &[Stereo]) -> f32 {
    pcm.windows(2)
        .map(|pair| difference(pair[0], pair[1]))
        .fold(0.0, f32::max)
}

fn first_echo(take: &[Stereo], background: &[Stereo], start: usize) -> Option<usize> {
    (start..TOTAL).find(|&at| difference(take[at], background[at]) > 1e-4)
}

#[test]
fn a_lost_pool_block_keeps_delay_echoes_on_time_and_tapers_the_history_splice() {
    let _fixture = POOL_FIXTURE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let drop = Mode::Drop { blocks: 1 };
    for feedback in [0.0, 0.35] {
        let healthy = render(feedback, &[], Mode::Serial);
        let pool = render(feedback, &[], Mode::Pool);
        assert!(
            healthy
                .iter()
                .zip(&pool)
                .all(|(&a, &b)| a.map(f32::to_bits) == b.map(f32::to_bits))
        );
        let recovered = render(feedback, &[], drop);
        for (marker, present) in [(BEFORE, true), (INSIDE, false), (AFTER, true)] {
            let normal = render(feedback, &[marker], Mode::Serial);
            let faulted = render(feedback, &[marker], drop);
            let echo = marker + DELAY;
            assert_eq!(first_echo(&normal, &healthy, echo - BLOCK - 2), Some(echo));
            assert_eq!(
                first_echo(&faulted, &recovered, echo - BLOCK - 2),
                present.then_some(echo),
                "feedback {feedback}, marker at {marker}",
            );
        }
        if feedback != 0.0 {
            // The marker's first echo falls inside the lost block. Its feedback repeat
            // still belongs on the original timeline after silent catch-up.
            let marked = render(feedback, &[FEEDBACK_MARKER], drop);
            let repeat = FEEDBACK_MARKER + 2 * DELAY;
            assert_eq!(first_echo(&marked, &recovered, repeat - 2), Some(repeat));
        }
        for splice in [LOSS + DELAY, RESUME + DELAY] {
            let window = splice - 16..splice + 16;
            let normal = peak_step(&healthy[window.clone()]);
            let repaired = peak_step(&recovered[window]);
            println!(
                "feedback {feedback}, splice frame {splice}, normal {normal:.8}, recovered {repaired:.8}"
            );
            assert!(
                repaired <= 2.0 * normal && repaired <= 0.0045,
                "feedback {feedback}, splice frame {splice}, normal {normal}, recovered {repaired}"
            );
        }
    }
}

#[test]
fn callback_and_late_worker_delays_keep_the_block_they_already_rendered() {
    let _fixture = POOL_FIXTURE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let markers = &[BEFORE, INSIDE, AFTER];
    for track in [MixerTrackId(1), PROGRAM] {
        let healthy = render_with_delay(0.35, markers, Mode::Serial, track);
        let recovered = render_with_delay(0.35, markers, Mode::Drop { blocks: 1 }, track);
        for at in RESUME + BLOCK..TOTAL {
            assert_eq!(
                recovered[at].map(f32::to_bits),
                healthy[at].map(f32::to_bits),
                "completed Delay at {track:?}, frame {at}"
            );
        }
    }
}

#[test]
fn a_dependent_delay_advances_through_every_unrendered_block() {
    let _fixture = POOL_FIXTURE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let drop = Mode::Drop { blocks: 3 };
    let recovered = render(0.35, &[], drop);
    let marked = render(0.35, &[BEFORE], drop);
    let echo = BEFORE + DELAY;
    assert_eq!(
        first_echo(&marked, &recovered, echo - BLOCK - 2),
        Some(echo)
    );
}

#[test]
fn a_gap_at_the_catch_up_cap_keeps_its_echo_on_time() {
    let _fixture = POOL_FIXTURE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let drop = Mode::Drop { blocks: 8 };
    let background = render(0.35, &[], drop);
    let marked = render(0.35, &[BEFORE], drop);
    let echo = BEFORE + DELAY;
    assert_eq!(
        first_echo(&marked, &background, echo - BLOCK - 2),
        Some(echo)
    );
}

#[test]
fn a_gap_over_the_cap_refills_the_wet_path_with_the_dry_path_intact() {
    let _fixture = POOL_FIXTURE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let blocks = 9;
    let pcm = render(0.35, &[BEFORE], Mode::Drop { blocks });
    let fade = (RATE * 0.005).round() as usize;
    let resumed = LOSS + blocks * BLOCK;
    let invalidated = resumed + fade;
    let ready = invalidated + DELAY + 2;
    let mut dry_state = state(0.0, &[BEFORE], MASTER);
    let MixSetup::Routed(dry_mix) = &mut dry_state.mix else {
        unreachable!();
    };
    dry_mix.mixer.tracks[0].inserts.clear();
    dry_mix.devices.clear();
    let source = render_state(dry_state, Mode::Serial);
    let dry_gain = libm::cosf(std::f32::consts::FRAC_PI_4);
    let dry = |frame: usize| source[frame].map(|x| x * dry_gain);
    let still_fading = resumed + BLOCK;
    assert!(difference(pcm[still_fading], dry(still_fading)) > 0.001);
    for (offset, &sample) in pcm[invalidated..=ready].iter().enumerate() {
        let frame = invalidated + offset;
        assert_eq!(
            sample,
            dry(frame),
            "wet must stay silent until the active tap contains valid samples, frame {frame}",
        );
    }
    assert!(
        (ready + fade..ready + fade + BLOCK).any(|at| difference(pcm[at], dry(at)) > 0.001),
        "fresh wet output returns after the refill and fade"
    );
    let repeat = invalidated + 2 * DELAY;
    let splice = peak_step(&pcm[repeat - 16..repeat + 16]);
    println!("long-gap feedback splice frame {repeat}, recovered {splice:.8}");
    assert!(splice <= 0.0045, "long-gap feedback splice: {splice} FS");
}

#[test]
fn a_completed_leaf_advances_only_the_two_blocks_it_missed() {
    let _fixture = POOL_FIXTURE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let drop = Mode::Drop { blocks: 3 };
    let echo = BEFORE + DELAY;
    for track in [MixerTrackId(1), PROGRAM] {
        let recovered = render_with_delay(0.35, &[], drop, track);
        let marked = render_with_delay(0.35, &[BEFORE], drop, track);
        assert_eq!(
            first_echo(&marked, &recovered, echo - 3 * BLOCK),
            Some(echo),
            "completed Delay at {track:?}",
        );
    }
}

#[test]
fn a_resume_edit_applies_after_advancing_silent_feedback_with_the_old_parameters() {
    let _fixture = POOL_FIXTURE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let actual = render(0.35, &[FEEDBACK_MARKER], Mode::DropAndEnablePingPong);
    let repeat = FEEDBACK_MARKER + 2 * DELAY;
    let end = repeat.next_multiple_of(BLOCK) + BLOCK;
    let standalone = |edit_during_gap: bool| {
        let mut params = PARAMS;
        params[3] = 0.35;
        let mut delay = grooviq_dsp::create_insert("delay", RATE, 0, &params).unwrap();
        let mut result = Vec::new();
        for at in (0..end).step_by(BLOCK) {
            if at == LOSS {
                continue;
            }
            if at == RESUME {
                if edit_during_gap {
                    delay.set_param(4, 1.0);
                }
                delay.advance_input_gap(BLOCK as u64);
                if !edit_during_gap {
                    delay.set_param(4, 1.0);
                }
            }
            let (mut left, mut right): (Vec<_>, Vec<_>) = (at..at + BLOCK)
                .map(|frame| {
                    let [l, r] = input(frame, &[FEEDBACK_MARKER]);
                    (l, r)
                })
                .unzip();
            delay.set_tempo(120.0);
            delay.process(&mut left, &mut right, None, &[]);
            if at + BLOCK > repeat {
                let offset = repeat.saturating_sub(at);
                result.extend(
                    left[offset..]
                        .iter()
                        .zip(&right[offset..])
                        .map(|(&l, &r)| [l, r]),
                );
            }
        }
        result
    };
    let expected = standalone(false);
    let premature = standalone(true);
    assert!(
        difference(expected[0], premature[0]) > 0.001,
        "feedback routing witness"
    );
    for (offset, (&a, &b)) in actual[repeat..end].iter().zip(&expected).enumerate() {
        assert_eq!(
            a.map(f32::to_bits),
            b.map(f32::to_bits),
            "repeat frame {}",
            repeat + offset
        );
    }
}
