use grooviq_dsp::sampler::{KeyMode, Region, RegionBank, SPEC};
use grooviq_engine::{
    AudioProcessor, BLOCK, ChannelId, ChannelMix, ChannelSetup, Command, ControlError,
    EngineConfig, EngineState, ExportOptions, NoteId, SampleBuf, SeqNote, WavFormat, engine_with,
    export_wav, render_offline_with,
};
use std::sync::{Arc, atomic::AtomicBool};

const ID: ChannelId = ChannelId(1);
const CFG: EngineConfig = EngineConfig {
    sample_rate: 48000.,
};

fn pcm(value: f32) -> Arc<SampleBuf> {
    Arc::new(SampleBuf {
        rate: CFG.sample_rate,
        l: vec![value; 8192],
        r: vec![-value; 8192],
    })
}

fn revision(value: f32, key: u8) -> Arc<RegionBank> {
    Arc::new(RegionBank::new(pcm(value), &[Region::new(1, key, 0..8192)], KeyMode::Slices).unwrap())
}

fn state() -> EngineState {
    let mut params = SPEC.map(|(_, _, d)| d);
    params[7] = 0.;
    params[11] = 1.;
    params[14] = 0.;
    EngineState {
        channels: vec![ChannelSetup::sampler(
            ID,
            Some(pcm(0.125)),
            params.to_vec(),
            ChannelMix::default(),
        )],
        ..EngineState::default()
    }
}

fn note(key: u8, on: bool) -> Command {
    Command::ChannelNote {
        channel: ID,
        key,
        velocity: 1.,
        on,
        id: NoteId(u64::from(key)),
    }
}

fn block(p: &mut AudioProcessor) -> Vec<f32> {
    let mut out = vec![0.; BLOCK * 2];
    p.process(&mut out, 2);
    assert!(out.as_chunks::<2>().0.iter().all(|lr| lr[0] == -lr[1]));
    out.into_iter().step_by(2).collect()
}

#[test]
fn held_voice_pins_its_revision() {
    let (mut c, mut p) = engine_with(CFG, state());
    let old = revision(0.25, 61);
    let weak = Arc::downgrade(&old);
    c.set_sampler_revision(ID, old).unwrap();
    c.send(note(61, true)).unwrap();
    let old_tail = block(&mut p);
    assert_eq!(old_tail, [0.25; BLOCK]);
    c.set_sampler_revision(ID, revision(-0.5, 72)).unwrap();
    c.send(note(61, true)).unwrap(); // unmapped in the new revision
    let held_after_swap = block(&mut p);
    assert_eq!(held_after_swap, old_tail);
    c.check_health();
    assert!(weak.upgrade().is_some());
    c.send(note(72, true)).unwrap();
    assert_eq!(block(&mut p), [-0.25; BLOCK]);
    c.send(note(61, false)).unwrap();
    for _ in 0..4 {
        block(&mut p);
    }
    let next_trigger = block(&mut p);
    let new_start = vec![-0.5; BLOCK];
    assert_eq!(next_trigger, new_start);
    c.check_health();
    assert!(weak.upgrade().is_none());
    c.send(note(72, false)).unwrap();
    for _ in 0..4 {
        block(&mut p);
    }
    assert_eq!(block(&mut p), [0.; BLOCK]);
}

#[test]
fn original_and_edited_hits_survive_rapid_undo_then_replacement_cuts_both() {
    let (mut c, mut p) = engine_with(CFG, state());
    c.send(note(60, true)).unwrap();
    assert_eq!(block(&mut p), [0.125; BLOCK]);
    let a = revision(0.25, 61);
    let b = revision(-0.5, 72);
    c.set_sampler_revision(ID, a.clone()).unwrap();
    c.send(note(61, true)).unwrap();
    assert_eq!(block(&mut p), [0.375; BLOCK]);
    for _ in 0..100 {
        c.set_sampler_revision(ID, b.clone()).unwrap();
        c.set_sampler_revision(ID, a.clone()).unwrap();
        assert_eq!(block(&mut p), [0.375; BLOCK]);
        c.check_health();
    }
    c.set_channel_sample(ID, Some(pcm(-0.125))).unwrap();
    assert_eq!(block(&mut p), [0.; BLOCK]);
    c.send(note(60, true)).unwrap();
    assert_eq!(block(&mut p), [-0.125; BLOCK]);
    assert!(
        c.state().channels[0]
            .instrument
            .sampler_revision()
            .is_none()
    );
}

#[test]
fn admission_failure_does_not_change_the_mirror_or_the_next_hit() {
    let (mut c, mut p) = engine_with(CFG, state());
    let first = revision(0.25, 61);
    c.set_sampler_revision(ID, first.clone()).unwrap();
    block(&mut p);
    while c
        .send(Command::SetSamplerParam {
            channel: ID,
            index: 14,
            value: 0.,
        })
        .is_ok()
    {}
    assert_eq!(
        c.set_sampler_revision(ID, revision(-0.5, 72)),
        Err(ControlError::Full)
    );
    assert!(Arc::ptr_eq(
        c.state().channels[0].instrument.sampler_revision().unwrap(),
        &first
    ));
    block(&mut p);
    c.send(note(61, true)).unwrap();
    assert_eq!(block(&mut p), [0.25; BLOCK]);
    // Each publication reclaims completed returns, even between health checks.
    for _ in 0..256 {
        c.set_sampler_revision(ID, revision(-0.5, 72)).unwrap();
        block(&mut p);
    }
    c.set_sampler_revision(ID, first).unwrap();
    block(&mut p);
}

#[test]
fn load_rate_change_and_offline_render_use_the_complete_map() {
    let (mut c, mut p) = engine_with(CFG, state());
    c.set_sampler_revision(ID, revision(0.25, 72)).unwrap();
    let edited = c.state().clone();
    assert!(c.reconfigure(
        &mut p,
        EngineConfig {
            sample_rate: 96000.
        }
    ));
    c.send(note(60, true)).unwrap();
    assert_eq!(block(&mut p), [0.; BLOCK]);
    c.send(note(72, true)).unwrap();
    assert_eq!(block(&mut p), [0.25; BLOCK]);
    let (mut other, mut processor) = engine_with(CFG, state());
    other.load_state(edited.clone()).unwrap();
    block(&mut processor);
    other.send(note(72, true)).unwrap();
    assert_eq!(block(&mut processor), [0.25; BLOCK]);
    let events = [(0, note(60, true)), (128, note(72, true))];
    let a = render_offline_with(CFG, edited.clone(), &events, 1024, 64);
    let b = render_offline_with(CFG, edited.clone(), &events, 1024, 512);
    assert_eq!(a, b);
    assert_eq!(a[..256], [0.; 256]);
    assert_eq!(a[256..258], [0.25, -0.25]);
    let mut export = edited;
    export.pattern.notes = vec![SeqNote {
        key: 72,
        channel: ID,
        tick: 0,
        length: 240,
        velocity: 1.,
        slide: false,
    }];
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("revision.wav");
    let options = ExportOptions {
        sample_rate: 48000,
        format: WavFormat::Float32,
        loops: 1,
        song_region: None,
        max_tail_seconds: 0.,
    };
    export_wav(
        export,
        &options,
        &path,
        &mut |_| {},
        &AtomicBool::new(false),
    )
    .unwrap();
    let mut wave = hound::WavReader::open(path).unwrap();
    let samples: Vec<_> = wave
        .samples::<f32>()
        .take(128)
        .map(Result::unwrap)
        .collect();
    assert_eq!(samples, a[256..384]);
}

#[test]
fn an_update_cannot_split_a_partly_delivered_block() {
    let (mut c, mut p) = engine_with(CFG, state());
    c.set_sampler_revision(ID, revision(0.25, 61)).unwrap();
    c.send(note(61, true)).unwrap();
    let mut first = [0.; 2];
    p.process(&mut first, 2);
    assert_eq!(first, [0.25, -0.25]);
    c.set_sampler_revision(ID, revision(-0.5, 72)).unwrap();
    c.send(note(72, true)).unwrap();
    let x = block(&mut p);
    assert_eq!(x[..BLOCK - 1], [0.25; BLOCK - 1]);
    assert_eq!(x[BLOCK - 1], -0.25);
}

#[test]
fn unknown_and_synth_channels_reject_a_revision_without_state_changes() {
    let mut setup = state();
    setup.channels.push(ChannelSetup::synth(
        ChannelId(2),
        vec![],
        ChannelMix::default(),
    ));
    let (mut c, _) = engine_with(CFG, setup);
    let before = c.state().clone();
    assert_eq!(
        c.set_sampler_revision(ChannelId(2), revision(0.25, 61)),
        Err(ControlError::WrongInstrument)
    );
    assert_eq!(
        c.set_sampler_revision(ChannelId(3), revision(0.25, 61)),
        Err(ControlError::UnknownChannel)
    );
    assert_eq!(c.state(), &before);
}

#[test]
fn fading_voice_pins_its_bank_until_the_last_fade_frame() {
    use grooviq_dsp::{Device, NoteEvent, sampler::Sampler};
    let mut sampler = Sampler::new(CFG.sample_rate);
    sampler.set_param(14, 0.);
    let old = revision(0.25, 60);
    let weak = Arc::downgrade(&old);
    assert!(sampler.set_revision(old).is_none());
    let note = NoteEvent {
        offset: 0,
        key: 60,
        id: 1,
        on: true,
        velocity: 1.,
        slide: false,
    };
    sampler.process(&mut [0.; 64], &mut [0.; 64], None, &[note]);
    sampler.choke();
    assert!(sampler.set_revision(revision(-0.5, 60)).is_none());
    assert!(sampler.take_retired_revision().is_none());
    let mut left = [0.; 143];
    sampler.process(
        &mut left,
        &mut [0.; 143],
        None,
        &[NoteEvent { id: 2, ..note }],
    );
    assert_eq!(left[71], -0.375);
    assert!(left[142] > -0.5);
    assert!(sampler.take_retired_revision().is_none());
    let mut end = [0.; 1];
    sampler.process(&mut end, &mut [0.; 1], None, &[]);
    assert_eq!(end, [-0.5]);
    let retired = sampler.take_retired_revision().unwrap();
    assert!(Arc::ptr_eq(&retired, &weak.upgrade().unwrap()));
    drop(retired);
    assert!(weak.upgrade().is_none());
}

#[test]
fn mono_and_legato_return_to_the_held_pitch_on_the_new_bank() {
    for mode in [1., 2.] {
        let (mut c, mut p) = engine_with(CFG, state());
        c.send(Command::SetSamplerParam {
            channel: ID,
            index: 27,
            value: mode,
        })
        .unwrap();
        let old = Arc::new(
            RegionBank::new(pcm(0.25), &[Region::new(1, 60, 0..8192)], KeyMode::One(1)).unwrap(),
        );
        c.set_sampler_revision(ID, old).unwrap();
        c.send(note(48, true)).unwrap();
        assert_eq!(block(&mut p), [0.25; BLOCK]);
        let l: Vec<_> = (0..8192).map(|i| -(i as f32 / 8192.)).collect();
        let ramp = Arc::new(SampleBuf {
            rate: CFG.sample_rate,
            r: l.iter().map(|x| -x).collect(),
            l,
        });
        let new = Arc::new(
            RegionBank::new(ramp, &[Region::new(2, 60, 0..8192)], KeyMode::Whole).unwrap(),
        );
        c.set_sampler_revision(ID, new).unwrap();
        c.send(note(55, true)).unwrap();
        for _ in 0..3 {
            block(&mut p);
        }
        let before = block(&mut p);
        assert!(before[0] < 0.);
        let slope = |x: &[f32]| (x[0] - x[32]) * 8192. / 32.;
        assert!((slope(&before) - 0.74915).abs() < 0.0001);
        c.send(note(55, false)).unwrap();
        let returned = block(&mut p);
        assert!(returned[0] < before[63]);
        assert!((slope(&returned) - 0.5).abs() < 0.0001);
        c.send(note(48, false)).unwrap();
        for _ in 0..4 {
            block(&mut p);
        }
        assert_eq!(block(&mut p), [0.; BLOCK]);
    }
}

fn ramp_bank(mode: KeyMode, base: f32) -> Arc<RegionBank> {
    let l: Vec<_> = (0..16384).map(|i| base + i as f32 / 65536.).collect();
    let audio = Arc::new(SampleBuf {
        rate: CFG.sample_rate,
        r: l.iter().map(|x| -x).collect(),
        l,
    });
    Arc::new(RegionBank::new(audio, &[Region::new(1, 60, 0..16384)], mode).unwrap())
}

fn hit(key: u8, on: bool, slide: bool) -> grooviq_dsp::NoteEvent {
    grooviq_dsp::NoteEvent {
        offset: 0,
        key,
        velocity: 1.,
        on,
        slide,
        id: u64::from(key),
    }
}

fn play(s: &mut grooviq_dsp::sampler::Sampler, events: &[grooviq_dsp::NoteEvent]) -> [f32; BLOCK] {
    use grooviq_dsp::Device;
    let mut left = [0.; BLOCK];
    s.process(&mut left, &mut [0.; BLOCK], None, events);
    left
}

fn sampler(mode: f32) -> grooviq_dsp::sampler::Sampler {
    use grooviq_dsp::Device;
    let mut s = grooviq_dsp::sampler::Sampler::new(CFG.sample_rate);
    for (index, value) in [(7, 0.), (11, 1.), (14, 0.), (27, mode)] {
        s.set_param(index, value);
    }
    s
}

#[test]
fn slide_bends_the_held_bank_then_an_ordinary_key_uses_the_edit() {
    for mode in [KeyMode::One(1), KeyMode::Whole, KeyMode::Slices] {
        for voice in [0., 1., 2.] {
            let mut s = sampler(voice);
            s.set_revision(ramp_bank(mode, 0.25));
            let start = play(&mut s, &[hit(60, true, false)]);
            s.set_revision(ramp_bank(mode, -0.5));
            let mut last = play(&mut s, &[hit(72, true, true)]);
            assert!(last[0] > start[63]);
            for _ in 0..48 {
                last = play(&mut s, &[]);
            }
            assert!(last[0] > 0.25);
            assert!(((last[32] - last[0]) * 65536. / 32. - 2.).abs() < 0.001);
            play(&mut s, &[hit(60, false, false), hit(72, false, false)]);
            for _ in 0..4 {
                play(&mut s, &[]);
            }
            assert_eq!(play(&mut s, &[hit(60, true, false)])[0], -0.5);
        }
    }
}

#[test]
fn switching_to_slices_forgets_held_priority_but_keeps_the_last_pitch() {
    let mut s = sampler(1.);
    s.set_revision(ramp_bank(KeyMode::One(1), 0.25));
    play(&mut s, &[hit(48, true, false)]);
    play(&mut s, &[hit(60, true, false)]);
    for _ in 0..4 {
        play(&mut s, &[]);
    }
    s.set_revision(ramp_bank(KeyMode::Slices, -0.5));
    play(&mut s, &[hit(60, false, false)]);
    for _ in 0..4 {
        play(&mut s, &[]);
    }
    assert_eq!(play(&mut s, &[]), [0.; BLOCK]);
    play(&mut s, &[hit(48, false, false)]);
    s.set_revision(ramp_bank(KeyMode::One(1), 0.25));
    let start = play(&mut s, &[hit(72, true, true)]);
    assert!(((start[32] - start[0]) * 65536. / 32. - 1.).abs() < 0.02);
}
