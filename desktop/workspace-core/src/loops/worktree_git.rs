//! Diff, status and checkpoint of a run's worktree, read or staged through git with the run's excludes applied.
//!
//! Every diff stages the worktree's own index first, so the shown text, the patch id and the file list all come from
//! one index state. Serialised per run by `DIFF_LOCKS`, because two stagings of one worktree fail with `index.lock`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use crate::loops::sha256_hex;
use crate::loops::worktree::{git, is_excluded_rel, text, RunInfo, EXCLUDES, FACTORY_DIR};


#[cfg(test)]
#[path = "worktree_git_tests.rs"]
mod tests;

pub(crate) const DIFF_TEXT_MAX: usize = 2 * 1024 * 1024;

pub(crate) const MAX_DIFF_FILES: usize = 1000;

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDiff {
    /// The run's base commit versus the worktree (untracked files included, `.factory/` excluded), at most 2 MiB.
    pub text: String,
    pub truncated: bool,
    /// sha256 of the `--binary` patch the text was derived from.
    pub patch_id: String,
    /// Changed paths, at most `MAX_DIFF_FILES`.
    pub files: Vec<String>,
    /// Added/removed line counts from `git diff --numstat` with the same base and pathspec as the patch.
    pub additions: u64,
    pub deletions: u64,
}

/// One lock per run id: `diff_in` stages with `git add -A`, and two stagings of one worktree at once fail with
/// `index.lock`. A second caller waits for the first instead of failing.
pub(crate) static DIFF_LOCKS: Mutex<BTreeMap<String, Arc<Mutex<()>>>> = Mutex::new(BTreeMap::new());

pub(crate) fn diff_lock(run_id: &str) -> Arc<Mutex<()>> {
    let mut map = DIFF_LOCKS.lock().unwrap_or_else(|p| p.into_inner());
    map.entry(run_id.to_string()).or_default().clone()
}

pub(crate) fn pathspec() -> Vec<&'static str> {
    let mut v = vec!["--", "."];
    v.extend_from_slice(EXCLUDES);
    v
}

/// The `git add` args that stage a run's worktree (`.factory/` excluded). The shared fixture
/// `schema/factory/staged-patch.json` pins these and `staged_diff_args`; the Ship route mirrors them to
/// compute the same patch id it then verifies.
pub(crate) fn staged_add_args() -> Vec<String> {
    let mut v = vec!["add".to_string(), "-A".to_string()];
    v.extend(pathspec().into_iter().map(str::to_string));
    v
}

/// [`staged_add_args`] for this worktree. Git refuses the whole `add` ("paths are ignored by one of your .gitignore
/// files") when an exclude names a folder the repository ignores, e.g. `system/` or `.factory/`, and a run in such
/// a repository could take no checkpoint, diff or ship. An ignored folder is never staged anyway, so its exclude
/// is left out. Glob excludes never trigger the refusal and always stay.
pub(crate) fn staged_add_args_for(wt: &Path) -> Vec<String> {
    staged_add_args()
        .into_iter()
        .filter(|arg| {
            let Some(path) = arg.strip_prefix(":(exclude)").or_else(|| arg.strip_prefix(":(exclude,icase)")) else { return true };
            git(wt, &["check-ignore", "-q", "--", path]).is_err()
        })
        .collect()
}

/// The `git diff` args that turn the staged index into the patch whose sha256 is the run's patch id.
pub(crate) fn staged_diff_args(binary: bool, base: &str) -> Vec<String> {
    let mut v: Vec<String> = vec!["diff".into(), "--cached".into(), "--no-ext-diff".into(), "--no-textconv".into()];
    if binary {
        v.push("--binary".into());
    }
    v.push(base.to_string());
    v.extend(pathspec().into_iter().map(str::to_string));
    v
}

pub(crate) fn git_owned(dir: &Path, args: &[String]) -> Result<Vec<u8>, String> {
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    git(dir, &refs)
}

/// Stages everything outside `.factory/` in the worktree's own index and returns the diff against HEAD.
pub(crate) fn staged_patch(wt: &Path, base: &str, binary: bool) -> Result<Vec<u8>, String> {
    git_owned(wt, &staged_add_args_for(wt))?;
    git_owned(wt, &staged_diff_args(binary, base))
}

/// The commit the diff is taken against: the run's base (equal to HEAD until Ship commits, so Ship stays reachable
/// after a local commit). Anything that is not a plain hex object name falls back to HEAD.
pub(crate) fn diff_base(info: &RunInfo) -> &str {
    let b = info.base_commit.as_str();
    if !b.is_empty() && b.len() <= 64 && b.bytes().all(|c| c.is_ascii_hexdigit()) {
        b
    } else {
        "HEAD"
    }
}

/// Stages once; the shown text, the patch id and the file list come from that one index state. Serialised per run.
pub fn diff_in(info: &RunInfo) -> Result<WorktreeDiff, String> {
    let lock = diff_lock(&info.run_id);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    diff_against(info, diff_base(info))
}

/// The diff of the worktree against a checkpoint tree from `checkpoint_in`, so a review sees only what changed since
/// that checkpoint. Same excludes and staging as `diff_in`. An id that is not a tree in this repo is refused before
/// anything is staged.
pub fn diff_since_in(info: &RunInfo, tree: &str) -> Result<WorktreeDiff, String> {
    valid_tree(tree)?;
    let lock = diff_lock(&info.run_id);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    let resolved = resolve_checkpoint(&PathBuf::from(&info.worktree), tree)?;
    diff_against(info, &resolved)
}

/// The body of `diff_in` against `base`. The caller holds the run's diff lock.
pub(crate) fn diff_against(info: &RunInfo, base: &str) -> Result<WorktreeDiff, String> {
    let wt = PathBuf::from(&info.worktree);
    let patch = staged_patch(&wt, base, true)?;
    let mut args = vec!["diff", "--cached", "--no-ext-diff", "--no-textconv", base];
    args.extend(pathspec());
    let full = String::from_utf8_lossy(&git(&wt, &args)?).into_owned();
    let truncated = full.len() > DIFF_TEXT_MAX;
    let text_out = if truncated {
        let mut cut = DIFF_TEXT_MAX;
        while !full.is_char_boundary(cut) {
            cut -= 1;
        }
        full[..cut].to_string()
    } else {
        full
    };
    let mut names = vec!["diff", "--cached", "--name-only", "--no-ext-diff", base];
    names.extend(pathspec());
    let listed = git(&wt, &names)?;
    let files = String::from_utf8_lossy(&listed).lines().filter(|l| !l.is_empty()).map(|l| l.to_string()).take(MAX_DIFF_FILES).collect();
    let mut numstat = vec!["diff", "--cached", "--numstat", "--no-ext-diff", base];
    numstat.extend(pathspec());
    let counts = String::from_utf8_lossy(&git(&wt, &numstat)?).into_owned();
    let (additions, deletions) = counts.lines().fold((0u64, 0u64), |(a, d), line| {
        let mut parts = line.split('\t');
        let add = parts.next().and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
        let del = parts.next().and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
        (a + add, d + del)
    });
    Ok(WorktreeDiff { text: text_out, truncated, patch_id: sha256_hex(&patch), files, additions, deletions })
}

/// True when `tree` is a git object id (SHA-1 or SHA-256 hex), so it is safe to hand to git as a plain argument.
pub(crate) fn valid_tree(tree: &str) -> Result<(), String> {
    if (tree.len() == 40 || tree.len() == 64) && tree.bytes().all(|c| c.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err("not a git tree id".into())
    }
}

/// A per-batch restore point: stages the worktree exactly as the diff does (same excludes) and writes the index as
/// a tree. No commit, no ref, so Ship and the diff are unaffected. Serialised with the diff per run.
pub fn checkpoint_in(info: &RunInfo) -> Result<String, String> {
    let lock = diff_lock(&info.run_id);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    let wt = PathBuf::from(&info.worktree);
    git_owned(&wt, &staged_add_args_for(&wt))?;
    let tree = text(git(&wt, &["write-tree"])?);
    valid_tree(&tree)?;
    Ok(tree)
}

/// Returns the worktree to a tree from `checkpoint_in`: tracked and new files alike, so a file created after the
/// checkpoint is removed and a deleted one comes back. Excluded paths (`.factory/`, `system/loop/`, ...) are never
/// staged and never touched. Files git ignores (e.g. `__pycache__`) are not part of a checkpoint and are left in place.
/// An id that is not a tree in this repo (a commit, or unknown) is refused before anything changes.
pub fn restore_in(info: &RunInfo, tree: &str) -> Result<(), String> {
    valid_tree(tree)?;
    let lock = diff_lock(&info.run_id);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    let wt = PathBuf::from(&info.worktree);
    let resolved = resolve_checkpoint(&wt, tree)?;
    // Staging first puts files created since the checkpoint in the index, so read-tree removes them.
    git_owned(&wt, &staged_add_args_for(&wt))?;
    git(&wt, &["read-tree", "--reset", "-u", &resolved])?;
    Ok(())
}

/// The tree id for `tree` when git knows it as a tree, else "unknown checkpoint". `<id>^{tree}` of a tree is the tree
/// itself, while of a commit it is a different id, so only a real tree id passes.
pub(crate) fn resolve_checkpoint(wt: &Path, tree: &str) -> Result<String, String> {
    let resolved = git(wt, &["rev-parse", "--verify", "--quiet", &format!("{tree}^{{tree}}")])
        .map(text)
        .map_err(|_| "unknown checkpoint".to_string())?;
    if !resolved.eq_ignore_ascii_case(tree) {
        return Err("unknown checkpoint".into());
    }
    Ok(resolved)
}

/// True when `rel` is a plain path under the literal `.factory/` folder (no absolute path, no `..`, no root/prefix).
pub(crate) fn is_factory_output_rel(rel: &str) -> bool {
    if !rel.starts_with(".factory/") || rel.contains('\\') {
        return false;
    }
    Path::new(rel)
        .components()
        .all(|c| matches!(c, std::path::Component::Normal(_)))
}

/// Removes one report at `<work>/.factory/<...>` before a stage runs, so a stale verdict from an earlier run can never
/// pass a gate. Run-scoped by the caller. A missing file is fine. Only a file or a symlink is removed (never a folder,
/// never through a link: `symlink_metadata` judges the entry itself, and a `.factory` that is a link is refused).
pub fn clear_factory_output_in(work: &Path, rel: &str) -> Result<(), String> {
    if !is_factory_output_rel(rel) {
        return Err("only a .factory/ report path can be cleared".into());
    }
    let work = work.canonicalize().map_err(|e| format!("cannot resolve the worktree: {e}"))?;
    let factory = work.join(FACTORY_DIR);
    match std::fs::symlink_metadata(&factory) {
        Ok(m) if m.file_type().is_symlink() => return Err("the worktree's .factory/ is a link; refusing to clear a report".into()),
        Ok(m) if !m.is_dir() => return Err("the worktree's .factory/ is not a folder; refusing to clear a report".into()),
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("cannot read the worktree's .factory/: {e}")),
    }
    let target = work.join(rel);
    match std::fs::symlink_metadata(&target) {
        Ok(m) if m.is_dir() => return Err(format!("{rel} is a folder; refusing to clear it")),
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("cannot read {rel}: {e}")),
    }
    let parent = target.parent().ok_or_else(|| format!("{rel} has no parent folder"))?;
    let real_parent = parent.canonicalize().map_err(|e| format!("cannot resolve {rel}: {e}"))?;
    let real_factory = factory.canonicalize().map_err(|e| format!("cannot resolve .factory/: {e}"))?;
    if !real_parent.starts_with(&real_factory) {
        return Err(format!("{rel} is not inside .factory/; refusing to clear it"));
    }
    std::fs::remove_file(&target).map_err(|e| format!("cannot clear {rel}: {e}"))
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeStatus {
    /// Uncommitted changes in the worktree (`.factory/` excluded): what Discard deletes without a commit.
    pub changed_files: usize,
    /// Commits on the Factory branch that are not on `origin/<branch>` (nor in the base when there is no remote).
    pub local_commits: usize,
    /// HEAD is already contained in `origin/<branch>` (a successful Ship pushed it).
    pub pushed: bool,
}

/// Everything the run changed in total, for the Factory's "no code was changed" decision: uncommitted and untracked
/// paths (`git status`) plus the paths that differ between the run's base commit and HEAD, minus the Loop's own files.
/// `git status` alone reads a worktree whose work Ship already committed as clean, which is how a send-back round that
/// writes nothing used to look like "the tests already fail before any change". `<base> HEAD` (a tree diff, with
/// renames split so both sides count) rather than `<base>...HEAD`: it needs no merge-base, and if the branch was ever
/// rebased it lists MORE paths, which only errs toward "changed" (a normal loopback), never toward a wrong stop.
/// When the base cannot be named or is gone, the answer is the uncommitted paths if there are any, else an error:
/// an unknown is never reported as "nothing changed".
pub fn changed_since_base_in(info: &RunInfo) -> Result<Vec<String>, String> {
    let wt = PathBuf::from(&info.worktree);
    let live = |p: &String| !is_excluded_rel(p.trim_end_matches('/'));
    let mut paths: Vec<String> = crate::loops::changes::changed_paths_in(&wt)?.into_iter().filter(live).collect();
    let base = diff_base(info);
    let resolvable = base != "HEAD" && git(&wt, &["rev-parse", "--verify", "--quiet", &format!("{base}^{{commit}}")]).is_ok();
    if !resolvable {
        return if paths.is_empty() { Err("the run's base commit is unknown, so whether it changed code is unknown".into()) } else { Ok(paths) };
    }
    let out = String::from_utf8_lossy(&git(&wt, &["diff", "--name-only", "-z", "--no-renames", base, "HEAD"])?).into_owned();
    paths.extend(out.split('\0').filter(|p| !p.is_empty()).map(str::to_string).filter(live));
    paths.sort();
    paths.dedup();
    Ok(paths)
}

/// The numbers behind Discard's one honest confirm. `changedFiles` comes from `git status` (uncommitted work),
/// `localCommits` from the branch against its remote-tracking ref (or the run's base when nothing was pushed), and
/// `pushed` is true only when HEAD is reachable from `origin/<branch>`. Read-only apart from staging the index.
pub fn status_in(info: &RunInfo) -> Result<WorktreeStatus, String> {
    let wt = PathBuf::from(&info.worktree);
    let head = text(git(&wt, &["rev-parse", "HEAD"])?);
    let base = diff_base(info);
    let changed = crate::loops::changes::changed_paths_in(&wt)?
        .into_iter()
        .filter(|p| !is_excluded_rel(p.trim_end_matches('/')))
        .count();
    let remote_ref = format!("refs/remotes/origin/{}", info.branch);
    let remote = git(&wt, &["rev-parse", "--verify", "--quiet", &remote_ref]).ok().map(|b| text(b)).filter(|s| !s.is_empty());
    let range = match &remote {
        Some(r) => format!("{r}..HEAD"),
        None => format!("{base}..HEAD"),
    };
    let local_commits = text(git(&wt, &["rev-list", "--count", &range])?).parse::<usize>().unwrap_or(0);
    let pushed = remote.as_ref().is_some_and(|r| {
        git(&wt, &["merge-base", "--is-ancestor", &head, r]).is_ok()
    });
    Ok(WorktreeStatus { changed_files: changed, local_commits, pushed })
}

/// The branch the run's repo has checked out (what its worktree was cut from), or None for a detached HEAD. The draft
/// MR a Factory run opens targets it. Read-only.
pub fn repo_branch_in(info: &RunInfo) -> Option<String> {
    let out = git(Path::new(&info.repo), &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok()?;
    let name = text(out);
    let ok = !name.is_empty() && name.len() <= 200 && !name.starts_with('-') && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-'));
    ok.then_some(name)
}
