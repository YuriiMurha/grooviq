//! Native dialog adapter. Run on a blocking worker, never the main thread.

use super::{Error, Library};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

impl Library {
    pub fn choose<R: tauri::Runtime>(&self, app: &AppHandle<R>) -> Result<(), Error> {
        self.writable()?;
        #[cfg(test)]
        if let Some(picker) = tauri::Manager::try_state::<TestPicker>(app) {
            return self.picked((picker.0)());
        }
        let selection = app
            .dialog()
            .file()
            .set_title("Choose sound folders")
            .blocking_pick_folders();
        let paths = selection
            .map(|files| {
                files
                    .into_iter()
                    .map(|file| file.into_path().map_err(|_| Error::InvalidFolder))
                    .collect::<Result<Vec<_>, _>>()
            })
            .transpose()?;
        self.picked(paths)
    }
}

#[cfg(test)]
pub(super) struct TestPicker(pub Box<dyn Fn() -> Option<Vec<std::path::PathBuf>> + Send + Sync>);
