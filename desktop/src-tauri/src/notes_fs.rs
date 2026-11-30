//! The Library's notes folder on this computer: the root store, the Tauri commands, and their SSH routing.
//!
//! The reading and writing logic lives in `llmide_workspace_core::notes`, so the SSH helper serves the same code. What
//! stays here is the host's part: choosing the root (a native dialog, or the open project's `llm-doc`), keeping it in
//! the app data dir, and re-validating it on every call. In SSH mode each command goes to the server's open folder
//! instead, and the answer is the same JSON with the same `code: detail` error text as the local path.
//!
//! Errors are strings that start with a stable code (see `llmide_workspace_core::notes`), then `: detail`.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use llmide_workspace_core::notes::access::{project_notes_dir, root_info, NotesRootInfo};
use llmide_workspace_core::notes::read::{list_page, read_chunk, read_heads, ListPage, NoteHead, ReadChunk, MAX_PAGE, READ_DEFAULT_BYTES};
use llmide_workspace_core::notes::table::wire_text;
use llmide_workspace_core::{FsError, R};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use crate::ssh_folder::{self, SshFolder};
use crate::ssh_workspace::{VERSION_CODE, VERSION_MESSAGE};
use crate::loop_backend::decode;
use crate::workspace_backend::{is_ssh_mode, older_helper, on_remote};

const ROOT_FILE_MAX_BYTES: u64 = 16 * 1024;
/// The notes folder chosen on each SSH server. Its own file, so choosing one never changes this computer's folder.
const SSH_FILE: &str = "notes-root-ssh.json";
/// What the app shows when the server answers with something it cannot read.
const BAD_ANSWER: &str = "bad_response: The server sent an answer this app does not understand.";

static ROOT: Mutex<Option<PathBuf>> = Mutex::new(None);

fn err(code: &str, detail: impl std::fmt::Display) -> String {
    format!("{code}: {detail}")
}

fn root_file(dir: &Path) -> PathBuf {
    dir.join("notes-root.json")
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

// ---- SSH routing -----------------------------------------------------------------------------

/// The notes folder chosen on the link this computer is on, if one is chosen.
fn server_folder() -> R<Option<SshFolder>> {
    let identity = ssh_folder::identity()?;
    Ok(ssh_folder::for_backend(ssh_folder::read_at(&ssh_folder::store_file(SSH_FILE)?), &identity))
}

/// Adds the chosen folder to a call as `root`. The helper uses the open folder first and this one only when none is
/// open, the same order as this computer; `null` when no folder is chosen.
fn with_chosen_root(mut args: Value, chosen: Option<&str>) -> Value {
    if let Some(object) = args.as_object_mut() {
        object.insert("root".into(), chosen.map_or(Value::Null, |dir| Value::String(dir.to_string())));
    }
    args
}

/// A notes command's error as the screen's `code: detail` text. Both an older server part's `unsupported` answer and
/// the connection-time `workspace_version` refusal become `server_outdated`: the Library has its own wording for it,
/// and the generic version code would reach the screen as a bare message it cannot map.
fn notes_error(error: FsError) -> String {
    let error = older_helper(error);
    let error = if error.code == VERSION_CODE { FsError { code: "server_outdated", message: error.message } } else { error };
    wire_text(&error)
}

/// Runs one notes command on the SSH server's open folder. The helper answers with the same JSON the local path
/// returns, so the screen cannot tell the two apart. Its errors are rebuilt as the local `code: detail` text.
pub(crate) async fn notes_remote<T: DeserializeOwned + Send + 'static>(cmd: &'static str, args: Value) -> Result<T, String> {
    // Why: a folder that cannot be read (no pinned key yet) is simply not sent, so the call uses the open folder as before.
    let chosen = server_folder().ok().flatten();
    let args = with_chosen_root(args, chosen.as_ref().map(|folder| folder.dir.as_str()));
    let value = on_remote(move |remote, connector| remote.call(connector, cmd, args, &no_ask))
        .await
        .map_err(notes_error)?;
    serde_json::from_value(value).map_err(|_| BAD_ANSWER.to_string())
}

/// No confirmation is ever asked for a notes command, so the answer is always "no".
fn no_ask(_title: &str, _danger: bool, _question: &str) -> R<bool> {
    Ok(false)
}


// ---- commands --------------------------------------------------------------------------------

async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| err("io", format!("notes task failed: {e}")))?
}

/// The configured notes folder, if any (re-validated). In SSH mode it is the server's open project `llm-doc`:
/// `None` when no server folder is open, and `no_llm_doc` when the open project has no `llm-doc` folder, so the
/// Library can say what to do instead of showing an empty card.
#[tauri::command]
pub async fn notes_root_get() -> Result<Option<NotesRootInfo>, String> {
    if is_ssh_mode() {
        // Why: with neither an open server folder nor a chosen one there is nothing to ask about; answering here keeps
        // the card's "open a project" text without a round trip to a server that has nothing to show.
        let chosen = server_folder().ok().flatten();
        if chosen.is_none() && crate::workspace_backend::project_info().is_none() {
            return Ok(None);
        }
        let found: Result<NotesRootInfo, String> = notes_remote("notes_root_get", json!({})).await;
        return found.map(Some).map_err(missing_llm_doc);
    }
    Ok(current_root().ok().map(|r| root_info(&r, crate::project::active_root().is_some())))
}

/// Gives a project without an `llm-doc` folder its own code, so the card names the fix instead of "no folder chosen".
fn missing_llm_doc(text: String) -> String {
    match text.strip_prefix("no_root:") {
        Some(detail) => format!("no_llm_doc:{detail}"),
        None => text,
    }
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
    Ok(Some(root_info(&root, false)))
}

/// Chooses the notes folder on the SSH server. The helper checks it with the same rule every call uses; the canonical
/// path is kept for this server link only, so another server or host key never gets it.
#[tauri::command]
pub async fn notes_root_set_server(path: String) -> Result<NotesRootInfo, String> {
    if !is_ssh_mode() {
        return Err(err("no_server", "the server folder needs an SSH server connection"));
    }
    let root = on_remote(move |remote, connector| {
        let identity = ssh_folder::identity()?;
        let answer = remote.call(connector, "notes_root_check", json!({ "path": path }), &no_ask)?;
        let checked: RootCheck = decode(answer)?;
        let name = root_info(Path::new(&checked.root), false).name;
        let stored = SshFolder { backend: identity, dir: checked.root.clone(), name };
        ssh_folder::write_at(&ssh_folder::store_file(SSH_FILE)?, &stored).map_err(|message| FsError { code: "io", message })?;
        Ok(checked.root)
    })
    .await
    .map_err(notes_error)?;
    Ok(root_info(Path::new(&root), false))
}

/// The helper's answer to `notes_root_check`: the canonical folder.
#[derive(serde::Deserialize)]
struct RootCheck {
    root: String,
}

/// Forgets the notes folder (the files are untouched). In SSH mode only the folder chosen for this server link is
/// forgotten; this computer's folder stays.
#[tauri::command]
pub async fn notes_root_clear() -> Result<(), String> {
    if is_ssh_mode() {
        return notes_root_clear_remote().await;
    }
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

/// Clears only the folder chosen for this server link, so another server's folder stays as it was.
async fn notes_root_clear_remote() -> Result<(), String> {
    blocking(|| {
        let identity = ssh_folder::identity().map_err(|e| err(e.code, e.message))?;
        let file = ssh_folder::store_file(SSH_FILE).map_err(|e| err(e.code, e.message))?;
        if ssh_folder::for_backend(ssh_folder::read_at(&file), &identity).is_some() {
            ssh_folder::clear_at(&file)?;
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn notes_list(cursor: Option<String>, limit: Option<usize>) -> Result<ListPage, String> {
    if is_ssh_mode() {
        return notes_remote("notes_list", json!({"cursor": cursor, "limit": limit})).await;
    }
    let root = current_root()?;
    blocking(move || list_page(&root, cursor.as_deref(), limit.unwrap_or(MAX_PAGE))).await
}

#[tauri::command]
pub async fn notes_read(rel: String, offset: Option<u64>, max_bytes: Option<usize>) -> Result<ReadChunk, String> {
    if is_ssh_mode() {
        return notes_remote("notes_read", json!({"rel": rel, "offset": offset, "max_bytes": max_bytes})).await;
    }
    let root = current_root()?;
    blocking(move || read_chunk(&root, &rel, offset.unwrap_or(0), max_bytes.unwrap_or(READ_DEFAULT_BYTES))).await
}

#[tauri::command]
pub async fn notes_heads(rels: Vec<String>, max_bytes: Option<usize>) -> Result<Vec<NoteHead>, String> {
    if is_ssh_mode() {
        return notes_remote("notes_heads", json!({"rels": rels, "max_bytes": max_bytes})).await;
    }
    let root = current_root()?;
    blocking(move || read_heads(&root, &rels, max_bytes.unwrap_or(2048))).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn notes_reads_route_to_the_server_in_ssh_mode() {
        // No link is up in a test, so the routed call fails; the point is that it does not read this Mac's folder.
        let _mode = crate::core_host::process_mode_guard();
        crate::core_host::set_process_mode(2);
        let list = tauri::async_runtime::block_on(notes_list(None, None));
        crate::core_host::set_process_mode(0);
        assert!(list.is_err());
    }

    #[test]
    fn notes_root_get_is_none_in_ssh_mode_without_a_server() {
        let _mode = crate::core_host::process_mode_guard();
        crate::core_host::set_process_mode(2);
        let root = tauri::async_runtime::block_on(notes_root_get());
        crate::core_host::set_process_mode(0);
        assert!(matches!(root, Ok(None)));
    }

    #[test]
    fn root_clear_in_ssh_mode_keeps_this_computers_root() {
        // Why: clearing the server folder from an SSH session must not forget this Mac's folder. The test link has no
        // server, so the server-side clear itself may refuse; what matters is that this Mac's folder is untouched.
        let _g = ROOT_TESTS.lock().unwrap_or_else(|p| p.into_inner());
        let _mode = crate::core_host::process_mode_guard();
        let kept = PathBuf::from("/tmp/llmide-kept-root");
        *ROOT.lock().unwrap() = Some(kept.clone());
        crate::core_host::set_process_mode(2);
        let _ = tauri::async_runtime::block_on(notes_root_clear());
        crate::core_host::set_process_mode(0);
        assert_eq!(ROOT.lock().unwrap().clone(), Some(kept));
        *ROOT.lock().unwrap() = None;
    }

    #[test]
    fn the_chosen_server_root_is_added_to_a_remote_call_only_when_set() {
        // Why: the helper uses the folder named in `root` and falls back to the open project only without it, so a
        // call with no chosen folder must send null, which the helper reads as no argument.
        let with = with_chosen_root(json!({"cursor": null}), Some("/srv/reports"));
        assert_eq!(with["root"], "/srv/reports");
        assert_eq!(with["cursor"], Value::Null, "the call's own arguments are kept");
        assert_eq!(with_chosen_root(json!({}), None)["root"], Value::Null);
    }

    #[test]
    fn an_older_helper_is_the_outdated_server_text_for_the_folder_check() {
        let old = FsError { code: "unsupported", message: "the helper does not run `notes_root_check`".into() };
        assert_eq!(notes_error(old), format!("server_outdated: {VERSION_MESSAGE}"));
    }

    #[test]
    fn a_project_without_llm_doc_gets_its_own_code() {
        assert_eq!(missing_llm_doc("no_root: the project has no llm-doc folder".into()), "no_llm_doc: the project has no llm-doc folder");
        assert_eq!(missing_llm_doc("conflict: x".into()), "conflict: x");
    }

    #[test]
    fn a_connection_time_version_refusal_is_the_outdated_server_text() {
        let refused = FsError { code: VERSION_CODE, message: VERSION_MESSAGE.into() };
        assert_eq!(notes_error(refused), format!("server_outdated: {VERSION_MESSAGE}"));
    }

    #[test]
    fn remote_unsupported_is_the_version_message() {
        let old = FsError { code: "unsupported", message: "the helper does not run `notes_list`".into() };
        assert!(notes_error(old).starts_with("server_outdated: "));
        let conflict = FsError { code: "conflict", message: "the note changed on disk".into() };
        assert_eq!(notes_error(conflict), "conflict: the note changed on disk");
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
