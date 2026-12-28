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
    let mut handle = index.open(id).unwrap();
    assert!(handle.write_all(b"changed").is_err());
    // Holds even on Windows, where incompatible sharing modes can block moves.
    let moved = f.folder.join("moved.wav");
    fs::rename(f.folder.join("Loops/Kick_02.WaV"), &moved).unwrap();
    assert_eq!(fs::read(moved).unwrap(), b"original");
    assert!(index.open(id).is_err());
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
        assert_eq!(a.relative, b.relative);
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
    assert_eq!(index.progress().first_limit, Some(Limit::Depth));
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
    let f = Fixture::new();
    let mut index = f.empty();
    for n in 0..MAX_SOUNDS {
        index
            .push(PathBuf::from("Drums").join(format!("Kick {n:05}.wav")))
            .unwrap();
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
    let last = index.search("99999", Some(Category::Drums), 0).unwrap();
    let search = now.elapsed();
    assert_eq!(last.hits[0].id, index.entries[MAX_SOUNDS - 1].id);
    let now = Instant::now();
    assert!(index.search("missing", None, 0).unwrap().hits.is_empty());
    eprintln!(
        "100k cache + first page {startup:?}, last match {search:?}, miss {:?}",
        now.elapsed()
    );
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
        cached.open(hit.id).unwrap().read_to_end(&mut read).unwrap();
    }
    read.sort_unstable();
    assert_eq!(read, [0x80, 0x81]);
}
