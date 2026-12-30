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
    for (i, &sample) in updated[96_000..].iter().enumerate() {
        assert_eq!(sample, baseline[96_000 + i] * release_gain(i / 2));
    }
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
    let (mut c, mut p) = running(audio, region, 120., 4096);
    c.send(Command::SetTempo { bpm: 180. }).unwrap();
    p.process(&mut [0.; 8192], 2);
    (c, p)
}

fn running(
    audio: AudioSchedule,
    region: Option<SongLoop>,
    bpm: f32,
    frames: usize,
) -> (Controller, AudioProcessor) {
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48000.,
        },
        EngineState {
            bpm,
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
    p.process(&mut vec![0.; frames * 2], 2);
    (c, p)
}

fn replace(c: &mut Controller, audio: AudioSchedule) {
    let mut song = c.state().song.clone();
    song.audio = audio;
    c.set_song(song).unwrap();
}

fn compare_blocks(p: &mut AudioProcessor, reference: &mut AudioProcessor, blocks: usize) -> f32 {
    let mut actual = [0.; 2 * BLOCK];
    let mut expected = [0.; 2 * BLOCK];
    let mut first = 0.;
    for block in 0..blocks {
        p.process(&mut actual, 2);
        reference.process(&mut expected, 2);
        if block == 0 {
            first = expected[0];
        }
        for (i, (&a, b)) in actual.iter().zip(expected).enumerate() {
            assert_eq!(
                a.to_bits(),
                b.to_bits(),
                "block {block}, sample {i}: {a} vs {b}"
            );
        }
    }
    assert!(first > 0.);
    first
}

fn unchanged_after_edit(region: Option<SongLoop>, insert: bool) {
    let asset = ramp();
    let clip = main_clip();
    let early = AudioClip {
        id: 1,
        start_tick: 0,
        source_end: 8,
        ..clip
    };
    let single = bank(&asset, &[clip]);
    let pair = bank(&asset, &[early, clip]);
    let (before, after) = if insert {
        (single, pair)
    } else {
        (pair, single)
    };
    let (mut c, mut p) = playing(before, region);
    let (_rc, mut reference) = playing(after.clone(), region);
    replace(&mut c, after);
    // Without a loop this covers the rest of the 48,000-frame clip and its end.
    let first = compare_blocks(
        &mut p,
        &mut reference,
        if region.is_some() { 300 } else { 640 },
    );
    assert!(first > 0.008);
}

#[test]
fn removing_an_earlier_entry_preserves_the_shifted_voice() {
    unchanged_after_edit(None, false);
}

#[test]
fn inserting_an_earlier_entry_preserves_the_shifted_voice() {
    unchanged_after_edit(None, true);
}

#[test]
fn overlapping_loop_instances_keep_their_individual_progress() {
    unchanged_after_edit(
        Some(SongLoop {
            start_tick: 0,
            end_tick: 160,
        }),
        false,
    );
}

#[test]
fn an_edit_starts_each_onset_once_at_the_block_edge_and_inside_it() {
    let asset = ramp();
    let original = AudioClip {
        start_tick: 409,
        ..main_clip()
    };
    let kept = AudioClip {
        gain: 0.5,
        ..original
    };
    let edge = AudioClip {
        id: 3,
        start_tick: 471,
        ..main_clip()
    };
    let inside = AudioClip {
        id: 4,
        start_tick: 472,
        ..main_clip()
    };
    let after = bank(&asset, &[kept, edge, inside]);
    let (mut c, mut p) = playing(bank(&asset, &[original]), None);
    let (_rc, mut reference) = playing(after.clone(), None);

    // At frame 8192 (tick 409.6) tick 409 has already sounded.
    replace(&mut c, bank(&asset, &[kept]));
    compare_blocks(&mut p, &mut reference, 16);
    // At frame 9216 (tick 471.04) tick 471 rounds up to the first frame.
    replace(&mut c, after);
    compare_blocks(&mut p, &mut reference, 3);
}

#[test]
fn an_edit_at_the_loop_end_does_not_resume_a_new_clip_from_the_previous_pass() {
    let asset = ramp();
    let clip = main_clip();
    let region = Some(SongLoop {
        start_tick: 0,
        end_tick: 471,
    });
    let original = bank(&asset, &[clip]);
    let (mut c, mut p) = playing(original.clone(), region);
    let (_rc, mut reference) = playing(original, region);
    // The loop wraps on frame 9216. The new clip belongs near the end of the next pass.
    p.process(&mut [0.; 2048], 2);
    reference.process(&mut [0.; 2048], 2);
    let late = AudioClip {
        id: 3,
        start_tick: 470,
        ..clip
    };
    replace(&mut c, bank(&asset, &[clip, late]));
    compare_blocks(&mut p, &mut reference, 3);
}

#[test]
fn moving_tracks_after_an_edit_in_one_drain_does_not_double_the_kept_voice() {
    let asset = ramp();
    let clip = main_clip();
    let (mut c, mut p) = playing(bank(&asset, &[clip]), None);
    let edited = bank(&asset, &[AudioClip { gain: 0.5, ..clip }]);
    let (_rc, mut reference) = playing(edited.clone(), None);
    replace(&mut c, edited.with_tracks(&[(clip.id, 1)]).unwrap());
    replace(&mut c, edited.with_tracks(&[(clip.id, 2)]).unwrap());
    compare_blocks(&mut p, &mut reference, 3);
}

#[test]
fn reversing_at_the_same_source_boundary_restarts_from_transport() {
    let asset = ramp();
    let forward = AudioClip {
        source_start: 24000,
        ..main_clip()
    };
    let reverse = AudioClip {
        reverse: true,
        source_end: 24000,
        ..main_clip()
    };
    let (mut c, mut p) = playing(bank(&asset, &[forward]), None);
    replace(&mut c, bank(&asset, &[reverse]));
    let mut out = [0.; 2 * BLOCK];
    p.process(&mut out, 2);
    // At tick 409.6 and 180 BPM the reversed clip is 6,810 frames in.
    check_replacement(&out, 32168., 24000. - 6810., -1.);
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
    // 4,096 frames at 120 BPM then 4,096 at 180. The new clip resumes
    // 4,096 * 2/3 + 4,096 - 10 * 50/3 = 6,660 frames into its source.
    let mut out = [0.; 2 * BLOCK];
    for block in 0..3 {
        p.process(&mut out, 2);
        for (i, [left, right]) in out.as_chunks::<2>().0.iter().enumerate() {
            let frame = (block * BLOCK + i) as f32;
            let kept = (8168. + frame) / 1_000_000.;
            let added = (6661. + frame) / 1_000_000.;
            assert_eq!(
                left.to_bits(),
                (kept + added * 0.5).to_bits(),
                "frame {frame}"
            );
            assert_eq!(right.to_bits(), 0);
        }
    }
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
    check_replacement(&out, 8168., 6911., 1.);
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
    check_replacement(&out, 6911. + 64. + 1024., 11436., 1.);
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

fn release_gain(i: usize) -> f32 {
    (BLOCK - 1).saturating_sub(i) as f32 / (BLOCK - 1) as f32
}

fn check_replacement(out: &[f32], old: f32, new: f32, direction: f32) {
    for (i, lr) in out.as_chunks::<2>().0.iter().enumerate() {
        let tail = (old + i as f32) / 1_000_000. * release_gain(i);
        let fresh = (new + direction * i as f32) / 1_000_000.;
        assert!((lr[0] - (tail + fresh)).abs() < 1e-8, "frame {i}");
    }
}

fn trim_step(reverse: bool) {
    let mut asset = ramp();
    let samples = Arc::get_mut(asset.decoded.as_mut().unwrap()).unwrap();
    samples.l.fill(0.5);
    samples.r.fill(-0.25);
    let clip = AudioClip {
        reverse,
        ..main_clip()
    };
    let mut trim = clip;
    if reverse {
        trim.source_start = 44000;
    } else {
        trim.source_end = 4000;
    }
    trim.fade_out = 100;
    for frames in [64, 1, 512] {
        let (mut c, mut p) = playing(bank(&asset, &[clip]), None);
        let mut before = [0.; 2 * BLOCK];
        p.process(&mut before, 2);
        assert_eq!(&before[2 * BLOCK - 2..], &[0.5, -0.25]);
        replace(&mut c, bank(&asset, &[trim]));
        let mut out = [0.; 1024];
        for chunk in out.chunks_mut(2 * frames) {
            p.process(chunk, 2);
        }
        let step = out
            .as_chunks::<2>()
            .0
            .iter()
            .map(|lr| lr[0])
            .scan(0.5_f32, |last, x| {
                let delta = (x - *last).abs();
                *last = x;
                Some(delta)
            })
            .fold(0., f32::max);
        eprintln!("reverse={reverse} callback={frames} max step={step}");
        assert!(step <= 0.008);
        assert_eq!(&out[..2], &[0.5, -0.25]);
        assert!(out[2 * (BLOCK - 1)..].iter().all(|&x| x == 0.));
    }
}

#[test]
fn forward_trim_behind_playback_releases() {
    trim_step(false);
}

#[test]
fn reverse_trim_behind_playback_releases() {
    trim_step(true);
}

#[test]
fn queued_trims_release_the_last_rendered_bounds_gain_and_fades() {
    for reverse in [false, true] {
        let asset = ramp();
        let clip = AudioClip {
            reverse,
            gain: 0.625,
            fade_in: 9000,
            fade_out: 46000,
            ..main_clip()
        };
        let original = bank(&asset, &[clip]);
        let (mut c, mut p) = playing(original.clone(), None);
        let (_rc, mut reference) = playing(original, None);
        for length in [4000, 12000, 7000] {
            let mut trim = AudioClip {
                gain: 0.,
                fade_in: 0,
                fade_out: 0,
                ..clip
            };
            if reverse {
                trim.source_start = 48000 - length;
            } else {
                trim.source_end = length;
            }
            replace(&mut c, bank(&asset, &[trim]));
        }
        let mut actual = [0.; 4 * BLOCK];
        let mut expected = actual;
        p.process(&mut actual, 2);
        reference.process(&mut expected, 2);
        assert!(expected[0] > 0.);
        for (i, x) in expected.iter_mut().enumerate() {
            *x *= release_gain(i / 2);
        }
        assert_eq!(actual, expected);
    }
}

#[test]
fn a_loop_trim_releases_only_passes_beyond_the_new_end() {
    let asset = ramp();
    let clip = main_clip();
    let (mut c, mut p) = playing(
        bank(&asset, &[clip]),
        Some(SongLoop {
            start_tick: 0,
            end_tick: 160,
        }),
    );
    replace(
        &mut c,
        bank(
            &asset,
            &[AudioClip {
                source_end: 3000,
                ..clip
            }],
        ),
    );
    let mut out = [0.; 4 * BLOCK];
    p.process(&mut out, 2);
    // The three passes began at frames 25, 4025 and 6716.
    for (i, lr) in out.as_chunks::<2>().0.iter().enumerate() {
        let sample = |start| (8192 + i + 1 - start) as f32 / 1_000_000.;
        let expected = (sample(25) + sample(4025)) * release_gain(i) + sample(6716);
        assert!(
            (lr[0] - expected).abs() < 1e-8,
            "frame {i}: {} vs {expected}",
            lr[0]
        );
    }
}

#[test]
fn moving_every_voice_away_leaves_room_for_all_onsets_at_frame_zero() {
    let mut asset = ramp();
    Arc::get_mut(asset.decoded.as_mut().unwrap())
        .unwrap()
        .l
        .fill(1. / 1024.);
    let clips = |start_tick, gain| {
        (1..=MAX_AUDIO_VOICES as u32)
            .map(|id| AudioClip {
                id,
                start_tick,
                gain,
                ..main_clip()
            })
            .collect::<Vec<_>>()
    };
    let (mut c, mut p) = playing(bank(&asset, &clips(1, 1.)), None);
    p.process(&mut [0.; 2048], 2);
    // Moving all 256 clips to tick 471 puts their onsets exactly at frame 9216.
    replace(&mut c, bank(&asset, &clips(471, 0.5)));
    let mut out = [0.; 4 * BLOCK];
    p.process(&mut out, 2);
    for (i, lr) in out.as_chunks::<2>().0.iter().enumerate() {
        assert!((lr[0] - (0.25 * release_gain(i) + 0.125)).abs() < 0.000002);
    }
}

fn two_routes() -> grooviq_engine::mixer::RoutedMix {
    use grooviq_engine::mixer::*;
    let strip = MixerTrackId(10);
    RoutedMix {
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
            sources: vec![
                Source {
                    id: SourceId::AudioTrack(1),
                    destination: MASTER,
                },
                Source {
                    id: SourceId::AudioTrack(2),
                    destination: strip,
                },
            ],
            ..Mixer::default()
        },
        gains: vec![TrackGain {
            track: strip,
            left: 0.5,
            right: 1.,
        }],
        devices: vec![],
    }
}

#[test]
fn deleting_the_last_routed_clip_fades_for_five_ms_at_eight_khz() {
    use grooviq_engine::mixer::*;
    let mix = two_routes();
    let mut asset = ramp();
    Arc::get_mut(asset.decoded.as_mut().unwrap())
        .unwrap()
        .l
        .fill(0.5);
    let clip = main_clip();
    for delete in [false, true] {
        let routed =
            |clip: AudioClip, t| bank(&asset, &[clip]).with_tracks(&[(clip.id, t)]).unwrap();
        let (mut c, mut p) = engine_with(
            EngineConfig { sample_rate: 8000. },
            EngineState {
                playback_mode: PlaybackMode::Song,
                song: SongData {
                    audio: routed(clip, if delete { 2 } else { 1 }),
                    end_tick: 48000,
                    ..Default::default()
                },
                mix: MixSetup::Routed(mix.clone()),
                ..Default::default()
            },
        );
        c.send(Command::Play).unwrap();
        let mut out = [0.; 4 * BLOCK];
        p.process(&mut out, 2);
        assert_eq!(out[2 * BLOCK], if delete { 0.25 } else { 0.5 });
        if delete {
            replace(&mut c, AudioSchedule::default());
        } else {
            let trim = routed(
                AudioClip {
                    source_end: 100,
                    ..clip
                },
                1,
            );
            replace(&mut c, trim.clone());
            replace(&mut c, trim.with_tracks(&[(clip.id, 2)]).unwrap());
        }
        p.process(&mut out, 2);
        let expected_level = if delete { 0.25 } else { 0.5 };
        for (i, lr) in out.as_chunks::<2>().0.iter().enumerate() {
            assert_eq!(
                lr[0],
                expected_level * (39usize.saturating_sub(i) as f32 / 39.)
            );
        }
    }
}

#[test]
fn slice_and_left_trim_at_or_behind_the_playhead_continue_once() {
    // At 180 BPM tick 246 is output frame 4100, or source frame 3766.875 at 44.1 kHz.
    for (bpm, rate, cut, frames, reverse, looping) in [
        (120., 48000, 3200, 3200, false, false),
        (120., 48000, 3200, 6400 + 3200, false, true),
        (120., 48000, 4075, 4096, false, false),
        (120., 48000, 4075, 4096, true, false),
        (180., 44100, 3766, 4160, false, false),
        (120., 48000, 4075, 6400 + 4096, false, true),
        (120., 48000, 4150, 4096, false, false),
    ] {
        let mut asset = ramp();
        asset.source_rate = rate;
        Arc::get_mut(asset.decoded.as_mut().unwrap()).unwrap().rate = rate as f32;
        let region = looping.then_some(SongLoop {
            start_tick: 0,
            end_tick: 256,
        });
        let clip = AudioClip {
            start_tick: 0,
            source_end: 6000,
            reverse,
            ..main_clip()
        };
        let mut left = clip;
        let mut right = clip;
        right.start_tick =
            (cut as f64 / f64::from(rate) * f64::from(bpm) * 960. / 60.).ceil() as u64;
        if reverse {
            left.source_start = clip.source_end - cut;
            right.source_end = left.source_start;
        } else {
            left.source_end = cut;
            right.source_start = cut;
        }
        let original = bank(&asset, &[clip]);
        for slice in [true, false] {
            if !slice && cut > frames as u64 {
                continue;
            }
            let edited = if slice {
                bank(&asset, &[left, AudioClip { id: 3, ..right }])
            } else {
                bank(&asset, &[right])
            };
            let baseline = if rate == 44100 { &edited } else { &original };
            let (mut c, mut p) = running(original.clone(), region, bpm, frames);
            let (_rc, mut reference) = running(baseline.clone(), region, bpm, frames);
            replace(&mut c, edited);
            compare_blocks(&mut p, &mut reference, 4);
        }
    }
}

#[test]
fn remove_and_undo_resumes_once_and_fades_only_the_older_loop_pass() {
    let asset = ramp();
    let clip = AudioClip {
        start_tick: 0,
        ..main_clip()
    };
    let original = bank(&asset, &[clip]);
    let region = Some(SongLoop {
        start_tick: 0,
        end_tick: 160,
    });
    let (mut c, mut p) = running(original.clone(), region, 120., 4096);
    replace(&mut c, AudioSchedule::default());
    replace(&mut c, original);
    let mut out = [0.; 4 * BLOCK];
    p.process(&mut out, 2);
    for (i, lr) in out.as_chunks::<2>().0.iter().enumerate() {
        let sample = |f: usize| (f + i + 1) as f32 / 1_000_000.;
        assert_eq!(lr[0], sample(4096) * release_gain(i) + sample(96));
    }
}

#[test]
fn stopped_edit_cannot_replay_a_tail_on_play() {
    let asset = ramp();
    let clip = AudioClip {
        start_tick: 0,
        ..main_clip()
    };
    let original = bank(&asset, &[clip]);
    let (mut c, mut p) = playing(original.clone(), None);
    let (mut rc, mut reference) = playing(original.clone(), None);
    replace(&mut c, AudioSchedule::default());
    for (control, player) in [(&mut c, &mut p), (&mut rc, &mut reference)] {
        control.send(Command::Stop).unwrap();
        player.process(&mut [0.; 2 * BLOCK], 2);
    }
    replace(&mut c, original);
    c.send(Command::Play).unwrap();
    rc.send(Command::Play).unwrap();
    compare_blocks(&mut p, &mut reference, 4);
}

#[test]
fn consecutive_edits_skip_an_inactive_slot_and_keep_the_original_tail() {
    let asset = ramp();
    let clip = main_clip();
    let short = AudioClip {
        id: 1,
        source_end: 4100,
        ..clip
    };
    let original = bank(&asset, &[short, clip]);
    let (mut c, mut p) = running(original.clone(), None, 120., 4096);
    let (_rc, mut reference) = running(original.clone(), None, 120., 4096);
    replace(&mut c, bank(&asset, &[short, clip]));
    // Slot zero ends inside this block, while slot one keeps playing.
    compare_blocks(&mut p, &mut reference, 1);
    let trim = AudioClip {
        source_end: 2000,
        ..clip
    };
    replace(&mut c, bank(&asset, &[short, trim]));
    replace(&mut c, AudioSchedule::default());
    replace(&mut c, bank(&asset, &[short, trim]));
    let mut actual = [0.; 4 * BLOCK];
    let mut expected = actual;
    p.process(&mut actual, 2);
    reference.process(&mut expected, 2);
    assert!(expected[0] > 0.);
    for (i, sample) in expected.iter_mut().enumerate() {
        *sample *= release_gain(i / 2);
    }
    assert_eq!(actual, expected);
}

#[test]
fn relinking_the_same_asset_at_the_same_position_switches_once() {
    let clip = main_clip();
    for remove in [false, true] {
        let (mut c, mut p) = running(bank(&ramp(), &[clip]), None, 120., 4096);
        if remove {
            replace(&mut c, AudioSchedule::default());
        }
        let mut replacement = ramp();
        Arc::get_mut(replacement.decoded.as_mut().unwrap())
            .unwrap()
            .l
            .fill(0.25);
        replace(&mut c, bank(&replacement, &[clip]));
        let later = AudioClip {
            id: 3,
            start_tick: 10000,
            ..clip
        };
        replace(&mut c, bank(&replacement, &[clip, later]));
        let mut out = [0.; 4 * BLOCK];
        p.process(&mut out, 2);
        assert!(out.as_chunks::<2>().0.iter().all(|lr| lr[0] == 0.25));
    }
}

#[test]
fn one_new_voice_claims_only_one_matching_layer() {
    let asset = ramp();
    let a = AudioClip {
        start_tick: 0,
        ..main_clip()
    };
    let b = AudioClip { id: 3, ..a };
    let pair = bank(&asset, &[a, b]);
    let single = bank(&asset, &[a]);
    let other = AudioAsset {
        id: 2,
        ..asset.clone()
    };
    let different = bank(&other, &[AudioClip { asset: 2, ..a }]);
    // At frame 4096 the reverse voice reads 8193 - 1 - 4096 = 4096 too.
    let reversed = bank(
        &asset,
        &[AudioClip {
            reverse: true,
            source_end: 8193,
            ..a
        }],
    );
    for (before, remove, after, direction) in [
        (pair.clone(), false, single.clone(), 1.),
        (pair, true, single.clone(), 1.),
        (single.clone(), false, different, 1.),
        (single, false, reversed, -1.),
    ] {
        let (mut c, mut p) = running(before, None, 120., 4096);
        if remove {
            replace(&mut c, AudioSchedule::default());
        }
        replace(&mut c, after);
        let mut out = [0.; 4 * BLOCK];
        p.process(&mut out, 2);
        check_replacement(&out, 4097., 4097., direction);
    }
}

#[test]
fn trimming_one_layer_and_deleting_the_other_fades_the_removed_route() {
    use grooviq_engine::mixer::MixSetup;
    let asset = ramp();
    let a = AudioClip {
        start_tick: 0,
        ..main_clip()
    };
    let b = AudioClip { id: 3, ..a };
    let audio = bank(&asset, &[a, b])
        .with_tracks(&[(a.id, 1), (b.id, 2)])
        .unwrap();
    let (mut c, mut p) = engine_with(
        EngineConfig {
            sample_rate: 48000.,
        },
        EngineState {
            bpm: 120.,
            playback_mode: PlaybackMode::Song,
            song: SongData {
                audio,
                end_tick: 48000,
                ..Default::default()
            },
            mix: MixSetup::Routed(two_routes()),
            ..Default::default()
        },
    );
    c.send(Command::Play).unwrap();
    p.process(&mut [0.; 8192], 2);
    let trim = AudioClip {
        start_tick: 160,
        source_start: 4000,
        ..b
    };
    replace(
        &mut c,
        bank(&asset, &[trim]).with_tracks(&[(b.id, 2)]).unwrap(),
    );
    let mut out = [0.; 4 * BLOCK];
    p.process(&mut out, 2);
    for (i, lr) in out.as_chunks::<2>().0.iter().enumerate() {
        let sample = (4097 + i) as f32 / 1_000_000.;
        assert!((lr[0] - sample * (0.5 + release_gain(i))).abs() < 1e-8);
    }
}

#[test]
fn undoing_a_slice_or_extending_a_finished_clip_restores_the_playing_source() {
    let asset = ramp();
    let clip = AudioClip {
        start_tick: 0,
        source_end: 6000,
        ..main_clip()
    };
    let left = AudioClip {
        source_end: 3200,
        ..clip
    };
    let right = AudioClip {
        id: 3,
        start_tick: 128,
        source_start: 3200,
        ..clip
    };
    let whole = bank(&asset, &[clip]);
    for looping in [false, true] {
        let region = looping.then_some(SongLoop {
            start_tick: 0,
            end_tick: 256,
        });
        let frames = if looping { 6400 + 4096 } else { 4096 };
        for slice in [false, true] {
            let (mut c, mut p) = running(whole.clone(), region, 120., frames);
            let (_rc, mut reference) = running(whole.clone(), region, 120., frames);
            let cut = if slice {
                bank(&asset, &[left, right])
            } else {
                bank(&asset, &[left])
            };
            replace(&mut c, cut);
            let mut first = [0.; 4 * BLOCK];
            let mut expected = first;
            p.process(&mut first, 2);
            reference.process(&mut expected, 2);
            if slice {
                assert_eq!(first, expected);
            } else {
                assert!(first[2 * BLOCK..].iter().all(|&x| x == 0.));
            }
            replace(&mut c, whole.clone());
            // A second queued edit must preserve the extension's eligibility.
            replace(&mut c, bank(&asset, &[clip]));
            compare_blocks(&mut p, &mut reference, 5);
        }
    }
}

#[test]
fn extending_a_playing_clip_never_restarts_its_current_loop_pass_or_rebases_after_tempo() {
    let asset = ramp();
    let clip = AudioClip {
        source_end: 12000,
        ..main_clip()
    };
    for region in [
        None,
        Some(SongLoop {
            start_tick: 0,
            end_tick: 256,
        }),
    ] {
        let original = bank(&asset, &[clip]);
        let (mut c, mut p) = playing(original.clone(), region);
        let (_rc, mut reference) = playing(original, region);
        replace(&mut c, bank(&asset, &[main_clip()]));
        compare_blocks(&mut p, &mut reference, 5);
    }
}

#[test]
fn an_earlier_loop_pass_cannot_block_a_newly_extended_pass_after_a_tempo_drop() {
    let asset = ramp();
    let clip = AudioClip {
        start_tick: 0,
        source_end: 16000,
        ..main_clip()
    };
    let region = SongLoop {
        start_tick: 384,
        end_tick: 512,
    };
    // Play starts at tick 384. At 120 BPM the first wrap at frame 3200
    // starts a second voice at source frame 9600.
    let (mut c, mut p) = running(bank(&asset, &[clip]), Some(region), 120., 4800);
    c.send(Command::SetTempo { bpm: 60. }).unwrap();
    // The next wrap at frame 8000 would start at source frame 19200,
    // outside the old clip. Only the voice from the first wrap survives.
    p.process(&mut [0.; 2 * (8320 - 4800 - BLOCK)], 2);
    let mut out = [0.; 2 * BLOCK];
    p.process(&mut out, 2);
    let sample = |frame: usize| (frame + 1) as f32 / 1_000_000.;
    assert_eq!(out[0], sample(14720 - BLOCK));

    let extended = AudioClip {
        source_end: 20000,
        ..clip
    };
    replace(&mut c, bank(&asset, &[extended]));
    p.process(&mut out, 2);
    // At frame 8320 the carried voice reads 9600 + 5120, while the
    // current pass must join it at 19200 + 320.
    for (i, lr) in out.as_chunks::<2>().0.iter().enumerate() {
        assert_eq!(lr[0], sample(14720 + i) + sample(19520 + i), "frame {i}");
    }
}
