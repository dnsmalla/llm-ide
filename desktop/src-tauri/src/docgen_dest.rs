//! Persistent Doc Gen output folder. On this computer it is chosen with the host's folder picker; in SSH server mode it
//! is a folder on the server, typed or picked there and checked by the helper.
//!
//! The webview never supplies a path it keeps: the chosen directory is stored in the app's private data dir (0600)
//! and every save is a single, sanitized filename inside it. A save never follows a symlink and never overwrites a
//! file without the hash returned by the previous write; the write rules live once in the core, and the server runs
//! them in the helper.
//!
//! The two folders are kept apart. The server folder is stored with the backend identity of the link it was chosen
//! on, so it applies to that server and host key only, and a local folder never applies on a server (or the reverse).
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use llmide_workspace_core::docgen::CheckedDir;
pub use llmide_workspace_core::docgen::ExternalSaved;
use llmide_workspace_core::docgen::write_one;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::fs_ops::{FsError, R};
use crate::loop_backend::decode;
use crate::ssh_folder::{self, SshFolder};
use crate::workspace_backend::{is_ssh_mode, on_remote, refuse_in_ssh_mode};

const FILE: &str = "docgen-destination.json";
/// The server folder. Its own file, so choosing one never changes this computer's folder.
const SSH_FILE: &str = "docgen-destination-ssh.json";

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

fn config_file(name: &str) -> Option<PathBuf> {
    ssh_folder::store_file(name).ok()
}

fn load() -> Option<PathBuf> {
    let text = std::fs::read_to_string(config_file(FILE)?).ok()?;
    let stored: Stored = serde_json::from_str(&text).ok()?;
    Some(PathBuf::from(stored.dir))
}

fn state() -> &'static Mutex<Option<PathBuf>> {
    DIR.get_or_init(|| Mutex::new(load()))
}

fn current() -> Option<PathBuf> {
    let mut slot = state().lock().ok()?;
    if slot.is_none() {
        *slot = load();
    }
    slot.clone()
}

fn set_current(path: Option<&Path>) -> Result<(), String> {
    let mut slot = state().lock().map_err(|_| "destination state unavailable".to_string())?;
    match path {
        Some(p) => {
            let body = serde_json::to_vec(&Stored { dir: p.to_string_lossy().into_owned() }).map_err(|e| e.to_string())?;
            if let Some(file) = config_file(FILE) {
                crate::fsutil::write_private_atomic(&file, &body, 4096)?;
            }
            *slot = Some(p.to_path_buf());
        }
        None => {
            if let Some(file) = config_file(FILE) {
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

fn io_error(message: String) -> FsError {
    FsError { code: "io", message }
}

/// The server folder that applies to this link, if one is chosen for it.
fn server_folder() -> R<Option<SshFolder>> {
    let identity = ssh_folder::identity()?;
    Ok(ssh_folder::for_backend(ssh_folder::read_at(&ssh_folder::store_file(SSH_FILE)?), &identity))
}

fn name_of(path: &Path) -> String {
    path.file_name().and_then(|n| n.to_str()).map(str::to_string).unwrap_or_else(|| "Folder".into())
}

#[tauri::command]
pub async fn docgen_destination_status() -> Result<Option<Destination>, FsError> {
    if is_ssh_mode() {
        // A status read never fails the screen: without a link or a chosen folder there is simply no destination.
        return Ok(server_folder().ok().flatten().map(|folder| Destination { name: folder.name }));
    }
    Ok(current().map(|p| Destination { name: name_of(&p) }))
}

#[tauri::command]
pub async fn docgen_destination_pick() -> Result<Option<Destination>, FsError> {
    // The native folder dialog belongs to this computer. In SSH mode the screen asks for the server folder instead.
    refuse_in_ssh_mode()?;
    let Some(folder) = rfd::AsyncFileDialog::new().set_title("Choose output folder").pick_folder().await else {
        return Ok(None);
    };
    let path = folder.path().to_path_buf();
    let canonical = std::fs::canonicalize(&path).map_err(|e| FsError { code: "not_found", message: format!("cannot use that folder: {e}") })?;
    if !canonical.is_dir() {
        return Err(FsError { code: "invalid_path", message: "choose a folder".into() });
    }
    set_current(Some(&canonical)).map_err(io_error)?;
    Ok(Some(Destination { name: name_of(&canonical) }))
}

/// Chooses the output folder on the SSH server. The helper checks that `path` is an existing absolute folder and
/// returns its canonical form; the host keeps that form, bound to this link's identity.
#[tauri::command]
pub async fn docgen_destination_set_server(path: String) -> Result<Destination, FsError> {
    // Refused before the blocking task starts: outside SSH mode there is no server to check the folder on.
    if !is_ssh_mode() {
        return Err(FsError { code: "no_server", message: "the server folder needs an SSH server connection".into() });
    }
    on_remote(move |remote, connector| {
        let identity = ssh_folder::identity()?;
        let checked: CheckedDir = decode(remote.docgen_call(connector, "docgen_dir_check", json!({ "path": path }))?)?;
        let stored = SshFolder { backend: identity, dir: checked.path, name: checked.name.clone() };
        ssh_folder::write_at(&ssh_folder::store_file(SSH_FILE)?, &stored).map_err(io_error)?;
        Ok(Destination { name: checked.name })
    })
    .await
}

#[tauri::command]
pub async fn docgen_destination_clear() -> Result<(), FsError> {
    if is_ssh_mode() {
        // Clears only the folder chosen for this link, so another server's folder stays as it was.
        let identity = ssh_folder::identity()?;
        let file = ssh_folder::store_file(SSH_FILE)?;
        if ssh_folder::for_backend(ssh_folder::read_at(&file), &identity).is_some() {
            ssh_folder::clear_at(&file).map_err(io_error)?;
        }
        return Ok(());
    }
    set_current(None).map_err(io_error)
}

#[tauri::command]
pub async fn docgen_save_external(name: String, text: String, expected_hash: Option<String>) -> Result<ExternalSaved, FsError> {
    if is_ssh_mode() {
        return on_remote(move |remote, connector| {
            let folder = server_folder()?.ok_or_else(|| FsError { code: "no_destination", message: "choose an output folder first".into() })?;
            let args = json!({ "dir": folder.dir, "name": name, "text": text, "expectedHash": expected_hash });
            decode(remote.docgen_call(connector, "docgen_write", args)?)
        })
        .await;
    }
    let dir = current().ok_or_else(|| FsError { code: "no_destination", message: "choose an output folder first".into() })?;
    write_one(&dir, &name, &text, expected_hash.as_deref())
}
