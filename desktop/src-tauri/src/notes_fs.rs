//! The Library's notes folder on this computer: the root store and the Tauri commands.
//!
//! The reading logic lives in `llmide_workspace_core::notes` so the SSH helper serves the same code. What stays here
//! is the host's part: choosing the root (a native dialog or the open project's `llm-doc`), keeping it in the app data
//! dir, and re-validating it on every call. The commands refuse in SSH mode, where the notes come from the server.
//!
//! Errors are strings that start with a stable code (see `llmide_workspace_core::notes`), then `: detail`.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use llmide_workspace_core::notes::access::canonical_root;
use llmide_workspace_core::notes::read::{list_page, read_chunk, read_heads, ListPage, NoteHead, ReadChunk, MAX_PAGE, READ_DEFAULT_BYTES};
use serde::Serialize;

const ROOT_FILE_MAX_BYTES: u64 = 16 * 1024;
const NAME_MAX_CHARS: usize = 60;

static ROOT: Mutex<Option<PathBuf>> = Mutex::new(None);

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct NotesRootInfo {
    pub name: String,
    pub root: String,
    /// The root is the open project's `llm-doc`: every listed `rel` is relative to it.
    pub project: bool,
}

fn err(code: &str, detail: impl std::fmt::Display) -> String {
    format!("{code}: {detail}")
}

// ---- root ------------------------------------------------------------------------------------

fn root_file(dir: &Path) -> PathBuf {
    dir.join("notes-root.json")
}

fn display_name(root: &Path) -> String {
    let n = root.file_name().and_then(|n| n.to_str()).unwrap_or("notes");
    n.chars().filter(|c| !c.is_control()).take(NAME_MAX_CHARS).collect()
}

fn info(root: &Path, project: bool) -> NotesRootInfo {
    NotesRootInfo { name: display_name(root), root: root.to_string_lossy().into_owned(), project }
}

/// Canonicalises `p`, requires a folder and refuses a too-broad one.
pub fn validate_notes_root(p: &Path) -> Result<PathBuf, String> {
    crate::project::validate_root(p).map_err(|e| err("invalid_root", e))
}

fn load_root(dir: &Path) -> Option<PathBuf> {
    let f = root_file(dir);
    let m = std::fs::metadata(&f).ok()?;
    if !m.is_file() || m.len() > ROOT_FILE_MAX_BYTES {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&f).ok()?).ok()?;
    validate_notes_root(Path::new(v.get("root")?.as_str()?)).ok()
}

fn save_root(dir: &Path, root: &Path) -> Result<(), String> {
    crate::fsutil::private_dir(dir)?;
    let body = serde_json::json!({ "root": root.to_string_lossy() }).to_string();
    crate::fsutil::write_private_atomic(&root_file(dir), body.as_bytes(), ROOT_FILE_MAX_BYTES as usize)
}

/// The root to use now: the one accepted through `notes_root_choose` this session, else the
/// persisted one (re-validated), else (debug builds only) `LLMIDE_NOTES_ROOT`.
pub(crate) fn current_root() -> Result<PathBuf, String> {
    // While a project is open the Library root is its `llm-doc` and nothing else: never the cached or
    // persisted root, and never written into the cache (it would outlive the project).
    if let Some(project) = crate::project::active_root() {
        return project_notes_dir(&project);
    }
    if let Some(r) = ROOT.lock().ok().and_then(|g| g.clone()) {
        return Ok(r);
    }
    if let Ok(dir) = crate::fsutil::desktop_data_dir() {
        if let Some(r) = load_root(&dir) {
            if let Ok(mut g) = ROOT.lock() {
                *g = Some(r.clone());
            }
            return Ok(r);
        }
    }
    #[cfg(debug_assertions)]
    if let Some(p) = std::env::var_os("LLMIDE_NOTES_ROOT").filter(|v| !v.is_empty()) {
        return validate_notes_root(Path::new(&p));
    }
    Err(err("no_root", "no notes folder is configured"))
}

/// The active project's `llm-doc` (the Mac's ProjectLayout.notesDir), refused when it resolves outside the
/// project (a symlinked `llm-doc`). Settings → Paths owns that layout.
fn project_notes_dir(project: &Path) -> Result<PathBuf, String> {
    let notes = project.join("llm-doc");
    if !notes.is_dir() {
        return Err(err("no_root", "the project has no llm-doc folder"));
    }
    let real = std::fs::canonicalize(&notes).map_err(|e| err("no_root", format!("notes folder is not available: {e}")))?;
    let root = std::fs::canonicalize(project).map_err(|e| err("no_root", format!("project is not available: {e}")))?;
    if !real.starts_with(&root) {
        return Err(err("outside_root", "the project's llm-doc folder is outside the project"));
    }
    Ok(real)
}

// ---- commands --------------------------------------------------------------------------------

async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| err("io", format!("notes task failed: {e}")))?
}

/// The configured notes folder, if any (re-validated).
#[tauri::command]
pub fn notes_root_get() -> Option<NotesRootInfo> {
    // In SSH mode there is no local notes folder; `current_root` would read the local project or settings.
    crate::workspace_backend::refuse_in_ssh_mode().ok()?;
    current_root().ok().map(|r| info(&r, crate::project::active_root().is_some()))
}

/// Opens the native folder dialog and stores the choice; `None` when cancelled.
#[tauri::command]
pub async fn notes_root_choose() -> Result<Option<NotesRootInfo>, String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    let picked = rfd::AsyncFileDialog::new().set_title("Choose notes folder").pick_folder().await;
    let Some(handle) = picked else { return Ok(None) };
    let root = validate_notes_root(handle.path())?;
    if let Ok(dir) = crate::fsutil::desktop_data_dir() {
        // A failed settings write must not block using the folder this session.
        if let Err(e) = save_root(&dir, &root) {
            eprintln!("notes: root not saved: {e}");
        }
    }
    if let Ok(mut g) = ROOT.lock() {
        *g = Some(root.clone());
    }
    Ok(Some(info(&root, false)))
}

/// Forgets the notes folder (the files are untouched).
#[tauri::command]
pub async fn notes_root_clear() -> Result<(), String> {
    blocking(|| {
        if let Ok(mut g) = ROOT.lock() {
            *g = None;
        }
        if let Ok(dir) = crate::fsutil::desktop_data_dir() {
            let _ = std::fs::remove_file(root_file(&dir));
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn notes_list(cursor: Option<String>, limit: Option<usize>) -> Result<ListPage, String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    let root = current_root()?;
    blocking(move || list_page(&root, cursor.as_deref(), limit.unwrap_or(MAX_PAGE))).await
}

#[tauri::command]
pub async fn notes_read(rel: String, offset: Option<u64>, max_bytes: Option<usize>) -> Result<ReadChunk, String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    let root = current_root()?;
    blocking(move || read_chunk(&root, &rel, offset.unwrap_or(0), max_bytes.unwrap_or(READ_DEFAULT_BYTES))).await
}

#[tauri::command]
pub async fn notes_heads(rels: Vec<String>, max_bytes: Option<usize>) -> Result<Vec<NoteHead>, String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    let root = current_root()?;
    blocking(move || read_heads(&root, &rels, max_bytes.unwrap_or(2048))).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

#[test]
fn notes_reads_refuse_in_ssh_mode() {
    let _mode = crate::core_host::process_mode_guard();
    crate::core_host::set_process_mode(2);
    let list = tauri::async_runtime::block_on(notes_list(None, None));
    crate::core_host::set_process_mode(0);
    assert!(list.unwrap_err().contains("SSH server mode"));
}

#[test]
fn notes_root_get_is_none_in_ssh_mode() {
    let _mode = crate::core_host::process_mode_guard();
    crate::core_host::set_process_mode(2);
    let root = notes_root_get();
    crate::core_host::set_process_mode(0);
    assert!(root.is_none());
}

/// Owns the scratch root and removes it on drop; the tests work in its `notes` folder, which derefs to.
struct TempDirGuard {
    root: PathBuf,
    notes: PathBuf,
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

impl std::ops::Deref for TempDirGuard {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.notes
    }
}

impl AsRef<Path> for TempDirGuard {
    fn as_ref(&self) -> &Path {
        &self.notes
    }
}

fn scratch(name: &str) -> TempDirGuard {
    let d = std::env::temp_dir().join(format!("llmide-notes-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    // Under the real temp dir (a deep path), never "too broad".
    let root = fs::canonicalize(&d).unwrap();
    TempDirGuard { notes: root.join("notes"), root }
}


#[test]
fn active_project_root_never_touches_the_cache_or_falls_back_to_it() {
    let _g = ROOT_TESTS.lock().unwrap_or_else(|p| p.into_inner());
    let base = scratch("proj-cache");
    let project = base.parent().unwrap().join("proj");
    let _ = fs::remove_dir_all(&project);
    fs::create_dir_all(project.join("llm-doc")).unwrap();
    let other = base.parent().unwrap().join("cached-other");
    fs::create_dir_all(&other).unwrap();
    let saved = ROOT.lock().unwrap().replace(other.clone());
    let got = project_notes_dir(&project).unwrap();
    assert_eq!(got, fs::canonicalize(project.join("llm-doc")).unwrap());
    assert_eq!(ROOT.lock().unwrap().clone(), Some(other.clone()), "cache must not be overwritten");
    // no llm-doc: refused, and the cached root is NOT used as a fallback
    fs::remove_dir(project.join("llm-doc")).unwrap();
    assert!(project_notes_dir(&project).unwrap_err().starts_with("no_root:"));
    *ROOT.lock().unwrap() = saved;
}

#[cfg(unix)]
#[test]
fn a_symlinked_llm_doc_cannot_escape_the_project() {
    let base = scratch("proj-escape");
    let project = base.parent().unwrap().join("proj-escape-p");
    let _ = fs::remove_dir_all(&project);
    fs::create_dir_all(&project).unwrap();
    let outside = base.parent().unwrap().join("proj-escape-out");
    fs::create_dir_all(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, project.join("llm-doc")).unwrap();
    assert!(project_notes_dir(&project).unwrap_err().starts_with("outside_root:"));
}

/// Serialises the tests that touch the process-global `ROOT` cache.
static ROOT_TESTS: std::sync::Mutex<()> = std::sync::Mutex::new(());
}
