use super::*;
use std::fs;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::time::Duration;

struct Fixture {
    _temp: tempfile::TempDir,
    storage: PathBuf,
    root: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let root = base.join("pack");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("kick.wav"), b"kick").unwrap();
        Self {
            _temp: temp,
            storage: base.join("private"),
            root,
        }
    }

    fn populated(&self) -> Library {
        let library = Library::start(&self.storage).unwrap();
        library.picked(Some(vec![self.root.clone()])).unwrap();
        idle(&library);
        library
    }
}

fn until(mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(8);
    while !done() {
        assert!(Instant::now() < deadline, "folder worker failed to settle");
        std::thread::sleep(Duration::from_millis(2));
    }
}

fn idle(library: &Library) {
    until(|| {
        let state = lock(&library.0.state);
        state.queue.is_empty()
            && state
                .folders
                .entries()
                .all(|(_, root)| state.workers.activity(root, Instant::now()) == Activity::Idle)
    });
}

// Pause a real worker between cache publication and scan, or during a
// serialized save, so the test chooses the ordering without racing the disk.
fn pause(
    event: Event,
) -> (
    impl Fn(u32, Event) + Send + Sync,
    Receiver<()>,
    SyncSender<()>,
) {
    let (arrive, waiting) = mpsc::sync_channel(1);
    let (resume, continued) = mpsc::sync_channel(1);
    let gate = Mutex::new(Some(continued));
    let hook = move |id, at| {
        if id == 1
            && at == event
            && let Some(gate) = lock(&gate).take()
        {
            arrive.send(()).unwrap();
            gate.recv_timeout(Duration::from_secs(8)).unwrap();
        }
    };
    (hook, waiting, resume)
}

#[test]
fn cancel_picker_and_failed_settings_write_do_not_change_live_selection() {
    let f = Fixture::new();
    let library = Library::start(&f.storage).unwrap();
    library.picked(None).unwrap();
    assert!(library.folders().is_empty());
    assert_eq!(
        library.picked(Some(vec![f.storage.clone()])),
        Err(Error::InvalidFolder)
    );
    assert_eq!(
        library.picked(Some(vec![f.root.parent().unwrap().into()])),
        Err(Error::InvalidFolder)
    );
    assert_eq!(
        library.picked(Some(vec![f.root.join("kick.wav")])),
        Err(Error::InvalidFolder)
    );
    fs::remove_dir_all(&f.storage).unwrap();
    assert_eq!(
        library.picked(Some(vec![f.root.clone()])),
        Err(Error::Storage)
    );
    assert!(library.folders().is_empty());
}

#[test]
fn cached_list_is_available_during_refresh_and_old_cursors_are_refused() {
    let f = Fixture::new();
    drop(f.populated());
    fs::write(f.root.join("bass.wav"), []).unwrap();
    let (hook, waiting, resume) = pause(Event::Scanning);
    let library = Library::init(&f.storage, Box::new(hook)).unwrap();
    waiting.recv_timeout(Duration::from_secs(8)).unwrap();
    let folder = &library.folders()[0];
    assert_eq!(folder.status, Status::Scanning);
    let page = library
        .search(folder.id, folder.revision, "", None, 0)
        .unwrap();
    assert_eq!(page.hits.len(), 1);
    assert_eq!(page.hits[0].name, "kick.wav");
    resume.send(()).unwrap();
    idle(&library);
    let fresh = &library.folders()[0];
    assert_eq!(fresh.status, Status::Ready);
    assert_eq!(fresh.indexed.sounds, 2);
    assert!(matches!(
        library.search(folder.id, page.revision, "", None, 0),
        Err(Error::StalePage)
    ));
}

#[test]
fn missing_drive_keeps_its_cache_until_removed() {
    let f = Fixture::new();
    drop(f.populated());
    let away = f.root.with_file_name("away");
    fs::rename(&f.root, &away).unwrap();
    let library = Library::start(&f.storage).unwrap();
    idle(&library);
    let folder = &library.folders()[0];
    assert_eq!(folder.status, Status::Missing);
    assert_eq!(folder.indexed.sounds, 1);
    library.remove(folder.id).unwrap();
    assert!(library.folders().is_empty());
    assert_eq!(fs::read_dir(f.storage.join("indexes")).unwrap().count(), 0);
    assert_eq!(fs::read(away.join("kick.wav")).unwrap(), b"kick");
    drop(library);
    assert!(Library::start(&f.storage).unwrap().folders().is_empty());
}

#[test]
fn remove_during_a_blocked_refresh_does_not_wait_or_publish_into_a_new_selection() {
    let f = Fixture::new();
    drop(f.populated());
    let (hook, waiting, resume) = pause(Event::Scanning);
    let library = Library::init(&f.storage, Box::new(hook)).unwrap();
    waiting.recv_timeout(Duration::from_secs(8)).unwrap();
    let second = f.root.with_file_name("second");
    fs::create_dir(&second).unwrap();
    library.picked(Some(vec![second])).unwrap();
    until(|| library.folders()[1].status == Status::Ready);
    library.remove(1).unwrap();
    assert!(matches!(
        library.search(1, 1, "", None, 0),
        Err(Error::UnknownFolder)
    ));
    fs::write(f.root.join("new.wav"), []).unwrap();
    library.picked(Some(vec![f.root.clone()])).unwrap();
    assert_eq!(library.folders()[1].status, Status::Queued);
    resume.send(()).unwrap();
    idle(&library);
    let fresh = &library.folders()[1];
    assert_eq!(fresh.id, 3);
    assert_eq!(fresh.revision, 1);
    assert_eq!(fresh.indexed.sounds, 2);
}

#[test]
fn cancel_preserves_the_published_cache_and_a_later_refresh_succeeds() {
    let f = Fixture::new();
    drop(f.populated());
    let (hook, waiting, resume) = pause(Event::Scanning);
    let library = Library::init(&f.storage, Box::new(hook)).unwrap();
    waiting.recv_timeout(Duration::from_secs(8)).unwrap();
    fs::write(f.root.join("new.wav"), []).unwrap();
    assert!(library.cancel(1).unwrap());
    assert!(!library.cancel(1).unwrap());
    assert_eq!(library.folders()[0].status, Status::Cancelled);
    assert_eq!(library.folders()[0].indexed.sounds, 1);
    library.refresh(1).unwrap();
    resume.send(()).unwrap();
    idle(&library);
    assert_eq!(library.folders()[0].revision, 2);
    assert_eq!(library.folders()[0].indexed.sounds, 2);
}

#[test]
fn saves_finish_in_acceptance_order_and_an_older_save_cannot_restore_a_removed_cache() {
    for remove in [false, true] {
        let f = Fixture::new();
        let (hook, waiting, resume) = pause(Event::Saving);
        let library = Library::init(&f.storage, Box::new(hook)).unwrap();
        library.picked(Some(vec![f.root.clone()])).unwrap();
        waiting.recv_timeout(Duration::from_secs(8)).unwrap();
        fs::write(f.root.join("new.wav"), []).unwrap();
        library.refresh(1).unwrap();
        assert_eq!(library.folders()[0].status, Status::Queued);
        if remove {
            std::thread::scope(|scope| {
                let removing = scope.spawn(|| library.remove(1));
                until(|| library.folders().is_empty());
                resume.send(()).unwrap();
                removing.join().unwrap().unwrap();
            });
            assert_eq!(fs::read_dir(f.storage.join("indexes")).unwrap().count(), 0);
        } else {
            resume.send(()).unwrap();
            idle(&library);
            assert_eq!(library.folders()[0].revision, 2);
            let (cached, source) = Index::new(&f.root)
                .unwrap()
                .load_or_scan(&f.storage.join("indexes"), &Cancel::default(), |_| {})
                .unwrap();
            assert_eq!(source, Source::Cache);
            assert_eq!(cached.accept().unwrap().progress().sounds, 2);
        }
    }
}

#[cfg(unix)]
#[test]
fn canonical_paths_deduplicate_picker_aliases_and_restore_native_names() {
    use std::os::unix::fs::symlink;
    let f = Fixture::new();
    let alias = f.root.with_file_name("alias");
    symlink(&f.root, &alias).unwrap();
    let library = Library::start(&f.storage).unwrap();
    library.picked(Some(vec![alias, f.root.clone()])).unwrap();
    idle(&library);
    assert_eq!(library.folders().len(), 1);
    assert_eq!(library.folders()[0].name, "pack");
    assert_eq!(library.0.storage.load().unwrap().root(1).unwrap(), f.root);
}

#[test]
fn more_folders_than_workers_are_drained_and_searchable() {
    let f = Fixture::new();
    let roots: Vec<_> = (0..8)
        .map(|id| {
            let root = f.root.with_file_name(format!("pack-{id}"));
            fs::create_dir(&root).unwrap();
            fs::write(root.join("kick.wav"), []).unwrap();
            root
        })
        .collect();
    let library = Library::start(&f.storage).unwrap();
    library.picked(Some(roots)).unwrap();
    idle(&library);
    let folders = library.folders();
    assert_eq!(folders.len(), 8);
    for folder in folders {
        assert_eq!(folder.status, Status::Ready);
        let page = library
            .search(folder.id, folder.revision, "kick", Some(Category::Drums), 0)
            .unwrap();
        assert_eq!(page.hits.len(), 1);
        assert!(page.next.is_none());
    }
}

#[cfg(unix)]
#[test]
fn a_redirected_private_directory_cannot_create_files_inside_a_pack() {
    let f = Fixture::new();
    std::os::unix::fs::symlink(&f.root, &f.storage).unwrap();
    assert!(matches!(Library::start(&f.storage), Err(Error::Storage)));
    assert!(!f.root.join("indexes").exists());
}
