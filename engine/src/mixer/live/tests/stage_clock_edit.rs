use super::*;
use crate::mixer::clock::LiveClock;
use grooviq_dsp::half_time::HalfTime;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering::Relaxed};

const EDITED: MixerTrackId = MixerTrackId(1);
const PARALLEL: MixerTrackId = MixerTrackId(2);
const LATENT: InsertId = InsertId(10);
const CLOCK: InsertId = InsertId(11);
const MASTER_LIMITER: InsertId = InsertId(12);
const PARALLEL_LIMITER: InsertId = InsertId(13);
const DRIVE: InsertId = InsertId(14);
const EDIT: u64 = 10 * BLOCK as u64;

fn realtime<T>(operation: impl FnOnce() -> T) -> T {
    rtsan_standalone::realtime_enter();
    let result = operation();
    rtsan_standalone::realtime_exit();
    result
}

fn setup(wet: bool, clock_track: MixerTrackId) -> MixSetup {
    let limiter = InsertDevice {
        insert: LATENT,
        kind: "limiter".into(),
        seed: 0,
        params: vec![],
    };
    // The test binds Half-time directly below. It does not need the #44 registry entry.
    let clock = InsertDevice {
        insert: CLOCK,
        kind: "delay".into(),
        seed: 0,
        params: vec![],
    };
    let slot =
        |device: &InsertDevice| describe_builtin_insert(device.insert, &device.kind).unwrap();
    let track = |id| Track {
        id,
        output: (id != MASTER).then_some(MASTER),
        inserts: (wet && id == EDITED)
            .then(|| slot(&limiter))
            .into_iter()
            .chain((id == clock_track).then(|| slot(&clock)))
            .collect(),
    };
    MixSetup::Routed(RoutedMix {
        mixer: Mixer {
            tracks: [MASTER, EDITED, PARALLEL].into_iter().map(track).collect(),
            sources: [
                (SourceId::System(SystemSource::Tone), EDITED),
                (SourceId::System(SystemSource::Synth), PARALLEL),
            ]
            .map(|(id, destination)| Source { id, destination })
            .to_vec(),
            ..Mixer::default()
        },
        gains: vec![],
        devices: wet.then_some(limiter).into_iter().chain([clock]).collect(),
    })
}

fn bind(setup: &MixSetup, extra_alias: bool) -> Box<LiveMix> {
    bind_with_clock_mix(setup, extra_alias, 0.0)
}

fn bind_with_clock_mix(setup: &MixSetup, extra_alias: bool, clock_mix: f32) -> Box<LiveMix> {
    let mut half_time = HalfTime::new(FADER_RATE);
    half_time.set_param(3, clock_mix);
    bind_with_clock(setup, extra_alias, Box::new(half_time))
}

fn bind_with_clock(setup: &MixSetup, extra_alias: bool, clock: Box<dyn Device>) -> Box<LiveMix> {
    let mut clock = Some(clock);
    let routed = setup.routed().unwrap();
    let empty = MixerControls::default();
    let controls = match setup {
        MixSetup::Controlled { controls, .. } => controls,
        _ => &empty,
    };
    let mut mixer = routed.mixer.clone();
    if extra_alias {
        mixer.sources.push(Source {
            id: SourceId::Instance(73),
            destination: PARALLEL,
        });
    }
    let (devices, ids) = routed.checked().unwrap();
    let bindings = devices
        .iter()
        .zip(ids)
        .map(|(device, kind)| {
            let dsp: Box<dyn Device> = if device.insert == CLOCK {
                clock.take().unwrap()
            } else {
                construct(device, FADER_RATE).unwrap()
            };
            PreparedInsert::with_identity(
                device.insert,
                dsp,
                InsertIdentity {
                    kind,
                    seed: device.seed,
                },
            )
        })
        .collect();
    let compiled = compile(&mixer, budget()).unwrap();
    let kernel = PreparedMixer::prepare_live(
        &compiled,
        bindings,
        &[],
        controls,
        PrepareConfig {
            sample_rate: FADER_RATE,
            max_frames: BLOCK,
            max_bytes: budget().memory_bytes,
        },
    )
    .unwrap();
    Box::new(LiveMix {
        sources: kernel.source_buffers().unwrap(),
        kernel: KernelSlot(Some(kernel)),
        staged: None,
        charge: None,
    })
}

fn with_bypassed_drive(enabled: bool) -> MixSetup {
    let MixSetup::Routed(mut mix) = setup(false, EDITED) else {
        unreachable!();
    };
    let mut controls = MixerControls::default();
    if enabled {
        let drive = describe_builtin_insert(LATENT, "drive").unwrap();
        assert!(drive.latency_frames > 0);
        mix.mixer.tracks[1].inserts.insert(0, drive);
        mix.devices.push(InsertDevice {
            insert: LATENT,
            kind: "drive".into(),
            seed: 0,
            params: vec![1.0, 6.0, 0.0, 1.0, 0.0, 0.0],
        });
        controls.bypass.push(InsertBypass {
            insert: LATENT,
            bypassed: true,
        });
    }
    MixSetup::Controlled { mix, controls }
}

#[test]
fn zero_arrival_edit_preserves_a_warmed_capture_with_identical_input() {
    let memory = MixerMemory::default();
    let [
        mut input_clock,
        mut drive_clock,
        mut reference_clock,
        mut edited_clock,
    ] = std::array::from_fn(|_| LiveClock::prepare(&mut MixerMemory::default()).unwrap());
    let before = with_bypassed_drive(false);
    let after = with_bypassed_drive(true);
    let source = SourceId::System(SystemSource::Tone);
    let end = EDIT + BLOCK as u64;
    let mut input = bind(&before, false);
    let mut drive = bind(&after, false);
    assert_eq!(input.kernel.master_latency_frames(), Some(0));
    assert_eq!(drive.kernel.master_latency_frames(), Some(0));
    assert_eq!(drive.kernel.insert_latency_frames(LATENT), Some(0));
    let raw = render_lane(&mut input, &mut input_clock, 0, end, source, None);
    let dry = render_lane(&mut drive, &mut drive_clock, 0, end, source, None);
    assert_eq!(first_sample_difference(&dry, &raw), None, "Half-time input");

    let mut reference = bind_with_clock_mix(&before, false, 1.0);
    let mut edited = bind_with_clock_mix(&before, false, 1.0);
    let expected = render_lane(&mut reference, &mut reference_clock, 0, end, source, None);
    assert_ne!(
        expected[EDIT as usize], raw[EDIT as usize],
        "capture is mid-cell"
    );
    render_lane(&mut edited, &mut edited_clock, 0, EDIT, source, None);
    let mut install = prepare_install(&memory, &before, &after);
    assert!(install.transition.is_none(), "ordinary install");
    let incoming = install.live.as_mut().unwrap();
    realtime(|| incoming.adopt(&mut edited, &install.changes, None));
    let actual = render_lane(incoming, &mut edited_clock, EDIT, end, source, None);
    assert_eq!(
        first_sample_difference(&actual, &expected[EDIT as usize..]),
        None,
        "first changed sample after a zero-arrival edit",
    );
}

#[test]
fn transfer_from_positive_arrival_restarts_the_capture_at_zero_arrival() {
    let memory = MixerMemory::default();
    let mut reference_clock = LiveClock::prepare(&mut MixerMemory::default()).unwrap();
    let before = setup(true, EDITED);
    let after = setup(false, EDITED);
    let source = SourceId::System(SystemSource::Tone);
    let end = EDIT + BLOCK as u64;
    let mut reference = bind_with_clock_mix(&after, false, 1.0);
    let expected = render_lane(
        &mut reference,
        &mut reference_clock,
        EDIT,
        end,
        source,
        None,
    );
    for another_edit in [false, true] {
        let mut clock = LiveClock::prepare(&mut MixerMemory::default()).unwrap();
        let mut old = bind_with_clock_mix(&before, true, 1.0);
        let mut install = prepare_install(&memory, &before, &after);
        assert!(old.kernel.master_latency_frames().unwrap() > 0);
        assert!(install.transition_ticket().is_some(), "fade reserved");
        assert!(
            realtime(|| install.compensated_fade(&old, EDIT)).is_none(),
            "alias refuses fade"
        );
        render_lane(&mut old, &mut clock, 0, EDIT, source, None);
        let incoming = install.live.as_mut().unwrap();
        assert_eq!(incoming.kernel.master_latency_frames(), Some(0));
        realtime(|| incoming.adopt(&mut old, &install.changes, None));

        // A second zero-arrival install before the next block keeps the pending reset.
        let mut follow_up =
            another_edit.then(|| prepare_install(&memory, &after, &with_bypassed_drive(true)));
        let final_mix = if let Some(install) = &mut follow_up {
            assert!(install.transition.is_none());
            let next = install.live.as_mut().unwrap();
            realtime(|| next.adopt(incoming, &install.changes, None));
            next
        } else {
            incoming
        };
        let actual = render_lane(final_mix, &mut clock, EDIT, end, source, None);
        assert_eq!(
            first_sample_difference(&actual, &expected),
            None,
            "first changed sample after the cold restart, another_edit={another_edit}",
        );
    }
}

fn first_sample_difference(actual: &[[f32; 2]], expected: &[[f32; 2]]) -> Option<usize> {
    assert_eq!(actual.len(), expected.len());
    actual
        .iter()
        .zip(expected)
        .position(|(&a, &b)| a.map(f32::to_bits) != b.map(f32::to_bits))
}

fn with_drive(setup: &MixSetup, track: MixerTrackId) -> MixSetup {
    let MixSetup::Routed(mut mix) = setup.clone() else {
        unreachable!();
    };
    let slot = describe_builtin_insert(DRIVE, "drive").unwrap();
    let node = mix
        .mixer
        .tracks
        .iter_mut()
        .find(|node| node.id == track)
        .unwrap();
    let offset = node
        .inserts
        .iter()
        .position(|slot| slot.id == CLOCK)
        .unwrap_or(node.inserts.len());
    node.inserts.insert(offset, slot);
    mix.devices.push(InsertDevice {
        insert: DRIVE,
        kind: "drive".into(),
        seed: 0,
        params: vec![1.0, 6.0, 0.0, 1.0, 0.0, 0.0],
    });
    MixSetup::Routed(mix)
}

#[test]
fn clock_carry_leaves_an_unrelated_tracks_queued_pcm_intact() {
    let memory = MixerMemory::default();
    let [mut left_clock, mut right_clock] =
        std::array::from_fn(|_| LiveClock::prepare(&mut MixerMemory::default()).unwrap());
    let prior = setup(true, EDITED);
    let after = with_drive(&prior, PARALLEL);
    let source = SourceId::System(SystemSource::Synth);
    let mut reference = bind(&prior, false);
    let mut live = bind(&prior, false);
    let arrival = reference.kernel.master_latency_frames().unwrap() as usize;
    assert!(arrival > BLOCK && arrival < 2 * BLOCK);
    let end = EDIT + (2 * BLOCK) as u64;
    let expected = render_lane(&mut reference, &mut left_clock, 0, end, source, None);
    let expected = &expected[EDIT as usize..];
    assert!(expected[..arrival].iter().all(|&sample| sample != [0.0; 2]));
    render_lane(&mut live, &mut right_clock, 0, EDIT, source, None);
    let mut install = prepare_install(&memory, &prior, &after);
    assert!(install.transition.is_none());
    let incoming = install.live.as_mut().unwrap();
    assert_eq!(incoming.kernel.insert_latency_frames(DRIVE), Some(0));
    realtime(|| incoming.adopt(&mut live, &install.changes, None));
    let actual = render_lane(incoming, &mut right_clock, EDIT, end, source, None);
    assert_eq!(
        first_sample_difference(&actual, expected),
        Some(arrival),
        "the edit should first appear after the unrelated FIFO drains",
    );
}

#[derive(Default)]
struct ClockCalls {
    resets: AtomicU32,
    first: AtomicU64,
    end: AtomicU64,
    gap: AtomicBool,
    change: AtomicU64,
    tempo: AtomicU32,
}

struct ClockProbe {
    calls: std::sync::Arc<ClockCalls>,
    host: Option<HostTransport>,
    tempo: Option<f32>,
    limiter: Option<Box<dyn Device>>,
}

impl Device for ClockProbe {
    fn latency_frames(&self) -> u32 {
        self.limiter
            .as_ref()
            .map_or(0, |device| device.latency_frames())
    }

    fn follows_stage_transport(&self) -> bool {
        true
    }

    fn set_transport(&mut self, host: &HostTransport) {
        self.host = Some(*host);
    }

    fn set_tempo(&mut self, bpm: f32) {
        self.tempo = Some(bpm);
    }

    fn set_param(&mut self, _: u32, _: f32) {}

    fn process(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        detector: Option<(&[f32], &[f32])>,
        events: &[grooviq_dsp::NoteEvent],
    ) {
        let host = self.host.take().expect("clock for the rendered span");
        let tempo = self.tempo.take().expect("tempo for the rendered span");
        let frames = left.len() as u64;
        let last = self.calls.end.swap(host.frame + frames, Relaxed);
        if last == 0 {
            self.calls.first.store(host.frame, Relaxed);
        }
        if (last != 0 && last != host.frame)
            || frames != u64::from(host.frames)
            || left.len() != right.len()
            || tempo.to_bits() != host.bpm.to_bits()
        {
            self.calls.gap.store(true, Relaxed);
        }
        self.calls.tempo.store(tempo.to_bits(), Relaxed);
        if host.changed && host.discontinuity != 0 {
            self.calls.change.store(host.frame, Relaxed);
        }
        if let Some(limiter) = &mut self.limiter {
            limiter.process(left, right, detector, events);
        }
    }

    fn reset(&mut self) {
        self.calls.resets.fetch_add(1, Relaxed);
        if let Some(limiter) = &mut self.limiter {
            limiter.reset();
        }
    }
}

#[test]
fn ordinary_installs_keep_contiguous_clock_spans_or_wait_and_restart_once() {
    let memory = MixerMemory::default();
    let prior = setup(true, EDITED);
    let source = SourceId::System(SystemSource::Tone);
    let end = EDIT + (3 * BLOCK) as u64;
    for changed_input in [false, true] {
        let after = with_drive(&prior, if changed_input { EDITED } else { PARALLEL });
        let mut clock = LiveClock::prepare(&mut MixerMemory::default()).unwrap();
        let calls = std::sync::Arc::new(ClockCalls::default());
        let probe = ClockProbe {
            calls: calls.clone(),
            host: None,
            tempo: None,
            limiter: None,
        };
        let mut old = bind_with_clock(&prior, false, Box::new(probe));
        let arrival = u64::from(old.kernel.insert_latency_frames(LATENT).unwrap());
        assert!(arrival > BLOCK as u64 && arrival < (2 * BLOCK) as u64);
        render_lane(&mut old, &mut clock, 0, EDIT, source, None);
        assert_eq!(calls.resets.load(Relaxed), 0);
        assert_eq!(calls.end.swap(0, Relaxed), EDIT - arrival);
        let mut install = prepare_install(&memory, &prior, &after);
        assert!(install.transition.is_none());
        let incoming = install.live.as_mut().unwrap();
        realtime(|| incoming.adopt(&mut old, &install.changes, None));

        let boundary = EDIT + BLOCK as u64;
        let first = render_lane(incoming, &mut clock, EDIT, boundary, source, None);
        assert_eq!(calls.resets.load(Relaxed), 0, "before the new interval");
        if changed_input {
            assert_eq!(calls.end.load(Relaxed), 0, "no early span");
            assert!(first.iter().all(|&sample| sample == [0.0; 2]));
        } else {
            assert_eq!(calls.first.load(Relaxed), EDIT - arrival);
            assert_eq!(calls.end.load(Relaxed), boundary - arrival);
        }
        render_lane(incoming, &mut clock, boundary, end, source, None);
        assert_eq!(calls.resets.load(Relaxed), u32::from(changed_input));
        if changed_input {
            assert_eq!(
                calls.first.load(Relaxed),
                EDIT,
                "source frame at install + arrival"
            );
        }
        assert_eq!(calls.end.load(Relaxed), end - arrival);
        assert!(!calls.gap.load(Relaxed));
    }
}

fn render_lane(
    live: &mut LiveMix,
    clock: &mut LiveClock,
    start: u64,
    end: u64,
    signal: SourceId,
    transition: Option<RenderTransition<'_>>,
) -> Vec<[f32; 2]> {
    render_lane_with_tempo_change(live, clock, start, end, signal, transition, None)
}

fn render_lane_with_tempo_change(
    live: &mut LiveMix,
    clock: &mut LiveClock,
    start: u64,
    end: u64,
    signal: SourceId,
    mut transition: Option<RenderTransition<'_>>,
    tempo_change: Option<u64>,
) -> Vec<[f32; 2]> {
    let order = live
        .sources
        .ids()
        .iter()
        .position(|&id| id == signal)
        .unwrap();
    let mut pcm = Vec::new();
    for frame in (start..end).step_by(BLOCK) {
        let epoch = tempo_change.filter(|&at| frame >= at);
        let host = HostTransport {
            domain: HostDomain::Song,
            frame,
            frames: BLOCK as u32,
            sample_rate: FADER_RATE,
            bpm: if epoch.is_some() { 96.0 } else { 120.0 },
            playing: true,
            anchor_frame: epoch.unwrap_or(0),
            // Before the change, 48 kHz at 120 BPM and 960 PPQ gives 25 frames per tick.
            anchor_tick: epoch.map_or(0.0, |at| at as f64 / 25.0),
            shift: 0,
            loop_start: 0,
            loop_end: 0,
            stream_generation: 1,
            discontinuity: u64::from(epoch.is_some()),
            changed: frame == 0 || epoch == Some(frame),
        };
        clock.record(host);
        let (left, right) = live.sources.block_mut(order);
        for (i, (l, r)) in left.iter_mut().zip(right).enumerate() {
            // The marker is distinct on both channels and stays below limiter threshold.
            *l = 0.0625 + (frame + i as u64) as f32 / 65_536.0;
            *r = -0.125 + (frame + i as u64) as f32 / 32_768.0;
        }
        let [mut left, mut right] = [[0.0; BLOCK]; 2];
        let render_transition = transition.as_mut().map(|fade| match fade {
            RenderTransition::BeforeInstall(fade) => RenderTransition::BeforeInstall(*fade),
            RenderTransition::Installed(owner) => RenderTransition::Installed(owner),
        });
        realtime(|| {
            live.kernel.render_pulled_with_clock(
                (&host, Some(clock.history())),
                &live.sources,
                &mut left,
                &mut right,
                None,
                render_transition,
            )
        })
        .unwrap();
        pcm.extend(left.into_iter().zip(right).map(|(l, r)| [l, r]));
    }
    pcm
}

#[test]
fn retired_zero_latency_slot_follows_its_outgoing_clock_through_the_fade() {
    check_outgoing_clock(false, 240);
}

#[test]
fn terminal_latency_removal_follows_its_outgoing_clock_up_to_the_dry_endpoint() {
    check_outgoing_clock(true, 239);
}

fn check_outgoing_clock(terminal: bool, active: u64) {
    let memory = MixerMemory::default();
    let mut clock = LiveClock::prepare(&mut MixerMemory::default()).unwrap();
    let calls = std::sync::Arc::new(ClockCalls::default());
    let source = SourceId::System(SystemSource::Tone);
    let MixSetup::Routed(mut prior) = setup(true, EDITED) else {
        unreachable!();
    };
    prior.mixer.tracks.retain(|node| node.id != PARALLEL);
    prior.mixer.sources.retain(|input| input.id == source);
    let mut after = prior.clone();
    after.mixer.tracks[1].inserts.pop().unwrap();
    after.devices.retain(|device| device.insert != CLOCK);
    let limiter = terminal.then(|| {
        prior.mixer.tracks[1].inserts[1] = describe_builtin_insert(CLOCK, "limiter").unwrap();
        let device = prior
            .devices
            .iter_mut()
            .find(|device| device.insert == CLOCK)
            .unwrap();
        device.kind = "limiter".into();
        Box::new(grooviq_dsp::limiter::Limiter::new(FADER_RATE)) as Box<dyn Device>
    });
    let prior = MixSetup::Routed(prior);
    let after = MixSetup::Routed(after);
    let probe = ClockProbe {
        calls: calls.clone(),
        host: None,
        tempo: None,
        limiter,
    };
    let mut old = bind_with_clock(&prior, false, Box::new(probe));
    let arrival = u64::from(old.kernel.insert_latency_frames(LATENT).unwrap());
    assert_eq!(arrival, 71);
    render_lane(&mut old, &mut clock, 0, EDIT, source, None);
    assert_eq!(calls.end.swap(0, Relaxed), EDIT - arrival);
    let mut install = prepare_install(&memory, &prior, &after);
    let incoming = install.live.as_mut().unwrap();
    let owner = install
        .transition
        .as_deref_mut()
        .expect("outgoing transition reserved");
    if terminal {
        assert!(matches!(owner.kind, TransitionKind::TerminalLatency(_)));
    } else {
        assert!(matches!(owner.kind, TransitionKind::RemoveInsert { .. }));
    }
    realtime(|| incoming.adopt(&mut old, &install.changes, Some(owner)));
    assert!(!owner.done(), "exact outgoing binding");
    owner.outgoing = Some(old);

    let boundary = EDIT + BLOCK as u64;
    render_lane_with_tempo_change(
        incoming,
        &mut clock,
        EDIT,
        boundary,
        source,
        Some(RenderTransition::Installed(owner)),
        Some(EDIT),
    );
    assert_eq!(calls.first.load(Relaxed), EDIT - arrival);
    assert_eq!(calls.end.load(Relaxed), boundary - arrival);
    assert_eq!(calls.change.load(Relaxed), 0);
    assert_eq!(calls.tempo.load(Relaxed), 120.0_f32.to_bits());

    render_lane_with_tempo_change(
        incoming,
        &mut clock,
        boundary,
        EDIT + (5 * BLOCK) as u64,
        source,
        Some(RenderTransition::Installed(owner)),
        Some(EDIT),
    );
    assert_eq!(calls.change.load(Relaxed), EDIT);
    assert_eq!(calls.tempo.load(Relaxed), 96.0_f32.to_bits());
    assert_eq!(
        calls.end.load(Relaxed) + arrival,
        EDIT + active,
        "last outgoing frame"
    );
    assert_eq!(
        calls.resets.load(Relaxed),
        0,
        "warmed slot stays continuous"
    );
    assert!(!calls.gap.load(Relaxed));
    assert!(owner.done());
}

#[test]
fn unequal_master_arrival_fades_both_equal_depth_and_resized_feeds() {
    let memory = MixerMemory::default();
    for removing in [false, true] {
        let old_setup = setup(removing, MASTER);
        let next_setup = setup(!removing, MASTER);
        for input in [SystemSource::Tone, SystemSource::Synth] {
            let source = SourceId::System(input);
            let (_, install) = candidate(&memory, removing, MASTER, false);
            let mut plain = bind(&old_setup, false);
            let mut faded = bind(&old_setup, false);
            let [mut plain_clock, mut fade_clock] =
                std::array::from_fn(|_| LiveClock::prepare(&mut MixerMemory::default()).unwrap());
            let (fade, boundary) = realtime(|| install.compensated_fade(&faded, EDIT))
                .expect("exact mixed-age binding");
            let next = bind(&next_setup, false);
            assert_ne!(
                plain.kernel.master_latency_frames(),
                next.kernel.master_latency_frames()
            );
            render_lane(&mut plain, &mut plain_clock, 0, EDIT, source, None);
            render_lane(&mut faded, &mut fade_clock, 0, EDIT, source, None);
            let reference = render_lane(&mut plain, &mut plain_clock, EDIT, boundary, source, None);
            let ducked = render_lane(
                &mut faded,
                &mut fade_clock,
                EDIT,
                boundary,
                source,
                Some(RenderTransition::BeforeInstall(fade)),
            );
            let start = (boundary - EDIT - 240) as usize;
            assert_eq!(ducked[..start], reference[..start]);
            assert_ne!(reference.last().copied(), Some([0.0; 2]));
            // The edited tap's FIFO is zero in both plans; the parallel FIFO changes.
            // Both fade from the same boundary, since both audio intervals move.
            for (step, (&actual, &dry)) in
                ducked[start..].iter().zip(&reference[start..]).enumerate()
            {
                let gain = (239 - step) as f64 / 240.0;
                let expected = dry.map(|sample| (f64::from(sample) * gain) as f32);
                assert_eq!(
                    actual, expected,
                    "removing={removing}, input={input:?}, step={step}"
                );
            }
        }
    }
}

fn with_master_bypass(wet: bool) -> MixSetup {
    let MixSetup::Routed(mut mix) = setup(wet, MASTER) else {
        unreachable!();
    };
    add_limiter(&mut mix, MASTER, MASTER_LIMITER);
    MixSetup::Controlled {
        mix,
        controls: MixerControls {
            bypass: vec![InsertBypass {
                insert: MASTER_LIMITER,
                bypassed: true,
            }],
            ..MixerControls::default()
        },
    }
}

fn add_limiter(mix: &mut RoutedMix, track: MixerTrackId, insert: InsertId) {
    mix.mixer
        .tracks
        .iter_mut()
        .find(|candidate| candidate.id == track)
        .unwrap()
        .inserts
        .push(describe_builtin_insert(insert, "limiter").unwrap());
    mix.devices.push(InsertDevice {
        insert,
        kind: "limiter".into(),
        seed: 0,
        params: vec![],
    });
}

#[test]
fn clock_aware_master_keeps_the_existing_overlap_when_its_input_age_matches() {
    fn fixed_master(wet: bool) -> MixSetup {
        let MixSetup::Routed(mut mix) = setup(wet, MASTER) else {
            unreachable!();
        };
        // The parallel strip fixes Master arrival on either side of the edit.
        add_limiter(&mut mix, PARALLEL, PARALLEL_LIMITER);
        MixSetup::Routed(mix)
    }

    let memory = MixerMemory::default();
    let old = fixed_master(false);
    let next = fixed_master(true);
    let mut graph = Graph::new(FADER_RATE, 0);
    graph.set_initial_mix(Some(bind(&old, false)), 0);
    let mut install = prepare_install(&memory, &old, &next);
    assert_eq!(
        graph.mixer_kernel().unwrap().master_latency_frames(),
        install
            .live
            .as_ref()
            .unwrap()
            .kernel
            .master_latency_frames(),
    );
    assert!(!realtime(|| graph.wait_for_main_fade(&install, EDIT)));
    realtime(|| graph.install_mix(&mut install, EDIT));
    assert_eq!(install.installed_at, Some(EDIT));
    assert!(graph.transition_ticket().is_some());
    assert!(
        graph.take_finished_transition().is_none(),
        "overlap has active work"
    );
}

#[test]
fn unequal_master_arrival_discards_the_warmed_bypass_interval() {
    let memory = MixerMemory::default();
    let source = SourceId::System(SystemSource::Synth);
    for removing in [false, true] {
        let mut clock = LiveClock::prepare(&mut MixerMemory::default()).unwrap();
        let old_setup = with_master_bypass(removing);
        let next_setup = with_master_bypass(!removing);
        let mut old = bind(&old_setup, false);
        let mut install = prepare_install(&memory, &old_setup, &next_setup);
        let (fade, boundary) =
            realtime(|| install.compensated_fade(&old, EDIT)).expect("exact mixed-age binding");
        let history = old.kernel.insert_latency_frames(MASTER_LIMITER).unwrap() as usize;
        // Keep the old source audible up to install to make any carried dry samples visible.
        let old_signal = render_lane(&mut old, &mut clock, 0, boundary, source, None);
        assert!(
            old_signal[old_signal.len() - history..]
                .iter()
                .all(|&x| x != [0.0; 2])
        );
        assert!(install.begin_compensated_fade(Some(fade), boundary));
        let next = install.live.as_mut().unwrap();
        realtime(|| {
            next.adopt(
                &mut old,
                &install.changes,
                install.transition.as_deref_mut(),
            )
        });
        let incoming = render_lane(
            next,
            &mut clock,
            boundary,
            boundary + 8 * BLOCK as u64,
            source,
            install
                .transition
                .as_deref_mut()
                .map(RenderTransition::Installed),
        );
        assert!(incoming[..history].iter().all(|&x| x == [0.0; 2]));
        assert_ne!(incoming.last().copied(), Some([0.0; 2]));
    }
}

fn candidate(
    memory: &MixerMemory,
    removing: bool,
    clock_track: MixerTrackId,
    extra_old_alias: bool,
) -> (Graph, MixInstall) {
    let old = setup(removing, clock_track);
    let next = setup(!removing, clock_track);
    let mut graph = Graph::new(FADER_RATE, 0);
    graph.set_initial_mix(Some(bind(&old, extra_old_alias)), 0);
    (graph, prepare_install(memory, &old, &next))
}

fn prepare_install(memory: &MixerMemory, old: &MixSetup, next: &MixSetup) -> MixInstall {
    let mut install = MixInstall {
        generation: 0,
        base: 0,
        revision: 1,
        live: Some(bind(next, false)),
        changes: plan(old, next, FADER_RATE, memory).unwrap(),
        transition: None,
        installed_at: None,
    };
    install
        .prepare_transition(old, next, FADER_RATE, memory, || true)
        .unwrap();
    install
}

#[test]
fn clock_aware_suffix_or_master_holds_install_for_the_single_path_fade() {
    for removing in [false, true] {
        for track in [EDITED, MASTER] {
            let memory = MixerMemory::default();
            let (mut graph, mut install) = candidate(&memory, removing, track, false);
            assert!(
                realtime(|| graph.wait_for_main_fade(&install, EDIT)),
                "fade before install: removing={removing}, clock track={track:?}"
            );
            assert_eq!(install.installed_at, None);
            assert!(graph.transition_ticket().is_none());
            for block in 1..4 {
                assert!(realtime(
                    || graph.wait_for_main_fade(&install, EDIT + block * BLOCK as u64)
                ));
            }
            // 240 fade samples fit in four 64-frame render blocks.
            let boundary = EDIT + 4 * BLOCK as u64;
            assert!(!realtime(|| graph.wait_for_main_fade(&install, boundary)));
            realtime(|| graph.install_mix(&mut install, boundary));
            assert_eq!(install.installed_at, Some(boundary));
            assert!(graph.transition_ticket().is_some());
            assert!(install.transition_ticket().is_none());
        }
    }
}

#[test]
fn refused_clock_aware_bind_installs_once_without_activating_an_overlap() {
    let memory = MixerMemory::default();
    let (mut graph, mut install) = candidate(&memory, false, MASTER, true);
    // A real alias in the old kernel is missing from the control-side topology comparison.
    // The exact binder refuses it, even though the next kernel alone can stage a fade.
    let ticket = install.transition_ticket().expect("transition reserved");
    assert!(!realtime(|| graph.wait_for_main_fade(&install, EDIT)));
    realtime(|| graph.install_mix(&mut install, EDIT));
    assert_eq!(install.installed_at, Some(EDIT));
    assert_eq!(graph.mix_revision(), 1);
    assert!(!graph.has_pending_main_fade());
    assert!(graph.transition_ticket().is_none());
    assert!(
        install.transition_ticket() == Some(ticket),
        "ticket retires with receipt"
    );
    realtime(|| graph.install_mix(&mut install, EDIT + BLOCK as u64));
    assert_eq!(install.installed_at, Some(EDIT));
}
