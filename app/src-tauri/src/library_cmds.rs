//! Native grants and files stay on the Rust side. No command accepts a path.

use crate::library::{Error, Folder, Library, Status};
use grooviq_sound_index::{Category, Limit, SoundId};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use tauri::{AppHandle, State};

pub struct LibraryState {
    private: Option<PathBuf>,
    manager: OnceLock<Library>,
}

impl LibraryState {
    pub fn new(private: Option<PathBuf>) -> Arc<Self> {
        Arc::new(Self {
            private,
            manager: OnceLock::new(),
        })
    }

    // Only on a blocking worker. The first call can read settings and acquire
    // the cache writer lock. Concurrent requests share the same initialization.
    fn library(&self) -> &Library {
        self.manager
            .get_or_init(|| Library::start_private(self.private.as_deref()))
    }
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct LibrarySnapshot {
    folders: Vec<LibraryFolder>,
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

fn error_code(error: Error) -> String {
    if error == Error::StalePage {
        return "stale".into();
    }
    serde_json::to_value(error)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "workerFailed".into())
}

fn decimal(value: &str) -> Option<u64> {
    let n: u64 = value.parse().ok()?;
    (n.to_string() == value).then_some(n)
}

fn sound_id(value: &str) -> Result<SoundId, String> {
    if value.len() != 32
        || !value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return Err("invalidId".into());
    }
    u128::from_str_radix(value, 16)
        .map(|id| SoundId(id.to_be_bytes()))
        .map_err(|_| "invalidId".into())
}

async fn worker<T: Send + 'static>(
    state: State<'_, Arc<LibraryState>>,
    task: impl FnOnce(&Library) -> Result<T, Error> + Send + 'static,
) -> Result<T, String> {
    let store = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || task(store.library()))
        .await
        .map_err(|_| "workerFailed".to_owned())?
        .map_err(error_code)
}

#[tauri::command]
pub async fn library_folders(
    state: State<'_, Arc<LibraryState>>,
) -> Result<LibrarySnapshot, String> {
    worker(state, |library| {
        Ok(LibrarySnapshot {
            folders: library.folders().into_iter().map(Into::into).collect(),
            notice: library.notice(),
        })
    })
    .await
}

#[tauri::command]
pub async fn library_choose(
    app: AppHandle,
    state: State<'_, Arc<LibraryState>>,
) -> Result<(), String> {
    worker(state, move |library| library.choose(&app)).await
}

#[tauri::command]
pub async fn library_remove(state: State<'_, Arc<LibraryState>>, root: u32) -> Result<(), String> {
    worker(state, move |library| library.remove(root)).await
}

#[tauri::command]
pub async fn library_refresh(state: State<'_, Arc<LibraryState>>, root: u32) -> Result<(), String> {
    worker(state, move |library| library.refresh(root)).await
}

#[tauri::command]
pub async fn library_cancel(
    state: State<'_, Arc<LibraryState>>,
    root: u32,
) -> Result<bool, String> {
    worker(state, move |library| library.cancel(root)).await
}

#[tauri::command]
pub async fn library_contains(
    state: State<'_, Arc<LibraryState>>,
    root: u32,
    revision: String,
    id: String,
) -> Result<bool, String> {
    let id = sound_id(&id)?;
    let revision = decimal(&revision).ok_or("stale")?;
    worker(state, move |library| {
        let found = library.snapshot(root, revision)?.contains(id);
        library.snapshot(root, revision)?;
        Ok(found)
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

#[tauri::command]
pub async fn library_search(
    state: State<'_, Arc<LibraryState>>,
    root: u32,
    revision: String,
    text: String,
    category: String,
    start: u32,
) -> Result<LibraryPage, String> {
    let revision = decimal(&revision).ok_or("stale")?;
    let category = match category.as_str() {
        "All" => None,
        "Drums" => Some(Category::Drums),
        "Bass" => Some(Category::Bass),
        "Loops" => Some(Category::Loops),
        "Voices" => Some(Category::Voices),
        "Effects" => Some(Category::Effects),
        _ => return Err("invalidQuery".into()),
    };
    worker(state, move |library| {
        let page = library.search(root, revision, &text, category, start as usize)?;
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
