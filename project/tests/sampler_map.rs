use grooviq_project::sampler_edit::{MapError, SliceMap};

#[test]
fn joining_a_slice_used_in_another_pattern_keeps_its_key_silent() {
    let original = SliceMap::new(300, ())
        .unwrap()
        .recut(&[0, 100, 200], 0)
        .unwrap();
    let used = 1 << (61 - 60);
    let joined = original.join(100).unwrap();
    let split = joined.split(150, used).unwrap();
    assert_eq!(split.range_for_key(60), Some(0..150));
    assert_eq!(split.range_for_key(63), Some(150..200));
    assert_eq!(split.range_for_key(61), None);
    assert_eq!(split.range_for_key(62), Some(200..300));
    assert_eq!(split.slices()[2], original.slices()[2]);
    assert_ne!(split.slices()[1].id, original.slices()[1].id);
    assert_eq!(
        joined.split(150, 0).unwrap().range_for_key(61),
        Some(150..200)
    );
}

#[test]
fn reserves_survivors_before_assigning_new_keys_in_source_order() {
    let map = SliceMap::new(300, "left")
        .unwrap()
        .recut(&[0, 100, 200], 0)
        .unwrap();
    let map = map.with_settings(map.slices()[1].id, "middle").unwrap();
    // The later survivor owns 62, and 61 and 63 are still referenced by notes.
    let recut = map.recut(&[0, 50, 150, 200], 0b1010).unwrap();
    assert_eq!(
        recut.slices().iter().map(|s| s.key).collect::<Vec<_>>(),
        [60, 64, 65, 62]
    );
    assert_eq!(recut.slices()[2].settings, "left");
    assert_eq!(map.split(50, 0).unwrap().slices()[1].settings, "left");
    assert_eq!(recut.slices()[3], map.slices()[2]);
    assert_eq!(recut.recut(&[0, 50, 150, 200], u64::MAX).unwrap(), recut);
}

#[test]
fn split_copies_settings_move_keeps_identity_and_join_keeps_left() {
    let map = SliceMap::new(300, 123).unwrap().split(100, 0).unwrap();
    let right = map.slices()[1].id;
    assert_eq!(map.slices()[1].settings, 123);
    let edited = map.with_settings(right, -200).unwrap();
    assert_eq!(edited.split(200, 0).unwrap().slices()[2].settings, -200);
    let moved = edited.move_start(right, 299).unwrap();
    assert_eq!(moved.slices()[1].id, right);
    assert_eq!(moved.slices()[1].settings, -200);
    assert_eq!(moved.range_for_key(60), Some(0..299));
    assert_eq!(moved.range_for_key(61), Some(299..300));
    let joined = moved.join(299).unwrap();
    assert_eq!(joined.slices(), &map.slices()[..1]);
    assert_eq!(joined.range_for_key(60), Some(0..300));
    assert_eq!(joined.split(200, 0).unwrap().slices()[1].id, 2);
    assert!(joined.move_start(right, 150).is_err());
    assert!(joined.with_settings(right, 100).is_err());
}

#[test]
fn refuses_the_entire_recut_when_even_one_key_is_missing() {
    let map = SliceMap::new(64, ()).unwrap().split(1, 0).unwrap();
    let before = map.clone();
    assert_eq!(
        map.recut(&[0, 2], u64::MAX),
        Err(MapError::NoFreeKey { reserved_keys: !1 })
    );
    // One free key can satisfy the first new start, but not the second.
    assert_eq!(
        map.recut(&[0, 2, 3], !2),
        Err(MapError::NoFreeKey { reserved_keys: !3 })
    );
    assert_eq!(map, before);
    assert_eq!(map.split(2, 0).unwrap(), before.split(2, 0).unwrap());
}

#[test]
fn all_64_one_frame_slices_fit_and_include_the_last_key() {
    let source = SliceMap::new(65, ()).unwrap();
    let starts: Vec<_> = (0..65).collect();
    let full = source.recut(&starts[..64], 0).unwrap();
    for key in 60..123 {
        let start = u64::from(key - 60);
        assert_eq!(full.range_for_key(key), Some(start..start + 1));
    }
    assert_eq!(full.range_for_key(123), Some(63..65));
    assert_eq!(full.range_for_key(59), None);
    assert_eq!(full.range_for_key(124), None);
    assert_eq!(source.recut(&starts, 0), Err(MapError::TooManySlices));
    for invalid in [0, 1, 65, 66] {
        assert_eq!(full.split(invalid, 0), Err(MapError::InvalidBoundary));
    }
    assert_eq!(full.split(64, 0), Err(MapError::TooManySlices));
    assert_eq!(
        source.split(64, !(1 << 63)).unwrap().range_for_key(123),
        Some(64..65)
    );
}

#[test]
fn trim_intersects_each_slice_and_restores_hidden_assignments() {
    let map = SliceMap::new(300, ())
        .unwrap()
        .recut(&[0, 100, 200], 0)
        .unwrap();
    let trimmed = map.trim(100..201).unwrap();
    assert_eq!(trimmed.frames(), 300);
    assert_eq!(trimmed.trim_range(), 100..201);
    assert_eq!(trimmed.range_for_key(60), None);
    assert_eq!(trimmed.range_for_key(61), Some(100..200));
    assert_eq!(trimmed.range_for_key(62), Some(200..201));
    assert_eq!(
        trimmed.trim(199..200).unwrap().range_for_key(61),
        Some(199..200)
    );
    assert_eq!(
        trimmed.split(150, 0).unwrap().range_for_key(63),
        Some(150..200)
    );
    assert_eq!(trimmed.trim(0..300).unwrap(), map);
    let hidden_split = SliceMap::new(300, ())
        .unwrap()
        .trim(100..200)
        .unwrap()
        .split(250, 0)
        .unwrap();
    assert_eq!(hidden_split.range_for_key(60), Some(100..200));
}

#[test]
fn rejects_empty_or_crossed_ranges_and_invalid_boundaries() {
    assert!(SliceMap::new(0, ()).is_err());
    let map = SliceMap::new(3, ()).unwrap().split(1, 0).unwrap();
    for bad in [
        &[][..],
        &[1],
        &[0, 2, 1],
        &[0, 1, 1],
        &[0, 3],
        &[0, u64::MAX],
    ] {
        assert!(map.recut(bad, 0).is_err());
    }
    for bad in [0, 1, 3, u64::MAX] {
        assert!(map.split(bad, 0).is_err());
    }
    for bad in [0, 2, 3] {
        assert!(map.join(bad).is_err());
    }
    assert!(map.move_start(map.slices()[0].id, 1).is_err());
    assert!(map.move_start(map.slices()[1].id, 0).is_err());
    assert!(map.move_start(map.slices()[1].id, 3).is_err());
    assert!(map.trim(2..2).is_err());
    assert!(map.trim(0..4).is_err());
}
