//! The Loop's saved machine state (`system/loop/`, `llm-doc/loop/test/`) copied between the main tree and a run's
//! worktree. The state is excluded from every diff, so a worktree would otherwise start without it and end holding the
//! only copy. Only these two folders are ever copied; no link is followed.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::loops::worktree::{git, lossy, text, RunInfo};


#[cfg(test)]
#[path = "worktree_state_tests.rs"]
mod tests;

pub(crate) const STATE_DIRS: &[&str] = &["system/loop", "llm-doc/loop/test"];

pub(crate) const STATE_MAX_FILES: usize = 20_000;

pub(crate) const STATE_MAX_BYTES: u64 = 256 * 1024 * 1024;

/// One folder of the copy. `tracked` is `Some` only when copying BACK to the main tree: files git tracks there are never
/// overwritten or removed (the branch carries them), and the worktree is authoritative, so files it no longer has are
/// removed from the main tree too and a deletion is not undone by the next copy-in. Copying IN always overwrites: the
/// main tree is the authority (mtimes mean nothing, `git worktree add` stamps every tracked file with the current time).
/// `since` (copy back after an interrupted run only) copies just the files modified after it and removes nothing: the
/// main tree may hold saves another loop made since the run's copy-in.
pub(crate) fn copy_state_tree(src: &Path, dst: &Path, rel: &str, depth: usize, files: &mut usize, bytes: &mut u64, tracked: Option<&HashSet<String>>, since: Option<SystemTime>) -> Result<(), String> {
    if depth > 16 {
        return Err("the Loop's saved state is nested too deeply to copy".into());
    }
    if let Ok(m) = std::fs::symlink_metadata(dst) {
        if !m.is_dir() {
            return Err(format!("{} is not a folder; the Loop's saved state was not copied", lossy(dst)));
        }
    } else {
        std::fs::create_dir(dst).map_err(|e| format!("cannot create {}: {e}", lossy(dst)))?;
    }
    for entry in std::fs::read_dir(src).map_err(|e| format!("cannot read {}: {e}", lossy(src)))?.flatten() {
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let child = format!("{rel}/{}", entry.file_name().to_string_lossy());
        let Ok(meta) = std::fs::symlink_metadata(&from) else { continue };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            copy_state_tree(&from, &to, &child, depth + 1, files, bytes, tracked, since)?;
        } else if meta.is_file() {
            *files += 1;
            *bytes += meta.len();
            if *files > STATE_MAX_FILES || *bytes > STATE_MAX_BYTES {
                return Err("the Loop's saved state is too large to copy".into());
            }
            if tracked.is_some_and(|t| t.contains(&child)) {
                continue;
            }
            if since.is_some_and(|s| meta.modified().map_or(true, |m| m <= s)) {
                continue;
            }
            // Never write through a link or over a folder.
            if let Ok(m) = std::fs::symlink_metadata(&to) {
                if !m.is_file() {
                    continue;
                }
            }
            std::fs::copy(&from, &to).map_err(|e| format!("cannot copy {}: {e}", lossy(&from)))?;
        }
    }
    if let Some(t) = tracked.filter(|_| since.is_none()) {
        for entry in std::fs::read_dir(dst).map_err(|e| format!("cannot read {}: {e}", lossy(dst)))?.flatten() {
            let child = format!("{rel}/{}", entry.file_name().to_string_lossy());
            let gone = std::fs::symlink_metadata(src.join(entry.file_name())).is_err();
            let Ok(meta) = std::fs::symlink_metadata(entry.path()) else { continue };
            let holds_tracked = t.contains(&child) || t.iter().any(|p| p.starts_with(&format!("{child}/")));
            if gone && !holds_tracked && !meta.file_type().is_symlink() {
                let _ = if meta.is_dir() { std::fs::remove_dir_all(entry.path()) } else { std::fs::remove_file(entry.path()) };
            }
        }
    }
    Ok(())
}

/// The state files git tracks in the main tree (repo-relative), which a copy back never touches.
pub(crate) fn tracked_state_files(repo: &Path) -> Result<HashSet<String>, String> {
    let mut args = vec!["ls-files", "-z", "--"];
    args.extend(STATE_DIRS.iter().copied());
    Ok(String::from_utf8_lossy(&git(repo, &args)?).split('\0').filter(|p| !p.is_empty()).map(str::to_string).collect())
}

/// Present while a run's state is only in its worktree (set when the state goes in, cleared when it is copied back).
/// It lives in the worktree's git dir, so it survives a `.factory/` reset and goes away with the worktree. Present at
/// the next copy-in means the previous run never got its state back: the worktree copy is authoritative then.
pub(crate) fn state_marker(info: &RunInfo) -> Result<PathBuf, String> {
    let dir = text(git(Path::new(&info.worktree), &["rev-parse", "--absolute-git-dir"])?);
    Ok(PathBuf::from(dir).join("llmide-state-unsaved"))
}

/// Copies the Loop's saved state main tree -> worktree (`to_worktree`, at the start of a run) or worktree -> main tree
/// (at its end). Going in, a leftover marker means the last run's copy-back failed or was skipped: that state is copied
/// back first, then the main tree is copied in. Returns the number of folders copied.
pub fn sync_state_in(info: &RunInfo, to_worktree: bool) -> Result<usize, String> {
    let marker = state_marker(info)?;
    if to_worktree {
        if marker.exists() {
            // Only what the interrupted run changed after its copy-in goes back; the main tree may hold newer saves.
            // An unreadable marker time falls back to the epoch: every worktree file counts as newer, nothing is deleted.
            let since = std::fs::metadata(&marker).and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
            copy_state_dirs(info, false, Some(since))?;
            let _ = std::fs::remove_file(&marker);
        }
        let n = copy_state_dirs(info, true, None)?;
        std::fs::write(&marker, b"unsaved\n").map_err(|e| format!("cannot record the state marker: {e}"))?;
        Ok(n)
    } else {
        let n = copy_state_dirs(info, false, None)?;
        let _ = std::fs::remove_file(&marker);
        Ok(n)
    }
}

/// One direction of the copy. A source folder that is a link, or a destination that resolves outside its root, is refused.
pub(crate) fn copy_state_dirs(info: &RunInfo, to_worktree: bool, since: Option<SystemTime>) -> Result<usize, String> {
    let tracked = if to_worktree { None } else { Some(tracked_state_files(Path::new(&info.repo))?) };
    let (from_root, to_root) = if to_worktree { (PathBuf::from(&info.repo), PathBuf::from(&info.worktree)) } else { (PathBuf::from(&info.worktree), PathBuf::from(&info.repo)) };
    let to_canon = to_root.canonicalize().map_err(|e| format!("cannot resolve {}: {e}", lossy(&to_root)))?;
    let mut copied = 0;
    for rel in STATE_DIRS {
        let src = from_root.join(rel);
        match std::fs::symlink_metadata(&src) {
            Ok(m) if m.is_dir() => {}
            Ok(_) => return Err(format!("{rel} is not a plain folder; the Loop's saved state was not copied")),
            Err(_) => continue,
        }
        let dst = to_root.join(rel);
        // Every parent of the destination must be a real folder inside the destination root.
        let mut cur = to_root.clone();
        let mut parts = rel.split('/').peekable();
        while let Some(part) = parts.next() {
            cur = cur.join(part);
            match std::fs::symlink_metadata(&cur) {
                Ok(m) if m.is_dir() => {}
                Ok(_) => return Err(format!("{rel} is blocked by a file or link in the destination")),
                Err(_) => { if parts.peek().is_some() { std::fs::create_dir(&cur).map_err(|e| format!("cannot create {}: {e}", lossy(&cur)))?; } }
            }
        }
        let (mut files, mut bytes) = (0usize, 0u64);
        copy_state_tree(&src, &dst, rel, 0, &mut files, &mut bytes, tracked.as_ref(), since)?;
        if !dst.canonicalize().map_err(|e| e.to_string())?.starts_with(&to_canon) {
            return Err("the saved state resolved outside the folder it belongs to".into());
        }
        copied += 1;
    }
    Ok(copied)
}
