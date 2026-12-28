//! Native dialog adapter. Run on a blocking worker, never the main thread.

use super::{Error, Library};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

impl Library {
    pub fn choose(&self, app: &AppHandle) -> Result<(), Error> {
        self.writable()?;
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
