//! Offline native open, save and whole-process peak resident memory for the generated M3 Song.

use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use grooviq_engine::{self as engine, EngineConfig, PlaybackMode};
use grooviq_golden::song;
use grooviq_project::{
    self as project, PlayMode,
    session::{Edit, Session},
};

const RUNS: usize = 5;
const OPEN_TARGET: Duration = Duration::from_secs(1);
const RSS_TARGET_BYTES: u64 = 500_000_000;
const CHILD_ARG: &str = "--open-child";

fn open_child(path: &Path) {
    let (controller, _processor) = engine::engine(EngineConfig {
        sample_rate: 48_000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(controller)));

    // Keep this sequence aligned with the native work in the desktop project_open command.
    let start = Instant::now();
    let budget = session.media_budget();
    let loaded = project::file::load_for_open(path, &budget).expect("load generated Song archive");
    let decoded = project::decode_samples_budgeted_checked(loaded.loaded(), &budget)
        .expect("decode generated Song samples within the media budget");
    let opened = session
        .open(path, loaded, decoded)
        .expect("open Song in Session");
    let elapsed = start.elapsed();

    assert!(opened.warnings.is_empty(), "{:?}", opened.warnings);
    assert!(!opened.view.dirty, "expected a clean reopen");
    let project = session.project();
    assert_eq!(opened.view.name, project.name);
    assert_eq!(project.play_mode, PlayMode::Song);
    let tracks = project.arrangement.tracks.len();
    let clips = project.arrangement.clips.len();
    assert_eq!((tracks, clips), (3, 224));
    let state = session.checked_export_state().expect("read compiled Song");
    assert_eq!(state.playback_mode, PlaybackMode::Song);
    assert_eq!(state.song.end_tick, song::END_TICK);
    assert_eq!(state.song.end_frame, song::FRAMES as u64);
    // Three Playlist assets and the sampler channel that shares the 48 kHz asset.
    let sources = [(20, 22_050), (21, 44_100), (22, 48_000), (4, 48_000)];
    for (id, rate) in sources {
        let sample = session
            .sample(id)
            .unwrap_or_else(|| panic!("missing decoded source {id}"));
        assert_eq!(sample.rate, rate as f32, "source {id}");
        assert_eq!(
            (sample.l.len(), sample.r.len()),
            (rate, rate),
            "source {id}"
        );
        assert!(sample.l[0] < 0.0 && sample.r[0] > 0.0, "source {id}");
    }

    println!("{}", elapsed.as_nanos());
    println!(
        "Verified clean Song, 0 warnings, {tracks} tracks, {clips} clips, {} end tick, {} frames, {} decoded source references",
        state.song.end_tick,
        state.song.end_frame,
        sources.len(),
    );
}

// Separate from the RSS children so the open-only high-water mark stays comparable.
fn measure_saves(path: &Path) {
    // Compare two disk reads. The session also carries transient pattern revisions.
    let mut expected = project::load(path).unwrap();
    expected.project.bpm = 121.0;
    let mut times = [Duration::ZERO; RUNS];
    for (i, time) in times.iter_mut().enumerate() {
        let dir = tempfile::tempdir().unwrap();
        let copy = dir.path().join(path.file_name().unwrap());
        fs::copy(path, &copy).unwrap();
        let mut session = song::open(&copy);
        let view = session
            .apply(Edit::SetTempo { bpm: 121.0 }, Instant::now())
            .unwrap();
        assert!(view.dirty);
        let backups = dir.path().join("backups");
        let start = Instant::now();
        let saved = session
            .save(None, &backups)
            .expect("overwrite the edited Song");
        *time = start.elapsed();
        assert_eq!(saved, copy);
        let reopened = project::load(&saved).unwrap();
        assert!(reopened.warnings.is_empty());
        assert_eq!(reopened.project, expected.project);
        assert!(!session.view().dirty);
        assert!(
            reopened.samples == expected.samples,
            "saved sample bytes differ"
        );
        println!("Run {}: {:.3} ms save", i + 1, time.as_secs_f64() * 1000.0);
    }
    times.sort_unstable();
    println!(
        "Save median {:.3} ms, worst {:.3} ms (Session::save including backup, fresh destination copy per edit)",
        times[RUNS / 2].as_secs_f64() * 1000.0,
        times[RUNS - 1].as_secs_f64() * 1000.0
    );
}

fn peak_rss_bytes(stderr: &str) -> Option<u64> {
    // macOS /usr/bin/time -l prints ru_maxrss in bytes, alongside a separate footprint metric.
    let mut values = stderr.lines().filter_map(|line| {
        let (value, label) = line.trim().split_once(char::is_whitespace)?;
        (label.trim() == "maximum resident set size").then_some(value)
    });
    let bytes = values.next()?.parse().ok()?;
    (bytes > 0 && values.next().is_none()).then_some(bytes)
}

fn host_value(program: &str, args: &[&str]) -> String {
    let output = Command::new(program).args(args).output().unwrap();
    assert!(
        output.status.success(),
        "{program} failed: {:?}",
        output.status
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn main() {
    if !cfg!(target_os = "macos") {
        eprintln!("Song open and peak RSS report unavailable: requires macOS /usr/bin/time -l");
        return;
    }
    if cfg!(debug_assertions) {
        eprintln!("Song open and peak RSS report requires an optimized bench build");
        return;
    }
    let mut args = env::args_os().skip(1);
    if args.next().is_some_and(|arg| arg == CHILD_ARG) {
        open_child(&PathBuf::from(
            args.next().expect("missing generated Song path"),
        ));
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let path = {
        let (fixture, files) = song::fixture();
        let path = dir.path().join(format!("{}.grooviq", fixture.name));
        project::save(&fixture, &files, &path).expect("save generated Song archive");
        path
    };
    let executable = env::current_exe().unwrap();
    let cpu = host_value("/usr/sbin/sysctl", &["-n", "machdep.cpu.brand_string"]);
    let os = host_value("/usr/bin/sw_vers", &["-productVersion"]);
    let build = host_value("/usr/bin/sw_vers", &["-buildVersion"]);
    println!("M3 native Song open and process memory (advisory)");
    println!("Host: {cpu}, macOS {os} ({build}), {}", env::consts::ARCH);
    let archive = fs::read(&path).expect("read generated Song archive for fingerprint");
    println!(
        "Archive: {} ({} bytes, SHA-256 {})",
        path.file_name().unwrap().to_string_lossy(),
        archive.len(),
        song::storage::hash(&archive)
    );
    drop(archive);
    println!("{RUNS} fresh optimized children, 48 kHz offline engine, filesystem warm after save");
    println!("Open time: media budget, load_for_open, checked sample decode and Session::open");
    println!("Open time excludes fixture save, startup, post-open checks and desktop shell work");
    println!(
        "Peak RSS: macOS /usr/bin/time -l maximum resident set size, in bytes, for each entire child, including samples and post-open checks"
    );

    let mut times = [Duration::ZERO; RUNS];
    let mut peaks = [0; RUNS];
    for (i, time) in times.iter_mut().enumerate() {
        let output = Command::new("/usr/bin/time")
            .arg("-l")
            .arg(&executable)
            .arg(CHILD_ARG)
            .arg(&path)
            .env("LC_ALL", "C")
            .output()
            .expect("run native open child under macOS time");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "open child failed:\n{stderr}");
        let rss = peak_rss_bytes(&stderr).unwrap_or_else(|| panic!("invalid peak RSS:\n{stderr}"));
        let stdout = String::from_utf8(output.stdout).unwrap();
        let (nanos, receipt) = stdout.split_once('\n').expect("missing open receipt");
        let nanos: u64 = nanos.parse().expect("invalid open time in nanoseconds");
        assert!(nanos > 0, "zero open time");
        *time = Duration::from_nanos(nanos);
        peaks[i] = rss;
        println!(
            "Run {}: {:.3} ms open, {rss} bytes peak RSS",
            i + 1,
            time.as_secs_f64() * 1000.0
        );
        if i == 0 {
            println!("{}", receipt.trim());
        }
    }
    times.sort_unstable();
    let median = times[RUNS / 2];
    let worst = times[RUNS - 1];
    println!(
        "Open median {:.3} ms, worst {:.3} ms",
        median.as_secs_f64() * 1000.0,
        worst.as_secs_f64() * 1000.0
    );
    peaks.sort_unstable();
    let worst_rss = peaks[RUNS - 1];
    println!("Median peak RSS: {} bytes", peaks[RUNS / 2]);
    println!("Worst peak RSS: {worst_rss} bytes");
    println!("All opens under 1 s: {}", worst < OPEN_TARGET);
    println!(
        "Whole-process peak RSS under {RSS_TARGET_BYTES} bytes: {}",
        worst_rss < RSS_TARGET_BYTES
    );
    if worst_rss >= RSS_TARGET_BYTES {
        println!(
            "Whole-process RSS at or above the target is inconclusive about core memory excluding samples."
        );
    }
    measure_saves(&path);
}
