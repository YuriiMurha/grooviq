#[path = "tests/commands.rs"]
mod commands;

use super::*;
use std::fs;
use std::path::PathBuf;
use std::sync::mpsc;
use tauri::async_runtime::block_on;

const HIT: Target = Target::Hit {
    pattern: 7,
    step: 3,
};
const CLIP: Target = Target::Clip {
    track: 9,
    start_tick: 960,
};

struct Fixture {
    library: Library,
    service: Preparations,
    source: Source,
    root: PathBuf,
    path: PathBuf,
    _tmp: tempfile::TempDir,
}

fn until(mut ready: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(8);
    while !ready() {
        assert!(Instant::now() < end, "worker did not settle");
        std::thread::sleep(Duration::from_millis(2));
    }
}

fn wav(value: i16) -> Vec<u8> {
    let mut bytes = b"RIFF".to_vec();
    bytes.extend(548u32.to_le_bytes());
    bytes.extend(b"WAVEfmt ");
    bytes.extend(16u32.to_le_bytes());
    bytes.extend([1, 0, 1, 0]);
    bytes.extend(48000u32.to_le_bytes());
    bytes.extend(96000u32.to_le_bytes());
    bytes.extend([2, 0, 16, 0]);
    bytes.extend(b"data");
    bytes.extend(512u32.to_le_bytes());
    for _ in 0..256 {
        bytes.extend(value.to_le_bytes());
    }
    bytes
}

impl Fixture {
    fn new() -> Self {
        Self::named("Bell 04.WaV")
    }
    fn named(name: &str) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let root = base.join("pack");
        let path = root.join("drums").join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, wav(16384)).unwrap();
        let library = Library::start_private(Some(&base.join("settings")));
        library.picked(Some(vec![root.clone()])).unwrap();
        until(|| library.folders()[0].status == super::super::Status::Ready);
        let folder = &library.folders()[0];
        let result = library
            .search(folder.id, folder.revision, "", None, 0)
            .unwrap();
        let source = Source {
            root: folder.id,
            revision: folder.revision,
            id: result.hits[0].id,
        };
        Self {
            library,
            service: Preparations::with_budget(MediaBudget::default()),
            source,
            root,
            path,
            _tmp: tmp,
        }
    }
    fn begin(&self, target: Target) -> Job<'_> {
        self.service
            .begin(&self.library, 5, self.source, target)
            .unwrap()
    }
    fn publish(&self, ticket: Ticket) -> Result<Target, Refusal> {
        self.service
            .publish(&self.library, 5, ticket, |target, _| target)
    }
    fn empty(&self) {
        until(|| self.service.budget.used() == 0);
    }
}

#[test]
fn original_name_bytes_and_pattern_are_bound_to_one_ticket() {
    let f = Fixture::new();
    let path = f.path.clone();
    let job = f.begin(HIT);
    let id = job.ticket();
    assert_eq!(f.publish(id), Err(Refusal::InvalidTicket));
    let ticket = block_on(job.run(
        READY_LIFETIME,
        move |opened| {
            assert_eq!(opened.name, "Bell 04.WaV");
            fs::rename(&path, path.with_file_name("moved.wav")).unwrap();
            fs::write(&path, wav(-16384)).unwrap();
        },
        || {},
    ))
    .unwrap();
    assert_eq!(ticket, id);
    assert!(matches!(
        f.service.begin(&f.library, 5, f.source, Target::Append),
        Err(Refusal::Library(Error::Busy))
    ));
    assert_eq!(f.publish(Ticket(id.0 + 1)), Err(Refusal::InvalidTicket));
    assert!(f.service.budget.used() >= wav(0).len() + 256 * 8);
    let held = f
        .service
        .publish(&f.library, 5, ticket, |target, media| {
            assert_eq!(target, HIT);
            let Prepared::Sampler { file, sample } = media else {
                panic!()
            };
            assert_eq!(file.name, "Bell 04.WaV");
            assert_eq!(*file.bytes, wav(16384));
            assert_eq!(sample.l[0], 0.5);
            assert_eq!(sample.r[0], 0.5);
            file
        })
        .unwrap();
    assert_eq!(f.publish(ticket), Err(Refusal::InvalidTicket));
    assert_eq!(f.service.budget.used(), held.bytes.capacity());
    drop(held);
    f.empty();
    let next = block_on(f.begin(Target::Append).prepare()).unwrap();
    f.service.cancel(ticket);
    f.service
        .publish(&f.library, 5, next, |target, media| {
            assert_eq!(target, Target::Append);
            let Prepared::Sampler { sample, .. } = media else {
                panic!()
            };
            assert_eq!(sample.l[0], -0.5);
        })
        .unwrap();
    f.empty();
}

#[test]
fn clip_prepares_the_original_and_stereo_peaks_without_reopening_the_file() {
    let f = Fixture::new();
    let ticket = block_on(f.begin(CLIP).prepare()).unwrap();
    fs::remove_file(&f.path).unwrap();
    f.service
        .publish(&f.library, 5, ticket, |target, media| {
            assert_eq!(target, CLIP);
            let Prepared::Clip(clip) = media else {
                panic!()
            };
            assert_eq!(clip.original.name, "Bell 04.WaV");
            assert_eq!(*clip.original.bytes, wav(16384));
            assert_eq!(clip.peaks.sample().len(), 256);
            assert_eq!(clip.peaks.query(0, 256, 1).unwrap()[0].l_max, 0.5);
        })
        .unwrap();
    f.empty();
}

#[test]
fn replacement_refresh_and_folder_removal_each_retire_the_ticket() {
    let f = Fixture::new();
    let ticket = block_on(f.begin(HIT).prepare()).unwrap();
    assert_eq!(
        f.service.publish(&f.library, 6, ticket, |_, _| panic!()),
        Err::<(), _>(Refusal::ProjectChanged)
    );
    assert_eq!(f.publish(ticket), Err(Refusal::InvalidTicket));
    f.empty();
    let stale = block_on(f.begin(HIT).prepare()).unwrap();
    f.library.refresh(f.source.root).unwrap();
    until(|| f.library.folders()[0].revision != f.source.revision);
    assert_eq!(f.publish(stale), Err(Refusal::Library(Error::StalePage)));
    f.empty();
    let source = Source {
        revision: f.library.folders()[0].revision,
        ..f.source
    };
    let removed = block_on(
        f.service
            .begin(&f.library, 5, source, HIT)
            .unwrap()
            .prepare(),
    )
    .unwrap();
    f.library.remove(source.root).unwrap();
    assert_eq!(
        f.publish(removed),
        Err(Refusal::Library(Error::UnknownFolder))
    );
    f.empty();
}

#[test]
fn cancelling_expiring_or_abandoning_a_ticket_releases_media() {
    let f = Fixture::new();
    drop(f.begin(HIT));
    let ready = block_on(f.begin(HIT).prepare()).unwrap();
    f.service.cancel(ready);
    assert_eq!(f.publish(ready), Err(Refusal::InvalidTicket));
    f.empty();
    // The publication check must also catch expiry before the timer runs.
    let late = block_on(f.begin(HIT).prepare()).unwrap();
    {
        let mut state = lock(&f.service.state);
        let entry = state.active.as_mut().unwrap();
        entry.ready.as_mut().unwrap().expires = Instant::now();
    }
    assert_eq!(f.publish(late), Err(Refusal::Expired));
    f.empty();
    let expired = block_on(f.begin(CLIP).run(Duration::ZERO, |_| {}, || {})).unwrap();
    f.empty();
    assert_eq!(f.publish(expired), Err(Refusal::Expired));
    let ready = block_on(f.begin(Target::Append).prepare()).unwrap();
    f.service.clear();
    assert_eq!(f.publish(ready), Err(Refusal::InvalidTicket));
    f.empty();
}

#[test]
fn refused_sources_targets_and_memory_leave_no_prepared_media() {
    let f = Fixture::new();
    for target in [
        Target::Hit {
            pattern: 1,
            step: MAX_STEPS,
        },
        Target::Clip {
            track: 2,
            start_tick: MAX_SONG_TICKS,
        },
    ] {
        assert!(f.service.begin(&f.library, 5, f.source, target).is_err());
    }
    let tiny = Preparations::with_budget(MediaBudget::with_limit(10));
    assert_eq!(
        block_on(tiny.begin(&f.library, 5, f.source, HIT).unwrap().prepare()),
        Err(Refusal::Library(Error::MemoryFull))
    );
    assert_eq!(tiny.budget.used(), 0);
    let away = f.root.with_file_name("away");
    fs::rename(&f.root, &away).unwrap();
    assert_eq!(
        block_on(f.begin(HIT).prepare()),
        Err(Refusal::Library(Error::Missing))
    );
    fs::rename(away, &f.root).unwrap();
    fs::write(&f.path, b"invalid").unwrap();
    for target in [HIT, CLIP] {
        assert_eq!(
            block_on(f.begin(target).prepare()),
            Err(Refusal::Library(Error::Unreadable))
        );
    }
    fs::remove_file(&f.path).unwrap();
    assert_eq!(
        block_on(f.begin(HIT).prepare()),
        Err(Refusal::Library(Error::Gone))
    );
    f.empty();
}

enum Stage {
    Reading,
    Decoded,
}

fn hold_cancelled_clip(f: &Fixture, source: Source, stage: Stage) -> mpsc::Sender<()> {
    let job = f.service.begin(&f.library, 5, source, CLIP).unwrap();
    let ticket = job.ticket();
    let (entered, wait) = mpsc::channel();
    let (resume, gate) = mpsc::channel();
    let hold = move || {
        entered.send(()).unwrap();
        let _ = gate.recv_timeout(Duration::from_secs(8));
    };
    std::thread::scope(|scope| {
        let task = scope.spawn(move || match stage {
            Stage::Reading => block_on(job.run(READY_LIFETIME, move |_| hold(), || {})),
            Stage::Decoded => block_on(job.run(READY_LIFETIME, |_| {}, hold)),
        });
        wait.recv_timeout(Duration::from_secs(8)).unwrap();
        f.service.cancel(ticket);
        assert_eq!(task.join().unwrap(), Err(Refusal::Cancelled));
    });
    resume
}

#[test]
fn a_cancelled_decode_neither_blocks_the_next_clip_nor_blames_the_drive() {
    let f = Fixture::new();
    let decode = hold_cancelled_clip(&f, f.source, Stage::Decoded);
    let next = block_on(f.begin(CLIP).prepare()).unwrap();
    assert_eq!(f.publish(next), Ok(CLIP));
    let read = hold_cancelled_clip(&f, f.source, Stage::Reading);
    assert!(matches!(
        f.service.begin(&f.library, 5, f.source, HIT),
        Err(Refusal::Library(Error::Busy))
    ));
    decode.send(()).unwrap();
    read.send(()).unwrap();
    f.empty();
}

#[test]
fn a_clip_worker_panic_releases_its_permit_and_the_next_clip_succeeds() {
    let f = Fixture::new();
    for cancel in [false, true] {
        let job = f.begin(CLIP);
        let token = job.cancelled.clone();
        let failed = block_on(job.run(
            READY_LIFETIME,
            |_| {},
            move || {
                if cancel {
                    token.store(true, Ordering::Release);
                }
                panic!("injected worker failure");
            },
        ));
        assert_eq!(
            failed,
            Err(if cancel {
                Refusal::Cancelled
            } else {
                Refusal::Library(Error::WorkerFailed)
            })
        );
        f.empty();
    }
    let next = block_on(f.begin(CLIP).prepare()).unwrap();
    assert_eq!(f.publish(next), Ok(CLIP));
    f.empty();
}

fn three_folders(f: &Fixture) -> Vec<Source> {
    let mut sources = vec![f.source];
    for name in ["second", "third"] {
        let dir = f.root.with_file_name(name);
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("bell.wav"), wav(128)).unwrap();
        f.library.picked(Some(vec![dir])).unwrap();
        until(|| {
            f.library
                .folders()
                .iter()
                .all(|folder| folder.status == super::super::Status::Ready)
        });
        let folder = f
            .library
            .folders()
            .into_iter()
            .find(|folder| !sources.iter().any(|source| source.root == folder.id))
            .unwrap();
        let result = f
            .library
            .search(folder.id, folder.revision, "", None, 0)
            .unwrap();
        sources.push(Source {
            root: folder.id,
            revision: folder.revision,
            id: result.hits[0].id,
        });
    }
    sources
}

#[test]
fn a_full_folder_reports_only_its_own_workers() {
    let f = Fixture::new();
    let sources = three_folders(&f);
    let mut held = vec![];
    for _ in 0..2 {
        held.push(hold_cancelled_clip(&f, sources[0], Stage::Reading));
        held.push(hold_cancelled_clip(&f, sources[1], Stage::Decoded));
    }
    assert!(matches!(
        f.service.begin(&f.library, 5, sources[0], HIT),
        Err(Refusal::DriveUnresponsive)
    ));
    assert!(matches!(
        f.service.begin(&f.library, 5, sources[1], HIT),
        Err(Refusal::Library(Error::Busy))
    ));
    drop(held);
    f.empty();
}

#[test]
fn a_free_folder_waiting_on_four_decodes_reports_busy() {
    let f = Fixture::new();
    let sources = three_folders(&f);
    let mut held = vec![];
    for &source in &sources[..2] {
        for _ in 0..2 {
            held.push(hold_cancelled_clip(&f, source, Stage::Decoded));
        }
    }
    assert!(matches!(
        f.service.begin(&f.library, 5, sources[2], CLIP),
        Err(Refusal::Library(Error::Busy))
    ));
    drop(held);
    f.empty();
}

#[test]
fn forgetting_a_folder_cancels_only_its_pending_or_ready_placement() {
    let f = Fixture::new();
    let sources = three_folders(&f);
    let pending = f.begin(CLIP);
    f.service.forget_folder(sources[1].root);
    assert!(!pending.cancelled.load(Ordering::Acquire));
    f.service.forget_folder(f.source.root);
    assert_eq!(block_on(pending.prepare()), Err(Refusal::Cancelled));

    let ready = block_on(f.begin(HIT).prepare()).unwrap();
    f.service.forget_folder(sources[2].root);
    assert_eq!(f.publish(ready), Ok(HIT));
    let ready = block_on(f.begin(CLIP).prepare()).unwrap();
    f.service.forget_folder(f.source.root);
    assert_eq!(f.publish(ready), Err(Refusal::InvalidTicket));
    f.empty();
    drop(f.begin(HIT));
}

#[test]
fn oversized_original_is_refused_before_reading_or_reserving_bytes() {
    let f = Fixture::new();
    fs::OpenOptions::new()
        .write(true)
        .open(&f.path)
        .unwrap()
        .set_len(ORIGINAL_BYTES as u64 + 1)
        .unwrap();
    let service = Preparations::with_budget(MediaBudget::with_limit(1));
    let job = service.begin(&f.library, 5, f.source, HIT).unwrap();
    assert_eq!(block_on(job.prepare()), Err(Refusal::TooLarge));
    assert_eq!(service.budget.high_water(), 0);
}

#[test]
fn cancelled_workers_keep_their_permits_and_cannot_overwrite_a_later_result() {
    let f = Fixture::new();
    let sources = three_folders(&f);
    let mut gates = vec![];
    for &source in &sources[..2] {
        for _ in 0..2 {
            gates.push(hold_cancelled_clip(&f, source, Stage::Reading));
        }
        assert!(matches!(
            f.service.begin(&f.library, 5, source, HIT),
            Err(Refusal::DriveUnresponsive)
        ));
    }
    assert!(matches!(
        f.service.begin(&f.library, 5, sources[2], HIT),
        Err(Refusal::DriveUnresponsive)
    ));
    gates.remove(0).send(()).unwrap();
    until(|| f.service.begin(&f.library, 5, f.source, HIT).is_ok());
    let next = block_on(f.begin(HIT).prepare()).unwrap();
    drop(gates);
    assert_eq!(f.publish(next), Ok(HIT));
    f.empty();
}

#[test]
fn a_timed_out_open_cannot_block_the_next_placement() {
    let f = Fixture::new();
    let job = f.begin(HIT);
    let ticket = job.ticket();
    let (release, gate) = mpsc::channel::<()>();
    let result = block_on(job.run(
        READY_LIFETIME,
        move |_| {
            let _ = gate.recv_timeout(Duration::from_secs(30));
        },
        || {},
    ));
    assert_eq!(result, Err(Refusal::Library(Error::Timeout)));
    let next = block_on(f.begin(Target::Append).prepare()).unwrap();
    release.send(()).unwrap();
    assert_eq!(f.publish(ticket), Err(Refusal::InvalidTicket));
    assert_eq!(f.publish(next), Ok(Target::Append));
    f.empty();
}

#[test]
fn concurrent_consumers_can_publish_only_once_even_when_the_edit_is_refused() {
    let f = Fixture::new();
    let ticket = block_on(f.begin(HIT).prepare()).unwrap();
    let consume = || {
        f.service.publish(&f.library, 5, ticket, |target, _| {
            assert_eq!(target, HIT);
            Err::<(), _>(Refusal::PatternChanged)
        })
    };
    std::thread::scope(|scope| {
        let other = scope.spawn(consume);
        let answers = [consume(), other.join().unwrap()];
        assert!(answers.contains(&Ok(Err(Refusal::PatternChanged))));
        assert!(answers.contains(&Err(Refusal::InvalidTicket)));
    });
    f.empty();
}

#[test]
fn a_refresh_during_the_read_never_yields_a_ticket_for_the_old_revision() {
    let f = Fixture::new();
    let job = f.begin(HIT);
    let id = job.ticket();
    let (arrive, entered) = mpsc::channel();
    let (resume, wait) = mpsc::channel();
    std::thread::scope(|scope| {
        let pending = scope.spawn(move || {
            block_on(job.run(
                READY_LIFETIME,
                move |_| {
                    arrive.send(()).unwrap();
                    wait.recv_timeout(Duration::from_secs(8)).unwrap();
                },
                || {},
            ))
        });
        entered.recv_timeout(Duration::from_secs(8)).unwrap();
        f.library.refresh(f.source.root).unwrap();
        until(|| f.library.folders()[0].revision != f.source.revision);
        resume.send(()).unwrap();
        assert_eq!(
            pending.join().unwrap(),
            Err(Refusal::Library(Error::StalePage))
        );
    });
    assert_eq!(f.publish(id), Err(Refusal::InvalidTicket));
    f.empty();
}

#[test]
fn decoding_over_budget_is_not_a_bad_file_for_either_destination() {
    let f = Fixture::new();
    let service = Preparations::with_budget(MediaBudget::with_limit(1024));
    for target in [HIT, CLIP] {
        let job = service.begin(&f.library, 5, f.source, target).unwrap();
        assert_eq!(
            block_on(job.prepare()),
            Err(Refusal::Library(Error::MemoryFull))
        );
        assert_eq!(service.budget.high_water(), 1024);
        assert_eq!(service.budget.used(), 0);
    }
}

#[test]
fn long_audio_is_not_a_byte_limit_or_a_bad_file() {
    let f = Fixture::new();
    let mut bytes = wav(0);
    let len = 660_u32 * 8000 * 2;
    bytes[4..8].copy_from_slice(&(36 + len).to_le_bytes());
    bytes[24..28].copy_from_slice(&8000_u32.to_le_bytes());
    bytes[28..32].copy_from_slice(&16000_u32.to_le_bytes());
    bytes[40..44].copy_from_slice(&len.to_le_bytes());
    bytes.resize(44 + len as usize, 0);
    fs::write(&f.path, bytes).unwrap();
    let results = [HIT, CLIP].map(|target| block_on(f.begin(target).prepare()));
    for result in results {
        assert_eq!(
            result,
            Err(Refusal::TooLong {
                seconds: 660.0,
                limit: 600.0
            })
        );
    }
    f.empty();
}

#[test]
fn cancellation_after_one_chunk_releases_the_reservation_before_another_read() {
    struct CancelAfterRead<'a>(&'a AtomicBool);
    impl Read for CancelAfterRead<'_> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            assert!(!self.0.swap(true, Ordering::SeqCst));
            Ok(buf.len())
        }
    }
    let budget = MediaBudget::default();
    let cancelled = AtomicBool::new(false);
    let result = read_original(
        CancelAfterRead(&cancelled),
        "test.wav".into(),
        &budget,
        || {
            if cancelled.load(Ordering::SeqCst) {
                Err(Refusal::Cancelled)
            } else {
                Ok(())
            }
        },
    );
    assert!(matches!(result, Err(Refusal::Cancelled)));
    assert_eq!(budget.high_water(), 65536);
    assert_eq!(budget.used(), 0);
}

#[cfg(unix)]
#[test]
fn names_for_both_destinations_replace_controls_and_direction_overrides() {
    let f = Fixture::named("Bell\u{202e}04\u{7}.wav");
    for target in [HIT, CLIP] {
        let ticket = block_on(f.begin(target).prepare()).unwrap();
        f.service
            .publish(&f.library, 5, ticket, |_, media| {
                let file = match &media {
                    Prepared::Sampler { file, .. } => file,
                    Prepared::Clip(clip) => &clip.original,
                };
                assert_eq!(file.name, "Bell\u{fffd}04\u{fffd}.wav");
            })
            .unwrap();
        f.empty();
    }
}

#[test]
fn cancelled_jobs_waiting_for_a_worker_do_not_blame_the_drive() {
    let f = Fixture::new();
    let pending = [HIT, CLIP].map(|target| {
        let job = f.begin(target);
        f.service.cancel(job.ticket());
        job
    });
    assert!(matches!(
        f.service.begin(&f.library, 5, f.source, HIT),
        Err(Refusal::Library(Error::Busy))
    ));
    drop(pending);
    drop(f.begin(CLIP));
}

#[test]
fn a_clip_can_run_out_of_memory_only_when_building_peaks() {
    let f = Fixture::new();
    // Enough mono frames for the pyramid to exceed the decoder's scratch space.
    let mut bytes = wav(0);
    let len = 2_u32 * 262144;
    bytes[4..8].copy_from_slice(&(36 + len).to_le_bytes());
    bytes[40..44].copy_from_slice(&len.to_le_bytes());
    bytes.resize(44 + len as usize, 0);
    fs::write(&f.path, bytes).unwrap();

    let ticket = block_on(f.begin(HIT).prepare()).unwrap();
    f.publish(ticket).unwrap();
    f.empty();
    let service = Preparations::with_budget(MediaBudget::with_limit(f.service.budget.high_water()));
    let prepare = |target| {
        block_on(
            service
                .begin(&f.library, 5, f.source, target)
                .unwrap()
                .prepare(),
        )
    };
    let ticket = prepare(HIT).unwrap();
    service.cancel(ticket);
    assert_eq!(service.budget.used(), 0);
    assert_eq!(prepare(CLIP), Err(Refusal::Library(Error::MemoryFull)));
    assert_eq!(service.budget.used(), 0);
}

#[test]
fn one_session_budget_follows_the_ticket_through_placement_and_undo() {
    use grooviq_engine::{EngineConfig, engine};
    use grooviq_project::session::Session;
    use std::time::Instant as Now;

    let f = Fixture::new();
    let (controller, _processor) = engine(EngineConfig {
        sample_rate: 48000.0,
    });
    let mut session = Session::new(Arc::new(Mutex::new(controller)));
    let budget = session.media_budget();
    let service = Preparations::new(&session);
    let generation = session.generation();
    let pattern = session.pattern_stamp().pattern_id;
    let job = service
        .begin(
            &f.library,
            generation,
            f.source,
            Target::Hit { pattern, step: 3 },
        )
        .unwrap();
    let ticket = block_on(job.prepare()).unwrap();
    let bytes = budget.used();
    assert!(bytes >= wav(0).len() + 256 * 8);
    fs::remove_file(&f.path).unwrap();
    let placed = service
        .publish(&f.library, generation, ticket, |target, prepared| {
            let (Target::Hit { pattern, step }, Prepared::Sampler { file, sample }) =
                (target, prepared)
            else {
                panic!()
            };
            session.place_sampler(generation, file, sample, Some((pattern, step)), Now::now())
        })
        .unwrap()
        .unwrap();
    assert_eq!(budget.used(), bytes);
    assert_eq!(placed.view.channels[0].name, "Bell 04");
    for undo in [true, false] {
        let head = session.history_head(undo).unwrap();
        session
            .step_history_head(generation, undo, &head.token, Now::now())
            .unwrap();
        assert_eq!(session.current_pattern().notes.len(), usize::from(!undo));
        assert_eq!(session.project().channels.len(), usize::from(!undo));
        assert_eq!(budget.used(), bytes);
    }
}

#[test]
fn invalid_values_refuse_both_library_destinations_before_publication() {
    let f = Fixture::new();
    let mut bytes = wav(0);
    bytes[20..22].copy_from_slice(&3u16.to_le_bytes());
    bytes[28..32].copy_from_slice(&192000u32.to_le_bytes());
    bytes[32..34].copy_from_slice(&4u16.to_le_bytes());
    bytes[34..36].copy_from_slice(&32u16.to_le_bytes());
    bytes[100..104].copy_from_slice(&f32::INFINITY.to_le_bytes());
    fs::write(&f.path, bytes).unwrap();
    for target in [HIT, CLIP] {
        assert_eq!(
            block_on(f.begin(target).prepare()),
            Err(Refusal::InvalidValues)
        );
    }
    f.empty();
}
