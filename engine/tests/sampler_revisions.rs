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
    let instance = c.channel_instance(ID).unwrap();
    let old = revision(0.25, 61);
    let weak = Arc::downgrade(&old);
    c.publish_sampler(ID, instance, SamplerChange::Edit, Some(old), &[])
        .unwrap();
    c.send(note(61, true)).unwrap();
    let old_tail = block(&mut p);
    assert_eq!(old_tail, [0.25; BLOCK]);
    c.publish_sampler(
        ID,
        instance,
        SamplerChange::Edit,
        Some(revision(-0.5, 72)),
        &[],
    )
    .unwrap();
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
    let instance = c.channel_instance(ID).unwrap();
    c.send(note(60, true)).unwrap();
    assert_eq!(block(&mut p), [0.125; BLOCK]);
    let a = revision(0.25, 61);
    let b = revision(-0.5, 72);
    c.publish_sampler(ID, instance, SamplerChange::Edit, Some(a.clone()), &[])
        .unwrap();
    c.send(note(61, true)).unwrap();
    assert_eq!(block(&mut p), [0.375; BLOCK]);
    for _ in 0..100 {
        c.publish_sampler(ID, instance, SamplerChange::Edit, Some(b.clone()), &[])
            .unwrap();
        c.publish_sampler(ID, instance, SamplerChange::Edit, Some(a.clone()), &[])
            .unwrap();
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
    let instance = c.channel_instance(ID).unwrap();
    let first = revision(0.25, 61);
    c.publish_sampler(ID, instance, SamplerChange::Edit, Some(first.clone()), &[])
        .unwrap();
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
        c.publish_sampler(
            ID,
            instance,
            SamplerChange::Edit,
            Some(revision(-0.5, 72)),
            &[]
        ),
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
        c.publish_sampler(
            ID,
            instance,
            SamplerChange::Edit,
            Some(revision(-0.5, 72)),
            &[],
        )
        .unwrap();
        block(&mut p);
    }
    c.publish_sampler(ID, instance, SamplerChange::Edit, Some(first), &[])
        .unwrap();
    block(&mut p);
}

#[test]
fn load_rate_change_and_offline_render_use_the_complete_map() {
    let (mut c, mut p) = engine_with(CFG, state());
    let instance = c.channel_instance(ID).unwrap();
    c.publish_sampler(
        ID,
        instance,
        SamplerChange::Edit,
        Some(revision(0.25, 72)),
        &[],
    )
    .unwrap();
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
    let instance = c.channel_instance(ID).unwrap();
    c.publish_sampler(
        ID,
        instance,
        SamplerChange::Edit,
        Some(revision(0.25, 61)),
        &[],
    )
    .unwrap();
    c.send(note(61, true)).unwrap();
    let mut first = [0.; 2];
    p.process(&mut first, 2);
    assert_eq!(first, [0.25, -0.25]);
    c.publish_sampler(
        ID,
        instance,
        SamplerChange::Edit,
        Some(revision(-0.5, 72)),
        &[],
    )
    .unwrap();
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
        c.publish_sampler(
            ChannelId(2),
            c.channel_instance(ChannelId(2)).unwrap(),
            SamplerChange::Edit,
            Some(revision(0.25, 61)),
            &[]
        ),
        Err(ControlError::WrongInstrument)
    );
    assert_eq!(
        c.publish_sampler(
            ChannelId(3),
            0,
            SamplerChange::Edit,
            Some(revision(0.25, 61)),
            &[]
        ),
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
        let instance = c.channel_instance(ID).unwrap();
        c.send(Command::SetSamplerParam {
            channel: ID,
            index: 27,
            value: mode,
        })
        .unwrap();
        let old = Arc::new(
            RegionBank::new(pcm(0.25), &[Region::new(1, 60, 0..8192)], KeyMode::One(1)).unwrap(),
        );
        c.publish_sampler(ID, instance, SamplerChange::Edit, Some(old), &[])
            .unwrap();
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
        c.publish_sampler(ID, instance, SamplerChange::Edit, Some(new), &[])
            .unwrap();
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

use grooviq_engine::{
    AutomationClip, AutomationPoint, AutomationSchedule, AutomationSegment, AutomationTarget,
    InstrumentKind, PlaybackMode, SamplerChange,
};

fn marked_pcm() -> Arc<SampleBuf> {
    let mut l = vec![0.; 1024];
    for (i, sample) in [(0, 0.125), (256, 0.25), (512, 0.375), (1023, 0.5)] {
        l[i] = sample;
    }
    Arc::new(SampleBuf {
        rate: CFG.sample_rate,
        r: l.iter().map(|x| -x).collect(),
        l,
    })
}

#[test]
fn replacement_merges_only_changed_values_and_restores_the_first_hit_after_rebuild() {
    let (mut c, mut p) = engine_with(CFG, state());
    let instance = c.channel_instance(ID).unwrap();
    c.set_channel_params(ID, &[(3, 0.5), (4, 0.75), (16, 0.25)])
        .unwrap();
    let staged = SamplerChange::Replace(Some(marked_pcm()));
    // A knob moves after staging. Reverse must still start at the new last frame.
    c.set_channel_params(ID, &[(5, 1.)]).unwrap();
    c.publish_sampler(ID, instance, staged, None, &[(7, 2.)])
        .unwrap();
    let params = c.state().channels[0].instrument.params();
    assert_eq!(params[7], SPEC[7].1);
    assert_eq!(
        (params[3], params[4], params[16], params[5]),
        (0., 1., 0., 1.)
    );
    c.send(note(60, true)).unwrap();
    assert_eq!(block(&mut p)[0], 0.5);
    c.publish_sampler(
        ID,
        instance,
        SamplerChange::Replace(Some(marked_pcm())),
        None,
        &[(3, 0.25), (5, 0.)],
    )
    .unwrap();
    let snapshot = c.state().clone();
    assert!(c.reconfigure(
        &mut p,
        EngineConfig {
            sample_rate: 96000.
        }
    ));
    c.send(note(60, true)).unwrap();
    assert_eq!(block(&mut p)[0], 0.25);
    let events = [(0, note(60, true))];
    let offline = render_offline_with(CFG, snapshot.clone(), &events, 1024, 64);
    assert_eq!(offline[0], 0.25);
    assert_eq!(
        offline,
        render_offline_with(CFG, snapshot, &events, 1024, 512)
    );
}

#[test]
fn edit_then_original_preserves_old_voices_and_releases_on_their_own_keys() {
    let (mut c, mut p) = engine_with(CFG, state());
    let instance = c.channel_instance(ID).unwrap();
    c.send(note(60, true)).unwrap();
    assert_eq!(block(&mut p), [0.125; BLOCK]);
    c.publish_sampler(
        ID,
        instance,
        SamplerChange::Edit,
        Some(revision(0.25, 61)),
        &[],
    )
    .unwrap();
    c.send(note(61, true)).unwrap();
    assert_eq!(block(&mut p), [0.375; BLOCK]);
    c.publish_sampler(ID, instance, SamplerChange::Edit, None, &[])
        .unwrap();
    assert_eq!(block(&mut p), [0.375; BLOCK]);
    c.send(note(61, false)).unwrap();
    for _ in 0..5 {
        block(&mut p);
    }
    assert_eq!(block(&mut p), [0.125; BLOCK]);
    c.send(note(60, false)).unwrap();
    for _ in 0..5 {
        block(&mut p);
    }
    assert_eq!(block(&mut p), [0.; BLOCK]);
    c.send(note(60, true)).unwrap();
    assert_eq!(block(&mut p), [0.125; BLOCK]);
}

#[test]
fn automation_stays_audible_until_the_new_base_takes_over() {
    let mut initial = state();
    initial.bpm = 120.;
    initial.playback_mode = PlaybackMode::Song;
    initial.song.end_tick = 960;
    initial.song.automation = AutomationSchedule::build(
        vec![AutomationClip {
            target: AutomationTarget::InstrumentParam {
                channel: ID,
                instrument: InstrumentKind::Sampler,
                param: 3,
            },
            start_tick: 0,
            priority: 1,
            offset_tick: 0,
            length_ticks: 5,
            points: vec![AutomationPoint {
                tick: 0,
                value: 0.5,
                segment: AutomationSegment::Hold,
            }],
        }],
        &initial.channels,
    )
    .unwrap();
    let (mut c, mut p) = engine_with(CFG, initial);
    c.send(Command::Play).unwrap();
    block(&mut p);
    c.publish_sampler(
        ID,
        c.channel_instance(ID).unwrap(),
        SamplerChange::Replace(Some(marked_pcm())),
        None,
        &[(3, 0.25)],
    )
    .unwrap();
    c.send(note(60, true)).unwrap();
    assert_eq!(block(&mut p)[0], 0.375);
    c.send(note(60, true)).unwrap();
    assert_eq!(block(&mut p)[0], 0.25);
    assert_eq!(c.state().channels[0].instrument.params()[3], 0.25);
}

#[test]
fn rejected_publications_cannot_change_audio_or_consume_the_next_channel_instance() {
    let (mut c, mut p) = engine_with(CFG, state());
    let stale = c.channel_instance(ID).unwrap();
    c.load_state(state()).unwrap();
    block(&mut p);
    let instance = c.channel_instance(ID).unwrap();
    assert_ne!(stale, instance);
    let before = c.state().clone();
    for (stamp, delta) in [
        (stale, vec![(3, 0.25)]),
        (instance, vec![(4, f32::NAN)]),
        (instance, vec![(29, 1.)]),
        (instance, vec![(3, 0.), (3, 0.5)]),
    ] {
        assert_eq!(
            c.publish_sampler(
                ID,
                stamp,
                SamplerChange::Replace(Some(marked_pcm())),
                Some(revision(-0.75, 60)),
                &delta
            ),
            Err(ControlError::Rejected)
        );
    }
    while c
        .send(Command::SetSamplerParam {
            channel: ID,
            index: 14,
            value: 0.,
        })
        .is_ok()
    {}
    assert_eq!(
        c.publish_sampler(ID, instance, SamplerChange::Replace(None), None, &[(5, 1.)]),
        Err(ControlError::Full)
    );
    assert_eq!(c.state(), &before);
    block(&mut p);
    c.send(note(60, true)).unwrap();
    assert_eq!(block(&mut p), [0.125; BLOCK]);
}

fn swap_bass(callback: usize, at: usize, replace: bool, mix: ChannelMix) -> [Vec<f32>; 2] {
    let mut initial = state();
    let l: Vec<_> = (0..4096)
        .map(|i| 0.6 * libm::sinf(i as f32 * std::f32::consts::TAU * 55. / CFG.sample_rate))
        .collect();
    let sound = Arc::new(SampleBuf {
        rate: CFG.sample_rate,
        r: l.iter().map(|x| -x).collect(),
        l,
    });
    initial.channels[0] = ChannelSetup::sampler(
        ID,
        Some(sound),
        initial.channels[0].instrument.params().to_vec(),
        mix,
    );
    let (mut c, mut p) = engine_with(CFG, initial);
    c.send(note(60, true)).unwrap();
    let mut out = vec![0.; 4096];
    let (first, rest) = out.split_at_mut(at * 2);
    for chunk in first.chunks_mut(callback * 2) {
        p.process(chunk, 2);
    }
    if replace {
        c.publish_sampler(
            ID,
            c.channel_instance(ID).unwrap(),
            SamplerChange::Replace(Some(pcm(-0.25))),
            None,
            &[],
        )
        .unwrap();
    }
    for chunk in rest.chunks_mut(callback * 2) {
        p.process(chunk, 2);
    }
    if mix == ChannelMix::default() {
        assert!(out.as_chunks::<2>().0.iter().all(|lr| lr[0] == -lr[1]));
    }
    std::array::from_fn(|i| out.iter().skip(i).step_by(2).copied().collect())
}

#[test]
fn replacing_a_ringing_bass_has_no_larger_step_than_the_uninterrupted_note() {
    let step = |pcm: &[f32]| {
        pcm.windows(2)
            .map(|w| (w[1] - w[0]).abs())
            .fold(0., f32::max)
    };
    let panned = ChannelMix {
        volume: 0.5,
        pan: 0.6,
        ..Default::default()
    };
    for (at, mix) in [
        (1024usize, ChannelMix::default()),
        (1041, ChannelMix::default()),
        (1041, panned),
    ] {
        let boundary = at.div_ceil(BLOCK) * BLOCK;
        let mut reference = None;
        for callback in [64, 512] {
            let uncut = swap_bass(callback, at, false, mix);
            let swapped = swap_bass(callback, at, true, mix);
            for (i, gain) in mix.gains(true).into_iter().enumerate() {
                let x = &swapped[i];
                assert_eq!(x[..boundary], uncut[i][..boundary]);
                let last = x[boundary - 1];
                assert!(last.abs() > 0.45 * gain);
                assert!(x[boundary].abs() > 0.45 * gain);
                let span = boundary - 1..boundary + 256;
                let peak = step(&x[span.clone()]);
                let limit = step(&uncut[i][span]);
                assert!(
                    peak > 0. && peak <= limit,
                    "{callback} frames, at {at}, side {i}: {peak} > {limit}"
                );
                // Five milliseconds at 48 kHz is 240 frames.
                assert!((x[boundary + 119] - last * 0.5).abs() < 0.00001);
                assert!(x[boundary + 239..].iter().all(|&v| v == 0.));
            }
            if let Some(previous) = reference {
                assert_eq!(previous, swapped);
            }
            reference = Some(swapped);
        }
    }
}

#[test]
fn replacing_an_idle_one_shot_cannot_revive_its_last_sample() {
    let mut params = SPEC.map(|(_, _, default)| default);
    params[14] = 0.;
    let audio = Arc::new(SampleBuf {
        rate: CFG.sample_rate,
        l: vec![0.5; 192],
        r: vec![-0.5; 192],
    });
    let mut initial = state();
    initial.channels[0] =
        ChannelSetup::sampler(ID, Some(audio), params.to_vec(), ChannelMix::default());
    let (mut c, mut p) = engine_with(CFG, initial);
    c.send(note(60, true)).unwrap();
    for _ in 0..3 {
        assert_eq!(block(&mut p), [0.5; BLOCK]);
    }
    assert_eq!(block(&mut p), [0.; BLOCK]);
    c.publish_sampler(
        ID,
        c.channel_instance(ID).unwrap(),
        SamplerChange::Replace(Some(pcm(-0.25))),
        None,
        &[],
    )
    .unwrap();
    assert_eq!(block(&mut p), [0.; BLOCK]);
    c.send(note(60, true)).unwrap();
    assert_eq!(block(&mut p), [-0.25; BLOCK]);
}

#[test]
fn original_after_relink_plays_the_recovered_source() {
    let mut initial = state();
    initial.channels[0] = ChannelSetup::sampler(
        ID,
        None,
        initial.channels[0].instrument.params().to_vec(),
        ChannelMix::default(),
    );
    let (mut c, mut p) = engine_with(CFG, initial);
    let instance = c.channel_instance(ID).unwrap();
    let source = marked_pcm();
    c.publish_sampler(
        ID,
        instance,
        SamplerChange::Relink(source.clone()),
        Some(revision(0.25, 61)),
        &[],
    )
    .unwrap();
    block(&mut p);
    c.publish_sampler(ID, instance, SamplerChange::Edit, None, &[])
        .unwrap();
    assert!(Arc::ptr_eq(
        c.state().channels[0].instrument.sample().unwrap(),
        &source
    ));
    c.send(note(60, true)).unwrap();
    assert_eq!(block(&mut p)[0], 0.125);
}

#[test]
fn only_replacement_cuts_an_earlier_queued_note_including_on_rebuild() {
    for rebuild in [false, true] {
        for replace in [false, true] {
            let (mut c, mut p) = engine_with(CFG, state());
            let instance = c.channel_instance(ID).unwrap();
            c.send(note(60, true)).unwrap();
            let change = if replace {
                SamplerChange::Replace(Some(pcm(0.5)))
            } else {
                SamplerChange::Edit
            };
            c.publish_sampler(ID, instance, change, Some(revision(0.25, 60)), &[])
                .unwrap();
            if rebuild {
                assert!(c.reconfigure(
                    &mut p,
                    EngineConfig {
                        sample_rate: 96000.
                    }
                ));
            }
            let expected = if replace { 0. } else { 0.25 };
            assert_eq!(
                block(&mut p),
                [expected; BLOCK],
                "rebuild {rebuild}, replace {replace}"
            );
            if replace {
                c.send(note(60, true)).unwrap();
                assert_eq!(block(&mut p), [0.25; BLOCK]);
            }
        }
    }
}

#[test]
fn restoring_an_edit_publishes_bank_and_original_together() {
    let (mut c, mut p) = engine_with(CFG, state());
    let instance = c.channel_instance(ID).unwrap();
    let source = marked_pcm();
    let bank = Arc::new(
        RegionBank::prepare_trimmed(
            source.clone(),
            &[Region::new(0, 60, 0..1024)],
            KeyMode::Whole,
            0,
            0,
            1.,
            Some(256..512),
        )
        .unwrap(),
    );
    for _ in 0..2 {
        c.publish_sampler(ID, instance, SamplerChange::Replace(None), None, &[])
            .unwrap();
        for _ in 0..5 {
            block(&mut p);
        }
        c.send(note(60, true)).unwrap();
        assert_eq!(block(&mut p), [0.; BLOCK]);
        c.publish_sampler(
            ID,
            instance,
            SamplerChange::Replace(Some(source.clone())),
            Some(bank.clone()),
            &[(3, 0.5), (4, 0.75), (16, 0.25)],
        )
        .unwrap();
        let instrument = &c.state().channels[0].instrument;
        assert!(Arc::ptr_eq(instrument.sample().unwrap(), &source));
        assert!(Arc::ptr_eq(instrument.sampler_revision().unwrap(), &bank));
        assert_eq!(&instrument.params()[3..5], &[0., 1.]);
        assert_eq!(instrument.params()[16], 0.25);
        c.send(note(60, true)).unwrap();
        assert_eq!(block(&mut p)[0], 0.25);
        c.publish_sampler(ID, instance, SamplerChange::Edit, None, &[])
            .unwrap();
        c.send(note(60, true)).unwrap();
        assert_eq!(block(&mut p)[0], 0.125);
    }
}
