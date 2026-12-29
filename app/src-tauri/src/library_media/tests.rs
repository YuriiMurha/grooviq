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
}

impl FakeOutput {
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
            senders.push(send);
            let result = media
                .detail_task(Duration::from_millis(100), move || {
                    let _ = receive.recv_timeout(Duration::from_secs(8));
                    Ok(LibraryDetail::Online)
                })
                .await;
            assert!(matches!(result, Err(Error::Timeout)));
        }
        let result = media
            .detail_task(DETAIL_LIMIT, || {
                panic!("blocked workers must retain capacity")
            })
            .await;
        assert!(matches!(result, Err(Error::Busy)));
        drop(senders);
        timeout(Duration::from_secs(2), async {
            while *lock(&media.details.0) != 0 {
                sleep(POLL).await;
            }
        })
        .await
        .unwrap();
        assert!(matches!(
            media
                .detail_task(DETAIL_LIMIT, || Ok(LibraryDetail::Unreadable))
                .await,
            Ok(LibraryDetail::Unreadable)
        ));
    });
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
