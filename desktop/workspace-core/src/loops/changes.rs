//! Revert and change listing for a Loop or Factory worktree, host-free so the desktop and the SSH helper share one copy.
//!
//! `revert_paths_in` restores only the paths the agent touched and refuses anything outside the bounded, literal set;
//! `changed_paths_in` reads `git status` raw, so a path that looks clean is never read as clean.

use std::collections::HashSet;
use std::path::Path;

use crate::loops::exec_git::{git_command, run_git_guarded};


#[cfg(test)]
#[path = "changes_tests.rs"]
mod tests;

/// Reverts a bounded set of repo-relative paths in the resolved worktree. The page supplies paths only; the host
/// rejects absolute/parent traversal and never accepts a command. Used by the protected-path and scope guard.
/// Tracked paths are restored from the index (`git checkout --`). An untracked path is removed only when it is in
/// `created` (the agent run's own `createdPaths`: absent before its Write), as the Mac's `revertUnlisted` does. Any
/// other untracked path (a user's file, an ignored file the agent overwrote) or an untracked directory refuses the whole
/// call before anything changes. Paths are literal pathspecs; a removal never follows a symlink out of `work`.
/// A run's own worktree is removed in place; see `revert_paths_with` for the user's own tree.
pub fn revert_paths_in(work: &Path, paths: &[String], created: &[String]) -> Result<(), String> {
    revert_paths_with(work, paths, created, None)
}

/// As `revert_paths_in`, but with a `trasher` a created file is moved to the OS trash (recoverable) instead of
/// deleted. Used when `work` is the user's own project tree (no Loop run worktree). Symlinks are always removed
/// in place, never trashed: the trash may resolve a symlink path to its target. If the trash refuses a file the
/// revert fails and the file stays: there is no permanent-delete fallback in the user's tree (see `trash.rs`).
pub fn revert_paths_with(work: &Path, paths: &[String], created: &[String], trasher: Option<&dyn crate::trash::Trasher>) -> Result<(), String> {
    if paths.len() > 100 { return Err("too many paths to revert".into()); }
    for p in paths {
        let rel = std::path::Path::new(p);
        if p.is_empty() || rel.is_absolute() || rel.components().any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::RootDir | std::path::Component::Prefix(_))) {
            return Err(format!("unsafe path: {p}"));
        }
        // Git metadata (`.git/index`, a worktree's `.git` pointer) is never the agent's to delete or restore.
        if crate::fs::deny_git_rel(&p.replace('\\', "/")).is_err() {
            return Err(format!("unsafe path: {p}"));
        }
    }
    let mut ls = git_command();
    ls.arg("--literal-pathspecs").args(["ls-files", "-z", "--"]).args(paths);
    let listed = run_git_guarded(work, ls)?;
    if listed.code != Some(0) { return Err("git ls-files failed; nothing was reverted".into()); }
    let tracked: HashSet<String> = String::from_utf8_lossy(&listed.stdout).split('\0').map(|s| s.to_string()).collect();
    let (tracked_paths, untracked): (Vec<&String>, Vec<&String>) = paths.iter().partition(|p| tracked.contains(p.as_str()));
    let created: HashSet<&str> = created.iter().map(|s| s.as_str()).collect();
    let canon_work = work.canonicalize().map_err(|e| format!("cannot resolve the worktree: {e}"))?;
    for p in &untracked {
        let full = work.join(p.as_str());
        if full.is_dir() { return Err(format!("cannot revert untracked directory {p}; nothing was reverted")); }
        if !created.contains(p.as_str()) {
            return Err(format!("{p} is not tracked and the agent did not create it, so it may be your own file; nothing was reverted"));
        }
        let parent_ok = full.parent().and_then(|d| d.canonicalize().ok()).is_some_and(|d| d.starts_with(&canon_work));
        if !parent_ok { return Err(format!("{p} is not inside the worktree; nothing was reverted")); }
    }
    if !tracked_paths.is_empty() {
        let mut cmd = git_command();
        cmd.arg("--literal-pathspecs").arg("checkout").arg("--");
        for p in &tracked_paths { cmd.arg(p.as_str()); }
        let out = run_git_guarded(work, cmd)?;
        if out.code != Some(0) {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(format!("git checkout failed: {}", err.lines().next().unwrap_or("unknown error")));
        }
    }
    for p in &untracked {
        let full = work.join(p.as_str());
        // symlink_metadata: a symlink the agent created is removed itself, never its target.
        let Ok(meta) = std::fs::symlink_metadata(&full) else { continue };
        if !(meta.is_file() || meta.file_type().is_symlink()) { continue; }
        match trasher.filter(|_| !meta.file_type().is_symlink()) {
            Some(t) => t.trash(&full).map_err(|e| format!("cannot move {p} to the trash: {}", e.message))?,
            None => std::fs::remove_file(&full).map_err(|e| format!("cannot remove {p}: {e}"))?,
        }
    }
    Ok(())
}

/// Most paths the snapshot reads. Over this it errors rather than truncating: a cut-off list would make a dirty path
/// look clean, and the revert would then discard its uncommitted edits.
const MAX_CHANGED_PATHS: usize = 20_000;

/// Paths `git status --porcelain -z` reports in `work`, raw (no C-quoting, so spaces, " -> " and non-ASCII names come
/// back exactly as the agent run reports them). Both sides of a rename/copy are listed. Errors when git cannot answer
/// or the list is too long, so a caller never reads "unknown" as "clean" (the revert snapshot depends on that).
pub fn changed_paths_in(work: &Path) -> Result<Vec<String>, String> {
    let mut st = git_command();
    st.args(["status", "--porcelain", "-z", "--untracked-files=all"]);
    let out = run_git_guarded(work, st)?;
    if out.code != Some(0) { return Err("git status failed; the changed paths are unknown".into()); }
    parse_porcelain_z(&String::from_utf8_lossy(&out.stdout))
}

/// Parses `git status --porcelain -z` output into sorted, unique paths. Split from `changed_paths_in` so a
/// crafted listing can be tested without a repository.
fn parse_porcelain_z(text: &str) -> Result<Vec<String>, String> {
    let mut paths: Vec<String> = Vec::new();
    let mut fields = text.split('\0');
    while let Some(entry) = fields.next() {
        if entry.len() < 4 { continue; }
        // Byte-indexed `get` rather than slicing: a non-ASCII byte at 3 must not panic the host.
        let (Some(status), Some(path)) = (entry.get(..3), entry.get(3..)) else { continue; };
        if !path.is_empty() { paths.push(path.to_string()); }
        let worktree_status = status.get(1..).unwrap_or("");
        // `-z` puts a rename/copy source in the next field, with no status of its own.
        if status.starts_with('R') || status.starts_with('C') || worktree_status.starts_with('R') || worktree_status.starts_with('C') {
            if let Some(src) = fields.next() { if !src.is_empty() { paths.push(src.to_string()); } }
        }
        if paths.len() > MAX_CHANGED_PATHS { return Err(format!("more than {MAX_CHANGED_PATHS} changed paths; the list is incomplete")); }
    }
    paths.sort(); paths.dedup();
    Ok(paths)
}
