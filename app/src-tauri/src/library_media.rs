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
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use tokio::time::{Instant, sleep, timeout, timeout_at};

const DETAIL_BYTES: usize = 512 * 1024 * 1024;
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

#[cfg(test)]
type ObserveOpen = Arc<dyn Fn(SoundId) + Send + Sync>;

fn decode(
    #[cfg(test)] observe: ObserveOpen,
    index: &Index,
    id: SoundId,
    budget: &MediaBudget,
    wanted: impl Fn() -> Result<(), Error>,
) -> Result<Arc<SampleBuf>, Error> {
    wanted()?;
    #[cfg(test)]
    observe(id);
    let file = index.open(id).map_err(|error| match error {
        OpenError::OnlineOnly => Error::Online,
        OpenError::MissingRoot => Error::Missing,
        OpenError::Io(error) if error.kind() == io::ErrorKind::NotFound => Error::Gone,
        OpenError::Io(_) => Error::Unreadable,
    })?;
    read_sample(file, budget, wanted)
}

fn read_sample(
    mut file: impl Read,
    budget: &MediaBudget,
    wanted: impl Fn() -> Result<(), Error>,
) -> Result<Arc<SampleBuf>, Error> {
    // Check growth while reading the same verified handle. No second open by name.
    let mut hold = budget.reserve(0).map_err(|_| Error::MemoryFull)?;
    let mut bytes = Vec::new();
    let mut chunk = [0; 65536];
    loop {
        wanted()?;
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
            hold.resize(capacity).map_err(|_| Error::MemoryFull)?;
            bytes
                .try_reserve_exact(capacity - bytes.len())
                .map_err(|_| Error::MemoryFull)?;
        }
        bytes.extend_from_slice(&chunk[..n]);
    }
    wanted()?;
    decode_sample_budgeted(&bytes, None, MAX_SAMPLE_SECONDS, budget).map_err(|error| match error {
        grooviq_engine::SampleError::Unreadable(_) => Error::MemoryFull,
        _ => Error::Unreadable,
    })
}

// The list is tiny (at most six workers). Each entry belongs to a worker,
// not its caller, so timeout and cancellation cannot manufacture capacity.
struct Slot {
    root: u32,
    reading: Arc<AtomicBool>,
}

#[derive(Default)]
pub(crate) struct Slots<const PER_FOLDER: usize, const TOTAL: usize>(Arc<Mutex<Vec<Slot>>>);
pub(crate) struct Permit {
    slots: Arc<Mutex<Vec<Slot>>>,
    pub(crate) reading: Arc<AtomicBool>,
}

pub(crate) enum Occupied {
    FileAccess,
    Busy,
}

impl<const PER_FOLDER: usize, const TOTAL: usize> Slots<PER_FOLDER, TOTAL> {
    fn take(&self, root: u32) -> Result<Permit, Error> {
        self.try_take(root).map_err(|_| Error::Busy)
    }

    pub(crate) fn try_take(&self, root: u32) -> Result<Permit, Occupied> {
        let mut used = lock(&self.0);
        let folder_full = used.iter().filter(|s| s.root == root).count() >= PER_FOLDER;
        if folder_full || used.len() >= TOTAL {
            // When this folder is full, releasing another folder cannot help it.
            let mut blocking = used.iter().filter(|s| !folder_full || s.root == root);
            return Err(if blocking.all(|s| s.reading.load(Ordering::Acquire)) {
                Occupied::FileAccess
            } else {
                Occupied::Busy
            });
        }
        let reading = Arc::new(AtomicBool::new(false));
        used.push(Slot {
            root,
            reading: reading.clone(),
        });
        Ok(Permit {
            slots: Arc::clone(&self.0),
            reading,
        })
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        let mut slots = lock(&self.slots);
        let at = slots
            .iter()
            .position(|s| Arc::ptr_eq(&s.reading, &self.reading))
            .unwrap();
        slots.swap_remove(at);
    }
}

fn before(deadline: Instant) -> Result<(), Error> {
    if Instant::now() >= deadline {
        Err(Error::Timeout)
    } else {
        Ok(())
    }
}

type DetailJob = tauri::async_runtime::JoinHandle<Result<LibraryDetail, Error>>;

async fn await_detail(job: DetailJob, deadline: Instant) -> Result<LibraryDetail, Error> {
    timeout_at(deadline, job)
        .await
        .map_err(|_| Error::Timeout)?
        .map_err(|_| Error::WorkerFailed)?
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
    #[cfg(test)]
    pub(crate) on_open: ObserveOpen,
    budget: MediaBudget,
    output: Arc<dyn Output>,
    latest: Mutex<u64>,
    detail_budget: MediaBudget,
    details: Slots<3, 6>,
    previews: Slots<2, 4>,
}

impl Media {
    pub fn new(budget: MediaBudget, output: Arc<dyn Output>) -> Self {
        Self {
            #[cfg(test)]
            on_open: Arc::new(|_| {}),
            budget,
            output,
            latest: Mutex::new(0),
            detail_budget: MediaBudget::with_limit(DETAIL_BYTES),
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
        let budget = self.detail_budget.clone();
        let deadline = Instant::now() + DETAIL_LIMIT;
        #[cfg(test)]
        let observe = Arc::clone(&self.on_open);
        let job = self.start_detail(source.root, move || {
            match decode(
                #[cfg(test)]
                observe,
                &index,
                source.id,
                &budget,
                || before(deadline),
            ) {
                Ok(sample) => {
                    before(deadline)?;
                    Ok(summarize(&sample))
                }
                Err(Error::Online) => Ok(LibraryDetail::Online),
                Err(Error::Unreadable) => Ok(LibraryDetail::Unreadable),
                Err(error) => Err(error),
            }
        })?;
        let result = await_detail(job, deadline).await;
        library.snapshot(source.root, source.revision)?;
        result
    }

    fn start_detail(
        &self,
        root: u32,
        task: impl FnOnce() -> Result<LibraryDetail, Error> + Send + 'static,
    ) -> Result<DetailJob, Error> {
        let permit = self.details.take(root)?;
        Ok(tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            task()
        }))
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
        let permit = self.previews.take(source.root)?;
        let output = Arc::downgrade(&self.output);
        let budget = self.budget.clone();
        let deadline = Instant::now() + PREVIEW_LIMIT;
        #[cfg(test)]
        let observe = Arc::clone(&self.on_open);
        let mut job = tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            decode(
                #[cfg(test)]
                observe,
                &index,
                source.id,
                &budget,
                || {
                    before(deadline)?;
                    if output.upgrade().is_some_and(|out| out.current(voice)) {
                        Ok(())
                    } else {
                        Err(Error::Superseded)
                    }
                },
            )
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
        // The output now owns the decoded bytes. Rescans and disconnected
        // drives do not cut them short. Removing the grant still does.
        while self.output.current(voice) {
            library.granted(source.root)?;
            sleep(POLL).await;
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests;
