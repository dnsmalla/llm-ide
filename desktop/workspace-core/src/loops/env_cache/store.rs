//! The cache folder: restoring an entry into a worktree, saving a built one, evicting a bad one and pruning old keys.

use std::path::{Path, PathBuf};

use super::*;

/// Most cache keys kept; the least recently used go first.
pub(super) const MAX_KEYS_KEPT: usize = 4;

pub(super) fn read_origin(entry: &Path) -> Vec<String> {
    let Ok(text) = std::fs::read_to_string(entry.join("meta.json")) else { return Vec::new() };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return Vec::new() };
    v.get("origins").and_then(|x| x.as_array()).map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

/// Why a restore failed, so the caller only discards a cache entry that is itself at fault.
#[derive(Debug)]
pub(super) enum RestoreError {
    /// The worktree refused the restore (a symlinked parent): the entry is fine.
    Worktree(String),
    /// Writing into the worktree failed (full disk, ...): the entry is fine.
    Write(String),
    /// Reading the entry failed (corrupt or unreadable): the entry is bad.
    Entry(String),
}

impl RestoreError {
    pub(super) fn message(&self) -> &str {
        match self {
            RestoreError::Worktree(m) | RestoreError::Write(m) | RestoreError::Entry(m) => m,
        }
    }

    pub(super) fn entry_is_bad(&self) -> bool {
        matches!(self, RestoreError::Entry(_))
    }
}

/// Copies the cached paths for `key` into `worktree`. `Ok(false)` is a miss. A path that already exists in the worktree
/// is left alone. Text files that name the folder the environment was built in are pointed at `worktree`.
pub(super) fn restore_classified(project: &Path, worktree: &Path, spec: &EnvCacheSpec, key: &str) -> Result<bool, RestoreError> {
    let entry = cache_root(project).join(key);
    let files = entry.join("files");
    if !files.is_dir() || !spec.paths.iter().all(|p| entry_exists(&files.join(p))) {
        return Ok(false);
    }
    // Every spelling the old worktree had becomes the new worktree's resolved path: it names the same folder as any
    // other spelling, and it is the one a process started inside it sees as its working directory.
    let new = path_variants(worktree).pop().unwrap_or_default();
    let mut pairs: Vec<(String, String)> = Vec::new();
    for old in read_origin(&entry) {
        if !old.is_empty() && old != new {
            pairs.push((old, new.clone()));
        }
    }
    pairs.sort_by_key(|(old, _)| std::cmp::Reverse(old.len()));
    // Refuse before anything is written: a symlinked parent would send the copy outside the worktree.
    for rel in &spec.paths {
        parent_link_free(worktree, rel).map_err(RestoreError::Worktree)?;
    }
    let mut created: Vec<&String> = Vec::new();
    let restored = (|| -> Result<(), RestoreError> {
        for rel in &spec.paths {
            let dst = worktree.join(rel);
            if entry_exists(&dst) {
                continue;
            }
            created.push(rel);
            copy_path(&files.join(rel), &dst).map_err(|e| match e {
                CopyFail::Source(m) => RestoreError::Entry(m),
                CopyFail::Dest(m) => RestoreError::Write(m),
            })?;
            if !pairs.is_empty() {
                let mut budget = MAX_ENTRIES;
                rewrite_prefix(&dst, &pairs, 0, &mut budget).map_err(RestoreError::Write)?;
            }
        }
        Ok(())
    })();
    if let Err(e) = restored {
        // Never leave a half-restored environment that looks ready to the next prepare.
        return Err(match remove_created(worktree, &created) {
            Ok(()) => e,
            Err(rm) => {
                let msg = format!("{} (and the partial restore could not be removed: {rm})", e.message());
                match e {
                    RestoreError::Worktree(_) => RestoreError::Worktree(msg),
                    RestoreError::Write(_) => RestoreError::Write(msg),
                    RestoreError::Entry(_) => RestoreError::Entry(msg),
                }
            }
        });
    }
    #[cfg(unix)]
    if let Ok(f) = std::fs::OpenOptions::new().write(true).open(entry.join("meta.json")) {
        let _ = f.set_modified(std::time::SystemTime::now());
    }
    Ok(true)
}

/// Stores the built `paths` of `worktree` under `key`. Built beside the final folder and renamed into place, so a
/// reader never sees a half-written entry and two runs that built the same key at once simply keep the first.
pub fn save(project: &Path, worktree: &Path, spec: &EnvCacheSpec, key: &str) -> Result<(), String> {
    let root = cache_root(project);
    let finalized = root.join(key);
    if finalized.exists() {
        return Ok(());
    }
    std::fs::create_dir_all(&root).map_err(|e| format!("cannot create the environment cache folder: {e}"))?;
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let tmp = root.join(format!(".tmp-{}-{nanos}", std::process::id()));
    let built = (|| -> Result<(), String> {
        for rel in &spec.paths {
            parent_link_free(worktree, rel).map_err(|e| format!("not cached, {e}"))?;
            let src = worktree.join(rel);
            if !entry_exists(&src) {
                return Err(format!("the setup command did not create {rel}"));
            }
            copy_path(&src, &tmp.join("files").join(rel)).map_err(CopyFail::into_message)?;
        }
        let meta = serde_json::json!({ "origins": path_variants(worktree) });
        std::fs::write(tmp.join("meta.json"), meta.to_string()).map_err(|e| format!("cannot write the cache entry: {e}"))
    })();
    if let Err(e) = built {
        let _ = remove_any(&tmp);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp, &finalized) {
        let _ = remove_any(&tmp);
        if !finalized.exists() {
            return Err(format!("cannot store the environment cache: {e}"));
        }
    }
    prune(&root, key);
    Ok(())
}

/// Drops a cache key. Read-only trees are made deletable first; only when it still cannot be deleted is it renamed out
/// of the way so the key is free again, and `prune` retries removing such `.tmp-` leftovers once they are stale.
pub(super) fn evict(project: &Path, key: &str) {
    let root = cache_root(project);
    let entry = root.join(key);
    if remove_tree_forced(&entry).is_ok() {
        return;
    }
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let _ = std::fs::rename(&entry, root.join(format!(".tmp-evicted-{}-{nanos}", std::process::id())));
}

/// Keeps the `MAX_KEYS_KEPT` most recently used keys (and always `keep`); drops stale half-built folders.
pub(super) fn prune(root: &Path, keep: &str) {
    let Ok(entries) = std::fs::read_dir(root) else { return };
    let mut keys: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let path = e.path();
        let used = std::fs::metadata(path.join("meta.json")).or_else(|_| std::fs::metadata(&path)).and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
        if name.starts_with(".tmp-") {
            let stale = std::time::SystemTime::now().duration_since(used).map(|d| d.as_secs() > 3600).unwrap_or(false);
            if stale {
                let _ = remove_tree_forced(&path);
            }
            continue;
        }
        if name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit()) {
            keys.push((used, path));
        }
    }
    keys.sort_by_key(|(used, _)| std::cmp::Reverse(*used));
    for (i, (_, path)) in keys.iter().enumerate() {
        if i >= MAX_KEYS_KEPT && path.file_name().and_then(|n| n.to_str()) != Some(keep) {
            let _ = remove_tree_forced(path);
        }
    }
}
