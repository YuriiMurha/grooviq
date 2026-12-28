//! Native sound-folder state. Call startup, picker completion, removal and
//! search on blocking workers. No library operation needs the audio session.

mod folders;
mod storage;
mod workers;

use folders::{FolderError, Folders};
use grooviq_sound_index::{Cancel, Category, Index, Progress, ScanError, Source};
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;
use storage::Storage;
use workers::{Activity, Busy, Worker, Workers};

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    InvalidFolder,
    TooManyFolders,
    UnknownFolder,
    Storage,
    CacheCleanup,
    StalePage,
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

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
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

#[derive(Clone, Copy)]
enum Mode {
    Restore,
    Refresh,
}

struct List {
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
    lists: BTreeMap<u32, List>,
    queue: VecDeque<(u32, Mode)>,
    workers: Workers,
}

struct Shared {
    storage: Storage,
    // Settings writes serialize selection changes, independently of status and search.
    edits: Mutex<()>,
    state: Mutex<State>,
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
    fn install(&mut self, folders: Folders) {
        for (id, root) in folders.entries() {
            if let std::collections::btree_map::Entry::Vacant(slot) = self.lists.entry(id) {
                slot.insert(List {
                    index: Arc::new(Index::new(root).expect("validated native folder")),
                    revision: 0,
                    status: Status::Queued,
                    scanning: None,
                    token: None,
                    writer: Arc::default(),
                });
                self.queue.push_back((id, Mode::Restore));
            }
        }
        self.folders = folders;
    }

    fn cancel(&mut self, id: u32) -> Result<bool, Error> {
        let root = self.folders.root(id)?;
        let list = self.lists.get_mut(&id).ok_or(Error::UnknownFolder)?;
        if let Some(token) = list.token.take() {
            token.cancel();
            self.workers.cancel(root);
        } else if list.status == Status::Queued {
            self.queue.retain(|(folder, _)| *folder != id);
        } else {
            return Ok(false);
        }
        list.scanning = None;
        list.status = Status::Cancelled;
        Ok(true)
    }
}

impl Library {
    pub fn start(private: &Path) -> Result<Self, Error> {
        Self::init(
            private,
            #[cfg(test)]
            Box::new(|_, _| {}),
        )
    }

    fn init(
        private: &Path,
        #[cfg(test)] observe: Box<dyn Fn(u32, Event) + Send + Sync>,
    ) -> Result<Self, Error> {
        let storage = Storage::new(private).map_err(|_| Error::Storage)?;
        let mut state = State::default();
        state.install(storage.load().map_err(|_| Error::Storage)?);
        let shared = Arc::new(Shared {
            storage,
            state: Mutex::new(state),
            edits: Mutex::new(()),
            #[cfg(test)]
            observe,
        });
        shared.pump();
        Ok(Self(shared))
    }

    /// Only the native picker adapter may supply paths. Cancellation writes nothing.
    pub fn picked(&self, selection: Option<Vec<PathBuf>>) -> Result<(), Error> {
        let Some(paths) = selection else {
            return Ok(());
        };
        let roots = paths
            .into_iter()
            .map(|p| self.0.storage.selection(p))
            .collect::<Result<_, _>>()?;
        let _edits = lock(&self.0.edits);
        let next = lock(&self.0.state).folders.picked(Some(roots))?;
        if let Some(next) = next {
            self.0.storage.save(&next).map_err(|_| Error::Storage)?;
            lock(&self.0.state).install(next);
            self.0.pump();
        }
        Ok(())
    }

    pub fn remove(&self, id: u32) -> Result<(), Error> {
        let _edits = lock(&self.0.edits);
        let next = lock(&self.0.state).folders.without(id)?;
        self.0.storage.save(&next).map_err(|_| Error::Storage)?;
        let old = {
            let mut state = lock(&self.0.state);
            state.cancel(id)?;
            state.folders = next;
            state.lists.remove(&id).ok_or(Error::UnknownFolder)?
        };
        let _writer = lock(&old.writer);
        old.index
            .forget(&self.0.storage.cache)
            .map_err(|_| Error::CacheCleanup)
    }

    pub fn refresh(&self, id: u32) -> Result<(), Error> {
        let mut state = lock(&self.0.state);
        let list = state.lists.get_mut(&id).ok_or(Error::UnknownFolder)?;
        if list.token.is_some() || list.status == Status::Queued {
            return Ok(());
        }
        list.status = Status::Queued;
        state.queue.push_back((id, Mode::Refresh));
        drop(state);
        self.0.pump();
        Ok(())
    }

    pub fn cancel(&self, id: u32) -> Result<bool, Error> {
        lock(&self.0.state).cancel(id)
    }

    pub fn folders(&self) -> Vec<Folder> {
        let state = lock(&self.0.state);
        let now = Instant::now();
        state
            .folders
            .entries()
            .map(|(id, root)| {
                let list = &state.lists[&id];
                let status = if list.token.is_some()
                    && state.workers.activity(root, now) == Activity::NotAnswering
                {
                    Status::NotAnswering
                } else {
                    list.status
                };
                Folder {
                    id,
                    name: root
                        .file_name()
                        .unwrap_or(root.as_os_str())
                        .to_string_lossy()
                        .into_owned(),
                    revision: list.revision,
                    status,
                    indexed: list.index.progress(),
                    scanning: list.scanning,
                }
            })
            .collect()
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
        let snapshot = || {
            let state = lock(&self.0.state);
            let list = state.lists.get(&id).ok_or(Error::UnknownFolder)?;
            if list.revision != revision {
                return Err(Error::StalePage);
            }
            Ok(Arc::clone(&list.index))
        };
        let index = snapshot()?;
        let page = index
            .search(query, category, start)
            .map_err(|_| Error::InvalidQuery)?;
        let hits = page
            .hits
            .into_iter()
            .map(|hit| Sound {
                id: hit.id,
                name: hit.name.into_owned(),
                folder: hit.folder.into_owned(),
            })
            .collect();
        snapshot()?;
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
    Scanning,
    Saving,
}

impl Shared {
    fn pump(self: &Arc<Self>) {
        let mut state = lock(&self.state);
        for _ in 0..state.queue.len() {
            let (id, mode) = state.queue.pop_front().unwrap();
            let root = state.folders.root(id).unwrap().to_owned();
            let worker = match state.workers.start(&root, Instant::now()) {
                Ok(worker) => worker,
                Err(Busy::AllWorkers) => {
                    state.queue.push_front((id, mode));
                    break;
                }
                Err(Busy::Folder) => {
                    state.queue.push_back((id, mode));
                    continue;
                }
            };
            let list = state.lists.get_mut(&id).unwrap();
            let token = Cancel::default();
            list.token = Some(token.clone());
            list.status = Status::Scanning;
            list.scanning = Some(Progress::default());
            let shared = Arc::clone(self);
            let spawn = std::thread::Builder::new()
                .name("sound-folder".into())
                .spawn(move || {
                    shared.run(id, &worker, mode, token, root);
                    drop(worker);
                    shared.pump();
                });
            if spawn.is_err() {
                list.token = None;
                list.scanning = None;
                list.status = Status::WorkerFailed;
            }
        }
    }

    fn run(&self, id: u32, worker: &Worker, mode: Mode, mut token: Cancel, root: PathBuf) {
        let empty = Index::new(&root).expect("validated native folder");
        let report = |progress| {
            let mut state = lock(&self.state);
            if state.workers.report(worker, Instant::now())
                && let Some(list) = state.lists.get_mut(&id)
            {
                list.scanning = Some(progress);
            }
        };
        let mut restore = matches!(mode, Mode::Restore);
        loop {
            let result = if restore {
                empty.load_or_scan(&self.storage.cache, &token, report)
            } else {
                #[cfg(test)]
                (self.observe)(id, Event::Scanning);
                empty
                    .scan(&token, report)
                    .map(|pending| (pending, Source::Scan))
            };
            let mut state = lock(&self.state);
            if !state.workers.report(worker, Instant::now()) {
                return;
            }
            let Some(list) = state.lists.get_mut(&id) else {
                return;
            };
            let (pending, source) = match result {
                Ok(result) => result,
                Err(error) => {
                    list.token = None;
                    list.scanning = None;
                    list.status = match error {
                        ScanError::NotThere => Status::Missing,
                        ScanError::Unreadable => Status::Unreadable,
                        ScanError::Cancelled => Status::Cancelled,
                    };
                    return;
                }
            };
            let Ok(index) = pending.accept() else { return };
            let index = Arc::new(index);
            let previous = std::mem::replace(&mut list.index, Arc::clone(&index));
            list.revision += 1;
            if source == Source::Cache {
                // Publish immediately, then refresh under the same worker lease.
                token = Cancel::default();
                list.token = Some(token.clone());
                list.scanning = Some(Progress::default());
                restore = false;
                drop(state);
                drop(previous);
                continue;
            }

            list.token = None;
            list.scanning = None;
            list.status = Status::Ready;
            let writer = Arc::clone(&list.writer);
            drop(state);
            drop(previous);
            // The folder lease covers saving too. A refresh queued during
            // this write cannot accept or persist a newer snapshot ahead of it.
            let _writer = lock(&writer);
            if !lock(&self.state).lists.contains_key(&id) {
                return;
            }
            #[cfg(test)]
            (self.observe)(id, Event::Saving);
            if index.save(&self.storage.cache).is_err()
                && let Some(list) = lock(&self.state).lists.get_mut(&id)
                && list.status == Status::Ready
            {
                list.status = Status::SaveFailed;
            }
            return;
        }
    }
}

#[cfg(test)]
mod tests;
