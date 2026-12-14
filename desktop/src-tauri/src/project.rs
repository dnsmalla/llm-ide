//! Native project open: a host-run folder dialog picks the active project root.
//!
//! Security model:
//! - The dialog is opened by the host (`rfd`), never by the webview, so no dialog
//!   plugin permission and no fs scope is granted to the page. The page can only
//!   ask "open a project"/"open recent #n"; it never supplies a path.
//! - The chosen folder is canonicalised, then refused if it is too broad
//!   (mirrors `isTooBroadRoot` + `isTooBroadTrustRoot` in
//!   `extension/core/broad-root.mjs`, so the desktop and the server agree).
//! - The accepted root is stored in process state and is the ONE root that
//!   `graph_file::project_root` (and so `read_graph_file`) uses.
//! - Recent projects: bounded list of root paths in the app data dir; no secrets.
//!   Entries are re-validated on every load/open, so a hand-edited file cannot
//!   widen access.
//! - Commands return only the chosen root and its display name.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;

/// Most recent projects remembered.
pub const MAX_RECENT: usize = 10;
/// A recent-projects file larger than this is ignored.
const RECENT_FILE_MAX_BYTES: u64 = 64 * 1024;

static ACTIVE: Mutex<Option<PathBuf>> = Mutex::new(None);

/// The root accepted through `project_open*`, if any.
pub fn active_root() -> Option<PathBuf> {
    ACTIVE.lock().ok().and_then(|g| g.clone())
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ProjectInfo {
    pub name: String,
    pub root: String,
}

/// A project just created and opened. `warning` is a non-blocking note for the UI (the project works without its git
/// repository); it is left out of the JSON when there is none.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct CreatedProjectInfo {
    #[serde(flatten)]
    pub project: ProjectInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

// ---- breadth rules: the logic is in llmide_workspace_core::paths (the SSH helper applies the same rule) ----

/// The local home as a path (empty when unknown), the `home` the shared breadth rules take.
pub(crate) fn local_home() -> PathBuf {
    llmide_workspace_core::paths::home_or_empty()
}

/// Canonicalises `chosen`, requires a directory, and refuses too-broad roots.
pub fn validate_root(chosen: &Path) -> Result<PathBuf, String> {
    let real = llmide_workspace_core::paths::validate_root(chosen, &local_home())?;
    refuse_data_dir_overlap(&real)?;
    Ok(real)
}

/// A project root must not equal, contain or sit inside the app's own data dir: the webview's project-rooted fs
/// commands could otherwise read or rewrite host state (saved Loop approvals, secrets).
fn refuse_data_dir_overlap(real: &Path) -> Result<(), String> {
    let Ok(dir) = crate::fsutil::desktop_data_dir() else { return Ok(()) };
    let dir = std::fs::canonicalize(&dir).unwrap_or(dir);
    if llmide_workspace_core::paths::overlaps_dir(real, &dir) {
        return Err("that folder overlaps the app's own data folder and cannot be a project".into());
    }
    Ok(())
}

fn display_name(root: &Path) -> String {
    llmide_workspace_core::text::folder_display_name(root)
}

fn info(root: &Path) -> ProjectInfo {
    ProjectInfo { name: display_name(root), root: root.to_string_lossy().into_owned() }
}

// ---- recent list --------------------------------------------------------------------------

/// One remembered project. On disk an entry is `{"root": "...", "openedAt": "2026-11-02T10:00:00Z"}`; the
/// older format (a bare root string) is still read, with no time. `opened_at` is RFC 3339 UTC, written when
/// the project is opened; it never changes the order (the list is most recent first, as stored).
#[derive(Clone, Debug, PartialEq)]
pub struct RecentRecord {
    pub root: String,
    pub opened_at: Option<String>,
}

/// Puts `new` first, drops any earlier entry for the same root, keeps at most `max`.
pub fn push_record(list: &[RecentRecord], new: RecentRecord, max: usize) -> Vec<RecentRecord> {
    let mut out = vec![new.clone()];
    out.extend(list.iter().filter(|r| r.root != new.root).cloned());
    out.truncate(max);
    out
}

/// Parses the stored JSON array, ignoring entries that are neither a string nor an object with a string
/// `root`, ignoring unknown fields, dropping an `openedAt` that is not a strict RFC 3339 UTC time, and caps
/// the length.
pub fn parse_recent_records(json: &str, max: usize) -> Vec<RecentRecord> {
    serde_json::from_str::<Vec<serde_json::Value>>(json)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|v| match v {
            serde_json::Value::String(root) => Some(RecentRecord { root, opened_at: None }),
            serde_json::Value::Object(o) => {
                let root = o.get("root")?.as_str()?.to_string();
                let opened_at = o.get("openedAt").and_then(|t| t.as_str()).filter(|t| valid_rfc3339_utc(t)).map(str::to_string);
                Some(RecentRecord { root, opened_at })
            }
            _ => None,
        })
        .take(max)
        .collect()
}

/// Current time as RFC 3339 UTC, whole seconds (`2026-11-02T10:00:00Z`).
pub fn now_rfc3339() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    format_rfc3339_utc(secs)
}

pub use llmide_workspace_core::text::format_rfc3339_utc;

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Strict RFC 3339 UTC: `YYYY-MM-DDTHH:MM:SS`, optional fraction (1 to 9 digits), then `Z`. No offsets.
pub fn valid_rfc3339_utc(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 20 || b.len() > 30 || b[b.len() - 1] != b'Z' {
        return false;
    }
    let digits = |r: std::ops::Range<usize>| b.get(r.clone()).is_some_and(|x| x.iter().all(u8::is_ascii_digit)).then(|| s[r].parse::<i64>().ok()).flatten();
    let sep_ok = b[4] == b'-' && b[7] == b'-' && b[10] == b'T' && b[13] == b':' && b[16] == b':';
    let (Some(y), Some(mo), Some(d), Some(h), Some(mi), Some(se)) = (digits(0..4), digits(5..7), digits(8..10), digits(11..13), digits(14..16), digits(17..19)) else {
        return false;
    };
    let frac_ok = match b.len() {
        20 => true,
        // `.` then 1 to 9 digits, then the `Z` (length 21 + digits).
        _ => b[19] == b'.' && (22..=30).contains(&b.len()) && b[20..b.len() - 1].iter().all(u8::is_ascii_digit),
    };
    sep_ok && frac_ok && (1..=12).contains(&mo) && (1..=days_in_month(y, mo)).contains(&d) && h < 24 && mi < 60 && se < 60
}

fn recent_file(dir: &Path) -> PathBuf {
    dir.join("recent-projects.json")
}

/// Where a malformed list is moved (once) before a fresh list is written over the name.
fn malformed_aside(dir: &Path) -> PathBuf {
    dir.join("recent-projects.malformed.json")
}

#[derive(Debug, PartialEq)]
enum RecentFile {
    Missing,
    Readable,
    /// Unreadable, oversized, not a JSON array.
    Malformed,
}

fn recent_file_state(dir: &Path) -> RecentFile {
    let f = recent_file(dir);
    match std::fs::metadata(&f) {
        Ok(m) if m.is_file() && m.len() <= RECENT_FILE_MAX_BYTES => {
            match std::fs::read_to_string(&f).ok().map(|t| serde_json::from_str::<Vec<serde_json::Value>>(&t).is_ok()) {
                Some(true) => RecentFile::Readable,
                _ => RecentFile::Malformed,
            }
        }
        Ok(_) => RecentFile::Malformed,
        Err(_) => RecentFile::Missing,
    }
}

fn load_recent_records(dir: &Path) -> Vec<RecentRecord> {
    let f = recent_file(dir);
    match std::fs::metadata(&f) {
        Ok(m) if m.is_file() && m.len() <= RECENT_FILE_MAX_BYTES => {
            parse_recent_records(&std::fs::read_to_string(&f).unwrap_or_default(), MAX_RECENT)
        }
        _ => Vec::new(),
    }
}

fn load_recent(dir: &Path) -> Vec<String> {
    load_recent_records(dir).into_iter().map(|r| r.root).collect()
}

#[derive(Serialize)]
struct StoredRecent<'a> {
    root: &'a str,
    #[serde(rename = "openedAt", skip_serializing_if = "Option::is_none")]
    opened_at: Option<&'a str>,
}

/// Writes the list. A malformed file is never overwritten blindly: it is moved to `recent-projects.malformed.json`
/// first. If that name is already taken, the list is not written (the project still opens; the error is logged).
fn save_records(dir: &Path, list: &[RecentRecord]) -> Result<(), String> {
    crate::fsutil::private_dir(dir)?;
    if recent_file_state(dir) == RecentFile::Malformed {
        let aside = malformed_aside(dir);
        if aside.exists() {
            return Err("recent-projects.json is malformed and an earlier copy is already set aside; the list was not written".into());
        }
        std::fs::rename(recent_file(dir), &aside).map_err(|e| format!("cannot set the malformed list aside: {e}"))?;
    }
    let stored: Vec<StoredRecent> = list.iter().map(|r| StoredRecent { root: &r.root, opened_at: r.opened_at.as_deref() }).collect();
    let body = serde_json::to_string(&stored).map_err(|e| e.to_string())?;
    crate::fsutil::write_private_atomic(&recent_file(dir), body.as_bytes(), RECENT_FILE_MAX_BYTES as usize)
}

/// Roots-only save, used by the tests (drops any stored times).
#[cfg(test)]
fn save_recent(dir: &Path, list: &[String]) -> Result<(), String> {
    let records: Vec<RecentRecord> = list.iter().map(|r| RecentRecord { root: r.clone(), opened_at: None }).collect();
    save_records(dir, &records)
}

/// Recent entries that still validate (exist, are folders, not too broad).
fn valid_recent(dir: &Path) -> Vec<PathBuf> {
    load_recent(dir).iter().filter_map(|p| validate_root(Path::new(p)).ok()).collect()
}

/// Held across each read-modify-write of the recent list, so two edits cannot lose one another's entry.
static RECENT_EDIT: Mutex<()> = Mutex::new(());

/// Accepts `chosen` as the active root and records it as most recent.
fn activate(dir: &Path, chosen: &Path) -> Result<ProjectInfo, String> {
    let root = validate_root(chosen)?;
    // A folder opened while empty becomes a project (rule and contract: the core's `ensure_scaffold`, shared with
    // the SSH helper); a scaffold failure is logged, never fatal to the open.
    if let Err(e) = llmide_workspace_core::project::scaffold::ensure_scaffold(&root) {
        eprintln!("project: scaffold not written: {e}");
    }
    {
        let _one = RECENT_EDIT.lock();
        let next = push_record(&load_recent_records(dir), RecentRecord { root: root.to_string_lossy().into_owned(), opened_at: Some(now_rfc3339()) }, MAX_RECENT);
        // A failed history write must not block opening the project.
        if let Err(e) = save_records(dir, &next) {
            eprintln!("project: recent list not saved: {e}");
        }
    }
    if let Ok(mut g) = ACTIVE.lock() {
        *g = Some(root.clone());
    }
    // A watcher belongs to the root it was started for; its batches are relative to that old root.
    crate::fs_watch::stop_all();
    Ok(info(&root))
}

// ---- commands -------------------------------------------------------------------------------

fn data_dir(_app: &tauri::AppHandle) -> Result<PathBuf, String> {
    crate::fsutil::desktop_data_dir()
}

/// Opens the native folder dialog; `None` when the user cancels.
#[tauri::command]
pub async fn project_open(app: tauri::AppHandle) -> Result<Option<ProjectInfo>, String> {
    crate::core_host::require_local_mode().map_err(|e| e.message)?;
    let picked = rfd::AsyncFileDialog::new()
        .set_title("Open project folder")
        .pick_folder()
        .await;
    let Some(handle) = picked else { return Ok(None) };
    let info = activate(&data_dir(&app)?, handle.path())?;
    crate::tray::set_project_label(&app, Some(&info.name));
    Ok(Some(info))
}

/// Re-opens recent project `index` (as listed by `project_recent`).
#[tauri::command]
pub async fn project_open_recent(app: tauri::AppHandle, index: usize) -> Result<ProjectInfo, String> {
    crate::core_host::require_local_mode().map_err(|e| e.message)?;
    tauri::async_runtime::spawn_blocking(move || open_recent_now(&app, index))
        .await
        .map_err(|e| format!("open project task failed: {e}"))?
}

fn open_recent_now(app: &tauri::AppHandle, index: usize) -> Result<ProjectInfo, String> {
    let dir = data_dir(app)?;
    let list = valid_recent(&dir);
    let chosen = list.get(index).ok_or("no such recent project")?;
    let info = activate(&dir, chosen)?;
    crate::tray::set_project_label(app, Some(&info.name));
    Ok(info)
}

#[tauri::command]
pub fn project_active() -> Option<ProjectInfo> {
    // SSH mode: the project is the server folder the Explorer opened, not this computer's active root.
    if crate::workspace_backend::is_ssh_mode() {
        return crate::workspace_backend::project_info();
    }
    active_root().map(|r| info(&r))
}

#[tauri::command]
pub async fn project_recent(app: tauri::AppHandle) -> Result<Vec<ProjectInfo>, String> {
    // Off the main thread: validating a root on a stale network share can block for a long time.
    tauri::async_runtime::spawn_blocking(move || {
        Ok(valid_recent(&data_dir(&app)?).iter().map(|r| info(r)).collect())
    })
    .await
    .map_err(|e| format!("recent projects task failed: {e}"))?
}

// ---- new project, close, recent management -------------------------------------------------

/// One entry of the recent list as the Welcome page shows it.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct RecentEntry {
    pub name: String,
    pub root: String,
    /// `ok`, `missing` (really gone, or not a folder any more), `unavailable` (cannot be read now, or its volume is not mounted;
    /// the folder may still exist) or `refused` (too broad now).
    pub status: &'static str,
    /// Why an entry cannot be opened; plain text.
    pub reason: Option<String>,
    /// Index to pass to `project_open_recent` (only for `ok` entries).
    pub open_index: Option<usize>,
    /// Index in the stored list, for `project_forget_recent`.
    pub stored_index: usize,
    /// When the project was last opened, RFC 3339 UTC (`2026-11-02T10:00:00Z`); `None` for entries stored before times were kept.
    pub opened_at: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct RecentList {
    pub entries: Vec<RecentEntry>,
    /// True when the stored list existed but could not be read (unreadable, oversized or not a list).
    pub reset: bool,
}

/// Raw list with a status per entry. Pure on a directory so it is testable.
pub fn recent_with_status(dir: &Path) -> RecentList {
    let reset = recent_file_state(dir) == RecentFile::Malformed;
    let mut open_index = 0usize;
    let entries = load_recent_records(dir)
        .into_iter()
        .enumerate()
        .map(|(stored_index, rec)| {
            let p = rec.root;
            let opened_at = rec.opened_at;
            let path = Path::new(&p);
            match validate_root(path) {
                Ok(real) => {
                    let e = RecentEntry { name: display_name(&real), root: real.to_string_lossy().into_owned(), status: "ok", reason: None, open_index: Some(open_index), stored_index, opened_at };
                    open_index += 1;
                    e
                }
                Err(err) => {
                    let (status, reason) = match std::fs::metadata(path) {
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                            // /Volumes/<name> is the mount point: when it is absent the volume is unmounted, not the folder gone.
                            // The same holds for a path whose root is absent (Windows: an unplugged drive, an offline share).
                            let volume: PathBuf = path.components().take(3).collect();
                            let no_root = path.ancestors().last().is_some_and(|r| !r.as_os_str().is_empty() && !r.exists());
                            let unmounted = no_root || (path.starts_with("/Volumes") && path.components().count() > 3 && !volume.exists()) || linux_volume_unmounted(path);
                            if unmounted { ("unavailable", "The volume is not mounted.") } else { ("missing", "The folder was moved or deleted.") }
                        }
                        Err(_) => ("unavailable", "This folder cannot be read right now."),
                        Ok(_) if err.contains("too broad") => ("refused", "This folder is too broad to open as a project."),
                        Ok(meta) if !meta.is_dir() => ("missing", "This is no longer a folder."),
                        // The folder exists, so it is never "missing" ("Remove missing" forgets those): it overlaps the app's own data, or cannot be resolved.
                        Ok(_) => ("refused", "This folder cannot be opened as a project."),
                    };
                    let reason = reason.to_string();
                    let name = display_name(path);
                    RecentEntry { name, root: shown_root(&p), status, reason: Some(reason), open_index: None, stored_index, opened_at }
                }
            }
        })
        .collect();
    RecentList { entries, reset }
}

/// The mount directory of a Linux volume path (`/media/<user>/<name>`, `/run/media/<user>/<name>`, `/mnt/<name>`), or
/// `None` for any other path. Pure, so the mapping is testable without mounting anything.
fn linux_mount_dir(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let names: Vec<&str> = path.components().skip(1).filter_map(|c| c.as_os_str().to_str()).collect();
    let depth = match names.as_slice() {
        ["media", ..] => 3,
        ["run", "media", ..] => 4,
        ["mnt", ..] => 2,
        _ => return None,
    };
    (names.len() >= depth).then(|| path.components().take(depth + 1).collect())
}

/// True when `dir` is a mount point, i.e. its device differs from its parent's. An absent directory is not one.
#[cfg(unix)]
fn is_mount_point(dir: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(meta) = std::fs::metadata(dir) else { return false };
    let Some(parent) = dir.parent().and_then(|p| std::fs::metadata(p).ok()) else { return false };
    meta.dev() != parent.dev()
}

/// Windows has no mount-point test here; the Linux volume check then never reports a volume as unmounted.
#[cfg(not(unix))]
fn is_mount_point(_dir: &Path) -> bool {
    true
}

/// A Linux volume path whose mount directory is unmounted (see `unmounted_at`).
fn linux_volume_unmounted(path: &Path) -> bool {
    linux_mount_dir(path).is_some_and(|mount| unmounted_at(&mount))
}

/// True when nothing is mounted at `mount`: the directory is absent, or it is not a mount point and is empty.
/// A plain folder with projects in it (e.g. `/mnt/work` on the root disk) is not unmounted: its projects are
/// real. An unmounted mount point is normally an empty directory, so the empty test is what tells them apart.
fn unmounted_at(mount: &Path) -> bool {
    !mount.exists()
        || (!is_mount_point(mount) && std::fs::read_dir(mount).map(|mut d| d.next().is_none()).unwrap_or(false))
}

/// The stored root as the list shows it: control characters removed. `forget_recent_in` matches against this too.
fn shown_root(stored: &str) -> String {
    stored.chars().filter(|c| !c.is_control()).collect()
}

/// Removes entry `index` from the stored list when its shown root (see `shown_root`) equals `root`, the string the page
/// displayed. A stale index changes nothing. Only the list is edited: no file or folder is touched.
pub fn forget_recent_in(dir: &Path, index: usize, root: &str) -> Result<bool, String> {
    let _one = RECENT_EDIT.lock();
    let list = load_recent_records(dir);
    if list.get(index).map(|r| shown_root(&r.root)).as_deref() != Some(root) {
        return Ok(false);
    }
    let mut next = list;
    next.remove(index);
    save_records(dir, &next)?;
    Ok(true)
}

/// Clears the active project (the recent list is kept). Nothing on disk is touched.
fn deactivate() {
    if let Ok(mut g) = ACTIVE.lock() {
        *g = None;
    }
    crate::fs_watch::stop_all();
}

/// Recent projects with a status each, plus whether the stored list had to be ignored.
#[tauri::command]
pub async fn project_recent_all(app: tauri::AppHandle) -> Result<RecentList, String> {
    // Off the main thread: every stored root is canonicalised, and a stale share would beachball the Welcome screen.
    tauri::async_runtime::spawn_blocking(move || Ok(recent_with_status(&data_dir(&app)?)))
        .await
        .map_err(|e| format!("recent projects task failed: {e}"))?
}

/// Drops one entry from the recent list (never deletes anything on disk). `false` when the list changed meanwhile.
#[tauri::command]
pub fn project_forget_recent(app: tauri::AppHandle, index: usize, root: String) -> Result<bool, String> {
    forget_recent_in(&data_dir(&app)?, index, &root)
}

/// Closes the active project: back to "no project". Never deletes or changes any file.
#[tauri::command]
pub async fn project_close(app: tauri::AppHandle) {
    // SSH mode closes the server folder; this computer's active root is not touched. Closing the helper channel
    // waits for its threads, so it runs off the UI thread.
    if crate::workspace_backend::is_ssh_mode() {
        let _ = tauri::async_runtime::spawn_blocking(crate::workspace_backend::reset).await;
        return;
    }
    deactivate();
    crate::tray::set_project_label(&app, None);
}

/// New project: validates `name`, opens a host folder dialog for the PARENT, creates `<parent>/<name>`,
/// scaffolds it like the Mac app and makes it the active project. `None` when the user cancels.
#[tauri::command]
pub async fn project_create(app: tauri::AppHandle, name: String) -> Result<Option<CreatedProjectInfo>, String> {
    crate::core_host::require_local_mode().map_err(|e| e.message)?;
    let name = llmide_workspace_core::project::scaffold::validate_name(&name)?;
    let picked = rfd::AsyncFileDialog::new()
        .set_title(format!("Choose where to create \"{name}\""))
        .pick_folder()
        .await;
    let Some(handle) = picked else { return Ok(None) };
    let created = llmide_workspace_core::project::scaffold::create_project(handle.path(), &name, &local_home())?;
    let project = activate(&data_dir(&app)?, &created.root)?;
    crate::tray::set_project_label(&app, Some(&project.name));
    Ok(Some(CreatedProjectInfo { project, warning: created.warning }))
}

/// `ACTIVE` is process-global: tests that open projects, or set the active root, take turns on this lock.
#[cfg(test)]
pub(crate) static ACTIVE_TESTS: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Sets the active root directly, for tests of commands that read it.
#[cfg(test)]
pub(crate) fn set_active_for_test(root: Option<PathBuf>) {
    if let Ok(mut g) = ACTIVE.lock() {
        *g = root;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    use llmide_workspace_core::test_util::TempDirGuard;

    fn scratch(name: &str) -> TempDirGuard {
        TempDirGuard::scratch("llmide-proj", name)
    }

    fn record(root: &str) -> RecentRecord {
        RecentRecord { root: root.to_string(), opened_at: None }
    }

    /// The stored roots, in order (the part of a parsed list these tests compare).
    fn roots(json: &str, max: usize) -> Vec<String> {
        parse_recent_records(json, max).into_iter().map(|r| r.root).collect()
    }

    #[test]
    fn recent_list_is_bounded_deduped_and_most_recent_first() {
        let mut l: Vec<RecentRecord> = Vec::new();
        for i in 0..25 {
            l = push_record(&l, record(&format!("/p/{i}")), MAX_RECENT);
        }
        assert_eq!(l.len(), MAX_RECENT);
        assert_eq!(l[0].root, "/p/24");
        l = push_record(&l, record("/p/20"), MAX_RECENT);
        assert_eq!(l[0].root, "/p/20");
        assert_eq!(l.iter().filter(|r| r.root == "/p/20").count(), 1);
        assert_eq!(l.len(), MAX_RECENT);
    }

    #[test]
    fn parse_recent_ignores_garbage_and_caps() {
        assert!(roots("not json", 10).is_empty());
        assert_eq!(roots("[1,\"/a\",null,\"/b\"]", 10), vec!["/a", "/b"]);
        let many = serde_json::to_string(&(0..50).map(|i| format!("/p/{i}")).collect::<Vec<_>>()).unwrap();
        assert_eq!(roots(&many, MAX_RECENT).len(), MAX_RECENT);
    }


    #[test]
    fn activate_sets_root_persists_recent_and_revalidates() {
        let _turn = ACTIVE_TESTS.lock().unwrap_or_else(|p| p.into_inner());
        let dir = scratch("data");
        let _root_proj = scratch("act");
        let proj = _root_proj.join("proj");
        fs::create_dir_all(&proj).unwrap();
        let info = activate(&dir, &proj).unwrap();
        assert_eq!(info.name, "proj");
        assert_eq!(active_root().unwrap(), fs::canonicalize(&proj).unwrap());
        assert_eq!(valid_recent(&dir).len(), 1);
        // a hand-edited recent file naming "/" is dropped on load
        fs::write(recent_file(&dir), "[\"/\",\"/nonexistent-xyz\"]").unwrap();
        assert!(valid_recent(&dir).is_empty());
        // oversized file is ignored
        fs::write(recent_file(&dir), vec![b' '; 70 * 1024]).unwrap();
        assert!(load_recent(&dir).is_empty());
        // a too-broad pick is refused and leaves the active root unchanged
        assert!(activate(&dir, Path::new("/")).is_err());
        assert_eq!(active_root().unwrap(), fs::canonicalize(&proj).unwrap());
    }

    #[test]
    fn opening_a_project_stops_the_file_watcher_of_the_previous_one() {
        let _turn = ACTIVE_TESTS.lock().unwrap_or_else(|p| p.into_inner());
        let dir = scratch("data-watch");
        let _root_old = scratch("watch-old");
        let old = _root_old.join("proj");
        let _root_new = scratch("watch-new");
        let new = _root_new.join("proj");
        fs::create_dir_all(&old).unwrap();
        fs::create_dir_all(&new).unwrap();
        activate(&dir, &old).unwrap();
        crate::fs_watch::install_for_test(&fs::canonicalize(&old).unwrap());
        assert!(crate::fs_watch::running());
        activate(&dir, &new).unwrap();
        assert!(!crate::fs_watch::running(), "the old root's watcher must not survive a project switch");
    }

    #[test]
    fn display_name_is_capped_and_clean() {
        let long = format!("/x/{}", "a".repeat(200));
        assert_eq!(display_name(Path::new(&long)).chars().count(), llmide_workspace_core::text::FOLDER_NAME_MAX_CHARS);
    }

    #[test]
    fn recent_status_marks_missing_and_refused_entries_and_numbers_open_indexes() {
        let dir = scratch("rs-data");
        let _root_a = scratch("rs-a");
        let a = _root_a.join("alpha");
        let _root_b = scratch("rs-b");
        let b = _root_b.join("beta");
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        let _root_gone = scratch("rs-gone");
        let gone = _root_gone.join("gone");
        let list = vec![
            fs::canonicalize(&a).unwrap().to_string_lossy().into_owned(),
            gone.to_string_lossy().into_owned(),
            "/".to_string(),
            fs::canonicalize(&b).unwrap().to_string_lossy().into_owned(),
        ];
        save_recent(&dir, &list).unwrap();
        let r = recent_with_status(&dir);
        assert!(!r.reset);
        let st: Vec<_> = r.entries.iter().map(|e| e.status).collect();
        assert_eq!(st, ["ok", "missing", "refused", "ok"]);
        assert_eq!(r.entries.iter().map(|e| e.open_index).collect::<Vec<_>>(), [Some(0), None, None, Some(1)]);
        // the open index agrees with what project_open_recent resolves
        assert_eq!(valid_recent(&dir).len(), 2);
        assert_eq!(r.entries[3].name, "beta");
        assert!(r.entries[1].reason.as_deref().unwrap().contains("moved or deleted"));
        assert!(r.entries[2].reason.as_deref().unwrap().contains("too broad"));
        assert_eq!(r.entries.iter().map(|e| e.stored_index).collect::<Vec<_>>(), [0, 1, 2, 3]);
    }

    #[test]
    fn recent_status_is_unavailable_for_an_unmounted_volume_and_missing_for_a_deleted_folder() {
        let dir = scratch("rs-volume");
        let _root_gone = scratch("rs-volume-gone");
        let gone = _root_gone.join("gone");
        // /Volumes/<name> does not exist, so the volume is unmounted: the folder may still be there.
        let unmounted = format!("/Volumes/llmide-test-unmounted-{}/proj", std::process::id());
        save_recent(&dir, &[gone.to_string_lossy().into_owned(), unmounted]).unwrap();
        let r = recent_with_status(&dir);
        assert_eq!(r.entries.iter().map(|e| e.status).collect::<Vec<_>>(), ["missing", "unavailable"]);
        assert_eq!(r.entries[1].reason.as_deref(), Some("The volume is not mounted."));
        assert!(r.entries.iter().all(|e| e.open_index.is_none()));
    }

    #[cfg(unix)]
    #[test]
    fn linux_mount_dir_maps_removable_and_network_paths_to_their_mount() {
        assert_eq!(linux_mount_dir(Path::new("/media/alice/USB/proj")), Some(PathBuf::from("/media/alice/USB")));
        assert_eq!(linux_mount_dir(Path::new("/run/media/alice/USB")), Some(PathBuf::from("/run/media/alice/USB")));
        assert_eq!(linux_mount_dir(Path::new("/mnt/nas/proj/x")), Some(PathBuf::from("/mnt/nas")));
        assert_eq!(linux_mount_dir(Path::new("/home/alice/proj")), None);
        assert_eq!(linux_mount_dir(Path::new("/media/alice")), None);
        assert_eq!(linux_mount_dir(Path::new("/mnt")), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_plain_directory_is_not_a_mount_point() {
        let base = scratch("mount-point");
        let inner = base.join("inner");
        fs::create_dir(&inner).unwrap();
        assert!(!is_mount_point(&inner));
        assert!(!is_mount_point(&base.join("absent")));
    }

    #[cfg(unix)]
    #[test]
    fn a_plain_folder_is_unmounted_only_when_it_is_absent_or_empty() {
        let base = scratch("unmounted-at");
        let full = base.join("full");
        fs::create_dir_all(full.join("proj")).unwrap();
        let empty = base.join("empty");
        fs::create_dir(&empty).unwrap();
        assert!(!unmounted_at(&full), "a plain folder with projects is not unmounted");
        assert!(unmounted_at(&empty), "an empty plain folder reads as an unmounted mount point");
        assert!(unmounted_at(&base.join("absent")));
    }

    #[cfg(unix)]
    #[test]
    fn recent_status_is_unavailable_for_an_absent_linux_mount() {
        let dir = scratch("rs-mnt");
        let mount = format!("/mnt/llmide-test-unmounted-{}", std::process::id());
        save_recent(&dir, &[format!("{mount}/proj")]).unwrap();
        let r = recent_with_status(&dir);
        assert_eq!((r.entries[0].status, r.entries[0].reason.as_deref()), ("unavailable", Some("The volume is not mounted.")));
    }

    #[test]
    fn recent_status_is_missing_for_a_path_that_is_now_a_file() {
        let dir = scratch("rs-file");
        let _root = scratch("rs-file-root");
        let file = _root.join("was-a-folder");
        fs::write(&file, "x").unwrap();
        save_recent(&dir, &[file.to_string_lossy().into_owned()]).unwrap();
        let r = recent_with_status(&dir);
        assert_eq!((r.entries[0].status, r.entries[0].reason.as_deref()), ("missing", Some("This is no longer a folder.")));
    }

    #[cfg(unix)]
    #[test]
    fn recent_status_is_unavailable_when_the_folder_cannot_be_read() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("rs-denied");
        let root = scratch("rs-denied-root");
        let locked = root.join("locked");
        let inside = locked.join("proj");
        fs::create_dir_all(&inside).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        save_recent(&dir, &[inside.to_string_lossy().into_owned()]).unwrap();
        let r = recent_with_status(&dir);
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        // Running as root can read the folder anyway: then there is nothing to assert.
        if r.entries[0].status != "ok" {
            assert_eq!(r.entries[0].status, "unavailable");
            assert_eq!(r.entries[0].reason.as_deref(), Some("This folder cannot be read right now."));
        }
    }

    #[test]
    fn recent_reset_flag_covers_unreadable_oversized_and_non_list_files() {
        let dir = scratch("rs-reset");
        assert!(!recent_with_status(&dir).reset, "no file is not a reset");
        fs::write(recent_file(&dir), "{broken").unwrap();
        assert!(recent_with_status(&dir).reset);
        fs::write(recent_file(&dir), "{\"a\":1}").unwrap();
        assert!(recent_with_status(&dir).reset);
        fs::write(recent_file(&dir), vec![b' '; 70 * 1024]).unwrap();
        assert!(recent_with_status(&dir).reset);
        fs::write(recent_file(&dir), "[]").unwrap();
        assert!(!recent_with_status(&dir).reset);
    }

    #[test]
    fn forgetting_a_root_with_control_characters_matches_what_was_shown() {
        let dir = scratch("rs-forget-ctrl");
        save_recent(&dir, &["/p/bell\u{7}".to_string(), "/p/new\nline".to_string(), "/p/other".to_string()]).unwrap();
        assert!(!forget_recent_in(&dir, 2, "/p/new").unwrap(), "a stale index names a different root: nothing changes");
        assert_eq!(load_recent(&dir).len(), 3);
        assert!(forget_recent_in(&dir, 0, "/p/bell").unwrap());
        assert!(forget_recent_in(&dir, 0, "/p/newline").unwrap());
        assert_eq!(load_recent(&dir), vec!["/p/other".to_string()]);
    }

    #[test]
    fn forgetting_edits_the_list_only_and_ignores_stale_indexes() {
        let dir = scratch("rs-forget");
        let _root_keep = scratch("rs-keep");
        let keep = _root_keep.join("proj");
        fs::create_dir_all(&keep).unwrap();
        fs::write(keep.join("data.txt"), "precious").unwrap();
        let root = fs::canonicalize(&keep).unwrap().to_string_lossy().into_owned();
        save_recent(&dir, &[root.clone(), "/p/other".to_string()]).unwrap();
        assert!(!forget_recent_in(&dir, 1, &root).unwrap(), "index names a different root: nothing changes");
        assert!(!forget_recent_in(&dir, 9, &root).unwrap());
        assert_eq!(load_recent(&dir).len(), 2);
        assert!(forget_recent_in(&dir, 0, &root).unwrap());
        assert_eq!(load_recent(&dir), vec!["/p/other".to_string()]);
        assert_eq!(fs::read_to_string(keep.join("data.txt")).unwrap(), "precious", "no file was touched");
    }

    #[test]
    fn closing_clears_the_active_root_and_keeps_the_recent_list() {
        let _turn = ACTIVE_TESTS.lock().unwrap_or_else(|p| p.into_inner());
        let dir = scratch("close-data");
        let _root_proj = scratch("close");
        let proj = _root_proj.join("proj");
        fs::create_dir_all(&proj).unwrap();
        activate(&dir, &proj).unwrap();
        assert!(active_root().is_some());
        deactivate();
        assert!(active_root().is_none());
        assert_eq!(valid_recent(&dir).len(), 1);
        assert!(proj.is_dir());
    }

    #[test]
    fn opening_an_empty_folder_scaffolds_it_like_the_mac_app() {
        let _turn = ACTIVE_TESTS.lock().unwrap_or_else(|p| p.into_inner());
        let data = scratch("scaf-data");
        let _root_root = scratch("scaf-open");
        let root = _root_root.join("new_llm");
        fs::create_dir_all(&root).unwrap();
        // The user's real case: a folder opened before it was ever scaffolded. The core refuses to register it
        // (no system/project.json), so opening it must create the project, as ProjectStore.openFolder does.
        assert!(!root.join("system/project.json").exists());
        let info = activate(&data, &root).unwrap();
        assert_eq!(info.name, "new_llm");
        assert!(root.join("system/project.json").is_file(), "the marker the core registers");
        for dir in ["llm-doc/source/meetings", "code", "data", "llm-doc", "templates", "commands", "system"] {
            assert!(root.join(dir).is_dir(), "{dir} must exist");
        }
        assert!(root.join("README.md").is_file());
        // Re-opening keeps the marker byte for byte (never a new id, never a clobbered file).
        let before = fs::read(root.join("system/project.json")).unwrap();
        activate(&data, &root).unwrap();
        assert_eq!(before, fs::read(root.join("system/project.json")).unwrap());
        deactivate();
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn a_non_empty_folder_without_the_marker_is_left_alone() {
        let _turn = ACTIVE_TESTS.lock().unwrap_or_else(|p| p.into_inner());
        let data = scratch("plain-data");
        let _root_root = scratch("plain-open");
        let root = _root_root.join("repo");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("Cargo.toml"), "[package]\nname = \"x\"\n").unwrap();
        fs::write(root.join("src/main.rs"), "fn main() {}\n").unwrap();
        activate(&data, &root).unwrap();
        assert!(!root.join("system").exists(), "a code repo is not scaffolded behind the user's back");
        assert!(!root.join("README.md").exists());
        assert_eq!(fs::read_to_string(root.join("Cargo.toml")).unwrap(), "[package]\nname = \"x\"\n");
        assert_eq!(fs::read_to_string(root.join("src/main.rs")).unwrap(), "fn main() {}\n");
        deactivate();
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn a_stray_ds_store_still_counts_as_empty() {
        let _turn = ACTIVE_TESTS.lock().unwrap_or_else(|p| p.into_inner());
        let data = scratch("ds-data");
        let _root_root = scratch("ds-open");
        let root = _root_root.join("proj");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(".DS_Store"), b"finder junk").unwrap();
        activate(&data, &root).unwrap();
        assert!(root.join("system/project.json").is_file());
        assert_eq!(fs::read(root.join(".DS_Store")).unwrap(), b"finder junk", "nothing existing is rewritten");
        deactivate();
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&data);
    }
}

#[cfg(test)]
mod recent_time_tests {
    use llmide_workspace_core::test_util::TempDirGuard;

    use super::*;
    use std::fs;

    fn scratch(name: &str) -> TempDirGuard {
        TempDirGuard::scratch("llmide-recent", name)
    }

    fn rec(root: &str, at: Option<&str>) -> RecentRecord {
        RecentRecord { root: root.into(), opened_at: at.map(str::to_string) }
    }

    #[test]
    fn old_format_loads_with_no_time_and_keeps_its_order() {
        let dir = scratch("old");
        fs::write(recent_file(&dir), "[\"/a\",\"/b\",\"/c\"]").unwrap();
        let recs = load_recent_records(&dir);
        assert_eq!(recs, vec![rec("/a", None), rec("/b", None), rec("/c", None)]);
        assert_eq!(load_recent(&dir), vec!["/a", "/b", "/c"]);
        assert_eq!(recent_file_state(&dir), RecentFile::Readable, "old files are not malformed");
    }

    #[test]
    fn new_format_round_trips_with_times() {
        let dir = scratch("new");
        let list = vec![rec("/a", Some("2026-11-02T10:00:00Z")), rec("/b", None)];
        save_records(&dir, &list).unwrap();
        let body = fs::read_to_string(recent_file(&dir)).unwrap();
        assert!(body.contains("\"openedAt\":\"2026-11-02T10:00:00Z\""), "{body}");
        assert!(!body.contains("openedAt\":null"), "a missing time is omitted, not null: {body}");
        assert_eq!(load_recent_records(&dir), list);
    }

    #[test]
    fn mixed_and_hostile_entries_are_read_safely() {
        let json = r#"[
            "/old",
            {"root":"/new","openedAt":"2026-11-02T10:00:00.123Z","futureField":{"x":1}},
            {"root":"/bad-time","openedAt":"yesterday"},
            {"root":"/offset","openedAt":"2026-11-02T10:00:00+09:00"},
            {"noroot":true},
            {"root":5},
            42, null, true
        ]"#;
        assert_eq!(
            parse_recent_records(json, 50),
            vec![
                rec("/old", None),
                rec("/new", Some("2026-11-02T10:00:00.123Z")),
                rec("/bad-time", None),
                rec("/offset", None),
            ]
        );
        let parsed: Vec<String> = parse_recent_records(json, 50).into_iter().map(|r| r.root).collect();
        assert_eq!(parsed, vec!["/old", "/new", "/bad-time", "/offset"]);
    }

    #[test]
    fn rfc3339_is_strict_utc_and_formats_known_instants() {
        assert_eq!(format_rfc3339_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_rfc3339_utc(1_700_000_000), "2023-11-14T22:13:20Z");
        assert_eq!(format_rfc3339_utc(951_782_400), "2000-02-29T00:00:00Z", "leap day");
        for ok in ["2023-11-14T22:13:20Z", "2000-02-29T00:00:00Z", "2023-11-14T22:13:20.5Z", "2023-11-14T22:13:20.123456789Z"] {
            assert!(valid_rfc3339_utc(ok), "{ok}");
        }
        for bad in [
            "2023-13-01T00:00:00Z",
            "2023-02-29T00:00:00Z",
            "2023-11-14T24:00:00Z",
            "2023-11-14T22:13:20+00:00",
            "2023-11-14 22:13:20Z",
            "2023-11-14T22:13:20.Z",
            "2023-11-14T22:13:20.1234567890Z",
            "",
            "Z",
            "2023-11-14T22:13:2\u{e9}Z",
            "\u{e9}023-11-14T22:13:20.123Z",
            "2023-11-14T22:13:20.1\u{0663}Z",
        ] {
            assert!(!valid_rfc3339_utc(bad), "{bad} must be refused");
        }
        assert!(valid_rfc3339_utc(&now_rfc3339()));
    }

    #[test]
    fn ordering_is_stored_order_and_reopening_moves_a_project_to_the_front() {
        let list = vec![rec("/x", None), rec("/y", Some("2026-01-01T00:00:00Z"))];
        let next = push_record(&list, rec("/y", Some("2026-11-02T10:00:00Z")), MAX_RECENT);
        assert_eq!(next, vec![rec("/y", Some("2026-11-02T10:00:00Z")), rec("/x", None)]);
        let again = push_record(&next, rec("/z", Some("2026-11-02T11:00:00Z")), MAX_RECENT);
        assert_eq!(again.iter().map(|r| r.root.as_str()).collect::<Vec<_>>(), ["/z", "/y", "/x"]);
    }

    #[test]
    fn the_list_stays_bounded_on_disk() {
        let dir = scratch("bounded");
        let mut list: Vec<RecentRecord> = Vec::new();
        for i in 0..25 {
            list = push_record(&list, rec(&format!("/p/{i}"), Some("2026-11-02T10:00:00Z")), MAX_RECENT);
        }
        save_records(&dir, &list).unwrap();
        assert_eq!(load_recent_records(&dir).len(), MAX_RECENT);
        // A hand-edited file with far too many entries is capped on read too.
        let many: Vec<String> = (0..50).map(|i| format!("/p/{i}")).collect();
        fs::write(recent_file(&dir), serde_json::to_string(&many).unwrap()).unwrap();
        assert_eq!(load_recent_records(&dir).len(), MAX_RECENT);
    }

    #[test]
    fn a_malformed_file_is_set_aside_once_and_never_overwritten_blindly() {
        let dir = scratch("malformed");
        fs::write(recent_file(&dir), "{broken, but the user's").unwrap();
        save_records(&dir, &[rec("/a", Some("2026-11-02T10:00:00Z"))]).unwrap();
        assert_eq!(fs::read_to_string(malformed_aside(&dir)).unwrap(), "{broken, but the user's", "the bad bytes are kept");
        assert_eq!(load_recent_records(&dir), vec![rec("/a", Some("2026-11-02T10:00:00Z"))]);
        // A second malformed file while the first copy is still set aside: refused, nothing overwritten.
        fs::write(recent_file(&dir), "not a list either").unwrap();
        assert!(save_records(&dir, &[rec("/b", None)]).is_err());
        assert_eq!(fs::read_to_string(malformed_aside(&dir)).unwrap(), "{broken, but the user's");
        assert_eq!(fs::read_to_string(recent_file(&dir)).unwrap(), "not a list either");
    }

    #[test]
    fn status_list_carries_the_opened_time_for_welcome() {
        let dir = scratch("status");
        let _root_proj = scratch("status-proj");
        let proj = _root_proj.join("proj");
        fs::create_dir_all(&proj).unwrap();
        let root = fs::canonicalize(&proj).unwrap().to_string_lossy().into_owned();
        save_records(&dir, &[rec(&root, Some("2026-11-02T10:00:00Z")), rec("/p/old", None)]).unwrap();
        let r = recent_with_status(&dir);
        assert_eq!(r.entries[0].opened_at.as_deref(), Some("2026-11-02T10:00:00Z"));
        assert_eq!(r.entries[1].opened_at, None);
        assert!(!r.reset);
    }

    #[test]
    fn forgetting_keeps_the_times_of_the_remaining_entries() {
        let dir = scratch("forget");
        let _root_proj = scratch("forget-proj");
        let proj = _root_proj.join("proj");
        fs::create_dir_all(&proj).unwrap();
        let root = fs::canonicalize(&proj).unwrap().to_string_lossy().into_owned();
        save_records(&dir, &[rec("/p/other", Some("2026-01-01T00:00:00Z")), rec(&root, Some("2026-11-02T10:00:00Z"))]).unwrap();
        assert!(forget_recent_in(&dir, 0, "/p/other").unwrap());
        assert_eq!(load_recent_records(&dir), vec![rec(&root, Some("2026-11-02T10:00:00Z"))]);
    }
}
