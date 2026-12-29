//! Offline evidence for a fixed-Master edit that moves a keyed compressor's input age.

use std::{ops::Range, sync::Arc};

use assert_no_alloc::{AllocDisabler, assert_no_alloc};
use grooviq_dsp::{Device, comp::Comp, limiter::Limiter};
use grooviq_engine::{mixer::*, *};

#[global_allocator]
static ALLOC: AllocDisabler = AllocDisabler;

type Frame = [f32; 2];

const RATE: f32 = 48_000.0;
const EDIT: usize = 4096;
const QUEUED: usize = 17;
const FADE: usize = 240;
const INSTALL: usize = EDIT + FADE.div_ceil(BLOCK) * BLOCK;
const FRAMES: usize = 6144;
const LOOK: usize = 71;
const MASTER_AGE: usize = 2 * LOOK;
const PROGRAM: MixerTrackId = MixerTrackId(1);
const KEY: MixerTrackId = MixerTrackId(2);
const ANCHOR: MixerTrackId = MixerTrackId(3);
const MARKER: MixerTrackId = MixerTrackId(4);
const COMP: InsertId = InsertId(10);
const KEY_LIMITER: InsertId = InsertId(20);
const ANCHOR_LIMITERS: [InsertId; 2] = [InsertId(30), InsertId(31)];
const LIMITER: [f32; 3] = [0.0, -0.3, 60.0];
const REGULAR: &[usize] = &[BLOCK];
const IRREGULAR: &[usize] = &[1, 97, 13, 184, 3, 65, 29];

fn program(n: usize) -> Frame {
    // The stereo ratio identifies the frame independently of the linked gain.
    [0.125 + n as f32 / 32768.0, -0.1875]
}

fn key(n: usize) -> Frame {
    let burst = n < EDIT - 96 || (EDIT + 19..EDIT + 101).contains(&n);
    let scale = if burst { 1.0 } else { 0.015625 };
    let l = 0.25 + (n % 127) as f32 / 512.0;
    let r = 0.375 + (n % 89) as f32 / 256.0;
    [
        scale * if n % 32 < 16 { l } else { -l },
        scale * if n % 48 < 24 { -r } else { r },
    ]
}

fn marker(n: usize) -> Frame {
    let n = n as f32;
    [0.03125 + n / 262144.0, 0.0625 - n / 524288.0]
}

fn task_signal(track: MixerTrackId, n: usize, program_audible: bool) -> Frame {
    match track {
        PROGRAM if program_audible => program(n),
        KEY => key(n),
        MARKER => marker(n),
        _ => [0.0; 2],
    }
}

fn source(track: MixerTrackId) -> SourceId {
    SourceId::AudioTrack(track.0 as _)
}

fn audio(program_audible: bool) -> AudioSchedule {
    let total = FRAMES + BLOCK;
    let (assets, clips): (Vec<_>, Vec<_>) = [PROGRAM, KEY, MARKER]
        .into_iter()
        .map(|track| {
            let id = track.0 as u32;
            let (l, r) = (0..total)
                .map(|n| {
                    let [l, r] = task_signal(track, n, program_audible);
                    (l, r)
                })
                .unzip();
            (
                AudioAsset {
                    id,
                    source_rate: RATE as u32,
                    source_frames: total as u64,
                    decoded: Some(Arc::new(SampleBuf::try_new(RATE, l, r).unwrap())),
                },
                AudioClip {
                    id,
                    asset: id,
                    start_tick: 0,
                    source_start: 0,
                    source_end: total as u64,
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
    audio.with_tracks(&[(1, 1), (2, 2), (4, 4)]).unwrap()
}

fn comp_params() -> Vec<f32> {
    let mut params: Vec<_> = grooviq_dsp::param_spec("comp")
        .unwrap()
        .iter()
        .map(|p| p.2)
        .collect();
    params[0] = -24.0;
    params[2] = 0.15;
    params[3] = 5.0;
    params[7] = 1.0;
    params
}

fn setup(wet: bool) -> RoutedMix {
    let mut tracks: Vec<_> = [MASTER, PROGRAM, KEY, ANCHOR, MARKER]
        .into_iter()
        .map(|id| Track {
            id,
            output: (id != MASTER).then_some(MASTER),
            inserts: Vec::new(),
        })
        .collect();
    let mut devices = Vec::new();
    let comp = comp_params();
    for (enabled, track, insert, kind, params) in [
        (true, PROGRAM, COMP, "comp", comp.as_slice()),
        (wet, KEY, KEY_LIMITER, "limiter", LIMITER.as_slice()),
        (
            true,
            ANCHOR,
            ANCHOR_LIMITERS[0],
            "limiter",
            LIMITER.as_slice(),
        ),
        (
            true,
            ANCHOR,
            ANCHOR_LIMITERS[1],
            "limiter",
            LIMITER.as_slice(),
        ),
    ] {
        if enabled {
            let mut slot = describe_builtin_insert(insert, kind).unwrap();
            slot.memory_bytes = 0;
            tracks
                .iter_mut()
                .find(|t| t.id == track)
                .unwrap()
                .inserts
                .push(slot);
            devices.push(InsertDevice {
                insert,
                kind: kind.into(),
                seed: 0,
                params: params.to_vec(),
            });
        }
    }
    let mut sources = [PROGRAM, KEY, MARKER]
        .map(|track| Source {
            id: source(track),
            destination: track,
        })
        .to_vec();
    sources.extend([SystemSource::Tone, SystemSource::Synth].map(|sys| Source {
        id: SourceId::System(sys),
        destination: MASTER,
    }));
    RoutedMix {
        mixer: Mixer {
            tracks,
            sources,
            sidechains: vec![Sidechain {
                from: KEY,
                to: COMP,
                tap: Tap::PreFader,
            }],
            ..Mixer::default()
        },
        gains: vec![TrackGain {
            track: KEY,
            left: 0.0,
            right: 0.0,
        }],
        devices,
    }
}

fn check_plan(wet: bool) {
    let mix = setup(wet);
    let compiled = compile(
        &mix.mixer,
        Budget {
            block_frames: BLOCK as u32,
            ..Budget::default()
        },
    )
    .unwrap();
    let actual: Vec<_> = mix
        .devices
        .iter()
        .map(|binding| {
            let device =
                grooviq_dsp::create_insert(&binding.kind, RATE, binding.seed, &binding.params)
                    .unwrap();
            let frames = device.latency_frames();
            assert_eq!(
                frames,
                if binding.insert == COMP {
                    0
                } else {
                    LOOK as u32
                }
            );
            ActualLatency {
                insert: binding.insert,
                frames,
            }
        })
        .collect();
    let plan = plan_latency(
        &compiled,
        &actual,
        PdcBudget {
            descriptors: 128,
            ring_samples: 4096,
            memory_bytes: 64 << 10,
        },
    )
    .unwrap();
    let endpoints = |point, end| {
        let delay = plan.delays.iter().find(|d| d.at == point).unwrap().frames;
        (end - delay, end)
    };
    let arrival = |track| {
        let a = plan.tracks.iter().find(|a| a.track == track).unwrap();
        (a.gather, a.tap)
    };
    let age = if wet { LOOK as u64 } else { 0 };
    let master = MASTER_AGE as u64;
    let stage = endpoints(
        PdcPoint::Stage {
            track: PROGRAM,
            insert: COMP,
        },
        age,
    );
    let detector = endpoints(
        PdcPoint::Detector {
            track: PROGRAM,
            insert: COMP,
            input: InputId::Sidechain {
                from: KEY,
                insert: COMP,
                tap: Tap::PreFader,
            },
        },
        age,
    );
    let main = |from| {
        endpoints(
            PdcPoint::Audible {
                track: MASTER,
                input: InputId::Main(from),
            },
            master,
        )
    };
    assert_eq!(arrival(PROGRAM), (0, age));
    assert_eq!(arrival(KEY), (0, age));
    assert_eq!(arrival(ANCHOR), (0, master));
    assert_eq!(arrival(MARKER), (0, 0));
    assert_eq!(arrival(MASTER), (master, master));
    assert_eq!(plan.master_frames, master);
    assert_eq!(stage, (0, age));
    assert_eq!(detector, (age, age));
    assert_eq!(main(PROGRAM), (age, master));
    assert_eq!(main(KEY), (age, master));
    assert_eq!(main(ANCHOR), (master, master));
    assert_eq!(main(MARKER), (0, master));
    eprintln!(
        "plan wet={wet} actual={actual:?} program stage={stage:?} detector={detector:?} program Main={:?} marker Main={:?}",
        main(PROGRAM),
        main(MARKER)
    );
}

fn mix(routed: RoutedMix, controlled: bool) -> MixSetup {
    if !controlled {
        return MixSetup::Routed(routed);
    }
    let mut bypass: Vec<_> = routed
        .devices
        .iter()
        .map(|device| InsertBypass {
            insert: device.insert,
            bypassed: false,
        })
        .collect();
    bypass.sort_unstable_by_key(|target| target.insert);
    MixSetup::Controlled {
        mix: routed,
        controls: MixerControls {
            bypass,
            ..MixerControls::default()
        },
    }
}

fn fixture(mix: MixSetup, program_audible: bool) -> (Controller, AudioProcessor) {
    let state = EngineState {
        bpm: 120.0,
        playback_mode: PlaybackMode::Song,
        song: SongData {
            audio: audio(program_audible),
            end_tick: 960,
            end_frame: 48_000,
            frame_rate: RATE,
            ..SongData::default()
        },
        mix,
        ..EngineState::default()
    };
    let (mut controller, processor) = engine_with(EngineConfig { sample_rate: RATE }, state);
    assert!(controller.mixer_meter(&[MARKER]).is_none());
    (controller, processor)
}

fn pull(
    processor: &mut AudioProcessor,
    pcm: &mut Vec<Frame>,
    sizes: &mut impl Iterator<Item = usize>,
    until: usize,
) {
    let mut buffer = [0.0; 2 * 184];
    while pcm.len() < until {
        let len = sizes.next().unwrap().min(until - pcm.len());
        let out = &mut buffer[..len * 2];
        assert_no_alloc(|| {
            rtsan_standalone::realtime_enter();
            processor.process(out, 2);
            rtsan_standalone::realtime_exit();
        });
        pcm.extend_from_slice(out.as_chunks::<2>().0);
    }
}

fn render(
    wet: bool,
    edit: bool,
    program_audible: bool,
    partition: &[usize],
    controlled: bool,
) -> (Vec<Frame>, Option<usize>) {
    let (mut controller, mut processor) = fixture(mix(setup(wet), controlled), program_audible);
    controller.send(Command::Play).unwrap();
    let mut pcm = Vec::with_capacity(FRAMES);
    let mut sizes = partition.iter().copied().cycle();
    let mut installed = None;
    if edit {
        pull(&mut processor, &mut pcm, &mut sizes, EDIT - QUEUED);
        let before = controller.mixer_meter(&[MARKER]).unwrap();
        assert_eq!((before.mix_revision, before.frames), (0, EDIT as u64));
        assert_eq!(controller.set_mix(mix(setup(!wet), controlled)), Ok(1));
        assert_eq!(controller.mix_revision(), 1);
        assert!(controller.mixer_meter(&[MARKER]).is_none());
        pull(&mut processor, &mut pcm, &mut sizes, EDIT);
        assert_eq!(controller.live().frames, EDIT as u64);
        assert!(controller.mixer_meter(&[MARKER]).is_none());
        for start in (EDIT..FRAMES).step_by(BLOCK) {
            pull(&mut processor, &mut pcm, &mut sizes, start + 1);
            if let Some(after) = controller.mixer_meter(&[MARKER]) {
                assert_eq!(
                    (after.mix_revision, after.frames),
                    (1, (start + BLOCK) as u64)
                );
                installed = Some(start);
                break;
            }
        }
        assert!(installed.is_some(), "revision 1 never published");
    }
    pull(&mut processor, &mut pcm, &mut sizes, FRAMES);
    let live = controller.live();
    assert_eq!(
        (live.frames, live.guard_hits, live.faults),
        (FRAMES as u64, 0, 0)
    );
    assert!(live.playing);
    assert!(controller.check_health().is_empty());
    (pcm, installed)
}

fn configure(device: &mut impl Device, params: &[f32]) {
    for (index, &value) in params.iter().enumerate() {
        device.set_param(index as u32, value);
    }
}

fn limited_key(start: usize) -> Vec<Frame> {
    let mut limiter = Limiter::new(RATE);
    configure(&mut limiter, &LIMITER);
    (0..FRAMES)
        .map(|n| {
            if n < start {
                return [0.0; 2];
            }
            let [l, r] = key(n);
            let (mut l, mut r) = ([l], [r]);
            limiter.process(&mut l, &mut r, None, &[]);
            [l[0], r[0]]
        })
        .collect()
}

#[derive(Clone, Copy)]
enum History {
    Retained,
    Reset,
    WrongKeyAge,
}

fn direct_comp(pair: impl Fn(usize) -> (Frame, Frame), reset_at: Option<usize>) -> Vec<Frame> {
    let mut comp = Comp::new(RATE);
    configure(&mut comp, &comp_params());
    (0..FRAMES)
        .map(|n| {
            if reset_at == Some(n) {
                comp.reset();
            }
            let ([l, r], [kl, kr]) = pair(n);
            let (mut l, mut r) = ([l], [r]);
            comp.process(&mut l, &mut r, Some((&[kl], &[kr])), &[]);
            [l[0], r[0]]
        })
        .collect()
}

fn edited_reference(old_wet: bool, install: usize, fade: bool, history: History) -> Vec<Frame> {
    let start = if old_wet { 0 } else { install };
    let wet_key = limited_key(start);
    let stage = direct_comp(
        |n| {
            let wet = if n < install { old_wet } else { !old_wet };
            let floor = if n < install { 0 } else { install };
            let age = if wet { LOOK } else { 0 };
            let p = n
                .checked_sub(age)
                .filter(|&f| f >= floor)
                .map_or([0.0; 2], program);
            let k = if n >= install && matches!(history, History::WrongKeyAge) {
                if wet { key(n) } else { wet_key[n] }
            } else if wet {
                wet_key[n]
            } else {
                key(n)
            };
            (p, k)
        },
        matches!(history, History::Reset).then_some(install),
    );
    let ramp_in = install + MASTER_AGE;
    (0..FRAMES)
        .map(|n| {
            let wet = if n < install { old_wet } else { !old_wet };
            let fifo = if wet { LOOK } else { MASTER_AGE };
            let weight = if !fade {
                1.0
            } else if n < install {
                (install - n - 1).min(FADE) as f64 / FADE as f64
            } else if n < ramp_in {
                0.0
            } else {
                (n - ramp_in + 1).min(FADE) as f64 / FADE as f64
            };
            let program = n
                .checked_sub(fifo)
                .filter(|&f| n < install || f >= install)
                .map_or([0.0; 2], |f| stage[f]);
            add(
                program.map(|x| (f64::from(x) * weight) as f32),
                delayed_marker(n),
            )
        })
        .collect()
}

fn gather(stage: &[Frame], index: impl Fn(usize) -> Option<usize>) -> Vec<Frame> {
    (0..FRAMES)
        .map(|n| add(index(n).map_or([0.0; 2], |i| stage[i]), delayed_marker(n)))
        .collect()
}

fn delayed_marker(n: usize) -> Frame {
    n.checked_sub(MASTER_AGE).map_or([0.0; 2], marker)
}

fn add([l, r]: Frame, [ml, mr]: Frame) -> Frame {
    [l + ml, r + mr]
}

fn first_difference(a: &[Frame], b: &[Frame], mut range: Range<usize>) -> Option<usize> {
    range.find(|&i| a[i].map(f32::to_bits) != b[i].map(f32::to_bits))
}

fn same(label: &str, a: &[Frame], b: &[Frame], range: Range<usize>) {
    if let Some(n) = first_difference(a, b, range) {
        panic!("{label}, frame {n}: {:?} != {:?}", a[n], b[n]);
    }
}

#[test]
fn keyed_stage_timing_edit_fades_only_the_retained_program_at_fixed_master_age() {
    check_plan(false);
    check_plan(true);
    let continuous_stage = direct_comp(|n| (program(n), key(n)), None);
    let continuous = gather(&continuous_stage, |n| n.checked_sub(MASTER_AGE));
    let marker_reference: Vec<_> = (0..FRAMES).map(delayed_marker).collect();
    let first_in = INSTALL + MASTER_AGE;
    for start in [0, INSTALL] {
        let wet = limited_key(start);
        let expected: Vec<_> = (0..FRAMES)
            .map(|n| {
                n.checked_sub(LOOK)
                    .filter(|&f| f >= start)
                    .map_or([0.0; 2], key)
            })
            .collect();
        same(
            "unity Limiter and measured key age",
            &wet,
            &expected,
            0..FRAMES,
        );
    }
    for old_wet in [false, true] {
        let reference = edited_reference(old_wet, INSTALL, true, History::Retained);
        let reset = edited_reference(old_wet, INSTALL, true, History::Reset);
        let wrong = edited_reference(old_wet, INSTALL, true, History::WrongKeyAge);
        assert!(first_difference(&reference, &reset, first_in..FRAMES).is_some());
        assert!(first_difference(&reference, &wrong, first_in..FRAMES).is_some());
        for controlled in [false, true] {
            let (steady, _) = render(old_wet, false, true, REGULAR, controlled);
            same("steady paired reference", &steady, &continuous, 0..FRAMES);
            let (pcm, installed) = render(old_wet, true, true, REGULAR, controlled);
            let (irregular, irregular_install) = render(old_wet, true, true, IRREGULAR, controlled);
            assert_eq!(installed, Some(INSTALL));
            assert_eq!(installed, irregular_install);
            same("partition parity", &pcm, &irregular, 0..FRAMES);
            same("old PCM including buffered prefix", &pcm, &steady, 0..EDIT);
            same(
                "full PCM with retained compressor and aligned detector",
                &pcm,
                &reference,
                0..FRAMES,
            );
            same(
                "zero endpoint and full arrival hold",
                &pcm,
                &marker_reference,
                INSTALL - 1..first_in,
            );
            assert_eq!(
                first_difference(&pcm, &marker_reference, INSTALL..FRAMES),
                Some(first_in)
            );
            for partition in [REGULAR, IRREGULAR] {
                let (marker, marker_install) = render(old_wet, true, false, partition, controlled);
                assert_eq!(marker_install, installed);
                same(
                    "unaffected Master marker PCM",
                    &marker,
                    &marker_reference,
                    0..FRAMES,
                );
            }
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum Outside {
    PostFader,
    RetargetKey,
    IncompatibleStage,
    SameLengthDetector,
    ExtraKey,
    ExtraConsumer,
    IndirectProgram,
    AudibleKey,
    MovingMaster,
    RampingKey,
    QueuedKey,
    BypassedComp,
    BypassedLimiter,
    RemoveBypassedLimiter,
}

impl Outside {
    fn setup(self, wet: bool) -> MixSetup {
        let mut routed = setup(wet);
        if matches!(self, Self::IncompatibleStage | Self::SameLengthDetector) {
            routed
                .mixer
                .tracks
                .iter_mut()
                .find(|t| t.id == ANCHOR)
                .unwrap()
                .output = Some(PROGRAM);
        }
        match self {
            Self::PostFader => routed.mixer.sidechains[0].tap = Tap::PostFader,
            Self::RetargetKey | Self::SameLengthDetector if wet => {
                routed.mixer.sidechains[0].from = MARKER;
            }
            Self::ExtraKey => routed.mixer.sidechains.push(Sidechain {
                from: MARKER,
                to: COMP,
                tap: Tap::PreFader,
            }),
            Self::ExtraConsumer => routed.mixer.sends.push(Send {
                id: SendId(1),
                from: KEY,
                to: MARKER,
                tap: Tap::PreFader,
                gain: 0.25,
            }),
            Self::IndirectProgram => {
                routed
                    .mixer
                    .tracks
                    .iter_mut()
                    .find(|t| t.id == PROGRAM)
                    .unwrap()
                    .output = Some(MARKER);
            }
            Self::AudibleKey => {
                routed.gains[0].left = 0.5;
                routed.gains[0].right = 0.5;
            }
            Self::MovingMaster => {
                routed
                    .mixer
                    .tracks
                    .iter_mut()
                    .find(|t| t.id == ANCHOR)
                    .unwrap()
                    .inserts
                    .clear();
                routed
                    .devices
                    .retain(|d| !ANCHOR_LIMITERS.contains(&d.insert));
            }
            _ => {}
        }
        let mut setup = mix(
            routed,
            matches!(
                self,
                Self::BypassedComp | Self::BypassedLimiter | Self::RemoveBypassedLimiter
            ),
        );
        if let MixSetup::Controlled { controls, .. } = &mut setup {
            for target in &mut controls.bypass {
                target.bypassed = match self {
                    Self::BypassedComp => target.insert == COMP,
                    Self::BypassedLimiter | Self::RemoveBypassedLimiter => {
                        target.insert == KEY_LIMITER
                    }
                    _ => false,
                };
            }
        }
        setup
    }

    fn mute_at(self) -> Option<usize> {
        match self {
            Self::RampingKey => Some(EDIT - BLOCK),
            // The fader has completed all 240 steps, but the 142-frame Main ring
            // still contains audible samples from inside the ramp.
            Self::QueuedKey => Some(EDIT - FADE.div_ceil(BLOCK) * BLOCK),
            _ => None,
        }
    }
}

fn outside_edit(case: Outside, force_ordinary: bool, check_ticket: bool) -> Vec<Frame> {
    let removing = matches!(case, Outside::RemoveBypassedLimiter);
    let mut initial = case.setup(removing);
    if case.mute_at().is_some() {
        let MixSetup::Routed(routed) = &mut initial else {
            unreachable!()
        };
        routed.gains[0].left = 0.5;
        routed.gains[0].right = 0.5;
    }
    let (mut controller, mut processor) = fixture(initial, true);
    controller.send(Command::Play).unwrap();
    let mut pcm = Vec::with_capacity(FRAMES);
    let mut sizes = IRREGULAR.iter().copied().cycle();
    if let Some(at) = case.mute_at() {
        pull(&mut processor, &mut pcm, &mut sizes, at);
        assert_eq!(controller.set_mix(case.setup(removing)), Ok(1));
    }
    pull(&mut processor, &mut pcm, &mut sizes, EDIT - QUEUED);
    let mut next = case.setup(!removing);
    if force_ordinary {
        // A new empty track disqualifies the transition independently. It sends
        // only zero to Master and leaves the tested detector and key PCM intact.
        const EMPTY: MixerTrackId = MixerTrackId(5);
        let routed = match &mut next {
            MixSetup::Routed(routed) | MixSetup::Controlled { mix: routed, .. } => routed,
            MixSetup::LegacyDirect => unreachable!(),
        };
        routed.mixer.tracks.push(Track {
            id: EMPTY,
            output: Some(MASTER),
            inserts: Vec::new(),
        });
    }
    let revision = controller.mix_revision() + 1;
    assert_eq!(controller.set_mix(next.clone()), Ok(revision), "{case:?}");
    if check_ticket && case.mute_at().is_none() {
        assert_eq!(
            controller.set_mix(next),
            Ok(revision + 1),
            "{case:?} reserved a ticket"
        );
        return pcm;
    }
    if check_ticket {
        assert_eq!(
            controller.set_mix(next.clone()),
            Err(ControlError::Busy),
            "{case:?}"
        );
    }
    pull(&mut processor, &mut pcm, &mut sizes, EDIT);
    assert!(controller.mixer_meter(&[MARKER]).is_none());
    pull(&mut processor, &mut pcm, &mut sizes, EDIT + 1);
    let meter = controller
        .mixer_meter(&[MARKER])
        .unwrap_or_else(|| panic!("{case:?}: ordinary edit missed the first editable block"));
    assert_eq!(
        (meter.mix_revision, meter.frames),
        (revision, (EDIT + BLOCK) as u64),
        "{case:?}"
    );
    if check_ticket {
        assert_eq!(
            controller.set_mix(next),
            Ok(revision + 1),
            "{case:?} retained a refused ticket"
        );
        return pcm;
    }
    pull(&mut processor, &mut pcm, &mut sizes, FRAMES);
    assert!(controller.check_health().is_empty());
    pcm
}

#[test]
fn ineligible_keyed_edits_keep_ordinary_pcm_and_release_any_unproven_ticket() {
    for case in [
        Outside::PostFader,
        Outside::RetargetKey,
        Outside::IncompatibleStage,
        Outside::SameLengthDetector,
        Outside::ExtraKey,
        Outside::ExtraConsumer,
        Outside::IndirectProgram,
        Outside::AudibleKey,
        Outside::MovingMaster,
        Outside::RampingKey,
        Outside::QueuedKey,
        Outside::BypassedComp,
        Outside::BypassedLimiter,
        Outside::RemoveBypassedLimiter,
    ] {
        let actual = outside_edit(case, false, false);
        let ordinary = outside_edit(case, true, false);
        same(
            &format!("{case:?} ordinary parity"),
            &actual,
            &ordinary,
            0..FRAMES,
        );
        outside_edit(case, false, true);
        if case.mute_at().is_some() {
            let at = EDIT - 1;
            let with_zero_key = edited_reference(false, EDIT, false, History::Retained);
            assert_ne!(
                actual[at], with_zero_key[at],
                "{case:?} has audible old key history"
            );
        }
    }
}
