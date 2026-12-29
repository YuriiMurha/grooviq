use grooviq_engine::{
    AudioProcessor, ChannelId, Command, Controller, EngineConfig, NoteId, SampleBuf, engine,
    render_offline_with,
};
use grooviq_project::{
    Clip, ClipContent, HistoryLimits, Loaded, Note, Pattern, PlaylistTrack, Project, SampleFile,
    decode_samples, load,
    sampler_edit::{Playback, SliceSettings},
    save,
    session::{
        Edit, SamplerChange as Change, SamplerDecision, SamplerPlan, SamplerStamp, Session,
        SessionError,
    },
};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Instant,
};

const CONFIG: EngineConfig = EngineConfig {
    sample_rate: 48_000.,
};
fn sound(level: i16) -> (SampleFile, Arc<SampleBuf>) {
    let mut wav = b"RIFF".to_vec();
    wav.extend(4132u32.to_le_bytes());
    wav.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\xbb\0\0\x00\x77\x01\0\x02\0\x10\0data");
    wav.extend(4096u32.to_le_bytes());
    for i in 0..2048 {
        wav.extend((if i < 1024 { level } else { -level }).to_le_bytes());
    }
    let pcm = grooviq_engine::decode_sample(&wav, Some("wav"), 600.).unwrap();
    (
        SampleFile {
            name: "loop.wav".into(),
            bytes: Arc::new(wav),
        },
        Arc::new(pcm),
    )
}
fn loaded(trim: bool) -> Loaded {
    let mut project = Project::new();
    project.channels.push(serde_json::from_str(r#"{"id":1,"name":"Loop","choke":3,"sample":{"path":"loop.wav"},"sampler":{"declick":0.0,"gain":-3.0}}"#).unwrap());
    if trim {
        for (key, value) in [("start", 0.125), ("end", 0.75), ("loop_start", 0.25)] {
            project.channels[0].sampler.insert(key.into(), value);
        }
    }
    project.patterns.push(Pattern::new(2, "Other"));
    for (p, key) in project.patterns.iter_mut().zip([60, 61]) {
        p.notes.push(Note {
            id: 1,
            channel: 1,
            tick: 0,
            length: 240,
            key,
            velocity: 1.,
            slide: false,
        });
        p.next_note_id = 2;
    }
    project.arrangement.tracks.push(PlaylistTrack {
        id: 3,
        name: "Track".into(),
        color: 0,
        mute: false,
    });
    project.arrangement.clips.push(Clip {
        id: 4,
        track: 3,
        name: "Loop".into(),
        start_tick: 0,
        muted: false,
        content: ClipContent::Pattern {
            pattern: 0,
            offset_tick: 0,
            length_ticks: 3840,
        },
    });
    project.next_id = 5;
    Loaded {
        project,
        samples: [(1, sound(8192).0)].into(),
        warnings: vec![],
    }
}
fn note() -> Command {
    Command::ChannelNote {
        channel: ChannelId(1),
        key: 60,
        on: true,
        velocity: 1.,
        id: NoteId(91),
    }
}
struct Rig {
    s: Session,
    c: Arc<Mutex<Controller>>,
    p: AudioProcessor,
}
impl Rig {
    fn new(trim: bool) -> Self {
        let (c, p) = engine(CONFIG);
        let c = Arc::new(Mutex::new(c));
        let s = Session::new(c.clone());
        let mut r = Self { s, c, p };
        r.open(loaded(trim));
        r
    }
    fn open(&mut self, loaded: Loaded) {
        let decoded = decode_samples(&loaded);
        self.s
            .open(Path::new("/generated/loop.grooviq"), loaded, decoded)
            .unwrap();
        self.drain();
    }
    fn reopen(&mut self, path: &Path) {
        let loaded = load(path).unwrap();
        let decoded = decode_samples(&loaded);
        self.s.open(path, loaded, decoded).unwrap();
        self.drain();
    }
    fn drain(&mut self) {
        self.p.process(&mut [0.; 8192], 2);
        self.c.lock().unwrap().check_health();
    }
    fn stamp(&self) -> SamplerStamp {
        self.s.sampler_stamp(1).unwrap()
    }
    fn plan(&self, change: Change) -> SamplerPlan {
        self.s.plan_sampler_edit(&self.stamp(), change).unwrap()
    }
    fn apply(&mut self, change: Change) {
        let plan = self.plan(change);
        self.s
            .apply_sampler_edit(plan, SamplerDecision::Confirm, Instant::now())
            .unwrap();
    }
    fn cut(&mut self) {
        self.apply(Change::Recut {
            starts: vec![0, 1024],
            mode: None,
        });
    }
    fn step(&mut self, undo: bool) {
        let (g, r) = self.s.mixer_stamp();
        self.s
            .step_project_history(g, r, undo, Instant::now())
            .unwrap();
    }
    fn replace(&mut self, level: i16) -> Result<(), SessionError> {
        let (file, pcm) = sound(level);
        self.s
            .replace_sampler_sound(
                self.s.plan_sampler_replacement(&self.stamp())?,
                SamplerDecision::Confirm,
                Path::new("loop.wav"),
                file,
                pcm,
                Instant::now(),
            )
            .map(|_| ())
    }
    fn live(&mut self) -> Vec<f32> {
        self.drain();
        self.c.lock().unwrap().send(note()).unwrap();
        let mut out = vec![0.; 4096];
        for chunk in out.chunks_mut(128) {
            self.p.process(chunk, 2);
        }
        out
    }
    fn compare(&mut self) {
        let live = self.live();
        let export = self.s.checked_export_state().unwrap();
        assert_eq!(export.channels, self.c.lock().unwrap().state().channels);
        let expected = render_offline_with(CONFIG, export, &[(0, note())], 2048, 512);
        assert!(expected.iter().any(|x| x.abs() > 0.01));
        assert_eq!(live, expected);
    }
    fn snapshot(&self) -> impl PartialEq + std::fmt::Debug + use<> {
        (
            self.s.project().clone(),
            self.s.view(),
            self.s.history_usage(),
            self.s.mixer_stamp(),
            self.s.history_head(true),
            self.s.history_head(false),
            self.stamp(),
            self.c.lock().unwrap().state().clone(),
            self.s.sample(1),
        )
    }
}

#[test]
fn replacing_sample_preserves_both_patterns_and_original_restores_sparse_trim() {
    for trim in [false, true] {
        let mut r = Rig::new(trim);
        let initial = r.s.project().clone();
        r.cut();
        r.apply(Change::Trim(128..1600));
        r.compare();
        let edited = r.s.project().channels[0].clone();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("edited.grooviq");
        r.s.save(Some(&path), dir.path()).unwrap();
        r.reopen(&path);
        r.compare();
        let before = r.s.project().clone();
        assert_eq!(before.channels[0].recipe(), edited.recipe());
        r.apply(Change::Original);
        assert!(r.s.project().channels[0].sampler_edit.is_none());
        for key in ["start", "end", "loop_start"] {
            assert_eq!(
                r.s.project().channels[0].sampler.get(key),
                initial.channels[0].sampler.get(key)
            );
        }
        r.compare();
        r.step(true);
        assert_eq!(r.s.project(), &before);
        r.step(false);
        r.compare();
        r.step(true);
        let old = r.s.sample(1).unwrap();
        r.replace(-12000).unwrap();
        let after = r.s.project().clone();
        assert_eq!(after.patterns, before.patterns);
        assert_eq!(after.channels[0].choke, 3);
        assert_eq!(after.channels[0].sampler["gain"], -3.);
        assert!(after.channels[0].sampler_edit.is_none());
        for key in ["start", "end", "loop_start"] {
            assert!(!after.channels[0].sampler.contains_key(key));
        }
        r.compare();
        assert_eq!(r.s.history_usage().0, 1);
        r.step(true);
        assert!(Arc::ptr_eq(&old, &r.s.sample(1).unwrap()));
        assert_eq!(r.s.project(), &before);
        r.compare();
        r.step(false);
        assert_eq!(r.s.project(), &after);
        r.compare();
        r.s.save(None, dir.path()).unwrap();
        r.reopen(&path);
        assert!(r.s.project().channels[0].sampler_edit.is_none());
        assert_eq!(r.s.project().channels[0].sampler, after.channels[0].sampler);
        assert_eq!(r.s.sample(1).unwrap().l[0], -12000. / 32768.);
        r.compare();
    }
}

#[test]
fn decode_replies_expire_across_source_instance_and_project_changes() {
    for case in 0..7 {
        let mut r = Rig::new(false);
        let stamp = r.stamp();
        match case {
            0 => {
                r.s.apply(Edit::RemoveChannel { channel: 1 }, Instant::now())
                    .unwrap();
                r.step(true);
            }
            1 => {
                r.s.new_project().unwrap();
                let (file, pcm) = sound(8192);
                r.s.add_channel(Path::new("loop.wav"), file, pcm, Instant::now())
                    .unwrap();
            }
            2 => r.open(loaded(false)),
            6 => {
                let restored = loaded(false);
                let decoded = decode_samples(&restored);
                r.s.open_recovered(None, restored, decoded, Instant::now())
                    .unwrap();
            }
            3 => {
                r.replace(4096).unwrap();
            }
            4 => {
                r.replace(4096).unwrap();
                r.step(true);
            }
            _ => {
                r.cut();
                r.step(true);
            }
        }
        let before = r.snapshot();
        let (file, pcm) = sound(2345);
        let error = r
            .s
            .set_channel_sample_checked(&stamp, Path::new("loop.wav"), file, pcm, Instant::now())
            .unwrap_err();
        assert_eq!(
            matches!(error, SessionError::ProjectReplaced),
            matches!(case, 1 | 2 | 6)
        );
        assert_eq!(r.snapshot(), before);
    }
}

#[test]
fn first_cut_confirms_all_patterns_reserves_used_keys_and_restores_the_voice_mode() {
    let mut r = Rig::new(false);
    r.s.apply(
        Edit::SetSamplerParam {
            channel: 1,
            param: "voice_mode".into(),
            value: 2.,
        },
        Instant::now(),
    )
    .unwrap();
    let initial = r.s.project().clone();
    let cut = || Change::Recut {
        starts: vec![0, 1024],
        mode: None,
    };
    let plan = r.plan(cut());
    assert_eq!(plan.affected_notes(), 2);
    assert_eq!(plan.recipe().unwrap().map.slices()[1].key, 62);
    let before = r.snapshot();
    let error =
        r.s.apply_sampler_edit(plan, SamplerDecision::Apply, Instant::now())
            .unwrap_err();
    assert_eq!(
        error.to_string(),
        "Confirm how existing notes will play first."
    );
    assert_eq!(r.snapshot(), before);
    let steps = r.s.history_usage().0;
    let stale = r.plan(cut());
    r.s.apply(
        Edit::ToggleStep {
            channel: 1,
            step: 2,
        },
        Instant::now(),
    )
    .unwrap();
    let error =
        r.s.apply_sampler_edit(stale, SamplerDecision::Confirm, Instant::now())
            .unwrap_err();
    assert_eq!(
        error.to_string(),
        "The notes changed. Review the change and apply it again."
    );
    r.step(true);
    r.cut();
    let row = &r.s.project().channels[0];
    assert_eq!(row.recipe().unwrap().mode, Playback::Slices);
    assert_eq!(row.sampler["voice_mode"], 1.);
    assert_eq!(r.s.history_usage().0, steps + 1);
    r.step(true);
    assert_eq!(r.s.project().channels, initial.channels);
    r.step(false);
    r.apply(Change::Playback(Playback::One(1)));
    let original = r.s.project().clone();
    let before = r.snapshot();
    assert!(
        r.s.plan_sampler_edit(
            &r.stamp(),
            Change::Recut {
                starts: vec![0, 800],
                mode: None
            }
        )
        .is_err()
    );
    assert_eq!(r.snapshot(), before);
    r.apply(Change::Settings(vec![
        (
            0,
            SliceSettings {
                reverse: true,
                ..Default::default()
            },
        ),
        (
            1,
            SliceSettings {
                gain: 0.5,
                ..Default::default()
            },
        ),
    ]));
    assert_eq!(
        r.s.project().channels[0].recipe().unwrap().mode,
        Playback::One(1)
    );
    r.step(true);
    assert_eq!(r.s.project(), &original);
    r.compare();
}

#[test]
fn replacement_and_both_history_directions_fade_a_held_sound() {
    let mut r = Rig::new(false);
    for action in 0..3 {
        r.drain();
        r.c.lock().unwrap().send(note()).unwrap();
        let mut before = [0.; 128];
        r.p.process(&mut before, 2);
        assert!(before[126].abs() > 0.1);
        match action {
            0 => r.replace(-8192).unwrap(),
            1 => r.step(true),
            _ => r.step(false),
        }
        let mut tail = [0.; 512];
        r.p.process(&mut tail, 2);
        assert!((tail[0] - before[126]).abs() < 0.005);
        assert_eq!(tail[478], 0.);
        r.compare();
    }
}

#[test]
fn refusals_preserve_the_redo_branch_media_and_the_render() {
    use grooviq_engine::media_budget::MEDIA_BYTES;
    let mut r = Rig::new(true);
    r.cut();
    r.apply(Change::Level(0.5));
    r.step(true);
    assert!(r.s.history_head(false).is_some());
    let old = r.s.sample(1).unwrap();
    let live = r.live();
    let before = r.snapshot();
    let unchanged = |r: &mut Rig| {
        assert_eq!(r.snapshot(), before);
        assert!(Arc::ptr_eq(&old, &r.s.sample(1).unwrap()));
        assert_eq!(r.live(), live);
    };
    let budget = r.s.media_budget();
    let reservation = budget.reserve(MEDIA_BYTES - budget.used()).unwrap();
    assert!(r.replace(4096).is_err());
    drop(reservation);
    unchanged(&mut r);
    r.s.set_history_limits(HistoryLimits {
        bytes: 1,
        ..Default::default()
    });
    assert!(r.replace(4096).is_err());
    r.s.set_history_limits(HistoryLimits::default());
    unchanged(&mut r);
    r.s.set_song_note_limit(0);
    assert!(r.replace(4096).is_err());
    r.s.set_song_note_limit(100);
    unchanged(&mut r);
    r.s.set_precommit_validator(Some(Arc::new(|_| Err("refused".into()))));
    assert!(r.replace(4096).is_err());
    r.s.set_precommit_validator(None);
    unchanged(&mut r);
    let fill = Command::SetTempo {
        bpm: r.s.project().bpm,
    };
    while r.c.lock().unwrap().send(fill).is_ok() {}
    assert!(matches!(
        r.replace(4096),
        Err(SessionError::Engine(grooviq_engine::ControlError::Full))
    ));
    unchanged(&mut r);
    r.step(false);
    assert_eq!(r.s.project().channels[0].recipe().unwrap().level, 0.5);
    r.compare();
}

#[cfg(any(unix, windows))]
#[test]
fn an_unserializable_path_cannot_replace_the_sound() {
    #[cfg(unix)]
    let path = {
        use std::os::unix::ffi::OsStringExt;
        std::ffi::OsString::from_vec(vec![0xff])
    };
    #[cfg(windows)]
    let path = {
        use std::os::windows::ffi::OsStringExt;
        std::ffi::OsString::from_wide(&[0xD800])
    };
    let mut r = Rig::new(true);
    r.cut();
    r.step(true);
    let before = r.snapshot();
    let live = r.live();
    let (file, pcm) = sound(4096);
    let result = r.s.replace_sampler_sound(
        r.s.plan_sampler_replacement(&r.stamp()).unwrap(),
        SamplerDecision::Confirm,
        Path::new(&path),
        file,
        pcm,
        Instant::now(),
    );
    assert!(matches!(result, Err(SessionError::Save(_))), "{result:?}");
    assert_eq!(r.snapshot(), before);
    assert_eq!(r.live(), live);
    r.step(false);
    r.compare();
}

#[test]
fn replacing_a_kept_edit_restores_exact_text_silence_and_the_way_back() {
    use std::io::Write;
    use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("unverified.grooviq");
    let source = loaded(true);
    save(&source.project, &source.samples, &path).unwrap();
    let mut archive = ZipArchive::new(std::fs::File::open(&path).unwrap()).unwrap();
    let mut doc: serde_json::Value =
        serde_json::from_reader(archive.by_name("project.json").unwrap()).unwrap();
    drop(archive);
    let raw = r#"{ "version" : 900, "keep" : [1,  2] }"#;
    doc["channels"][0]["samplerEdit"] = serde_json::json!("RAW");
    let text = doc.to_string().replace(r#""RAW""#, raw);
    for (missing, original) in [(true, false), (false, false), (false, true)] {
        let mut zip = ZipWriter::new(std::fs::File::create(&path).unwrap());
        zip.start_file("project.json", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(text.as_bytes()).unwrap();
        if !missing {
            zip.start_file(
                doc["channels"][0]["sample"]["file"].as_str().unwrap(),
                SimpleFileOptions::default(),
            )
            .unwrap();
            zip.write_all(&source.samples[&1].bytes).unwrap();
        }
        zip.finish().unwrap();
        let mut r = Rig::new(false);
        r.reopen(&path);
        assert_eq!(r.s.sample(1).is_none(), missing);
        assert!(r.s.checked_export_state().is_err());
        if !missing {
            let before = r.snapshot();
            let error =
                r.s.plan_sampler_edit(&r.stamp(), Change::Level(0.5))
                    .unwrap_err();
            assert!(matches!(error, SessionError::InvalidValue(_)));
            assert_eq!(r.snapshot(), before);
            r.s.save(None, dir.path()).unwrap();
            let mut archive = ZipArchive::new(std::fs::File::open(&path).unwrap()).unwrap();
            let saved = std::io::read_to_string(archive.by_name("project.json").unwrap()).unwrap();
            assert!(saved.contains(raw));
        }
        if original {
            let plan = r.plan(Change::Original);
            assert_eq!(plan.affected_notes(), 2);
            let before = r.snapshot();
            assert!(
                r.s.apply_sampler_edit(plan, SamplerDecision::Apply, Instant::now())
                    .is_err()
            );
            assert_eq!(r.snapshot(), before);
            r.apply(Change::Original);
            assert_eq!(r.s.sample(1).unwrap().l[0], 0.25);
        } else {
            r.replace(-12000).unwrap();
        }
        let repaired = r.live();
        assert!(repaired.iter().any(|x| x.abs() > 0.01));
        r.step(true);
        assert_eq!(r.live(), vec![0.; 4096]);
        assert!(r.s.checked_export_state().is_err());
        r.s.save(None, dir.path()).unwrap();
        let mut archive = ZipArchive::new(std::fs::File::open(&path).unwrap()).unwrap();
        let saved = std::io::read_to_string(archive.by_name("project.json").unwrap()).unwrap();
        assert!(saved.contains(raw));
        drop(archive);
        r.step(false);
        assert_eq!(r.live(), repaired);
        r.compare();
    }
}

#[test]
fn discard_is_private_and_a_recut_keeps_one_until_a_replacement_is_chosen() {
    let mut r = Rig::new(false);
    let unchanged = r.snapshot();
    let plan = r.plan(Change::Recut {
        starts: vec![0, 1024],
        mode: None,
    });
    r.s.apply_sampler_edit(plan, SamplerDecision::Discard, Instant::now())
        .unwrap();
    assert_eq!(r.snapshot(), unchanged);
    let plan = r.plan(Change::Recut {
        starts: vec![0, 1024],
        mode: Some(Playback::Whole),
    });
    assert_eq!(plan.affected_notes(), 0);
    r.s.apply_sampler_edit(plan, SamplerDecision::Apply, Instant::now())
        .unwrap();
    assert!(!r.s.project().channels[0].sampler.contains_key("voice_mode"));
    r.apply(Change::Playback(Playback::One(1)));
    r.apply(Change::Recut {
        starts: vec![0, 512, 1024],
        mode: None,
    });
    assert_eq!(
        r.s.project().channels[0].recipe().unwrap().mode,
        Playback::One(1)
    );
    let before = r.s.project().clone();
    let plan = r.plan(Change::Recut {
        starts: vec![0, 512],
        mode: Some(Playback::One(2)),
    });
    assert_eq!(plan.affected_notes(), 2);
    r.s.apply_sampler_edit(plan, SamplerDecision::Confirm, Instant::now())
        .unwrap();
    r.compare();
    r.step(true);
    assert_eq!(r.s.project(), &before);
    r.compare();
}

#[test]
fn a_swap_and_first_cut_preserve_earlier_paired_trim_history() {
    let mut r = Rig::new(true);
    let original = r.s.project().clone();
    let trim = r.s.sampler_trim_view(1).unwrap();
    r.s.sampler_trim_reset(1, &trim.stamp, Instant::now())
        .unwrap();
    let before = r.s.project().clone();
    r.cut();
    r.replace(-8192).unwrap();
    r.step(true);
    r.step(true);
    assert_eq!(r.s.project(), &before);
    r.step(true);
    assert_eq!(r.s.project(), &original);
    r.compare();
}

#[test]
fn cancel_start_after_undo_uses_the_restored_marker_and_preserves_redo() {
    for trimmed in [false, true] {
        let mut r = Rig::new(trimmed);
        let before = r.s.project().channels[0].sampler.clone();
        r.s.apply(
            Edit::SetSamplerParam {
                channel: 1,
                param: "start".into(),
                value: 0.4,
            },
            Instant::now(),
        )
        .unwrap();
        r.s.param_live(1, "start", 0.5).unwrap();
        r.step(true);
        // The pointer moves again after Undo, before Escape.
        r.s.param_live(1, "start", 0.6).unwrap();
        let usage = r.s.history_usage();
        r.s.param_live(1, "start", None).unwrap();
        assert_eq!(r.s.history_usage(), usage);
        assert_eq!(r.s.project().channels[0].sampler, before);
        r.compare();
        r.step(false);
        assert_eq!(r.s.project().channels[0].sampler["start"], 0.4);
        r.compare();
    }
}

#[test]
fn cancelling_either_marker_after_the_first_cut_leaves_trim_to_the_bank() {
    for marker in ["start", "end"] {
        let mut r = Rig::new(true);
        r.s.param_live(1, marker, 0.3).unwrap();
        r.cut();
        assert!(r.s.param_live(1, marker, 0.4).is_err());
        r.s.param_live(1, marker, None).unwrap();
        r.compare();
    }
}

#[test]
fn only_a_marker_move_accepted_by_the_engine_invalidates_the_trim_stamp() {
    let mut r = Rig::new(true);
    let stamp = r.s.sampler_trim_view(1).unwrap().stamp;
    while r.c.lock().unwrap().send(Command::Stop).is_ok() {}
    r.s.param_live(1, "start", 0.3).unwrap();
    assert_eq!(r.s.sampler_trim_view(1).unwrap().stamp, stamp);
    r.drain();
    r.s.param_live(1, "start", 0.3).unwrap();
    assert_ne!(r.s.sampler_trim_view(1).unwrap().stamp, stamp);
    r.s.param_live(1, "start", None).unwrap();
    r.compare();
}

#[test]
fn reload_and_replacement_fence_a_held_sampler_control() {
    let mut r = Rig::new(false);
    let generation = r.s.generation();
    r.s.param_live_in(generation, 1, "gain", Some(-10.))
        .unwrap();
    r.s.cancel_live_previews();
    r.compare();
    r.open(loaded(true));
    r.s.param_live(1, "gain", -7.).unwrap();
    for value in [Some(-5.), None] {
        assert!(matches!(
            r.s.param_live_in(generation, 1, "gain", value),
            Err(SessionError::ProjectReplaced)
        ));
    }
    assert_eq!(
        r.c.lock().unwrap().state().channels[0].instrument.params()[12],
        -7.
    );
    r.s.param_live(1, "gain", None).unwrap();
    r.compare();
}

#[test]
fn cancel_uses_the_voice_mode_of_the_first_cut_and_the_replacement_markers() {
    let mut r = Rig::new(true);
    r.s.apply(
        Edit::SetSamplerParam {
            channel: 1,
            param: "voice_mode".into(),
            value: 2.,
        },
        Instant::now(),
    )
    .unwrap();
    r.s.param_live(1, "voice_mode", 0.).unwrap();
    r.cut();
    r.s.param_live(1, "voice_mode", 2.).unwrap();
    r.s.param_live(1, "voice_mode", None).unwrap();
    assert_eq!(r.s.project().channels[0].sampler["voice_mode"], 1.);
    r.compare();
    r.step(true);
    let markers = ["start", "end", "loop_start"];
    for param in markers {
        r.s.param_live(1, param, 0.3).unwrap();
    }
    r.replace(-8192).unwrap();
    for param in markers {
        r.s.param_live(1, param, 0.45).unwrap();
        r.s.param_live(1, param, None).unwrap();
        assert!(!r.s.project().channels[0].sampler.contains_key(param));
    }
    r.compare();
}

#[test]
fn live_gain_stays_out_of_the_project_until_the_knob_commits() {
    for cancel in [true, false] {
        let mut r = Rig::new(false);
        r.cut();
        let plan = r.plan(Change::Level(0.5));
        r.s.param_live(1, "gain", -8.).unwrap();
        r.s.apply_sampler_edit(plan, SamplerDecision::Apply, Instant::now())
            .unwrap();
        assert_eq!(
            r.c.lock().unwrap().state().channels[0].instrument.params()[12],
            -8.
        );
        assert_eq!(r.s.project().channels[0].sampler["gain"], -3.);
        if cancel {
            r.s.param_live(1, "gain", None).unwrap();
        } else {
            r.s.apply(
                Edit::SetInstrumentParam {
                    channel: 1,
                    param: "gain".into(),
                    value: -10.,
                },
                Instant::now(),
            )
            .unwrap();
            assert_eq!(r.s.project().channels[0].sampler["gain"], -10.);
            r.step(true);
        }
        assert_eq!(r.s.project().channels[0].sampler["gain"], -3.);
        assert_eq!(
            r.c.lock().unwrap().state().channels[0].instrument.params()[12],
            -3.
        );
        r.compare();
    }
}

#[test]
fn undo_of_original_never_records_a_live_start_drag() {
    let mut r = Rig::new(true);
    r.cut();
    r.apply(Change::Original);
    r.s.param_live(1, "start", 0.3).unwrap();
    r.step(true);
    assert_eq!(r.s.project().channels[0].sampler["start"], 0.125);
    r.step(false);
    assert_eq!(r.s.project().channels[0].sampler["start"], 0.125);
    assert_eq!(
        r.c.lock().unwrap().state().channels[0].instrument.params()[3],
        0.125
    );
    r.compare();
}

#[test]
fn same_bytes_relink_then_replace_and_undo_across_notes_in_two_patterns() {
    let mut r = Rig::new(true);
    r.cut();
    let before = r.s.project().clone();
    let original = r.s.sample(1).unwrap();
    let (file, pcm) = sound(8192);
    r.s.set_channel_sample_checked(
        &r.stamp(),
        Path::new("other/loop.wav"),
        file,
        pcm.clone(),
        Instant::now(),
    )
    .unwrap();
    let moved = r.s.project().clone();
    assert_eq!(
        before.channels[0].sampler_edit,
        moved.channels[0].sampler_edit
    );
    assert_eq!(before.patterns, moved.patterns);
    assert!(Arc::ptr_eq(&r.s.sample(1).unwrap(), &pcm));
    r.compare();
    r.replace(-16384).unwrap();
    let replaced = r.s.project().clone();
    assert_eq!(replaced.patterns, before.patterns);
    r.step(true);
    assert_eq!(r.s.project(), &moved);
    assert!(Arc::ptr_eq(&r.s.sample(1).unwrap(), &pcm));
    r.compare();
    r.step(true);
    assert_eq!(r.s.project(), &before);
    assert!(Arc::ptr_eq(&r.s.sample(1).unwrap(), &original));
    r.compare();
    r.step(false);
    r.step(false);
    assert_eq!(r.s.project(), &replaced);
    r.compare();
}

#[test]
fn every_sampler_action_requires_retirement_room_even_with_queue_space() {
    // The old hard-cut message only needed command space. Fill the return
    // budget with no-op publications, leaving room for ordinary messages.
    let mut r = Rig::new(false);
    r.cut();
    r.apply(Change::Level(0.5));
    r.step(true);
    r.drain();
    let before = r.snapshot();
    {
        let mut c = r.c.lock().unwrap();
        let id = ChannelId(1);
        let instance = c.channel_instance(id).unwrap();
        let bank = c.state().channels[0]
            .instrument
            .sampler_revision()
            .unwrap()
            .clone();
        while c
            .publish_sampler(
                id,
                instance,
                grooviq_engine::SamplerChange::Edit,
                Some(bank.clone()),
                &[],
            )
            .is_ok()
        {}
        c.send(Command::SetTempo {
            bpm: r.s.project().bpm,
        })
        .unwrap();
    }
    let full = |e: SessionError| {
        assert!(
            matches!(e, SessionError::Engine(grooviq_engine::ControlError::Full)),
            "{e:?}"
        )
    };
    full(r.replace(8192).unwrap_err());
    let (file, pcm) = sound(8192);
    full(
        r.s.set_channel_sample(1, Path::new("relocated.wav"), file, pcm, Instant::now())
            .unwrap_err(),
    );
    for change in [Change::Original, Change::Level(0.25)] {
        let plan = r.plan(change);
        full(
            r.s.apply_sampler_edit(plan, SamplerDecision::Confirm, Instant::now())
                .unwrap_err(),
        );
    }
    for undo in [true, false] {
        let (g, v) = r.s.mixer_stamp();
        assert!(
            r.s.step_project_history(g, v, undo, Instant::now())
                .is_err()
        );
    }
    assert_eq!(r.snapshot(), before);
    r.drain();
    r.step(false);
    r.compare();
}

#[test]
fn first_edit_keeps_the_legacy_region_and_original_recovers_exact_marker_values() {
    for (a, b, region) in [
        (0.125, 0.75, 256..1536),
        (0.75, 0.125, 256..1536),
        (1., 1., 2047..2048),
    ] {
        let mut r = Rig::new(false);
        for (param, value) in [("start", a), ("end", b)] {
            r.s.apply(
                Edit::SetSamplerParam {
                    channel: 1,
                    param: param.into(),
                    value,
                },
                Instant::now(),
            )
            .unwrap();
        }
        let original = r.s.project().clone();
        r.apply(Change::Level(0.8));
        assert_eq!(
            r.s.project().channels[0].recipe().unwrap().map.trim_range(),
            region
        );
        r.apply(Change::Original);
        assert_eq!(r.s.project(), &original);
    }
}

#[test]
fn notes_added_during_decode_survive_plain_swaps_and_invalidate_edited_swaps() {
    for edited in [false, true] {
        let mut r = Rig::new(true);
        if edited {
            r.cut();
        }
        let stamp = r.stamp();
        let plan = r.s.plan_sampler_replacement(&stamp).unwrap();
        assert_eq!(plan.affected_notes(), if edited { 2 } else { 0 });
        r.s.apply(
            Edit::ToggleStep {
                channel: 1,
                step: 2,
            },
            Instant::now(),
        )
        .unwrap();
        let patterns = r.s.project().patterns.clone();
        assert_eq!(patterns[0].notes.len(), 2);
        let before = r.snapshot();
        let (file, pcm) = sound(-4096);
        if edited {
            let error =
                r.s.replace_sampler_sound(
                    plan,
                    SamplerDecision::Confirm,
                    Path::new("other.wav"),
                    file,
                    pcm,
                    Instant::now(),
                )
                .unwrap_err();
            assert_eq!(
                error.to_string(),
                "The notes changed. Review the change and apply it again."
            );
            assert_eq!(r.snapshot(), before);
        } else {
            r.s.set_channel_sample_checked(
                &stamp,
                Path::new("other.wav"),
                file,
                pcm.clone(),
                Instant::now(),
            )
            .unwrap();
            assert!(Arc::ptr_eq(&r.s.sample(1).unwrap(), &pcm));
            assert_eq!(r.s.project().patterns, patterns);
            for key in ["start", "end", "loop_start"] {
                assert!(!r.s.project().channels[0].sampler.contains_key(key));
            }
            r.compare();
            r.step(true);
            assert_eq!(r.s.project().patterns, patterns);
            assert_eq!(r.s.sample(1).unwrap().l[0], 0.25);
        }
    }
}

#[test]
fn level_edit_can_land_while_notes_arrive() {
    let mut r = Rig::new(false);
    r.cut();
    let plan = r.plan(Change::Level(0.5));
    r.s.apply(
        Edit::ToggleStep {
            channel: 1,
            step: 2,
        },
        Instant::now(),
    )
    .unwrap();
    let patterns = r.s.project().patterns.clone();
    r.s.apply_sampler_edit(plan, SamplerDecision::Apply, Instant::now())
        .unwrap();
    assert_eq!(r.s.project().patterns, patterns);
    assert_eq!(r.s.project().channels[0].recipe().unwrap().level, 0.5);
    r.step(true);
    assert_eq!(r.s.project().patterns, patterns);
}

#[test]
fn trim_counts_only_keys_that_become_silent_or_playable_in_slices_and_one() {
    for (mode, count) in [
        (Playback::Slices, 1),
        (Playback::One(0), 2),
        (Playback::One(1), 0),
    ] {
        let mut r = Rig::new(false);
        r.cut();
        r.apply(Change::Playback(mode));
        assert_eq!(r.plan(Change::Trim(32..1800)).affected_notes(), 0);
        let hide = Change::Trim(1024..2048);
        let plan = r.plan(hide.clone());
        assert_eq!(plan.affected_notes(), count);
        if count > 0 {
            let before = r.snapshot();
            assert!(
                r.s.apply_sampler_edit(plan, SamplerDecision::Apply, Instant::now())
                    .is_err()
            );
            assert_eq!(r.snapshot(), before);
        }
        r.apply(hide);
        assert_eq!(r.plan(Change::Trim(0..2048)).affected_notes(), count);
    }
}

#[test]
fn replacement_decision_is_checked_for_both_slices_and_one() {
    for mode in [Playback::Slices, Playback::One(1), Playback::Whole] {
        let mut r = Rig::new(false);
        r.cut();
        r.apply(Change::Playback(mode));
        let before = r.snapshot();
        for decision in [SamplerDecision::Discard, SamplerDecision::Apply] {
            let plan = r.s.plan_sampler_replacement(&r.stamp()).unwrap();
            assert_eq!(
                plan.affected_notes(),
                if mode == Playback::Whole { 0 } else { 2 }
            );
            let (file, pcm) = sound(-4096);
            let result = r.s.replace_sampler_sound(
                plan,
                decision,
                Path::new("next.wav"),
                file,
                pcm,
                Instant::now(),
            );
            if decision == SamplerDecision::Discard {
                result.unwrap();
                assert_eq!(r.snapshot(), before);
            } else if mode == Playback::Whole {
                result.unwrap();
                assert_eq!(r.s.sample(1).unwrap().l[0], -0.125);
            } else {
                assert!(result.is_err());
                assert_eq!(r.snapshot(), before);
                r.replace(-4096).unwrap();
                assert_eq!(r.s.sample(1).unwrap().l[0], -0.125);
            }
        }
        r.compare();
    }
}

#[test]
fn new_note_on_a_proposed_key_requires_a_fresh_recut() {
    use grooviq_project::notes::{NewNote, NotesEdit};
    let mut r = Rig::new(false);
    r.cut();
    let recut = || Change::Recut {
        starts: vec![0, 512, 1024],
        mode: None,
    };
    let plan = r.plan(recut());
    let key = plan.recipe().unwrap().map.slices()[1].key;
    assert_eq!(plan.affected_notes(), 0);
    r.s.edit_notes(
        NotesEdit {
            generation: r.s.generation(),
            pattern_id: 0,
            base_revision: r.s.notes_revision(),
            add: vec![NewNote {
                channel: 1,
                tick: 720,
                length: 240,
                key,
                velocity: 1.,
                slide: false,
            }],
            update: vec![],
            delete: vec![],
        },
        Instant::now(),
    )
    .unwrap();
    let before = r.snapshot();
    assert!(
        r.s.apply_sampler_edit(plan, SamplerDecision::Confirm, Instant::now())
            .is_err()
    );
    assert_eq!(r.snapshot(), before);
    assert_ne!(r.plan(recut()).recipe().unwrap().map.slices()[1].key, key);
}

#[test]
fn joining_away_a_played_slice_counts_its_notes_even_in_another_pattern() {
    let mut r = Rig::new(false);
    r.cut();
    let mut loaded = loaded(false);
    loaded.project.channels[0] = r.s.project().channels[0].clone();
    loaded.project.patterns[1].notes[0].key = 62;
    r.open(loaded);
    let join = r.plan(Change::Recut {
        starts: vec![0, 512],
        mode: None,
    });
    assert_eq!(join.affected_notes(), 1);
    assert_ne!(join.recipe().unwrap().map.slices()[1].key, 62);
    let whole = r.plan(Change::Recut {
        starts: vec![0],
        mode: Some(Playback::Slices),
    });
    assert_eq!(whole.recipe().unwrap().mode, Playback::Whole);
    assert_eq!(whole.affected_notes(), 2);
}

#[test]
fn invalid_slice_edits_and_identical_changes_leave_history_alone() {
    let mut r = Rig::new(false);
    for mode in [Playback::Slices, Playback::One(0)] {
        assert!(
            r.s.plan_sampler_edit(&r.stamp(), Change::Playback(mode))
                .is_err()
        );
    }
    r.cut();
    let before = r.snapshot();
    for settings in [
        vec![],
        vec![(0, SliceSettings::default()), (0, SliceSettings::default())],
    ] {
        assert!(
            r.s.plan_sampler_edit(&r.stamp(), Change::Settings(settings))
                .is_err()
        );
    }
    r.apply(Change::Level(1.));
    assert_eq!(r.snapshot(), before);
}

#[test]
fn replacing_the_project_takes_precedence_over_a_missing_channel() {
    let mut r = Rig::new(false);
    let stamp = r.stamp();
    r.s.new_project().unwrap();
    let (file, pcm) = sound(4096);
    assert!(matches!(
        r.s.set_channel_sample_checked(&stamp, Path::new("next.wav"), file, pcm, Instant::now()),
        Err(SessionError::ProjectReplaced)
    ));
}

#[test]
fn first_edit_rounds_fractional_markers_and_loops_the_exact_frame_tail() {
    // At the source rate, the ramp encodes each frame number in the output.
    for (rate, a, b, region, loop_start, period) in [
        (48000u32, 256.5, 264.625, 257..265, 0.5, 4),
        (44100, 111.75, 119.25, 112..119, 0.5, 4),
        (44100, 546.25, 542.75, 543..546, 0., 3),
        (48000, 609.75, 609.75, 610..611, 0.9, 1),
    ] {
        let mut source = loaded(false);
        let wav = Arc::make_mut(&mut source.samples.get_mut(&1).unwrap().bytes);
        wav[24..28].copy_from_slice(&rate.to_le_bytes());
        wav[28..32].copy_from_slice(&(rate * 2).to_le_bytes());
        for (i, sample) in wav[44..].as_chunks_mut::<2>().0.iter_mut().enumerate() {
            sample.copy_from_slice(&((i + 1) as i16).to_le_bytes());
        }
        let params = &mut source.project.channels[0].sampler;
        for (key, value) in [
            ("start", a / 2048.),
            ("end", b / 2048.),
            ("loop", 1.),
            ("loop_start", loop_start),
            ("gain", 0.),
        ] {
            params.insert(key.into(), value);
        }
        let mut r = Rig::new(false);
        r.open(source);
        r.apply(Change::Level(1.));
        assert_eq!(
            r.s.project().channels[0].recipe().unwrap().map.trim_range(),
            region
        );
        let pcm = render_offline_with(
            EngineConfig {
                sample_rate: rate as f32,
            },
            r.s.checked_export_state().unwrap(),
            &[(0, note())],
            64,
            64,
        );
        let expected = region
            .clone()
            .chain((region.end - period..region.end).cycle());
        assert_eq!(pcm.len(), 128);
        for (&pair, frame) in pcm.as_chunks::<2>().0.iter().zip(expected) {
            assert_eq!(
                pair,
                [(frame + 1) as f32 / 32768.; 2],
                "{rate} Hz, frame {frame}"
            );
        }
    }
}

#[test]
fn undo_of_a_missing_relink_keeps_the_markers_for_redo() {
    let mut source = loaded(true);
    source.samples.clear();
    let mut r = Rig::new(false);
    r.open(source);
    let (file, pcm) = sound(8192);
    r.s.set_channel_sample(1, Path::new("other/loop.wav"), file, pcm, Instant::now())
        .unwrap();
    let repaired = r.live();
    r.step(true);
    assert_eq!(r.live(), vec![0.; 4096]);
    assert_eq!(
        r.c.lock().unwrap().state().channels,
        r.s.export_state().unwrap().channels
    );
    r.step(false);
    assert_eq!(r.live(), repaired);
    r.compare();
}

#[test]
fn edit_history_charges_the_retained_slice_snapshots() {
    let cost = |cuts: u64| {
        let mut r = Rig::new(false);
        r.apply(Change::Recut {
            starts: (0..cuts).map(|i| i * 32).collect(),
            mode: None,
        });
        let before = r.s.history_usage().2;
        r.apply(Change::Level(0.75));
        r.s.history_usage().2 - before
    };
    let slice = std::mem::size_of::<grooviq_project::sampler_edit::Slice<SliceSettings>>();
    assert_eq!(cost(60) - cost(2), 2 * 58 * slice);
}

#[test]
fn discard_returns_the_current_view_even_after_the_project_changed() {
    let mut r = Rig::new(false);
    let edit = r.plan(Change::Level(0.5));
    let swap = r.s.plan_sampler_replacement(&r.stamp()).unwrap();
    r.open(loaded(true));
    let before = r.snapshot();
    let view =
        r.s.apply_sampler_edit(edit, SamplerDecision::Discard, Instant::now())
            .unwrap();
    assert_eq!(view, r.s.view());
    let (file, pcm) = sound(-4096);
    let view =
        r.s.replace_sampler_sound(
            swap,
            SamplerDecision::Discard,
            Path::new("other.wav"),
            file,
            pcm,
            Instant::now(),
        )
        .unwrap();
    assert_eq!(view, r.s.view());
    assert_eq!(r.snapshot(), before);
}

#[test]
fn muting_a_played_slice_needs_no_confirmation() {
    let mut r = Rig::new(false);
    r.cut();
    assert!(r.live().iter().any(|x| x.abs() > 0.01));
    let mute = r.plan(Change::Settings(vec![(
        0,
        SliceSettings {
            muted: true,
            ..Default::default()
        },
    )]));
    assert_eq!(mute.affected_notes(), 0);
    r.s.apply_sampler_edit(mute, SamplerDecision::Apply, Instant::now())
        .unwrap();
    assert!(r.live().iter().all(|&x| x == 0.));
}

#[test]
fn identical_keys_on_another_sampler_do_not_count_toward_the_edit() {
    let mut r = Rig::new(false);
    let mut song = loaded(false);
    let mut other = song.project.channels[0].clone();
    other.id = 5;
    song.project.channels.push(other);
    song.project.next_id = 6;
    song.samples.insert(5, sound(-4096).0);
    for pattern in &mut song.project.patterns {
        pattern.notes.push(Note {
            channel: 5,
            id: 2,
            ..pattern.notes[0]
        });
        pattern.next_note_id = 3;
    }
    r.open(song);
    let first = r.plan(Change::Recut {
        starts: vec![0, 1024],
        mode: None,
    });
    assert_eq!(first.affected_notes(), 2);
    r.s.apply_sampler_edit(first, SamplerDecision::Confirm, Instant::now())
        .unwrap();
    assert_eq!(r.plan(Change::Trim(1024..2048)).affected_notes(), 1);
    assert_eq!(
        r.s.plan_sampler_replacement(&r.stamp())
            .unwrap()
            .affected_notes(),
        2
    );
}

#[derive(Debug, Clone, Copy)]
enum SongEdit {
    Rename,
    Fader,
    SampleLevel,
    LaterClip,
    Remove,
    Shorten,
}

fn sustain_render(edit: SongEdit, reference: bool) -> Vec<f32> {
    use grooviq_project::{
        PlayMode,
        arrangement_edit::ArrangementEdit as A,
        mixer::{Assignment, Level, Mode, SourceKey, Track},
        mixer_edit::{IdRef, MixerEdit as M},
        notes::NotesEdit,
    };
    let mut scene = loaded(false);
    let project = &mut scene.project;
    project.bpm = 120.;
    project.play_mode = PlayMode::Song;
    project.channels.push(
        serde_json::from_str(r#"{"id":5,"name":"Pad","color":0,"instrument":"synth"}"#).unwrap(),
    );
    project.next_id = 6;
    let note = &mut project.patterns[0].notes[0];
    note.channel = 5;
    // At 25 frames/tick, this reference releases exactly at the edit boundary.
    note.length = if reference && matches!(edit, SongEdit::Remove | SongEdit::Shorten) {
        256
    } else {
        960
    };
    project.mixer.mode = Mode::Routed;
    project.mixer.tracks.push(Track {
        id: 1,
        name: "Pad".into(),
        output: Some(0),
        ..Track::master()
    });
    project.mixer.next_track_id = 2;
    project.mixer.sources.push(Assignment {
        source: SourceKey::Channel(5),
        destination: 1,
    });
    let mut r = Rig::new(false);
    r.open(scene);
    r.s.play().unwrap();
    let mut out = vec![0.; 2 * 32000];
    // At 6,592-frame intervals repeated tempo re-anchors can
    // round a release at frame 24,000 up to 24,001.
    let stride = if matches!(edit, SongEdit::Rename) {
        6592
    } else {
        6400
    };
    for (i, buf) in out.chunks_mut(2 * stride).enumerate() {
        let (g, rev) = r.s.mixer_stamp();
        let now = Instant::now();
        if reference && matches!(edit, SongEdit::Fader) && (1..=3).contains(&i) {
            // Install only the same gain ramp. No timeline or history publication.
            let mut p = r.s.project().clone();
            p.mixer.tracks[1].level = Level::Db(if i == 2 { 0. } else { -6. });
            let mix = grooviq_project::engine_state(&p, &Default::default())
                .unwrap()
                .mix;
            r.c.lock().unwrap().set_mix(mix).unwrap();
        } else if !reference && i == 1 {
            match edit {
                SongEdit::Rename | SongEdit::Fader => {
                    let track = IdRef::Id(1);
                    let op = if matches!(edit, SongEdit::Rename) {
                        M::RenameTrack {
                            track,
                            name: "Keys".into(),
                        }
                    } else {
                        M::SetFader {
                            track,
                            level: Level::Db(-6.),
                            pan: 0.,
                        }
                    };
                    assert!(r.s.edit_mixer(g, rev, vec![op], now).unwrap().changed);
                }
                SongEdit::SampleLevel => r.apply(Change::Level(0.5)),
                SongEdit::LaterClip | SongEdit::Remove => {
                    let op = if matches!(edit, SongEdit::LaterClip) {
                        A::Copy {
                            clip: 4,
                            track: 3,
                            start_tick: 26880,
                        }
                    } else {
                        A::DeleteClip { clip: 4 }
                    };
                    r.s.edit_arrangement(g, rev, vec![op], now).unwrap();
                }
                SongEdit::Shorten => {
                    let mut n = r.s.project().patterns[0].notes[0];
                    n.length = 480;
                    r.s.edit_notes(
                        NotesEdit {
                            generation: g,
                            pattern_id: 0,
                            base_revision: r.s.notes_revision(),
                            update: vec![n],
                            add: vec![],
                            delete: vec![],
                        },
                        now,
                    )
                    .unwrap();
                }
            }
        } else if !reference && matches!(i, 2 | 3) {
            assert!(r.s.history_head(i == 2).is_some());
            r.step(i == 2);
            assert!(r.s.history_head(i != 2).is_some());
        }
        r.p.process(buf, 2);
    }
    out
}

#[test]
fn song_edits_and_history_preserve_only_unchanged_sustains() {
    use SongEdit::*;
    for edit in [Rename, Fader, SampleLevel, LaterClip, Remove, Shorten] {
        let expected = sustain_render(edit, true);
        let actual = sustain_render(edit, false);
        assert!(expected[12800..16000].iter().any(|v| v.abs() > 0.001));
        let mismatch = actual
            .iter()
            .zip(&expected)
            .position(|(a, b)| a.to_bits() != b.to_bits());
        assert_eq!(mismatch, None, "{edit:?}");
    }
}

#[test]
fn a_background_first_cut_cannot_land_after_the_sound_changes() {
    for trim in [false, true] {
        let mut r = Rig::new(false);
        let input = r.s.sampler_plan_snapshot(&r.stamp()).unwrap();
        if trim {
            // The source digest still matches, so only the stamp catches this race.
            r.s.apply(
                Edit::SetSamplerParam {
                    channel: 1,
                    param: "start".into(),
                    value: 0.125,
                },
                Instant::now(),
            )
            .unwrap();
        } else {
            r.replace(3456).unwrap();
        }
        let before = r.stamp();
        let plan = input
            .plan(Change::Recut {
                starts: vec![0, 1024],
                mode: None,
            })
            .unwrap();
        assert!(
            r.s.apply_sampler_edit(plan, SamplerDecision::Confirm, Instant::now())
                .is_err()
        );
        assert_eq!(r.stamp(), before);
        assert!(r.s.project().channels[0].recipe().is_none());
    }
}
