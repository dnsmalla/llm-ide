//! A folder on the SSH server that a feature keeps for one server link: Doc Gen's output folder and the Library's
//! notes folder. The folder is stored on this computer in the app's private data dir, bound to the backend identity
//! of the link it was chosen on, so it applies to that server and host key only. One copy of the store for every
//! feature, so no feature can forget the binding.
use std::path::{Path, PathBuf};

use llmide_workspace_core::{FsError, R};
use serde::{Deserialize, Serialize};

use crate::loop_backend::backend_identity;

/// The server folder a user chose, with the link it was chosen on. `name` is what the screen shows; `dir` is the
/// canonical path the helper checked, which the host keeps and the webview never receives.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
pub struct SshFolder {
    pub backend: String,
    pub dir: String,
    pub name: String,
}

/// The private file `name` in the app data dir, created with its private mode.
pub fn store_file(name: &str) -> R<PathBuf> {
    let unavailable = || FsError { code: "io", message: "the app data folder is unavailable".into() };
    let base = crate::fsutil::desktop_data_dir().map_err(|_| unavailable())?;
    let dir = crate::fsutil::private_dir(&base).map_err(|_| unavailable())?;
    Ok(dir.join(name))
}

/// The server folder that applies to the link `identity`. A folder chosen on another server or under another host
/// key never applies here, so no server is ever written to by a folder chosen for a different one.
pub fn for_backend(stored: Option<SshFolder>, identity: &str) -> Option<SshFolder> {
    stored.filter(|folder| folder.backend == identity)
}

pub fn read_at(file: &Path) -> Option<SshFolder> {
    let text = std::fs::read_to_string(file).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn write_at(file: &Path, folder: &SshFolder) -> Result<(), String> {
    let body = serde_json::to_vec(folder).map_err(|e| e.to_string())?;
    crate::fsutil::write_private_atomic(file, &body, 4096)
}

pub fn clear_at(file: &Path) -> Result<(), String> {
    match std::fs::remove_file(file) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("cannot clear the server folder: {e}")),
    }
}

/// The identity of the link the user is on. A link with no pinned host key has no identity, so no folder applies.
pub fn identity() -> R<String> {
    match backend_identity() {
        Ok(Some(identity)) => Ok(identity),
        Ok(None) => Err(FsError { code: "no_server", message: "the server folder needs an SSH server connection".into() }),
        Err(message) => Err(FsError { code: "reconnect_required", message }),
    }
}

/// The folder chosen for the current link under the store file `file_name`, if one is chosen for it. Each feature
/// names its own file, so choosing a folder for one never changes another's.
pub fn chosen_for_link(file_name: &str) -> R<Option<SshFolder>> {
    let identity = identity()?;
    Ok(for_backend(read_at(&store_file(file_name)?), &identity))
}

/// Stores `dir` (the canonical path the helper checked) as the folder for the link `backend` under `file_name`. `name`
/// is what the screen shows. The caller passes the identity it read BEFORE asking the server to check the folder, so a
/// reconnect to another server in between cannot bind this folder to that other server.
pub fn choose_for_link(file_name: &str, backend: &str, dir: &str, name: &str) -> R<()> {
    choose_at(&store_file(file_name)?, backend, dir, name).map_err(|message| FsError { code: "io", message })
}

/// The path-based part of `choose_for_link`: writes the folder bound to `backend` into `file`.
pub(crate) fn choose_at(file: &Path, backend: &str, dir: &str, name: &str) -> Result<(), String> {
    let stored = SshFolder { backend: backend.to_string(), dir: dir.to_string(), name: name.to_string() };
    write_at(file, &stored)
}

/// Forgets the folder for the current link under `file_name`. A folder chosen on another server stays as it was.
pub fn clear_for_link(file_name: &str) -> R<()> {
    let identity = identity()?;
    let file = store_file(file_name)?;
    if for_backend(read_at(&file), &identity).is_some() {
        clear_at(&file).map_err(|message| FsError { code: "io", message })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chosen_folder_is_bound_to_the_identity_passed_in_not_the_current_link() {
        // Why: the identity is read before the server check; the stored binding must be that one, whatever link is
        // current when the store is written.
        let dir = scratch("bind");
        let file = dir.join("ssh-folder.json");
        choose_at(&file, "ssh:alpha#SHA256:one", "/srv/reports", "reports").unwrap();
        let read = read_at(&file);
        assert_eq!(for_backend(read.clone(), "ssh:alpha#SHA256:one").map(|f| f.dir), Some("/srv/reports".to_string()));
        assert_eq!(for_backend(read, "ssh:beta#SHA256:one"), None, "a reconnect to another server never gets it");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn stored(backend: &str, dir: &str) -> SshFolder {
        SshFolder { backend: backend.into(), dir: dir.into(), name: "reports".into() }
    }

    fn scratch(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let d = std::env::temp_dir().join(format!("llmide-ssh-folder-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn a_server_folder_applies_only_to_the_link_it_was_chosen_on() {
        let slot = Some(stored("ssh:alpha#SHA256:one", "/srv/reports"));
        assert_eq!(for_backend(slot.clone(), "ssh:alpha#SHA256:one"), slot);
        assert_eq!(for_backend(slot.clone(), "ssh:beta#SHA256:one"), None, "another server never gets this folder");
        assert_eq!(for_backend(slot, "ssh:alpha#SHA256:two"), None, "a changed host key is a different server");
        assert_eq!(for_backend(None, "ssh:alpha#SHA256:one"), None);
    }

    #[test]
    fn the_server_slot_round_trips_and_clears_in_its_own_file() {
        let dir = scratch("slot");
        let file = dir.join("ssh-folder.json");
        assert_eq!(read_at(&file), None);
        write_at(&file, &stored("ssh:alpha#SHA256:one", "/srv/reports")).unwrap();
        assert_eq!(read_at(&file), Some(stored("ssh:alpha#SHA256:one", "/srv/reports")));
        clear_at(&file).unwrap();
        assert_eq!(read_at(&file), None);
        clear_at(&file).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
