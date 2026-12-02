use std::sync::Arc;

use assert_no_alloc::{AllocDisabler, assert_no_alloc};
use grooviq_dsp::{Device, delay::Delay, drive::Drive, limiter::Limiter};
use grooviq_engine::{mixer::*, *};

#[global_allocator]
static ALLOC: AllocDisabler = AllocDisabler;

type Stereo = [f32; 2];
type Signal = fn(MixerTrackId, usize) -> Stereo;

const RATE: f32 = 48_000.0;
const EDIT: usize = 2048;
const QUEUED: usize = 17;
const FRAMES: usize = 4096;
const STOP: usize = EDIT + 3 * BLOCK;
const TRIM: usize = 123;
const LOOKAHEAD: usize = 71;
const OVERLAP: usize = 240;
const EDITED: MixerTrackId = MixerTrackId(1);
const PARALLEL: MixerTrackId = MixerTrackId(2);
const INSERT: InsertId = InsertId(10);
const MASTER_DELAY: InsertId = InsertId(11);
const TRACK_DELAY: InsertId = InsertId(14);
const SECOND_SURVIVOR: InsertId = InsertId(15);
const LIMITER: [f32; 3] = [0.0, -0.3, 60.0];
const DELAY: [f32; 9] = [0.0, 4.0, 7.0, 0.42, 0.0, 200.0, 7000.0, 0.50, 140.0];
const SECOND_DELAY: [f32; 9] = [0.0, 4.0, 11.0, 0.63, 0.0, 85.0, 3600.0, 0.67, 140.0];
const REGULAR: &[usize] = &[BLOCK];
const IRREGULAR: &[usize] = &[1, 97, 13, 184, 3, 65, 29];
const ROUNDING: f32 = 2.0 * f32::EPSILON;

#[derive(Clone, Copy)]
enum SecondSurvivor {
    Delay,
    Limiter,
}

#[derive(Clone, Copy, Default)]
struct Scene {
    master_delay: bool,
    track_delay: bool,
    track_delay_bypassed: bool,
    second_survivor: Option<SecondSurvivor>,
    longer_alignment: bool,
    send: Option<Tap>,
    stop: Option<usize>,
}

fn ramp(track: MixerTrackId, frame: usize) -> Stereo {
    let n = (frame + TRIM) as f32;
    if track == EDITED {
        let mid = 0.125 + 2.0 * n / 32_768.0;
        [mid, mid]
    } else {
        let side = 0.25 + n / 32_768.0;
        [side, -side]
    }
}

fn audio(signal: Signal) -> AudioSchedule {
    let asset_frames = TRIM + FRAMES + BLOCK;
    let (assets, clips): (Vec<_>, Vec<_>) = [EDITED, PARALLEL]
        .into_iter()
        .map(|track| {
            let id = track.0 as u32;
            let (l, r) = std::iter::repeat_n((0.0, 0.0), TRIM)
                .chain((0..asset_frames - TRIM).map(|frame| {
                    let [l, r] = signal(track, frame);
                    (l, r)
                }))
                .unzip();
            (
                AudioAsset {
                    id,
                    source_rate: RATE as u32,
                    source_frames: asset_frames as u64,
                    decoded: Some(Arc::new(SampleBuf { rate: RATE, l, r })),
                },
                AudioClip {
                    id,
                    asset: id,
                    start_tick: 0,
                    source_start: TRIM as u64,
                    source_end: asset_frames as u64,
                    gain: 1.0,
                    reverse: false,
                    fade_in: 0,
                    fade_out: 0,
                },
            )
        })
        .unzip();
    let (audio, diagnostics) = AudioSchedule::build(assets, clips).unwrap();
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
    audio.with_tracks(&[(1, 1), (2, 2)]).unwrap()
}

fn setup(wet: bool, scene: Scene) -> MixSetup {
    let mut tracks: Vec<_> = [MASTER, EDITED, PARALLEL, MixerTrackId(3)]
        .into_iter()
        .take(if scene.longer_alignment { 4 } else { 3 })
        .map(|id| Track {
            id,
            output: (id != MASTER).then_some(MASTER),
            inserts: vec![],
        })
        .collect();
    let mut devices = Vec::new();
    let mut controls = MixerControls::default();
    for (enabled, track, insert, kind, params) in [
        (wet, 1, INSERT, "limiter", LIMITER.as_slice()),
        (
            scene.master_delay,
            0,
            MASTER_DELAY,
            "delay",
            DELAY.as_slice(),
        ),
        (
            scene.longer_alignment,
            3,
            InsertId(12),
            "limiter",
            LIMITER.as_slice(),
        ),
        (
            scene.longer_alignment,
            3,
            InsertId(13),
            "limiter",
            LIMITER.as_slice(),
        ),
        (scene.track_delay, 1, TRACK_DELAY, "delay", DELAY.as_slice()),
        (
            matches!(scene.second_survivor, Some(SecondSurvivor::Delay)),
            1,
            SECOND_SURVIVOR,
            "delay",
            SECOND_DELAY.as_slice(),
        ),
        (
            matches!(scene.second_survivor, Some(SecondSurvivor::Limiter)),
            1,
            SECOND_SURVIVOR,
            "limiter",
            LIMITER.as_slice(),
        ),
    ] {
        if enabled {
            let mut slot = describe_builtin_insert(insert, kind).unwrap();
            slot.memory_bytes = 0; // The project compiler leaves device payload charging to the registry.
            tracks[track].inserts.push(slot);
            devices.push(InsertDevice {
                insert,
                kind: kind.into(),
                seed: 0,
                params: params.to_vec(),
            });
            controls.bypass.push(InsertBypass {
                insert,
                bypassed: insert == TRACK_DELAY && scene.track_delay_bypassed,
            });
        }
    }
    let mut sources = vec![
        Source {
            id: SourceId::AudioTrack(1),
            destination: EDITED,
        },
        Source {
            id: SourceId::AudioTrack(2),
            destination: PARALLEL,
        },
    ];
    sources.extend([SystemSource::Tone, SystemSource::Synth].map(|sys| Source {
        id: SourceId::System(sys),
        destination: MASTER,
    }));
    MixSetup::Controlled {
        mix: RoutedMix {
            mixer: Mixer {
                tracks,
                sources,
                sends: scene
                    .send
                    .map(|tap| Send {
                        id: SendId(1),
                        from: EDITED,
                        to: MASTER,
                        tap,
                        gain: 0.0,
                    })
                    .into_iter()
                    .collect(),
                ..Mixer::default()
            },
            gains: [MASTER, EDITED, PARALLEL]
                .map(|track| TrackGain {
                    track,
                    left: 1.0,
                    right: 1.0,
                })
                .into(),
            devices,
        },
        controls,
    }
}

fn state(signal: Signal, mix: MixSetup) -> EngineState {
    EngineState {
        bpm: 120.0,
        playback_mode: PlaybackMode::Song,
        song: SongData {
            audio: audio(signal),
            end_tick: 960,
            end_frame: 48_000,
            frame_rate: RATE,
            ..SongData::default()
        },
        mix,
        ..EngineState::default()
    }
}

fn process_realtime(processor: &mut AudioProcessor, out: &mut [f32]) {
    assert_no_alloc(|| {
        rtsan_standalone::realtime_enter();
        processor.process(out, 2);
        rtsan_standalone::realtime_exit();
    });
}

fn render(
    signal: Signal,
    initial_wet: bool,
    edit: bool,
    scene: Scene,
    partition: &[usize],
) -> Vec<Stereo> {
    let (mut controller, mut processor) = engine_with(
        EngineConfig { sample_rate: RATE },
        state(signal, setup(initial_wet, scene)),
    );
    let watched = [PARALLEL];
    assert!(controller.mixer_meter(&watched).is_none());
    controller.send(Command::Play).unwrap();
    let mut pcm = Vec::with_capacity(FRAMES);
    let mut sizes = partition.iter().copied().cycle();
    let mut buffer = [0.0; 2 * 184];
    let mut pull = |pcm: &mut Vec<Stereo>, until: usize| {
        while pcm.len() < until {
            let frames = sizes.next().unwrap().min(until - pcm.len());
            let out = &mut buffer[..frames * 2];
            process_realtime(&mut processor, out);
            pcm.extend_from_slice(out.as_chunks::<2>().0);
        }
    };
    let assert_transport = |controller: &Controller, block_end: usize, playing: bool| {
        let live = controller.live();
        assert_eq!(live.frames, block_end as u64);
        assert_eq!(live.playing, playing);
        if playing {
            // The position is sampled at the start of the 64-frame block, at 25 frames/tick.
            assert_eq!(live.position_ticks, ((block_end - BLOCK) / 25) as u64);
        }
        assert_eq!((live.guard_hits, live.faults), (0, 0));
    };

    if edit {
        pull(&mut pcm, EDIT - QUEUED);
        assert_transport(&controller, EDIT, true);
        let before = controller.mixer_meter(&watched).unwrap();
        assert_eq!((before.mix_revision, before.frames), (0, EDIT as u64));
        let state = controller.state();
        let timeline = TimelineUpdate {
            pattern: Box::new(state.pattern.clone()),
            song: Box::new(state.song.clone()),
            bpm: state.bpm,
            mode: state.playback_mode,
            region: state.song_loop,
            remove_channel: None,
        };
        let revision = controller
            .set_sources_and_mix(SourceEdit {
                remove: vec![],
                add: vec![],
                timeline: Some(timeline),
                mix: setup(!initial_wet, scene),
            })
            .unwrap();
        assert_eq!((revision, controller.mix_revision()), (1, 1));
        assert!(controller.mixer_meter(&watched).is_none());

        pull(&mut pcm, EDIT);
        assert_transport(&controller, EDIT, true);
        assert!(controller.mixer_meter(&watched).is_none());
        pull(&mut pcm, EDIT + 1);
        assert_transport(&controller, EDIT + BLOCK, true);
        let installed = controller.mixer_meter(&watched).unwrap();
        assert_eq!((installed.mix_revision, installed.frames), (1, 2112));
        assert_eq!(installed.tracks[0].track, PARALLEL);
        let source_peak = (EDIT..EDIT + BLOCK)
            .flat_map(|frame| signal(PARALLEL, frame))
            .map(f32::abs)
            .fold(0.0, f32::max);
        assert_eq!(installed.tracks[0].peak, [source_peak; 2]);
    }
    if let Some(stop) = scene.stop {
        pull(&mut pcm, stop);
        controller.send(Command::Stop).unwrap();
        pull(&mut pcm, stop + 1);
        assert_transport(&controller, stop + BLOCK, false);
    }
    pull(&mut pcm, FRAMES);
    assert_transport(&controller, FRAMES, scene.stop.is_none());
    assert!(controller.check_health().is_empty());
    pcm
}

fn edited_pcm(signal: Signal, removing: bool, scene: Scene) -> Vec<Stereo> {
    let regular = render(signal, removing, true, scene, REGULAR);
    let irregular = render(signal, removing, true, scene, IRREGULAR);
    assert_pcm("callback partition parity", 0, &irregular, &regular);
    regular
}

fn assert_pcm(label: &str, first: usize, actual: &[Stereo], expected: &[Stereo]) {
    assert_eq!(actual.len(), expected.len());
    for (i, (&a, &b)) in actual.iter().zip(expected).enumerate() {
        assert_eq!(
            a.map(f32::to_bits),
            b.map(f32::to_bits),
            "{label} at frame {}",
            first + i
        );
    }
}

fn assert_near(label: &str, first: usize, actual: &[Stereo], expected: &[Stereo]) {
    assert_eq!(actual.len(), expected.len());
    for (i, (&a, &b)) in actual.iter().zip(expected).enumerate() {
        assert!(
            a.into_iter().zip(b).all(|(x, y)| (x - y).abs() <= ROUNDING),
            "{label} at frame {}: {a:?} vs {b:?}",
            first + i
        );
    }
}

fn source(signal: Signal, track: MixerTrackId, frame: usize, stop: Option<usize>) -> Stereo {
    if stop.is_some_and(|stop| frame >= stop) {
        [0.0; 2]
    } else {
        signal(track, frame)
    }
}

fn sum(a: Stereo, b: Stereo) -> Stereo {
    [a[0] + b[0], a[1] + b[1]]
}

fn dry(signal: Signal, stop: Option<usize>) -> Vec<Stereo> {
    (0..FRAMES)
        .map(|f| {
            sum(
                source(signal, EDITED, f, stop),
                source(signal, PARALLEL, f, stop),
            )
        })
        .collect()
}

fn wet(signal: Signal, start: usize, stop: Option<usize>) -> Vec<Stereo> {
    let mut limiter = configured_limiter();
    let latency = limiter.latency_frames() as usize;
    assert_eq!(latency, LOOKAHEAD);
    let mut pcm = vec![[0.0; 2]; start];
    for f in start..FRAMES {
        let [l, r] = source(signal, EDITED, f, stop);
        let (mut l, mut r) = ([l], [r]);
        limiter.process(&mut l, &mut r, None, &[]);
        let parallel = if f < start + latency {
            [0.0; 2]
        } else {
            source(signal, PARALLEL, f - latency, stop)
        };
        pcm.push(sum([l[0], r[0]], parallel));
    }
    pcm
}

fn transition(old: &[Stereo], new: &[Stereo], first_valid: usize) -> Vec<Stereo> {
    let endpoint = first_valid + OVERLAP - 1;
    let mut pcm = old[..first_valid].to_vec();
    for f in first_valid..endpoint {
        let incoming = (f - first_valid + 1) as f64 / OVERLAP as f64;
        pcm.push([0, 1].map(|ch| {
            (f64::from(old[f][ch]) * (1.0 - incoming) + f64::from(new[f][ch]) * incoming) as f32
        }));
    }
    pcm.extend_from_slice(&new[endpoint..]);
    pcm
}

fn step(pcm: &[Stereo], frame: usize) -> f32 {
    (pcm[frame][0] - pcm[frame - 1][0])
        .abs()
        .max((pcm[frame][1] - pcm[frame - 1][1]).abs())
}

fn check_ramp(removing: bool, first_valid: usize, endpoint: usize) {
    let scene = Scene::default();
    let dry = dry(ramp, None);
    let hot = wet(ramp, 0, None);
    let cold = wet(ramp, EDIT, None);
    for (initial_wet, expected) in [(false, &dry), (true, &hot)] {
        let steady = render(ramp, initial_wet, false, scene, REGULAR);
        assert_pcm("steady mix and compensation", 0, &steady, expected);
    }
    assert_pcm(
        "neutral Limiter delays both tracks",
        LOOKAHEAD,
        &hot[LOOKAHEAD..],
        &dry[..FRAMES - LOOKAHEAD],
    );
    let (old, new) = if removing {
        (&hot, &dry)
    } else {
        assert!(cold[EDIT..first_valid].iter().all(|&s| s == [0.0; 2]));
        assert_pcm(
            "first valid fresh-lane sample and new timing",
            first_valid,
            &cold[first_valid..],
            &hot[first_valid..],
        );
        (&dry, &cold)
    };
    let pcm = edited_pcm(ramp, removing, scene);
    assert_pcm(
        "old and already buffered prefix",
        0,
        &pcm[..EDIT],
        &old[..EDIT],
    );
    let bound = 4.0 * step(old, EDIT - 1).max(step(new, endpoint + 1));
    for f in EDIT..FRAMES {
        let delta = step(&pcm, f);
        assert!(
            delta <= bound,
            "discontinuity at frame {f}: {delta} > {bound}"
        );
    }
    assert_pcm(
        "full old mix while the new lane warms",
        EDIT,
        &pcm[EDIT..first_valid],
        &old[EDIT..first_valid],
    );
    let expected = transition(old, new, first_valid);
    assert_near(
        "linear overlap",
        first_valid,
        &pcm[first_valid..endpoint],
        &expected[first_valid..endpoint],
    );
    assert_pcm(
        "first exact new frame and settled timing",
        endpoint,
        &pcm[endpoint..],
        &new[endpoint..],
    );
}

#[test]
fn inserting_a_limiter_warms_for_71_frames_then_overlaps_for_240() {
    check_ramp(false, 2119, 2358);
}

#[test]
fn removing_a_limiter_overlaps_immediately_for_240_frames() {
    check_ramp(true, 2048, 2287);
}

#[test]
fn inserting_a_limiter_preserves_the_shared_nonempty_master_ring() {
    let scene = Scene {
        longer_alignment: true,
        ..Scene::default()
    };
    let pcm = edited_pcm(ramp, false, scene);
    // Two Limiters on the silent branch keep Master at 142 frames in both lanes.
    // The program gets another 71 frames after its new Limiter, while the
    // sounding parallel feed keeps its warmed 142-frame ring on both sides.
    let delayed = |frames, pcm: Vec<Stereo>| {
        std::iter::repeat_n([0.0; 2], frames)
            .chain(pcm)
            .take(FRAMES)
            .collect::<Vec<_>>()
    };
    let old = delayed(2 * LOOKAHEAD, dry(ramp, None));
    let new = delayed(LOOKAHEAD, wet(ramp, EDIT, None));
    let first_valid = EDIT + 2 * LOOKAHEAD;
    let endpoint = first_valid + OVERLAP - 1;
    assert_pcm(
        "continued queued Master ring",
        0,
        &pcm[..first_valid],
        &old[..first_valid],
    );
    let expected = transition(&old, &new, first_valid);
    assert_near(
        "overlap with shared Master ring",
        first_valid,
        &pcm[first_valid..endpoint],
        &expected[first_valid..endpoint],
    );
    assert_pcm(
        "exact new output with shared Master ring",
        endpoint,
        &pcm[endpoint..],
        &new[endpoint..],
    );
}

#[test]
fn removing_a_limiter_drains_every_queued_parallel_marker() {
    fn markers(track: MixerTrackId, frame: usize) -> Stereo {
        if track == PARALLEL && (EDIT - LOOKAHEAD..EDIT).contains(&frame) {
            let marker = ramp(track, frame)[0];
            [marker, -marker]
        } else {
            [0.0; 2]
        }
    }
    let pcm = edited_pcm(markers, true, Scene::default());
    assert!(pcm[..EDIT].iter().all(|&s| s == [0.0; 2]));
    for (i, &actual) in pcm[EDIT..2119].iter().enumerate() {
        let source = EDIT - LOOKAHEAD + i;
        let marker = markers(PARALLEL, source)[0];
        let gain = (239 - i) as f32 / 240.0;
        assert!(
            actual[0] > 0.0 && actual[1] < 0.0,
            "lost queued marker from frame {source}"
        );
        assert_near(
            "descending old-lane weight",
            EDIT + i,
            &[actual],
            &[[gain * marker, -gain * marker]],
        );
    }
    assert!(pcm[2119..].iter().all(|&s| s == [0.0; 2]));
}

fn tone<const OPPOSED: bool>(track: MixerTrackId, frame: usize) -> Stereo {
    let turns = if OPPOSED { 0.5 } else { 1.0 };
    let angle = std::f64::consts::TAU * turns * (frame % LOOKAHEAD) as f64 / LOOKAHEAD as f64;
    let sign = if OPPOSED && (frame / LOOKAHEAD) % 2 == 1 {
        -1.0
    } else {
        1.0
    };
    if track == EDITED {
        let mid = (sign * 0.2 * libm::cos(angle)) as f32;
        [mid, mid]
    } else {
        let side = (sign * 0.2 * libm::sin(angle)) as f32;
        [side, -side]
    }
}

fn quadrature_level([l, r]: Stereo) -> f32 {
    let mid = (l + r) * 0.5;
    let side = (l - r) * 0.5;
    libm::sqrtf(mid * mid + side * side)
}

#[test]
fn overlaps_cancel_opposed_taps_and_keep_coincident_taps_at_unity() {
    for (removing, first_valid) in [(false, 2119), (true, 2048)] {
        let opposed = edited_pcm(tone::<true>, removing, Scene::default());
        let coincident = edited_pcm(tone::<false>, removing, Scene::default());
        for f in EDIT - 1..first_valid + OVERLAP {
            let elapsed_steps = f.saturating_add(1).saturating_sub(first_valid);
            let opposed_level = 0.2 * (1.0 - 2.0 * elapsed_steps as f32 / 240.0).abs();
            assert!(
                (quadrature_level(opposed[f]) - opposed_level).abs() <= ROUNDING,
                "opposed taps at {f}"
            );
            assert!(
                (quadrature_level(coincident[f]) - 0.2).abs() <= ROUNDING,
                "coincident taps at {f}"
            );
        }
        let midpoint = first_valid + 119;
        assert_eq!(
            quadrature_level(opposed[midpoint]),
            0.0,
            "midpoint {midpoint}"
        );
    }
}

#[test]
fn new_limiter_has_its_own_release_history_after_warmup_and_at_the_endpoint() {
    fn bursts(track: MixerTrackId, f: usize) -> Stereo {
        if track == PARALLEL {
            return [0.125, -0.125];
        }
        let mid = if (EDIT - 160..EDIT - 100).contains(&f) {
            2.0
        } else if (EDIT + 90..EDIT + 118).contains(&f) {
            1.15
        } else {
            0.25
        };
        [mid; 2]
    }
    let dry = dry(bursts, None);
    let cold = wet(bursts, EDIT, None);
    let hot = wet(bursts, 0, None);
    for f in [2119, 2358] {
        assert!(
            (cold[f][0] - hot[f][0]).abs() > 0.05,
            "release histories must differ at {f}"
        );
    }
    let pcm = edited_pcm(bursts, false, Scene::default());
    let expected = transition(&dry, &cold, 2119);
    assert_pcm("burst edit warmup", 0, &pcm[..2119], &dry[..2119]);
    assert_near(
        "release during overlap",
        2119,
        &pcm[2119..2358],
        &expected[2119..2358],
    );
    assert_pcm(
        "exact new gain and release trajectory",
        2358,
        &pcm[2358..],
        &cold[2358..],
    );
}

fn configured_limiter() -> Limiter {
    let mut limiter = Limiter::new(RATE);
    for (index, value) in LIMITER.into_iter().enumerate() {
        limiter.set_param(index as u32, value);
    }
    limiter
}

fn configured_delay(params: [f32; 9]) -> Delay {
    let mut delay = Delay::new(RATE);
    for (index, value) in params.into_iter().enumerate() {
        delay.set_param(index as u32, value);
    }
    assert_eq!(delay.latency_frames(), 0);
    delay
}

fn render_delay(input: &[Stereo]) -> Vec<Stereo> {
    render_delay_with(DELAY, input)
}

fn render_delay_with(params: [f32; 9], input: &[Stereo]) -> Vec<Stereo> {
    let mut delay = configured_delay(params);
    input
        .iter()
        .map(|&sample| effect_frame(&mut delay, sample))
        .collect()
}

#[test]
fn master_delay_processes_the_blend_once_and_keeps_its_tail_through_stop() {
    let scene = Scene {
        master_delay: true,
        stop: Some(STOP),
        ..Scene::default()
    };
    let dry = dry(ramp, scene.stop);
    let hot = wet(ramp, 0, scene.stop);
    let cold = wet(ramp, EDIT, scene.stop);
    for (removing, first_valid, endpoint, old, new, always_new) in [
        (false, 2119, 2358, &dry, &cold, &hot),
        (true, 2048, 2287, &hot, &dry, &dry),
    ] {
        let input = transition(old, new, first_valid);
        let expected = render_delay(&input);
        let always_new = render_delay(always_new);
        let tail = endpoint.max(STOP + LOOKAHEAD)..FRAMES;
        assert!(input[tail.clone()].iter().all(|&s| s == [0.0; 2]));
        assert!(
            expected[tail.clone()]
                .iter()
                .flatten()
                .any(|x| x.abs() > 0.001)
        );
        assert!(
            expected[tail.clone()]
                .iter()
                .zip(&always_new[tail])
                .any(|(a, b)| (a[0] - b[0]).abs() > 0.00001)
        );
        let pcm = edited_pcm(ramp, removing, scene);
        assert_pcm("surviving delay prefix", 0, &pcm[..EDIT], &expected[..EDIT]);
        assert_near(
            "one surviving delay with transitioned input and Stop",
            EDIT,
            &pcm[EDIT..],
            &expected[EDIT..],
        );
    }
}

const SUFFIX_STOP: usize = EDIT + 7 * BLOCK;

fn suffix_signal(track: MixerTrackId, frame: usize) -> Stereo {
    if track == PARALLEL {
        return ramp(track, frame);
    }
    let mid = 0.6 + frame as f32 / 16_384.0;
    let burst =
        (EDIT - 160..EDIT - 100).contains(&frame) || (EDIT + 23..EDIT + 201).contains(&frame);
    [mid + if burst { 1.15 } else { 0.0 }; 2]
}

fn assert_suffix_pdc(wet: bool, scene: Scene) {
    let mix = setup(wet, scene);
    let MixSetup::Controlled { mix, .. } = mix else {
        unreachable!();
    };
    let compiled = compile(&mix.mixer, Budget::default()).unwrap();
    let mut actual = vec![ActualLatency {
        insert: TRACK_DELAY,
        frames: configured_delay(DELAY).latency_frames(),
    }];
    if matches!(scene.second_survivor, Some(SecondSurvivor::Delay)) {
        actual.push(ActualLatency {
            insert: SECOND_SURVIVOR,
            frames: configured_delay(SECOND_DELAY).latency_frames(),
        });
    }
    if wet {
        actual.push(ActualLatency {
            insert: INSERT,
            frames: configured_limiter().latency_frames(),
        });
    }
    let plan = plan_latency(
        &compiled,
        &actual,
        PdcBudget {
            descriptors: 64,
            ring_samples: 1024,
            memory_bytes: 4096,
        },
    )
    .unwrap();
    let arrival = if wet { LOOKAHEAD as u64 } else { 0 };
    assert_eq!(plan.master_frames, arrival);
    assert!(plan.tracks.contains(&TrackArrival {
        track: EDITED,
        gather: 0,
        tap: arrival,
    }));
    for (track, frames) in [(EDITED, 0), (PARALLEL, arrival)] {
        assert!(plan.delays.contains(&PdcDelay {
            at: PdcPoint::Audible {
                track: MASTER,
                input: InputId::Main(track),
            },
            frames,
        }));
    }
    assert!(plan.delays.iter().all(|delay| match delay.at {
        PdcPoint::Stage { .. } => delay.frames == 0,
        PdcPoint::Detector { .. } => false,
        PdcPoint::Audible { .. } => true,
    }));
}

fn effect_frame(device: &mut impl Device, [left, right]: Stereo) -> Stereo {
    let (mut l, mut r) = ([left], [right]);
    device.process(&mut l, &mut r, None, &[]);
    [l[0], r[0]]
}

fn suffix_input(start: Option<usize>) -> Vec<Stereo> {
    let mut limiter = configured_limiter();
    (0..FRAMES)
        .map(|f| {
            let dry = source(suffix_signal, EDITED, f, Some(SUFFIX_STOP));
            match start {
                Some(start) if f >= start => effect_frame(&mut limiter, dry),
                Some(_) => [0.0; 2],
                None => dry,
            }
        })
        .collect()
}

fn suffix_parallel(start: Option<usize>) -> Vec<Stereo> {
    (0..FRAMES)
        .map(|f| {
            let frame = match start {
                Some(start) if f < start + LOOKAHEAD => return [0.0; 2],
                Some(_) => f - LOOKAHEAD,
                None => f,
            };
            source(suffix_signal, PARALLEL, frame, Some(SUFFIX_STOP))
        })
        .collect()
}

fn add_parallel(suffix: &[Stereo], parallel: &[Stereo]) -> Vec<Stereo> {
    suffix
        .iter()
        .zip(parallel)
        .map(|(&a, &b)| sum(a, b))
        .collect()
}

fn check_surviving_track_delay(removing: bool) {
    let scene = Scene {
        track_delay: true,
        stop: Some(SUFFIX_STOP),
        ..Scene::default()
    };
    assert_suffix_pdc(false, scene);
    assert_suffix_pdc(true, scene);
    let dry = suffix_input(None);
    let hot = suffix_input(Some(0));
    let cold = suffix_input(Some(EDIT));
    let dry_parallel = suffix_parallel(None);
    let hot_parallel = suffix_parallel(Some(0));
    let cold_parallel = suffix_parallel(Some(EDIT));
    let dry_mix = render(suffix_signal, false, false, scene, REGULAR);
    let hot_mix = render(suffix_signal, true, false, scene, REGULAR);
    assert_pcm(
        "fixed dry graph",
        0,
        &dry_mix,
        &add_parallel(&render_delay(&dry), &dry_parallel),
    );
    assert_pcm(
        "fixed latent graph",
        0,
        &hot_mix,
        &add_parallel(&render_delay(&hot), &hot_parallel),
    );
    let (old, new, old_parallel, new_parallel, old_mix, first_valid) = if removing {
        (&hot, &dry, &hot_parallel, &dry_parallel, &hot_mix, EDIT)
    } else {
        let valid = EDIT + LOOKAHEAD;
        assert!(cold[EDIT..valid].iter().all(|&s| s == [0.0; 2]));
        assert!(cold_parallel[EDIT..valid].iter().all(|&s| s == [0.0; 2]));
        assert!(cold[valid][0] > 0.0 && (cold[valid][0] - hot[valid][0]).abs() > 0.01);
        (&dry, &cold, &dry_parallel, &cold_parallel, &dry_mix, valid)
    };
    let endpoint = first_valid + OVERLAP - 1;
    let input = transition(old, new, first_valid);
    let suffix = render_delay(&input);
    let parallel = transition(old_parallel, new_parallel, first_valid);
    let expected = transition(
        &add_parallel(&suffix, old_parallel),
        &add_parallel(&suffix, new_parallel),
        first_valid,
    );
    let quiet = SUFFIX_STOP + LOOKAHEAD..FRAMES;
    assert!(input[quiet.clone()].iter().all(|&s| s == [0.0; 2]));
    assert!(parallel[quiet.clone()].iter().all(|&s| s == [0.0; 2]));
    assert!(
        suffix[quiet.clone()]
            .iter()
            .flatten()
            .any(|x| x.abs() > 0.01)
    );

    // The echo reads the common pre-overlap history throughout the ramp.
    // Two Delay outputs blended after processing can agree there to rounding.
    let unblended_input = [&old[..first_valid], &new[first_valid..]].concat();
    let post_delay_blend = transition(
        &render_delay(old),
        &render_delay(&unblended_input),
        first_valid,
    );
    assert!(
        suffix[quiet.clone()]
            .iter()
            .zip(&post_delay_blend[quiet])
            .any(|(once, late)| (once[0] - late[0]).abs() > 0.001)
    );

    let pcm = edited_pcm(suffix_signal, removing, scene);
    assert_pcm(
        "installed graph retains queued prefix",
        0,
        &pcm[..EDIT],
        &old_mix[..EDIT],
    );
    assert_pcm(
        "preserve old mix while the new input and marker ring warm",
        EDIT,
        &pcm[EDIT..first_valid],
        &old_mix[EDIT..first_valid],
    );
    assert_pcm(
        "overlap before the surviving Delay, with aligned parallel markers",
        first_valid,
        &pcm[first_valid..endpoint],
        &expected[first_valid..endpoint],
    );
    assert!(
        step(&pcm, EDIT) < 0.002,
        "install step {}",
        step(&pcm, EDIT)
    );
    for f in EDIT..EDIT + LOOKAHEAD {
        let [l, r] = pcm[f];
        assert!(
            ((l - r) * 0.5 - parallel[f][0]).abs() <= ROUNDING,
            "queued parallel marker at {f}"
        );
    }
    assert_pcm(
        "exact new input with surviving Delay history",
        endpoint,
        &pcm[endpoint..],
        &expected[endpoint..],
    );
}

#[test]
fn adding_a_limiter_before_a_surviving_delay_warms_then_overlaps() {
    check_surviving_track_delay(false);
}

#[test]
fn removing_a_limiter_before_a_surviving_delay_drains_then_keeps_its_tail() {
    check_surviving_track_delay(true);
}

fn check_two_survivors(removing: bool) {
    let scene = Scene {
        track_delay: true,
        second_survivor: Some(SecondSurvivor::Delay),
        stop: Some(SUFFIX_STOP),
        ..Scene::default()
    };
    assert_suffix_pdc(false, scene);
    assert_suffix_pdc(true, scene);
    let (old_start, new_start, first_valid) = if removing {
        (Some(0), None, EDIT)
    } else {
        (None, Some(EDIT), EDIT + LOOKAHEAD)
    };
    let endpoint = first_valid + OVERLAP - 1;
    let old = suffix_input(old_start);
    let new = suffix_input(new_start);
    let old_parallel = suffix_parallel(old_start);
    let new_parallel = suffix_parallel(new_start);
    let mixed = transition(&old, &new, first_valid);
    let first = render_delay(&mixed);
    let second = render_delay_with(SECOND_DELAY, &first);
    let parallel = transition(&old_parallel, &new_parallel, first_valid);
    let expected = transition(
        &add_parallel(&second, &old_parallel),
        &add_parallel(&second, &new_parallel),
        first_valid,
    );

    // Reset each Delay independently at adoption while retaining the other one's history.
    let first_reset = [&first[..EDIT], &render_delay(&mixed[EDIT..])].concat();
    let lost_first = render_delay_with(SECOND_DELAY, &first_reset);
    let lost_second = render_delay_with(SECOND_DELAY, &first[EDIT..]);
    for reset in [&lost_first[EDIT..], lost_second.as_slice()] {
        assert!(
            second[EDIT..endpoint]
                .iter()
                .zip(reset)
                .any(|(held, reset)| (held[0] - reset[0]).abs() > 0.001),
            "each pre-edit Delay history must be audible during the transition"
        );
    }

    let tail = SUFFIX_STOP + LOOKAHEAD..FRAMES;
    assert!(mixed[tail.clone()].iter().all(|&s| s == [0.0; 2]));
    assert!(parallel[tail.clone()].iter().all(|&s| s == [0.0; 2]));
    assert!(second[tail.clone()].iter().any(|s| s[0].abs() > 0.01));
    let second_only = render_delay_with(SECOND_DELAY, &mixed);
    let reversed = render_delay(&second_only);
    let switched = [&old[..EDIT], &new[EDIT..]].concat();
    let unblended = render_delay_with(SECOND_DELAY, &render_delay(&switched));
    for alternative in [&first, &second_only, &reversed, &unblended] {
        assert!(
            second[tail.clone()]
                .iter()
                .zip(&alternative[tail.clone()])
                .any(|(expected, other)| (expected[0] - other[0]).abs() > 0.001),
            "the tail must distinguish both Delays in order and the blended input"
        );
    }

    let pcm = edited_pcm(suffix_signal, removing, scene);
    assert_pcm(
        "old and buffered prefix",
        0,
        &pcm[..EDIT],
        &expected[..EDIT],
    );
    assert_pcm(
        "two surviving Delays receive one blended input during warm and overlap",
        EDIT,
        &pcm[EDIT..endpoint],
        &expected[EDIT..endpoint],
    );
    for f in EDIT..EDIT + LOOKAHEAD {
        let [l, r] = pcm[f];
        assert!(
            ((l - r) * 0.5 - parallel[f][0]).abs() <= ROUNDING,
            "parallel marker at {f}"
        );
    }
    assert_pcm(
        "exact unweighted endpoint and continued Delay tails after Stop",
        endpoint,
        &pcm[endpoint..],
        &expected[endpoint..],
    );
}

#[test]
fn adding_a_limiter_before_two_survivors_blends_once_and_keeps_both_tails() {
    check_two_survivors(false);
}

#[test]
fn removing_a_limiter_before_two_survivors_blends_once_and_keeps_both_tails() {
    check_two_survivors(true);
}

fn check_bypassed_surviving_delay(removing: bool) {
    let scene = Scene {
        track_delay: true,
        track_delay_bypassed: true,
        stop: Some(SUFFIX_STOP),
        ..Scene::default()
    };
    let (old_start, new_start, first_valid) = if removing {
        (Some(0), None, EDIT)
    } else {
        (None, Some(EDIT), EDIT + LOOKAHEAD)
    };
    let captured = transition(
        &suffix_input(old_start),
        &suffix_input(new_start),
        first_valid,
    );
    let expected = transition(
        &add_parallel(&captured, &suffix_parallel(old_start)),
        &add_parallel(&captured, &suffix_parallel(new_start)),
        first_valid,
    );
    let pcm = edited_pcm(suffix_signal, removing, scene);
    assert_pcm(
        "bypassed suffix uses the blended capture",
        0,
        &pcm,
        &expected,
    );
}

#[test]
fn adding_before_a_bypassed_surviving_delay_captures_the_blend() {
    check_bypassed_surviving_delay(false);
}

#[test]
fn removing_before_a_bypassed_surviving_delay_captures_the_blend() {
    check_bypassed_surviving_delay(true);
}

fn assert_consecutive_mix_edits(initial: MixSetup, mut next: MixSetup) {
    let (mut controller, mut processor) = engine_with(
        EngineConfig { sample_rate: RATE },
        state(suffix_signal, initial),
    );
    controller.send(Command::Play).unwrap();
    process_realtime(&mut processor, &mut [0.0; EDIT * 2]);
    assert_eq!(controller.set_mix(next.clone()), Ok(1));
    let MixSetup::Controlled { mix, .. } = &mut next else {
        unreachable!();
    };
    mix.gains[2].left = 0.5;
    assert_eq!(controller.set_mix(next), Ok(2));
    assert!(controller.mixer_meter(&[EDITED]).is_none());
    process_realtime(&mut processor, &mut [0.0; BLOCK * 2]);
    assert_eq!(controller.mixer_meter(&[EDITED]).unwrap().mix_revision, 2);
}

#[test]
fn surviving_delay_with_compensated_main_does_not_overlap() {
    let scene = Scene {
        track_delay: true,
        longer_alignment: true,
        stop: Some(SUFFIX_STOP),
        ..Scene::default()
    };
    let dry = suffix_input(None);
    let hot = suffix_input(Some(0));
    let cold = suffix_input(Some(EDIT));
    for (removing, old, new) in [(false, &dry, &cold), (true, &hot, &dry)] {
        let pcm = edited_pcm(suffix_signal, removing, scene);
        let program = render_delay(&[&old[..EDIT], &new[EDIT..]].concat());
        // The silent track sets the Master arrival at 142 in both graphs.
        // Ordinary adoption retains the parallel FIFO and starts a fresh edited FIFO.
        let old_delay = if removing { LOOKAHEAD } else { 2 * LOOKAHEAD };
        let new_delay = 3 * LOOKAHEAD - old_delay;
        let expected = (0..FRAMES)
            .map(|f| {
                let edited = if f < EDIT {
                    f.checked_sub(old_delay)
                } else {
                    f.checked_sub(new_delay).filter(|&t| t >= EDIT)
                }
                .map_or([0.0; 2], |t| program[t]);
                let parallel = f
                    .checked_sub(2 * LOOKAHEAD)
                    .map_or([0.0; 2], |t| source(suffix_signal, PARALLEL, t, scene.stop));
                sum(edited, parallel)
            })
            .collect::<Vec<_>>();
        assert_pcm(
            "ordinary install with compensated edited Main",
            0,
            &pcm,
            &expected,
        );
        assert_consecutive_mix_edits(setup(removing, scene), setup(!removing, scene));
    }
}

#[test]
fn surviving_slot_with_actual_latency_allows_consecutive_ordinary_edits() {
    let setup = |enabled| {
        let scene = Scene {
            track_delay: true,
            ..Scene::default()
        };
        let mut result = setup(enabled, scene);
        let MixSetup::Controlled { mix, .. } = &mut result else {
            unreachable!();
        };
        let mut suffix = describe_builtin_insert(TRACK_DELAY, "limiter").unwrap();
        suffix.memory_bytes = 0;
        *mix.mixer.tracks[1].inserts.last_mut().unwrap() = suffix;
        let device = mix.devices.last_mut().unwrap();
        assert_eq!(device.insert, TRACK_DELAY);
        device.kind = "limiter".into();
        device.params = LIMITER.to_vec();
        result
    };
    for removing in [false, true] {
        assert_consecutive_mix_edits(setup(removing), setup(!removing));
    }
}

#[test]
fn two_survivors_with_only_the_second_latent_allow_consecutive_ordinary_edits() {
    let scene = Scene {
        track_delay: true,
        second_survivor: Some(SecondSurvivor::Limiter),
        ..Scene::default()
    };
    for removing in [false, true] {
        assert_consecutive_mix_edits(setup(removing, scene), setup(!removing, scene));
    }
}

#[test]
fn outgoing_send_from_the_edited_tap_retains_ordinary_adoption_even_at_zero_gain() {
    let dry = dry(ramp, None);
    let cold = wet(ramp, EDIT, None);
    let hot = wet(ramp, 0, None);
    for tap in [Tap::PreFader, Tap::PostFader] {
        let scene = Scene {
            send: Some(tap),
            ..Scene::default()
        };
        for (removing, old, new) in [(false, &dry, &cold), (true, &hot, &dry)] {
            let pcm = edited_pcm(ramp, removing, scene);
            assert_pcm(
                "ordinary old prefix with an outgoing send",
                0,
                &pcm[..EDIT],
                &old[..EDIT],
            );
            assert_pcm(
                "ordinary new graph with an outgoing send",
                EDIT,
                &pcm[EDIT..],
                &new[EDIT..],
            );
        }
    }
}

#[test]
fn adding_drive_at_zero_actual_latency_keeps_consecutive_mixer_edits_admissible() {
    let scene = Scene::default();
    let mut with_drive = setup(true, scene);
    let MixSetup::Controlled { mix, .. } = &mut with_drive else {
        unreachable!();
    };
    let mut drive = describe_builtin_insert(INSERT, "drive").unwrap();
    assert!(drive.latency_frames > 0);
    drive.memory_bytes = 0;
    mix.mixer.tracks[1].inserts[0] = drive;
    mix.devices[0].kind = "drive".into();
    mix.devices[0].params = vec![1.0, 6.0, 0.0, 1.0, 0.0, 0.0];
    let mut installed = Drive::new(RATE);
    for (index, &value) in mix.devices[0].params.iter().enumerate() {
        installed.set_param(index as u32, value);
    }
    assert_eq!(installed.latency_frames(), 0);

    let mut next = with_drive.clone();
    let MixSetup::Controlled { mix, .. } = &mut next else {
        unreachable!();
    };
    mix.gains[2].left = 0.5;
    let (mut controller, mut processor) = engine_with(
        EngineConfig { sample_rate: RATE },
        state(ramp, setup(false, scene)),
    );
    controller.send(Command::Play).unwrap();
    process_realtime(&mut processor, &mut [0.0; EDIT * 2]);
    assert_eq!(controller.set_mix(with_drive), Ok(1));
    assert_eq!(controller.set_mix(next), Ok(2));
    assert!(controller.mixer_meter(&[EDITED]).is_none());
    process_realtime(&mut processor, &mut [0.0; BLOCK * 2]);
    assert_eq!(controller.mixer_meter(&[EDITED]).unwrap().mix_revision, 2);
}

#[test]
fn warmed_edits_hold_one_ticket_until_all_sound_off_retires_it() {
    for removing in [false, true] {
        let scene = Scene::default();
        let initial = setup(removing, scene);
        let changed = setup(!removing, scene);
        let (mut controller, mut processor) = engine_with(
            EngineConfig { sample_rate: RATE },
            state(ramp, initial.clone()),
        );
        assert!(controller.mixer_meter(&[EDITED]).is_none());
        controller.send(Command::Play).unwrap();
        process_realtime(&mut processor, &mut [0.0; EDIT * 2]);
        assert_eq!(controller.set_mix(changed), Ok(1));
        assert!(controller.mixer_meter(&[EDITED]).is_none());
        assert_eq!(controller.set_mix(initial.clone()), Err(ControlError::Busy));
        let mut block = [0.0; BLOCK * 2];
        process_realtime(&mut processor, &mut block);
        assert!(block.iter().any(|sample| *sample != 0.0));
        assert_eq!(controller.mixer_meter(&[EDITED]).unwrap().mix_revision, 1);
        assert_eq!(controller.set_mix(initial.clone()), Err(ControlError::Busy));
        assert_eq!(controller.mix_revision(), 1);
        controller.send(Command::AllSoundOff).unwrap();
        process_realtime(&mut processor, &mut block);
        assert_eq!(controller.set_mix(initial), Ok(2));
        assert!(controller.mixer_meter(&[EDITED]).is_none());
        process_realtime(&mut processor, &mut block);
        assert_eq!(controller.mixer_meter(&[EDITED]).unwrap().mix_revision, 2);
    }
}

fn ramping_mix(wet: bool) -> MixSetup {
    let mut setup = setup(wet, Scene::default());
    let MixSetup::Controlled { mix, controls } = &mut setup else {
        unreachable!();
    };
    mix.gains[1].left = 0.25;
    mix.gains[1].right = 0.75;
    controls.muted_tracks.push(PARALLEL);
    setup
}

fn control_lane(wet_since: Option<usize>) -> Vec<Stereo> {
    let mut limiter = Limiter::new(RATE);
    for (index, value) in LIMITER.into_iter().enumerate() {
        limiter.set_param(index as u32, value);
    }
    (0..FRAMES)
        .map(|frame| {
            let step = (frame + 1).saturating_sub(EDIT - BLOCK).min(OVERLAP) as f64;
            let position = step / OVERLAP as f64;
            let [l, r] = ramp(EDITED, frame);
            let mut parallel = ramp(PARALLEL, frame);
            let (mut l, mut r) = ([l], [r]);
            if let Some(start) = wet_since {
                if frame >= start {
                    limiter.process(&mut l, &mut r, None, &[]);
                }
                parallel = if frame >= start + LOOKAHEAD {
                    ramp(PARALLEL, frame - LOOKAHEAD)
                } else {
                    [0.0; 2]
                };
            }
            let left = l[0] * (1.0 - 0.75 * position) as f32;
            let right = r[0] * (1.0 - 0.25 * position) as f32;
            let gate = (1.0 - position) as f32;
            // Each gate runs at the Master gather clock, after the parallel FIFO.
            sum([left, right], [parallel[0] * gate, parallel[1] * gate])
        })
        .collect()
}

#[test]
fn both_lanes_use_one_in_flight_fader_and_one_post_compensation_gate() {
    for removing in [false, true] {
        let initial = setup(removing, Scene::default());
        let (mut controller, mut processor) =
            engine_with(EngineConfig { sample_rate: RATE }, state(ramp, initial));
        controller.send(Command::Play).unwrap();
        let mut out = vec![0.0; FRAMES * 2];
        process_realtime(&mut processor, &mut out[..2 * (EDIT - BLOCK)]);
        assert_eq!(controller.set_mix(ramping_mix(removing)), Ok(1));
        process_realtime(&mut processor, &mut out[2 * (EDIT - BLOCK)..2 * EDIT]);
        assert_eq!(controller.set_mix(ramping_mix(!removing)), Ok(2));
        process_realtime(&mut processor, &mut out[2 * EDIT..]);
        let dry = control_lane(None);
        let (old, new, first_valid) = if removing {
            (control_lane(Some(0)), dry, EDIT)
        } else {
            (dry, control_lane(Some(EDIT)), EDIT + LOOKAHEAD)
        };
        let expected = transition(&old, &new, first_valid);
        assert_near(
            "fader and gate trajectories",
            EDIT - BLOCK,
            &out.as_chunks::<2>().0[EDIT - BLOCK..],
            &expected[EDIT - BLOCK..],
        );
    }
}

#[cfg(feature = "test-hooks")]
#[test]
fn explicit_pool_uses_serial_for_each_edit_and_reclaims_the_worker_schedule() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    static BEFORE: AtomicUsize = AtomicUsize::new(0);
    static CLAIMS: AtomicUsize = AtomicUsize::new(0);
    fn job(job: usize, slot: usize) {
        if slot != 0 {
            CLAIMS.fetch_add(1, Ordering::Release);
        } else if job == 0 {
            let before = BEFORE.load(Ordering::Acquire);
            let start = Instant::now();
            while CLAIMS.load(Ordering::Acquire) == before {
                assert!(
                    start.elapsed() < Duration::from_secs(5),
                    "worker rendezvous"
                );
                std::hint::spin_loop();
            }
        }
    }

    for removing in [false, true] {
        let config = EngineConfig { sample_rate: RATE };
        let initial = state(ramp, setup(removing, Scene::default()));
        let (mut serial, mut a) = engine_with(config, initial.clone());
        let (mut pool, mut b) =
            try_engine_with_mixer_pool_for_test(config, initial, None, job).unwrap();
        serial.send(Command::Play).unwrap();
        pool.send(Command::Play).unwrap();
        let mut expected = [0.0; BLOCK * 2];
        let mut actual = [0.0; BLOCK * 2];
        let mut compare = |expect_worker: bool| {
            let before = CLAIMS.load(Ordering::Acquire);
            BEFORE.store(before, Ordering::Release);
            process_realtime(&mut a, &mut expected);
            b.process(&mut actual, 2);
            assert_eq!(CLAIMS.load(Ordering::Acquire) > before, expect_worker);
            assert_eq!(actual.map(f32::to_bits), expected.map(f32::to_bits));
        };
        for _ in 0..EDIT / BLOCK {
            compare(true);
        }
        let update = setup(!removing, Scene::default());
        assert_eq!(pool.set_mix(update.clone()), Ok(1));
        assert_eq!(serial.set_mix(update), Ok(1));
        let frames = OVERLAP + if removing { 0 } else { LOOKAHEAD };
        for _ in 0..frames.div_ceil(BLOCK) {
            compare(false);
        }
        compare(true);
        assert!(pool.check_health().is_empty());
    }
}

#[test]
fn aligned_dry_histories_survive_both_terminal_edits() {
    fn bypassed(wet: bool) -> MixSetup {
        let mut setup = setup(
            wet,
            Scene {
                master_delay: true,
                ..Scene::default()
            },
        );
        let MixSetup::Controlled { mix, controls } = &mut setup else {
            unreachable!();
        };
        let suffix = mix
            .devices
            .iter_mut()
            .find(|d| d.insert == MASTER_DELAY)
            .unwrap();
        suffix.kind = "limiter".into();
        suffix.params = LIMITER.into();
        mix.mixer.tracks[0].inserts[0] = describe_builtin_insert(MASTER_DELAY, "limiter").unwrap();
        for bypass in &mut controls.bypass {
            bypass.bypassed = true;
        }
        setup
    }

    for removing in [false, true] {
        let (mut c, mut p) = engine_with(
            EngineConfig { sample_rate: RATE },
            state(ramp, bypassed(removing)),
        );
        c.send(Command::Play).unwrap();
        let mut out = vec![0.0; FRAMES * 2];
        process_realtime(&mut p, &mut out[..EDIT * 2]);
        assert_eq!(c.set_mix(bypassed(!removing)), Ok(1));
        process_realtime(&mut p, &mut out[EDIT * 2..]);

        let dry = dry(ramp, None);
        let wet: Vec<_> = (0..FRAMES)
            .map(|f| f.checked_sub(LOOKAHEAD).map_or([0.0; 2], |i| dry[i]))
            .collect();
        let blended = if removing {
            transition(&wet, &dry, EDIT)
        } else {
            transition(&dry, &wet, EDIT + LOOKAHEAD)
        };
        let expected = [&[[0.0; 2]; LOOKAHEAD], &blended[..FRAMES - LOOKAHEAD]].concat();
        assert_pcm(
            "continued Master dry ring with an aligned terminal bypass",
            0,
            out.as_chunks::<2>().0,
            &expected,
        );
    }
}

#[cfg(feature = "test-hooks")]
#[test]
fn processor_fault_retires_a_warmed_terminal_latency_owner() {
    for removing in [false, true] {
        let initial = setup(removing, Scene::default());
        let next = setup(!removing, Scene::default());
        let (mut c, mut p) = engine_with(
            EngineConfig { sample_rate: RATE },
            state(ramp, initial.clone()),
        );
        c.send(Command::Play).unwrap();
        process_realtime(&mut p, &mut [0.0; EDIT * 2]);
        assert_eq!(c.set_mix(next), Ok(1));
        let mut out = [0.0; BLOCK * 2];
        process_realtime(&mut p, &mut out);
        assert_eq!(c.set_mix(initial.clone()), Err(ControlError::Busy));
        c.send(Command::InjectPanic).unwrap();
        p.process(&mut out, 2);
        assert_eq!(c.live().faults, 1);
        assert_eq!(out, [0.0; BLOCK * 2]);
        assert_eq!(c.set_mix(initial), Ok(2));
    }
}

const INSTRUMENT: ChannelId = ChannelId(1);

fn with_instrument(mut setup: MixSetup) -> MixSetup {
    let MixSetup::Controlled { mix, .. } = &mut setup else {
        unreachable!();
    };
    mix.mixer.sources.push(Source {
        id: SourceId::Channel(u64::from(INSTRUMENT.0)),
        destination: MASTER,
    });
    setup
}

#[test]
fn stable_instrument_alias_keeps_the_terminal_overlap() {
    for removing in [false, true] {
        let scene = Scene::default();
        let initial = with_instrument(setup(removing, scene));
        let next = with_instrument(setup(!removing, scene));
        let mut initial = state(ramp, initial);
        initial.channels.push(ChannelSetup::synth(
            INSTRUMENT,
            vec![],
            ChannelMix::default(),
        ));
        let (mut c, mut p) = engine_with(EngineConfig { sample_rate: RATE }, initial);
        c.send(Command::Play).unwrap();
        let mut out = vec![0.0; FRAMES * 2];
        process_realtime(&mut p, &mut out[..EDIT * 2]);
        assert_eq!(c.set_mix(next.clone()), Ok(1));
        process_realtime(&mut p, &mut out[EDIT * 2..(EDIT + BLOCK) * 2]);
        assert_eq!(c.set_mix(next), Err(ControlError::Busy));
        process_realtime(&mut p, &mut out[(EDIT + BLOCK) * 2..]);

        let dry = dry(ramp, None);
        let expected = if removing {
            transition(&wet(ramp, 0, None), &dry, EDIT)
        } else {
            transition(&dry, &wet(ramp, EDIT, None), EDIT + LOOKAHEAD)
        };
        assert_pcm(
            "continuity with a stable live instrument alias",
            EDIT,
            &out.as_chunks::<2>().0[EDIT..],
            &expected[EDIT..],
        );
    }
}

#[test]
fn a_reclaimed_instrument_alias_demotes_the_install_and_returns_its_ticket() {
    let scene = Scene::default();
    let mut initial = state(ramp, with_instrument(setup(true, scene)));
    initial.channels.push(ChannelSetup::sampler(
        INSTRUMENT,
        Some(Arc::new(SampleBuf {
            rate: RATE,
            l: vec![0.125; FRAMES],
            r: vec![0.125; FRAMES],
        })),
        vec![],
        ChannelMix::default(),
    ));
    let (mut c, mut p) = engine_with(EngineConfig { sample_rate: RATE }, initial.clone());
    let (mut held, mut held_p) = engine_with(EngineConfig { sample_rate: RATE }, initial);
    for (c, p) in [(&mut c, &mut p), (&mut held, &mut held_p)] {
        c.send(Command::Play).unwrap();
        c.send(Command::ChannelNote {
            channel: INSTRUMENT,
            key: 60,
            velocity: 1.0,
            on: true,
            id: NoteId(1),
        })
        .unwrap();
        process_realtime(p, &mut [0.0; (EDIT - BLOCK * 4) * 2]);
        c.remove_channel(INSTRUMENT).unwrap();
        process_realtime(p, &mut [0.0; BLOCK * 4 * 2]);
        assert!(c.check_health().is_empty());
    }
    let next = with_instrument(setup(false, scene));
    assert_eq!(c.set_mix(next.clone()), Ok(1));
    assert_eq!(c.set_mix(next.clone()), Err(ControlError::Busy));
    let mut out = [0.0; BLOCK * 2];
    let mut old = [0.0; BLOCK * 2];
    process_realtime(&mut p, &mut out);
    process_realtime(&mut held_p, &mut old);
    assert_ne!(
        old.as_chunks::<2>().0[0],
        wet(ramp, 0, None)[EDIT],
        "the old alias still had PCM queued at Master"
    );
    assert_pcm(
        "ordinary removal with mismatched live aliases",
        EDIT,
        out.as_chunks::<2>().0,
        &dry(ramp, None)[EDIT..EDIT + BLOCK],
    );
    assert_eq!(c.set_mix(next), Ok(2));
}
