use super::*;
use grooviq_sound_index::Source;
use std::fs;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::time::Duration;

fn start(private: &Path) -> Library {
    Library::start_private(Some(private))
}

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
        let library = start(&self.storage);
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
        !state.restoring
            && state.queue.is_empty()
            && Arc::strong_count(&library.0) == 1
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
    let library = start(&f.storage);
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
    fs::create_dir(f.storage.join(storage::NAME)).unwrap();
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
    // An appended row leaves all zipped pairs equal.
    fs::write(f.root.join("snare.wav"), []).unwrap();
    let (hook, waiting, resume) = pause(Event::Scanning);
    let library = Library::init(Some(&f.storage), Box::new(hook));
    waiting.recv_timeout(Duration::from_secs(8)).unwrap();
    let folder = &library.folders()[0];
    assert!(matches!(
        folder.status,
        Status::Scanning | Status::NotAnswering
    ));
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
    let library = start(&f.storage);
    idle(&library);
    let folder = &library.folders()[0];
    assert_eq!(folder.status, Status::Missing);
    assert_eq!(folder.indexed.sounds, 1);
    library.remove(folder.id).unwrap();
    assert!(library.folders().is_empty());
    assert_eq!(fs::read_dir(f.storage.join("indexes")).unwrap().count(), 0);
    assert_eq!(fs::read(away.join("kick.wav")).unwrap(), b"kick");
    drop(library);
    assert!(start(&f.storage).folders().is_empty());
}

#[test]
fn remove_during_a_blocked_refresh_does_not_wait_or_publish_into_a_new_selection() {
    let f = Fixture::new();
    drop(f.populated());
    let (hook, waiting, resume) = pause(Event::Scanning);
    let library = Library::init(Some(&f.storage), Box::new(hook));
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
    let library = Library::init(Some(&f.storage), Box::new(hook));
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
        let library = Library::init(Some(&f.storage), Box::new(hook));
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
    let library = start(&f.storage);
    library.picked(Some(vec![alias, f.root.clone()])).unwrap();
    idle(&library);
    assert_eq!(library.folders().len(), 1);
    assert_eq!(library.folders()[0].name, "pack");
    assert_eq!(
        library
            .0
            .storage
            .as_ref()
            .unwrap()
            .load()
            .unwrap()
            .root(1)
            .unwrap(),
        f.root
    );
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
    let library = start(&f.storage);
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
    assert_eq!(start(&f.storage).notice(), Some(Error::Storage));
    assert!(!f.root.join("indexes").exists());
}

#[test]
fn unavailable_private_directory_starts_empty_and_refuses_changes() {
    let f = Fixture::new();
    fs::write(&f.storage, []).unwrap();
    let library = start(&f.storage);
    assert_eq!(library.notice(), Some(Error::Storage));
    assert!(library.folders().is_empty());
    assert_eq!(
        library.picked(Some(vec![f.root.clone()])),
        Err(Error::Storage)
    );
    assert_eq!(library.remove(1), Err(Error::Storage));
}

#[test]
fn damaged_settings_and_caches_survive_until_a_real_choice() {
    let f = Fixture::new();
    drop(f.populated());
    let path = f.storage.join(storage::NAME);
    fs::write(&path, b"{bad").unwrap();
    let library = start(&f.storage);
    assert!(library.folders().is_empty());
    assert_eq!(library.notice(), Some(Error::DamagedSettings));
    assert_eq!(fs::read_dir(f.storage.join("indexes")).unwrap().count(), 1);
    library.picked(None).unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"{bad");
    library.picked(Some(vec![f.root.clone()])).unwrap();
    idle(&library);
    assert_eq!(library.notice(), None);
    assert_eq!(backups(&f.storage), [b"{bad".to_vec()]);
    drop(library);
    let restored = start(&f.storage);
    idle(&restored);
    assert_eq!(restored.folders()[0].indexed.sounds, 1);
}

#[test]
fn second_instance_can_search_and_refresh_but_cannot_edit_or_sweep() {
    let f = Fixture::new();
    let writer = f.populated();
    let cache = f.storage.join("indexes");
    let orphan = cache.join(format!("{}.gqsi", "a".repeat(64)));
    fs::write(&orphan, []).unwrap();
    let reader = start(&f.storage);
    idle(&reader);
    assert_eq!(reader.notice(), Some(Error::OtherInstance));
    assert!(orphan.exists());
    assert_eq!(reader.remove(1), Err(Error::OtherInstance));
    assert_eq!(
        reader.picked(Some(vec![f.root.clone()])),
        Err(Error::OtherInstance)
    );
    writer.remove(1).unwrap();
    reader.refresh(1).unwrap();
    idle(&reader);
    let folder = &reader.folders()[0];
    assert_eq!(
        reader
            .search(1, folder.revision, "kick", None, 0)
            .unwrap()
            .hits
            .len(),
        1
    );
    assert_eq!(fs::read_dir(&cache).unwrap().count(), 1);
    drop(writer);
    let next = start(&f.storage);
    assert_eq!(next.notice(), None);
    assert!(next.folders().is_empty());
    assert!(!orphan.exists());
}

#[test]
fn every_cache_is_visible_before_the_first_four_drives_answer() {
    use std::sync::Condvar;
    let f = Fixture::new();
    let roots: Vec<_> = (0..8)
        .map(|id| {
            let root = f.root.with_file_name(format!("set{id}"));
            fs::create_dir(&root).unwrap();
            fs::write(root.join("kick.wav"), []).unwrap();
            root
        })
        .collect();
    let first = start(&f.storage);
    first.picked(Some(roots)).unwrap();
    idle(&first);
    drop(first);
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let block = Arc::clone(&gate);
    let restored = Library::init(
        Some(&f.storage),
        Box::new(move |id, event| {
            if event == Event::Scanning && id <= 4 {
                let _guard = block
                    .1
                    .wait_timeout_while(lock(&block.0), Duration::from_secs(15), |open| !*open)
                    .unwrap();
            }
        }),
    );
    until(|| restored.folders().iter().all(|f| f.indexed.sounds == 1));
    until(|| {
        let folders = restored.folders();
        folders[..4]
            .iter()
            .all(|f| f.status == Status::NotAnswering)
            && folders[4..]
                .iter()
                .all(|f| f.status == Status::Ready && f.revision == 1)
    });
    *lock(&gate.0) = true;
    gate.1.notify_all();
    idle(&restored);
}

#[test]
fn a_remove_that_wins_the_writer_lock_cannot_be_undone_by_a_late_save() {
    let f = Fixture::new();
    let (hook, waiting, resume) = pause(Event::Accepted);
    let library = Library::init(Some(&f.storage), Box::new(hook));
    library.picked(Some(vec![f.root.clone()])).unwrap();
    waiting.recv_timeout(Duration::from_secs(8)).unwrap();
    library.remove(1).unwrap();
    resume.send(()).unwrap();
    idle(&library);
    assert_eq!(fs::read_dir(f.storage.join("indexes")).unwrap().count(), 0);
}

#[test]
fn failed_remove_does_not_change_the_live_list() {
    let f = Fixture::new();
    let library = f.populated();
    let target = f.storage.join(storage::NAME);
    fs::remove_file(&target).unwrap();
    fs::create_dir(target).unwrap();
    assert_eq!(library.remove(1), Err(Error::Storage));
    assert_eq!(library.folders()[0].indexed.sounds, 1);
    assert_eq!(fs::read_dir(f.storage.join("indexes")).unwrap().count(), 1);
}

#[test]
fn cancelled_workers_late_error_does_not_replace_a_queued_refresh() {
    let f = Fixture::new();
    let (hook, waiting, resume) = pause(Event::Scanning);
    let (settled, completed, finish) = pause(Event::Settled);
    let library = Library::init(
        Some(&f.storage),
        Box::new(move |id, event| {
            hook(id, event);
            settled(id, event);
        }),
    );
    library.picked(Some(vec![f.root.clone()])).unwrap();
    waiting.recv_timeout(Duration::from_secs(8)).unwrap();
    library.cancel(1).unwrap();
    library.refresh(1).unwrap();
    assert_eq!(library.folders()[0].status, Status::Queued);
    resume.send(()).unwrap();
    completed.recv_timeout(Duration::from_secs(8)).unwrap();
    assert_eq!(library.folders()[0].status, Status::Queued);
    finish.send(()).unwrap();
    idle(&library);
    let folder = &library.folders()[0];
    assert_eq!(folder.status, Status::Ready);
    assert_eq!(folder.revision, 1);
}

#[test]
fn worker_panic_releases_the_lease_and_allows_refresh() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let f = Fixture::new();
    let first = AtomicBool::new(true);
    let library = Library::init(
        Some(&f.storage),
        Box::new(move |_, event| {
            if event == Event::Scanning && first.swap(false, Ordering::Relaxed) {
                panic!("simulated scan panic");
            }
        }),
    );
    library.picked(Some(vec![f.root.clone()])).unwrap();
    idle(&library);
    assert_eq!(library.folders()[0].status, Status::WorkerFailed);
    library.refresh(1).unwrap();
    idle(&library);
    assert_eq!(library.folders()[0].status, Status::Ready);
}

#[test]
fn display_names_cannot_reorder_text_but_search_and_identity_keep_originals() {
    let f = Fixture::new();
    let name = "ab\u{202e}cd.wav";
    fs::write(f.root.join(name), []).unwrap();
    let library = f.populated();
    let folder = &library.folders()[0];
    let results = library
        .search(folder.id, folder.revision, name, None, 0)
        .unwrap();
    assert_eq!(results.hits.len(), 1);
    assert!(!results.hits[0].name.contains('\u{202e}'));
    assert!(!display("x\ny\t").contains(['\n', '\t']));
    let state = lock(&library.0.state);
    assert!(state.lists[&1].index.open(results.hits[0].id).is_ok());
}

#[cfg(windows)]
#[test]
fn drive_and_share_labels_omit_native_device_paths() {
    assert_eq!(label(Path::new(r"\\?\D:\")), "D:");
    assert_eq!(label(Path::new(r"\\?\UNC\server\share\")), "share");
}

fn backups(storage: &Path) -> Vec<Vec<u8>> {
    let mut copies: Vec<_> = fs::read_dir(storage)
        .unwrap()
        .map(Result::unwrap)
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("folders-v1.damaged-")
        })
        .map(|e| fs::read(e.path()).unwrap())
        .collect();
    copies.sort();
    copies
}

#[test]
fn repairs_preserve_each_backup_and_tolerate_a_deleted_settings_file() {
    let f = Fixture::new();
    fs::create_dir_all(f.storage.join("folders-v1.damaged.json")).unwrap();
    let path = f.storage.join(storage::NAME);
    for damaged in ["first", "second", "deleted"] {
        fs::write(&path, damaged).unwrap();
        let library = start(&f.storage);
        assert_eq!(library.notice(), Some(Error::DamagedSettings));
        if damaged == "deleted" {
            fs::remove_file(&path).unwrap();
        }
        library.picked(Some(vec![f.root.clone()])).unwrap();
        idle(&library);
        assert_eq!(library.notice(), None);
        assert!(path.is_file());
    }
    assert_eq!(backups(&f.storage), [b"first".to_vec(), b"second".to_vec()]);
}

#[test]
fn loader_panic_releases_the_scan_queue() {
    let f = Fixture::new();
    drop(f.populated());
    fs::write(f.root.join("new.wav"), []).unwrap();
    let library = Library::init(
        Some(&f.storage),
        Box::new(|_, event| {
            if event == Event::Restoring {
                panic!("simulated loader failure");
            }
        }),
    );
    idle(&library);
    let folder = &library.folders()[0];
    assert_eq!(folder.status, Status::Ready);
    assert_eq!(folder.indexed.sounds, 2);
}

#[test]
fn late_cache_cannot_replace_an_active_or_published_scan() {
    for active in [true, false] {
        let f = Fixture::new();
        drop(f.populated());
        fs::write(f.root.join("new.wav"), []).unwrap();
        let (load, loaded, publish) = pause(Event::Restoring);
        let (restored, finished) = mpsc::channel();
        let (scan, started, finish) = pause(Event::Scanning);
        let library = Library::init(
            Some(&f.storage),
            Box::new(move |id, event| {
                load(id, event);
                if event == Event::Restored {
                    restored.send(()).unwrap();
                }
                if active {
                    scan(id, event);
                }
            }),
        );
        loaded.recv_timeout(Duration::from_secs(8)).unwrap();
        let extra = f.root.with_file_name("extra");
        fs::create_dir(&extra).unwrap();
        library.picked(Some(vec![extra])).unwrap();
        assert!(library.folders().iter().all(|f| f.status == Status::Queued));

        // Exercise the publication guard independently of the scheduler's
        // normal restore barrier by allowing the real scan to run first.
        lock(&library.0.state).restoring = false;
        library.0.pump();
        if active {
            started.recv_timeout(Duration::from_secs(8)).unwrap();
        } else {
            until(|| library.folders()[0].revision == 1);
        }
        publish.send(()).unwrap();
        finished.recv_timeout(Duration::from_secs(8)).unwrap();
        if active {
            assert_eq!(library.folders()[0].revision, 0);
            finish.send(()).unwrap();
        }
        idle(&library);
        let folder = &library.folders()[0];
        assert_eq!(folder.revision, 1);
        assert_eq!(folder.indexed.sounds, 2);
    }
}

#[test]
fn returning_drive_waits_for_a_permit_and_reports_queued() {
    // A readable drive calls admit at its first report. A missing one
    // reaches it only when the error is ready for publication.
    for missing in [false, true] {
        let f = Fixture::new();
        let library = f.populated();
        if missing {
            fs::rename(&f.root, f.root.with_file_name("away")).unwrap();
        }
        let now = Instant::now();
        let mut state = lock(&library.0.state);
        let stale = state
            .workers
            .start(&f.root, now - workers::SILENT_AFTER)
            .unwrap();
        let list = state.lists.get_mut(&1).unwrap();
        let token = Cancel::default();
        list.token = Some(token.clone());
        list.status = Status::Scanning;
        // Keep these four leases fresh regardless of test-host scheduling delays.
        let mut fresh: Vec<_> = (0..4)
            .map(|id| {
                state
                    .workers
                    .start(
                        &f.root.with_file_name(format!("busy-{id}")),
                        now + Duration::from_secs(60),
                    )
                    .unwrap()
            })
            .collect();
        drop(state);
        assert_eq!(library.folders()[0].status, Status::NotAnswering);
        let (sent, done) = mpsc::channel();
        std::thread::scope(|scope| {
            let shared = &library.0;
            let root = f.root.clone();
            scope.spawn(move || {
                let job = Job {
                    owner: Arc::downgrade(shared),
                    worker: Some(stale),
                    id: 1,
                };
                job.run(token, root);
                sent.send(()).unwrap();
            });
            until(|| {
                assert_eq!(done.try_recv(), Err(mpsc::TryRecvError::Empty));
                library.folders()[0].status == Status::Queued
            });
            {
                let _state = lock(&library.0.state);
                fresh.pop();
                shared.capacity.notify_all();
            }
            done.recv_timeout(Duration::from_secs(8)).unwrap();
        });
        assert_eq!(
            library.folders()[0].status,
            if missing {
                Status::Missing
            } else {
                Status::Ready
            }
        );
    }
}

#[cfg(not(windows))] // The mock dialog needs Common Controls v6.
#[test]
fn library_folders_round_trip_restores_generated_grants_without_exposing_paths() {
    use crate::library_cmds::{self, LibraryState};
    use crate::library_place_cmds::{PlacementReply, PlacementState};
    use serde_json::{Value, json};
    use tauri::Manager;
    use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder, mock_context, noop_assets};
    let f = Fixture::new();
    drop(f.populated());
    use crate::library_media::{Media, tests::FakeOutput};
    let output = Arc::new(FakeOutput::default());
    let budget = grooviq_engine::media_budget::MediaBudget::default();
    let media = Media::new(budget.clone(), output.clone());
    let pack = f.root.clone();
    let chosen = f.root.with_file_name("other");
    fs::create_dir(&chosen).unwrap();
    fs::write(chosen.join("kick.wav"), generated_wav()).unwrap();
    let (arrive, entered) = mpsc::sync_channel(1);
    let (resume, wait) = mpsc::channel();
    let gate = Mutex::new(wait);
    let (controller, _processor) = grooviq_engine::engine(grooviq_engine::EngineConfig {
        sample_rate: 48000.0,
    });
    let session = grooviq_project::session::Session::new(Arc::new(Mutex::new(controller)));
    let app = mock_builder()
        .manage(crate::library_place_cmds::PlacementState::new(Arc::new(
            Mutex::new(session),
        )))
        .manage(picker::TestPicker(Box::new(move || {
            arrive.try_send(()).unwrap();
            lock(&gate).recv_timeout(Duration::from_secs(8)).unwrap();
            Some(vec![pack.clone(), chosen.clone()])
        })))
        .manage(LibraryState::new(Some(f.storage.clone()), media, None))
        .invoke_handler(tauri::generate_handler![
            library_cmds::library_folders,
            library_cmds::library_choose,
            library_cmds::library_describe,
            library_cmds::library_preview,
            library_cmds::library_stop,
            library_cmds::library_search,
            library_cmds::library_contains,
            library_cmds::library_refresh,
            library_cmds::library_cancel,
            library_cmds::library_remove,
            crate::library_place_cmds::library_prepare_placement,
            crate::library_place_cmds::library_clear_placement,
        ])
        .build(mock_context(noop_assets()))
        .unwrap();
    let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let invoke = |cmd: &str, body: Value| {
        get_ipc_response(
            &window,
            tauri::webview::InvokeRequest {
                cmd: cmd.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.into(),
            },
        )
        .map(|body| body.deserialize::<Value>().unwrap())
    };
    let snapshot = || invoke("library_folders", json!({})).unwrap();
    until(|| {
        let response = snapshot();
        let folders = response["folders"].as_array().unwrap();
        assert_eq!(folders.len(), 1);
        assert!(response["notice"].is_null());
        let folder = &folders[0];
        assert_eq!(folder["name"], "pack");
        assert!(
            !response
                .to_string()
                .contains(f._temp.path().file_name().unwrap().to_str().unwrap())
        );
        folder["status"] == "ready"
    });
    let folder = &snapshot()["folders"][0];
    assert_eq!(folder["sounds"], 1);
    let revision = folder["revision"].as_str().unwrap();
    assert!(revision.parse::<u64>().unwrap() > 0);
    let root = &folder["id"];
    let mut query =
        json!({"root":root,"revision":revision,"text":"kick","category":"Drums","start":0});
    let page = invoke("library_search", query.clone()).unwrap();
    let hit = &page["hits"][0];
    assert_eq!(hit["name"], "kick.wav");
    assert_eq!(hit["folder"], "");
    assert_eq!(hit["id"].as_str().unwrap().len(), 32);
    let sound = json!({"root":root, "revision":revision, "id":hit["id"]});
    assert_eq!(invoke("library_contains", sound.clone()), Ok(json!(true)));
    for bad in [
        "../kick.wav",
        "/pack/kick.wav",
        "0123456789ABCDEF0123456789ABCDEF",
    ] {
        assert_eq!(
            invoke(
                "library_contains",
                json!({"root":root,"revision":revision,"id":bad})
            ),
            Err(json!("invalidId"))
        );
    }
    query["category"] = json!("invalid");
    assert_eq!(invoke("library_search", query), Err(json!("invalidQuery")));
    assert_eq!(
        invoke("library_cancel", json!({"root":root})),
        Ok(json!(false))
    );
    let preview = |ticket: &str| {
        let mut args = sound.clone();
        args["ticket"] = json!(ticket);
        invoke("library_preview", args)
    };
    let describe = || invoke("library_describe", sound.clone());
    assert_eq!(describe().unwrap()["kind"], "unreadable");
    let away = f.root.with_file_name("away");
    fs::rename(&f.root, &away).unwrap();
    assert_eq!(describe(), Err(json!("missing")));
    assert_eq!(preview("1"), Err(json!("missing")));
    assert!(!output.active());
    fs::rename(&away, &f.root).unwrap();
    fs::write(f.root.join("kick.wav"), generated_wav()).unwrap();
    let mut request = sound.clone();
    request["generation"] = json!(0);
    request["destination"] = json!({"kind":"append"});
    let prepare = || invoke("library_prepare_placement", json!({"request":request}));
    let ticket = prepare().unwrap();
    assert!(ticket.as_u64().unwrap() > 0);
    assert_eq!(prepare(), Err(json!({"kind":"library","reason":"busy"})));
    invoke("library_clear_placement", json!({"ticket":ticket})).unwrap();
    prepare().unwrap();
    invoke("library_clear_placement", json!({})).unwrap();
    let detail = describe().unwrap();
    assert_eq!(budget.high_water(), 0);
    assert_eq!(detail["kind"], "audio");
    assert_eq!(detail["peaks"].as_array().unwrap().len(), 128);
    assert_eq!(detail["peaks"][0], 0.5);
    assert!(detail["seconds"].as_f64().unwrap() > 0.0);
    invoke("library_stop", json!({"ticket":"2"})).unwrap();
    assert_eq!(preview("2"), Err(json!("superseded")));
    std::thread::scope(|scope| {
        let first = scope.spawn(|| preview("3"));
        until(|| output.played() == 1);
        let second = scope.spawn(|| preview("4"));
        until(|| output.played() == 2);
        first.join().unwrap().unwrap();
        invoke("library_stop", json!({"ticket":"3"})).unwrap();
        assert!(output.active());
        invoke("library_stop", json!({"ticket":"4"})).unwrap();
        second.join().unwrap().unwrap();
        assert!(!output.active());
        let third = scope.spawn(|| preview("5"));
        until(|| output.played() == 3);
        output.complete();
        third.join().unwrap().unwrap();
    });
    use std::sync::atomic::Ordering::SeqCst;
    output.offline.store(true, SeqCst);
    assert_eq!(preview("6"), Err(json!("noDevice")));
    output.offline.store(false, SeqCst);
    output.blocked.store(true, SeqCst);
    let offered = output.offers.load(SeqCst);
    std::thread::scope(|scope| {
        let pending = scope.spawn(|| preview("7"));
        until(|| output.offers.load(SeqCst) > offered);
        output.blocked.store(false, SeqCst);
        until(|| output.played() == 4);
        invoke("library_stop", json!({"ticket":"7"})).unwrap();
        pending.join().unwrap().unwrap();
    });
    assert_eq!(output.played(), 4);
    assert!(budget.high_water() > 0);
    assert_eq!(budget.used(), 0);
    // A failed removal still retires this folder's outstanding preparation.
    prepare().unwrap();
    let settings = f.storage.join(storage::NAME);
    fs::remove_file(&settings).unwrap();
    fs::create_dir(&settings).unwrap();
    assert_eq!(
        invoke("library_remove", json!({"root":root})),
        Err(json!("storage"))
    );
    fs::remove_dir(&settings).unwrap();
    prepare().unwrap();
    fs::remove_file(f.root.join("kick.wav")).unwrap();
    assert_eq!(describe(), Err(json!("gone")));
    assert_eq!(preview("8"), Err(json!("gone")));
    invoke("library_refresh", json!({"root":root})).unwrap();
    until(|| snapshot()["folders"][0]["revision"] != revision);
    assert_eq!(
        invoke("library_contains", sound.clone()),
        Err(json!("stale"))
    );
    assert_eq!(describe(), Err(json!("stale")));
    assert_eq!(preview("9"), Err(json!("stale")));
    let mut refreshed = sound.clone();
    refreshed["revision"] = snapshot()["folders"][0]["revision"].clone();
    assert_eq!(invoke("library_contains", refreshed), Ok(json!(false)));
    invoke("library_remove", json!({"root":root})).unwrap();
    assert_eq!(
        invoke("library_contains", sound),
        Err(json!("unknownFolder"))
    );
    assert_eq!(snapshot()["folders"], json!([]));
    fs::write(f.root.join("kick.wav"), generated_wav()).unwrap();
    std::thread::scope(|scope| {
        let first = scope.spawn(|| invoke("library_choose", json!({})));
        entered.recv_timeout(Duration::from_secs(8)).unwrap();
        invoke("library_choose", json!({})).unwrap();
        assert_eq!(snapshot()["folders"], json!([]));
        resume.send(()).unwrap();
        first.join().unwrap().unwrap();
    });
    until(|| {
        let list = snapshot();
        let folders = list["folders"].as_array().unwrap();
        folders.len() == 2 && folders.iter().all(|f| f["status"] == "ready")
    });
    let list = snapshot();
    let folders = list["folders"].as_array().unwrap();
    let pack = folders.iter().find(|f| f["name"] == "pack").unwrap();
    assert_ne!(pack["id"], *root);
    assert_eq!(pack["sounds"], 1);
    let other = folders.iter().find(|f| f["name"] == "other").unwrap();
    request["root"] = other["id"].clone();
    request["revision"] = other["revision"].clone();
    let page = invoke("library_search", json!({"root":other["id"], "revision":other["revision"], "text":"kick", "category":"All", "start":0})).unwrap();
    request["id"] = page["hits"][0]["id"].clone();
    let ticket = invoke("library_prepare_placement", json!({"request":request})).unwrap();
    invoke("library_remove", json!({"root":pack["id"]})).unwrap();
    let state = app.state::<PlacementState>();
    let library = app.state::<Arc<LibraryState>>();
    let reply = state
        .commit(
            library.loaded().unwrap(),
            serde_json::from_value(ticket).unwrap(),
            |_, _| panic!("adding a sampler without a hit changed notes"),
        )
        .unwrap();
    assert!(matches!(reply, PlacementReply::Sampler { .. }));
}

fn generated_wav() -> Vec<u8> {
    let n = 256_u32;
    let mut bytes = b"RIFF".to_vec();
    bytes.extend((36 + 2 * n).to_le_bytes());
    bytes.extend(b"WAVEfmt ");
    bytes.extend(16_u32.to_le_bytes());
    bytes.extend([1, 0, 1, 0]);
    bytes.extend(48000_u32.to_le_bytes());
    bytes.extend(96000_u32.to_le_bytes());
    bytes.extend([2, 0, 16, 0]);
    bytes.extend(b"data");
    bytes.extend((2 * n).to_le_bytes());
    for _ in 0..n {
        bytes.extend(16384_i16.to_le_bytes());
    }
    bytes
}

#[test]
fn cache_cleanup_failure_is_a_notice_after_removal() {
    let f = Fixture::new();
    let library = f.populated();
    let cache = fs::read_dir(f.storage.join("indexes"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    fs::remove_file(&cache).unwrap();
    fs::create_dir(&cache).unwrap();
    library.remove(1).unwrap();
    assert!(library.folders().is_empty());
    assert_eq!(library.notice(), Some(Error::CacheCleanup));
    drop(library);
    assert!(start(&f.storage).folders().is_empty());
}

#[test]
fn a_failed_cache_save_keeps_the_live_revision_and_ends_polling() {
    let f = Fixture::new();
    let (hook, waiting, resume) = pause(Event::Saving);
    let library = Library::init(Some(&f.storage), Box::new(hook));
    library.picked(Some(vec![f.root.clone()])).unwrap();
    waiting.recv_timeout(Duration::from_secs(8)).unwrap();
    let pending = &library.folders()[0];
    assert!(matches!(
        pending.status,
        Status::Scanning | Status::NotAnswering
    ));
    let cache = f.storage.join("indexes");
    fs::remove_dir(&cache).unwrap();
    fs::write(&cache, b"blocked").unwrap();
    resume.send(()).unwrap();
    idle(&library);
    let folder = &library.folders()[0];
    assert_eq!(folder.revision, pending.revision);
    assert_eq!(folder.status, Status::SaveFailed);
    assert_eq!(
        library
            .search(folder.id, folder.revision, "kick", None, 0)
            .unwrap()
            .hits
            .len(),
        1
    );
}

#[test]
fn unchanged_startup_reuses_the_cache_but_manual_refresh_replaces_it() {
    let f = Fixture::new();
    drop(f.populated());
    fs::write(f.root.join("readme.txt"), b"ignored").unwrap();
    let (hook, waiting, resume) = pause(Event::Scanning);
    let library = Library::init(Some(&f.storage), Box::new(hook));
    waiting.recv_timeout(Duration::from_secs(8)).unwrap();
    let cached = library.snapshot(1, 1).unwrap();
    resume.send(()).unwrap();
    idle(&library);
    assert!(Arc::ptr_eq(&cached, &library.snapshot(1, 1).unwrap()));
    fs::write(f.root.join("kick.wav"), b"replacement").unwrap();
    library.refresh(1).unwrap();
    idle(&library);
    assert!(!Arc::ptr_eq(&cached, &library.snapshot(1, 2).unwrap()));
}

#[test]
fn refresh_during_startup_publishes_a_new_revision_even_when_unchanged() {
    let f = Fixture::new();
    drop(f.populated());
    let (hook, waiting, resume) = pause(Event::Scanning);
    let library = Library::init(Some(&f.storage), Box::new(hook));
    waiting.recv_timeout(Duration::from_secs(8)).unwrap();
    assert_eq!(library.folders()[0].revision, 1);
    library.refresh(1).unwrap();
    resume.send(()).unwrap();
    idle(&library);
    assert_eq!(library.folders()[0].revision, 2);
}

#[test]
fn first_scan_of_an_empty_folder_publishes_its_initial_revision() {
    let f = Fixture::new();
    fs::remove_file(f.root.join("kick.wav")).unwrap();
    assert_eq!(f.populated().folders()[0].revision, 1);
}

fn media_source(library: &Library) -> crate::library_media::Source {
    source_at(library, 0)
}

fn source_at(library: &Library, row: usize) -> crate::library_media::Source {
    let folder = &library.folders()[row];
    let page = library
        .search(folder.id, folder.revision, "", None, 0)
        .unwrap();
    crate::library_media::Source {
        root: folder.id,
        revision: folder.revision,
        id: page.hits[0].id,
    }
}

#[test]
fn preview_requires_revision_until_accepted_then_only_the_grant() {
    use crate::library_media::{Media, tests::FakeOutput};
    use std::sync::atomic::Ordering::SeqCst;
    let f = Fixture::new();
    fs::write(f.root.join("kick.wav"), generated_wav()).unwrap();
    let library = f.populated();
    let output = Arc::new(FakeOutput::default());
    let media = Media::new(Default::default(), output.clone());

    // A full queue is still before acceptance. The old bytes cannot be
    // offered again after a new revision takes their place.
    output.blocked.store(true, SeqCst);
    std::thread::scope(|scope| {
        let pending = scope.spawn(|| {
            tauri::async_runtime::block_on(media.preview(&library, media_source(&library), 1))
        });
        until(|| output.offers.load(SeqCst) != 0);
        library.refresh(1).unwrap();
        idle(&library);
        assert_eq!(pending.join().unwrap(), Err(Error::StalePage));
    });
    assert_eq!(output.played(), 0);
    assert!(!output.active());

    output.blocked.store(false, SeqCst);
    std::thread::scope(|scope| {
        let playing = scope.spawn(|| {
            tauri::async_runtime::block_on(media.preview(&library, media_source(&library), 2))
        });
        until(|| output.played() == 1);
        fs::remove_file(f.root.join("kick.wav")).unwrap();
        library.refresh(1).unwrap();
        idle(&library);
        assert_eq!(library.folders()[0].indexed.sounds, 0);
        let polls = output.checks.load(SeqCst);
        until(|| output.checks.load(SeqCst) >= polls + 2 || playing.is_finished());
        assert!(output.active() && !playing.is_finished());
        library.remove(1).unwrap();
        assert_eq!(playing.join().unwrap(), Err(Error::UnknownFolder));
        assert!(!output.active());
    });
}

#[test]
fn stale_decode_error_is_discarded_and_stop_abandons_a_blocked_read() {
    use crate::library_media::{Media, tests::FakeOutput};
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    for stop in [false, true] {
        let f = Fixture::new();
        // An invalid stream would return Unreadable if decoded.
        let library = f.populated();
        let source = media_source(&library);
        let (entered, waiting) = mpsc::channel();
        let (release, gate) = mpsc::channel::<()>();
        let gate = Mutex::new(Some(gate));
        let caller = std::thread::current().id();
        let output = Arc::new(FakeOutput::observing(move || {
            // block_on polls on the caller. Pause only the blocking reader.
            if std::thread::current().id() != caller
                && let Some(gate) = lock(&gate).take()
            {
                entered.send(()).unwrap();
                gate.recv_timeout(Duration::from_secs(8)).unwrap();
            }
        }));
        let opens = Arc::new(AtomicUsize::new(0));
        let counter = opens.clone();
        let mut media = Media::new(Default::default(), output.clone());
        media.on_open = Arc::new(move |_| {
            counter.fetch_add(1, SeqCst);
        });
        std::thread::scope(|scope| {
            let media = &media;
            let library = &library;
            let action = scope.spawn(move || {
                waiting.recv_timeout(Duration::from_secs(8)).unwrap();
                if stop {
                    media.stop(1);
                } else {
                    library.refresh(1).unwrap();
                    idle(library);
                }
                release.send(()).unwrap();
            });
            let result = tauri::async_runtime::block_on(media.preview(library, source, 1));
            action.join().unwrap();
            if stop {
                assert!(result.is_ok());
                until(|| Arc::strong_count(&media.on_open) == 1);
                assert_eq!(opens.load(SeqCst), 0);
            } else {
                assert_eq!(result, Err(Error::StalePage));
                assert_eq!(opens.load(SeqCst), 1);
            }
            assert!(!output.active());
            assert_eq!(output.played(), 0);
        });
    }
}

#[test]
fn a_blocked_folder_leaves_room_for_other_details_and_previews() {
    use crate::library_media::{LibraryDetail, Media, tests::FakeOutput};
    use tauri::async_runtime::block_on;
    let f = Fixture::new();
    let library = f.populated();
    let second = f.root.with_file_name("local");
    fs::create_dir(&second).unwrap();
    fs::write(second.join("snare.wav"), generated_wav()).unwrap();
    library.picked(Some(vec![second])).unwrap();
    idle(&library);
    let slow = source_at(&library, 0);
    let local = source_at(&library, 1);
    let output = Arc::new(FakeOutput::default());
    let mut media = Media::new(Default::default(), output.clone());
    let (arrive, entered) = mpsc::channel();
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let held = gate.clone();
    media.on_open = Arc::new(move |id| {
        if id == slow.id {
            arrive.send(()).unwrap();
            let _guard = held
                .1
                .wait_timeout_while(lock(&held.0), Duration::from_secs(8), |open| !*open)
                .unwrap();
        }
    });
    let wait = || entered.recv_timeout(Duration::from_secs(8)).unwrap();
    std::thread::scope(|scope| {
        let details: Vec<_> = (0..3)
            .map(|_| {
                let job = scope.spawn(|| block_on(media.describe(&library, slow)));
                wait();
                job
            })
            .collect();
        let _first = scope.spawn(|| block_on(media.preview(&library, slow, 1)));
        wait();
        let _second = scope.spawn(|| block_on(media.preview(&library, slow, 2)));
        wait();
        let detail = block_on(media.describe(&library, local));
        let playing = scope.spawn(|| block_on(media.preview(&library, local, 3)));
        until(|| output.played() == 1 || playing.is_finished());
        output.complete();
        library.refresh(slow.root).unwrap();
        idle(&library);
        *lock(&gate.0) = true;
        gate.1.notify_all();
        assert!(matches!(detail, Ok(LibraryDetail::Audio { .. })));
        playing.join().unwrap().unwrap();
        assert_eq!(output.played(), 1);
        for job in details {
            assert!(matches!(job.join().unwrap(), Err(Error::StalePage)));
        }
    });
}

#[test]
fn starter_is_read_only_and_keeps_all_eight_personal_slots_across_restarts() {
    let f = Fixture::new();
    let pack = f.root.join("starter-sounds");
    fs::create_dir(&pack).unwrap();
    fs::write(pack.join("Kick.wav"), generated_wav()).unwrap();
    let manifest = |n| format!("Grooviq starter sounds v1\n{n}\nKick.wav\n");
    fs::write(pack.join("manifest.txt"), manifest(1)).unwrap();
    let library = start(&f.storage);
    library.install_starter(&f.root).unwrap();
    let source = media_source(&library);
    assert_eq!(source.root, 0);
    assert_eq!(library.folders()[0].name, "Starter sounds");
    library.granted(0).unwrap();
    assert_eq!(library.remove(0), Err(Error::UnknownFolder));
    assert_eq!(library.refresh(0), Err(Error::UnknownFolder));
    assert_eq!(library.cancel(0), Err(Error::UnknownFolder));
    let roots = (1..=8)
        .map(|id| {
            let path = f.storage.parent().unwrap().join(format!("Kit{id}"));
            fs::create_dir(&path).unwrap();
            path
        })
        .collect();
    library.picked(Some(roots)).unwrap();
    idle(&library);
    let ids = |library: &Library| {
        library
            .folders()
            .into_iter()
            .map(|f| f.id)
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&library), [1, 2, 3, 4, 5, 6, 7, 8, 0]);
    drop(library);

    fs::write(pack.join("manifest.txt"), manifest(2)).unwrap();
    let library = start(&f.storage);
    library.install_starter(&f.root).unwrap();
    idle(&library);
    assert_eq!(ids(&library), [1, 2, 3, 4, 5, 6, 7, 8, 0]);
    assert!(matches!(library.snapshot(0, 1), Err(Error::StalePage)));
    assert!(library.snapshot(0, 2).unwrap().contains(source.id));
    assert_eq!(
        fs::read_to_string(pack.join("manifest.txt")).unwrap(),
        manifest(2)
    );
    assert_eq!(fs::read_dir(&pack).unwrap().count(), 2);
    drop(library);
    fs::remove_dir_all(&pack).unwrap();
    let library = start(&f.storage);
    library.install_starter(&f.root).unwrap();
    idle(&library);
    assert_eq!(ids(&library), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert_eq!(library.granted(0), Err(Error::UnknownFolder));
}

#[test]
fn starter_preview_uses_the_same_approved_id_and_fake_output() {
    use crate::library_media::{Media, tests::FakeOutput};
    let f = Fixture::new();
    let pack = f.root.join("starter-sounds");
    fs::create_dir(&pack).unwrap();
    fs::write(pack.join("Kick.wav"), generated_wav()).unwrap();
    fs::write(
        pack.join("manifest.txt"),
        "Grooviq starter sounds v1\n7\nKick.wav\n",
    )
    .unwrap();
    let library = start(&f.storage);
    library.install_starter(&f.root).unwrap();
    let source = media_source(&library);
    let output = Arc::new(FakeOutput::default());
    let media = Media::new(Default::default(), output.clone());
    std::thread::scope(|scope| {
        let job =
            scope.spawn(|| tauri::async_runtime::block_on(media.preview(&library, source, 1)));
        until(|| output.played() == 1);
        output.complete();
        job.join().unwrap().unwrap();
    });
}
