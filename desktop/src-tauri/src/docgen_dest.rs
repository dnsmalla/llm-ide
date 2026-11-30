//! Persistent Doc Gen output folder, chosen only through the host's folder picker.
//!
//! The webview never supplies an absolute path. The chosen directory is stored in the app's private data dir
//! (0600) and every save is a single, sanitized filename inside it. A save never follows a symlink and never
//! overwrites a file without the hash returned by the previous write.
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};

pub use llmide_workspace_core::docgen::ExternalSaved;
use llmide_workspace_core::docgen::write_one;

use crate::fs_ops::FsError;

const FILE: &str = "docgen-destination.json";

static DIR: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Destination {
    pub name: String,
}

#[derive(Deserialize, Serialize)]
struct Stored {
    dir: String,
}

fn config_path() -> Option<PathBuf> {
    let base = crate::fsutil::desktop_data_dir().ok()?;
    let dir = crate::fsutil::private_dir(&base).ok()?;
    Some(dir.join(FILE))
}

fn load() -> Option<PathBuf> {
    let text = std::fs::read_to_string(config_path()?).ok()?;
    let stored: Stored = serde_json::from_str(&text).ok()?;
    Some(PathBuf::from(stored.dir))
}

fn state() -> &'static Mutex<Option<PathBuf>> {
    DIR.get_or_init(|| Mutex::new(load()))
}

fn current() -> Option<PathBuf> {
    let mut slot = state().lock().ok()?;
    if slot.is_none() { *slot = load(); }
    slot.clone()
}

fn set_current(path: Option<&Path>) -> Result<(), String> {
    let mut slot = state().lock().map_err(|_| "destination state unavailable".to_string())?;
    match path {
        Some(p) => {
            let body = serde_json::to_vec(&Stored { dir: p.to_string_lossy().into_owned() }).map_err(|e| e.to_string())?;
            if let Some(file) = config_path() { crate::fsutil::write_private_atomic(&file, &body, 4096)?; }
            *slot = Some(p.to_path_buf());
        }
        None => {
            if let Some(file) = config_path() {
                match std::fs::remove_file(&file) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(format!("cannot clear the output folder: {e}")),
                }
            }
            *slot = None;
        }
    }
    Ok(())
}

fn name_of(path: &Path) -> String {
    path.file_name().and_then(|n| n.to_str()).map(str::to_string).unwrap_or_else(|| "Folder".into())
}

#[tauri::command]
pub async fn docgen_destination_status() -> Result<Option<Destination>, FsError> {
    Ok(current().map(|p| Destination { name: name_of(&p) }))
}

#[tauri::command]
pub async fn docgen_destination_pick() -> Result<Option<Destination>, FsError> {
    let Some(folder) = rfd::AsyncFileDialog::new().set_title("Choose output folder").pick_folder().await else { return Ok(None); };
    let path = folder.path().to_path_buf();
    let canonical = std::fs::canonicalize(&path).map_err(|e| FsError { code: "not_found", message: format!("cannot use that folder: {e}") })?;
    if !canonical.is_dir() { return Err(FsError { code: "invalid_path", message: "choose a folder".into() }); }
    set_current(Some(&canonical)).map_err(|e| FsError { code: "io", message: e })?;
    Ok(Some(Destination { name: name_of(&canonical) }))
}

#[tauri::command]
pub async fn docgen_destination_clear() -> Result<(), FsError> {
    set_current(None).map_err(|e| FsError { code: "io", message: e })
}

#[tauri::command]
pub async fn docgen_save_external(name: String, text: String, expected_hash: Option<String>) -> Result<ExternalSaved, FsError> {
    let dir = current().ok_or_else(|| FsError { code: "no_destination", message: "choose an output folder first".into() })?;
    write_one(&dir, &name, &text, expected_hash.as_deref())
}

