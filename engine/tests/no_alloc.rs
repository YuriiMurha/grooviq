//! The audio thread never allocates, frees, locks or does I/O: every `process` call runs inside
//! [`realtime`].
//!
//! Every platform: `assert_no_alloc` aborts this test binary on any Rust allocator call.
//! The full Mac Rust job runs `make rtsan`. On macOS and Linux, builds with `RTSAN_ENABLE=1`
//! use RealtimeSanitizer to stop on any lock, sleep, file or network access, other blocking
//! system call, or C allocation, with a stack trace. That build leaves allocations to it too, so
//! the sanitizer itself must catch them.

use std::alloc::{GlobalAlloc, Layout, System};

use assert_no_alloc::{AllocDisabler, assert_no_alloc};
use grooviq_engine::{
    AudioOutput, AudioSlot, ChannelId, ChannelMix, ChannelSetup, Command, EngineConfig,
    EngineState, NoteId, OutputBackend, OutputChoice, OutputInfo, OutputKind, PatternData,
    RecordEvent, SampleBuf, SeqNote, engine, engine_with, run_silent,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[path = "realtime/lofi_colour.rs"]
mod lofi_colour;

const SR: f32 = 48_000.0;

#[path = "realtime/algorithmic_reverb.rs"]
mod algorithmic_reverb;
#[path = "realtime/bitcrusher.rs"]
mod bitcrusher;
#[path = "realtime/character_delay.rs"]
mod character_delay;
#[path = "realtime/delay.rs"]
mod delay;
#[path = "realtime/fattener.rs"]
mod fattener;
#[path = "realtime/half_time.rs"]
mod half_time;
#[path = "realtime/mixer_live.rs"]
mod mixer_live;
#[path = "realtime/mixer_runtime.rs"]
mod mixer_runtime;
#[cfg(feature = "test-hooks")]
#[path = "realtime/mixer_workers.rs"]
mod mixer_workers;
#[cfg(feature = "test-hooks")]
#[path = "realtime/rt_workers.rs"]
mod rt_workers;
#[path = "realtime/saturation.rs"]
mod saturation;
#[path = "realtime/strip_gain.rs"]
mod strip_gain;
#[path = "realtime/worker_publication.rs"]
mod worker_publication;

#[path = "realtime/drum_shaper.rs"]
mod drum_shaper;

/// Built with `RTSAN_ENABLE` set: RealtimeSanitizer is linked in and checks [`realtime`].
const RTSAN: bool = option_env!("RTSAN_ENABLE").is_some();

/// `assert_no_alloc`'s checking allocator, except under RealtimeSanitizer, which sees every
/// allocation itself (Rust's and C's): two checkers would leave it nothing to prove.
struct Checked;

// SAFETY: forwards every call unchanged to one of two sound allocators, the same one for a
// block's whole life (`RTSAN` is a constant).
unsafe impl GlobalAlloc for Checked {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        // SAFETY: the caller's contract, passed on.
        unsafe {
            if RTSAN {
                System.alloc(layout)
            } else {
                AllocDisabler.alloc(layout)
            }
        }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        // SAFETY: as above.
        unsafe {
            if RTSAN {
                System.alloc_zeroed(layout)
            } else {
                AllocDisabler.alloc_zeroed(layout)
            }
        }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        // SAFETY: as above.
        unsafe {
            if RTSAN {
                System.dealloc(ptr, layout)
            } else {
                AllocDisabler.dealloc(ptr, layout)
            }
        }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        // SAFETY: as above.
        unsafe {
            if RTSAN {
                System.realloc(ptr, layout, new_size)
            } else {
                AllocDisabler.realloc(ptr, layout, new_size)
            }
        }
    }
}

#[global_allocator]
static A: Checked = Checked;

/// Runs `f` as the audio thread does: no allocation, and under RealtimeSanitizer no blocking
/// call of any kind.
fn realtime<T>(f: impl FnOnce() -> T) -> T {
    assert_no_alloc(|| {
        rtsan_standalone::realtime_enter();
        let out = f();
        rtsan_standalone::realtime_exit();
        out
    })
}

#[cfg(feature = "profiling")]
#[test]
fn profiling_first_callback_is_realtime_safe() {
    const PRODUCERS: usize = 32;
    let client = tracy_client::Client::start();
    let (controller, mut processor) = engine(EngineConfig { sample_rate: SR });
    processor.enable_profiling().unwrap();
    let rendezvous = std::sync::Barrier::new(PRODUCERS + 1);
    thread::scope(|scope| {
        for _ in 0..PRODUCERS {
            scope.spawn(|| {
                client.plot(tracy_client::plot_name!("Test producer"), 1.0);
                rendezvous.wait();
                rendezvous.wait();
            });
        }
        // Keep every producer alive so a direct callback call cannot recycle one of their
        // already allocated producers and hide the first-use mapping from RealtimeSanitizer.
        rendezvous.wait();
        let result = scope
            .spawn(move || {
                let mut output = [0.0; 4 * grooviq_engine::BLOCK * 2];
                realtime(|| processor.process(&mut output, 2));
                processor.with_stalled_profiling_for_test(6, |processor| {
                    // The first callback fits exactly. The second has to take the drop path.
                    realtime(|| processor.process(&mut output, 2));
                    realtime(|| processor.process(&mut output, 2));
                });
            })
            .join();
        rendezvous.wait();
        result.unwrap();
    });
    assert_eq!(
        controller.live().frames,
        3 * 4 * grooviq_engine::BLOCK as u64
    );
}

#[test]
fn delay_and_reverb_high_cut_meters_are_realtime_safe() {
    for id in ["delay", "character_delay", "reverb"] {
        let mut device = grooviq_dsp::create(id, 22_050.0).unwrap();
        let meters = realtime(|| {
            device.set_param(6, 20_000.0);
            let fresh = device.meter(3);
            device.process(&mut [0.0; 16], &mut [0.0; 16], None, &[]);
            device.set_param(6, 1000.0);
            device.process(&mut [0.0; 128], &mut [0.0; 128], None, &[]);
            let gliding = device.meter(3);
            device.reset();
            (fresh, gliding, device.meter(3))
        });
        assert_eq!(meters.0, 9922.5, "{id} fresh");
        assert!(meters.1 > 1000.0 && meters.1 < 9922.5, "{id} gliding");
        assert!((meters.2 - 1000.0).abs() < 0.01, "{id} reset");
    }
}

/// One fake output that keeps the slot it is opened with.
struct OneDevice(Arc<Mutex<Option<Arc<AudioSlot>>>>);

impl OutputBackend for OneDevice {
    fn outputs(&self) -> Vec<OutputInfo> {
        vec![OutputInfo {
            id: "speakers".into(),
            name: "Speakers".into(),
            kind: OutputKind::Speakers,
            is_default: true,
            sample_rate: 48_000,
        }]
    }

    fn open(&mut self, info: &OutputInfo, slot: Arc<AudioSlot>) -> Result<u32, String> {
        *self.0.lock().unwrap() = Some(slot);
        Ok(info.sample_rate)
    }

    fn close(&mut self) {
        *self.0.lock().unwrap() = None;
    }
}

#[test]
fn the_device_callback_path_is_allocation_free() {
    let (mut c, p) = engine(EngineConfig { sample_rate: SR });
    c.send(Command::TestTone {
        on: true,
        hz: 440.0,
        gain_db: -12.0,
    })
    .unwrap();
    let opened = Arc::new(Mutex::new(None));
    let backend = Box::new(OneDevice(Arc::clone(&opened)));
    let c = Arc::new(Mutex::new(c));
    let out = AudioOutput::start(
        backend,
        Arc::clone(&c),
        p,
        OutputChoice::SystemDefault,
        true,
        Box::new(|_| {}),
    );
    let slot = opened.lock().unwrap().clone().expect("the device opened");
    // What the cpal callback runs: with the processor in the slot, then (below) emptied.
    let mut buf = vec![0f32; 441 * 2];
    for _ in 0..100 {
        realtime(|| {
            slot.set_output_latency_frames(256);
            slot.process(&mut buf, 2);
        });
    }
    assert!(c.lock().unwrap().live().peak[0] > 0.1, "it rendered sound");
    drop(out);
    realtime(|| slot.process(&mut buf, 2));
    assert!(buf.iter().all(|x| *x == 0.0), "an emptied slot is silent");
}

#[test]
fn the_silent_output_loop_is_allocation_free() {
    let (mut c, p) = engine(EngineConfig { sample_rate: SR });
    c.send(Command::TestTone {
        on: true,
        hz: 440.0,
        gain_db: -12.0,
    })
    .unwrap();
    let opened = Arc::new(Mutex::new(None));
    let backend = Box::new(OneDevice(Arc::clone(&opened)));
    let c = Arc::new(Mutex::new(c));
    let out = AudioOutput::start(
        backend,
        Arc::clone(&c),
        p,
        OutputChoice::SystemDefault,
        true,
        Box::new(|_| {}),
    );
    let slot = opened.lock().unwrap().clone().expect("the device opened");
    // The loop the silent backend runs on its own thread, here on this one: paced callbacks
    // until told to quit, once the stopper has seen 8 of them (or after 10 s, so a loop that
    // renders nothing fails below instead of hanging).
    let live = c.lock().unwrap().live_shared();
    let start = live.snapshot().frames;
    let quit = Arc::new(AtomicBool::new(false));
    let stopper = thread::spawn({
        let (quit, live) = (Arc::clone(&quit), Arc::clone(&live));
        move || {
            let since = Instant::now();
            while live.snapshot().frames < start + 8 * 256
                && since.elapsed() < Duration::from_secs(10)
            {
                thread::sleep(Duration::from_millis(1));
            }
            quit.store(true, Ordering::Release);
        }
    });
    assert_no_alloc(|| run_silent(&slot, &quit, 48_000));
    stopper.join().unwrap();
    let live = c.lock().unwrap().live();
    assert!(
        live.frames >= start + 8 * 256,
        "it rendered: {} frames",
        live.frames - start
    );
    assert!(live.peak[0] > 0.1, "it rendered sound");
    drop(out);
}

#[test]
fn process_never_allocates() {
    let (mut c, mut p) = engine(EngineConfig { sample_rate: SR });
    c.send(Command::TestTone {
        on: true,
        hz: 440.0,
        gain_db: -12.0,
    })
    .unwrap();
    c.send(Command::Note {
        key: 48,
        velocity: 0.8,
        on: true,
        id: NoteId(48),
    })
    .unwrap();
    let mut buf = vec![0f32; 441 * 2];
    let callbacks = 2 * SR as usize / 441 + 1; // 2 s
    for i in 0..callbacks {
        if i % 10 == 0 {
            let cutoff = 200.0 + 40.0 * i as f32;
            c.send(Command::SetSynthParam {
                index: 20,
                value: cutoff,
            })
            .unwrap();
        }
        realtime(|| p.process(&mut buf, 2));
    }
    assert!(c.live().peak[0] > 0.1, "it rendered sound");
}

#[test]
fn every_command_and_channel_layout_is_allocation_free() {
    let (mut c, mut p) = engine(EngineConfig { sample_rate: SR });
    assert!(c.synth_preset("Reese"));
    let mut buf = vec![0f32; 1023];
    for cmd in [
        Command::Play,
        Command::TestTone {
            on: true,
            hz: 440.0,
            gain_db: -12.0,
        },
        Command::Note {
            key: 40,
            velocity: 1.0,
            on: true,
            id: NoteId(40),
        },
        Command::Note {
            key: 47,
            velocity: 0.5,
            on: true,
            id: NoteId(47),
        },
        // A voice-mode change releases the sounding voices.
        Command::SetSynthParam {
            index: 38,
            value: 0.0,
        },
        Command::Note {
            key: 40,
            velocity: 0.0,
            on: false,
            id: NoteId(40),
        },
        Command::AllSoundOff,
        Command::Stop,
        #[cfg(feature = "test-hooks")]
        Command::InjectNaN,
    ] {
        c.send(cmd).unwrap();
        for channels in [1, 2, 6] {
            realtime(|| p.process(&mut buf, channels));
        }
    }
}

fn tone_sample(len: usize) -> Arc<SampleBuf> {
    let l: Vec<f32> = (0..len)
        .map(|i| libm::sinf(i as f32 * 0.05) * 0.5)
        .collect();
    Arc::new(SampleBuf {
        rate: SR,
        r: l.clone(),
        l,
    })
}

#[test]
fn band_limited_sampler_loop_never_allocates_on_the_audio_thread() {
    // Step 4 keeps the old wide path. Step 2.98 reaches both the centered path
    // in the interior and its wide fallback at the reverse loop seam.
    for (rate, key) in [(SR, 84), (143_040.0, 60)] {
        let mut sample = tone_sample(512);
        Arc::get_mut(&mut sample).unwrap().rate = rate;
        let mut params = grooviq_dsp::sampler::SPEC.map(|(_, _, default)| default);
        params[5] = 1.0; // reverse
        params[15] = 1.0; // loop
        let state = EngineState {
            channels: vec![ChannelSetup::sampler(
                ChannelId(1),
                Some(sample),
                params.to_vec(),
                ChannelMix::default(),
            )],
            ..EngineState::default()
        };
        let (mut c, mut p) = engine_with(EngineConfig { sample_rate: SR }, state);
        c.send(Command::ChannelNote {
            channel: ChannelId(1),
            key,
            velocity: 1.0,
            on: true,
            id: NoteId(1),
        })
        .unwrap();
        let mut out = [0.0; 128];
        for _ in 0..8 {
            realtime(|| p.process(&mut out, 2));
        }
        assert!(out.iter().any(|x| x.abs() > 0.1), "the loop still plays");
    }
}

#[test]
fn channel_messages_never_allocate_on_the_audio_thread() {
    let setup = |id, sample: &Arc<SampleBuf>| {
        ChannelSetup::sampler(
            ChannelId(id),
            Some(Arc::clone(sample)),
            Vec::new(),
            ChannelMix::default(),
        )
    };
    let (a, b) = (tone_sample(48_000), tone_sample(4_800));
    let state = EngineState {
        channels: vec![setup(1, &a), setup(2, &b)],
        ..EngineState::default()
    };
    let (mut c, mut p) = engine_with(EngineConfig { sample_rate: SR }, state);
    let mut buf = vec![0f32; 441 * 2];
    let note = |id, on| Command::ChannelNote {
        channel: ChannelId(id),
        key: 60,
        velocity: 0.9,
        on,
        id: NoteId(60),
    };
    let mut run = |c: &mut grooviq_engine::Controller| {
        for _ in 0..4 {
            realtime(|| p.process(&mut buf, 2));
        }
        // Frees what the processor handed back, outside the check.
        c.check_health();
    };
    c.send(note(1, true)).unwrap();
    c.send(note(2, true)).unwrap();
    run(&mut c);
    let solo = ChannelMix {
        volume: 1.5,
        pan: -0.4,
        mute: false,
        solo: true,
    };
    c.send(Command::SetChannelMix {
        channel: ChannelId(2),
        mix: solo,
    })
    .unwrap();
    c.send(Command::SetSamplerParam {
        channel: ChannelId(1),
        index: 1,
        value: 7.0,
    })
    .unwrap();
    run(&mut c);
    c.add_channel(setup(3, &a)).unwrap();
    c.send(note(3, true)).unwrap();
    run(&mut c);
    c.set_channel_sample(ChannelId(1), Some(tone_sample(9_000)))
        .unwrap();
    c.set_channel_sample(ChannelId(3), None).unwrap();
    c.send(note(1, true)).unwrap();
    run(&mut c);
    c.set_pattern(PatternData {
        length: 3_840,
        notes: vec![SeqNote {
            tick: 0,
            channel: ChannelId(1),
            key: 60,
            velocity: 0.8,
            length: 240,
            slide: false,
        }],
    })
    .unwrap();
    c.send(Command::AllSoundOff).unwrap();
    run(&mut c);
    c.remove_channel(ChannelId(2)).unwrap();
    // Insert between the fading instance and channel 3 in the same callback.
    c.add_channel(setup(2, &b)).unwrap();
    c.send(note(2, true)).unwrap();
    c.send(note(1, false)).unwrap();
    run(&mut c);
    c.load_state(EngineState::default()).unwrap();
    run(&mut c);
    assert_eq!(
        Arc::strong_count(&a),
        1,
        "every node came back and was freed"
    );
    assert_eq!(Arc::strong_count(&b), 1);
}

#[test]
fn sequencing_never_allocates() {
    // Steady, so the default de-click fade-in still lets it be heard.
    let steady = |len: usize| {
        Arc::new(SampleBuf {
            rate: SR,
            l: vec![0.5; len],
            r: vec![0.5; len],
        })
    };
    let gate = {
        // Gate mode, so held notes wait for their note-offs.
        let mut p: Vec<f32> = grooviq_dsp::sampler::SPEC
            .iter()
            .map(|&(_, _, d)| d)
            .collect();
        p[7] = 0.0;
        p
    };
    let setup = |id, sampler: Vec<f32>| {
        ChannelSetup::sampler(
            ChannelId(id),
            Some(steady(4_800)),
            sampler,
            ChannelMix::default(),
        )
    };
    // Dense: every tick of 60 on 2 channels, held across each other.
    let dense = |length: u32, hold: u32| PatternData {
        length,
        notes: (0..length / 60)
            .flat_map(|i| {
                [1, 2].map(|ch| SeqNote {
                    tick: i * 60,
                    channel: ChannelId(ch),
                    key: (36 + i % 24) as u8,
                    velocity: 0.9,
                    length: hold,
                    slide: false,
                })
            })
            .collect(),
    };
    let state = EngineState {
        bpm: 400.0,
        channels: vec![setup(1, Vec::new()), setup(2, gate)],
        pattern: dense(3_840, 500),
        ..EngineState::default()
    };
    let (mut c, mut p) = engine_with(EngineConfig { sample_rate: SR }, state);
    let mut buf = vec![0f32; 441 * 2];
    let mut run = |c: &mut grooviq_engine::Controller, blocks: usize| {
        for _ in 0..blocks {
            realtime(|| p.process(&mut buf, 2));
        }
        c.check_health();
    };
    c.send(Command::Play).unwrap();
    run(&mut c, 20);
    assert!(c.live().position_ticks > 0, "it played");
    assert!(c.live().peak[0] > 0.1, "it sounded");
    c.send(Command::SetTempo { bpm: 77.0 }).unwrap();
    run(&mut c, 20);
    c.set_pattern(dense(1_920, 2_000)).unwrap();
    run(&mut c, 20);
    c.remove_channel(ChannelId(2)).unwrap();
    run(&mut c, 10);
    c.send(Command::Stop).unwrap();
    run(&mut c, 5);
    c.send(Command::PlayLoops { loops: 2 }).unwrap();
    run(&mut c, 40);
    c.send(Command::Play).unwrap();
    c.send(Command::AllSoundOff).unwrap();
    run(&mut c, 5);
    c.load_state(EngineState::default()).unwrap();
    c.send(Command::Play).unwrap();
    run(&mut c, 5);
}

#[test]
fn messages_queued_before_a_rate_change_never_free_on_the_audio_thread() {
    let setup = |id, sample: &Arc<SampleBuf>| {
        ChannelSetup::sampler(
            ChannelId(id),
            Some(Arc::clone(sample)),
            Vec::new(),
            ChannelMix::default(),
        )
    };
    let (a, b) = (tone_sample(4_800), tone_sample(9_000));
    let state = EngineState {
        channels: vec![setup(1, &a), setup(2, &a)],
        ..EngineState::default()
    };
    let (mut c, mut p) = engine_with(EngineConfig { sample_rate: SR }, state);
    let note = Command::ChannelNote {
        channel: ChannelId(1),
        key: 60,
        velocity: 0.9,
        on: true,
        id: NoteId(60),
    };
    // Queued, never processed: a remove, an add, a new sample, a new pattern, a note.
    c.remove_channel(ChannelId(1)).unwrap();
    c.add_channel(setup(1, &b)).unwrap();
    c.set_channel_sample(ChannelId(2), Some(Arc::clone(&b)))
        .unwrap();
    c.set_pattern(PatternData {
        length: 1_920,
        notes: Vec::new(),
    })
    .unwrap();
    c.send(note).unwrap();
    c.reconfigure(
        &mut p,
        EngineConfig {
            sample_rate: 44_100.0,
        },
    );
    let mut buf = vec![0f32; 441 * 2];
    for _ in 0..4 {
        realtime(|| p.process(&mut buf, 2));
    }
    assert!(buf.iter().any(|x| *x != 0.0), "the note plays");
    c.check_health();
    assert_eq!(Arc::strong_count(&a), 1, "nothing holds the old sample");
    // The test, the state's two channels and the graph's two nodes.
    assert_eq!(Arc::strong_count(&b), 5);
}

#[test]
fn choke_never_allocates() {
    let sample = tone_sample(9_600);
    let hat = |id, choke| ChannelSetup {
        choke,
        ..ChannelSetup::sampler(
            ChannelId(id),
            Some(Arc::clone(&sample)),
            Vec::new(),
            ChannelMix::default(),
        )
    };
    let synth = ChannelSetup {
        choke: 1,
        ..ChannelSetup::synth(ChannelId(4), Vec::new(), ChannelMix::default())
    };
    // Every 30 ticks, a note on one of four channels of group 1, some of them slides.
    let pattern = PatternData {
        length: 3_840,
        notes: (0..128)
            .map(|i| SeqNote {
                tick: i * 30,
                channel: ChannelId(1 + i % 4),
                key: (40 + i % 12) as u8,
                velocity: 0.9,
                length: 90,
                slide: i % 3 == 0,
            })
            .collect(),
    };
    let state = EngineState {
        bpm: 400.0,
        channels: vec![hat(1, 1), hat(2, 1), hat(3, 1), synth],
        pattern,
        ..EngineState::default()
    };
    let (mut c, mut p) = engine_with(EngineConfig { sample_rate: SR }, state);
    let mut buf = vec![0f32; 441 * 2];
    c.send(Command::Play).unwrap();
    for i in 0..200u32 {
        if i % 20 == 0 {
            c.send(Command::SetChoke {
                channel: ChannelId(1 + i / 20 % 4),
                group: (i / 20 % 3) as u8,
            })
            .unwrap();
            c.send(Command::SetChannelParam {
                channel: ChannelId(4),
                index: 20,
                value: 300.0 + i as f32,
            })
            .unwrap();
        }
        if i == 100 {
            // More grouped note-ons in one block than the graph records.
            for channel in 1..=3 {
                for _ in 0..100 {
                    c.send(Command::ChannelNote {
                        channel: ChannelId(channel),
                        key: 60,
                        velocity: 0.5,
                        on: true,
                        id: NoteId(60),
                    })
                    .unwrap();
                }
            }
        }
        realtime(|| p.process(&mut buf, 2));
        c.check_health();
    }
    assert!(c.live().peak[0] > 0.05, "it sounded");
}

#[test]
fn recording_never_allocates() {
    // Also the metronome, AllSoundOff's choke and the fade of a removed channel.
    let setup = |id, sample: &Arc<SampleBuf>| {
        ChannelSetup::sampler(
            ChannelId(id),
            Some(Arc::clone(sample)),
            Vec::new(),
            ChannelMix::default(),
        )
    };
    let synth = ChannelSetup::synth(ChannelId(3), Vec::new(), ChannelMix::default());
    let a = tone_sample(48_000);
    let state = EngineState {
        bpm: 400.0,
        channels: vec![setup(1, &a), setup(2, &a), synth],
        time_signature: (7, 16),
        ..EngineState::default()
    };
    let (mut c, mut p) = engine_with(EngineConfig { sample_rate: SR }, state);
    c.live_shared().set_output_latency_frames(512);
    let mut buf = vec![0f32; 441 * 2];
    let note = |id, on| Command::ChannelNote {
        channel: ChannelId(id),
        key: 60,
        velocity: 0.9,
        on,
        id: NoteId(60),
    };
    let mut run = |c: &mut grooviq_engine::Controller, callbacks: usize| {
        for _ in 0..callbacks {
            realtime(|| p.process(&mut buf, 2));
        }
        c.check_health();
    };
    c.send(Command::SetMetronome { on: true }).unwrap();
    c.send(Command::SetRecording { on: true }).unwrap();
    c.send(Command::Play).unwrap();
    // More notes than the recording queue holds, never drained: the rest are counted.
    for i in 0..1_100 {
        c.send(note(1 + i % 3, i % 2 == 0)).unwrap();
        if i % 100 == 99 {
            run(&mut c, 1);
        }
    }
    run(&mut c, 20);
    assert!(c.record_dropped() > 0, "the queue filled up");
    let mut taken = Vec::new();
    c.take_recorded(&mut taken);
    // More tempo changes than the recording's tempo history keeps, with notes heard across
    // them.
    for i in 0..80 {
        c.send(Command::SetTempo {
            bpm: 90.0 + i as f32,
        })
        .unwrap();
        c.send(note(2, i % 2 == 0)).unwrap();
        // Pattern resizes while recording are segments of the history too.
        if i % 3 == 0 {
            c.set_pattern(PatternData {
                length: 240 * (1 + i % 32),
                notes: Vec::new(),
            })
            .unwrap();
        }
        run(&mut c, 1);
    }
    c.send(Command::SetTimeSignature { beats: 3, unit: 4 })
        .unwrap();
    c.send(Command::SetRecording { on: false }).unwrap();
    c.send(Command::SetRecording { on: true }).unwrap();
    c.send(note(2, true)).unwrap();
    c.send(Command::AllSoundOff).unwrap();
    c.send(note(2, true)).unwrap();
    c.send(Command::Play).unwrap();
    run(&mut c, 5);
    // A sounding channel fades out, then goes back through the trash queue.
    c.send(note(1, true)).unwrap();
    run(&mut c, 1);
    c.remove_channel(ChannelId(1)).unwrap();
    run(&mut c, 5);
    // Stopping, and switching off, fade a click that is sounding.
    c.send(Command::Stop).unwrap();
    run(&mut c, 5);
    c.send(Command::Play).unwrap();
    run(&mut c, 1);
    c.send(Command::SetMetronome { on: false }).unwrap();
    run(&mut c, 5);
    assert!(c.live().peak[0] > 0.05, "it sounded");
    assert!(c.take_recorded(&mut taken) > 0);
    assert_eq!(
        Arc::strong_count(&a),
        3,
        "the test and channel 2's state and node: the removed node was freed"
    );
}

#[test]
fn a_waiting_recording_barrier_never_allocates() {
    let state = || EngineState {
        channels: vec![ChannelSetup::synth(
            ChannelId(1),
            Vec::new(),
            ChannelMix::default(),
        )],
        ..EngineState::default()
    };
    let (mut c, mut p) = engine_with(EngineConfig { sample_rate: SR }, state());
    let mut buf = vec![0f32; 64 * 2];
    let note = |on| Command::ChannelNote {
        channel: ChannelId(1),
        key: 60,
        velocity: 0.9,
        on,
        id: NoteId(60),
    };
    c.send(Command::SetRecording { on: true }).unwrap();
    c.send(Command::Play).unwrap();
    // Fill the recording queue, never drained.
    for i in 0..1_100 {
        c.send(note(i % 2 == 0)).unwrap();
        if i % 100 == 99 {
            realtime(|| p.process(&mut buf, 2));
        }
    }
    realtime(|| p.process(&mut buf, 2));
    assert!(c.record_dropped() > 0, "the queue is full");
    // A new state parks its barrier; recording goes on in the new take.
    c.load_state(state()).unwrap();
    let mark = c.record_mark();
    c.send(Command::Play).unwrap();
    for _ in 0..4 {
        c.send(note(true)).unwrap();
        c.send(note(false)).unwrap();
        realtime(|| p.process(&mut buf, 2));
    }
    // Room again: the barrier goes out from the next push or block start.
    let mut taken = Vec::new();
    c.take_recorded(&mut taken);
    c.send(note(true)).unwrap();
    realtime(|| p.process(&mut buf, 2));
    c.check_health();
    taken.clear();
    c.take_recorded(&mut taken);
    assert!(
        matches!(taken.first(), Some(RecordEvent::End { .. })),
        "{taken:?}"
    );
    assert_eq!(
        taken.get(1),
        Some(&RecordEvent::Mark { id: mark }),
        "{taken:?}"
    );
}

#[test]
fn song_swaps_loop_seek_and_full_trash_remain_realtime_safe() {
    use grooviq_engine::{ArrangementData, PlaybackMode, SongData, SongLoop};
    let (mut c, mut p) = engine(EngineConfig {
        sample_rate: 8000.0,
    });
    let song = SongData {
        automation: Default::default(),
        arrangement: ArrangementData {
            length: 1,
            notes: vec![],
        },
        end_tick: 1,
        end_frame: 0,
        frame_rate: 48000.0,
        frame_extent: None,
        audio: grooviq_engine::AudioSchedule::default(),
    };
    c.set_song(song.clone()).unwrap();
    c.send(Command::SetPlaybackMode {
        mode: PlaybackMode::Song,
    })
    .unwrap();
    c.send(Command::SetSongLoop {
        region: Some(SongLoop {
            start_tick: 0,
            end_tick: 1,
        }),
    })
    .unwrap();
    c.send(Command::Play).unwrap();
    let mut out = [0.0; 128];
    for _ in 0..200 {
        c.set_song(song.clone()).unwrap();
        realtime(|| p.process(&mut out, 2));
    }
    for _ in 0..1200 {
        let _ = c.set_song(song.clone());
    }
    for _ in 0..32 {
        realtime(|| p.process(&mut out, 2));
    }
    let _ = c.check_health();
    for _ in 0..32 {
        realtime(|| p.process(&mut out, 2));
        let _ = c.check_health();
    }
    c.send(Command::Seek { tick: 0 }).unwrap();
    c.send(Command::SetPlaybackMode {
        mode: PlaybackMode::Pattern,
    })
    .unwrap();
    realtime(|| p.process(&mut out, 2));
}

#[test]
fn review_probe_active_song_transitions_never_allocate() {
    use grooviq_engine::{ArrangementData, PlaybackMode, SongData, SongLoop, SongNote};
    let (mut c, mut p) = engine(EngineConfig {
        sample_rate: 48000.0,
    });
    let mut params: Vec<_> = grooviq_dsp::sampler::SPEC.iter().map(|s| s.2).collect();
    params[14] = 0.0;
    c.add_channel(ChannelSetup::sampler(
        ChannelId(7),
        Some(tone_sample(48000)),
        params,
        ChannelMix::default(),
    ))
    .unwrap();
    let notes: Vec<SongNote> = (0..2000u64)
        .map(|i| SongNote {
            tick: i * 4,
            length: 200,
            channel: ChannelId(7),
            key: (i % 100) as u8,
            velocity: 1.0,
            slide: false,
            clip_id: 1,
        })
        .collect();
    let song = SongData {
        automation: Default::default(),
        arrangement: ArrangementData {
            length: 8200,
            notes,
        },
        end_tick: 8200,
        end_frame: 500_000,
        frame_rate: 44100.0,
        frame_extent: None,
        audio: grooviq_engine::AudioSchedule::default(),
    };
    c.set_song(song.clone()).unwrap();
    c.send(Command::SetPlaybackMode {
        mode: PlaybackMode::Song,
    })
    .unwrap();
    c.send(Command::Play).unwrap();
    let mut out = [0.0; 128];
    for i in 0..3000u64 {
        match i % 300 {
            50 => {
                c.send(Command::SetSongLoop {
                    region: Some(SongLoop {
                        start_tick: 400,
                        end_tick: 900,
                    }),
                })
                .unwrap();
            }
            100 => {
                c.send(Command::Seek { tick: 700 }).unwrap();
            }
            150 => {
                let mut changed = song.clone();
                changed.arrangement.notes.remove(0);
                c.set_song(changed).unwrap();
            }
            151 => {
                c.set_timeline(grooviq_engine::TimelineUpdate {
                    pattern: Box::default(),
                    song: Box::new(song.clone()),
                    bpm: 120.,
                    mode: PlaybackMode::Song,
                    region: c.state().song_loop,
                    remove_channel: None,
                })
                .unwrap();
            }
            175 => {
                c.send(Command::SetTempo { bpm: 300.0 }).unwrap();
            }
            200 => {
                c.send(Command::SetSongLoop { region: None }).unwrap();
            }
            230 => {
                c.send(Command::SetPlaybackMode {
                    mode: PlaybackMode::Pattern,
                })
                .unwrap();
                c.send(Command::Play).unwrap();
            }
            260 => {
                c.send(Command::SetPlaybackMode {
                    mode: PlaybackMode::Song,
                })
                .unwrap();
                c.send(Command::SetTempo { bpm: 120.0 }).unwrap();
                c.send(Command::Play).unwrap();
            }
            _ => {}
        }
        realtime(|| p.process(&mut out, 2));
        if i % 64 == 0 {
            let _ = c.check_health();
        }
    }
}
#[path = "realtime/multiband.rs"]
mod multiband;

#[path = "realtime/shimmer_reverb.rs"]
mod shimmer_reverb;

#[test]
fn audio_clip_lifetimes_and_transport_are_realtime_safe() {
    use grooviq_engine::{AudioAsset, AudioClip, AudioSchedule, PlaybackMode};
    let sample = Arc::new(SampleBuf {
        rate: 48000.,
        l: vec![0.2; 48000],
        r: vec![-0.2; 48000],
    });
    let build = |gain, source_start| {
        AudioSchedule::build(
            vec![AudioAsset {
                id: 1,
                source_rate: 48000,
                source_frames: 48000,
                decoded: Some(sample.clone()),
            }],
            vec![AudioClip {
                id: 1,
                asset: 1,
                start_tick: 0,
                source_start,
                source_end: 48000,
                gain,
                reverse: true,
                fade_in: 100,
                fade_out: 100,
            }],
        )
        .unwrap()
        .0
    };
    let audio = build(1., 0);
    let mut state = EngineState {
        playback_mode: PlaybackMode::Song,
        ..EngineState::default()
    };
    state.song.audio = audio;
    state.song.end_tick = 3840;
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48000.,
        },
        state,
    );
    let mut out = [0.; 128];
    c.send(Command::Play).unwrap();
    for i in 0..1600 {
        if i == 100 {
            c.send(Command::SetTempo { bpm: 400. }).unwrap();
        }
        if matches!(i, 120 | 121) {
            let mut song = c.state().song.clone();
            song.audio = build(if i == 120 { 0.5 } else { 1. }, 0);
            c.set_song(song).unwrap();
        }
        if matches!(i, 125..=129) {
            let mut song = c.state().song.clone();
            song.audio = match i {
                125 => build(1., 44000),
                127 | 129 => build(1., 0),
                _ => AudioSchedule::default(),
            };
            c.set_song(song).unwrap();
        }
        if i == 130 {
            let original = c.state().song.clone();
            let mut empty = original.clone();
            empty.audio = AudioSchedule::default();
            c.set_song(empty).unwrap();
            c.set_song(original).unwrap();
        }
        if i == 150 {
            c.send(Command::SetSongLoop {
                region: Some(grooviq_engine::SongLoop {
                    start_tick: 240,
                    end_tick: 480,
                }),
            })
            .unwrap();
        }
        if i == 200 {
            c.send(Command::Seek { tick: 240 }).unwrap();
        }
        if i == 300 {
            c.reconfigure(
                &mut p,
                EngineConfig {
                    sample_rate: 96000.,
                },
            );
        }
        if i == 400 {
            c.send(Command::Stop).unwrap();
        }
        if i == 500 {
            c.send(Command::Play).unwrap();
        }
        if i == 600 {
            c.set_song(c.state().song.clone()).unwrap();
        }
        realtime(|| p.process(&mut out, 2));
        if i == 130 {
            assert_eq!(out[0], 0.2);
        }
        if i == 125 || i == 128 {
            assert_eq!(out[0], 0.2);
            assert_eq!(out[126], 0.);
        }
    }
    let mut refused = false;
    for _ in 0..3000 {
        let before = c.state().song.clone();
        if c.set_song(before.clone()).is_err() {
            assert_eq!(c.state().song, before);
            refused = true;
            break;
        }
        realtime(|| p.process(&mut out, 2));
    }
    assert!(
        refused,
        "trash pressure must eventually stop command admission"
    );
    c.reconfigure(
        &mut p,
        EngineConfig {
            sample_rate: 48000.,
        },
    );
    realtime(|| p.process(&mut out, 2));
}

#[test]
fn automation_targets_restoration_and_retirement_are_realtime_safe() {
    use grooviq_engine::{
        AutomationClip, AutomationPoint, AutomationSchedule, AutomationSegment, AutomationTarget,
        InstrumentKind, PlaybackMode, SongData, SongLoop,
    };
    let channel = ChannelSetup::sampler(ChannelId(1), None, vec![], ChannelMix::default());
    let automation = AutomationSchedule::build(
        vec![AutomationClip {
            target: AutomationTarget::InstrumentParam {
                channel: ChannelId(1),
                instrument: InstrumentKind::Sampler,
                param: 1,
            },
            priority: 1,
            start_tick: 0,
            offset_tick: 0,
            length_ticks: 1,
            points: vec![AutomationPoint {
                tick: 0,
                value: 12.0,
                segment: AutomationSegment::Hold,
            }],
        }],
        std::slice::from_ref(&channel),
    )
    .unwrap();
    let song = SongData {
        automation,
        end_tick: 2,
        ..Default::default()
    };
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 8000.0,
        },
        EngineState {
            channels: vec![channel],
            song: song.clone(),
            playback_mode: PlaybackMode::Song,
            ..Default::default()
        },
    );
    c.send(Command::SetSongLoop {
        region: Some(SongLoop {
            start_tick: 0,
            end_tick: 2,
        }),
    })
    .unwrap();
    c.send(Command::Play).unwrap();
    let mut out = [0.0; 128];
    for _ in 0..200 {
        c.set_song(song.clone()).unwrap();
        realtime(|| p.process(&mut out, 2));
    }
    for _ in 0..1200 {
        let _ = c.set_song(song.clone());
    }
    for _ in 0..32 {
        realtime(|| p.process(&mut out, 2));
    }
    c.check_health();
    for cmd in [
        Command::SetTempo { bpm: 400.0 },
        Command::Seek { tick: 1 },
        Command::Stop,
        Command::SetPlaybackMode {
            mode: PlaybackMode::Pattern,
        },
    ] {
        let _ = c.send(cmd);
        realtime(|| p.process(&mut out, 2));
    }
}

#[test]
fn compound_timeline_retirement_and_fault_refusal_are_realtime_safe() {
    let (mut c, mut p) = engine(EngineConfig { sample_rate: SR });
    for i in 0..32 {
        c.set_timeline(grooviq_engine::TimelineUpdate {
            pattern: Box::new(PatternData {
                length: 240 + i,
                notes: vec![],
            }),
            song: Box::new(grooviq_engine::SongData {
                frame_extent: Some(Arc::new(grooviq_engine::SongFrameExtent {
                    musical_end_tick: 0,
                    audio: Vec::with_capacity(1),
                })),
                ..Default::default()
            }),
            bpm: 120.0,
            mode: grooviq_engine::PlaybackMode::Pattern,
            region: None,
            remove_channel: None,
        })
        .unwrap();
    }
    realtime(|| p.process(&mut [0.0; 128], 2));
    let _ = c.check_health();
    #[cfg(feature = "test-hooks")]
    {
        c.send(Command::InjectPanic).unwrap();
        // The injected panic deliberately allocates its unwind payload, as existing fault
        // tests do; only ordinary publication and refusal belong inside the RT guard.
        p.process(&mut [0.0; 128], 2);
        c.set_timeline(grooviq_engine::TimelineUpdate {
            pattern: Box::default(),
            song: Box::new(grooviq_engine::SongData {
                frame_extent: Some(Arc::new(grooviq_engine::SongFrameExtent {
                    musical_end_tick: 0,
                    audio: Vec::with_capacity(1),
                })),
                ..Default::default()
            }),
            bpm: 130.0,
            mode: grooviq_engine::PlaybackMode::Pattern,
            region: None,
            remove_channel: None,
        })
        .unwrap();
        realtime(|| p.process(&mut [0.0; 128], 2));
    }
}

#[test]
fn leased_synth_scope_capture_never_allocates() {
    let setup = ChannelSetup::synth(ChannelId(1), Vec::new(), ChannelMix::default());
    let (mut c, mut p) = engine_with(
        EngineConfig { sample_rate: SR },
        EngineState {
            channels: vec![setup],
            ..EngineState::default()
        },
    );
    let instance = c.channel_instance(ChannelId(1)).unwrap();
    let live = c.live_shared();
    c.send(Command::ChannelNote {
        channel: ChannelId(1),
        key: 60,
        velocity: 0.8,
        on: true,
        id: NoteId(1),
    })
    .unwrap();
    let mut output = [0.0; 2048];
    for _ in 0..100 {
        live.synth_meter(instance);
        realtime(|| p.process(&mut output, 2));
    }
    assert!(
        live.synth_meter(instance)
            .unwrap()
            .scope
            .iter()
            .any(|v| v.abs() > 0.001)
    );
}

#[test]
fn admitted_mode_transition_replay_never_allocates() {
    for direct in [false, true] {
        let sample = tone_sample(48_000);
        let state = EngineState {
            channels: vec![ChannelSetup::sampler(
                ChannelId(1),
                Some(sample),
                Vec::new(),
                ChannelMix::default(),
            )],
            song: grooviq_engine::SongData {
                end_tick: 96000,
                arrangement: grooviq_engine::ArrangementData {
                    length: 96000,
                    notes: vec![],
                },
                ..Default::default()
            },
            ..Default::default()
        };
        let (mut c, mut p) = engine_with(EngineConfig { sample_rate: SR }, state);
        let mut out = [0.0; 128];
        c.send(Command::SetRecording { on: true }).unwrap();
        c.send(Command::Play).unwrap();
        c.send(Command::ChannelNote {
            channel: ChannelId(1),
            key: 60,
            velocity: 1.0,
            on: true,
            id: NoteId(997),
        })
        .unwrap();
        realtime(|| p.process(&mut out, 2));
        assert!(c.live().playing);
        // Retire 65 patterns without collecting: 64 fill trash, one remains parked.
        for _ in 0..65 {
            c.set_pattern(PatternData::default()).unwrap();
            realtime(|| p.process(&mut out, 2));
        }
        if direct {
            c.send(Command::SetPlaybackMode {
                mode: grooviq_engine::PlaybackMode::Pattern,
            })
            .unwrap();
            for on in [true, false] {
                c.send(Command::ChannelNote {
                    channel: ChannelId(1),
                    key: 61,
                    velocity: 1.0,
                    on,
                    id: NoteId(411),
                })
                .unwrap();
            }
        } else {
            let snapshot = c.state().clone();
            c.set_timeline(grooviq_engine::TimelineUpdate {
                pattern: Box::new(snapshot.pattern),
                song: Box::new(snapshot.song),
                bpm: snapshot.bpm,
                mode: snapshot.playback_mode,
                region: snapshot.song_loop,
                remove_channel: None,
            })
            .unwrap();
        }
        let before = c.send_marked(Command::SetTempo { bpm: 120.0 }).unwrap();
        let mark = c
            .send_marked(Command::SetPlaybackMode {
                mode: grooviq_engine::PlaybackMode::Song,
            })
            .unwrap();
        while c.send(Command::SetTempo { bpm: 120.0 }).is_ok() {}
        c.reconfigure(
            &mut p,
            EngineConfig {
                sample_rate: 44100.0,
            },
        );
        realtime(|| p.process(&mut out, 2));
        assert!(!c.live().playing);
        assert!(!c.recording_armed());
        let mut events = Vec::new();
        c.take_recorded(&mut events);
        if direct {
            assert!(
                matches!(
                    events.as_slice(),
                    [
                        RecordEvent::Note { on: true, .. },
                        RecordEvent::Note {
                            on: true,
                            key: 61,
                            ..
                        },
                        RecordEvent::Note {
                            on: false,
                            key: 61,
                            ..
                        },
                        RecordEvent::Mark { .. },
                        RecordEvent::End { .. },
                        RecordEvent::Mark { .. }
                    ]
                ),
                "{events:?}"
            );
        }
        let before = events
            .iter()
            .position(|e| matches!(e, grooviq_engine::RecordEvent::Mark { id } if *id == before))
            .unwrap();
        let end = events
            .iter()
            .position(|e| matches!(e, RecordEvent::End { .. }))
            .unwrap();
        let barrier = events
            .iter()
            .position(|e| matches!(e, RecordEvent::Mark { id } if *id == mark))
            .unwrap();
        assert!(before < end && end < barrier);
    }
}

#[test]
fn sampler_trim_pair_never_allocates_or_frees_on_the_callback() {
    let params: [f32; grooviq_dsp::sampler::SPEC.len()] =
        grooviq_dsp::sampler::SPEC.map(|(_, _, default)| default);
    let setup = ChannelSetup::sampler(ChannelId(1), None, params.to_vec(), ChannelMix::default());
    let (mut c, mut p) = engine_with(
        EngineConfig { sample_rate: SR },
        EngineState {
            channels: vec![setup],
            ..Default::default()
        },
    );
    let instance = c.channel_instance(ChannelId(1)).unwrap();
    let mut buf = [0.0; 128];
    for i in 0..20 {
        let mut params = params;
        params[3] = if i % 2 == 0 { 0.2 } else { 0.0 };
        params[4] = if i % 2 == 0 { 0.7 } else { 1.0 };
        c.send_at(
            0,
            Command::SetSamplerTrim {
                channel: ChannelId(1),
                instance,
                params,
            },
        )
        .unwrap();
        realtime(|| p.process(&mut buf, 2));
    }
}

#[test]
#[cfg(feature = "test-hooks")]
fn exhaustion_completion_tag_is_allocation_free() {
    let (mut c, mut p) = engine(EngineConfig { sample_rate: SR });
    c.add_channel(ChannelSetup::synth(
        ChannelId(1),
        vec![],
        ChannelMix::default(),
    ))
    .unwrap();
    c.send(Command::SetTempo { bpm: 120.0 }).unwrap();
    c.send(Command::SetRecording { on: true }).unwrap();
    c.send(Command::Play).unwrap();
    let mut buf = [0.0; grooviq_engine::BLOCK * 2];
    p.process(&mut buf, 2);
    c.send(Command::ChannelNote {
        channel: ChannelId(1),
        key: 76,
        velocity: 0.8,
        on: true,
        id: NoteId(9001),
    })
    .unwrap();
    p.process(&mut buf, 2);
    let mut events = Vec::new();
    c.take_recorded(&mut events);
    assert!(matches!(
        events.as_slice(),
        [RecordEvent::Note {
            id: NoteId(9001),
            on: true,
            ..
        }]
    ));
    // Fault unwinding intentionally allocates. Exercise it outside realtime(),
    // then guard only the non-panicking callback carrying the new completion tag.
    for delay in [0, 260, 510] {
        c.send(Command::InjectPanic).unwrap();
        p.process(&mut buf, 2);
        thread::sleep(Duration::from_millis(delay));
        assert!(
            c.check_health()
                .iter()
                .any(|e| matches!(e, grooviq_engine::HealthEvent::Restarted { .. }))
        );
        p.process(&mut buf, 2);
    }
    c.send(Command::InjectPanic).unwrap();
    p.process(&mut buf, 2);
    thread::sleep(Duration::from_millis(1010));
    assert!(
        c.check_health()
            .iter()
            .any(|e| matches!(e, grooviq_engine::HealthEvent::Stopped { .. }))
    );
    let mark = c.recovery_stop_mark().unwrap();
    let tick = c.live().frames * 120 * u64::from(grooviq_engine::PPQ) / (60 * 48_000);
    realtime(|| p.process(&mut buf, 2));
    assert!(!c.live().playing);
    assert!(!c.recording_armed());
    events.clear();
    c.take_recorded(&mut events);
    assert_eq!(
        events,
        vec![
            RecordEvent::End {
                tick,
                position: tick as u32
            },
            RecordEvent::Mark { id: mark }
        ]
    );
}

#[test]
fn active_insert_meter_capture_is_realtime_safe() {
    use grooviq_engine::InsertMeterTarget;
    use grooviq_engine::mixer::*;
    use std::num::NonZeroU64;

    let target = InsertMeterTarget {
        track: MASTER,
        insert: InsertId(1),
    };
    // At 0% Mix, Saturation still processes and delays the signal. Output gain
    // gives the aligned pair a known non-unity ratio even as the tone ramps in.
    let saturation = vec![0.0, 0.0, 0.0, 0.0, 20.0, 20_000.0, 1.0, 0.0, -12.0];
    for (kind, latency, params) in [
        ("drum_shaper", 0, vec![8.0]),
        ("saturation", 49, saturation),
    ] {
        let insert = describe_builtin_insert(target.insert, kind).unwrap();
        assert_eq!(insert.latency_frames, latency);
        let state = EngineState {
            mix: MixSetup::Controlled {
                mix: RoutedMix {
                    mixer: Mixer {
                        tracks: vec![Track {
                            id: target.track,
                            output: None,
                            inserts: vec![insert],
                        }],
                        sources: vec![Source {
                            id: SourceId::System(SystemSource::Tone),
                            destination: target.track,
                        }],
                        ..Mixer::default()
                    },
                    gains: vec![],
                    devices: vec![InsertDevice {
                        insert: target.insert,
                        kind: kind.into(),
                        seed: 0,
                        params,
                    }],
                },
                controls: MixerControls {
                    bypass: vec![InsertBypass {
                        insert: target.insert,
                        bypassed: false,
                    }],
                    ..MixerControls::default()
                },
            },
            ..EngineState::default()
        };
        let (mut controller, mut processor) = engine_with(EngineConfig { sample_rate: SR }, state);
        controller
            .send(Command::TestTone {
                on: true,
                hz: 90.0,
                gain_db: -12.0,
            })
            .unwrap();
        let lease = NonZeroU64::MIN;
        assert!(controller.insert_meter(target, lease).is_none());
        let mut output = [0.0; 2 * grooviq_engine::BLOCK];
        if latency != 0 {
            realtime(|| processor.process(&mut output, 2));
            assert!(
                controller.insert_meter(target, lease).is_none(),
                "cold {kind}"
            );
        }
        for _ in 0..8 {
            realtime(|| processor.process(&mut output, 2));
            let capture = controller.insert_meter(target, lease).unwrap();
            for (before, after) in capture.before.into_iter().zip(capture.after) {
                assert!(before > 0.0 && after > 0.0, "warm {kind}");
                if latency != 0 {
                    assert!((after / before - libm::powf(10.0, -12.0 / 20.0)).abs() < 1e-5);
                }
            }
        }
        // A slower display reads several blocks as one interval.
        for _ in 0..8 {
            realtime(|| processor.process(&mut output, 2));
        }
        let interval = controller.insert_meter(target, lease).unwrap();
        assert!(
            interval
                .before
                .into_iter()
                .chain(interval.after)
                .all(|p| p > 0.0)
        );
        controller.cancel_insert_meter(target, lease);
        realtime(|| processor.process(&mut output, 2));
        assert!(
            controller.insert_meter(target, lease).is_none(),
            "canceled {kind}"
        );
    }
}

#[test]
fn preview_start_replace_stop_and_retirement_are_realtime_safe() {
    let (controller, processor) = engine(EngineConfig { sample_rate: SR });
    let opened = Arc::new(Mutex::new(None));
    let output = AudioOutput::start(
        Box::new(OneDevice(Arc::clone(&opened))),
        Arc::new(Mutex::new(controller)),
        processor,
        OutputChoice::SystemDefault,
        true,
        Box::new(|_| {}),
    );
    let slot = opened.lock().unwrap().clone().unwrap();
    let mut pcm = [0.; 256];
    let start = |frames| {
        let sample = Arc::new(SampleBuf {
            rate: SR,
            l: vec![1.; frames],
            r: vec![1.; frames],
        });
        let id = output.begin_preview().unwrap();
        assert_eq!(output.play_preview(id, &sample), Ok(true));
        // The callback receives the only remaining strong reference.
        id
    };
    realtime(|| slot.process(&mut pcm, 2));
    assert_eq!(pcm, [0.; 256]);
    let first = start(2048);
    realtime(|| slot.process(&mut pcm, 2));
    assert_eq!(pcm[128], 0.5);
    let next = start(64);
    assert!(!output.preview_current(first));
    realtime(|| slot.process(&mut pcm, 2));
    assert!(!output.preview_current(next));
    assert!(pcm[0] > 0.);
    assert!(pcm[128] > 0.);
    assert_eq!(pcm[224], 0.);
    start(2048);
    realtime(|| slot.process(&mut pcm, 2));
    start(2048);
    start(2048);
    output.stop_preview();
    realtime(|| slot.process(&mut pcm, 2));
    assert!(pcm[0] > 0.);
    assert!(pcm[96..].iter().all(|&x| x == 0.));
    start(2048);
    realtime(|| slot.process(&mut pcm, 2));
    drop(output);
    realtime(|| slot.process(&mut pcm, 2));
    assert_eq!(pcm, [0.; 256]);
}

#[test]
fn sampler_revision_swaps_retire_audio_only_on_the_control_thread() {
    use grooviq_dsp::sampler::{KeyMode, Region, RegionBank};
    let id = ChannelId(1);
    let initial = EngineState {
        channels: vec![ChannelSetup::sampler(
            id,
            None,
            vec![],
            ChannelMix::default(),
        )],
        ..EngineState::default()
    };
    let (mut c, mut p) = engine_with(EngineConfig { sample_rate: SR }, initial);
    let mut out = [0.; 128];
    let mut owners = Vec::new();
    let instance = c.channel_instance(id).unwrap();
    for index in 0..100 {
        let bank = Arc::new(
            RegionBank::new(
                tone_sample(16000),
                &[Region::new(index, 60, 0..16000)],
                KeyMode::Slices,
            )
            .unwrap(),
        );
        owners.push(Arc::downgrade(&bank));
        c.publish_sampler(
            id,
            instance,
            grooviq_engine::SamplerChange::Edit,
            Some(bank),
            &[],
        )
        .unwrap();
        c.send(Command::ChannelNote {
            channel: id,
            key: 60,
            velocity: 1.,
            on: true,
            id: NoteId(index + 1),
        })
        .unwrap();
        realtime(|| p.process(&mut out, 2));
        c.check_health();
    }
    assert!(out.iter().any(|v| v.abs() > 0.01));
    assert!(owners[0].upgrade().is_none());
    assert!(owners.last().unwrap().upgrade().is_some());
    c.remove_channel(id).unwrap();
    for _ in 0..8 {
        realtime(|| p.process(&mut out, 2));
    }
    c.check_health();
    assert!(owners.iter().all(|w| w.upgrade().is_none()));
}

#[test]
fn sampler_publication_returns_both_owners_and_fades_without_callback_drops() {
    use grooviq_dsp::sampler::{KeyMode, Region, RegionBank};
    use grooviq_engine::SamplerChange;
    let id = ChannelId(1);
    let initial = EngineState {
        channels: vec![ChannelSetup::sampler(
            id,
            None,
            vec![],
            ChannelMix::default(),
        )],
        ..EngineState::default()
    };
    let (mut c, mut p) = engine_with(EngineConfig { sample_rate: SR }, initial);
    let instance = c.channel_instance(id).unwrap();
    let mut out = [0.; 128];
    let mut owners = Vec::new();
    for i in 0..64 {
        let original = tone_sample(4096);
        let bank = Arc::new(
            RegionBank::new(
                tone_sample(4096),
                &[Region::new(i, 60, 0..4096)],
                KeyMode::Slices,
            )
            .unwrap(),
        );
        owners.push((Arc::downgrade(&original), Arc::downgrade(&bank)));
        c.publish_sampler(
            id,
            instance,
            SamplerChange::Replace(Some(original)),
            Some(bank),
            &[(3, 0.125), (4, 0.875)],
        )
        .unwrap();
        c.send(Command::ChannelNote {
            channel: id,
            key: 60,
            velocity: 1.,
            on: true,
            id: NoteId(i + 1),
        })
        .unwrap();
        realtime(|| p.process(&mut out, 2));
        if i > 0 {
            let (source, revision) = &owners[i as usize - 1];
            assert!(source.upgrade().is_some() && revision.upgrade().is_some());
            c.check_health();
            assert!(source.upgrade().is_none() && revision.upgrade().is_none());
        }
    }
    assert!(out.iter().any(|x| x.abs() > 0.001));
    c.publish_sampler(id, instance, SamplerChange::Replace(None), None, &[])
        .unwrap();
    for _ in 0..8 {
        realtime(|| p.process(&mut out, 2));
    }
    c.check_health();
    assert_eq!(out, [0.; 128]);
    assert!(
        owners
            .iter()
            .all(|(s, b)| s.upgrade().is_none() && b.upgrade().is_none())
    );
}

// Each violation terminates the process. Use this same binary so a stale,
// unsanitized build cannot pass the controls on behalf of the real suite.
#[cfg(target_os = "macos")]
#[test]
fn rtsan_self_check() {
    if !RTSAN {
        return;
    }
    const CONTROL: &str = "GROOVIQ_RTSAN_CONTROL";
    if let Ok(case) = std::env::var(CONTROL) {
        match case.as_str() {
            "clean" => realtime(|| ()),
            "malloc" => drop(realtime(|| std::hint::black_box(Box::new(42_u64)))),
            "open" => drop(realtime(|| std::fs::File::open("/dev/null").unwrap())),
            "pthread_mutex_lock" => {
                let mutex = Mutex::new(());
                drop(mutex.lock().unwrap());
                drop(realtime(|| mutex.lock().unwrap()));
            }
            _ => panic!("unknown RTSan control"),
        }
        return;
    }

    let exe = std::env::current_exe().unwrap();
    for case in ["clean", "malloc", "open", "pthread_mutex_lock"] {
        let output = std::process::Command::new(&exe)
            .args(["--exact", "rtsan_self_check", "--nocapture"])
            .env(CONTROL, case)
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        if case == "clean" {
            assert!(
                output.status.success()
                    && String::from_utf8_lossy(&output.stdout)
                        .contains("test result: ok. 1 passed;"),
                "clean RTSan control failed: {stderr}"
            );
        } else {
            assert!(
                !output.status.success()
                    && stderr.contains("ERROR: RealtimeSanitizer: unsafe-library-call")
                    && stderr.contains(&format!(
                        "Intercepted call to real-time unsafe function `{case}`"
                    )),
                "missing RTSan report for {case}: {stderr}"
            );
        }
    }
    println!("RTSan controls passed: clean, malloc, open, pthread_mutex_lock");
}

#[test]
fn sampler_audition_switches_repeats_and_retires_off_the_callback() {
    use grooviq_dsp::sampler::{KeyMode, Region, RegionBank};
    use grooviq_engine::{BLOCK, SamplerChange, SamplerPreview};
    let id = ChannelId(1);
    let source = Arc::new(SampleBuf {
        rate: SR,
        l: vec![0.25; 127],
        r: vec![-0.25; 127],
    });
    let state = EngineState {
        channels: vec![ChannelSetup::sampler(
            id,
            Some(source.clone()),
            vec![],
            ChannelMix::default(),
        )],
        ..Default::default()
    };
    let (c, p) = engine_with(EngineConfig { sample_rate: SR }, state.clone());
    let instance = c.channel_instance(id).unwrap();
    let c = Arc::new(Mutex::new(c));
    let opened = Arc::new(Mutex::new(None));
    let out = AudioOutput::start(
        Box::new(OneDevice(opened.clone())),
        c.clone(),
        p,
        OutputChoice::SystemDefault,
        false,
        Box::new(|_| {}),
    );
    let slot = opened.lock().unwrap().clone().unwrap();
    let mut buf = [0.; BLOCK * 2];
    let first = out
        .begin_sampler_preview(id, instance, SamplerPreview::Edited, true)
        .unwrap();
    realtime(|| slot.process(&mut buf, 2));
    assert!(buf.iter().any(|&v| v != 0.));
    for _ in 0..12 {
        let bank = RegionBank::new(
            source.clone(),
            &[Region::new(1, 63, 0..63), Region::new(2, 60, 63..127)],
            KeyMode::Slices,
        )
        .unwrap();
        c.lock()
            .unwrap()
            .publish_sampler(id, instance, SamplerChange::Edit, Some(Arc::new(bank)), &[])
            .unwrap();
        realtime(|| slot.process(&mut buf, 2));
    }
    // A one-frame pass wraps 64 times per block. The held release and
    // the following trigger must always fit their prepared event storage.
    let tiny = RegionBank::prepare_trimmed(
        source.clone(),
        &[Region::new(0, 60, 0..127)],
        KeyMode::Whole,
        0,
        0,
        1.,
        Some(0..1),
    )
    .unwrap();
    c.lock()
        .unwrap()
        .publish_sampler(id, instance, SamplerChange::Edit, Some(Arc::new(tiny)), &[])
        .unwrap();
    for _ in 0..4 {
        realtime(|| slot.process(&mut buf, 2));
    }
    c.lock()
        .unwrap()
        .set_channel_params(id, &[(0, 72.), (1, -12.)])
        .unwrap();
    realtime(|| slot.process(&mut buf, 2));
    let second = out
        .begin_sampler_preview(id, instance, SamplerPreview::Original, true)
        .unwrap();
    c.lock().unwrap().stop_sampler_preview(first);
    realtime(|| slot.process(&mut buf, 2));
    assert!(buf.iter().any(|&v| v != 0.));
    c.lock().unwrap().stop_sampler_preview(second);
    for _ in 0..5 {
        realtime(|| slot.process(&mut buf, 2));
    }
    assert_eq!(buf, [0.; BLOCK * 2]);
    c.lock().unwrap().check_health();

    let token = out
        .begin_sampler_preview(id, instance, SamplerPreview::Original, true)
        .unwrap();
    realtime(|| slot.process(&mut buf, 2));
    assert!(buf.iter().any(|&v| v != 0.));
    c.lock().unwrap().remove_channel(id).unwrap();
    let mut release = [0.; 6 * BLOCK * 2];
    realtime(|| slot.process(&mut release, 2));
    assert!(release[10 * BLOCK..].iter().all(|&v| v == 0.));
    let mut controller = c.lock().unwrap();
    assert_eq!(controller.sampler_preview_position(token), None);
    controller.check_health();

    drop(controller);
    for next in [EngineState::default(), state.clone()] {
        c.lock().unwrap().load_state(state.clone()).unwrap();
        realtime(|| slot.process(&mut buf, 2));
        let instance = c.lock().unwrap().channel_instance(id).unwrap();
        let token = out
            .begin_sampler_preview(id, instance, SamplerPreview::Original, true)
            .unwrap();
        realtime(|| slot.process(&mut buf, 2));
        assert!(buf.iter().any(|&v| v != 0.));
        c.lock().unwrap().stop_sampler_preview(token);
        realtime(|| slot.process(&mut buf, 2));
        c.lock().unwrap().load_state(next).unwrap();
        realtime(|| slot.process(&mut release, 2));
        assert!(release[10 * BLOCK..].iter().all(|&v| v == 0.));
        c.lock().unwrap().check_health();
    }

    let bad = Arc::new(SampleBuf {
        rate: SR,
        l: vec![f32::NAN; 127],
        r: vec![0.; 127],
    });
    let instance = c.lock().unwrap().channel_instance(id).unwrap();
    c.lock().unwrap().set_channel_sample(id, Some(bad)).unwrap();
    let token = out
        .begin_sampler_preview(id, instance, SamplerPreview::Original, true)
        .unwrap();
    realtime(|| slot.process(&mut buf, 2));
    assert_eq!(buf, [0.; BLOCK * 2]);
    let controller = c.lock().unwrap();
    assert!(controller.live().guard_hits > 0);
    assert_eq!(controller.sampler_preview_position(token), None);
}
