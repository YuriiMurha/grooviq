use super::*;
use std::fs;
use std::io::{Read, Write};
use std::time::{Duration, Instant};

struct Fixture {
    _temp: tempfile::TempDir,
    folder: PathBuf,
    storage: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let folder = base.join("sounds");
        let storage = base.join("cache");
        fs::create_dir(&folder).unwrap();
        fs::create_dir(&storage).unwrap();
        Self {
            _temp: temp,
            folder,
            storage,
        }
    }

    fn empty(&self) -> Index {
        Index::new(&self.folder).unwrap()
    }

    fn scan(&self) -> Index {
        self.empty()
            .scan(&Cancel::default(), |_| {})
            .unwrap()
            .accept()
            .unwrap()
    }

    fn load(&self, source: Source) -> Index {
        let (index, actual) = self
            .empty()
            .load_or_scan(&self.storage, &Cancel::default(), |_| {})
            .unwrap();
        assert_eq!(actual, source);
        index.accept().unwrap()
    }
}

fn first(index: &Index) -> SoundId {
    index.search("", None, 0).unwrap().hits[0].id
}

#[test]
fn filters_only_sounds_and_opens_read_only_by_id() {
    let f = Fixture::new();
    for dir in ["Loops", ".hidden", "kit.APP", "data.bundle", "session.band"] {
        fs::create_dir(f.folder.join(dir)).unwrap();
        fs::write(f.folder.join(dir).join("Kick_02.WaV"), b"original").unwrap();
    }
    fs::write(f.folder.join(".kick.wav"), []).unwrap();
    fs::write(f.folder.join("other.txt"), []).unwrap();
    let index = f.scan();
    assert_eq!(index.progress().sounds, 1);
    let id = first(&index);
    for category in [Category::Drums, Category::Loops] {
        assert_eq!(
            index.search("KICK", Some(category), 0).unwrap().hits[0].id,
            id
        );
    }
    assert!(
        index
            .search("", Some(Category::Effects), 0)
            .unwrap()
            .hits
            .is_empty()
    );
    assert!(index.open(SoundId([0; 16])).is_err());
    let opened = index.open_named(id).unwrap();
    assert_eq!(opened.name, "Kick_02.WaV");
    let mut handle = opened.file;
    assert!(handle.write_all(b"changed").is_err());
    // Holds even on Windows, where incompatible sharing modes can block moves.
    let moved = f.folder.join("moved.wav");
    fs::rename(f.folder.join("Loops/Kick_02.WaV"), &moved).unwrap();
    assert_eq!(fs::read(&moved).unwrap(), b"original");
    assert!(index.open_named(id).is_err());
    let original = f.folder.join("Loops/Kick_02.WaV");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&moved, &original).unwrap();
        assert!(index.open_named(id).is_err());
        fs::remove_file(&original).unwrap();
    }
    fs::write(original, b"replacement").unwrap();
    let mut bytes = vec![];
    handle.read_to_end(&mut bytes).unwrap();
    assert_eq!(bytes, b"original");
    bytes.clear();
    index
        .open_named(id)
        .unwrap()
        .file
        .read_to_end(&mut bytes)
        .unwrap();
    assert_eq!(bytes, b"replacement");
}

#[test]
fn stable_native_identity_is_separate_from_search_and_display() {
    let f = Fixture::new();
    let mut index = f.empty();
    for name in ["Bass.WAV", "bass.wav"] {
        index.push(name.into()).unwrap();
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        for bytes in [b"\x80.wav", b"\x81.wav"] {
            index
                .push(PathBuf::from(std::ffi::OsStr::from_bytes(bytes)))
                .unwrap();
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStringExt;
        for unit in [0xd800, 0xd801] {
            let mut name = std::ffi::OsString::from_wide(&[unit]);
            name.push(".wav");
            index.push(name.into()).unwrap();
        }
    }
    index.progress.visited = index.entries.len();
    index.save(&f.storage).unwrap();
    let loaded = f.load(Source::Cache);
    assert_eq!(loaded.search("BASS", None, 0).unwrap().hits.len(), 2);
    assert_ne!(loaded.entries[0].id, loaded.entries[1].id);
    assert_ne!(loaded.entries[2].id, loaded.entries[3].id);
    for (a, b) in index.entries.iter().zip(&loaded.entries) {
        assert_eq!(a.id, b.id);
        assert_eq!(a.path(&index.text), b.path(&loaded.text));
        let (_, name) = loaded.resolve(b.id).unwrap();
        assert_eq!(name, a.path(&index.text).file_name().unwrap());
    }
}

#[test]
fn restart_while_unplugged_keeps_cache_and_identity() {
    let f = Fixture::new();
    fs::write(f.folder.join("vox.ogg"), b"example").unwrap();
    let old = f.load(Source::Scan);
    old.save(&f.storage).unwrap();
    let parked = f.storage.join("parked");
    fs::rename(&f.folder, &parked).unwrap();
    let cached = f.load(Source::Cache);
    assert_eq!(first(&cached), first(&old));
    assert!(cached.open(first(&cached)).is_err());
    assert!(matches!(
        cached.scan(&Cancel::default(), |_| {}),
        Err(ScanError::NotThere)
    ));
    fs::rename(parked, &f.folder).unwrap();
    assert_eq!(first(&f.scan()), first(&cached));
    let mut bytes = vec![];
    cached
        .open(first(&old))
        .unwrap()
        .read_to_end(&mut bytes)
        .unwrap();
    assert_eq!(bytes, b"example");
}

#[test]
fn cancel_during_work_or_final_notification_cannot_replace_the_old_list() {
    let f = Fixture::new();
    fs::write(f.folder.join("first.wav"), []).unwrap();
    let index = f.scan();
    index.save(&f.storage).unwrap();
    for n in 0..300 {
        fs::write(f.folder.join(format!("{n}.wav")), []).unwrap();
    }
    for threshold in [128, 300] {
        let cancel = Cancel::default();
        let mut stopped = None;
        let result = index.scan(&cancel, |progress| {
            if progress.visited >= threshold {
                stopped = Some(Instant::now());
                cancel.cancel();
            }
        });
        let elapsed = stopped.unwrap().elapsed();
        assert!(matches!(result, Err(ScanError::Cancelled)));
        assert!(elapsed < Duration::from_millis(50));
        eprintln!("local cancellation {elapsed:?}");
        assert_eq!(index.progress().sounds, 1);
        let cached = f.load(Source::Cache);
        assert_eq!(cached.progress(), index.progress());
        assert_eq!(first(&cached), first(&index));
    }
}

#[cfg(unix)]
#[test]
fn skips_links_and_refuses_substitution_of_file_directory_or_root() {
    use std::os::unix::fs::symlink;
    let f = Fixture::new();
    let dir = f.folder.join("drums");
    let file = dir.join("hit.wav");
    let foreign = f.storage.join("hit.wav");
    fs::create_dir(&dir).unwrap();
    fs::write(&file, b"inside").unwrap();
    fs::write(&foreign, b"outside").unwrap();
    symlink(&f.folder, dir.join("loop")).unwrap();
    symlink(&f.storage, f.folder.join("outside")).unwrap();
    symlink(&foreign, f.folder.join("other.wav")).unwrap();
    let index = f.scan();
    assert_eq!(index.progress().sounds, 1);
    let id = first(&index);
    fs::remove_file(&file).unwrap();
    symlink(&foreign, &file).unwrap();
    assert!(index.open(id).is_err());
    fs::remove_dir_all(&dir).unwrap();
    symlink(&f.storage, &dir).unwrap();
    assert!(index.open(id).is_err());
    fs::remove_dir_all(&f.folder).unwrap();
    fs::create_dir(f.storage.join("drums")).unwrap();
    fs::write(f.storage.join("drums/hit.wav"), []).unwrap();
    symlink(&f.storage, &f.folder).unwrap();
    assert!(index.open(id).is_err());
    assert!(index.scan(&Cancel::default(), |_| {}).is_err());
}

#[cfg(unix)]
#[test]
fn denied_folder_does_not_hide_its_sibling() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new();
    let denied = f.folder.join("denied");
    fs::create_dir(&denied).unwrap();
    fs::write(denied.join("hidden.wav"), []).unwrap();
    fs::write(f.folder.join("visible.wav"), []).unwrap();
    fs::set_permissions(&denied, fs::Permissions::from_mode(0o000)).unwrap();
    let restricted = fs::read_dir(&denied).is_err();
    let index = f.scan();
    fs::set_permissions(&denied, fs::Permissions::from_mode(0o700)).unwrap();
    if restricted {
        assert_eq!(index.progress().unreadable, 1);
        assert_eq!(index.progress().sounds, 1);
    } else {
        // A privileged test account may bypass the mode bits.
        assert_eq!(index.progress().sounds, 2);
    }
}

#[test]
fn bounds_depth_storage_and_query() {
    let f = Fixture::new();
    let mut dir = f.folder.clone();
    for _ in 0..=MAX_DEPTH {
        dir.push("d");
        fs::create_dir(&dir).unwrap();
    }
    fs::write(dir.join("deep.wav"), []).unwrap();
    let mut index = f.scan();
    assert!(index.progress().limits.contains(Limit::Depth));
    assert_eq!(index.progress().sounds, 0);
    index.text_bytes = MAX_TEXT_BYTES - 1;
    assert_eq!(index.push("x.wav".into()), Err(Limit::Memory));
    assert!(
        index
            .search(&"q".repeat(MAX_QUERY_BYTES + 1), None, 0)
            .is_err()
    );
    assert!(index.search("", None, usize::MAX).is_err());
}

#[test]
fn generated_catalogue() {
    for length in [100, 190] {
        let f = Fixture::new();
        let mut index = f.empty();
        for n in 0..MAX_SOUNDS {
            let pack = if n % 8 == 0 { "Café" } else { "Studio" };
            let mut path = PathBuf::from(format!("{pack} Sessions {:03}", n % 120))
                .join("Drums")
                .join("One Shots")
                .join("Acoustic Kicks");
            let name = format!("Kick {n:05} Long Room Take.wav");
            let pad = length - path.as_os_str().len() - name.len() - 2;
            path.push(format!("Volume {:0pad$}", n % 10, pad = pad - 7));
            path.push(name);
            assert_eq!(path.as_os_str().len(), length);
            index.push(path).unwrap();
        }
        index.progress.visited = MAX_SOUNDS;
        assert_eq!(index.push("overflow.wav".into()), Err(Limit::Sounds));
        index.save(&f.storage).unwrap();
        drop(index);
        let now = Instant::now();
        let index = f.load(Source::Cache);
        let page = index.search("", None, 0).unwrap();
        let startup = now.elapsed();
        assert_eq!(page.hits.len(), MAX_PAGE);
        assert_eq!(page.next, Some(MAX_PAGE));
        let next = index.search("", None, page.next.unwrap()).unwrap();
        assert_eq!(next.hits[0].id, index.entries[MAX_PAGE].id);
        let now = Instant::now();
        let last = index
            .search("99999 long", Some(Category::Drums), 0)
            .unwrap();
        let search = now.elapsed();
        assert_eq!(last.hits[0].id, index.entries[MAX_SOUNDS - 1].id);
        let now = Instant::now();
        assert!(index.search("missing", None, 0).unwrap().hits.is_empty());
        let miss = now.elapsed();
        let heap = index.entries.capacity() * size_of::<Entry>()
            + index.text.capacity()
            + index
                .entries
                .iter()
                .map(|e| match &e.relative {
                    Relative::Text(_) => 0,
                    Relative::Native(path) => path.capacity(),
                })
                .sum::<usize>();
        eprintln!(
            "100k {length} bytes cache+page {startup:?}, last {search:?}, miss {miss:?}, retained {heap} bytes"
        );
    }
}

#[cfg(windows)]
#[test]
fn junction_cannot_redirect_a_scan_or_an_open() {
    let f = Fixture::new();
    let dir = f.folder.join("drums");
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("hit.wav"), []).unwrap();
    let index = f.scan();
    fs::remove_dir_all(&dir).unwrap();
    fs::write(f.storage.join("hit.wav"), []).unwrap();
    // Junctions, unlike symlinks, do not require developer mode.
    let output = std::process::Command::new("cmd")
        .args(["/d", "/c", "mklink", "/J", "drums", "..\\cache"])
        .current_dir(&f.folder)
        .output()
        .unwrap();
    assert!(output.status.success());
    assert_eq!(f.scan().progress().sounds, 0);
    assert!(index.open(first(&index)).is_err());
    fs::remove_dir(dir).unwrap();
}

#[test]
fn cancel_wins_while_a_finished_result_waits_for_the_owner() {
    let f = Fixture::new();
    let cancel = Cancel::default();
    let worker = cancel.clone();
    let pending = f.empty().scan(&worker, |_| {}).unwrap();
    assert!(cancel.cancel());
    assert!(matches!(pending.accept(), Err(ScanError::Cancelled)));
    let next = Cancel::default();
    f.empty().scan(&next, |_| {}).unwrap().accept().unwrap();
    assert!(!next.cancel());
}

#[test]
fn disconnect_before_finish_is_not_a_successful_empty_scan() {
    let f = Fixture::new();
    let result = f.empty().scan(&Cancel::default(), |_| {
        fs::rename(&f.folder, f.storage.join("away")).unwrap();
    });
    assert!(matches!(result, Err(ScanError::NotThere)));
}

#[test]
fn long_component_survives_scan_cache_and_open() {
    let f = Fixture::new();
    let name = format!("{}.flac", "x".repeat(240));
    fs::write(f.folder.join(&name), b"data").unwrap();
    f.scan().save(&f.storage).unwrap();
    let cached = f.load(Source::Cache);
    assert_eq!(cached.search("", None, 0).unwrap().hits[0].name, name);
    assert_eq!(
        cached
            .open(first(&cached))
            .unwrap()
            .metadata()
            .unwrap()
            .len(),
        4
    );
}

#[cfg(target_os = "linux")]
#[test]
fn two_files_with_the_same_lossy_name_open_their_own_bytes() {
    use std::os::unix::ffi::OsStrExt;
    let f = Fixture::new();
    for b in [0x80, 0x81] {
        let name = [b, b'.', b'w', b'a', b'v'];
        fs::write(f.folder.join(std::ffi::OsStr::from_bytes(&name)), [b]).unwrap();
    }
    f.scan().save(&f.storage).unwrap();
    let cached = f.load(Source::Cache);
    let page = cached.search("", None, 0).unwrap();
    assert_eq!(page.hits[0].name, page.hits[1].name);
    let mut read = Vec::new();
    for hit in page.hits {
        let opened = cached.open_named(hit.id).unwrap();
        opened.file.take(1).read_to_end(&mut read).unwrap();
        assert_eq!(
            opened.name.as_bytes(),
            &[*read.last().unwrap(), b'.', b'w', b'a', b'v']
        );
    }
    read.sort_unstable();
    assert_eq!(read, [0x80, 0x81]);
}

#[test]
fn scans_in_natural_order_with_relative_folder_hints() {
    let f = Fixture::new();
    let pack = f.folder.join("Drum and Bass Pack");
    for folder in ["Set 9", "Set 2"] {
        let dir = pack.join(folder);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("Kick 02.wav"), []).unwrap();
    }
    fs::write(pack.join("kick 10.wav"), []).unwrap();
    fs::write(pack.join("KICK 1.wav"), []).unwrap();
    fs::write(pack.join("other.wav"), []).unwrap();
    let index = Index::new(&pack)
        .unwrap()
        .scan(&Cancel::default(), |_| {})
        .unwrap()
        .accept()
        .unwrap();
    assert!(
        index
            .search("", Some(Category::Bass), 0)
            .unwrap()
            .hits
            .is_empty()
    );
    let page = index.search("", Some(Category::Drums), 0).unwrap();
    let hints: Vec<_> = page
        .hits
        .iter()
        .map(|h| (h.name.as_ref(), h.folder.as_ref()))
        .collect();
    assert_eq!(
        hints,
        [
            ("KICK 1.wav", ""),
            ("Kick 02.wav", "Set 2"),
            ("Kick 02.wav", "Set 9"),
            ("kick 10.wav", "")
        ]
    );
}

#[test]
fn words_across_folders_and_decomposed_unicode_survive_restart() {
    let f = Fixture::new();
    let mut list = f.empty();
    list.push(PathBuf::from("Cafe\u{301}").join("Long 808.wav"))
        .unwrap();
    list.progress.visited = 1;
    list.save(&f.storage).unwrap();
    for index in [&list, &f.load(Source::Cache)] {
        for query in ["808 LONG", "café/long", "808  café", "long\tCAFE\u{301}"] {
            assert_eq!(index.search(query, None, 0).unwrap().hits.len(), 1);
        }
        assert!(index.search("808 short", None, 0).unwrap().hits.is_empty());
        assert!(index.search("long zz", None, 0).unwrap().hits.is_empty());
    }
}

#[test]
fn limit_set_keeps_earlier_warnings_and_survives_restart() {
    let f = Fixture::new();
    for i in 0..20 {
        fs::write(f.folder.join(format!("long-file-name-{i}.wav")), []).unwrap();
    }
    let limited = f
        .empty()
        .scan_bounded::<10, 8>(&Cancel::default(), |_| {})
        .unwrap()
        .accept()
        .unwrap();
    assert_eq!(limited.progress().visited, 10);
    assert_eq!(limited.progress().sounds, 0);
    assert_eq!(
        limited.progress().limits.iter().collect::<Vec<_>>(),
        [Limit::Visits, Limit::Path]
    );
    limited.save(&f.storage).unwrap();
    assert_eq!(f.load(Source::Cache).progress(), limited.progress());
}

#[test]
fn another_thread_can_cancel_an_in_progress_walk() {
    use std::sync::mpsc::sync_channel;
    let f = Fixture::new();
    for n in 0..256 {
        fs::write(f.folder.join(format!("hat{n}.wav")), []).unwrap();
    }
    let job = f.empty();
    let cancel = Cancel::default();
    let token = cancel.clone();
    let (progress, waiting) = sync_channel(0);
    let (resume, paused) = sync_channel(0);
    let worker = std::thread::spawn(move || {
        job.scan(&token, |p| {
            if p.visited == 128 {
                progress.send(p).unwrap();
                paused.recv().unwrap();
            } else {
                panic!("unexpected progress after cancellation")
            }
        })
    });
    assert!(waiting.recv().unwrap().sounds > 0);
    assert!(cancel.cancel());
    resume.send(()).unwrap();
    assert!(matches!(worker.join().unwrap(), Err(ScanError::Cancelled)));
}

#[cfg(unix)]
#[test]
fn a_pipe_swapped_for_a_sound_is_refused_without_waiting_for_a_writer() {
    let f = Fixture::new();
    let path = f.folder.join("a.wav");
    fs::write(&path, []).unwrap();
    let index = f.scan();
    fs::remove_file(&path).unwrap();
    assert!(
        std::process::Command::new("mkfifo")
            .arg(&path)
            .status()
            .unwrap()
            .success()
    );
    let (sent, received) = std::sync::mpsc::channel();
    std::thread::spawn(move || sent.send(index.open(first(&index)).is_err()).unwrap());
    assert_eq!(received.recv_timeout(Duration::from_secs(3)), Ok(true));
    assert_eq!(f.scan().progress().sounds, 0);
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn hidden_attribute_excludes_a_previous_hit_from_scan_and_open() {
    let f = Fixture::new();
    let file = f.folder.join("test.wav");
    fs::write(&file, []).unwrap();
    let index = f.scan();
    #[cfg(windows)]
    let args = ["attrib", "+h"];
    #[cfg(target_os = "macos")]
    let args = ["chflags", "hidden"];
    assert!(
        std::process::Command::new(args[0])
            .arg(args[1])
            .arg("test.wav")
            .current_dir(&f.folder)
            .status()
            .unwrap()
            .success()
    );
    assert!(index.open(first(&index)).is_err());
    assert_eq!(f.scan().progress().sounds, 0);
}

#[test]
fn an_empty_drive_is_a_successful_scan() {
    assert_eq!(Fixture::new().scan().progress().sounds, 0);
}

#[test]
fn parent_components_are_not_native_roots() {
    #[cfg(unix)]
    let path = Path::new("/a/../b");
    #[cfg(windows)]
    let path = Path::new(r"C:\a\..\b");
    assert!(path.is_absolute());
    assert!(Index::new(path).is_err());
}

#[cfg(windows)]
#[test]
fn offline_sound_stays_listed_and_returns_the_cloud_error() {
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_OFFLINE;

    let f = Fixture::new();
    fs::write(f.folder.join("cloud.wav"), b"local fixture").unwrap();
    let index = f.scan();
    let id = first(&index);
    let set = |flag| {
        let result = std::process::Command::new("attrib")
            .args([flag, "cloud.wav"])
            .current_dir(&f.folder)
            .output()
            .unwrap();
        assert!(result.status.success());
    };
    set("+o");
    let parent = platform::root(&f.folder).unwrap();
    let attrs = platform::listed_attributes(&parent, "cloud.wav".as_ref()).unwrap();
    assert_ne!(attrs & FILE_ATTRIBUTE_OFFLINE, 0);
    assert_eq!(first(&f.scan()), id);
    assert!(matches!(index.open(id), Err(OpenError::OnlineOnly)));
    set("-o");
    assert!(index.open(id).is_ok());
}

#[cfg(windows)]
#[test]
fn filter_compressed_sound_opens_as_original_bytes() {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::{WOF_PROVIDER_FILE, WofIsExternalFile};
    let f = Fixture::new();
    let path = f.folder.join("compressed.wav");
    let bytes: Vec<u8> = (0..256 * 1024).map(|i| (i % 251) as u8).collect();
    fs::write(&path, &bytes).unwrap();
    let result = std::process::Command::new("compact")
        .args(["/c", "/exe:xpress4k", "compressed.wav"])
        .current_dir(&f.folder)
        .output()
        .unwrap();
    assert!(result.status.success());
    // WOF can hide its reparse tag from ordinary metadata. Verify the
    // actual backing provider before comparing the bytes through the index.
    let wide: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let (mut external, mut provider) = (0, 0);
    // SAFETY: the terminated path and both outputs live through the call.
    let status = unsafe {
        WofIsExternalFile(
            wide.as_ptr(),
            &mut external,
            &mut provider,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    assert_eq!(status, 0);
    assert_ne!(external, 0);
    assert_eq!(provider, WOF_PROVIDER_FILE);
    let parent = platform::root(&f.folder).unwrap();
    let name = std::ffi::OsStr::new("compressed.wav");
    let raw = platform::child(&parent, name, false).unwrap();
    // WOF can mask the tag even on the raw handle. Exercise the guarded
    // reopen directly as well as the path chosen by the index.
    eprintln!(
        "XPRESS4K raw flags {:#x}",
        raw.metadata().unwrap().file_attributes()
    );
    let index = f.scan();
    for mut file in [
        index.open(first(&index)).unwrap(),
        platform::reopen_filtered(&parent, name, &raw).unwrap(),
    ] {
        let mut actual = Vec::new();
        file.read_to_end(&mut actual).unwrap();
        assert_eq!(actual.len(), bytes.len());
        assert!(actual == bytes);
    }
}

#[test]
fn startup_comparison_includes_native_names_and_scan_warnings() {
    let f = Fixture::new();
    fs::write(f.folder.join("a.wav"), []).unwrap();
    let mut previous = f.scan();
    let next = previous.scan(&Cancel::default(), |_| {}).unwrap();
    assert!(next.matches(&previous));
    previous.progress.unreadable += 1;
    assert!(!next.matches(&previous));
    previous.progress.unreadable -= 1;
    previous.progress.limits.insert(Limit::Visits);
    assert!(!next.matches(&previous));
    previous.progress.limits = Limits::default();
    fs::rename(f.folder.join("a.wav"), f.folder.join("b.wav")).unwrap();
    assert!(
        !previous
            .scan(&Cancel::default(), |_| {})
            .unwrap()
            .matches(&previous)
    );
}

#[test]
fn only_absent_roots_count_as_missing() {
    use io::ErrorKind::{InvalidData, NotADirectory, NotFound, PermissionDenied};
    for kind in [NotFound, NotADirectory] {
        assert!(matches!(root_error(kind.into()), OpenError::MissingRoot));
    }
    for kind in [PermissionDenied, InvalidData] {
        assert!(matches!(root_error(kind.into()), OpenError::Io(e) if e.kind()==kind));
    }
}

#[test]
fn saved_classifier_and_native_spelling_each_affect_startup_equality() {
    let f = Fixture::new();
    fs::write(f.folder.join("kick.wav"), []).unwrap();
    let pending = f.empty().scan(&Cancel::default(), |_| {}).unwrap();
    for field in ["category", "key", "path"] {
        let mut old = f.scan();
        let entry = &mut old.entries[0];
        match field {
            "category" => entry.categories ^= 1,
            "key" => old.text.replace_range(entry.key.clone(), "old!.wav"),
            // Preserve the ID and search key to isolate the native path comparison.
            _ => entry.relative = Relative::Native("Kick.wav".into()),
        }
        old.save(&f.storage).unwrap();
        assert!(!pending.matches(&f.load(Source::Cache)), "{field}");
    }
}

#[test]
fn losing_access_during_the_root_recheck_is_not_a_missing_drive() {
    let f = Fixture::new();
    let file = f.folder.join("kick.wav");
    fs::write(&file, []).unwrap();
    let index = f.scan();
    fs::remove_file(file).unwrap();
    let mut first_open = true;
    let result = index.open_with(first(&index), |path| {
        if std::mem::take(&mut first_open) {
            platform::root(path)
        } else {
            Err(io::ErrorKind::PermissionDenied.into())
        }
    });
    assert!(
        matches!(result, Err(OpenError::Io(error)) if error.kind() == io::ErrorKind::PermissionDenied)
    );
}

#[test]
fn starter_manifest_filters_stale_entries_and_preserves_normal_ids() {
    let f = Fixture::new();
    let pack = f.folder.join("starter-sounds");
    assert!(Index::starter(&f.folder).unwrap().is_none());
    fs::create_dir_all(pack.join("Drums")).unwrap();
    fs::write(pack.join("Drums/Kick.wav"), b"kick").unwrap();
    fs::write(pack.join("stale.wav"), b"old").unwrap();
    let manifest = pack.join("manifest.txt");
    for bad in [
        "",
        "Grooviq starter sounds v2\n1\nDrums/Kick.wav",
        "Grooviq starter sounds v1\n1\n",
        "Grooviq starter sounds v1\n0\nDrums/Kick.wav",
        "Grooviq starter sounds v1\n1\nDrums/Kick.wav\nDrums/Kick.wav",
        "Grooviq starter sounds v1\n1\n../Kick.wav",
        "Grooviq starter sounds v1\n1\nmissing.wav",
    ] {
        fs::write(&manifest, bad).unwrap();
        assert!(Index::starter(&f.folder).is_err(), "{bad}");
    }
    // Zero-pad a valid revision so the extra newline is the only difference.
    let header = "Grooviq starter sounds v1\n";
    let tail = "42\nDrums/Kick.wav";
    let padding = "0".repeat(65_536 - header.len() - tail.len());
    let limit = format!("{header}{padding}{tail}");
    fs::write(&manifest, &limit).unwrap();
    assert_eq!(Index::starter(&f.folder).unwrap().unwrap().0, 42);
    fs::write(&manifest, format!("{limit}\n")).unwrap();
    assert!(Index::starter(&f.folder).is_err());
    fs::write(&manifest, "Grooviq starter sounds v1\n42\nDrums/Kick.wav\n").unwrap();
    let (version, index) = Index::starter(&f.folder).unwrap().unwrap();
    assert_eq!(version, 42);
    assert_eq!(index.progress().sounds, 1);
    let all = Index::new(&pack)
        .unwrap()
        .scan(&Cancel::default(), |_| {})
        .unwrap()
        .accept()
        .unwrap();
    let id = index.search("kick", Some(Category::Drums), 0).unwrap().hits[0].id;
    assert_eq!(all.search("kick", None, 0).unwrap().hits[0].id, id);
    assert!(!index.contains(all.search("stale", None, 0).unwrap().hits[0].id));
    let mut bytes = Vec::new();
    index.open(id).unwrap().read_to_end(&mut bytes).unwrap();
    assert_eq!(bytes, b"kick");
}

#[cfg(unix)]
#[test]
fn starter_never_follows_the_pack_manifest_folder_or_file_through_a_link() {
    use std::os::unix::fs::symlink;
    let f = Fixture::new();
    let pack = f.folder.join("starter-sounds");
    let other = f.folder.join("outside");
    fs::create_dir_all(other.join("Drums")).unwrap();
    let manifest = "Grooviq starter sounds v1\n42\nDrums/Kick.wav\n";
    fs::write(other.join("manifest.txt"), manifest).unwrap();
    fs::write(other.join("Drums/Kick.wav"), b"outside").unwrap();
    symlink(&other, &pack).unwrap();
    assert!(Index::starter(&f.folder).is_err());
    fs::remove_file(&pack).unwrap();
    fs::create_dir(&pack).unwrap();
    symlink(other.join("manifest.txt"), pack.join("manifest.txt")).unwrap();
    fs::create_dir(pack.join("Drums")).unwrap();
    let kick = pack.join("Drums/Kick.wav");
    fs::write(&kick, b"inside").unwrap();
    assert!(Index::starter(&f.folder).is_err());
    fs::remove_file(pack.join("manifest.txt")).unwrap();
    fs::write(pack.join("manifest.txt"), manifest).unwrap();
    let (_, index) = Index::starter(&f.folder).unwrap().unwrap();
    let id = index.search("kick", None, 0).unwrap().hits[0].id;
    fs::remove_file(&kick).unwrap();
    symlink(other.join("Drums/Kick.wav"), &kick).unwrap();
    assert!(index.open(id).is_err());
    assert!(Index::starter(&f.folder).is_err());
    fs::remove_file(&kick).unwrap();
    fs::remove_dir(pack.join("Drums")).unwrap();
    symlink(other.join("Drums"), pack.join("Drums")).unwrap();
    assert!(index.open(id).is_err());
    assert!(Index::starter(&f.folder).is_err());
}
