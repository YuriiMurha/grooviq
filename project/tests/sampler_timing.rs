use TimingMode::{Off, Prepared};
use grooviq_project::sampler_edit::{
    Fit, SliceMap, TimingError, TimingMode, resolve_timing, tighten,
};

fn cuts(frames: u64, starts: &[u64]) -> SliceMap<()> {
    SliceMap::new(frames, ()).unwrap().recut(starts, 0).unwrap()
}

#[test]
fn resolve_absolute_boundaries_without_drift() {
    for rate in [44100, 48000, 96000] {
        let map = cuts(2 * rate, &[0, rate / 3, rate + 77, rate + rate / 2]);
        let timing = resolve_timing(&map, &Fit::linked(120., Prepared), 137., rate as u32).unwrap();
        let boundaries = timing.boundaries();
        let durations: Vec<_> = timing.durations().collect();
        let start_frame = boundaries[0];
        let end_frame = (3840 * rate + 1096) / 2192;
        assert_eq!(*boundaries.last().unwrap(), end_frame);
        assert_eq!(durations.iter().sum::<u64>(), end_frame - start_frame);
        assert!(boundaries.windows(2).all(|p| p[0] < p[1]));
        assert_eq!(timing.map_frame(2 * rate), Ok(end_frame));
        assert_eq!(timing.map_frame(2 * rate + 1), Err(TimingError::Boundary));
    }
}

#[test]
fn exact_halves_round_up_and_collisions_are_refused() {
    let map = cuts(96000, &[0, 25, 75]);
    let timing = resolve_timing(&map, &Fit::linked(120., Off), 240., 48000).unwrap();
    assert_eq!(timing.boundaries(), [0, 13, 38, 48000]);
    let collision = cuts(96000, &[0, 12, 13]);
    assert_eq!(
        resolve_timing(&collision, &Fit::linked(120., Off), 120., 48000).unwrap_err(),
        TimingError::Collision { interval: 0 }
    );
    let at_end = cuts(96000, &[0, 95999]);
    let t = resolve_timing(&at_end, &Fit::unlinked(Off), 400., 48000).unwrap();
    assert_eq!(t.boundaries(), [0, 95999, 96000]);
    assert_eq!(t.map_frame(95999), Ok(95999));
}

#[test]
fn fit_and_local_timing_share_the_same_duration_budget() {
    let map = cuts(96000, &[0, 48000]);
    let fit = Fit::linked(120., Prepared);
    for (bpm, end) in [(60., 192000), (240., 48000)] {
        let t = resolve_timing(&map, &fit, bpm, 48000).unwrap();
        assert_eq!(t.boundaries(), [0, end / 2, end]);
        assert_eq!(t.drag(1, 1, false).unwrap(), t);
        assert_eq!(t.drag(1, u64::MAX, false).unwrap(), t);
    }
    for bpm in [20., 59., 241., 400.] {
        assert_eq!(
            resolve_timing(&map, &fit, bpm, 48000).unwrap_err(),
            TimingError::Stretch { interval: 0 }
        );
        assert!(resolve_timing(&map, &Fit::linked(120., Off), bpm, 48000).is_ok());
    }
    let valid = resolve_timing(&map, &fit, 120., 48000).unwrap();
    let pending = valid.at_tempo(300.).unwrap();
    assert_eq!(pending.unresolved_bpm(), Some(300.));
    assert_eq!(
        pending.unresolved_cause(),
        Some(TimingError::Stretch { interval: 0 })
    );
    assert_eq!(
        pending.unlink().drag(1, 3600, false).unwrap().boundaries(),
        [0, 36000, 96000]
    );
    assert_eq!(pending.boundaries(), valid.boundaries());
    assert_eq!(pending.at_tempo(120.).unwrap(), valid);
    assert_eq!(
        pending.unlink().at_tempo(300.).unwrap().boundaries(),
        valid.boundaries()
    );
    assert_eq!(
        valid.drag(1, 1, false).unwrap().boundaries(),
        [0, 24000, 96000]
    );
    assert_eq!(
        valid.drag(1, u64::MAX, false).unwrap().boundaries(),
        [0, 72000, 96000]
    );
}

#[test]
fn free_and_snapped_moves_keep_endpoints_and_the_snare_trim() {
    let map = cuts(96000, &[0, 24000, 48000]).trim(24000..60000).unwrap();
    let t = resolve_timing(&map, &Fit::linked(120., Off), 120., 48000).unwrap();
    for index in [0, 3, 4, usize::MAX] {
        assert_eq!(
            t.drag(index, 1100, false).unwrap_err(),
            TimingError::Boundary
        );
    }
    let moved = t.drag(1, 1100, false).unwrap();
    assert_eq!(moved.boundaries(), [0, 27500, 48000, 96000]);
    assert_eq!(moved.trim(), 27500..60000);
    assert_eq!(moved.at_tempo(150.).unwrap().trim(), 22000..50400);
    assert_eq!(
        t.drag(1, 1100, true).unwrap().boundaries(),
        [0, 30000, 48000, 96000]
    );
    assert_eq!(t.boundaries(), [0, 24000, 48000, 96000]);
    assert_eq!(map.trim_range(), 24000..60000);
}

#[test]
fn tighten_counts_conflicts_and_never_uses_a_clamped_target() {
    let map = cuts(96000, &[0, 250, 24750, 25250, 49100]);
    let t = resolve_timing(&map, &Fit::linked(120., Off), 120., 48000).unwrap();
    let result = tighten(&t).unwrap();
    assert_eq!(result.skipped, 2);
    assert_eq!(
        result.timing.boundaries(),
        [0, 250, 24000, 25250, 48000, 96000]
    );
    let single = SliceMap::new(48000, ()).unwrap();
    assert_eq!(
        tighten(&resolve_timing(&single, &Fit::unlinked(Off), 120., 48000).unwrap()).unwrap_err(),
        TimingError::NoCuts
    );
}

#[test]
fn unfitted_timing_stays_in_source_frames_at_every_tempo() {
    let map = cuts(44100, &[0, 11025, 22050]);
    let t = resolve_timing(&map, &Fit::unlinked(Off), 120., 44100).unwrap();
    let moved = t.drag(1, 600, false).unwrap();
    assert_eq!(moved.boundaries(), [0, 13781, 22050, 44100]);
    for bpm in [20., 400.] {
        assert_eq!(
            moved.at_tempo(bpm).unwrap().boundaries(),
            moved.boundaries()
        );
    }
    for bpm in [f32::NAN, 0., 19., 401.] {
        assert!(t.at_tempo(bpm).is_err());
    }
}

#[test]
fn dragging_at_fractional_tempos_rounds_from_absolute_ticks() {
    let map = cuts(88200, &[0, 22050, 44100, 66150]);
    let timing = resolve_timing(&map, &Fit::linked(120., Prepared), 123.5, 44100).unwrap();
    let moved = timing.drag(2, 1973, false).unwrap();
    assert_eq!(
        moved.destination_ticks(),
        Some(&[0, 960, 1973, 2880, 3840][..])
    );
    assert_eq!(moved.boundaries()[2], (1973 * 44100 + 988) / 1976);
    assert_eq!(
        moved.at_tempo(119.375).unwrap().at_tempo(123.5).unwrap(),
        moved
    );
    assert_eq!(timing.destination_ticks().unwrap()[2], 1920);
    let at_limit = moved.drag(2, u64::MAX, false).unwrap();
    let right = at_limit.boundaries()[3] - at_limit.boundaries()[2];
    assert!(right >= 11025);
    let next = at_limit.destination_ticks().unwrap()[2] + 1;
    assert!(at_limit.boundaries()[3] < (next * 44100 + 988) / 1976 + 11025);
}

#[test]
fn bad_rates_tiny_trims_and_excess_duration_are_refused() {
    let map = cuts(96000, &[0, 24000, 48000]);
    for rate in [0, 7999, 384001, u32::MAX] {
        assert_eq!(
            resolve_timing(&map, &Fit::unlinked(Off), 120., rate),
            Err(TimingError::Rate)
        );
    }
    let long = SliceMap::new(48000 * 601, ()).unwrap();
    assert_eq!(
        resolve_timing(&long, &Fit::unlinked(Off), 120., 48000),
        Err(TimingError::TooLong)
    );
    let trim = map.trim(1..2).unwrap();
    assert_eq!(
        resolve_timing(&trim, &Fit::linked(120., Prepared), 240., 48000),
        Err(TimingError::Collision { interval: 0 })
    );
    let t = resolve_timing(&map, &Fit::linked(120., Prepared), 120., 48000)
        .unwrap()
        .at_tempo(300.)
        .unwrap();
    assert_eq!(t.drag(1, 240, false), Err(TimingError::Unresolved));
    assert_eq!(tighten(&t), Err(TimingError::Unresolved));
    assert_eq!(t.resolved_bpm(), 120.);
    assert_eq!(t.unlink().unresolved_bpm(), None);
}

#[test]
fn a_one_tick_interval_survives_even_at_the_fastest_tempo() {
    let map = cuts(96000, &[0, 25, 50, 75]);
    let timing = resolve_timing(&map, &Fit::linked(120., Off), 400., 48000).unwrap();
    assert_eq!(timing.destination_ticks().unwrap(), [0, 1, 2, 3, 3840]);
    assert_eq!(timing.boundaries(), [0, 8, 15, 23, 28800]);
    assert_eq!(timing.drag(2, 0, false).unwrap(), timing);
    assert_eq!(timing.drag(2, 3, false).unwrap(), timing);
    assert_eq!(tighten(&timing).unwrap().skipped, 3);
}

#[test]
fn a_new_tempo_keeps_written_ticks_and_only_changes_future_frame_positions() {
    let map = cuts(96000, &[0, 24000]);
    let timing = resolve_timing(&map, &Fit::linked(120., Off), 120., 48000)
        .unwrap()
        .drag(1, 1111, false)
        .unwrap();
    let written = timing.destination_ticks().unwrap().to_vec();
    let faster = timing.at_tempo(180.).unwrap();
    assert_eq!(faster.destination_ticks().unwrap(), written);
    assert_eq!(written, [0, 1111, 3840]);
    assert_eq!(timing.boundaries(), [0, 27775, 96000]);
    assert_eq!(faster.boundaries(), [0, 18517, 64000]);
}

#[test]
fn off_tracks_source_speed_and_allows_a_trim_in_a_discarded_tail() {
    let map = cuts(96000, &[0, 24000, 48000]).trim(30000..40000).unwrap();
    let t = resolve_timing(&map, &Fit::linked(120., Off), 120., 48000).unwrap();
    assert_eq!(t.at_tempo(60.).unwrap().trim(), 54000..64000);
    let fast = t.at_tempo(240.).unwrap();
    assert_eq!(fast.trim(), 18000..24000);
    assert_eq!(fast.map_frame(48000), Ok(24000));
    let tail = map.trim(40000..44000).unwrap();
    let t = resolve_timing(&tail, &Fit::linked(120., Off), 120., 48000).unwrap();
    let fast = t.at_tempo(240.).unwrap();
    assert_eq!(fast.trim(), 24000..24000);
    assert_eq!(fast.unresolved_cause(), None);
    let moved = t.drag(2, 1100, false).unwrap();
    assert!(moved.trim().is_empty());
    assert_eq!(tighten(&moved).unwrap().timing.trim(), 30000..30000);
    let prepared = resolve_timing(&map, &Fit::linked(120., Prepared), 240., 48000).unwrap();
    assert_eq!(prepared.trim(), 15000..20000);
}

#[test]
fn tighten_retries_a_cut_freed_by_its_neighbour() {
    for first in [1000, 1415] {
        let map = cuts(96000, &[0, first * 25, 1940 * 25]);
        let timing = resolve_timing(&map, &Fit::linked(120., Prepared), 120., 48000)
            .unwrap()
            .drag(1, 1415, false)
            .unwrap()
            .drag(2, 1900, false)
            .unwrap();
        assert_eq!(timing.destination_ticks().unwrap(), [0, 1415, 1900, 3840]);
        let result = tighten(&timing).unwrap();
        assert_eq!(result.skipped, 0);
        assert_eq!(
            result.timing.destination_ticks().unwrap(),
            [0, 1440, 1920, 3840]
        );
        assert_eq!(tighten(&result.timing).unwrap(), result);
    }
}

#[test]
fn odd_intervals_respect_the_exact_half_and_double_limits() {
    let map = cuts(1000, &[0, 101]);
    let timing = resolve_timing(&map, &Fit::unlinked(Prepared), 400., 8000).unwrap();
    assert_eq!(timing.drag(1, 0, false).unwrap().boundaries()[1], 51);
    assert_eq!(timing.drag(1, 1000, false).unwrap().boundaries()[1], 202);
    let last = cuts(1000, &[0, 899]);
    let timing = resolve_timing(&last, &Fit::unlinked(Prepared), 400., 8000).unwrap();
    assert_eq!(timing.drag(1, 0, false).unwrap().boundaries()[1], 798);
    assert_eq!(
        timing.drag(1, u64::MAX, false).unwrap().boundaries()[1],
        949
    );
}

#[test]
fn maximum_rate_and_duration_are_inclusive_before_and_after_fit() {
    let rate = 384000;
    let map = cuts(rate * 600, &[0, rate * 300]);
    let timing = resolve_timing(&map, &Fit::linked(120., Prepared), 120., rate as u32).unwrap();
    assert_eq!(timing.boundaries(), [0, rate * 300, rate * 600]);
    let unresolved = timing.at_tempo(119.).unwrap();
    assert_eq!(unresolved.unresolved_cause(), Some(TimingError::TooLong));
    assert_eq!(unresolved.boundaries(), timing.boundaries());
    assert_eq!(
        resolve_timing(&map, &Fit::linked(120., Prepared), 119., rate as u32),
        Err(TimingError::TooLong)
    );
}

#[test]
fn off_drag_uses_the_last_legal_tick_and_snap_ties_go_up() {
    let map = cuts(96000, &[0, 48000]);
    let t = resolve_timing(&map, &Fit::linked(120., Off), 120., 48000).unwrap();
    assert_eq!(t.drag(1, 120, true).unwrap().boundaries()[1], 6000);
    assert_eq!(t.drag(1, 0, false).unwrap().boundaries()[1], 25);
    assert_eq!(
        t.drag(1, u64::MAX, false)
            .unwrap()
            .destination_ticks()
            .unwrap()[1],
        3839
    );
    assert_eq!(t.unlink().drag(1, 0, false).unwrap().boundaries()[1], 1);
    let last = cuts(96000, &[0, 24000, 95999]);
    assert_eq!(
        resolve_timing(&last, &Fit::linked(120., Off), 120., 48000),
        Err(TimingError::Collision { interval: 2 })
    );
}

#[test]
fn the_nearest_flag_wins_a_shared_target_in_either_direction() {
    for (first, second, expected) in [
        (130, 250, [0, 130, 240, 3840]),
        (3590, 3710, [0, 3600, 3710, 3840]),
        (220, 260, [0, 240, 260, 3840]),
    ] {
        let map = cuts(96000, &[0, first * 25, second * 25]);
        let timing = resolve_timing(&map, &Fit::linked(120., Off), 120., 48000).unwrap();
        let result = tighten(&timing).unwrap();
        assert_eq!(result.skipped, 1);
        assert_eq!(result.timing.destination_ticks().unwrap(), expected);
        assert_eq!(tighten(&result.timing).unwrap(), result);
    }
    for (a, b, expected) in [
        (5000, 6500, [0, 5000, 6000, 96000]),
        (89500, 91000, [0, 90000, 91000, 96000]),
    ] {
        let map = cuts(96000, &[0, a, b]);
        let timing = resolve_timing(&map, &Fit::unlinked(Off), 120., 48000).unwrap();
        let result = tighten(&timing).unwrap();
        assert_eq!(result.skipped, 1);
        assert_eq!(result.timing.boundaries(), expected);
    }
}

#[test]
fn failures_identify_the_affected_interval_and_preserve_the_last_map() {
    let fit = Fit::linked(120., Prepared);
    let map = cuts(96000, &[0, 25, 50, 100]);
    let valid = resolve_timing(&map, &fit, 120., 48000).unwrap();
    // Two odd 25-frame intervals round to 13 then 12 at double tempo.
    let pending = valid.at_tempo(240.).unwrap();
    assert_eq!(
        pending.unresolved_cause(),
        Some(TimingError::Stretch { interval: 1 })
    );
    assert_eq!(pending.boundaries(), valid.boundaries());
    // An odd end tick keeps the final interval exactly at half its length.
    let legal = cuts(96025, &[0, 25, 75, 125]);
    let half = resolve_timing(&legal, &fit, 240., 48000).unwrap();
    assert_eq!(half.boundaries(), [0, 13, 38, 63, 48013]);
    let tiny = legal.trim(124..125).unwrap();
    assert_eq!(
        resolve_timing(&tiny, &fit, 240., 48000),
        Err(TimingError::Collision { interval: 2 })
    );
    let collision = cuts(96000, &[0, 25, 26, 125]);
    assert_eq!(
        resolve_timing(&collision, &fit, 120., 48000),
        Err(TimingError::Collision { interval: 1 })
    );
}

#[test]
fn drag_bounds_include_the_last_frame_and_the_first_reachable_tick() {
    let map = cuts(96000, &[0, 24000, 48000]).trim(24000..96000).unwrap();
    let off = resolve_timing(&map, &Fit::unlinked(Off), 120., 48000).unwrap();
    assert_eq!(off.drag(1, u64::MAX, false).unwrap().boundaries()[1], 47999);
    let slow = resolve_timing(&map, &Fit::linked(120., Off), 60., 48000).unwrap();
    assert_eq!(slow.trim(), 48000..192000);
    for start in (24000..=25400).step_by(25) {
        let map = cuts(96000, &[0, start, 48000]);
        let timing = resolve_timing(&map, &Fit::linked(120., Prepared), 120., 48000).unwrap();
        let first = timing.drag(1, 0, false).unwrap();
        assert_eq!(first.destination_ticks().unwrap()[1], start.div_ceil(50));
    }
}
