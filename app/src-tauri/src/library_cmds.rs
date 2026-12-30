//! Native grants and files stay on the Rust side. No command accepts a path.

use crate::audio_log::{AudioLog, Level};
use crate::library::{Error, Folder, Library, Status};
use crate::library_media::{LibraryDetail, Media, Source};
use grooviq_sound_index::{Category, Limit, SoundId};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, State};

pub struct LibraryState {
    private: Option<PathBuf>,
    resources: Option<(PathBuf, Arc<Mutex<AudioLog>>)>,
    media: Media,
    manager: OnceLock<Library>,
    picker: Mutex<()>,
    search: Mutex<Option<Arc<Search>>>,
}

impl LibraryState {
    pub fn new(
        private: Option<PathBuf>,
        media: Media,
        resources: Option<(PathBuf, Arc<Mutex<AudioLog>>)>,
    ) -> Arc<Self> {
        Arc::new(Self {
            private,
            resources,
            media,
            manager: OnceLock::new(),
            picker: Mutex::new(()),
            search: Mutex::new(None),
        })
    }

    pub(crate) fn loaded(&self) -> Result<&Library, Error> {
        self.manager.get().ok_or(Error::UnknownFolder)
    }

    // Only on a blocking worker. The first call can read settings and acquire
    // the cache writer lock. Concurrent requests share the same initialization.
    fn library(&self) -> &Library {
        self.manager.get_or_init(|| {
            let library = Library::start_private(self.private.as_deref());
            if let Some((dir, log)) = &self.resources
                && library.install_starter(dir).is_err()
            {
                crate::lock(log).push(
                    Level::Warn,
                    "Starter sounds unavailable. Check the installed pack.",
                );
            }
            library
        })
    }
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct LibrarySnapshot {
    folders: Vec<LibraryFolder>,
    restoring: bool,
    ticket: String,
    notice: Option<Error>,
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
struct LibraryFolder {
    id: u32,
    name: String,
    revision: String,
    status: Status,
    sounds: u32,
    scanned: Option<u32>,
    unreadable: u32,
    limits: Vec<&'static str>,
}

impl From<Folder> for LibraryFolder {
    fn from(folder: Folder) -> Self {
        let limits = folder
            .indexed
            .limits
            .iter()
            .map(|limit| match limit {
                Limit::Visits => "visits",
                Limit::Sounds => "sounds",
                Limit::Depth => "depth",
                Limit::Name => "name",
                Limit::Path => "path",
                Limit::Memory => "memory",
            })
            .collect();
        Self {
            id: folder.id,
            name: folder.name,
            revision: folder.revision.to_string(),
            status: folder.status,
            sounds: folder.indexed.sounds as u32,
            scanned: folder.scanning.map(|p| p.sounds as u32),
            unreadable: folder.indexed.unreadable as u32,
            limits,
        }
    }
}

fn decimal(value: &str) -> Option<u64> {
    let n: u64 = value.parse().ok()?;
    (n.to_string() == value).then_some(n)
}

fn sound_id(value: &str) -> Result<SoundId, Error> {
    if value.len() != 32
        || !value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return Err(Error::InvalidId);
    }
    u128::from_str_radix(value, 16)
        .map(|id| SoundId(id.to_be_bytes()))
        .map_err(|_| Error::InvalidId)
}

async fn worker<T: Send + 'static>(
    state: State<'_, Arc<LibraryState>>,
    task: impl FnOnce(&Library) -> Result<T, Error> + Send + 'static,
) -> Result<T, Error> {
    let store = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || task(store.library()))
        .await
        .map_err(|_| Error::WorkerFailed)?
}

#[tauri::command]
pub async fn library_folders(
    state: State<'_, Arc<LibraryState>>,
) -> Result<LibrarySnapshot, Error> {
    let ticket = state.media.latest().to_string();
    worker(state, move |library| {
        let (folders, restoring, notice) = library.overview();
        Ok(LibrarySnapshot {
            folders: folders.into_iter().map(Into::into).collect(),
            restoring,
            ticket,
            notice,
        })
    })
    .await
}

#[tauri::command]
pub async fn library_choose<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<LibraryState>>,
) -> Result<(), Error> {
    let store = Arc::clone(state.inner());
    worker(state, move |library| {
        let Ok(_dialog) = store.picker.try_lock() else {
            return Ok(());
        };
        library.choose(&app)
    })
    .await
}

#[tauri::command]
pub async fn library_remove(
    state: State<'_, Arc<LibraryState>>,
    placements: State<'_, crate::library_place_cmds::PlacementState>,
    root: u32,
) -> Result<(), Error> {
    if root == 0 {
        return Err(Error::UnknownFolder);
    }
    let result = worker(state, move |library| library.remove(root)).await;
    placements.forget_folder(root);
    result
}

#[tauri::command]
pub async fn library_refresh(state: State<'_, Arc<LibraryState>>, root: u32) -> Result<(), Error> {
    worker(state, move |library| library.refresh(root)).await
}

#[tauri::command]
pub async fn library_cancel(state: State<'_, Arc<LibraryState>>, root: u32) -> Result<bool, Error> {
    worker(state, move |library| library.cancel(root)).await
}

#[tauri::command]
pub async fn library_contains(
    state: State<'_, Arc<LibraryState>>,
    root: u32,
    revision: String,
    id: String,
) -> Result<bool, Error> {
    let id = sound_id(&id)?;
    let revision = decimal(&revision).ok_or(Error::StalePage)?;
    worker(state, move |library| {
        Ok(library.snapshot(root, revision)?.contains(id))
    })
    .await
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct LibraryPage {
    revision: String,
    hits: Vec<LibraryHit>,
    next: Option<u32>,
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
struct LibraryHit {
    id: String,
    name: String,
    folder: String,
}

// Different pages of one filter may run together. An obsolete filter still
// waiting for a worker must never scan the index.
#[derive(PartialEq)]
struct Search {
    root: u32,
    revision: u64,
    text: String,
    category: Option<Category>,
}

impl LibraryState {
    fn schedule(&self, search: Search) -> Arc<Search> {
        let mut current = crate::lock(&self.search);
        if let Some(active) = &*current
            && **active == search
        {
            return Arc::clone(active);
        }
        let next = Arc::new(search);
        *current = Some(Arc::clone(&next));
        next
    }
    fn current(&self, search: &Arc<Search>) -> bool {
        crate::lock(&self.search)
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(active, search))
    }
}

#[tauri::command]
pub async fn library_search(
    state: State<'_, Arc<LibraryState>>,
    root: u32,
    revision: String,
    text: String,
    category: String,
    start: u32,
) -> Result<LibraryPage, Error> {
    let revision = decimal(&revision).ok_or(Error::StalePage)?;
    let category = match category.as_str() {
        "All" => None,
        "Drums" => Some(Category::Drums),
        "Bass" => Some(Category::Bass),
        "Loops" => Some(Category::Loops),
        "Voices" => Some(Category::Voices),
        "Effects" => Some(Category::Effects),
        _ => return Err(Error::InvalidQuery),
    };
    if text.len() > grooviq_sound_index::MAX_QUERY_BYTES {
        return Err(Error::InvalidQuery);
    }
    let store = Arc::clone(state.inner());
    let search = store.schedule(Search {
        root,
        revision,
        text,
        category,
    });
    worker(state, move |library| {
        if !store.current(&search) {
            return Err(Error::Superseded);
        }
        let page = library.search(root, revision, &search.text, category, start as usize)?;
        Ok(LibraryPage {
            revision: page.revision.to_string(),
            hits: page
                .hits
                .into_iter()
                .map(|sound| LibraryHit {
                    id: format!("{:032x}", u128::from_be_bytes(sound.id.0)),
                    name: sound.name,
                    folder: sound.folder,
                })
                .collect(),
            next: page.next.map(|n| n as u32),
        })
    })
    .await
}

pub(crate) fn source(root: u32, revision: &str, id: &str) -> Result<Source, Error> {
    Ok(Source {
        root,
        revision: decimal(revision).ok_or(Error::StalePage)?,
        id: sound_id(id)?,
    })
}

fn ticket_id(value: &str) -> Result<u64, Error> {
    decimal(value).filter(|id| *id != 0).ok_or(Error::InvalidId)
}

#[tauri::command]
pub async fn library_describe(
    state: State<'_, Arc<LibraryState>>,
    root: u32,
    revision: String,
    id: String,
) -> Result<LibraryDetail, Error> {
    let source = source(root, &revision, &id)?;
    let library = state.loaded()?;
    state.media.describe(library, source).await
}

#[tauri::command]
pub async fn library_preview(
    state: State<'_, Arc<LibraryState>>,
    root: u32,
    revision: String,
    id: String,
    ticket: String,
) -> Result<(), Error> {
    let source = source(root, &revision, &id)?;
    let library = state.loaded()?;
    state
        .media
        .preview(library, source, ticket_id(&ticket)?)
        .await
}

#[tauri::command]
pub async fn library_stop(
    state: State<'_, Arc<LibraryState>>,
    ticket: String,
) -> Result<(), Error> {
    state.media.stop(ticket_id(&ticket)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library_media::tests::FakeOutput;

    #[test]
    fn absent_pack_is_silent_and_a_broken_manifest_is_logged_once() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().canonicalize().unwrap();
        let log = Arc::new(Mutex::new(AudioLog::default()));
        for invalid in [false, true] {
            if invalid {
                let pack = dir.join("starter-sounds");
                std::fs::create_dir(&pack).unwrap();
                std::fs::write(pack.join("manifest.txt"), "bad").unwrap();
            }
            let store = LibraryState::new(
                Some(dir.join("private")),
                Media::new(Default::default(), Arc::new(FakeOutput::default())),
                Some((dir.clone(), log.clone())),
            );
            for _ in 0..2 {
                let (folders, restoring, notice) = store.library().overview();
                assert!(folders.is_empty() && !restoring && notice.is_none());
            }
            assert_eq!(crate::lock(&log).entries().len(), usize::from(invalid));
        }
    }

    #[test]
    fn only_a_current_filter_can_start_searching_and_its_pages_coexist() {
        let store = LibraryState::new(
            None,
            Media::new(Default::default(), Arc::new(FakeOutput::default())),
            None,
        );
        let query = |text: &str| Search {
            root: 1,
            revision: 1,
            text: text.into(),
            category: None,
        };
        let old = store.schedule(query("kick"));
        let page = store.schedule(query("kick"));
        assert!(store.current(&old) && store.current(&page));
        let next = store.schedule(query("hat"));
        assert!(!store.current(&old) && !store.current(&page));
        assert!(store.current(&next));
        let repeated = store.schedule(query("kick"));
        assert!(!store.current(&old) && store.current(&repeated));
    }

    #[test]
    fn tickets_and_revisions_keep_all_bits_and_reject_aliases() {
        assert_eq!(decimal("18446744073709551615"), Some(u64::MAX));
        for value in ["00", "+1", "-1", " 1", "18446744073709551616"] {
            assert_eq!(decimal(value), None);
        }
        assert_eq!(ticket_id("0"), Err(Error::InvalidId));
        assert_eq!(decimal("0"), Some(0));
    }
}
