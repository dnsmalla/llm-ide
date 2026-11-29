//! Settings > Storage: the real disk use of everything the desktop keeps, and a clear for the parts that are safe
//! to delete. Every path is resolved here and cleared by item id from a fixed allow-list; the webview never
//! supplies a path. Walks and clears never follow symlinks.

use std::path::{Path, PathBuf};

use serde::Serialize;

const APP_ID: &str = "com.llmide.desktop";

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StorageItem {
    pub id: String,
    pub label: String,
    pub location: String,
    pub bytes: u64,
    pub kind: &'static str,
    pub clearable: bool,
    pub note: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StorageReport {
    pub items: Vec<StorageItem>,
    pub total_bytes: u64,
}

struct Spec {
    id: &'static str,
    label: &'static str,
    kind: &'static str,
    clearable: bool,
    note: &'static str,
    /// Folders (their contents are cleared) or files (truncated).
    paths: Vec<PathBuf>,
}

/// Bytes under `p`, symlinks counted as 0 and never followed; missing = 0.
fn size_of(p: &Path) -> u64 {
    let Ok(m) = std::fs::symlink_metadata(p) else { return 0 };
    if m.file_type().is_symlink() {
        0
    } else if m.is_dir() {
        std::fs::read_dir(p).map(|rd| rd.flatten().map(|e| size_of(&e.path())).sum()).unwrap_or(0)
    } else {
        m.len()
    }
}

/// Empties a folder (keeping it) or truncates a file; returns the bytes freed. Symlinks are unlinked, never followed.
fn clear_path(p: &Path) -> Result<u64, String> {
    clear_path_keeping(p, None)
}

/// `clear_path`, leaving the folder's entry named `keep` (a build lock this call holds) in place.
fn clear_path_keeping(p: &Path, keep: Option<&str>) -> Result<u64, String> {
    let Ok(m) = std::fs::symlink_metadata(p) else { return Ok(0) };
    let before = size_of(p);
    if m.file_type().is_symlink() {
        return Ok(0);
    }
    if m.is_dir() {
        // Keep going past an entry that cannot be removed (a running program is locked on Windows): free the rest.
        let mut failed: Option<String> = None;
        for e in std::fs::read_dir(p).map_err(|e| format!("cannot read {}: {e}", p.display()))?.flatten() {
            if keep.is_some_and(|k| e.file_name() == k) { continue; }
            let ep = e.path();
            let Ok(em) = std::fs::symlink_metadata(&ep) else { continue };
            let r = if em.is_dir() && !em.file_type().is_symlink() { std::fs::remove_dir_all(&ep) } else { std::fs::remove_file(&ep) };
            if let Err(err) = r { failed.get_or_insert_with(|| format!("{} could not be removed ({err}); it may be in use", ep.display())); }
        }
        let freed = before.saturating_sub(size_of(p));
        if let Some(why) = failed {
            if freed == 0 { return Err(why); }
        }
        return Ok(freed);
    } else if m.is_file() {
        std::fs::OpenOptions::new().write(true).truncate(true).open(p).map_err(|e| format!("cannot clear {}: {e}", p.display()))?;
    }
    Ok(before)
}

fn clear_in(specs: &[Spec], id: &str) -> Result<u64, String> {
    let s = specs.iter().find(|s| s.id == id).ok_or("unknown storage item")?;
    if !s.clearable {
        return Err("This item is not cleared here.".into());
    }
    if id == "loop-env-cache" && crate::loop_runner::refuse_if_stage_running().is_err() {
        return Err("A Loop step is running; clear the environment cache when it ends.".into());
    }
    let lock = match id {
        "rust-debug-build" | "rust-release-build" => Some(".cargo-lock"),
        "swift-build" => Some(".lock"),
        _ => None,
    };
    match lock {
        Some(name) => s.paths.iter().try_fold(0u64, |n, p| Ok(n + clear_build_dir(p, name)?.ok_or("A build is running in this folder; clear it when the build finishes.")?)),
        None => s.paths.iter().try_fold(0u64, |n, p| Ok(n + clear_path(p)?)),
    }
}

fn with_suffixes(p: PathBuf) -> Vec<PathBuf> {
    ["", "-wal", "-shm"].iter().map(|s| { let mut o = p.clone().into_os_string(); o.push(s); PathBuf::from(o) }).collect()
}

fn specs() -> Result<Vec<Spec>, String> {
    let data = crate::fsutil::desktop_data_dir()?;
    let home = std::env::var("HOME").ok().map(PathBuf::from).or_else(|| std::env::var("USERPROFILE").ok().map(PathBuf::from));
    let mac = cfg!(target_os = "macos");
    let cache = if mac {
        home.as_ref().map(|h| h.join("Library/Caches").join(APP_ID))
    } else if cfg!(windows) {
        // Only WebView2's HTTP cache: the rest of %LOCALAPPDATA%\<id>\EBWebView is the web view's profile, which holds
        // this app's saved screen settings (localStorage) and must never be cleared here.
        std::env::var("LOCALAPPDATA").ok().map(|l| PathBuf::from(l).join(APP_ID).join("EBWebView").join("Default").join("Cache"))
    } else {
        std::env::var("XDG_CACHE_HOME").ok().map(PathBuf::from).or_else(|| home.as_ref().map(|h| h.join(".cache"))).map(|c| c.join(APP_ID))
    };
    let core = data.join("core");
    let mut logs = vec![core.join("server.log"), data.join("core.log")];
    if mac {
        if let Some(h) = &home {
            let dir = h.join("Library/Logs");
            logs.extend(std::fs::read_dir(&dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| {
                p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("llmide-") && n.ends_with(".log"))
            }));
        }
    }
    let mut v = vec![
        Spec { id: "core-db", label: "Meetings, notes and search", kind: "data", clearable: false, note: "Meetings, notes, the search index and settings. Your data: not cleared here.", paths: with_suffixes(core.join("data.db")) },
        Spec { id: "agent-db", label: "Agent run history", kind: "data", clearable: false, note: "Agent run history. Clear it with the buttons below.", paths: with_suffixes(core.join("agent.db")) },
        Spec { id: "chats", label: "Chats", kind: "data", clearable: false, note: "Your chats.", paths: vec![data.join("chats"), data.join("chat-store")] },
        Spec { id: "backups", label: "Automatic backups", kind: "data", clearable: false, note: "Automatic backups of your data; the oldest are removed by the backup setting.", paths: vec![core.join("backups")] },
    ];
    if mac {
        if let Some(h) = &home {
            v.push(Spec { id: "web-storage", label: "Saved screen settings", kind: "data", clearable: false, note: "Holds this app's saved screen settings; not cleared here.", paths: vec![h.join("Library/WebKit").join(APP_ID)] });
        }
    }
    if let Some(c) = cache {
        v.push(Spec { id: "web-cache", label: "Web view cache", kind: "cache", clearable: true, note: "Rebuilt automatically; pages may load a little slower once.", paths: vec![c] });
    }
    v.push(Spec { id: "logs", label: "Logs", kind: "log", clearable: true, note: "Diagnostic logs. Clearing removes them; new ones start at once.", paths: logs });
    if let Some(root) = crate::project::active_root() {
        let sys = root.join("system");
        v.push(Spec { id: "loop-env-cache", label: "Loop test environments", kind: "cache", clearable: true, note: "Installed test environments for Loop runs; rebuilt on the next run (the first one is slower).", paths: vec![sys.join("loop-env-cache")] });
        v.push(Spec { id: "loop-worktrees", label: "Loop work branches", kind: "work", clearable: false, note: "Loop and Factory work branches; they can hold changes that were never shipped. Use Clean up… on the Factory board.", paths: vec![sys.join("loop-worktrees")] });
    }
    // Developer build output: shown only when this app runs from a source checkout (the build folders exist there).
    // CARGO_MANIFEST_DIR is desktop/src-tauri of the checkout this binary was built from.
    if let Ok(checkout) = std::fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")) {
        for (id, label, rel, note) in [
            ("rust-debug-build", "Rust build output (debug)", "desktop/src-tauri/target/debug", "Compiled Rust from development builds and tests; it only grows. The next build recompiles everything once (several minutes). Close running builds first."),
            ("rust-release-build", "Rust build output (release)", "desktop/src-tauri/target/release", "Release builds and the app packaged from this checkout; the next release build recreates them. Close running builds first."),
            ("swift-build", "Swift build output (graph-kit)", "graph-kit/.build", "Compiled graph-kit Swift tools; rebuilt the next time graph-kit is built."),
        ] {
            let p = checkout.join(rel);
            if p.is_dir() {
                v.push(Spec { id, label, kind: "build", clearable: true, note, paths: vec![p] });
            }
        }
    }
    v.push(Spec { id: "self-heal-worktrees", label: "Self-Heal proposals", kind: "work", clearable: false, note: "Self-Heal fix proposals; apply or discard them in Settings → Self-Heal.", paths: vec![data.join("self-heal").join("loop-worktrees")] });
    Ok(v)
}

fn display(p: &Path, home: Option<&Path>) -> String {
    match home.and_then(|h| p.strip_prefix(h).ok()) {
        Some(rest) => format!("~/{}", rest.display()),
        None => p.display().to_string(),
    }
}

fn report_of(specs: &[Spec]) -> StorageReport {
    let home = std::env::var("HOME").ok().map(PathBuf::from);
    let items: Vec<StorageItem> = specs
        .iter()
        .map(|s| StorageItem {
            id: s.id.into(),
            label: s.label.into(),
            location: s.paths.iter().map(|p| display(p, home.as_deref())).collect::<Vec<_>>().join(", "),
            bytes: s.paths.iter().map(|p| size_of(p)).sum(),
            kind: s.kind,
            clearable: s.clearable,
            note: s.note.into(),
        })
        .collect();
    let total_bytes = items.iter().map(|i| i.bytes).sum();
    StorageReport { items, total_bytes }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| format!("task failed: {e}"))?
}

/// Cargo never removes old artefacts, so the checkout's debug build output only grows. 0 = never; strictly greater.
fn should_clean(bytes: u64, cap_gb: u32) -> bool {
    cap_gb > 0 && bytes > u64::from(cap_gb) * (1 << 30)
}

/// At app start: clear the checkout's Rust debug build output when it passes the `buildCleanGb` pref. Local files only.
/// True while a Cargo build holds `<target profile dir>/.cargo-lock` (Cargo locks it for the whole build). Clearing then
/// would delete a running build's files, so it is skipped or refused.
/// Clears a build folder while holding the build tool's own lock file (cargo's `.cargo-lock`, SwiftPM's `.lock`), so a
/// build can neither be running nor start part-way through. `None`: a build holds the lock, nothing was touched.
fn clear_build_dir(dir: &Path, lock_name: &str) -> Result<Option<u64>, String> {
    let held = match std::fs::OpenOptions::new().read(true).write(true).open(dir.join(lock_name)) {
        Ok(f) => match f.try_lock() {
            Ok(()) => Some(f),
            Err(std::fs::TryLockError::WouldBlock) => return Ok(None),
            Err(std::fs::TryLockError::Error(e)) => return Err(format!("cannot check the build lock: {e}")),
        },
        Err(_) => None, // no lock file: no build has run here since it was last cleared
    };
    let freed = clear_path_keeping(dir, Some(lock_name))?;
    drop(held);
    Ok(Some(freed))
}

pub fn auto_clean_build_output() {
    // A release build still carries its build machine's checkout path; only a developer's own debug build cleans it.
    if !cfg!(debug_assertions) { return; }
    let Ok(checkout) = std::fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")) else { return };
    let p = checkout.join("desktop/src-tauri/target/debug");
    let cap = crate::prefs::stored().build_clean_gb;
    if cap == 0 || !p.is_dir() || !should_clean(size_of(&p), cap) {
        return;
    }
    match clear_build_dir(&p, ".cargo-lock") {
        Ok(Some(freed)) => eprintln!("cleared Rust debug build output: freed {freed} bytes"),
        Ok(None) => eprintln!("Rust debug build output is over its limit, but a build is running; it is cleared at a later start"),
        Err(_) => {}
    }
}

#[tauri::command]
pub async fn storage_report() -> Result<StorageReport, String> {
    blocking(|| Ok(report_of(&specs()?))).await
}

#[tauri::command]
pub async fn storage_clear(id: String) -> Result<u64, String> {
    blocking(move || clear_in(&specs()?, &id)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("llmide-storage-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn spec(id: &'static str, clearable: bool, paths: Vec<PathBuf>) -> Spec {
        Spec { id, label: "x", kind: "cache", clearable, note: "n", paths }
    }

    #[test]
    fn should_clean_is_off_at_zero_and_strictly_above_the_cap() {
        let gb = 1u64 << 30;
        assert!(!should_clean(100 * gb, 0));
        assert!(!should_clean(20 * gb, 20));
        assert!(should_clean(20 * gb + 1, 20));
        assert!(!should_clean(0, 1));
    }

    #[cfg(unix)]
    #[test]
    fn size_ignores_symlinks_and_missing_is_zero() {
        let d = tmp("size");
        let out = tmp("size-out");
        fs::write(out.join("big"), vec![0u8; 1000]).unwrap();
        fs::write(d.join("a"), vec![0u8; 10]).unwrap();
        std::os::unix::fs::symlink(&out, d.join("link")).unwrap();
        assert_eq!(size_of(&d), 10);
        assert_eq!(size_of(&d.join("nope")), 0);
    }

    #[test]
    fn allow_list_refuses_data_work_and_unknown_ids() {
        let d = tmp("allow");
        fs::write(d.join("f"), b"x").unwrap();
        let specs = vec![spec("core-db", false, vec![d.join("f")]), spec("loop-worktrees", false, vec![d.clone()])];
        assert!(clear_in(&specs, "core-db").is_err());
        assert!(clear_in(&specs, "loop-worktrees").is_err());
        assert!(clear_in(&specs, "/etc").is_err());
        assert!(d.join("f").exists());
    }

    #[cfg(unix)]
    #[test]
    fn clear_empties_folder_keeps_it_and_never_follows_a_link_out() {
        let d = tmp("clear");
        let out = tmp("clear-out");
        fs::write(out.join("keep"), b"keep").unwrap();
        fs::create_dir_all(d.join("sub")).unwrap();
        fs::write(d.join("sub/f"), vec![0u8; 20]).unwrap();
        std::os::unix::fs::symlink(&out, d.join("link")).unwrap();
        let log = d.join("..").join(format!("llmide-storage-{}-clear.log", std::process::id()));
        fs::write(&log, b"abcd").unwrap();
        let specs = vec![spec("web-cache", true, vec![d.clone()]), spec("logs", true, vec![log.clone()])];
        assert_eq!(clear_in(&specs, "web-cache").unwrap(), 20);
        assert!(d.is_dir() && fs::read_dir(&d).unwrap().count() == 0);
        assert!(out.join("keep").exists());
        assert_eq!(clear_in(&specs, "logs").unwrap(), 4);
        assert_eq!(fs::metadata(&log).unwrap().len(), 0);
        let _ = fs::remove_file(&log);
    }

    #[test]
    fn a_build_folder_is_cleared_only_while_its_lock_is_free_and_keeps_the_lock_file() {
        let d = tmp("build-lock");
        fs::write(d.join("artifact.o"), b"1234").unwrap();
        assert_eq!(clear_build_dir(&d, ".cargo-lock").unwrap(), Some(4), "no lock file: cleared");
        fs::write(d.join("artifact.o"), b"1234").unwrap();
        let lock = d.join(".cargo-lock");
        fs::write(&lock, b"").unwrap();
        let held = fs::OpenOptions::new().read(true).write(true).open(&lock).unwrap();
        held.lock().unwrap();
        assert_eq!(clear_build_dir(&d, ".cargo-lock").unwrap(), None, "a held lock: a build is running");
        assert!(d.join("artifact.o").exists(), "nothing touched while building");
        drop(held);
        assert_eq!(clear_build_dir(&d, ".cargo-lock").unwrap(), Some(4));
        assert!(lock.exists(), "the lock file stays, so a later build locks the same file");
        assert!(!d.join("artifact.o").exists());
        let _ = fs::remove_dir_all(&d);
    }
}
