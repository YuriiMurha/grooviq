use assert_no_alloc::assert_no_alloc;
use grooviq_dsp::{
    Device, NoteEvent,
    sampler::{KeyMode, PARAM_IDS, Region, RegionBank, RegionError, SampleBuf, Sampler, Timing},
};
use std::sync::Arc;

#[global_allocator]
static ALLOC: assert_no_alloc::AllocDisabler = assert_no_alloc::AllocDisabler;

const RATE: f32 = 48_000.;

fn source(l: Vec<f32>) -> Arc<SampleBuf> {
    let r = l.iter().map(|&x| -x).collect();
    Arc::new(SampleBuf::try_new(RATE, l, r).unwrap())
}

fn set(device: &mut (impl Device + ?Sized), name: &str, value: f32) {
    device.set_param(
        PARAM_IDS.iter().position(|&id| id == name).unwrap() as u32,
        value,
    );
}

fn on(key: u8, id: u64) -> NoteEvent {
    NoteEvent {
        offset: 0,
        key,
        velocity: 1.,
        on: true,
        slide: false,
        id,
    }
}

fn play(device: &mut impl Device, frames: usize, events: &[NoteEvent]) -> Vec<f32> {
    let mut l = vec![0.; frames];
    let mut r = vec![0.; frames];
    for (i, (left, right)) in l.chunks_mut(64).zip(r.chunks_mut(64)).enumerate() {
        assert_no_alloc(|| device.process(left, right, None, if i == 0 { events } else { &[] }));
    }
    assert!(l.iter().zip(&r).all(|(&x, &y)| x.is_finite() && y == -x));
    l
}

#[test]
fn unchanged_cut_is_continuous() {
    let audio = source(
        (0..4096)
            .map(|i| libm::cosf(i as f32 * 0.073) * 0.4)
            .collect(),
    );
    assert!(audio.l[1111].abs() > 0.1);
    let mut legacy = Sampler::new(RATE);
    legacy.set_sample(Some(audio.clone()));
    let bank = RegionBank::new(
        audio.clone(),
        &[Region::new(0, 60, 0..1111), Region::new(1, 61, 1111..4096)],
        KeyMode::Whole,
    )
    .unwrap();
    assert!(Arc::ptr_eq(&audio, bank.audio()));
    let mut whole = with_bank(Arc::new(bank));
    for d in [&mut legacy as &mut dyn Device, &mut whole] {
        set(d, "filter_type", 1.);
        set(d, "cutoff", 2700.);
    }
    let note = on(65, 1);
    let legacy_frames = play(&mut legacy, 4096, &[note]);
    let whole_frames = play(&mut whole, 4096, &[note]);
    assert!(legacy_frames[700..1200].iter().any(|v| v.abs() > 0.1));
    assert!(
        whole_frames
            .iter()
            .map(|x| x.to_bits())
            .eq(legacy_frames.iter().map(|x| x.to_bits()))
    );
}

fn with_bank(bank: Arc<RegionBank>) -> Sampler {
    let mut device = Sampler::new(RATE);
    assert!(device.set_revision(bank).is_none());
    device
}

fn instrument(pcm: Vec<f32>, slots: &[Region], mode: KeyMode) -> Sampler {
    let bank = RegionBank::new(source(pcm), slots, mode).unwrap();
    let mut device = with_bank(Arc::new(bank));
    set(&mut device, "declick", 0.);
    device
}

fn off(key: u8, id: u64) -> NoteEvent {
    NoteEvent {
        on: false,
        ..on(key, id)
    }
}

#[test]
fn off_and_tape_keep_the_next_hit_fixed() {
    for timing in [Timing::Off, Timing::Tape] {
        let mut a = Region::new(0, 60, 0..256);
        a.timing = timing;
        a.slot_frames = 128;
        if timing == Timing::Tape {
            a.cents = -1200;
        }
        let mut b = Region::new(1, 61, 256..384);
        b.timing = timing;
        b.slot_frames = 256;
        if timing == Timing::Tape {
            b.cents = 1200;
        }
        let mut mute = Region::new(2, 62, 384..416);
        mute.muted = true;
        let hit = Region::new(3, 63, 416..418);
        let mut pcm = vec![0.25; 418];
        pcm[256..384].fill(-0.5);
        pcm[416] = 0.;
        pcm[417] = 0.75;
        let mut device = instrument(pcm, &[a, b, mute, hit], KeyMode::Whole);
        let x = play(&mut device, 419, &[on(60, 1)]);
        assert_eq!(x[0], 0.25);
        assert!(x[100] > 0. && x[100] < 0.25);
        assert_eq!(x[127], 0.);
        assert_eq!(x[128], 0.);
        assert_eq!(x[176], -0.25);
        assert_eq!(x[224..256], [-0.5; 32]);
        assert!(x[127..256].windows(2).all(|p| (p[1] - p[0]).abs() < 0.006));
        assert_eq!(x[303], -0.25);
        assert_eq!(x[351..417], [0.; 66]);
        assert_eq!(&x[417..], &[0.75, 0.]);
    }
}

#[test]
fn whole_shapes_only_the_outer_edges_and_preserves_the_original() {
    for level in [0., 0.25] {
        let original = source(vec![level; 8]);
        let bank = RegionBank::prepare(
            original.clone(),
            &[Region::new(1, 60, 0..4), Region::new(2, 61, 4..8)],
            KeyMode::Whole,
            2,
            2,
            original.full_level(),
        )
        .unwrap();
        assert!(Arc::ptr_eq(&original, bank.audio()));
        let mut device = with_bank(Arc::new(bank));
        set(&mut device, "declick", 0.);
        let x = play(&mut device, 8, &[on(60, 1)]);
        assert_eq!(
            x,
            if level == 0. {
                vec![0.; 8]
            } else {
                vec![0., 0.5, 1., 1., 1., 1., 0.5, 0.]
            }
        );
        assert_eq!(original.l, [level; 8]);
    }
}

#[test]
fn fixed_keys_intersect_trim_and_reverse_in_place() {
    let mut hit = Region::new(7, 123, 2..8);
    hit.reverse = true;
    hit.gain = 0.5;
    hit.fade_out = 2;
    let mut muted = Region::new(8, 62, 8..10);
    muted.muted = true;
    let mut d = instrument(
        (0..10).map(|i| i as f32 / 16.).collect(),
        &[Region::new(0, 60, 0..2), hit, muted],
        KeyMode::Slices,
    );
    set(&mut d, "root", 0.);
    set(&mut d, "start", 0.4);
    for key in [59, 60, 61, 62, 124, 127] {
        assert_eq!(play(&mut d, 5, &[on(key, 1)]), [0.; 5]);
    }
    assert_eq!(
        play(&mut d, 5, &[on(123, 2)]),
        [7. / 32., 6. / 32., 5. / 64., 0., 0.]
    );
    set(&mut d, "reverse", 1.);
    assert_eq!(
        play(&mut d, 5, &[on(123, 3)]),
        [4. / 32., 5. / 32., 6. / 64., 0., 0.]
    );
}

#[test]
fn one_uses_the_stored_id_on_every_key_and_tracks_pitch() {
    let slots = [Region::new(99, 60, 0..64), Region::new(5, 79, 64..128)];
    let mut pcm = vec![0.25; 128];
    pcm[64..].fill(-0.5);
    let pcm = source(pcm);
    let bank = RegionBank::new(pcm.clone(), &slots, KeyMode::One(5)).unwrap();
    let other = RegionBank::new(pcm, &slots, KeyMode::One(99)).unwrap();
    assert_eq!(other.lookup(43).unwrap().id, 99);
    assert_eq!(bank.lookup(43).unwrap().id, 5);
    let mut d = with_bank(Arc::new(bank));
    set(&mut d, "declick", 0.);
    let x = play(&mut d, 64, &[on(72, 7)]);
    assert!(x[..32].iter().all(|&y| y < -0.49));
    assert_eq!(x[32..], [0.; 32]);
    set(&mut d, "pitch_track", 0.);
    assert_eq!(play(&mut d, 64, &[on(72, 8)]), [-0.5; 64]);
}

#[test]
fn loop_repeats_the_relative_tail_in_play_order() {
    let mut d = instrument(
        vec![0., 0.125, 0.25, 0.5, 1., 0.],
        &[Region::new(1, 65, 1..5)],
        KeyMode::Slices,
    );
    set(&mut d, "loop", 1.);
    set(&mut d, "loop_start", 0.5);
    assert_eq!(
        play(&mut d, 8, &[on(65, 1)]),
        [0.125, 0.25, 0.5, 1., 0.5, 1., 0.5, 1.]
    );
    d.reset();
    set(&mut d, "reverse", 1.);
    assert_eq!(
        play(&mut d, 8, &[on(65, 2)]),
        [1., 0.5, 0.25, 0.125, 0.25, 0.125, 0.25, 0.125]
    );
}

#[test]
fn cubic_and_fir_taps_stay_inside_even_a_single_frame() {
    for cents in [-1200, 1200] {
        for reverse in [false, true] {
            let mut slot = Region::new(0, 60, 32..33);
            slot.cents = cents;
            slot.reverse = reverse;
            let mut pcm = vec![1.; 65];
            pcm[32] = -0.25;
            let mut d = instrument(pcm, &[slot], KeyMode::Slices);
            let x = play(&mut d, 3, &[on(60, 1)]);
            let n = if cents < 0 { 2 } else { 1 };
            assert!(x[..n].iter().all(|&s| (s + 0.25).abs() < 0.0001), "{x:?}");
            assert!(x[n..].iter().all(|&s| s == 0.));
            set(&mut d, "loop", 1.);
            assert!(
                play(&mut d, 32, &[on(60, 2)])
                    .iter()
                    .all(|&s| (s + 0.25).abs() < 0.0001)
            );
        }
    }
}

fn held(mode: f32) -> Sampler {
    let mut pcm = vec![0.25; 512];
    pcm[256..].fill(-0.5);
    let mut d = instrument(
        pcm,
        &[Region::new(0, 60, 0..256), Region::new(1, 61, 256..512)],
        KeyMode::Slices,
    );
    set(&mut d, "voice_mode", mode);
    set(&mut d, "glide", 1000.);
    set(&mut d, "loop", 1.);
    set(&mut d, "release", 1.);
    d
}

#[test]
fn mono_and_legato_fade_over_three_ms_without_returning() {
    for mode in [1., 2.] {
        let mut d = held(mode);
        assert_eq!(play(&mut d, 320, &[on(60, 1)]), [0.25; 320]);
        let x = play(&mut d, 180, &[on(61, 2)]);
        assert_eq!(x[71], -0.375);
        assert!(x[142] > -0.5);
        assert_eq!(x[143..], [-0.5; 37]);
        assert_eq!(play(&mut d, 256, &[off(61, 2)])[255], 0.);
        assert_eq!(d.active_voices(), 0);
    }
}

#[test]
fn poly_releases_only_the_matching_note_and_choke_fades_every_voice() {
    let mut d = held(0.);
    assert_eq!(
        play(&mut d, 320, &[on(60, 1), on(60, 2), on(61, 3)]),
        [0.; 320]
    );
    assert_eq!(d.active_voices(), 3);
    assert_eq!(play(&mut d, 256, &[off(60, 1)])[255], -0.25);
    assert_eq!(d.active_voices(), 2);
    assert_no_alloc(|| d.choke());
    let x = play(&mut d, 144, &[]);
    assert_eq!(x[71], -0.125);
    assert_eq!(x[143], 0.);
    assert_eq!(d.active_voices(), 0);
}

#[test]
fn slide_bends_a_held_slice_without_retrigger_even_on_an_unmapped_key() {
    for mode in [0., 1., 2.] {
        let mut d = instrument(
            (0..16384).map(|i| i as f32 / 16384.).collect(),
            &[Region::new(0, 60, 0..16384)],
            KeyMode::Slices,
        );
        set(&mut d, "voice_mode", mode);
        set(&mut d, "glide", 1000.);
        set(&mut d, "pitch_track", 0.);
        set(&mut d, "one_shot", 0.);
        set(&mut d, "release", 1.);
        play(&mut d, 128, &[on(60, 1)]);
        let x = play(
            &mut d,
            3200,
            &[
                NoteEvent {
                    slide: true,
                    ..on(72, 2)
                },
                off(60, 1),
            ],
        );
        assert!(x[0] > 0.);
        let middle = (x[1490] - x[1390]) * 16384.;
        assert!((140.0..143.0).contains(&middle));
        assert!(((x[3199] - x[3099]) * 16384. - 200.).abs() < 0.01);
        assert_eq!(play(&mut d, 256, &[off(72, 2)])[255], 0.);
    }
}

#[test]
fn declick_on_each_trigger_and_no_note_for_unmapped_keys() {
    let mut d = held(1.);
    set(&mut d, "declick", 1.);
    set(&mut d, "loop", 0.);
    let x = play(
        &mut d,
        256,
        &[
            on(60, 1),
            NoteEvent {
                offset: 30,
                ..on(73, 2)
            },
        ],
    );
    assert_eq!(x[0], 0.);
    assert!(x[32] > 0. && x[160] > 0. && x[254] > 0.);
    assert_eq!(x[255], 0.);
    let x = play(&mut d, 256, &[on(61, 3)]);
    assert_eq!(x[0], 0.);
    assert!(x[100] < 0.);
    assert_eq!(x[255], 0.);
}

#[test]
fn invalid_banks_are_rejected_before_render() {
    let pcm = source(vec![0.; 64]);
    let a = Region::new(0, 60, 0..32);
    let b = Region::new(1, 61, 32..64);
    let err = |slots: &[Region], mode| RegionBank::new(pcm.clone(), slots, mode).err().unwrap();
    assert_eq!(err(&[], KeyMode::Whole), RegionError::Count);
    assert_eq!(
        err(std::slice::from_ref(&a), KeyMode::One(3)),
        RegionError::MissingSlice
    );
    for bad in [
        Region { id: 0, ..b.clone() },
        Region {
            key: 60,
            ..b.clone()
        },
        Region {
            key: 124,
            ..b.clone()
        },
    ] {
        assert_eq!(
            err(&[a.clone(), bad], KeyMode::Slices),
            RegionError::Identity
        );
    }
    for bad in [
        Region {
            cents: 1201,
            ..a.clone()
        },
        Region {
            gain: f32::NAN,
            ..a.clone()
        },
        Region {
            gain: 2.,
            ..a.clone()
        },
    ] {
        assert_eq!(err(&[bad], KeyMode::Slices), RegionError::Settings);
    }
    for range in [31..64, 33..64, 32..65, 32..32] {
        assert_eq!(
            err(&[a.clone(), Region::new(1, 61, range)], KeyMode::Whole),
            RegionError::Range
        );
    }
    let slots: Vec<_> = (0..64)
        .map(|i| Region::new(i as u64, 60 + i as u8, i..i + 1))
        .collect();
    let bank = RegionBank::new(pcm.clone(), &slots, KeyMode::Slices).unwrap();
    assert_eq!(bank.lookup(123).unwrap().id, 63);
    assert_eq!(err(&vec![a; 65], KeyMode::Whole), RegionError::Count);
}

#[test]
fn exact_tape_fit_does_not_fade_a_tail_due_to_rounding() {
    // 128 / 161 * 161 rounds just below 128 in binary64.
    let mut slot = Region::new(0, 60, 0..128);
    slot.slot_frames = 161;
    slot.timing = Timing::Tape;
    let mut d = instrument(vec![0.25; 128], &[slot.clone()], KeyMode::Whole);
    assert_eq!(play(&mut d, 162, &[on(60, 1)])[160..], [0.25, 0.]);
    slot.cents = 1200;
    for mode in [KeyMode::Slices, KeyMode::Whole] {
        let mut d = instrument(vec![0.25; 128], std::slice::from_ref(&slot), mode);
        let x = play(&mut d, 162, &[on(60, 1)]);
        assert!(x[..81].iter().all(|&s| (s - 0.25).abs() < 0.0001));
        if mode == KeyMode::Whole {
            assert!(x[81] > 0.24);
            assert!(x[120] > 0. && x[120] < 0.15);
            assert_eq!(x[160..], [0.; 2]);
        } else {
            assert_eq!(x[81..], [0.; 81]);
        }
    }
}

#[test]
fn busy_region_playback_is_bit_identical_across_callback_sizes() {
    let mut hit = Region::new(1, 63, 100..400);
    hit.cents = 540;
    hit.reverse = true;
    let bank = Arc::new(
        RegionBank::new(
            source(
                (0..400)
                    .map(|i| libm::sinf(i as f32 * 0.19) * 0.02)
                    .collect(),
            ),
            &[Region::new(0, 60, 0..100), hit],
            KeyMode::Slices,
        )
        .unwrap(),
    );
    let mut events = Vec::new();
    for i in 0..22 {
        events.push(NoteEvent {
            offset: i * 9,
            ..on(if i % 2 == 0 { 60 } else { 63 }, u64::from(i))
        });
    }
    events.push(NoteEvent {
        offset: 255,
        slide: true,
        ..on(72, 40)
    });
    events.push(NoteEvent {
        offset: 320,
        ..off(72, 40)
    });
    let render = |block| {
        let mut d = with_bank(bank.clone());
        set(&mut d, "loop", 1.);
        set(&mut d, "loop_start", 0.7);
        set(&mut d, "filter_type", 1.);
        let mut left = [0.; 1024];
        let mut right = [0.; 1024];
        for (i, (l, r)) in left
            .chunks_mut(block)
            .zip(right.chunks_mut(block))
            .enumerate()
        {
            let start = (i * block) as u32;
            let block_events: Vec<_> = events
                .iter()
                .filter(|e| (start..start + block as u32).contains(&e.offset))
                .map(|&e| NoteEvent {
                    offset: e.offset - start,
                    ..e
                })
                .collect();
            assert_no_alloc(|| d.process(l, r, None, &block_events));
        }
        assert!(left.iter().any(|v| v.abs() > 0.01));
        assert!(left.iter().chain(&right).all(|s| s.is_finite()));
        (left.map(f32::to_bits), right.map(f32::to_bits))
    };
    assert_eq!(render(64), render(512));
}

#[test]
fn settings_and_pcm_are_validated_before_preparing_audio() {
    let slot = Region::new(0, 60, 0..4);
    let pcm = source(vec![0.25; 4]);
    for invalid in [
        Region {
            fade_out: 5,
            ..slot.clone()
        },
        Region {
            slot_frames: 0,
            ..slot.clone()
        },
        Region {
            timing: Timing::Tape,
            slot_frames: 9,
            ..slot.clone()
        },
    ] {
        assert_eq!(
            RegionBank::new(pcm.clone(), &[invalid], KeyMode::Slices).err(),
            Some(RegionError::Range)
        );
    }
    let huge = Region {
        slot_frames: usize::MAX,
        ..slot.clone()
    };
    assert_eq!(
        RegionBank::new(pcm.clone(), &[huge], KeyMode::Whole).err(),
        Some(RegionError::Capacity)
    );
    for poison in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        assert!(SampleBuf::try_new(RATE, vec![poison], vec![0.]).is_err());
        assert!(SampleBuf::try_new(RATE, vec![0.], vec![poison]).is_err());
    }
    for bad in [
        source(vec![]),
        Arc::new(SampleBuf::try_new(RATE, vec![0.; 4], vec![0.; 3]).unwrap()),
    ] {
        assert_eq!(
            RegionBank::new(bad, std::slice::from_ref(&slot), KeyMode::Whole).err(),
            Some(RegionError::Source)
        );
    }
    let boosted = Region {
        gain: grooviq_dsp::db_to_gain(6.),
        ..slot
    };
    let mut d = instrument(vec![0.25; 4], &[boosted], KeyMode::Slices);
    assert_eq!(
        play(&mut d, 1, &[on(60, 1)]),
        [0.25 * grooviq_dsp::db_to_gain(6.)]
    );
}

#[test]
fn whole_fades_follow_trim_in_both_directions_and_never_repeat_in_a_loop() {
    let source = source(vec![0.5; 16]);
    let bank = RegionBank::prepare(
        source.clone(),
        &[Region::new(0, 60, 0..16)],
        KeyMode::Whole,
        2,
        4,
        1.,
    )
    .unwrap();
    assert!(Arc::ptr_eq(&source, bank.audio()));
    let mut d = with_bank(Arc::new(bank));
    set(&mut d, "declick", 0.);
    set(&mut d, "start", 0.25);
    set(&mut d, "end", 0.75);
    for reverse in [0., 1.] {
        set(&mut d, "reverse", reverse);
        assert_eq!(
            play(&mut d, 9, &[on(60, 1)]),
            [0., 0.25, 0.5, 0.5, 0.375, 0.25, 0.125, 0., 0.]
        );
    }
    set(&mut d, "loop", 1.);
    let x = play(&mut d, 24, &[on(60, 2)]);
    assert_eq!(x[..2], [0., 0.25]);
    assert_eq!(x[2..], [0.5; 22]);
}

#[test]
fn level_is_stored_once_and_whole_fades_do_not_shape_individual_hits() {
    let original = source(vec![0.25; 16]);
    let mut a = Region::new(0, 60, 0..8);
    let b = Region::new(1, 61, 8..16);
    let level = original.full_level();
    assert_eq!(level, 4.);
    a.gain = 1.5;
    for mode in [KeyMode::Slices, KeyMode::One(0), KeyMode::Whole] {
        let bank =
            RegionBank::prepare(original.clone(), &[a.clone(), b.clone()], mode, 2, 2, level)
                .unwrap();
        if mode != KeyMode::Whole {
            assert!(Arc::ptr_eq(&original, bank.audio()));
        }
        let mut d = with_bank(Arc::new(bank));
        set(&mut d, "declick", 0.);
        if mode == KeyMode::Whole {
            let x = play(&mut d, 16, &[on(60, 1)]);
            assert_eq!(x[2..8], [1.5; 6]);
            assert_eq!(x[8..14], [1.; 6]);
        } else {
            assert_eq!(play(&mut d, 8, &[on(60, 1)]), [1.5; 8]);
            if mode == KeyMode::Slices {
                assert_eq!(play(&mut d, 8, &[on(61, 2)]), [1.; 8]);
            }
        }
    }
}

#[test]
fn triggered_end_fade_is_inactive_inside_a_loop() {
    let mut s = Region::new(1, 60, 0..8);
    s.fade_out = 4;
    for mode in [KeyMode::Slices, KeyMode::One(1)] {
        let mut d = instrument(vec![0.5; 8], std::slice::from_ref(&s), mode);
        set(&mut d, "loop", 1.);
        assert_eq!(play(&mut d, 32, &[on(60, 1)]), [0.5; 32]);
    }
}

#[test]
fn mapped_silence_cuts_mono_but_an_unassigned_key_does_nothing() {
    for mode in [1., 2.] {
        for muted in [true, false] {
            let mut quiet = Region::new(1, 61, 256..512);
            quiet.muted = muted;
            let mut d = instrument(
                vec![0.25; 512],
                &[Region::new(0, 60, 0..256), quiet],
                KeyMode::Slices,
            );
            set(&mut d, "voice_mode", mode);
            set(&mut d, "loop", 1.);
            if !muted {
                set(&mut d, "end", 0.5);
            }
            play(&mut d, 64, &[on(60, 1)]);
            assert_eq!(play(&mut d, 200, &[on(62, 2)]), [0.25; 200]);
            let x = play(&mut d, 160, &[on(61, 3)]);
            assert_eq!(x[71], 0.125);
            assert_eq!(x[143..], [0.; 17]);
            assert_eq!(d.active_voices(), 0);
        }
    }
}

#[test]
fn both_sides_of_muted_audio_are_continuous_without_leaking_the_hit() {
    let mut mute = Region::new(1, 61, 128..328);
    mute.muted = true;
    let mut x = vec![0.5; 456];
    x[128..328].fill(42.);
    x[328..].fill(-0.25);
    let mut d = instrument(
        x,
        &[
            Region::new(0, 60, 0..128),
            mute,
            Region::new(2, 62, 328..456),
        ],
        KeyMode::Whole,
    );
    let y = play(&mut d, 456, &[on(60, 1)]);
    assert_eq!(y[..128], [0.5; 128]);
    assert_eq!(y[175], 0.25);
    assert_eq!(y[223..329], [0.; 106]);
    assert_eq!(y[376], -0.125);
    assert_eq!(y[424..], [-0.25; 32]);
    assert!(y.windows(2).all(|w| (w[1] - w[0]).abs() < 0.006));
}

#[test]
fn tune_and_fine_add_to_the_slice_pitch_even_on_a_late_event() {
    let mut d = instrument(
        (0..256).map(|i| i as f32 / 256.).collect(),
        &[Region::new(3, 77, 64..192)],
        KeyMode::Slices,
    );
    set(&mut d, "tune", -11.);
    set(&mut d, "fine", -100.);
    assert_eq!(
        play(
            &mut d,
            8,
            &[NoteEvent {
                offset: 12,
                ..on(77, 1)
            }]
        ),
        [0.; 8]
    );
    let x = play(&mut d, 257, &[]);
    assert_eq!(x[0], 0.25);
    assert_eq!(x[128], 0.5);
    assert!(x[255] > 0.74);
    assert_eq!(x[256], 0.);
}

#[test]
fn accepts_old_rates_but_rejects_an_oversized_build_before_allocating() {
    let at = |rate| Arc::new(SampleBuf::try_new(rate, vec![0.25; 8], vec![-0.25; 8]).unwrap());
    let x = at(22050.);
    let mut slot = Region::new(0, 60, 0..8);
    assert!(RegionBank::new(x.clone(), std::slice::from_ref(&slot), KeyMode::Slices).is_ok());
    let x = at(384000.);
    slot.slot_frames = 512 * 1024 * 1024 / 8 + 1;
    assert_eq!(
        RegionBank::new(x, &[slot], KeyMode::Whole).err(),
        Some(RegionError::Capacity)
    );
}

#[test]
fn short_gaps_carry_the_runout_over_the_next_attack() {
    for gap in [1, 17, 95, 96] {
        let mut mute = Region::new(1, 61, 128..128 + gap);
        mute.muted = true;
        let mut pcm = vec![0.5; 256 + gap];
        pcm[128..128 + gap].fill(42.);
        pcm[128 + gap..].fill(-0.25);
        let mut d = instrument(
            pcm,
            &[
                Region::new(0, 60, 0..128),
                mute,
                Region::new(2, 62, 128 + gap..256 + gap),
            ],
            KeyMode::Whole,
        );
        let x = play(&mut d, 256 + gap, &[on(60, 1)]);
        assert_eq!(x[127], 0.5);
        assert!((x[128] - 0.5 * 95. / 96.).abs() < 1e-6);
        assert_eq!(x[224 + gap], -0.25);
        assert!(x.windows(2).all(|p| (p[1] - p[0]).abs() < 0.009));
    }
}

#[test]
fn a_short_tail_and_following_mute_share_one_gap() {
    let mut slot = Region::new(0, 60, 0..2000);
    slot.cents = 1;
    let mut mute = Region::new(1, 61, 2000..2002);
    mute.muted = true;
    let mut pcm = vec![0.5; 2200];
    pcm[2000..2002].fill(42.);
    pcm[2002..].fill(-0.25);
    let mut d = instrument(
        pcm,
        &[slot, mute, Region::new(2, 62, 2002..2200)],
        KeyMode::Whole,
    );
    let x = play(&mut d, 2200, &[on(60, 1)]);
    assert_eq!(x[1998], 0.5);
    assert!(x[1999] < 0.5 && x[1999] > 0.49);
    assert_eq!(x[2098], -0.25);
    assert!(x.windows(2).all(|p| (p[1] - p[0]).abs() < 0.009));
}

#[test]
fn muted_poly_hit_preserves_other_voices_and_a_trimmed_one_hit_cuts_mono() {
    let mut muted = Region::new(1, 61, 256..512);
    muted.muted = true;
    let slots = [Region::new(0, 60, 0..256), muted];
    let mut poly = instrument(vec![0.25; 512], &slots, KeyMode::Slices);
    set(&mut poly, "loop", 1.);
    play(&mut poly, 64, &[on(60, 1)]);
    assert_eq!(play(&mut poly, 256, &[on(61, 2)]), [0.25; 256]);
    assert_eq!(poly.active_voices(), 1);
    for mode in [1., 2.] {
        let mut one = instrument(vec![0.25; 512], &slots, KeyMode::One(0));
        set(&mut one, "voice_mode", mode);
        set(&mut one, "loop", 1.);
        play(&mut one, 64, &[on(60, 1)]);
        set(&mut one, "start", 0.5);
        let x = play(&mut one, 160, &[on(61, 2)]);
        assert_eq!(x[71], 0.125);
        assert_eq!(x[143..], [0.; 17]);
    }
}

#[test]
fn full_level_caps_quiet_sources_and_refuses_the_next_gain() {
    let quiet = source(vec![1e-6; 8]);
    let limit = 10_000.0_f32;
    assert_eq!(quiet.full_level(), limit);
    let prepare = |level| {
        RegionBank::prepare(
            quiet.clone(),
            &[Region::new(0, 60, 0..8)],
            KeyMode::Whole,
            0,
            0,
            level,
        )
    };
    assert!(prepare(limit).is_ok());
    assert_eq!(prepare(limit.next_up()).err(), Some(RegionError::Settings));
}

#[test]
fn lowered_whole_slice_does_not_fade_at_an_interior_trim() {
    // At -700 cents the two rounded endpoints leave slightly less than
    // 63 source frames. The hit reaches the trim, not a cut-off slot.
    let mut slot = Region::new(0, 60, 0..256);
    slot.cents = -700;
    let bank = RegionBank::prepare_trimmed(
        source(vec![0.5; 256]),
        &[slot],
        KeyMode::Whole,
        0,
        0,
        1.,
        Some(1..64),
    )
    .unwrap();
    let trim = bank.trim().unwrap();
    assert_eq!(trim, 2..96);
    assert!(bank.audio().l[trim].iter().all(|&x| x == 0.5));
}

#[test]
fn full_level_refuses_zero_and_nonfinite_gains() {
    for level in [0., f32::NAN, f32::INFINITY] {
        assert_eq!(
            RegionBank::prepare(
                source(vec![0.25; 8]),
                &[Region::new(0, 60, 0..8)],
                KeyMode::Whole,
                0,
                0,
                level
            )
            .err(),
            Some(RegionError::Settings)
        );
    }
}

#[test]
fn overlapping_runouts_measure_the_original_endpoints() {
    let mut a = Region::new(1, 61, 128..129);
    let mut b = Region::new(3, 63, 168..169);
    a.muted = true;
    b.muted = true;
    let mut d = instrument(
        vec![0.5; 320],
        &[
            Region::new(0, 60, 0..128),
            a,
            Region::new(2, 62, 129..168),
            b,
            Region::new(4, 64, 169..320),
        ],
        KeyMode::Whole,
    );
    let x = play(&mut d, 320, &[on(60, 1)]);
    assert!((x[168] - 0.484375).abs() < 1e-6);
    assert_eq!(x[265..], [0.5; 55]);
    assert!(x.windows(2).all(|p| (p[1] - p[0]).abs() < 0.006));
}

#[test]
fn one_frame_cut_before_a_mute_has_only_one_runout() {
    let mut cut = Region::new(0, 60, 0..64);
    cut.slot_frames = 1;
    let mut muted = Region::new(1, 61, 64..80);
    muted.muted = true;
    let mut d = instrument(
        vec![0.5; 240],
        &[cut, muted, Region::new(2, 62, 80..240)],
        KeyMode::Whole,
    );
    let x = play(&mut d, 177, &[on(60, 1)]);
    assert_eq!(x[0], 0.5);
    assert!((x[1] - 0.5 * 95. / 96.).abs() < 1e-6);
    assert!((x[17] - 0.5 * 79. / 96.).abs() < 1e-6);
    assert!(x.windows(2).all(|p| (p[1] - p[0]).abs() < 0.006));
}

#[test]
fn silent_one_hit_clears_legato_priority_even_for_a_slide() {
    for slide in [false, true] {
        let mut d = instrument(
            vec![0.25; 512],
            &[Region::new(0, 60, 0..256)],
            KeyMode::One(0),
        );
        set(&mut d, "voice_mode", 2.);
        set(&mut d, "loop", 1.);
        set(&mut d, "release", 1.);
        set(&mut d, "pitch_track", 0.);
        play(&mut d, 64, &[on(60, 1)]);
        set(&mut d, "start", 0.5);
        let x = play(&mut d, 160, &[NoteEvent { slide, ..on(61, 2) }]);
        assert_eq!(x[71], 0.125);
        assert_eq!(x[143..], [0.; 17]);
        set(&mut d, "start", 0.);
        assert_eq!(play(&mut d, 64, &[on(62, 3)]), [0.25; 64]);
        assert_eq!(play(&mut d, 256, &[off(62, 3)])[255], 0.);
        assert_eq!(d.active_voices(), 0);
    }
}

#[test]
fn one_long_whole_slice_can_be_cancelled_before_its_last_frame() {
    let len = 128 * 1024;
    let audio = source(vec![0.25; len]);
    let mut slice = Region::new(0, 60, 0..len);
    slice.reverse = true;
    let polls = std::cell::Cell::new(0);
    let result = RegionBank::prepare_trimmed_cancellable(
        audio.clone(),
        &[slice],
        KeyMode::Whole,
        0,
        0,
        1.,
        None,
        &|| {
            polls.set(polls.get() + 1);
            polls.get() >= 6
        },
    );
    assert_eq!(result.unwrap_err(), RegionError::Cancelled);
    assert_eq!(Arc::strong_count(&audio), 1);
}

#[test]
fn a_new_whole_render_must_still_reject_overflow() {
    let mut slot = Region::new(0, 60, 0..16);
    slot.gain = grooviq_dsp::db_to_gain(6.);
    assert_eq!(
        RegionBank::new(source(vec![f32::MAX; 16]), &[slot], KeyMode::Whole).unwrap_err(),
        RegionError::Source
    );
}
