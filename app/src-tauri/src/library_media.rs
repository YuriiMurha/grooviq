//! Decoding and deadlines live on the control side. A timed-out disk read
//! keeps its worker permit until the system actually returns the handle.
use crate::library::{Error, Library};
use crate::lock;
use grooviq_engine::{
    AudioOutput, MAX_SAMPLE_SECONDS, SampleBuf, decode_sample_budgeted,
    media_budget::{MediaBudget, ORIGINAL_BYTES},
};
use grooviq_sound_index::{Index, OpenError, SoundId};
use serde::Serialize;
use std::io::{self, Read};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::time::{Instant, sleep, timeout, timeout_at};

const DETAIL_LIMIT: Duration = Duration::from_secs(2);
const PREVIEW_LIMIT: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_millis(20);

#[derive(Clone, Copy)]
pub struct Source {
    pub root: u32,
    pub revision: u64,
    pub id: SoundId,
}

#[derive(Serialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub enum LibraryDetail {
    Online,
    Unreadable,
    Audio { seconds: f64, peaks: Vec<f32> },
}

fn summarize(sample: &SampleBuf) -> LibraryDetail {
    let n = sample.len();
    let bins = n.min(128);
    let peaks = (0..bins)
        .map(|i| {
            let span = i * n / bins..(i + 1) * n / bins;
            sample.l[span.clone()]
                .iter()
                .chain(&sample.r[span])
                .filter(|v| v.is_finite())
                .fold(0.0_f32, |max, v| max.max(v.abs()))
                .min(1.0)
        })
        .collect();
    LibraryDetail::Audio {
        seconds: n as f64 / f64::from(sample.rate),
        peaks,
    }
}

fn decode(index: &Index, id: SoundId, budget: &MediaBudget) -> Result<Arc<SampleBuf>, Error> {
    let mut file = index.open(id).map_err(|error| match error {
        OpenError::OnlineOnly => Error::Online,
        OpenError::MissingRoot => Error::Missing,
        OpenError::Io(error) if error.kind() == io::ErrorKind::NotFound => Error::Gone,
        OpenError::Io(_) => Error::Unreadable,
    })?;
    // Check growth while reading the same verified handle. No second open by name.
    let mut hold = budget.reserve(0).map_err(|_| Error::Busy)?;
    let mut bytes = Vec::new();
    let mut chunk = [0; 65536];
    loop {
        let n = file.read(&mut chunk).map_err(|_| Error::Unreadable)?;
        if n == 0 {
            break;
        }
        let needed = bytes.len() + n;
        if needed > ORIGINAL_BYTES {
            return Err(Error::Unreadable);
        }
        if needed > bytes.capacity() {
            let capacity = needed.next_power_of_two();
            hold.resize(capacity).map_err(|_| Error::Busy)?;
            bytes
                .try_reserve_exact(capacity - bytes.len())
                .map_err(|_| Error::Busy)?;
        }
        bytes.extend_from_slice(&chunk[..n]);
    }
    decode_sample_budgeted(&bytes, None, MAX_SAMPLE_SECONDS, budget).map_err(|error| match error {
        grooviq_engine::SampleError::Unreadable(_) => Error::Busy,
        _ => Error::Unreadable,
    })
}

#[derive(Default)]
struct Slots(Arc<Mutex<usize>>);
struct Permit(Arc<Mutex<usize>>);

impl Slots {
    fn take(&self, limit: usize) -> Result<Permit, Error> {
        let mut used = lock(&self.0);
        if *used >= limit {
            return Err(Error::Busy);
        }
        *used += 1;
        Ok(Permit(Arc::clone(&self.0)))
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        *lock(&self.0) -= 1;
    }
}

pub trait Output: Send + Sync {
    fn begin(&self) -> Option<u64>;
    fn current(&self, id: u64) -> bool;
    fn play(&self, id: u64, sample: &Arc<SampleBuf>) -> Result<bool, &'static str>;
    fn stop(&self);
}

impl Output for AudioOutput {
    fn begin(&self) -> Option<u64> {
        self.begin_preview()
    }
    fn current(&self, id: u64) -> bool {
        self.preview_current(id)
    }
    fn play(&self, id: u64, sample: &Arc<SampleBuf>) -> Result<bool, &'static str> {
        self.play_preview(id, sample)
    }
    fn stop(&self) {
        self.stop_preview();
    }
}

pub struct Media {
    budget: MediaBudget,
    output: Arc<dyn Output>,
    latest: Mutex<u64>,
    details: Slots,
    previews: Slots,
}

impl Media {
    pub fn new(budget: MediaBudget, output: Arc<dyn Output>) -> Self {
        Self {
            budget,
            output,
            latest: Mutex::new(0),
            details: Slots::default(),
            previews: Slots::default(),
        }
    }

    pub fn latest(&self) -> u64 {
        *lock(&self.latest)
    }

    pub async fn describe(
        &self,
        library: &Library,
        source: Source,
    ) -> Result<LibraryDetail, Error> {
        let index = library.snapshot(source.root, source.revision)?;
        let budget = self.budget.clone();
        let result = self
            .detail_task(DETAIL_LIMIT, move || {
                match decode(&index, source.id, &budget) {
                    Ok(sample) => Ok(summarize(&sample)),
                    Err(Error::Online) => Ok(LibraryDetail::Online),
                    Err(Error::Unreadable) => Ok(LibraryDetail::Unreadable),
                    Err(error) => Err(error),
                }
            })
            .await;
        library.snapshot(source.root, source.revision)?;
        result
    }

    async fn detail_task(
        &self,
        limit: Duration,
        task: impl FnOnce() -> Result<LibraryDetail, Error> + Send + 'static,
    ) -> Result<LibraryDetail, Error> {
        let deadline = Instant::now() + limit;
        let permit = self.details.take(3)?;
        let job = tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            if Instant::now() >= deadline {
                return Err(Error::Timeout);
            }
            task()
        });
        timeout_at(deadline, job)
            .await
            .map_err(|_| Error::Timeout)?
            .map_err(|_| Error::WorkerFailed)?
    }

    // A stop can arrive before its start. Serializing the comparison with the
    // engine call also prevents an old stop from silencing a newer preview.
    pub fn stop(&self, ticket: u64) {
        let mut latest = lock(&self.latest);
        if ticket >= *latest {
            *latest = ticket;
            self.output.stop();
        }
    }

    pub async fn preview(
        &self,
        library: &Library,
        source: Source,
        ticket: u64,
    ) -> Result<(), Error> {
        let index = library.snapshot(source.root, source.revision)?;
        let voice = {
            let mut latest = lock(&self.latest);
            if ticket <= *latest {
                return Err(Error::Superseded);
            }
            *latest = ticket;
            self.output.begin().ok_or(Error::NoDevice)?
        };
        let result = self.listen(library, source, voice, index).await;
        if result.is_err() {
            self.stop(ticket);
        }
        result
    }

    async fn listen(
        &self,
        library: &Library,
        source: Source,
        voice: u64,
        index: Arc<Index>,
    ) -> Result<(), Error> {
        // Keep separate capacity for the new selection while an old drive stalls.
        let permit = self.previews.take(2)?;
        let budget = self.budget.clone();
        let deadline = Instant::now() + PREVIEW_LIMIT;
        let mut job = tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            if Instant::now() >= deadline {
                return Err(Error::Timeout);
            }
            decode(&index, source.id, &budget)
        });
        let sample = loop {
            if !self.output.current(voice) {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(Error::Timeout);
            }
            if let Ok(result) = timeout(POLL, &mut job).await {
                library.snapshot(source.root, source.revision)?;
                if !self.output.current(voice) {
                    return Ok(());
                }
                break result.map_err(|_| Error::WorkerFailed)??;
            }
        };
        loop {
            if !self.output.current(voice) {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(Error::Timeout);
            }
            let offered = library.with_snapshot(source.root, source.revision, |_| {
                self.output.play(voice, &sample)
            })?;
            match offered {
                Ok(true) => break,
                Ok(false) => sleep(Duration::from_millis(4)).await,
                Err(_) if !self.output.current(voice) => return Ok(()),
                Err(_) => return Err(Error::Unreadable),
            }
        }
        drop(sample);
        while self.output.current(voice) {
            library.snapshot(source.root, source.revision)?;
            sleep(POLL).await;
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests;
