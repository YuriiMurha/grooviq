//! Prepare a browser placement outside the project queue. Only the single-use
//! ticket crosses into publication. The window never supplies a name or path.

use super::{Error, Library, display, lock};
use crate::library_media::Source;
use grooviq_engine::{
    MAX_SAMPLE_SECONDS, SampleBuf, SampleError, decode_sample_budgeted,
    media_budget::{MediaBudget, ORIGINAL_BYTES},
};
use grooviq_project::{
    MAX_SONG_TICKS, MAX_STEPS, SampleFile,
    audio_assets::{AssetError, AudioAssets, PreparedAudio},
};
use grooviq_sound_index::{Index, OpenError, Opened};
use std::io::{self, Read};
use std::path::Path;
use std::sync::{
    Arc, Mutex, OnceLock, Weak,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use tauri::async_runtime::{self, JoinHandle};
use tokio::time::{Instant, sleep_until, timeout_at};

const PREPARE_LIMIT: Duration = Duration::from_secs(10);
const READY_LIFETIME: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Target {
    Append,
    Hit { pattern: u32, step: u32 },
    Clip { track: u32, start_tick: u64 },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ticket(u32);

pub enum Prepared {
    Sampler {
        file: SampleFile,
        sample: Arc<SampleBuf>,
    },
    Clip(Arc<PreparedAudio>),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    Library(Error),
    ProjectChanged,
    PatternChanged,
    TrackChanged,
    TooLarge,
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
    index: Weak<Index>,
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
    // Cancellation must not free a place while the disk still owns the worker.
    workers: Vec<(u32, Weak<AtomicBool>)>,
}

pub struct Preparations {
    state: Arc<Mutex<State>>,
    budget: MediaBudget,
    // Use a separate import lane so browser jobs cannot supersede a Playlist
    // file drop with the same import key. Both use the project media budget.
    assets: Arc<OnceLock<AudioAssets>>,
}

pub struct Job<'a> {
    owner: &'a Preparations,
    library: &'a Library,
    ticket: Ticket,
    index: Arc<Index>,
    source: Source,
    target: Target,
    cancelled: Arc<AtomicBool>,
    deadline: Instant,
    delivered: bool,
}

impl Preparations {
    pub fn new(budget: MediaBudget) -> Self {
        Self {
            state: Arc::default(),
            budget,
            assets: Arc::default(),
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
        state.workers.retain(|(_, token)| token.strong_count() > 0);
        if state.active.is_some()
            || state.workers.len() >= 4
            || state
                .workers
                .iter()
                .filter(|(root, _)| *root == source.root)
                .count()
                >= 2
        {
            return Err(Error::Busy.into());
        }
        state.next = state.next.checked_add(1).ok_or(Refusal::InvalidTicket)?;
        let ticket = Ticket(state.next);
        let cancelled = Arc::new(AtomicBool::new(false));
        state
            .workers
            .push((source.root, Arc::downgrade(&cancelled)));
        state.active = Some(Entry {
            ticket,
            generation,
            source,
            index: Arc::downgrade(&index),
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
            target,
            cancelled,
            deadline: Instant::now() + PREPARE_LIMIT,
            delivered: false,
        })
    }

    pub fn cancel(&self, ticket: Ticket) {
        let retired = lock(&self.state)
            .active
            .take_if(|entry| entry.ticket == ticket);
        drop(retired);
    }

    pub fn clear(&self) {
        let retired = lock(&self.state).active.take();
        drop(retired);
    }

    // Called with the current project locked. The caller validates the captured
    // target against that project and commits the edit inside this callback.
    pub fn publish<T>(
        &self,
        library: &Library,
        generation: u64,
        ticket: Ticket,
        commit: impl FnOnce(Target, Prepared) -> T,
    ) -> Result<T, Refusal> {
        let mut entry = lock(&self.state)
            .active
            .take_if(|e| e.ticket == ticket && e.ready.is_some())
            .ok_or(Refusal::InvalidTicket)?;
        let ready = entry.ready.take().unwrap();
        ready.timer.abort();
        if entry.generation != generation {
            return Err(Refusal::ProjectChanged);
        }
        let source = entry.source;
        library.with_snapshot(source.root, source.revision, |index| {
            if Instant::now() >= ready.expires {
                return Err(Refusal::InvalidTicket);
            }
            if !entry.index.ptr_eq(&Arc::downgrade(index)) {
                return Err(Error::StalePage.into());
            }
            Ok(commit(entry.target, ready.media))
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
    pub fn ticket(&self) -> Ticket {
        self.ticket
    }

    pub async fn prepare(self) -> Result<Ticket, Refusal> {
        self.run(READY_LIFETIME, |_| {}).await
    }

    async fn run(
        mut self,
        lifetime: Duration,
        after_open: impl FnOnce(&Opened<'_>) + Send + 'static,
    ) -> Result<Ticket, Refusal> {
        let index = self.index.clone();
        let budget = self.owner.budget.clone();
        let assets = self.owner.assets.clone();
        let cancelled = self.cancelled.clone();
        let source = self.source;
        let target = self.target;
        let deadline = self.deadline;
        let ticket = self.ticket;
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
            let opened = index.open_named(source.id).map_err(|error| match error {
                OpenError::OnlineOnly => Error::Online,
                OpenError::MissingRoot => Error::Missing,
                OpenError::Io(e) if e.kind() == io::ErrorKind::NotFound => Error::Gone,
                OpenError::Io(_) => Error::Unreadable,
            })?;
            after_open(&opened);
            let name = display(&opened.name.to_string_lossy());
            let file = read_original(opened.file, name, &budget, check)?;
            check()?;
            if matches!(target, Target::Clip { .. }) {
                let assets = assets.get_or_init(|| AudioAssets::with_budget(budget.clone()));
                let request = assets
                    .submit_cancellable(0, ticket.0, u64::from(ticket.0), file, cancelled.clone())
                    .map_err(asset_error)?;
                return request.receive().map(Prepared::Clip).map_err(asset_error);
            }
            let hint = Path::new(&file.name).extension().and_then(|s| s.to_str());
            let sample = decode_sample_budgeted(&file.bytes, hint, MAX_SAMPLE_SECONDS, &budget)
                .map_err(|error| match error {
                    SampleError::TooLong { .. } => Refusal::TooLarge,
                    SampleError::Unreadable(_) => Error::MemoryFull.into(),
                    _ => Error::Unreadable.into(),
                })?;
            Ok(Prepared::Sampler { file, sample })
        });
        // An open on an unavailable disk can outlive the caller. Only this
        // future can deliver the result, and the worker retains its own lease.
        let result = loop {
            if self.cancelled.load(Ordering::Acquire) {
                return Err(Refusal::Cancelled);
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(Error::Timeout.into());
            }
            let wake = deadline.min(now + Duration::from_millis(20));
            if let Ok(result) = timeout_at(wake, &mut worker).await {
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
                let expired = lock(&owner).active.take_if(|entry| entry.ticket == ticket);
                drop(expired);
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

fn asset_error(error: AssetError) -> Refusal {
    match error {
        AssetError::Busy => Error::Busy.into(),
        AssetError::Cancelled => Refusal::Cancelled,
        AssetError::TooLarge => Refusal::TooLarge,
        AssetError::Decode(message)
            if message == grooviq_engine::media_budget::MediaLimit.to_string() =>
        {
            Error::MemoryFull.into()
        }
        AssetError::Decode(_) => Error::Unreadable.into(),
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
