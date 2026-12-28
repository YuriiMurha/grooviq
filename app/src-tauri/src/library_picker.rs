//! Native dialog adapter. Run on a blocking worker, never the main thread.

use crate::library::{Error, Library};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

pub(crate) fn choose(app: &AppHandle, library: &Library) -> Result<(), Error> {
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
    library.picked(paths)
}
