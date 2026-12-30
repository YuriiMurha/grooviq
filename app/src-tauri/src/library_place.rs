//! Prepare a browser placement outside the project queue. Only the single-use
//! ticket crosses into publication. The window never supplies a name or path.

use super::{Error, Library, display, lock};
use crate::library_media::{Occupied, Permit, Slots, Source};
use grooviq_engine::{
    MAX_SAMPLE_SECONDS, SampleBuf, SampleError, decode_sample_budgeted,
    media_budget::{MediaBudget, ORIGINAL_BYTES},
    waveform::{PeakBuildError, PeakPyramid},
};
use grooviq_project::{MAX_SONG_TICKS, MAX_STEPS, SampleFile, audio_assets::PreparedAudio};
use grooviq_sound_index::{Index, OpenError, Opened};
use std::io::{self, Read};
use std::path::Path;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use tauri::async_runtime::{self, JoinHandle};
use tokio::time::{Instant, sleep_until, timeout_at};

const PREPARE_LIMIT: Duration = Duration::from_secs(10);
const READY_LIFETIME: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    Append,
    Swap {
        channel: u32,
        stamp: grooviq_project::session::SamplerStamp,
        confirmed: u32,
    },
    Hit {
        pattern: u32,
        step: u32,
    },
    Clip {
        track: u32,
        start_tick: u64,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ticket(pub(crate) u32);

pub enum Prepared {
    Sampler {
        file: SampleFile,
        sample: Arc<SampleBuf>,
    },
    Clip(Arc<PreparedAudio>),
}

#[derive(Debug, PartialEq)]
pub enum Refusal {
    Library(Error),
    ProjectChanged,
    PatternChanged,
    TrackChanged,
    TooLarge,
    TooLong { seconds: f32, limit: f32 },
    DriveUnresponsive,
    Expired,
    Cancelled,
    InvalidTicket,
}

impl From<Error> for Refusal {
    fn from(error: Error) -> Self {
        Self::Library(error)
    }
}

struct Ready {
    media: Prepared,
    expires: Instant,
    timer: JoinHandle<()>,
}

struct Entry {
    ticket: Ticket,
    generation: u64,
    source: Source,
    target: Target,
    cancelled: Arc<AtomicBool>,
    ready: Option<Ready>,
}

impl Drop for Entry {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
        if let Some(ready) = &self.ready {
            ready.timer.abort();
        }
    }
}

#[derive(Default)]
struct State {
    next: u32,
    active: Option<Entry>,
    // Keep only the last expiry, without retaining its media.
    expired: Option<Ticket>,
}

pub struct Preparations {
    state: Arc<Mutex<State>>,
    budget: MediaBudget,
    workers: Slots<2, 4>,
}

pub struct Job<'a> {
    owner: &'a Preparations,
    library: &'a Library,
    ticket: Ticket,
    index: Arc<Index>,
    source: Source,
    clip: bool,
    cancelled: Arc<AtomicBool>,
    deadline: Instant,
    delivered: bool,
    permit: Option<Permit>,
}

impl Preparations {
    pub fn new(session: &grooviq_project::session::Session) -> Self {
        Self::with_budget(session.media_budget())
    }

    fn with_budget(budget: MediaBudget) -> Self {
        Self {
            state: Arc::default(),
            budget,
            workers: Slots::default(),
        }
    }

    // The browser serializes placements. Never let a second caller replace an
    // admitted ticket, including one waiting for its turn in the project queue.
    pub fn begin<'a>(
        &'a self,
        library: &'a Library,
        generation: u64,
        source: Source,
        target: Target,
    ) -> Result<Job<'a>, Refusal> {
        match target {
            Target::Hit { step, .. } if step >= MAX_STEPS => return Err(Refusal::PatternChanged),
            Target::Clip { start_tick, .. } if start_tick >= MAX_SONG_TICKS => {
                return Err(Refusal::TrackChanged);
            }
            _ => {}
        }
        let index = library.snapshot(source.root, source.revision)?;
        let mut state = lock(&self.state);
        if state.active.is_some() {
            return Err(Error::Busy.into());
        }
        let permit = self
            .workers
            .try_take(source.root)
            .map_err(|reason| match reason {
                Occupied::FileAccess => Refusal::DriveUnresponsive,
                Occupied::Busy => Error::Busy.into(),
            })?;
        state.next = state.next.checked_add(1).ok_or(Refusal::InvalidTicket)?;
        let ticket = Ticket(state.next);
        let cancelled = Arc::new(AtomicBool::new(false));
        let clip = matches!(target, Target::Clip { .. });
        state.active = Some(Entry {
            ticket,
            generation,
            source,
            target,
            cancelled: cancelled.clone(),
            ready: None,
        });
        Ok(Job {
            owner: self,
            library,
            ticket,
            index,
            source,
            clip,
            cancelled,
            deadline: Instant::now() + PREPARE_LIMIT,
            delivered: false,
            permit: Some(permit),
        })
    }

    pub fn cancel(&self, ticket: Ticket) {
        let retired = lock(&self.state)
            .active
            .take_if(|entry| entry.ticket == ticket);
        drop(retired);
    }

    pub fn forget_folder(&self, root: u32) {
        let retired = lock(&self.state)
            .active
            .take_if(|entry| entry.source.root == root);
        drop(retired);
    }

    pub fn clear(&self) {
        let retired = lock(&self.state).active.take();
        drop(retired);
    }

    // The callback holds both the caller's project lock and the library state
    // lock. Validate the target and commit there, but never call Library again.
    pub fn publish<T>(
        &self,
        library: &Library,
        generation: u64,
        ticket: Ticket,
        commit: impl FnOnce(Target, Prepared) -> T,
    ) -> Result<T, Refusal> {
        let mut entry = {
            let mut state = lock(&self.state);
            if state.expired == Some(ticket) {
                return Err(Refusal::Expired);
            }
            state
                .active
                .take_if(|e| e.ticket == ticket && e.ready.is_some())
                .ok_or(Refusal::InvalidTicket)?
        };
        let ready = entry.ready.take().unwrap();
        ready.timer.abort();
        if entry.generation != generation {
            return Err(Refusal::ProjectChanged);
        }
        let source = entry.source;
        library.with_snapshot(source.root, source.revision, |_| {
            if Instant::now() >= ready.expires {
                return Err(Refusal::Expired);
            }
            Ok(commit(entry.target.clone(), ready.media))
        })?
    }
}

impl Drop for Job<'_> {
    fn drop(&mut self) {
        if !self.delivered {
            self.owner.cancel(self.ticket);
        }
    }
}

impl Job<'_> {
    #[cfg(test)]
    fn ticket(&self) -> Ticket {
        self.ticket
    }

    pub async fn prepare(self) -> Result<Ticket, Refusal> {
        self.run(READY_LIFETIME, |_| {}, || {}).await
    }

    async fn run(
        mut self,
        lifetime: Duration,
        after_open: impl FnOnce(&Opened<'_>) + Send + 'static,
        after_decode: impl FnOnce() + Send + 'static,
    ) -> Result<Ticket, Refusal> {
        let index = self.index.clone();
        let budget = self.owner.budget.clone();
        let cancelled = self.cancelled.clone();
        let source = self.source;
        let clip = self.clip;
        let deadline = self.deadline;
        let ticket = self.ticket;
        let permit = self.permit.take().unwrap();
        let mut worker = async_runtime::spawn_blocking(move || {
            let check = || {
                if cancelled.load(Ordering::Acquire) {
                    return Err(Refusal::Cancelled);
                }
                if Instant::now() >= deadline {
                    return Err(Error::Timeout.into());
                }
                Ok(())
            };
            check()?;
            permit.reading.store(true, Ordering::Release);
            let opened = index.open_named(source.id).map_err(|error| match error {
                OpenError::OnlineOnly => Error::Online,
                OpenError::MissingRoot => Error::Missing,
                OpenError::Io(e) if e.kind() == io::ErrorKind::NotFound => Error::Gone,
                OpenError::Io(_) => Error::Unreadable,
            })?;
            // Check the verified handle before allocating. The read limit still
            // applies if the file grows after this check.
            if opened.file.metadata().map_err(|_| Error::Unreadable)?.len() > ORIGINAL_BYTES as u64
            {
                return Err(Refusal::TooLarge);
            }
            after_open(&opened);
            let name = display(&opened.name.to_string_lossy());
            let file = read_original(opened.file, name, &budget, check)?;
            permit.reading.store(false, Ordering::Release);
            check()?;
            let hint = Path::new(&file.name).extension().and_then(|s| s.to_str());
            let sample = decode_sample_budgeted(&file.bytes, hint, MAX_SAMPLE_SECONDS, &budget)
                .map_err(sample_error)?;
            after_decode();
            check()?;
            if clip {
                let peaks =
                    PeakPyramid::try_budgeted(sample, &budget).map_err(|reason| match reason {
                        PeakBuildError::Memory(_) => Error::MemoryFull,
                        PeakBuildError::Invalid(_) => Error::Unreadable,
                    })?;
                return Ok(Prepared::Clip(Arc::new(PreparedAudio::from_browser(
                    file, peaks,
                ))));
            }
            Ok(Prepared::Sampler { file, sample })
        });
        // An open on an unavailable disk can outlive the caller. Only this
        // future can deliver the result, and the worker retains its own lease.
        let result: Result<Prepared, Refusal> = loop {
            if self.cancelled.load(Ordering::Acquire) {
                return Err(Refusal::Cancelled);
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(Error::Timeout.into());
            }
            let wake = deadline.min(now + Duration::from_millis(20));
            if let Ok(result) = timeout_at(wake, &mut worker).await {
                if self.cancelled.load(Ordering::Acquire) {
                    return Err(Refusal::Cancelled);
                }
                break result.map_err(|_| Error::WorkerFailed)?;
            }
        };
        self.library.snapshot(source.root, source.revision)?;
        let media = result?;
        if Instant::now() >= deadline {
            return Err(Error::Timeout.into());
        }
        let mut state = lock(&self.owner.state);
        let entry = state
            .active
            .as_mut()
            .filter(|entry| entry.ticket == ticket)
            .ok_or(Refusal::Cancelled)?;
        let expires = Instant::now() + lifetime;
        let owner = Arc::downgrade(&self.owner.state);
        let timer = async_runtime::spawn(async move {
            sleep_until(expires).await;
            if let Some(owner) = owner.upgrade() {
                let mut state = lock(&owner);
                if let Some(expired) = state.active.take_if(|entry| entry.ticket == ticket) {
                    state.expired = Some(ticket);
                    drop(state);
                    drop(expired);
                }
            }
        });
        entry.ready = Some(Ready {
            media,
            expires,
            timer,
        });
        self.delivered = true;
        Ok(ticket)
    }
}

fn sample_error(error: SampleError) -> Refusal {
    match error {
        SampleError::TooLong { seconds, limit } => Refusal::TooLong { seconds, limit },
        // With in-memory input only budget failures produce Unreadable.
        SampleError::Unreadable(_) => Error::MemoryFull.into(),
        _ => Error::Unreadable.into(),
    }
}

fn read_original(
    mut file: impl Read,
    name: String,
    budget: &MediaBudget,
    check: impl Fn() -> Result<(), Refusal>,
) -> Result<SampleFile, Refusal> {
    let mut hold = budget.reserve(0).map_err(|_| Error::MemoryFull)?;
    let mut bytes = Vec::new();
    let mut chunk = [0; 65536];
    loop {
        check()?;
        let n = file.read(&mut chunk).map_err(|_| Error::Unreadable)?;
        if n == 0 {
            break;
        }
        let needed = bytes.len() + n;
        if needed > ORIGINAL_BYTES {
            return Err(Refusal::TooLarge);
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
    let bytes = Arc::new(bytes);
    hold.bind(0, &bytes, bytes.capacity())
        .map_err(|_| Error::MemoryFull)?;
    Ok(SampleFile { name, bytes })
}

#[cfg(test)]
#[path = "library_place/tests.rs"]
mod tests;
