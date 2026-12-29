//! Native sound-folder state. Call startup, picker completion, removal and
//! search on blocking workers. No library operation needs the audio session.

mod folders;
mod picker;
#[path = "library_place.rs"]
pub(crate) mod place;
mod storage;
mod workers;

use folders::{FolderError, Folders};
use grooviq_sound_index::{Cancel, Category, Index, Progress, ScanError};
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};
use std::time::Instant;
use storage::Storage;
use workers::{Activity, Busy, Worker, Workers};

#[derive(Debug, PartialEq, Eq, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(
    feature = "ipc-contract",
    derive(ts_rs::TS),
    ts(rename = "LibraryError")
)]
pub enum Error {
    InvalidFolder,
    TooManyFolders,
    UnknownFolder,
    Storage,
    DamagedSettings,
    OtherInstance,
    CacheCleanup,
    #[serde(rename = "stale")]
    StalePage,
    InvalidId,
    Missing,
    Gone,
    Online,
    Unreadable,
    Busy,
    MemoryFull,
    Timeout,
    NoDevice,
    Superseded,
    WorkerFailed,
    InvalidQuery,
}

impl From<FolderError> for Error {
    fn from(value: FolderError) -> Self {
        match value {
            FolderError::Unknown => Self::UnknownFolder,
            FolderError::Limit => Self::TooManyFolders,
            FolderError::BadSelection => Self::InvalidFolder,
        }
    }
}

#[derive(Debug, PartialEq, Eq, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(
    feature = "ipc-contract",
    derive(ts_rs::TS),
    ts(rename = "LibraryStatus")
)]
pub enum Status {
    Queued,
    Scanning,
    NotAnswering,
    Ready,
    Cancelled,
    Missing,
    Unreadable,
    SaveFailed,
    WorkerFailed,
}

pub struct Folder {
    pub id: u32,
    pub name: String,
    pub revision: u64,
    pub status: Status,
    pub indexed: Progress,
    pub scanning: Option<Progress>,
}

pub(crate) fn display(text: &str) -> String {
    text.chars().map(|c| {
        if c.is_control() || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}') { '\u{fffd}' } else { c }
    }).collect()
}

fn label(root: &Path) -> String {
    if let Some(name) = root.file_name() {
        return display(&name.to_string_lossy());
    }
    #[cfg(windows)]
    if let Some(std::path::Component::Prefix(prefix)) = root.components().next() {
        use std::path::Prefix;
        match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
                return format!("{}:", char::from(letter));
            }
            Prefix::UNC(_, share) | Prefix::VerbatimUNC(_, share) => {
                return display(&share.to_string_lossy());
            }
            _ => {}
        }
    }
    "Root".into()
}

struct List {
    // Explicit refresh also invalidates pictures for audio replaced in place.
    manual: bool,
    index: Arc<Index>,
    revision: u64,
    status: Status,
    scanning: Option<Progress>,
    token: Option<Cancel>,
    // Removal can wait for an accepted save, never for a scan on a missing drive.
    writer: Arc<Mutex<()>>,
}

#[derive(Default)]
struct State {
    folders: Folders,
    starter: Option<(u64, Arc<Index>)>,
    lists: BTreeMap<u32, List>,
    queue: VecDeque<u32>,
    restoring: bool,
    timer: bool,
    notice: Option<Error>,
    workers: Workers,
}

struct Shared {
    storage: Option<Storage>,
    // Settings writes serialize selection changes, independently of status and search.
    edits: Mutex<()>,
    state: Mutex<State>,
    capacity: Condvar,
    #[cfg(test)]
    observe: Box<dyn Fn(u32, Event) + Send + Sync>,
}

pub struct Library(Arc<Shared>);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl State {
    fn install(&mut self, folders: Folders) -> Result<(), Error> {
        for (id, root) in folders.entries() {
            if let std::collections::btree_map::Entry::Vacant(slot) = self.lists.entry(id) {
                slot.insert(List {
                    manual: false,
                    index: Arc::new(Index::new(root).map_err(|_| Error::InvalidFolder)?),
                    revision: 0,
                    status: Status::Queued,
                    scanning: None,
                    token: None,
                    writer: Arc::default(),
                });
                self.queue.push_back(id);
            }
        }
        self.folders = folders;
        Ok(())
    }

    fn cancel(&mut self, id: u32) -> Result<bool, Error> {
        let root = self.folders.root(id)?;
        let list = self.lists.get_mut(&id).ok_or(Error::UnknownFolder)?;
        if let Some(token) = list.token.take() {
            token.cancel();
            self.workers.cancel(root);
        } else if list.status == Status::Queued {
            self.queue.retain(|folder| *folder != id);
        } else {
            return Ok(false);
        }
        list.scanning = None;
        list.status = Status::Cancelled;
        Ok(true)
    }
}

impl Library {
    pub(crate) fn start_private(private: Option<&Path>) -> Self {
        Self::init(
            private,
            #[cfg(test)]
            Box::new(|_, _| {}),
        )
    }

    fn init(
        private: Option<&Path>,
        #[cfg(test)] observe: Box<dyn Fn(u32, Event) + Send + Sync>,
    ) -> Self {
        let storage = private.and_then(|path| Storage::new(path).ok());
        let mut state = State::default();
        if let Some(store) = &storage {
            match store
                .load()
                .map_err(|_| Error::DamagedSettings)
                .and_then(|folders| state.install(folders))
            {
                Ok(()) => {
                    if !store.writable() {
                        state.notice = Some(Error::OtherInstance);
                    } else if Index::retain_caches(
                        &store.cache,
                        state.lists.values().map(|list| list.index.as_ref()),
                    )
                    .is_err()
                    {
                        state.notice = Some(Error::CacheCleanup);
                    }
                }
                _ => {
                    state = State {
                        notice: Some(Error::DamagedSettings),
                        ..State::default()
                    }
                }
            }
        } else {
            state.notice = Some(Error::Storage);
        }
        let cached: Vec<_> = state
            .lists
            .iter()
            .map(|(&id, list)| (id, Arc::clone(&list.index)))
            .collect();
        state.restoring = !cached.is_empty();
        let shared = Arc::new(Shared {
            storage,
            state: Mutex::new(state),
            capacity: Condvar::new(),
            edits: Mutex::new(()),
            #[cfg(test)]
            observe,
        });
        if !cached.is_empty() {
            let owner = Arc::clone(&shared);
            let spawn = std::thread::Builder::new()
                .name("sound-cache".into())
                .spawn(move || {
                    let _finish = Restore(&owner);
                    if let Some(storage) = &owner.storage {
                        for (id, empty) in cached {
                            let Ok(index) = empty.load_cached(&storage.cache, storage.writable())
                            else {
                                continue;
                            };
                            #[cfg(test)]
                            (owner.observe)(id, Event::Restoring);
                            if let Some(list) = lock(&owner.state).lists.get_mut(&id)
                                && list.revision == 0
                                && list.token.is_none()
                            {
                                list.index = Arc::new(index);
                                list.revision += 1;
                            }
                            #[cfg(test)]
                            (owner.observe)(id, Event::Restored);
                        }
                    }
                });
            if spawn.is_err() {
                lock(&shared.state).restoring = false;
                shared.pump();
            }
        }
        Self(shared)
    }

    // Root zero never enters the user's grant list, scan queue or disk cache.
    pub(crate) fn install_starter(&self, resources: &Path) -> std::io::Result<()> {
        let starter = Index::starter(resources)?;
        lock(&self.0.state).starter = starter.map(|(revision, index)| (revision, Arc::new(index)));
        Ok(())
    }

    pub fn notice(&self) -> Option<Error> {
        lock(&self.0.state).notice
    }

    fn writable(&self) -> Result<&Storage, Error> {
        let storage = self.0.storage.as_ref().ok_or(Error::Storage)?;
        if !storage.writable() {
            return Err(Error::OtherInstance);
        }
        Ok(storage)
    }

    fn picked(&self, selection: Option<Vec<PathBuf>>) -> Result<(), Error> {
        let Some(paths) = selection else {
            return Ok(());
        };
        let storage = self.writable()?;
        let roots = paths
            .into_iter()
            .map(|p| storage.selection(p))
            .collect::<Result<_, _>>()?;
        let _edits = lock(&self.0.edits);
        let next = lock(&self.0.state).folders.picked(Some(roots))?;
        if let Some(next) = next {
            let damaged = self.notice() == Some(Error::DamagedSettings);
            storage.save(&next, damaged).map_err(|_| Error::Storage)?;
            let mut state = lock(&self.0.state);
            state.install(next)?;
            if damaged {
                state.notice = None;
            }
            drop(state);
            self.0.pump();
        }
        Ok(())
    }

    pub fn remove(&self, id: u32) -> Result<(), Error> {
        let storage = self.writable()?;
        let _edits = lock(&self.0.edits);
        let next = lock(&self.0.state).folders.without(id)?;
        storage.save(&next, false).map_err(|_| Error::Storage)?;
        let old = {
            let mut state = lock(&self.0.state);
            state.cancel(id)?;
            state.folders = next;
            state.lists.remove(&id).ok_or(Error::UnknownFolder)?
        };
        self.0.capacity.notify_all();
        self.0.pump();
        let _writer = lock(&old.writer);
        if old.index.forget(&storage.cache).is_err() {
            lock(&self.0.state).notice = Some(Error::CacheCleanup);
        }
        Ok(())
    }

    pub fn refresh(&self, id: u32) -> Result<(), Error> {
        let mut state = lock(&self.0.state);
        let list = state.lists.get_mut(&id).ok_or(Error::UnknownFolder)?;
        list.manual = true;
        if list.token.is_some() || list.status == Status::Queued {
            return Ok(());
        }
        list.status = Status::Queued;
        state.queue.push_back(id);
        drop(state);
        self.0.pump();
        Ok(())
    }

    pub fn cancel(&self, id: u32) -> Result<bool, Error> {
        let cancelled = lock(&self.0.state).cancel(id)?;
        if cancelled {
            self.0.capacity.notify_all();
            self.0.pump();
        }
        Ok(cancelled)
    }

    #[cfg(test)]
    pub fn folders(&self) -> Vec<Folder> {
        self.overview().0
    }

    pub fn overview(&self) -> (Vec<Folder>, bool, Option<Error>) {
        let state = lock(&self.0.state);
        let now = Instant::now();
        let mut folders: Vec<_> = state
            .folders
            .entries()
            .map(|(id, root)| {
                let list = &state.lists[&id];
                let status = match state.workers.activity(root, now) {
                    // The index is already usable, but its cache save may still
                    // fail. Keep the panel polling until the worker retires.
                    Activity::Working if list.status == Status::Ready => Status::Scanning,
                    Activity::NotAnswering if list.status == Status::Ready => Status::NotAnswering,
                    Activity::Waiting if list.token.is_some() => Status::Queued,
                    Activity::NotAnswering if list.token.is_some() => Status::NotAnswering,
                    _ => list.status,
                };
                Folder {
                    id,
                    name: label(root),
                    revision: list.revision,
                    status,
                    indexed: list.index.progress(),
                    scanning: list.scanning,
                }
            })
            .collect();
        if let Some((revision, index)) = &state.starter {
            folders.push(Folder {
                id: 0,
                name: "Starter sounds".into(),
                revision: *revision,
                status: Status::Ready,
                indexed: index.progress(),
                scanning: None,
            });
        }
        (folders, state.restoring, state.notice)
    }

    pub fn granted(&self, id: u32) -> Result<(), Error> {
        let state = lock(&self.0.state);
        if id != 0 || state.starter.is_none() {
            state.folders.root(id)?;
        }
        Ok(())
    }

    pub fn snapshot(&self, id: u32, revision: u64) -> Result<Arc<Index>, Error> {
        self.with_snapshot(id, revision, Arc::clone)
    }

    // Placement holds the grant through session validation, history admission
    // and engine publication so a removal or rescan cannot race that edit.
    // File access, decoding, peaks and window notifications stay outside.
    pub fn with_snapshot<T>(
        &self,
        id: u32,
        revision: u64,
        apply: impl FnOnce(&Arc<Index>) -> T,
    ) -> Result<T, Error> {
        let state = lock(&self.0.state);
        let (current, index) = if id == 0 {
            let (version, index) = state.starter.as_ref().ok_or(Error::UnknownFolder)?;
            (*version, index)
        } else {
            let list = state.lists.get(&id).ok_or(Error::UnknownFolder)?;
            (list.revision, &list.index)
        };
        if current != revision {
            return Err(Error::StalePage);
        }
        Ok(apply(index))
    }

    /// Search without holding the manager lock. Cursors never cross snapshots.
    pub fn search(
        &self,
        id: u32,
        revision: u64,
        query: &str,
        category: Option<Category>,
        start: usize,
    ) -> Result<Results, Error> {
        let index = self.snapshot(id, revision)?;
        let page = index
            .search(query, category, start)
            .map_err(|_| Error::InvalidQuery)?;
        let hits = page
            .hits
            .into_iter()
            .map(|hit| Sound {
                id: hit.id,
                name: display(&hit.name),
                folder: display(&hit.folder),
            })
            .collect();
        self.snapshot(id, revision)?;
        Ok(Results {
            revision,
            hits,
            next: page.next,
        })
    }
}

pub struct Sound {
    pub id: grooviq_sound_index::SoundId,
    pub name: String,
    pub folder: String,
}

pub struct Results {
    pub revision: u64,
    pub hits: Vec<Sound>,
    pub next: Option<usize>,
}

impl Drop for Library {
    fn drop(&mut self) {
        let mut state = lock(&self.0.state);
        state.queue.clear();
        for (_, root) in state.folders.clone().entries() {
            state.workers.cancel(root);
        }
        self.0.capacity.notify_all();
        for list in state.lists.values() {
            if let Some(token) = &list.token {
                token.cancel();
            }
        }
    }
}

#[cfg(test)]
#[derive(Clone, Copy, PartialEq, Eq)]
enum Event {
    Restoring,
    Restored,
    Scanning,
    Accepted,
    Saving,
    Settled,
}

// Even an unwinding loader must let refresh jobs start.
struct Restore<'a>(&'a Arc<Shared>);

impl Drop for Restore<'_> {
    fn drop(&mut self) {
        lock(&self.0.state).restoring = false;
        self.0.pump();
    }
}

impl Shared {
    fn admit(&self, worker: &Worker) -> MutexGuard<'_, State> {
        let mut state = lock(&self.state);
        while state.workers.must_wait(worker, Instant::now()) {
            state = self
                .capacity
                .wait_timeout(state, workers::SILENT_AFTER)
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .0;
        }
        state
    }

    fn pump(self: &Arc<Self>) {
        let mut state = lock(&self.state);
        if state.restoring {
            return;
        }
        for _ in 0..state.queue.len() {
            let Some(id) = state.queue.pop_front() else {
                break;
            };
            let Ok(root) = state.folders.root(id).map(Path::to_owned) else {
                continue;
            };
            let worker = match state.workers.start(&root, Instant::now()) {
                Ok(worker) => worker,
                Err(Busy::AllWorkers) => {
                    state.queue.push_front(id);
                    break;
                }
                Err(Busy::Folder) => {
                    state.queue.push_back(id);
                    continue;
                }
            };
            let Some(list) = state.lists.get_mut(&id) else {
                continue;
            };
            let token = Cancel::default();
            list.token = Some(token.clone());
            list.status = Status::Scanning;
            list.scanning = Some(Progress::default());
            let owner = Arc::downgrade(self);
            let spawn = std::thread::Builder::new()
                .name("sound-folder".into())
                .spawn(move || {
                    let job = Job {
                        owner,
                        worker: Some(worker),
                        id,
                    };
                    job.run(token, root);
                    #[cfg(test)]
                    if let Some(shared) = job.owner.upgrade() {
                        (shared.observe)(id, Event::Settled);
                    }
                });
            if spawn.is_err() {
                list.token = None;
                list.scanning = None;
                list.status = Status::WorkerFailed;
            }
        }
        // Only a backlog needs a timer. It holds no grant, thread slot or
        // strong reference to the library while waiting for a stalled drive.
        if !state.queue.is_empty() && !state.timer && state.workers.needs_timer(Instant::now()) {
            let owner = Arc::downgrade(self);
            state.timer = std::thread::Builder::new()
                .name("sound-timeout".into())
                .spawn(move || {
                    std::thread::sleep(workers::SILENT_AFTER);
                    if let Some(shared) = owner.upgrade() {
                        lock(&shared.state).timer = false;
                        shared.pump();
                    }
                })
                .is_ok();
        }
    }
}

struct Job {
    owner: Weak<Shared>,
    worker: Option<Worker>,
    id: u32,
}

impl Drop for Job {
    fn drop(&mut self) {
        let Some(shared) = self.owner.upgrade() else {
            return;
        };
        let mut state = lock(&shared.state);
        if std::thread::panicking()
            && let Some(worker) = &self.worker
            && state.workers.report(worker, Instant::now())
            && let Some(list) = state.lists.get_mut(&self.id)
        {
            list.token = None;
            list.scanning = None;
            list.status = Status::WorkerFailed;
        }
        drop(self.worker.take());
        drop(state);
        shared.capacity.notify_all();
        shared.pump();
    }
}

impl Job {
    fn run(&self, token: Cancel, root: PathBuf) {
        let Some(worker) = &self.worker else { return };
        let id = self.id;
        let report = |progress| {
            let Some(shared) = self.owner.upgrade() else {
                return;
            };
            let mut state = shared.admit(worker);
            if state.workers.report(worker, Instant::now())
                && let Some(list) = state.lists.get_mut(&id)
            {
                list.scanning = Some(progress);
            }
        };
        #[cfg(test)]
        if let Some(shared) = self.owner.upgrade() {
            (shared.observe)(id, Event::Scanning);
        }
        let result = Index::new(&root)
            .map_err(|_| ScanError::Unreadable)
            .and_then(|index| index.scan(&token, report));
        let Some(shared) = self.owner.upgrade() else {
            return;
        };
        // Compare outside the grant lock, then verify the same cached list
        // is still installed and no explicit refresh arrived in the meantime.
        let cached = lock(&shared.state)
            .lists
            .get(&id)
            .filter(|list| list.revision != 0)
            .map(|list| Arc::clone(&list.index));
        let unchanged = cached.filter(|old| result.as_ref().is_ok_and(|new| new.matches(old)));
        let mut state = shared.admit(worker);
        if !state.workers.report(worker, Instant::now()) {
            return;
        }
        let Some(list) = state.lists.get_mut(&id) else {
            return;
        };
        list.token = None;
        list.scanning = None;
        let index = match result.and_then(|pending| pending.accept()) {
            Ok(index) => Arc::new(index),
            Err(error) => {
                list.status = match error {
                    ScanError::NotThere => Status::Missing,
                    ScanError::Unreadable => Status::Unreadable,
                    ScanError::Cancelled => Status::Cancelled,
                };
                return;
            }
        };
        if !list.manual && unchanged.is_some_and(|old| Arc::ptr_eq(&old, &list.index)) {
            list.status = Status::Ready;
            drop(state);
            return;
        }
        let previous = std::mem::replace(&mut list.index, Arc::clone(&index));
        list.revision += 1;
        list.status = Status::Ready;
        let writer = Arc::clone(&list.writer);
        drop(state);
        drop(previous);
        let Some(storage) = shared.storage.as_ref().filter(|s| s.writable()) else {
            return;
        };
        #[cfg(test)]
        (shared.observe)(id, Event::Accepted);
        let _writer = lock(&writer);
        if !lock(&shared.state).lists.contains_key(&id) {
            return;
        }
        #[cfg(test)]
        (shared.observe)(id, Event::Saving);
        if index.save(&storage.cache).is_err()
            && let Some(list) = lock(&shared.state).lists.get_mut(&id)
            && list.status == Status::Ready
        {
            list.status = Status::SaveFailed;
        }
    }
}

#[cfg(test)]
mod tests;
