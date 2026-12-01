use std::sync::Arc;

use grooviq_dsp::{Device, delay::Delay, limiter::Limiter};
use grooviq_engine::mixer::*;
use grooviq_engine::{
    AudioAsset, AudioClip, AudioSchedule, BLOCK, ChannelId, ChannelMix, ChannelSetup, Command,
    EngineConfig, EngineState, PlaybackMode, SampleBuf, SongData, SourceEdit, TimelineUpdate,
    engine_with,
};

type Stereo = [f32; 2];

const RATE: f32 = 48_000.0;
const FRAMES: usize = 1024;
const EDIT: usize = 512;
const FADE: usize = 240; // 5 ms at 48 kHz
const ENDPOINT: usize = EDIT + FADE - 1;
const BYPASS_EDIT: usize = 384;
const TAIL_PROBE: usize = EDIT + 384; // The 6 ms Delay has read from both routes' changed inputs.
const PROGRAM: MixerTrackId = MixerTrackId(1);
const OLD: MixerTrackId = MixerTrackId(2);
const NEW: MixerTrackId = MixerTrackId(3);
const BUS_GAIN: Stereo = [0.25, 0.5];
const POST_GAIN: Stereo = [0.5, 0.75];
const UNIFORM: &[usize] = &[64];
const IRREGULAR: &[usize] = &[13, 61, 2, 47, 31, 7, 64, 19, 53];
// Unsynced 6 ms with feedback and some dry signal. Its declared processing latency is zero.
const DELAY_PARAMS: [f32; 9] = [0.0, 4.0, 6.0, 0.5, 0.0, 20.0, 7000.0, 0.65, 140.0];

fn track(id: u64, output: Option<MixerTrackId>) -> Track {
    Track {
        id: MixerTrackId(id),
        output,
        inserts: vec![],
    }
}

fn source(id: u64, destination: MixerTrackId) -> Source {
    Source {
        id: SourceId::AudioTrack(id),
        destination,
    }
}

fn gain(track: MixerTrackId, [left, right]: Stereo) -> TrackGain {
    TrackGain { track, left, right }
}

fn scene(crowded: bool, delays: bool) -> RoutedMix {
    let mut tracks = vec![
        track(0, None),
        track(1, Some(OLD)),
        track(2, Some(MASTER)),
        track(3, Some(MASTER)),
    ];
    let sources = vec![source(1, PROGRAM)];
    if crowded {
        // Canonical new order can render OLD ahead of PROGRAM: 5 -> OLD and 6 -> 4 -> PROGRAM.
        tracks.extend([
            track(4, Some(PROGRAM)),
            track(5, Some(OLD)),
            track(6, Some(MixerTrackId(4))),
        ]);
    }
    let mut gains = vec![gain(NEW, BUS_GAIN)];
    let mut devices = vec![];
    if delays {
        gains.push(gain(PROGRAM, POST_GAIN));
        for track in &mut tracks[1..4] {
            let insert = delay_id(track.id);
            let descriptor = describe_builtin_insert(insert, "delay").unwrap();
            assert_eq!(descriptor.latency_frames, 0);
            track.inserts.push(descriptor);
            devices.push(InsertDevice {
                insert,
                kind: "delay".into(),
                seed: 0,
                params: DELAY_PARAMS.to_vec(),
            });
        }
    }
    RoutedMix {
        mixer: Mixer {
            tracks,
            sources,
            ..Mixer::default()
        },
        gains,
        devices,
    }
}

fn rerouted(old: &RoutedMix) -> RoutedMix {
    let mut new = old.clone();
    new.mixer.tracks[1].output = Some(NEW);
    new
}

fn assert_old_precedes_source(new: &RoutedMix) {
    let compiled = compile(&new.mixer, Budget::default()).unwrap();
    let level = |id| {
        compiled
            .levels
            .iter()
            .position(|row| row.contains(&id))
            .unwrap()
    };
    assert!(
        level(OLD) < level(PROGRAM),
        "candidate levels: {:?}",
        compiled.levels
    );
}

fn audio_schedule(clips: &[(u32, Vec<Stereo>)]) -> AudioSchedule {
    let mut assets = Vec::new();
    let mut entries = Vec::new();
    let mut routes = Vec::new();
    for (id, pcm) in clips {
        assert_eq!(pcm.len(), FRAMES);
        let id = *id;
        let (l, r) = pcm.iter().map(|&[l, r]| (l, r)).unzip();
        assets.push(AudioAsset {
            id,
            source_rate: RATE as u32,
            source_frames: FRAMES as u64,
            decoded: Some(Arc::new(SampleBuf { rate: RATE, l, r })),
        });
        entries.push(AudioClip {
            id,
            asset: id,
            start_tick: 0,
            source_start: 0,
            source_end: FRAMES as u64,
            gain: 1.0,
            reverse: false,
            fade_in: 0,
            fade_out: 0,
        });
        routes.push((id, u64::from(id)));
    }
    let (schedule, diagnostics) = AudioSchedule::build(assets, entries).unwrap();
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
    schedule.with_tracks(&routes).unwrap()
}

fn render(
    audio: &AudioSchedule,
    initial: MixSetup,
    edits: &[(usize, MixSetup)],
    partition: &[usize],
) -> Vec<Stereo> {
    render_with_options(audio, initial, edits, partition, None, None)
}

fn render_with_options(
    audio: &AudioSchedule,
    initial: MixSetup,
    edits: &[(usize, MixSetup)],
    partition: &[usize],
    compound_at: Option<usize>,
    channel: Option<ChannelSetup>,
) -> Vec<Stereo> {
    let (mut controller, mut processor) = engine_with(
        EngineConfig { sample_rate: RATE },
        EngineState {
            channels: channel.into_iter().collect(),
            playback_mode: PlaybackMode::Song,
            song: SongData {
                audio: audio.clone(),
                end_tick: 100_000,
                end_frame: 2_500_000,
                frame_rate: RATE,
                ..SongData::default()
            },
            ..EngineState::default()
        },
    );
    let watched = [PROGRAM];
    let mut revision = controller.set_mix(initial).unwrap();
    assert_eq!(revision, 1);
    controller.send(Command::Play).unwrap();
    let mut edits = edits.iter().peekable();
    let mut pcm = Vec::with_capacity(FRAMES);
    for frames in partition.iter().cycle() {
        let start = pcm.len();
        let mut check_install = start == 0;
        if let Some((_, mix)) = edits.next_if(|(at, _)| *at == start) {
            assert!(start.is_multiple_of(BLOCK));
            let accepted = if compound_at == Some(start) {
                let state = controller.state();
                controller.set_sources_and_mix(SourceEdit {
                    remove: vec![],
                    add: vec![],
                    timeline: Some(TimelineUpdate {
                        pattern: Box::new(state.pattern.clone()),
                        song: Box::new(state.song.clone()),
                        bpm: state.bpm,
                        mode: state.playback_mode,
                        region: state.song_loop,
                        remove_channel: None,
                    }),
                    mix: mix.clone(),
                })
            } else {
                controller.set_mix(mix.clone())
            }
            .unwrap();
            assert_eq!(accepted, revision + 1);
            assert_eq!(&controller.state().mix, mix);
            revision = accepted;
            check_install = true;
        }
        let end = (start + frames).min(edits.peek().map_or(FRAMES, |(at, _)| *at));
        if check_install {
            // The meter lease is keyed by revision. A fresh capture proves the
            // processor applied the edit at the intended block, beyond queue admission.
            assert!(controller.mixer_meter(&watched).is_none());
        }
        let mut buffer = [0.0; 2 * BLOCK];
        let stereo = &mut buffer[..2 * (end - start)];
        processor.process(stereo, 2);
        if check_install {
            let meter = controller
                .mixer_meter(&watched)
                .expect("rendered mix revision");
            assert_eq!(meter.mix_revision, revision);
            assert_eq!(meter.frames, (start + BLOCK) as u64);
            assert!(
                meter.tracks[0]
                    .peak
                    .iter()
                    .all(|&x| x.is_finite() && x > 0.0)
            );
            println!(
                "installed revision {revision} at {start}, source peak {:?}",
                meter.tracks[0].peak
            );
        }
        pcm.extend_from_slice(stereo.as_chunks::<2>().0);
        if end == FRAMES {
            break;
        }
    }
    assert!(edits.next().is_none());
    assert!(controller.check_health().is_empty());
    assert_eq!(controller.live().guard_hits, 0);
    pcm
}

fn ramp(frame: usize) -> Stereo {
    let t = frame as f32 / 16_384.0;
    [0.25 + t, -0.125 - t * 0.5]
}

fn program() -> Vec<Stereo> {
    (0..FRAMES).map(ramp).collect()
}

fn arriving(frame: usize) -> f32 {
    frame.saturating_add(1).saturating_sub(EDIT).min(FADE) as f32 / FADE as f32
}

fn stereo_scale(input: Stereo, gain: Stereo) -> Stereo {
    std::array::from_fn(|ch| input[ch] * gain[ch])
}

fn sum(a: Stereo, b: Stereo) -> Stereo {
    std::array::from_fn(|ch| a[ch] + b[ch])
}

fn stateless_reroute(tap: Stereo, frame: usize) -> Stereo {
    let arriving = arriving(frame);
    let old = stereo_scale(tap, [1.0 - arriving; 2]);
    let new = stereo_scale(stereo_scale(tap, [arriving; 2]), BUS_GAIN);
    sum(old, new)
}

fn assert_pcm(label: &str, frame_start: usize, actual: &[Stereo], expected: &[Stereo]) {
    assert_eq!(actual.len(), expected.len());
    for (i, (&a, &b)) in actual.iter().zip(expected).enumerate() {
        assert_eq!(
            a.map(f32::to_bits),
            b.map(f32::to_bits),
            "{label} at frame {}: observed {a:?}, expected {b:?}",
            frame_start + i,
        );
    }
}

#[test]
fn stateless_output_move_fades_for_240_frames_and_reaches_exact_new_route() {
    let source = program();
    let audio = audio_schedule(&[(1, source.clone())]);
    let old = scene(false, false);
    let new = MixSetup::Routed(rerouted(&old));
    let old = MixSetup::Routed(old);
    let steady_old = render(&audio, old.clone(), &[], UNIFORM);
    let steady_new = render(&audio, new.clone(), &[], UNIFORM);
    assert_pcm("steady old", 0, &steady_old, &source);
    let scaled: Vec<_> = source
        .iter()
        .map(|&sample| stereo_scale(sample, BUS_GAIN))
        .collect();
    assert_pcm("steady new", 0, &steady_new, &scaled);

    let edits = [(EDIT, new)];
    let actual = render(&audio, old.clone(), &edits, UNIFORM);
    let irregular = render(&audio, old, &edits, IRREGULAR);
    assert_pcm("callback partitions", 0, &actual, &irregular);
    assert_pcm("before install", 0, &actual[..EDIT], &steady_old[..EDIT]);
    assert_pcm(
        "new route endpoint",
        ENDPOINT,
        &actual[ENDPOINT..],
        &steady_new[ENDPOINT..],
    );

    let peak_excess: Stereo = std::array::from_fn(|ch| {
        (EDIT..=ENDPOINT + 1)
            .map(|f| {
                ((actual[f][ch] - actual[f - 1][ch]) - (steady_old[f][ch] - steady_old[f - 1][ch]))
                    .abs()
            })
            .fold(0.0, f32::max)
    });
    let bound = [0.000970936, 0.000323963];
    println!(
        "stateless edit old={:?}, new={:?}, observed={:?}; peak excess={peak_excess:?}, bound={bound:?}",
        steady_old[EDIT], steady_new[EDIT], actual[EDIT]
    );
    let envelope: Vec<_> = (EDIT..ENDPOINT)
        .map(|frame| stateless_reroute(source[frame], frame))
        .collect();
    assert_pcm(
        "complementary route weights",
        EDIT,
        &actual[EDIT..ENDPOINT],
        &envelope,
    );
    assert!(
        peak_excess[0] <= bound[0] && peak_excess[1] <= bound[1],
        "{peak_excess:?}"
    );
}

#[test]
fn crowded_old_bus_gathers_departing_main_in_canonical_order() {
    let mut old = scene(true, false);
    old.mixer
        .sources
        .extend([source(5, MixerTrackId(5)), source(2, OLD)]);
    let new = rerouted(&old);
    assert_old_precedes_source(&new);

    // Before the marker, Main(5) and Source(2) cancel at a magnitude for
    // which adding the departing Main(1) first rounds it away. After the
    // marker the old edge must carry the new tap, so skipping it or reading
    // a previous block's tap cannot pass.
    let marker = EDIT + 32;
    let mut source = vec![[1.0, -1.0]; FRAMES];
    source[marker..].fill([0.5, -0.75]);
    let large: Vec<_> = (0..FRAMES)
        .map(|f| {
            if f < marker {
                [33_554_432.0, -33_554_432.0]
            } else {
                [0.0; 2]
            }
        })
        .collect();
    let opposite = large.iter().map(|[l, r]| [-l, -r]).collect();
    let audio = audio_schedule(&[(1, source.clone()), (5, large), (2, opposite)]);
    let old = MixSetup::Routed(old);
    let new = MixSetup::Routed(new);
    let steady_old = render(&audio, old.clone(), &[], UNIFORM);
    let steady_new = render(&audio, new.clone(), &[], UNIFORM);
    assert_eq!(steady_old[EDIT], [0.0; 2]);
    assert_eq!(steady_old[marker], source[marker]);
    assert_eq!(steady_new[EDIT], [0.25, -0.5]);
    let edits = [(EDIT, new)];
    let actual = render(&audio, old.clone(), &edits, UNIFORM);
    let irregular = render(&audio, old, &edits, IRREGULAR);
    assert_pcm("crowded callback partitions", 0, &actual, &irregular);
    assert_pcm("crowded pre-edit", 0, &actual[..EDIT], &steady_old[..EDIT]);
    assert_pcm(
        "crowded endpoint",
        ENDPOINT,
        &actual[ENDPOINT..],
        &steady_new[ENDPOINT..],
    );
    let expected: Vec<_> = (EDIT..ENDPOINT)
        .map(|f| {
            let [l, r] = source[f];
            let w = arriving(f);
            let departing = if f < marker {
                [0.0; 2]
            } else {
                [l * (1.0 - w), r * (1.0 - w)]
            };
            sum(departing, stereo_scale([l * w, r * w], BUS_GAIN))
        })
        .collect();
    let appended = sum([1.0 - arriving(EDIT), -(1.0 - arriving(EDIT))], expected[0]);
    assert_ne!(expected[0], appended);
    println!(
        "crowded edit observed={:?}, ordered={:?}, append witness={appended:?}; marker observed={:?}, expected={:?}",
        actual[EDIT],
        expected[0],
        actual[marker],
        expected[marker - EDIT]
    );
    assert_pcm(
        "old bus ordered gather and live dependency",
        EDIT,
        &actual[EDIT..ENDPOINT],
        &expected,
    );
}

fn delay_id(track: MixerTrackId) -> InsertId {
    InsertId(10 + track.0)
}

fn delay_history(dry: &[Stereo]) -> Vec<Stereo> {
    let mut delay = Delay::new(RATE);
    for (i, value) in DELAY_PARAMS.into_iter().enumerate() {
        delay.set_param(i as u32, value);
    }
    assert_eq!(delay.latency_frames(), 0);
    let (mut l, mut r): (Vec<_>, Vec<_>) = dry.iter().map(|&[l, r]| (l, r)).unzip();
    for (l, r) in l.chunks_mut(23).zip(r.chunks_mut(23)) {
        delay.process(l, r, None, &[]);
    }
    l.into_iter().zip(r).map(|(l, r)| [l, r]).collect()
}

fn bypass_history(dry: &[Stereo], wet: &mut [Stereo], initially_dry: bool) {
    for (frame, (dry, wet)) in dry.iter().zip(wet).enumerate() {
        let progress = frame
            .saturating_add(1)
            .saturating_sub(BYPASS_EDIT)
            .min(FADE) as f64
            / FADE as f64;
        let dry_gain = if initially_dry {
            1.0 - progress
        } else {
            progress
        } as f32;
        let dry_gain = f64::from(dry_gain);
        *wet = std::array::from_fn(|ch| {
            (f64::from(wet[ch]) * (1.0 - dry_gain) + f64::from(dry[ch]) * dry_gain) as f32
        });
    }
}

// Build each full input history before running its DSP once. The oracle uses
// the real Delay, without a mixer plan, graph traversal or live transfer.
fn delay_oracle(route: impl Fn(usize) -> f32, controlled: bool) -> Vec<Stereo> {
    let dry = program();
    let mut post = delay_history(&dry);
    if controlled {
        bypass_history(&dry, &mut post, false);
    }
    let (old_input, new_input): (Vec<_>, Vec<_>) = post
        .into_iter()
        .enumerate()
        .map(|(frame, sample)| {
            let tap = stereo_scale(sample, POST_GAIN);
            let w = route(frame);
            let gathered = |weight| {
                if weight == 0.0 {
                    [0.0; 2]
                } else {
                    sum([0.0; 2], stereo_scale(tap, [weight; 2]))
                }
            };
            (gathered(1.0 - w), gathered(w))
        })
        .unzip();
    let mut old_output = delay_history(&old_input);
    if controlled {
        // OLD's Delay ran while initially bypassed, so its wet tail is already
        // warm when the bypass ramp and then the reroute begin.
        bypass_history(&old_input, &mut old_output, true);
    }
    old_output
        .into_iter()
        .zip(delay_history(&new_input))
        .map(|(old, new)| sum(sum([0.0; 2], old), stereo_scale(new, BUS_GAIN)))
        .collect()
}

fn controlled(mix: RoutedMix, source_bypassed: bool) -> MixSetup {
    MixSetup::Controlled {
        mix,
        controls: MixerControls {
            bypass: vec![
                InsertBypass {
                    insert: delay_id(PROGRAM),
                    bypassed: source_bypassed,
                },
                InsertBypass {
                    insert: delay_id(OLD),
                    bypassed: !source_bypassed,
                },
            ],
            ..MixerControls::default()
        },
    }
}

#[test]
fn destination_delays_receive_weighted_inputs_and_advance_once() {
    let audio = audio_schedule(&[(1, program())]);
    let old = scene(false, true);
    let new = MixSetup::Routed(rerouted(&old));
    let old = MixSetup::Routed(old);
    let steady_old = render(&audio, old.clone(), &[], UNIFORM);
    let steady_new = render(&audio, new.clone(), &[], UNIFORM);
    assert_pcm(
        "old Delay control",
        0,
        &steady_old,
        &delay_oracle(|_| 0.0, false),
    );
    assert_pcm(
        "new Delay control",
        0,
        &steady_new,
        &delay_oracle(|_| 1.0, false),
    );

    let expected = delay_oracle(arriving, false);
    assert_pcm("oracle prefix", 0, &expected[..EDIT], &steady_old[..EDIT]);
    assert_ne!(
        expected[ENDPOINT], steady_new[ENDPOINT],
        "destination history must matter"
    );
    let w = arriving(EDIT);
    let output_blend = sum(
        stereo_scale(steady_old[EDIT], [1.0 - w; 2]),
        stereo_scale(steady_new[EDIT], [w; 2]),
    );
    assert_ne!(
        expected[EDIT], output_blend,
        "fixture must detect mixing downstream of the Delays"
    );

    let edits = [(EDIT, new)];
    let actual = render(&audio, old.clone(), &edits, UNIFORM);
    let irregular = render(&audio, old, &edits, IRREGULAR);
    assert_pcm("Delay callback partitions", 0, &actual, &irregular);
    assert_pcm("Delay prefix", 0, &actual[..EDIT], &steady_old[..EDIT]);
    println!(
        "Delay edit observed={:?}, expected={:?}, post-output blend={output_blend:?}; endpoint observed={:?}, expected={:?}, steady new={:?}",
        actual[EDIT], expected[EDIT], actual[ENDPOINT], expected[ENDPOINT], steady_new[ENDPOINT]
    );
    println!(
        "Delay tail at {TAIL_PROBE}: observed={:?}, expected={:?}, steady new={:?}",
        actual[TAIL_PROBE], expected[TAIL_PROBE], steady_new[TAIL_PROBE]
    );
    assert_pcm(
        "weighted history for each Delay",
        EDIT,
        &actual[EDIT..],
        &expected[EDIT..],
    );
}

const ALIGN: usize = 71;
const LIMITER_BUS: MixerTrackId = MixerTrackId(4);
const LIMITER: InsertId = InsertId(20);
const LIMITER_PARAMS: [f32; 3] = [6.0, -0.3, 60.0];

fn compensated_scene(sounding_limiter: bool) -> RoutedMix {
    let mut scene = scene(false, true);
    let mut bus = track(LIMITER_BUS.0, Some(MASTER));
    bus.inserts
        .push(describe_builtin_insert(LIMITER, "limiter").unwrap());
    scene.mixer.tracks.push(bus);
    if sounding_limiter {
        scene.mixer.sources.push(source(4, LIMITER_BUS));
    }
    scene.devices.push(InsertDevice {
        insert: LIMITER,
        kind: "limiter".into(),
        seed: 0,
        params: LIMITER_PARAMS.to_vec(),
    });
    scene
}

fn assert_equal_arrival_reroute(old: &RoutedMix, new: &RoutedMix) {
    let align = Limiter::new(RATE).latency_frames();
    assert_eq!(align as usize, ALIGN);
    let snapshot: Vec<_> = old
        .devices
        .iter()
        .map(|device| ActualLatency {
            insert: device.insert,
            frames: if device.insert == LIMITER { align } else { 0 },
        })
        .collect();
    for (mix, destination) in [(old, OLD), (new, NEW)] {
        let compiled = compile(&mix.mixer, Budget::default()).unwrap();
        let mut plan = plan_latency(
            &compiled,
            &snapshot,
            PdcBudget {
                descriptors: 32,
                ring_samples: 4 * ALIGN as u64,
                memory_bytes: 4096,
            },
        )
        .unwrap();
        assert_eq!(plan.master_frames, ALIGN as u64);
        plan.tracks.sort_unstable_by_key(|arrival| arrival.track);
        assert_eq!(
            plan.tracks,
            [
                (MASTER, align, align),
                (PROGRAM, 0, 0),
                (OLD, 0, 0),
                (NEW, 0, 0),
                (LIMITER_BUS, 0, align),
            ]
            .map(|(track, gather, tap)| TrackArrival {
                track,
                gather: u64::from(gather),
                tap: u64::from(tap),
            })
        );
        assert!(plan.delays.contains(&PdcDelay {
            at: PdcPoint::Audible {
                track: destination,
                input: InputId::Main(PROGRAM),
            },
            frames: 0,
        }));

        // The only rings span [0, ALIGN] from the same post-fader taps into Master.
        let master = compiled
            .tracks
            .iter()
            .find(|t| t.track.id == MASTER)
            .unwrap();
        let mut rings: Vec<_> = plan
            .delays
            .iter()
            .filter(|d| d.frames != 0)
            .copied()
            .collect();
        rings.sort_unstable_by_key(|d| d.at);
        assert_eq!(
            rings,
            [OLD, NEW].map(|bus| PdcDelay {
                at: PdcPoint::Audible {
                    track: MASTER,
                    input: InputId::Main(bus),
                },
                frames: ALIGN as u64,
            })
        );
        for bus in [OLD, NEW] {
            let feed = master
                .inputs
                .iter()
                .find(|input| input.id == InputId::Main(bus))
                .unwrap();
            assert_eq!(feed.from, Some(bus));
            assert_eq!(feed.tap, Tap::PostFader);
        }
    }
}

fn aligned(pcm: &[Stereo]) -> Vec<Stereo> {
    std::iter::repeat_n([0.0; 2], ALIGN)
        .chain(pcm.iter().copied())
        .take(FRAMES)
        .collect()
}

#[test]
fn moved_main_feed_with_delay_uses_ordinary_provenance() {
    let mut old = compensated_scene(false);
    for track in &mut old.mixer.tracks[..4] {
        track.inserts.clear();
    }
    old.devices.retain(|device| device.insert == LIMITER);
    // Both destinations already gather at ALIGN from the silent limiter. PROGRAM
    // itself arrives at zero, so either moved Main edge needs its own history.
    old.mixer.sends = [OLD, NEW]
        .into_iter()
        .enumerate()
        .map(|(i, to)| Send {
            id: SendId(i as u64),
            from: LIMITER_BUS,
            to,
            tap: Tap::PostFader,
            gain: 1.0,
        })
        .collect();
    let new = rerouted(&old);
    let mut ordinary = new.clone();
    ordinary.gains.push(gain(LIMITER_BUS, [0.5; 2]));
    let audio = audio_schedule(&[(1, program())]);
    let old = MixSetup::Routed(old);
    let new = MixSetup::Routed(new);
    let kept = render(&audio, old.clone(), &[], UNIFORM);
    let abrupt = render(
        &audio,
        old.clone(),
        &[(EDIT, MixSetup::Routed(ordinary))],
        UNIFORM,
    );
    let actual = render(&audio, old.clone(), &[(EDIT, new.clone())], IRREGULAR);
    assert!(
        kept[EDIT..EDIT + ALIGN]
            .iter()
            .any(|frame| *frame != [0.0; 2])
    );
    assert!(
        abrupt[EDIT..EDIT + ALIGN]
            .iter()
            .all(|frame| *frame == [0.0; 2])
    );
    assert_pcm(
        "moved feed loses its old queue",
        EDIT,
        &actual[EDIT..],
        &abrupt[EDIT..],
    );

    let (mut controller, _processor) = engine_with(
        EngineConfig { sample_rate: RATE },
        EngineState {
            mix: old.clone(),
            ..EngineState::default()
        },
    );
    controller.set_mix(new).unwrap();
    controller
        .set_mix(old)
        .expect("a delayed move never reserves a fade ticket");
}

#[test]
fn compensated_reroute_delays_the_once_run_destination_histories() {
    let audio = audio_schedule(&[(1, program())]);
    let old = compensated_scene(false);
    let new = rerouted(&old);
    assert_equal_arrival_reroute(&old, &new);

    // Disqualify the fade with a gain change on the silent limiter bus.
    let mut ordinary = new.clone();
    ordinary.gains.push(gain(LIMITER_BUS, [0.5; 2]));
    let old = MixSetup::Routed(old);
    let edits = [(EDIT, MixSetup::Routed(new))];
    let kept = render(&audio, old.clone(), &[], UNIFORM);
    let abrupt = render(
        &audio,
        old.clone(),
        &[(EDIT, MixSetup::Routed(ordinary))],
        UNIFORM,
    );
    let actual = render(&audio, old.clone(), &edits, UNIFORM);
    let irregular = render(&audio, old, &edits, IRREGULAR);
    let expected = aligned(&delay_oracle(arriving, false));
    let fade_at = EDIT + ALIGN;
    let endpoint = ENDPOINT + ALIGN;

    assert_pcm("compensated callback partitions", 0, &actual, &irregular);
    assert_pcm(
        "aligned old control",
        0,
        &kept,
        &aligned(&delay_oracle(|_| 0.0, false)),
    );
    assert_pcm(
        "ordinary install",
        0,
        &abrupt,
        &aligned(&delay_oracle(|f| f32::from(f >= EDIT), false)),
    );
    assert!(
        kept[EDIT..fade_at]
            .iter()
            .all(|sample| sample[0].abs() > 0.01)
    );
    assert_pcm(
        "compensated pre-edit PCM",
        0,
        &actual[..EDIT],
        &kept[..EDIT],
    );
    assert_pcm(
        "queued destination PCM",
        EDIT,
        &actual[EDIT..fade_at],
        &expected[EDIT..fade_at],
    );
    for frame in [fade_at, endpoint - 1, TAIL_PROBE + ALIGN] {
        assert_ne!(
            expected[frame], abrupt[frame],
            "route history witness at {frame}"
        );
    }
    let late_endpoint = delay_oracle(
        |frame| {
            if frame == ENDPOINT {
                arriving(frame - 1)
            } else {
                arriving(frame)
            }
        },
        false,
    );
    assert_ne!(expected[endpoint], late_endpoint[ENDPOINT]);

    assert_pcm(
        "delayed weighted destination histories",
        fade_at,
        &actual[fade_at..endpoint],
        &expected[fade_at..endpoint],
    );
    assert_pcm(
        "delayed destination endpoint and tail",
        endpoint,
        &actual[endpoint..],
        &expected[endpoint..],
    );
}

fn limiter_pcm(input: &[Stereo]) -> Vec<Stereo> {
    let mut limiter = Limiter::new(RATE);
    for (i, value) in LIMITER_PARAMS.into_iter().enumerate() {
        limiter.set_param(i as u32, value);
    }
    let (mut l, mut r): (Vec<_>, Vec<_>) = input.iter().map(|&[l, r]| (l, r)).unzip();
    limiter.process(&mut l, &mut r, None, &[]);
    l.into_iter().zip(r).map(|(l, r)| [l, r]).collect()
}

#[test]
fn compensated_controlled_reroute_keeps_the_bystander_limiter_dry_ring_and_ramp() {
    let bystander: Vec<_> = (0..FRAMES)
        .map(|f| [0.0625 + f as f32 / 32_768.0, -0.03125 - f as f32 / 65_536.0])
        .collect();
    let audio = audio_schedule(&[(1, program()), (4, bystander.clone())]);
    let setup = |mix: RoutedMix, bypassed| {
        let bypass = mix
            .devices
            .iter()
            .map(|device| InsertBypass {
                insert: device.insert,
                bypassed: device.insert == LIMITER && bypassed,
            })
            .collect();
        MixSetup::Controlled {
            mix,
            controls: MixerControls {
                bypass,
                ..MixerControls::default()
            },
        }
    };
    let old = compensated_scene(true);
    let new = rerouted(&old);
    assert_equal_arrival_reroute(&old, &new);
    let initial = setup(old.clone(), false);
    let toggle = (BYPASS_EDIT, setup(old, true));
    let kept = render(
        &audio,
        initial.clone(),
        std::slice::from_ref(&toggle),
        UNIFORM,
    );
    let edits = [toggle, (EDIT, setup(new, true))];
    let actual = render(&audio, initial.clone(), &edits, UNIFORM);
    let irregular = render(&audio, initial, &edits, IRREGULAR);

    // Run the limiter once, then mix its wet history with independently delayed
    // dry PCM. The edit is partway through the bystander's bypass ramp.
    let dry = aligned(&bystander);
    let wet = limiter_pcm(&bystander);
    let mut parallel = wet.clone();
    bypass_history(&dry, &mut parallel, false);
    let mut empty_dry_ring = dry.clone();
    empty_dry_ring[EDIT..EDIT + ALIGN].fill([0.0; 2]);
    let mut cleared = wet;
    bypass_history(&empty_dry_ring, &mut cleared, false);
    assert_ne!(parallel[EDIT], cleared[EDIT]);
    assert_ne!(parallel[EDIT], dry[EDIT]);
    let mix_with_bystander = |program: Vec<Stereo>| -> Vec<_> {
        aligned(&program)
            .into_iter()
            .zip(&parallel)
            .map(|(a, &b)| sum(a, b))
            .collect()
    };
    let expected = mix_with_bystander(delay_oracle(arriving, false));
    assert_pcm(
        "all-slots-opted-in bypass control",
        0,
        &kept,
        &mix_with_bystander(delay_oracle(|_| 0.0, false)),
    );
    assert_pcm("controlled callback partitions", 0, &actual, &irregular);
    assert_pcm("controlled pre-edit PCM", 0, &actual[..EDIT], &kept[..EDIT]);
    let bystander_only = (EDIT..EDIT + ALIGN)
        .filter(|&f| actual[f].map(f32::to_bits) == parallel[f].map(f32::to_bits))
        .count();
    println!(
        "controlled edit at {EDIT}: observed {:?}, queued and bystander {:?}, bystander alone {:?} ({bystander_only}/{ALIGN} queued frames)",
        actual[EDIT], expected[EDIT], parallel[EDIT]
    );
    assert_pcm(
        "controlled queued destination PCM and bystander dry ring",
        EDIT,
        &actual[EDIT..EDIT + ALIGN],
        &expected[EDIT..EDIT + ALIGN],
    );
    assert_pcm(
        "controlled delayed fade and tail",
        EDIT + ALIGN,
        &actual[EDIT + ALIGN..],
        &expected[EDIT + ALIGN..],
    );
}

#[test]
fn reordered_nodes_keep_two_live_bypass_ramps_and_warmed_delay_history() {
    let audio = audio_schedule(&[(1, program())]);
    let old = scene(true, true);
    let new = rerouted(&old);
    assert_old_precedes_source(&new);
    let initial = controlled(old.clone(), false);
    let toggle = (BYPASS_EDIT, controlled(old, true));
    let steady_old = render(
        &audio,
        initial.clone(),
        std::slice::from_ref(&toggle),
        UNIFORM,
    );
    assert_pcm(
        "live bypass control",
        0,
        &steady_old,
        &delay_oracle(|_| 0.0, true),
    );

    // OLD and PROGRAM exchange relative order. Their adjacent opted-in
    // bypass slots are both partway through opposite ramps at the route edit.
    let edits = [toggle, (EDIT, controlled(new, true))];
    let actual = render(&audio, initial.clone(), &edits, UNIFORM);
    let irregular = render(&audio, initial, &edits, IRREGULAR);
    assert_pcm("bypass callback partitions", 0, &actual, &irregular);
    assert_pcm("bypass prefix", 0, &actual[..EDIT], &steady_old[..EDIT]);

    let expected = delay_oracle(arriving, true);
    println!(
        "bypass edit observed={:?}, expected={:?}; endpoint observed={:?}, expected={:?}",
        actual[EDIT], expected[EDIT], actual[ENDPOINT], expected[ENDPOINT]
    );
    println!(
        "bypass tail at {TAIL_PROBE}: observed={:?}, expected={:?}",
        actual[TAIL_PROBE], expected[TAIL_PROBE]
    );
    assert_pcm(
        "two live bypass ramps and once-run wet histories",
        EDIT,
        &actual[EDIT..],
        &expected[EDIT..],
    );
}

#[test]
fn live_departing_and_surviving_gates_keep_their_trajectories() {
    const GATE_EDIT: usize = EDIT - BLOCK;
    const SEND_GAIN: f32 = 0.125;
    let mut scene = scene(true, false);
    scene.mixer.sends.push(Send {
        id: SendId(0),
        from: PROGRAM,
        to: MASTER,
        tap: Tap::PostFader,
        gain: SEND_GAIN,
    });
    let new = rerouted(&scene);
    assert_old_precedes_source(&new);
    let program = program();
    let audio = audio_schedule(&[(1, program.clone())]);
    let setup = |mix: &RoutedMix, open| MixSetup::Controlled {
        mix: mix.clone(),
        controls: MixerControls {
            muted_tracks: if open { vec![] } else { vec![PROGRAM] },
            ..MixerControls::default()
        },
    };
    for (before, after) in [(0.0, 1.0), (1.0, 0.0)] {
        let initial = setup(&scene, before == 1.0);
        let edits = [
            (GATE_EDIT, setup(&scene, after == 1.0)),
            (EDIT, setup(&new, after == 1.0)),
        ];
        let uniform = render(&audio, initial.clone(), &edits, UNIFORM);
        let irregular = render_with_options(&audio, initial, &edits, IRREGULAR, Some(EDIT), None);
        assert_pcm(
            "compound reroute with the same timeline",
            0,
            &irregular,
            &uniform,
        );

        let expected: Vec<_> = program
            .iter()
            .enumerate()
            .map(|(frame, &tap)| {
                let progress = frame.saturating_add(1).saturating_sub(GATE_EDIT).min(FADE);
                let old_gate = (before + (after - before) * progress as f64 / FADE as f64) as f32;
                let arriving = arriving(frame);
                let old_bus = stereo_scale(tap, [old_gate * (1.0 - arriving); 2]);
                let new_bus =
                    stereo_scale(stereo_scale(tap, [after as f32 * arriving; 2]), BUS_GAIN);
                let surviving_send = stereo_scale(tap, [SEND_GAIN * old_gate; 2]);
                sum(sum(sum([0.0; 2], old_bus), new_bus), surviving_send)
            })
            .collect();
        assert_pcm(
            "live outgoing and send gains with independent arriving gain",
            0,
            &uniform,
            &expected,
        );
    }
}

#[test]
fn master_mute_ramp_keeps_its_trajectory_across_the_reroute() {
    const GATE_EDIT: usize = EDIT - BLOCK;
    let old = scene(false, false);
    let new = rerouted(&old);
    let program = program();
    let audio = audio_schedule(&[(1, program.clone())]);
    let setup = |mix: &RoutedMix, muted| MixSetup::Controlled {
        mix: mix.clone(),
        controls: MixerControls {
            muted_tracks: if muted { vec![MASTER] } else { vec![] },
            ..MixerControls::default()
        },
    };
    for (before, after) in [(0.0, 1.0), (1.0, 0.0)] {
        let edits = [
            (GATE_EDIT, setup(&old, after == 0.0)),
            (EDIT, setup(&new, after == 0.0)),
        ];
        let actual = render(&audio, setup(&old, before == 0.0), &edits, IRREGULAR);
        let expected: Vec<_> = program
            .iter()
            .enumerate()
            .map(|(frame, &tap)| {
                let progress = frame.saturating_add(1).saturating_sub(GATE_EDIT).min(FADE);
                let gain = (before + (after - before) * progress as f64 / FADE as f64) as f32;
                stereo_scale(stateless_reroute(tap, frame), [gain; 2])
            })
            .collect();
        assert_pcm("live master gate", 0, &actual, &expected);
    }
}

#[test]
fn solo_compatible_reroute_accepts_a_channel_instance_alias() {
    let channel = ChannelId(1);
    let mut old = scene(false, false);
    old.mixer.sources.push(Source {
        id: SourceId::Channel(u64::from(channel.0)),
        destination: PROGRAM,
    });
    let new = rerouted(&old);
    let setup = |mix| MixSetup::Controlled {
        mix,
        controls: MixerControls {
            soloed_tracks: vec![MASTER],
            ..MixerControls::default()
        },
    };
    let program = program();
    let audio = audio_schedule(&[(1, program.clone())]);
    // Keep the installed sampler silent so the PCM oracle isolates the known program.
    // Controller::set_mix still prepares its instance alias in both routings.
    let sampler = ChannelSetup::sampler(channel, None, vec![], ChannelMix::default());
    let actual = render_with_options(
        &audio,
        setup(old),
        &[(EDIT, setup(new))],
        IRREGULAR,
        None,
        Some(sampler),
    );
    let expected: Vec<_> = program
        .iter()
        .enumerate()
        .map(|(frame, &tap)| stateless_reroute(tap, frame))
        .collect();
    assert_pcm("Solo and a channel-instance alias", 0, &actual, &expected);
}

#[test]
fn solo_eligibility_depends_on_surviving_gate_targets() {
    let old = scene(false, false);
    let new = rerouted(&old);
    let audio = audio_schedule(&[(1, program())]);
    let controlled = |mix, solo| MixSetup::Controlled {
        mix,
        controls: MixerControls {
            soloed_tracks: vec![solo],
            ..MixerControls::default()
        },
    };
    let old_pcm = render(&audio, MixSetup::Routed(old.clone()), &[], UNIFORM);
    let new_pcm = render(&audio, MixSetup::Routed(new.clone()), &[], UNIFORM);
    let compatible = render(
        &audio,
        controlled(old.clone(), MASTER),
        &[(EDIT, controlled(new.clone(), MASTER))],
        UNIFORM,
    );
    assert_pcm(
        "unchanged Solo gate targets allow the fade",
        EDIT,
        &compatible[EDIT..EDIT + 1],
        &[sum(
            stereo_scale(old_pcm[EDIT], [1.0 - arriving(EDIT); 2]),
            stereo_scale(new_pcm[EDIT], [arriving(EDIT); 2]),
        )],
    );
    // Soloing PROGRAM changes which of OLD and NEW may feed Master.
    let changed = render(
        &audio,
        controlled(old, PROGRAM),
        &[(EDIT, controlled(new, PROGRAM))],
        UNIFORM,
    );
    assert_pcm(
        "changed Solo gate targets use ordinary install",
        EDIT,
        &changed[EDIT..],
        &new_pcm[EDIT..],
    );
}
