//! The output owns a fake device. No callback or audio hardware outside the test.
use SamplerPreview::{Edited, Original, OriginalKey};
use grooviq_dsp::sampler::{KeyMode, Region, RegionBank, SPEC};
use grooviq_engine::{mixer::*, *};
use std::num::NonZeroU64;
use std::sync::{Arc, Mutex, atomic::AtomicBool};

const ID: ChannelId = ChannelId(1);
const CFG: EngineConfig = EngineConfig {
    sample_rate: 48000.,
};

fn pcm(l: Vec<f32>) -> Arc<SampleBuf> {
    Arc::new(SampleBuf {
        rate: 48000.,
        r: l.iter().map(|x| -x).collect(),
        l,
    })
}
fn level(value: f32) -> Arc<SampleBuf> {
    pcm(vec![value; 1024])
}
fn state(source: Arc<SampleBuf>) -> EngineState {
    let mut params = SPEC.map(|(_, _, d)| d);
    params[14] = 0.;
    EngineState {
        bpm: 120.,
        channels: vec![ChannelSetup::sampler(
            ID,
            Some(source),
            params.to_vec(),
            ChannelMix::default(),
        )],
        ..Default::default()
    }
}
fn revision(value: f32) -> Arc<RegionBank> {
    Arc::new(RegionBank::new(level(value), &[Region::new(0, 60, 0..1024)], KeyMode::Whole).unwrap())
}
fn device(rate: u32) -> OutputInfo {
    OutputInfo {
        id: rate.to_string(),
        name: "Fake".into(),
        kind: OutputKind::Headphones,
        is_default: true,
        sample_rate: rate,
    }
}
#[derive(Clone, Default)]
struct Fake {
    slot: Arc<Mutex<Option<Arc<AudioSlot>>>>,
    outputs: Arc<Mutex<Vec<OutputInfo>>>,
}
impl OutputBackend for Fake {
    fn outputs(&self) -> Vec<OutputInfo> {
        self.outputs.lock().unwrap().clone()
    }
    fn open(&mut self, info: &OutputInfo, slot: Arc<AudioSlot>) -> Result<u32, String> {
        *self.slot.lock().unwrap() = Some(slot);
        Ok(info.sample_rate)
    }
    fn close(&mut self) {
        *self.slot.lock().unwrap() = None;
    }
}
struct Rig {
    output: AudioOutput,
    fake: Fake,
    c: Arc<Mutex<Controller>>,
    instance: u64,
}
impl Rig {
    fn new(state: EngineState) -> Self {
        let (c, p) = engine_with(CFG, state);
        let instance = c.channel_instance(ID).unwrap();
        let c = Arc::new(Mutex::new(c));
        let fake = Fake::default();
        *fake.outputs.lock().unwrap() = vec![device(48000)];
        let output = AudioOutput::start(
            Box::new(fake.clone()),
            c.clone(),
            p,
            OutputChoice::SystemDefault,
            false,
            Box::new(|_| {}),
        );
        Self {
            output,
            fake,
            c,
            instance,
        }
    }
    fn play(&self, mode: SamplerPreview, repeat: bool) -> NonZeroU64 {
        self.output
            .begin_sampler_preview(ID, self.instance, mode, repeat)
            .unwrap()
    }
    fn position(&self, id: NonZeroU64) -> Option<f32> {
        self.c.lock().unwrap().sampler_preview_position(id)
    }
    fn render(&self, frames: usize) -> Vec<f32> {
        let mut out = vec![0.; frames * 2];
        let slot = self.fake.slot.lock().unwrap().clone().unwrap();
        for part in out.chunks_mut(74) {
            slot.process(part, 2);
        }
        out
    }
    fn left(&self, frames: usize) -> Vec<f32> {
        self.render(frames).into_iter().step_by(2).collect()
    }
    fn send(&self, cmd: Command) {
        self.c.lock().unwrap().send(cmd).unwrap();
    }
    fn edit(&self, bank: Arc<RegionBank>) {
        self.c
            .lock()
            .unwrap()
            .publish_sampler(ID, self.instance, SamplerChange::Edit, Some(bank), &[])
            .unwrap();
    }
}

#[test]
fn no_output_refuses_and_permanent_loss_finishes_even_a_queued_start() {
    for render in [false, true] {
        let r = Rig::new(state(level(0.25)));
        let token = r.play(Edited, true);
        if render {
            assert_eq!(r.left(BLOCK - 1), vec![0.25; BLOCK - 1]);
        }
        r.fake.outputs.lock().unwrap().clear();
        r.output.poll_now();
        assert_eq!(r.position(token), None);
        assert_eq!(
            r.output
                .begin_sampler_preview(ID, r.instance, Edited, false),
            Err(ControlError::NoOutput)
        );
        *r.fake.outputs.lock().unwrap() = vec![device(48000)];
        r.output.poll_now();
        assert_eq!(r.left(BLOCK), vec![0.; BLOCK]);
    }
}

#[test]
fn rate_switch_restarts_the_same_token_and_carries_queued_edits() {
    for queued in [false, true] {
        let r = Rig::new(state(level(0.25)));
        let token = r.play(Edited, true);
        if !queued {
            r.render(512);
            assert_eq!(r.position(token), Some(0.5));
        }
        r.edit(revision(-0.5));
        *r.fake.outputs.lock().unwrap() = vec![device(96000)];
        r.output.poll_now();
        assert_eq!(r.output.current().unwrap().sample_rate, 96000);
        assert_eq!(r.position(token), Some(0.));
        // The 2x conversion interpolates against silence at the source edges.
        let reference = |value| {
            render_offline_with(
                EngineConfig {
                    sample_rate: 96000.,
                },
                state(level(value)),
                &[(
                    0,
                    Command::ChannelNote {
                        channel: ID,
                        key: 60,
                        velocity: 1.,
                        on: true,
                        id: NoteId(1),
                    },
                )],
                2048,
                79,
            )
        };
        let first = reference(0.25);
        assert_eq!(r.render(1024), first[..2048]);
        assert_eq!(r.position(token), Some(0.5));
        assert_eq!(r.render(1024), first[2048..]);
        let swapped = r.render(512);
        assert_eq!(swapped[960..], reference(-0.5)[960..1024]);
        r.c.lock().unwrap().stop_sampler_preview(token);
        smooth(-0.5, &r.left(512), 0.);
    }
}

#[test]
fn gain_changed_during_a_staged_edit_survives_the_repeat_boundary() {
    let r = Rig::new(state(level(0.25)));
    r.play(Edited, true);
    assert_eq!(r.left(BLOCK), vec![0.25; BLOCK]);
    r.edit(revision(-0.25));
    r.c.lock()
        .unwrap()
        .set_channel_params(ID, &[(12, -24.)])
        .unwrap();
    let before = r.left(1024 - BLOCK);
    assert!((0.0..0.1).contains(before.last().unwrap()));
    // The sign identifies the replacement bank. The gain must still
    // be attenuated once the old bank and parameter ramps are gone.
    let after = r.left(960);
    assert!(after[896..].iter().all(|v| (-0.03..-0.01).contains(v)));
}

#[test]
fn latest_edit_waits_for_the_boundary_and_the_old_bank_is_reclaimed() {
    let r = Rig::new(state(level(0.125)));
    let first = revision(0.25);
    let weak = Arc::downgrade(&first);
    r.edit(first);
    let id = r.play(Edited, true);
    assert_eq!(r.left(512), vec![0.25; 512]);
    r.edit(revision(0.5));
    r.edit(revision(-0.25));
    assert_eq!(r.left(512), vec![0.25; 512]);
    assert!(weak.upgrade().is_some());
    r.edit(revision(0.375));
    smooth(0.25, &r.left(512), 0.375);
    assert_eq!(r.position(id), Some(0.5));
    r.c.lock().unwrap().check_health();
    assert!(weak.upgrade().is_none());
}

#[test]
fn late_release_and_queue_pressure_cannot_steal_another_preview() {
    let r = Rig::new(state(level(0.25)));
    assert_eq!(r.left(BLOCK), vec![0.; BLOCK]);
    let first = r.play(Edited, true);
    let second = r.play(Original, true);
    assert_eq!(r.position(first), None);
    r.c.lock().unwrap().stop_sampler_preview(first);
    assert_eq!(r.left(BLOCK), vec![0.25; BLOCK]);
    while r
        .c
        .lock()
        .unwrap()
        .send(Command::SetTempo { bpm: 100. })
        .is_ok()
    {}
    assert_eq!(
        r.output
            .begin_sampler_preview(ID, r.instance, Edited, false),
        Err(ControlError::Full)
    );
    assert!(r.position(second).is_some());
    r.c.lock().unwrap().stop_sampler_preview(second);
    smooth(0.25, &r.left(256), 0.);
    assert_eq!(r.position(second), None);
}

fn press(key: u8) -> Command {
    Command::ChannelNote {
        channel: ID,
        key,
        velocity: 1.,
        on: true,
        id: NoteId(1),
    }
}

#[test]
fn live_and_committed_controls_reach_edited_only() {
    let drag = Command::SetSamplerParam {
        channel: ID,
        index: 12,
        value: -24.,
    };
    let commit = Command::SetChannelParam {
        channel: ID,
        index: 12,
        value: 0.,
    };
    let reference = render_offline_with(
        CFG,
        state(level(0.25)),
        &[(0, press(60)), (64, drag), (704, commit)],
        1024,
        64,
    );
    assert!(reference[1406] < 0.1 && reference[2046] > reference[1406]);
    for mode in [Edited, Original] {
        let r = Rig::new(state(level(0.25)));
        let id = r.play(mode, true);
        let mut actual = r.render(64);
        r.send(drag);
        actual.extend(r.render(640));
        r.c.lock()
            .unwrap()
            .set_channel_params(ID, &[(12, 0.)])
            .unwrap();
        actual.extend(r.render(320));
        if mode == Edited {
            assert_eq!(actual, reference);
        } else {
            assert!(
                actual
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .all(|&lr| lr == [0.25, -0.25])
            );
        }
        assert!(r.position(id).is_some());
    }
}

#[test]
fn original_keys_ignore_edits_and_follow_pitch() {
    let audio = pcm((0..1024).map(|i| i as f32 / 2048.).collect());
    let r = Rig::new(state(audio.clone()));
    r.edit(revision(-0.25));
    r.send(Command::SetSamplerParam {
        channel: ID,
        index: 5,
        value: 1.,
    });
    let a = r.play(OriginalKey(60), false);
    assert_eq!(r.left(128), audio.l[..128]);
    let b = r.play(OriginalKey(72), false);
    r.c.lock().unwrap().stop_sampler_preview(a);
    // The octave uses the same anti-aliasing filter as a fresh sampler.
    assert_eq!(
        r.render(512)[480..],
        render_offline_with(CFG, state(audio), &[(0, press(72))], 512, 64)[480..]
    );
    assert_eq!(r.left(128), vec![0.; 128]);
    assert_eq!(r.position(b), None);
}

#[test]
fn one_uses_the_assigned_slice_at_root_and_whole_uses_the_continuous_bank() {
    let audio = pcm([vec![0.125; 512], vec![-0.25; 512]].concat());
    for mode in [KeyMode::One(9), KeyMode::Whole] {
        let mut s = state(audio.clone());
        let mut params = SPEC.map(|(_, _, v)| v);
        params[0] = 72.;
        params[14] = 0.;
        let bank = RegionBank::new(
            audio.clone(),
            &[Region::new(3, 62, 0..512), Region::new(9, 60, 512..1024)],
            mode,
        )
        .unwrap();
        s.channels[0].instrument = Instrument::EditedSampler {
            sample: Some(audio.clone()),
            bank: Arc::new(bank),
            params: params.to_vec(),
        };
        let r = Rig::new(s);
        let token = r.play(Edited, false);
        let expected = if mode == KeyMode::Whole {
            audio.l.clone()
        } else {
            [vec![-0.25; 512], vec![0.; 512]].concat()
        };
        assert_eq!(r.left(1024), expected);
        assert_eq!(r.position(token), None);
    }
}

#[test]
fn slices_match_written_notes_including_slot_releases_one_shot_and_loop() {
    // 120 BPM at 48 kHz is exactly 25 frames per tick. The second hit
    // moves earlier by 200 frames and the middle interval is silent.
    for (gate, looping) in [(0., 0.), (1., 0.), (1., 1.)] {
        let audio = pcm([vec![0.25; 600], vec![0.5; 500], vec![-0.25; 500]].concat());
        let mut s = state(audio.clone());
        let mut params = SPEC.map(|(_, _, v)| v);
        params[7] = gate;
        params[11] = 1.;
        params[14] = 0.;
        params[15] = looping;
        params[25] = 1.;
        let mut slots = [
            Region::new(3, 67, 0..600),
            Region::new(4, 63, 600..1100),
            Region::new(5, 60, 1100..1600),
        ];
        slots[0].slot_frames = 400;
        slots[1].muted = true;
        slots[1].slot_frames = 400;
        slots[2].slot_frames = 800;
        let bank = RegionBank::new(audio.clone(), &slots, KeyMode::Slices).unwrap();
        s.channels[0].instrument = Instrument::EditedSampler {
            sample: Some(audio),
            bank: Arc::new(bank),
            params: params.to_vec(),
        };
        s.pattern.notes = vec![
            SeqNote {
                channel: ID,
                tick: 0,
                length: 16,
                key: 67,
                velocity: 0.8,
                slide: false,
            },
            SeqNote {
                channel: ID,
                tick: 32,
                length: 32,
                key: 60,
                velocity: 0.8,
                slide: false,
            },
        ];
        let expected = render_offline_with(CFG, s.clone(), &[(0, Command::Play)], 2048, 79);
        let r = Rig::new(s);
        let token = r.play(Edited, false);
        let actual = r.render(2048);
        assert!(expected[0] > 0.1 && expected[1600] < -0.1);
        assert_eq!(
            actual.iter().zip(&expected).position(|(a, b)| a != b),
            None,
            "gate {gate} loop {looping}"
        );
        assert_eq!(r.position(token), None);
    }
}

#[test]
fn explicit_stop_removal_replacement_and_load_finish_queued_or_running_tokens() {
    for active in [true, false] {
        for action in 0..6 {
            let r = Rig::new(state(level(0.25)));
            let id = r.play(Edited, true);
            if active {
                r.render(BLOCK);
            }
            let mut c = r.c.lock().unwrap();
            match action {
                0 => c.send(Command::Stop).unwrap(),
                1 => c.remove_channel(ID).unwrap(),
                2 => c.set_channel_sample(ID, Some(level(0.375))).unwrap(),
                3 => c
                    .publish_sampler(
                        ID,
                        r.instance,
                        SamplerChange::Replace(Some(level(0.5))),
                        None,
                        &[],
                    )
                    .unwrap(),
                4 => c
                    .set_timeline(TimelineUpdate {
                        remove_channel: Some(ID),
                        pattern: Box::default(),
                        song: Box::default(),
                        bpm: 120.,
                        mode: PlaybackMode::Pattern,
                        region: None,
                    })
                    .unwrap(),
                _ => c.load_state(state(level(-0.125))).unwrap(),
            }
            drop(c);
            assert_eq!(r.position(id), None);
            let released = r.left(256);
            if active {
                smooth(0.25, &released, 0.);
            } else {
                assert!(released.iter().all(|&x| x == 0.));
            }
            assert!(r.render(BLOCK).iter().all(|&x| x == 0.));
        }
    }
}

#[test]
fn mute_solo_pan_and_routed_gain_follow_the_selected_channel() {
    for (mute, solo, other_solo, expected) in [
        (true, true, false, 0.),
        (false, false, true, 0.),
        (false, true, true, 0.25),
    ] {
        let mut s = state(level(0.25));
        s.channels[0].mix = ChannelMix {
            mute,
            solo,
            ..Default::default()
        };
        s.channels.push(ChannelSetup::sampler(
            ChannelId(2),
            None,
            vec![],
            ChannelMix {
                solo: other_solo,
                ..Default::default()
            },
        ));
        let r = Rig::new(s);
        let id = r.play(Original, true);
        assert_eq!(r.left(BLOCK), vec![expected; BLOCK]);
        assert!(r.position(id).is_some());
    }
    let mut s = state(level(0.25));
    s.channels[0].mix.pan = 1.;
    s.mix = MixSetup::Routed(RoutedMix {
        mixer: Mixer {
            tracks: vec![
                Track {
                    id: MASTER,
                    output: None,
                    inserts: vec![],
                },
                Track {
                    id: MixerTrackId(3),
                    output: Some(MASTER),
                    inserts: vec![],
                },
            ],
            sources: vec![Source {
                id: SourceId::Channel(1),
                destination: MixerTrackId(3),
            }],
            ..Default::default()
        },
        gains: vec![TrackGain {
            track: MixerTrackId(3),
            left: 0.5,
            right: 0.5,
        }],
        devices: vec![],
    });
    let r = Rig::new(s);
    r.play(Edited, true);
    let out = r.render(BLOCK);
    for &lr in out.as_chunks::<2>().0 {
        assert_eq!(lr, [0., -0.125 * std::f32::consts::SQRT_2]);
    }
}

#[test]
fn preview_keeps_recording_transport_and_export_independent() {
    let mut s = state(level(0.25));
    s.pattern.notes.push(SeqNote {
        tick: 0,
        length: 240,
        key: 60,
        channel: ID,
        velocity: 0.8,
        slide: false,
    });
    let r = Rig::new(s);
    let export = || {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("audition.wav");
        let state = r.c.lock().unwrap().state().clone();
        export_wav(
            state,
            &ExportOptions {
                sample_rate: 48000,
                format: WavFormat::Float32,
                loops: 1,
                song_region: None,
                max_tail_seconds: 0.,
            },
            &path,
            &mut |_| {},
            &AtomicBool::new(false),
        )
        .unwrap();
        std::fs::read(path).unwrap()
    };
    let before = export();
    r.send(Command::SetRecording { on: true });
    let id = r.play(Edited, true);
    assert_eq!(r.left(BLOCK), vec![0.25; BLOCK]);
    assert!(!r.c.lock().unwrap().live().playing);
    r.send(Command::Play);
    r.render(256);
    let mut recorded = Vec::new();
    r.c.lock().unwrap().take_recorded(&mut recorded);
    let start = recorded.len();
    let next = r.play(Original, true);
    assert!(r.position(id).is_none());
    r.render(512);
    r.c.lock().unwrap().stop_sampler_preview(next);
    r.render(128);
    let mut c = r.c.lock().unwrap();
    c.take_recorded(&mut recorded);
    assert_eq!(recorded.len(), start);
    assert!(c.live().playing && c.live().position_ticks > 0);
    drop(c);
    assert_eq!(export(), before);
}

#[test]
fn song_swap_removing_another_channel_keeps_both_the_note_and_the_audition() {
    let mut s = state(levelled_break());
    let Instrument::Sampler { params, .. } = &mut s.channels[0].instrument else {
        unreachable!()
    };
    params[7] = 0.; // Honour the Song note-off instead of playing a one-shot.
    params[11] = 1.;
    s.channels.push(ChannelSetup {
        id: ChannelId(2),
        ..s.channels[0].clone()
    });
    s.playback_mode = PlaybackMode::Song;
    s.song.end_tick = 960;
    s.song.arrangement.length = 960;
    let note = |tick| SongNote {
        tick,
        length: 64,
        channel: ID,
        key: 60,
        velocity: 0.5,
        slide: false,
        clip_id: 1,
    };
    s.song.arrangement.notes.push(note(0));
    let render = |order| {
        let r = Rig::new(s.clone());
        r.send(Command::Play);
        assert!(r.left(256).iter().any(|&v| v != 0.));
        let swap = |at| {
            if order != Some(at) {
                return;
            }
            let mut song = s.song.clone();
            song.arrangement.notes.push(note(480));
            r.c.lock()
                .unwrap()
                .set_timeline(TimelineUpdate {
                    pattern: Box::default(),
                    song: Box::new(song),
                    bpm: s.bpm,
                    mode: PlaybackMode::Song,
                    region: None,
                    remove_channel: Some(ChannelId(2)),
                })
                .unwrap();
        };
        swap("before");
        let token = r.play(Edited, false);
        swap("queued");
        let mut audio = r.render(256);
        swap("playing");
        audio.extend(r.render(2048));
        assert_eq!(r.position(token), Some(2304. / 4800.));
        audio
    };
    let expected = render(None);
    for order in ["before", "queued", "playing"] {
        let actual = render(Some(order));
        assert_eq!(
            actual.iter().zip(&expected).position(|(a, b)| a != b),
            None,
            "{order}"
        );
    }
}

#[test]
fn rejected_requests_and_unrelated_edits_keep_the_same_audition() {
    let r = Rig::new(state(level(0.25)));
    let id = r.play(Edited, true);
    assert!(
        r.output
            .begin_sampler_preview(ID, r.instance + 1, Edited, false)
            .is_err()
    );
    assert!(
        r.output
            .begin_sampler_preview(ID, r.instance, OriginalKey(128), false)
            .is_err()
    );
    r.send(Command::SetTempo { bpm: 92. });
    r.send(Command::SetPlaybackMode {
        mode: PlaybackMode::Song,
    });
    r.send(Command::Seek { tick: 0 });
    r.c.lock()
        .unwrap()
        .relink_sampler_revision(ID, level(0.25), revision(0.25))
        .unwrap();
    assert_eq!(r.left(2048), vec![0.25; 2048]);
    assert!(r.position(id).is_some());
}

#[test]
fn pitch_and_root_changes_refresh_the_duration_on_retrigger() {
    let r = Rig::new(state(level(0.25)));
    let token = r.play(Edited, true);
    r.render(512);
    r.c.lock()
        .unwrap()
        .set_channel_params(ID, &[(0, 72.), (1, 12.)])
        .unwrap();
    r.render(512);
    r.render(256);
    assert_eq!(r.position(token), Some(0.5));
    r.render(256);
    assert!(r.left(128)[100] > 0.2);
}

#[test]
fn a_new_pass_with_changed_timing_releases_the_old_loop() {
    let r = Rig::new(state(level(0.25)));
    r.c.lock()
        .unwrap()
        .set_channel_params(ID, &[(11, 1.), (15, 1.)])
        .unwrap();
    let token = r.play(Edited, true);
    r.render(512);
    r.c.lock()
        .unwrap()
        .set_channel_params(ID, &[(0, 72.), (15, 0.)])
        .unwrap();
    r.render(512);
    // The old gate should be released even though the next root changed.
    r.render(4096);
    assert_eq!(r.left(BLOCK), vec![0.25; BLOCK]);
    assert!(r.position(token).is_some());
}

#[test]
fn trim_and_moved_slices_preserve_the_silent_gap_and_pass_extent() {
    let source = pcm([vec![0.125; 400], vec![-0.25; 400], vec![0.5; 400]].concat());
    let mut regions = [
        Region::new(0, 65, 0..400),
        Region::new(1, 63, 400..800),
        Region::new(2, 61, 800..1200),
    ];
    regions[0].slot_frames = 300;
    regions[1].slot_frames = 500;
    regions[1].muted = true;
    let bank = RegionBank::prepare_trimmed(
        source.clone(),
        &regions,
        KeyMode::Slices,
        0,
        0,
        1.,
        Some(100..1100),
    )
    .unwrap();
    let r = Rig::new(state(source));
    r.edit(Arc::new(bank));
    let token = r.play(Edited, true);
    let out = r.left(1024);
    // The muted slot leaves a gap. One Shot may ring past the moved onset.
    assert!(out[0] > 0.);
    assert_eq!(out[699], 0.);
    assert_eq!(out[700], 0.5 * 0.8);
    assert_eq!(out[1000], 0.125 * 0.8);
    assert_eq!(r.position(token), Some(24. / 1000.));
}

#[test]
fn stop_waits_for_neither_a_future_command_nor_a_drained_queue() {
    let r = Rig::new(state(level(0.25)));
    let id = r.play(Original, true);
    r.render(64);
    r.c.lock().unwrap().send_at(100000, press(60)).unwrap();
    r.c.lock().unwrap().stop_sampler_preview(id);
    assert_eq!(r.position(id), None);
    smooth(0.25, &r.left(256), 0.);
}

fn smooth(previous: f32, samples: &[f32], target: f32) {
    let mut last = previous;
    for &v in samples {
        assert!((v - last).abs() <= 0.006, "step from {last} to {v}");
        last = v;
    }
    assert_eq!(last, target);
}

#[test]
fn reused_number_cannot_send_synth_params_to_a_removed_sampler() {
    let r = Rig::new(state(level(0.25)));
    let id = r.play(Edited, true);
    r.render(BLOCK);
    {
        let mut c = r.c.lock().unwrap();
        c.remove_channel(ID).unwrap();
        c.add_channel(ChannelSetup::synth(ID, vec![], Default::default()))
            .unwrap();
        c.send(Command::SetChannelParam {
            channel: ID,
            index: SPEC.len() as u32,
            value: 0.5,
        })
        .unwrap();
    }
    r.render(512);
    assert_eq!(r.position(id), None);
    assert_eq!(r.c.lock().unwrap().live().faults, 0);
}

#[test]
fn stops_and_replacing_auditions_fade_without_reactivating_old_tokens() {
    for replace in [false, true] {
        let r = Rig::new(state(level(0.25)));
        r.edit(revision(-0.25));
        let id = r.play(Original, true);
        assert_eq!(r.left(BLOCK)[BLOCK - 1], 0.25);
        if replace {
            r.play(Edited, true);
        } else {
            r.c.lock().unwrap().stop_sampler_preview(id);
        }
        assert_eq!(r.position(id), None);
        smooth(0.25, &r.left(256), if replace { -0.25 } else { 0. });
        assert_eq!(r.position(id), None);
    }
}

#[test]
fn repeat_crossfades_at_the_exact_non_block_aligned_boundary() {
    let r = Rig::new(state(pcm(vec![0.25; 777])));
    let id = r.play(Edited, true);
    r.render(512);
    r.edit(revision(-0.25));
    let out = r.left(512 + 64);
    assert_eq!(&out[..265], &[0.25; 265]);
    smooth(0.25, &out[265..], -0.25);
    assert_eq!(r.position(id), Some(311. / 1024.));
}

#[test]
fn sampler_trim_snapshot_updates_the_next_root_trigger() {
    let r = Rig::new(state(pcm([vec![0.25; 512], vec![-0.25; 512]].concat())));
    let id = r.play(Edited, true);
    r.render(512);
    let mut params = SPEC.map(|(_, _, d)| d);
    params[14] = 0.;
    params[3] = 0.5;
    r.send(Command::SetSamplerTrim {
        channel: ID,
        instance: r.instance,
        params,
    });
    assert_eq!(r.left(768), vec![-0.25; 768]);
    assert_eq!(r.position(id), Some(0.5));
}

#[test]
fn source_transaction_reusing_an_id_finishes_the_exact_instance() {
    let r = Rig::new(state(level(0.25)));
    let token = r.play(Edited, true);
    r.render(BLOCK);
    r.c.lock()
        .unwrap()
        .set_sources_and_mix(SourceEdit {
            remove: vec![ID],
            add: state(level(0.5)).channels,
            timeline: None,
            mix: MixSetup::LegacyDirect,
        })
        .unwrap();
    assert_eq!(r.position(token), None);
    assert_ne!(r.c.lock().unwrap().channel_instance(ID), Some(r.instance));
    smooth(0.25, &r.left(256), 0.);
}

#[test]
fn scheduled_stop_finishes_only_at_its_block() {
    let r = Rig::new(state(level(0.25)));
    let token = r.play(Edited, true);
    let due = r.c.lock().unwrap().live().frames + 128;
    r.c.lock().unwrap().send_at(due, Command::Stop).unwrap();
    assert_eq!(r.left(128), vec![0.25; 128]);
    assert!(r.position(token).is_some());
    smooth(0.25, &r.left(256), 0.);
    assert_eq!(r.position(token), None);
}

#[test]
fn one_period_includes_tape_rate_and_pitch() {
    let audio = level(0.25);
    let mut slot = Region::new(1, 60, 0..1024);
    slot.slot_frames = 768;
    slot.timing = grooviq_dsp::sampler::Timing::Tape;
    slot.cents = 1200;
    let r = Rig::new(state(audio.clone()));
    r.edit(Arc::new(
        RegionBank::new(audio, &[slot], KeyMode::One(1)).unwrap(),
    ));
    let token = r.play(Edited, true);
    r.render(192);
    assert_eq!(r.position(token), Some(0.5));
    r.render(384);
    assert_eq!(r.position(token), Some(0.5));
}

#[test]
fn nonfinite_audio_ends_the_bad_audition_instead_of_faulting_every_block() {
    let r = Rig::new(state(level(f32::NAN)));
    let token = r.play(Original, true);
    assert_eq!(r.left(BLOCK), vec![0.; BLOCK]);
    assert_eq!(r.position(token), None);
    let hits = r.c.lock().unwrap().live().guard_hits;
    assert!(hits > 0);
    assert_eq!(r.left(4 * BLOCK), vec![0.; 4 * BLOCK]);
    assert_eq!(r.c.lock().unwrap().live().guard_hits, hits);
}

fn with_tempo(audio: Arc<SampleBuf>, bpm: f32) -> Arc<RegionBank> {
    Arc::new(
        RegionBank::new(
            audio,
            &[Region::new(0, 60, 0..2400), Region::new(1, 63, 2400..4800)],
            KeyMode::Slices,
        )
        .unwrap()
        .with_preview_bpm(bpm)
        .unwrap(),
    )
}

#[test]
fn accepted_tempo_changes_the_next_repeat_and_preserves_its_token() {
    let audio = levelled_break();
    let r = Rig::new(state(audio.clone()));
    r.edit(with_tempo(audio.clone(), 120.));
    let token = r.play(Edited, true);
    r.render(1600);
    r.edit(with_tempo(audio, 60.));
    r.render(1600);
    assert_eq!(r.position(token), Some(3200. / 4800.));
    r.render(1600 + 1216);
    assert_eq!(r.position(token), Some(1216. / 2400.));
}

fn levelled_break() -> Arc<SampleBuf> {
    pcm((0..4800).map(|i| (i as f32 - 2400.) / 8192.).collect())
}

#[test]
fn accepted_tempo_neither_cuts_nor_restarts_a_held_rack_note() {
    let audio = levelled_break();
    let r = Rig::new(state(audio.clone()));
    r.edit(with_tempo(audio.clone(), 120.));
    r.send(press(60));
    assert_eq!(r.left(512), audio.l[..512]);
    r.edit(with_tempo(audio.clone(), 160.));
    assert_eq!(r.left(1024), audio.l[512..1536]);
}

#[test]
fn preview_refuses_instead_of_waiting_for_a_device_to_open() {
    use std::{sync::mpsc, time::Duration};
    struct Waiting {
        entered: mpsc::Sender<()>,
        resume: mpsc::Receiver<()>,
    }
    impl OutputBackend for Waiting {
        fn outputs(&self) -> Vec<OutputInfo> {
            let mut other = device(96000);
            other.is_default = false;
            vec![device(48000), other]
        }
        fn open(&mut self, info: &OutputInfo, _: Arc<AudioSlot>) -> Result<u32, String> {
            if info.sample_rate == 96000 {
                self.entered.send(()).unwrap();
                self.resume.recv_timeout(Duration::from_secs(10)).unwrap();
            }
            Ok(info.sample_rate)
        }
        fn close(&mut self) {}
    }
    let (entered, opening) = mpsc::channel();
    let (resume, paused) = mpsc::channel();
    let (c, p) = engine_with(CFG, state(level(0.25)));
    let instance = c.channel_instance(ID).unwrap();
    let output = AudioOutput::start(
        Box::new(Waiting {
            entered,
            resume: paused,
        }),
        Arc::new(Mutex::new(c)),
        p,
        OutputChoice::SystemDefault,
        false,
        Box::new(|_| {}),
    );
    output.select(OutputChoice::Device("96000".into()));
    opening.recv_timeout(Duration::from_secs(5)).unwrap();
    std::thread::scope(|scope| {
        let (send, recv) = mpsc::channel();
        let out = &output;
        scope.spawn(move || {
            send.send(out.begin_sampler_preview(ID, instance, Edited, true))
                .unwrap()
        });
        let reply = recv.recv_timeout(Duration::from_secs(2));
        resume.send(()).unwrap();
        assert_eq!(reply, Ok(Err(ControlError::NoOutput)));
    });
}

#[test]
fn rapid_replacements_keep_the_outgoing_bank_until_its_fade_finishes() {
    let r = Rig::new(state(level(0.25)));
    let bank = revision(-0.25);
    let weak = Arc::downgrade(&bank);
    r.edit(bank);
    let a = r.play(Edited, true);
    assert_eq!(r.left(BLOCK), vec![-0.25; BLOCK]);
    r.edit(revision(0.125));
    let b = r.play(Original, true);
    let mut samples = r.left(BLOCK);
    r.c.lock().unwrap().check_health();
    assert!(weak.upgrade().is_some());
    let c = r.play(Edited, true);
    samples.extend(r.left(768));
    smooth(-0.25, &samples, 0.125);
    assert_eq!(r.position(a), None);
    assert_eq!(r.position(b), None);
    assert!(r.position(c).is_some());
    r.c.lock().unwrap().check_health();
    assert!(weak.upgrade().is_none());
}

#[test]
fn refused_removals_leave_the_running_preview_intact() {
    let r = Rig::new(state(level(0.25)));
    let token = r.play(Edited, true);
    assert_eq!(r.left(BLOCK), vec![0.25; BLOCK]);
    let mut c = r.c.lock().unwrap();
    while c.send(Command::SetTempo { bpm: 120. }).is_ok() {}
    let full = Err(ControlError::Full);
    assert_eq!(c.remove_channel(ID), full);
    assert_eq!(
        c.set_timeline(TimelineUpdate {
            remove_channel: Some(ID),
            pattern: Box::default(),
            song: Box::default(),
            bpm: 120.,
            mode: PlaybackMode::Pattern,
            region: None,
        }),
        full
    );
    assert_eq!(
        c.set_sources_and_mix(SourceEdit {
            remove: vec![ID],
            add: vec![],
            timeline: None,
            mix: MixSetup::LegacyDirect,
        }),
        Err(ControlError::Full)
    );
    assert_eq!(c.load_state(EngineState::default()), full);
    assert_eq!(c.channel_instance(ID), Some(r.instance));
    assert!(c.sampler_preview_position(token).is_some());
    drop(c);
    assert_eq!(r.left(BLOCK), vec![0.25; BLOCK]);
}

#[test]
fn stops_and_repeat_edits_fade_real_noise_without_a_low_thump() {
    // Second difference of deterministic noise leaves little bass. Holding
    // just the last sample through the ramp adds a large near-DC pulse.
    let mut seed = 7u32;
    let noise: Vec<_> = (0..1026)
        .map(|_| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed as i32 as f32) / i32::MAX as f32
        })
        .collect();
    let source = pcm(noise
        .windows(3)
        .map(|w| (w[2] - 2. * w[1] + w[0]) * 0.2)
        .collect());
    let bass_db = |samples: &[f32]| {
        // Mean power of the normalized 0..149 Hz Fourier coefficients.
        let power: f64 = (0..150)
            .map(|hz| {
                let step = std::f64::consts::TAU * f64::from(hz) / 48000.;
                let (mut re, mut im) = (0., 0.);
                for (i, &v) in samples.iter().enumerate() {
                    let (sin, cos) = libm::sincos(step * i as f64);
                    re += f64::from(v) * cos;
                    im += f64::from(v) * sin;
                }
                re * re + im * im
            })
            .sum();
        let n = samples.len() as f64;
        10. * libm::log10(power / (150. * n * n))
    };
    for edit in [true, false] {
        let r = Rig::new(state(source.clone()));
        let token = r.play(Edited, true);
        let at = if edit { 1024 } else { 512 };
        assert_eq!(r.left(at), source.l[..at]);
        if edit {
            r.edit(revision(0.));
        } else {
            r.c.lock().unwrap().stop_sampler_preview(token);
        }
        let release = r.left(256);
        let db = bass_db(&release[..240]);
        assert!(db < -55., "edit={edit}, bass={db} dB");
        for (i, &sample) in release[..240].iter().enumerate() {
            let expected = source.l[(at + i) % 1024] * (1. - (i + 1) as f32 / 240.);
            assert!(
                (sample - expected).abs() < 0.00001,
                "edit={edit}, frame={i}"
            );
        }
        assert_eq!(release[240..], [0.; 16]);
    }
}

#[test]
fn preview_parameters_require_the_same_instance_and_a_live_token() {
    let other = ChannelId(2);
    let render = |send_changes| {
        let mut setup = state(level(0.25));
        setup
            .channels
            .push(ChannelSetup::synth(other, vec![], Default::default()));
        let r = Rig::new(setup);
        let token = r.play(Edited, true);
        assert_eq!(r.left(BLOCK), vec![0.25; BLOCK]);
        if send_changes {
            // One index is synth-only. The other is also valid sampler gain,
            // so the pass's own bounds check cannot hide a routing error.
            r.c.lock()
                .unwrap()
                .set_channel_params(other, &[(SPEC.len() as u32, 1.), (12, 1.)])
                .unwrap();
        }
        let live = r.left(BLOCK);
        assert!(r.position(token).is_some());
        r.c.lock().unwrap().stop_sampler_preview(token);
        if send_changes {
            r.c.lock()
                .unwrap()
                .set_channel_params(ID, &[(12, -24.)])
                .unwrap();
        }
        let release = r.left(256);
        (live, release)
    };
    let (live, release) = render(false);
    assert_eq!(live, vec![0.25; BLOCK]);
    smooth(0.25, &release, 0.);
    let (other_live, after_stop) = render(true);
    assert_eq!(live, other_live, "another instance changed the preview");
    assert_eq!(release, after_stop, "a finished token accepted a gain edit");
}
