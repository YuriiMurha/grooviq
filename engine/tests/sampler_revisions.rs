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
    // With no control-side collection, completed revisions fill the retirement queue.
    let mut accepted = 0;
    for _ in 0..256 {
        let before = c.state().clone();
        match c.set_sampler_revision(ID, revision(-0.5, 72)) {
            Ok(()) => {
                accepted += 1;
                block(&mut p);
            }
            Err(ControlError::Full) => {
                assert_eq!(c.state(), &before);
                break;
            }
            e => panic!("{e:?}"),
        }
    }
    assert!(accepted > 0 && accepted < 256);
    c.check_health();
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
