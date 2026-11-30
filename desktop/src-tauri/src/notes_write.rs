//! The Library's note writes on this computer: the Tauri commands over the core's note logic.
//!
//! The byte-level and note-rule work is `llmide_workspace_core::notes::write`, shared with the SSH helper. This module
//! re-exports it so the desktop's capture archivist keeps calling `notes_write::...`, and adds the commands, which
//! resolve this computer's notes root and refuse in SSH mode.

use std::path::PathBuf;

use llmide_workspace_core::notes::access::canonical_root;

pub use llmide_workspace_core::notes::write::*;

use crate::notes_fs;

// ---- commands --------------------------------------------------------------------------------

async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(PathBuf) -> Result<T, String> + Send + 'static,
{
    // Every write command funnels through here; in SSH mode `current_root` would resolve a local folder.
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_root(&notes_fs::current_root()?)?;
        f(root)
    })
    .await
    .map_err(|e| format!("io: notes task failed: {e}"))?
}


#[tauri::command]
pub async fn note_open(rel: String) -> Result<OpenedNote, String> {
    blocking(move |root| open_note(&root, &rel)).await
}

#[tauri::command]
pub async fn note_save(req: SaveReq) -> Result<SavedNote, String> {
    blocking(move |root| save_note(&root, &req)).await
}

#[tauri::command]
pub async fn note_create(req: CreateReq) -> Result<SavedNote, String> {
    blocking(move |root| create_note(&root, &req)).await
}

#[tauri::command]
pub async fn note_rename(from: String, to: String) -> Result<String, String> {
    blocking(move |root| rename_note(&root, &from, &to)).await
}

#[tauri::command]
pub async fn notes_delete_many(rels: Vec<String>) -> Result<Vec<DeleteOutcome>, String> {
    blocking(move |root| delete_many(&root, &rels, &OsTrash)).await
}

#[cfg(test)]
mod tests {
    use super::*;

#[test]
fn write_commands_refuse_in_ssh_mode() {
    let _mode = crate::core_host::process_mode_guard();
    crate::core_host::set_process_mode(2);
    let open = tauri::async_runtime::block_on(note_open("a.md".into()));
    let rename = tauri::async_runtime::block_on(note_rename("a.md".into(), "b.md".into()));
    let delete = tauri::async_runtime::block_on(notes_delete_many(vec!["a.md".into()]));
    crate::core_host::set_process_mode(0);
    assert!(open.unwrap_err().contains("SSH server mode"));
    assert!(rename.unwrap_err().contains("SSH server mode"));
    assert!(delete.unwrap_err().contains("SSH server mode"));
}
}
