use super::realtime;
use grooviq_dsp::{
    Device, HostDomain, HostTransport,
    half_time::{HalfTime, SPEC},
};
use grooviq_engine::{mixer::*, *};
use std::sync::Arc;

#[test]
fn controls_capture_retrigger_and_reset_are_realtime() {
    let mut effect = HalfTime::new(48_000.0);
    let mut host = HostTransport {
        domain: HostDomain::Song,
        frame: 0,
        frames: 128,
        sample_rate: 48_000.0,
        bpm: 400.0,
        playing: true,
        anchor_frame: 0,
        anchor_tick: 0.0,
        shift: 0,
        loop_start: 2,
        loop_end: 8,
        stream_generation: 1,
        discontinuity: 0,
        changed: true,
    };
    let dry: [f32; 128] = std::array::from_fn(|i| (i as f32 - 64.0) / 128.0);
    let mut l = dry;
    let mut r = dry;
    realtime(|| {
        effect.set_transport(&host);
        effect.process(&mut l, &mut r, None, &[]);
    });
    assert_ne!(l, dry);
    assert!(effect.meter(1) > 0.0);

    realtime(|| {
        for endpoint in [false, true] {
            for (i, &(lo, hi, _)) in SPEC.iter().enumerate() {
                effect.set_param(i as u32, if endpoint { hi } else { lo });
            }
            effect.set_tempo(20.0);
            host.frame += u64::from(host.frames);
            host.anchor_frame = host.frame;
            host.anchor_tick = 4.0;
            host.discontinuity += 1;
            effect.set_transport(&host);
            effect.process(&mut l, &mut r, None, &[]);
        }
        effect.reset();
        effect.set_tempo(400.0);
        effect.process(&mut l, &mut r, None, &[]);
    });
    assert!(l.iter().chain(&r).all(|v| v.is_finite()));
}

#[test]
fn live_half_time_install_tempo_retrigger_and_removal_are_realtime() {
    const SR: f32 = 48_000.0;
    const INSTALL_FRAME: usize = 4 * BLOCK;
    const TEMPO_FRAME: usize = 16 * BLOCK;
    // At 120 BPM the change lands at tick 40.96. At 400 BPM the remaining
    // 919.04 ticks take 6892.8 frames, rounded up to the sample on the grid.
    const RETRIGGER_FRAME: usize = TEMPO_FRAME + 6893;
    const SOURCE_FRAMES: usize = 16_384;
    let frames = 0..SOURCE_FRAMES;
    let sample = SampleBuf::try_new(
        SR,
        frames.clone().map(|i| (i % 997) as f32 / 4096.0).collect(),
        frames.map(|i| -((i * 7 % 991) as f32) / 4096.0).collect(),
    )
    .unwrap();
    let (audio, diagnostics) = AudioSchedule::build(
        vec![AudioAsset {
            id: 1,
            source_rate: SR as u32,
            source_frames: SOURCE_FRAMES as u64,
            decoded: Some(Arc::new(sample)),
        }],
        vec![AudioClip {
            id: 1,
            asset: 1,
            start_tick: 0,
            source_start: 0,
            source_end: SOURCE_FRAMES as u64,
            gain: 1.0,
            reverse: false,
            fade_in: 0,
            fade_out: 0,
        }],
    )
    .unwrap();
    assert!(diagnostics.is_empty());
    let strip = MixerTrackId(1);
    let insert = InsertId(1);
    let dry_mix = RoutedMix {
        mixer: Mixer {
            tracks: vec![
                Track {
                    id: MASTER,
                    output: None,
                    inserts: vec![],
                },
                Track {
                    id: strip,
                    output: Some(MASTER),
                    inserts: vec![],
                },
            ],
            sources: vec![Source {
                id: SourceId::AudioTrack(1),
                destination: strip,
            }],
            ..Mixer::default()
        },
        gains: vec![],
        devices: vec![],
    };
    let scene = |mix| MixSetup::Controlled {
        mix,
        controls: MixerControls::default(),
    };
    let state = EngineState {
        bpm: 120.0,
        playback_mode: PlaybackMode::Song,
        song: SongData {
            audio: audio.with_tracks(&[(1, 1)]).unwrap(),
            end_tick: 3840,
            end_frame: 96_000,
            frame_rate: SR,
            ..SongData::default()
        },
        mix: scene(dry_mix.clone()),
        ..EngineState::default()
    };
    let config = EngineConfig { sample_rate: SR };
    let (mut controller, mut processor) = engine_with(config, state.clone());
    let (mut dry_controller, mut dry_processor) = engine_with(config, state);
    let mut params = SPEC.map(|s| s.2);
    params[1] = 0.0; // Quarter-note capture, making its seam observable here.
    params[2] = 0.0; // No smoothing, so the first wet sample on the grid equals dry.
    let mut wet_mix = dry_mix.clone();
    wet_mix.mixer.tracks[1]
        .inserts
        .push(describe_builtin_insert(insert, "half_time").unwrap());
    wet_mix.devices.push(InsertDevice {
        insert,
        kind: "half_time".into(),
        seed: 0,
        params: params.to_vec(),
    });
    assert_eq!(wet_mix.mixer.tracks[1].inserts[0].latency_frames, 0);
    controller.send(Command::Play).unwrap();
    dry_controller.send(Command::Play).unwrap();

    let mut reference = HalfTime::new(SR);
    for (i, param) in params.into_iter().enumerate() {
        reference.set_param(i as u32, param);
    }
    let mut host = HostTransport {
        domain: HostDomain::Song,
        frame: 0,
        frames: BLOCK as u32,
        sample_rate: SR,
        bpm: 120.0,
        playing: true,
        anchor_frame: 0,
        anchor_tick: 0.0,
        shift: 0,
        loop_start: 0,
        loop_end: 0,
        stream_generation: 1,
        discontinuity: 1,
        changed: false,
    };
    let (mut wet, mut dry) = ([0.0; BLOCK * 2], [0.0; BLOCK * 2]);
    let mut render = || {
        realtime(|| processor.process(&mut wet, 2));
        realtime(|| dry_processor.process(&mut dry, 2));
        (wet, dry)
    };
    for _ in 0..INSTALL_FRAME / BLOCK {
        let (wet, dry) = render();
        assert_eq!(wet, dry);
        assert!(dry.as_chunks::<2>().0.iter().any(|pair| pair[0] != pair[1]));
    }
    controller.set_mix(scene(wet_mix.clone())).unwrap();
    for frame in (INSTALL_FRAME..=RETRIGGER_FRAME).step_by(BLOCK) {
        if frame == TEMPO_FRAME {
            controller.send(Command::SetTempo { bpm: 400.0 }).unwrap();
            dry_controller
                .send(Command::SetTempo { bpm: 400.0 })
                .unwrap();
            host.anchor_frame = frame as u64;
            host.anchor_tick = 40.96;
            host.bpm = 400.0;
        }
        let (wet, dry) = render();
        let mut l = std::array::from_fn::<_, BLOCK, _>(|i| dry[2 * i]);
        let mut r = std::array::from_fn::<_, BLOCK, _>(|i| dry[2 * i + 1]);
        host.frame = frame as u64;
        reference.set_transport(&host);
        reference.set_tempo(host.bpm);
        reference.process(&mut l, &mut r, None, &[]);
        assert_ne!(wet, dry, "Half-time should change PCM at frame {frame}");
        for (i, &pair) in wet.as_chunks::<2>().0.iter().enumerate() {
            assert_eq!(pair, [l[i], r[i]], "frame {}", frame + i);
        }
        if (frame..frame + BLOCK).contains(&RETRIGGER_FRAME) {
            let i = 2 * (RETRIGGER_FRAME - frame);
            assert_ne!(wet[i - 2..i], dry[i - 2..i]);
            assert_eq!(wet[i..i + 2], dry[i..i + 2]);
        }
    }

    let dry_revision = controller.set_mix(scene(dry_mix)).unwrap();
    let (fading, dry) = render();
    assert_ne!(fading, dry);
    assert_eq!(
        controller.set_mix(scene(wet_mix.clone())),
        Err(ControlError::Busy)
    );
    for _ in 0..4 {
        render();
    }
    let (retired, dry) = render();
    assert_eq!(retired, dry);
    // The control-side trash drain drops the outgoing owner before releasing its ticket.
    assert!(controller.check_health().is_empty());
    assert_eq!(controller.set_mix(scene(wet_mix)), Ok(dry_revision + 1));
    let (wet, dry) = render();
    assert_ne!(wet, dry);
    assert!(controller.check_health().is_empty());
}
