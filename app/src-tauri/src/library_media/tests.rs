use super::*;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};

#[derive(Default)]
pub(crate) struct FakeOutput {
    epoch: AtomicU64,
    active: Mutex<Option<(u64, Instant)>>,
    count: AtomicU64,
    pub offline: AtomicBool,
    pub blocked: AtomicBool,
    pub offers: AtomicU64,
    pub checks: AtomicU64,
    pub on_check: Option<Box<dyn Fn() + Send + Sync>>,
}

impl FakeOutput {
    pub fn observing(on_check: impl Fn() + Send + Sync + 'static) -> Self {
        Self {
            on_check: Some(Box::new(on_check)),
            ..Self::default()
        }
    }
    pub fn played(&self) -> u64 {
        self.count.load(SeqCst)
    }
    pub fn active(&self) -> bool {
        lock(&self.active).is_some()
    }
    pub fn complete(&self) {
        *lock(&self.active) = None;
    }
}

impl Output for FakeOutput {
    fn begin(&self) -> Option<u64> {
        if self.offline.load(SeqCst) {
            return None;
        }
        let id = self.epoch.fetch_add(1, SeqCst) + 1;
        *lock(&self.active) = Some((id, Instant::now()));
        Some(id)
    }
    fn current(&self, id: u64) -> bool {
        self.checks.fetch_add(1, SeqCst);
        if let Some(hook) = &self.on_check {
            hook();
        }
        lock(&self.active).is_some_and(|(active, start)| {
            active == id && start.elapsed() < Duration::from_secs(10)
        })
    }
    fn play(&self, id: u64, sample: &Arc<SampleBuf>) -> Result<bool, &'static str> {
        if !self.current(id) {
            return Err("superseded");
        }
        self.offers.fetch_add(1, SeqCst);
        if self.blocked.load(SeqCst) {
            return Ok(false);
        }
        assert_eq!(sample.l[0], 0.5);
        self.count.fetch_add(1, SeqCst);
        Ok(true)
    }
    fn stop(&self) {
        self.complete();
    }
}

#[test]
fn three_expired_reads_hold_their_slots_until_the_disk_answers() {
    let media = Media::new(MediaBudget::default(), Arc::new(FakeOutput::default()));
    tauri::async_runtime::block_on(async {
        let mut senders = vec![];
        for _ in 0..3 {
            let (send, receive) = std::sync::mpsc::channel::<()>();
            let (started, gate) = std::sync::mpsc::channel();
            senders.push(send);
            let job = media
                .start_detail(1, move || {
                    started.send(()).unwrap();
                    let _ = receive.recv_timeout(Duration::from_secs(8));
                    Ok(LibraryDetail::Online)
                })
                .unwrap();
            gate.recv_timeout(Duration::from_secs(8)).unwrap();
            assert!(matches!(
                await_detail(job, Instant::now()).await,
                Err(Error::Timeout)
            ));
        }
        assert!(matches!(
            media.start_detail(1, || panic!()),
            Err(Error::Busy)
        ));
        let second = (0..3)
            .map(|_| media.details.take(2).unwrap())
            .collect::<Vec<_>>();
        assert!(matches!(media.details.take(3), Err(Error::Busy)));
        drop(second);
        let other = media
            .start_detail(2, || Ok(LibraryDetail::Unreadable))
            .unwrap();
        assert!(matches!(
            await_detail(other, Instant::now() + DETAIL_LIMIT).await,
            Ok(LibraryDetail::Unreadable)
        ));
        drop(senders);
        timeout(Duration::from_secs(8), async {
            while !lock(&media.details.0).is_empty() {
                sleep(POLL).await;
            }
        })
        .await
        .unwrap();
        assert!(media.details.take(1).is_ok());
    });
}

#[test]
fn preview_capacity_is_per_folder_and_global() {
    let media = Media::new(MediaBudget::default(), Arc::new(FakeOutput::default()));
    let other = media.previews.take(2).unwrap();
    let first = media.previews.take(1).unwrap();
    let _second = media.previews.take(1).unwrap();
    drop(other);
    assert!(matches!(media.previews.take(1), Err(Error::Busy)));
    let _third = media.previews.take(2).unwrap();
    let _fourth = media.previews.take(2).unwrap();
    assert!(matches!(media.previews.take(3), Err(Error::Busy)));
    drop(first);
    assert!(media.previews.take(3).is_ok());
}

#[test]
fn read_checks_cancellation_between_chunks_and_at_eof() {
    let budget = MediaBudget::default();
    let mut bytes = io::repeat(0).take(2 * 65536);
    let cancel = std::cell::Cell::new(false);
    let result = read_sample(&mut bytes, &budget, || {
        if cancel.replace(true) {
            Err(Error::Superseded)
        } else {
            Ok(())
        }
    });
    assert!(matches!(result, Err(Error::Superseded)));
    assert_eq!(bytes.limit(), 65536);
    assert_eq!(budget.used(), 0);

    let eof = std::cell::Cell::new(false);
    let result = read_sample(io::empty(), &budget, || {
        if eof.replace(true) {
            Err(Error::Timeout)
        } else {
            Ok(())
        }
    });
    assert!(matches!(result, Err(Error::Timeout)));
}

#[test]
fn pictures_have_a_separate_512_mib_pool() {
    let project = MediaBudget::with_limit(10);
    let media = Media::new(project.clone(), Arc::new(FakeOutput::default()));
    let _full = media.detail_budget.reserve(512 * 1024 * 1024).unwrap();
    assert!(media.detail_budget.reserve(1).is_err());
    assert_eq!(project.used(), 0);
    assert!(project.reserve(10).is_ok());
    assert!(matches!(
        read_sample(&b"data"[..], &media.detail_budget, || Ok(())),
        Err(Error::MemoryFull)
    ));
    assert!(matches!(
        read_sample(&b"data"[..], &project, || Ok(())),
        Err(Error::Unreadable)
    ));
    assert_eq!(project.used(), 0);
}

#[test]
fn peaks_preserve_stereo_transients_and_have_finite_bounds() {
    let sample = SampleBuf {
        rate: 48000.0,
        l: vec![f32::NAN, -0.5, 0.0],
        r: vec![f32::INFINITY, 0.75, 2.0],
    };
    let LibraryDetail::Audio { peaks, .. } = summarize(&sample) else {
        panic!()
    };
    assert_eq!(peaks, [0.0, 0.75, 1.0]);
}
