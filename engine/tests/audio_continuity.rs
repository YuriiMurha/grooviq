use grooviq_engine::*;
use std::sync::Arc;

#[derive(Clone, Copy)]
enum Update {
    None,
    SameBank,
    EmptyBank,
}

fn render(update: Update) -> (Vec<f32>, bool) {
    let sample = Arc::new(SampleBuf {
        rate: 48_000.0,
        l: (0..96_000)
            .map(|frame| 0.1 + frame as f32 / 1_000_000.0)
            .collect(),
        r: vec![0.0; 96_000],
    });
    let (audio, _) = AudioSchedule::build(
        vec![AudioAsset {
            id: 1,
            source_rate: 48_000,
            source_frames: 96_000,
            decoded: Some(sample),
        }],
        vec![AudioClip {
            id: 1,
            asset: 1,
            start_tick: 0,
            source_start: 0,
            source_end: 96_000,
            gain: 1.0,
            reverse: false,
            fade_in: 0,
            fade_out: 0,
        }],
    )
    .unwrap();
    let state = EngineState {
        bpm: 120.0,
        playback_mode: PlaybackMode::Song,
        song: SongData {
            audio,
            end_tick: 3840,
            end_frame: 96_000,
            frame_rate: 48_000.0,
            frame_extent: None,
            ..SongData::default()
        },
        ..EngineState::default()
    };
    let (mut control, mut processor) = engine_with(
        EngineConfig {
            sample_rate: 48_000.0,
        },
        state,
    );
    control.send(Command::Play).unwrap();
    let mut output = Vec::with_capacity(192_000);
    for frame in (0..96_000).step_by(64) {
        if frame == 24_000 {
            control.send(Command::SetTempo { bpm: 60.0 }).unwrap();
        }
        if !matches!(update, Update::None) && frame == 48_000 {
            let mut song = control.state().song.clone();
            song.end_tick = 1920;
            if matches!(update, Update::EmptyBank) {
                song.audio = AudioSchedule::default();
                song.end_tick = 1440;
                song.end_frame = 48_000;
            }
            control.set_song(song).unwrap();
        }
        let mut block = [0.0; 128];
        processor.process(&mut block, 2);
        output.extend_from_slice(&block);
    }
    (output, control.live().playing)
}

#[test]
fn compatible_song_update_after_tempo_change_preserves_active_audio() {
    let (baseline, _) = render(Update::None);
    let (updated, _) = render(Update::SameBank);
    let mismatch = baseline
        .iter()
        .zip(&updated)
        .position(|(a, b)| a.to_bits() != b.to_bits());
    assert!(
        mismatch.is_none(),
        "same-bank update changed audio at frame {:?}",
        mismatch.map(|sample| sample / 2)
    );
}

#[test]
fn replacing_the_audio_bank_stops_old_voices_and_can_finish() {
    let (baseline, _) = render(Update::None);
    let (updated, playing) = render(Update::EmptyBank);
    assert_eq!(&baseline[..96_000], &updated[..96_000]);
    assert!(updated[96_000..].iter().all(|sample| *sample == 0.0));
    assert!(
        !playing,
        "old voice state must not prevent the new song from finishing"
    );
}

fn ramp() -> AudioAsset {
    AudioAsset {
        id: 1,
        source_rate: 48000,
        source_frames: 48000,
        decoded: Some(Arc::new(SampleBuf {
            rate: 48000.,
            l: (0..48000).map(|i| (i + 1) as f32 / 1_000_000.).collect(),
            r: vec![0.; 48000],
        })),
    }
}

fn main_clip() -> AudioClip {
    AudioClip {
        id: 2,
        asset: 1,
        start_tick: 1,
        source_start: 0,
        source_end: 48000,
        gain: 1.,
        reverse: false,
        fade_in: 0,
        fade_out: 0,
    }
}

fn bank(asset: &AudioAsset, clips: &[AudioClip]) -> AudioSchedule {
    AudioSchedule::build(vec![asset.clone()], clips.to_vec())
        .unwrap()
        .0
}

fn playing(audio: AudioSchedule, region: Option<SongLoop>) -> (Controller, AudioProcessor) {
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48000.,
        },
        EngineState {
            bpm: 120.,
            playback_mode: PlaybackMode::Song,
            song_loop: region,
            song: SongData {
                audio,
                end_tick: 48000,
                ..Default::default()
            },
            ..Default::default()
        },
    );
    c.send(Command::Play).unwrap();
    p.process(&mut [0.; 8192], 2);
    c.send(Command::SetTempo { bpm: 180. }).unwrap();
    p.process(&mut [0.; 8192], 2);
    (c, p)
}

fn replace(c: &mut Controller, audio: AudioSchedule) {
    let mut song = c.state().song.clone();
    song.audio = audio;
    c.set_song(song).unwrap();
}

fn unchanged_after_edit(region: Option<SongLoop>) {
    let asset = ramp();
    let clip = main_clip();
    let early = AudioClip {
        id: 1,
        start_tick: 0,
        source_end: 8,
        ..clip
    };
    let original = bank(&asset, &[early, clip]);
    let (mut c, mut p) = playing(original, region);
    let (_rc, mut reference) = playing(bank(&asset, &[clip]), region);
    replace(&mut c, bank(&asset, &[clip]));
    let mut actual = [0.; 128];
    let mut expected = [0.; 128];
    for block in 0..300 {
        p.process(&mut actual, 2);
        reference.process(&mut expected, 2);
        if block == 0 {
            assert!(expected[0] > 0.008);
        }
        assert_eq!(
            actual
                .iter()
                .zip(expected)
                .position(|(a, b)| a.to_bits() != b.to_bits()),
            None,
            "block {block}"
        );
    }
}

#[test]
fn removing_an_earlier_entry_preserves_the_shifted_voice() {
    unchanged_after_edit(None);
}

#[test]
fn overlapping_loop_instances_keep_their_individual_progress() {
    unchanged_after_edit(Some(SongLoop {
        start_tick: 0,
        end_tick: 160,
    }));
}

#[test]
fn queued_edits_resume_a_new_clip_once_and_never_restart_a_finished_one() {
    let asset = ramp();
    let clip = main_clip();
    // Already finished at the real 8,167-frame position. At the new tempo
    // reconstructing from the tick alone would put it back inside the clip.
    let finished = AudioClip {
        id: 1,
        source_end: 7000,
        ..clip
    };
    let (mut c, mut p) = playing(bank(&asset, &[finished, clip]), None);
    let additional = AudioClip {
        id: 3,
        start_tick: 10,
        ..clip
    };
    replace(&mut c, bank(&asset, &[finished, clip, additional]));
    let mut song = c.state().song.clone();
    song.audio = bank(
        &asset,
        &[
            finished,
            clip,
            AudioClip {
                gain: 0.5,
                ..additional
            },
        ],
    );
    c.set_timeline(TimelineUpdate {
        pattern: Box::default(),
        song: Box::new(song),
        bpm: 180.,
        mode: PlaybackMode::Song,
        region: None,
        remove_channel: None,
    })
    .unwrap();
    let mut out = [0.; 128];
    p.process(&mut out, 2);
    // 4,096 frames at 120 BPM then 4,096 at 180. The new clip resumes
    // 4,096 * 2/3 + 4,096 - 10 * 50/3 = 6,660 frames into its source.
    assert!((out[0] - (8168. + 6661. * 0.5) / 1_000_000.).abs() < 1e-8);
}

#[test]
fn a_new_buffer_or_a_moved_source_start_uses_the_new_material() {
    let asset = ramp();
    let clip = main_clip();
    let (mut c, mut p) = playing(bank(&asset, &[clip]), None);
    replace(
        &mut c,
        bank(
            &asset,
            &[AudioClip {
                source_start: 100,
                ..clip
            }],
        ),
    );
    let mut out = [0.; 128];
    p.process(&mut out, 2);
    assert!((out[0] - 6911. / 1_000_000.).abs() < 1e-8);
    // Fresh storage with identical samples must restart from transport,
    // not inherit the old buffer's elapsed time after another tempo change.
    c.send(Command::SetTempo { bpm: 120. }).unwrap();
    p.process(&mut [0.; 2048], 2);
    let new_asset = ramp();
    replace(
        &mut c,
        bank(
            &new_asset,
            &[AudioClip {
                source_start: 100,
                ..clip
            }],
        ),
    );
    p.process(&mut out, 2);
    assert!((out[0] - 11436. / 1_000_000.).abs() < 1e-8);
}

#[test]
fn changing_only_the_playback_end_and_fade_keeps_the_source_clock() {
    for reverse in [false, true] {
        let asset = ramp();
        let clip = AudioClip {
            reverse,
            ..main_clip()
        };
        let mut trim = clip;
        if reverse {
            trim.source_start = 48000 - 8200;
        } else {
            trim.source_end = 8200;
        }
        trim.fade_out = 64;
        let (mut c, mut p) = playing(bank(&asset, &[clip]), None);
        let (_rc, mut reference) = playing(bank(&asset, &[trim]), None);
        replace(&mut c, bank(&asset, &[trim]));
        let mut actual = [0.; 128];
        let mut expected = [0.; 128];
        p.process(&mut actual, 2);
        reference.process(&mut expected, 2);
        assert!(expected[0] > 0.);
        assert!(expected[66..].iter().all(|v| *v == 0.));
        assert_eq!(actual, expected);
    }
}

#[test]
fn a_full_queue_never_rebases_the_next_edit_on_a_refused_bank() {
    let asset = ramp();
    let clip = main_clip();
    let original = bank(&asset, &[clip]);
    let (mut c, mut p) = playing(original.clone(), None);
    while c.send(Command::SetTempo { bpm: 180. }).is_ok() {}
    let mut refused = c.state().song.clone();
    refused.audio = bank(&asset, &[AudioClip { id: 3, ..clip }]);
    assert_eq!(c.set_song(refused), Err(ControlError::Full));
    assert!(c.state().song.audio.shares_bank(&original));
    let mut out = [0.; 128];
    p.process(&mut out, 2);
    replace(&mut c, bank(&asset, &[AudioClip { gain: 0.5, ..clip }]));
    p.process(&mut out, 2);
    assert_eq!(out[0], 8232. / 2_000_000.);
}

#[test]
fn a_rate_rebuild_with_a_queued_clip_edit_keeps_elapsed_time() {
    let asset = ramp();
    let clip = main_clip();
    let original = bank(&asset, &[clip]);
    let (mut c, mut p) = playing(original.clone(), None);
    let (mut rc, mut reference) = playing(original, None);
    replace(
        &mut c,
        bank(
            &asset,
            &[
                clip,
                AudioClip {
                    id: 8,
                    start_tick: 24000,
                    ..clip
                },
            ],
        ),
    );
    replace(&mut c, bank(&asset, &[clip]));
    let rate = EngineConfig {
        sample_rate: 96000.,
    };
    assert!(c.reconfigure(&mut p, rate));
    assert!(rc.reconfigure(&mut reference, rate));
    let mut actual = [0.; 128];
    let mut expected = [0.; 128];
    p.process(&mut actual, 2);
    reference.process(&mut expected, 2);
    assert_eq!(actual[0], expected[0]);
    assert_eq!(actual, expected);
}
