//! Worktree lifecycle for Factory and Loop runs: cut a run's branch and worktree from a repo, check an existing run
//! out of git again, list the runs of a project and remove one.
//!
//! Host-free. The desktop keeps its in-memory registry and env-cache uses itself: `remove_in` hands the removed run
//! to the caller's `on_removed` (the host forgets it there), so the removal order matches the host's.
//! Diff, status and checkpoint live in `worktree_git`; the saved-state copy in `worktree_state`.

use std::ffi::OsStr;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::loops::worktree_git::status_in;


#[cfg(test)]
#[path = "worktree_tests.rs"]
mod tests;

pub const TASK_REL: &str = ".factory/TASK.md";

pub(crate) const FACTORY_DIR: &str = ".factory";

/// Added to `<project>/.git/info/exclude` when the project root is itself a git repo, so the worktrees folder never
/// shows as untracked in the user's main tree. `.git/info/exclude` is untracked; `.gitignore` is never touched.
pub(crate) const EXCLUDE_LINE: &str = "system/loop-worktrees/";

/// The environment cache (`loop_env_cache.rs`) sits next to the worktrees and is never committed either.
pub(crate) const ENV_CACHE_EXCLUDE_LINE: &str = "system/loop-env-cache/";

pub(crate) const TASK_MAX: usize = 1024 * 1024;

pub(crate) const MAX_LISTED: usize = 500;

/// Never part of the diff, so never part of what Ship commits: the run's work item and reports. The top-level
/// `.factory` plus `.factory` at ANY depth (`pkg/.factory/x`), both case-insensitively (R-036 A8). Also the Loop's
/// generated machine data (`system/loop/`, `llm-doc/loop/test/`) and the app's own run reports (`llm-doc/loop/runs/`, `llm-doc/regression/`), root-anchored; `llm-doc/loop/refactor/` is NOT
/// excluded, its plan and rule review document the change. Mirrored in factory-ship.mjs (STAGED_PATCH_EXCLUDES).
pub(crate) const EXCLUDES: &[&str] = &[
    ":(exclude,icase).factory",
    ":(exclude,icase,glob)**/.factory/**",
    ":(exclude)system/loop",
    ":(exclude)llm-doc/loop/test",
    ":(exclude)llm-doc/loop/runs",
    ":(exclude)llm-doc/regression",
];

/// True when `p` is excluded from the run's diff and status: any `.factory` segment in any case, or a path under one
/// of the root-anchored `EXCLUDES` folders. The one predicate the status count and the Ship paths filter use.
pub(crate) fn is_excluded_rel(p: &str) -> bool {
    p.split('/').any(|seg| seg.eq_ignore_ascii_case(FACTORY_DIR))
        || under(p, "system/loop")
        || under(p, "llm-doc/loop/test")
        || under(p, "llm-doc/loop/runs")
        || under(p, "llm-doc/regression")
}

/// `p` is `dir` or a path under it (whole path segments only, so `system/loopback` is not under `system/loop`).
pub(crate) fn under(p: &str, dir: &str) -> bool {
    p == dir || p.strip_prefix(dir).is_some_and(|rest| rest.starts_with('/'))
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunInfo {
    pub run_id: String,
    /// Canonical project root the run belongs to (not necessarily the active project).
    pub project: String,
    /// Canonical repo the worktree was cut from: the project root or a folder such as `<project>/code/<name>`.
    pub repo: String,
    /// Canonical `<project>/system/loop-worktrees/<run_id>`.
    pub worktree: String,
    pub branch: String,
    pub base_commit: String,
}

/// `^[A-Za-z0-9_-]{1,64}$`: the id becomes a folder and a branch name, so nothing else is accepted.
pub fn valid_run_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `loop/<slug>` names the loop. The slug is `[a-z0-9-]`, 1 to 32 characters, never starting or
/// ending with `-`, so it can never be an option, a range (`..`), a `refs/` path or contain a space.
pub fn valid_loop_slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 32
        && !s.starts_with('-')
        && !s.ends_with('-')
        && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// The branch a run may live on: `factory/<run id>` (the Factory) or `loop/<slug>` where the slug IS the run's folder
/// and id (one branch, one worktree and one draft MR per loop). Nothing else.
pub fn valid_run_branch(branch: &str, run_id: &str) -> bool {
    branch == format!("factory/{run_id}") || (valid_loop_slug(run_id) && branch == format!("loop/{run_id}"))
}

/// A base the user chose: a branch, tag or sha. Never an option (`-...`) and never a range (`..`).
pub(crate) fn valid_base(base: &str) -> bool {
    !base.is_empty()
        && base.len() <= 200
        && !base.starts_with('-')
        && !base.contains("..")
        && base.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '-' | '.'))
}

pub(crate) fn lossy(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

pub(crate) fn text(bytes: Vec<u8>) -> String {
    String::from_utf8_lossy(&bytes).trim().to_string()
}

pub(crate) fn git(dir: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let mut cmd = crate::loops::exec_git::git_command();
    cmd.args(args)
        // A worktree checkout must not download Git LFS objects: credential helpers are off and there is no terminal,
        // so git-lfs would fail asking for a username. The run works with the pointer files instead.
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .env("GIT_TERMINAL_PROMPT", "0");
    let out = crate::loops::exec_git::run_git_guarded(dir, cmd)?;
    if out.code != Some(0) {
        return Err(format!("git {} failed: {}", args.first().copied().unwrap_or(""), String::from_utf8_lossy(&out.stderr).lines().next().unwrap_or("unknown error")));
    }
    Ok(out.stdout)
}

pub(crate) fn worktrees_dir(project: &Path) -> PathBuf {
    project.join("system").join("loop-worktrees")
}

/// The repo a run is cut from: inside the project (checked BEFORE any git call), a main checkout (`.git` is a folder,
/// so a linked worktree is refused), and the top of its repository. Canonical.
pub(crate) fn checked_repo(project: &Path, repo: &Path) -> Result<PathBuf, String> {
    let repo = repo.canonicalize().map_err(|e| format!("cannot resolve the repo folder: {e}"))?;
    if !repo.starts_with(project) {
        return Err("the repo must be inside the project".into());
    }
    if !repo.join(".git").is_dir() {
        return Err("the repo must be a main git checkout (its .git is a folder)".into());
    }
    let top = PathBuf::from(text(git(&repo, &["rev-parse", "--show-toplevel"])?));
    if top.canonicalize().ok().as_deref() != Some(repo.as_path()) {
        return Err("the repo folder is not the top of its git repository".into());
    }
    Ok(repo)
}

pub(crate) fn base_commit_of(repo: &Path, base: Option<&str>) -> Result<String, String> {
    let rev = match base {
        None => "HEAD".to_string(),
        Some(b) if valid_base(b) => b.to_string(),
        Some(_) => return Err("invalid base".into()),
    };
    let out = git(repo, &["rev-parse", "--verify", "--quiet", &format!("{rev}^{{commit}}")])
        .map_err(|_| format!("{rev} is not a commit in this repo"))?;
    Ok(text(out))
}

/// Appends `EXCLUDE_LINE` to `<project>/.git/info/exclude` once, when the project root is a git repo. Appends only:
/// the user's own lines are never rewritten (a non-UTF-8 file is kept byte for byte).
pub(crate) fn exclude_worktrees(project: &Path) -> Result<(), String> {
    let git_dir = project.join(".git");
    if !git_dir.is_dir() {
        return Ok(());
    }
    let info_dir = git_dir.join("info");
    let path = info_dir.join("exclude");
    let current = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(format!("cannot read .git/info/exclude: {e}")),
    };
    let text = String::from_utf8_lossy(&current);
    let missing: Vec<&str> = [EXCLUDE_LINE, ENV_CACHE_EXCLUDE_LINE].into_iter().filter(|want| !text.lines().any(|l| l.trim() == *want)).collect();
    if missing.is_empty() {
        return Ok(());
    }
    std::fs::create_dir_all(&info_dir).map_err(|e| format!("cannot update .git/info/exclude: {e}"))?;
    let sep = if !current.is_empty() && !current.ends_with(b"\n") { "\n" } else { "" };
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path)
        .map_err(|e| format!("cannot update .git/info/exclude: {e}"))?;
    f.write_all(format!("{sep}{}\n", missing.join("\n")).as_bytes()).map_err(|e| format!("cannot update .git/info/exclude: {e}"))
}

/// Writes the work item into the fresh worktree without following a link the repo itself committed at `.factory`
/// or `.factory/TASK.md`: a symlink there would redirect the write outside the worktree. `symlink_metadata` does not
/// follow links, and `create_new` fails on any existing path, including a dangling symlink.
pub(crate) fn write_task_file(wt: &Path, task: &str) -> Result<(), String> {
    const FOREIGN: &str = "the repository ships its own .factory/ entry; refusing to write TASK.md through it";
    let dir = wt.join(FACTORY_DIR);
    // A fresh worktree has no `.factory` at all: ANY entry (folder, file or link, in any letter case, which a
    // case-insensitive checkout folds onto this name) came from the repo and is refused.
    match std::fs::symlink_metadata(&dir) {
        Ok(_) => return Err(FOREIGN.into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(&dir).map_err(|e| format!("cannot write {TASK_REL}: {e}"))?;
        }
        Err(e) => return Err(format!("cannot write {TASK_REL}: {e}")),
    }
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(wt.join(TASK_REL)).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            FOREIGN.to_string()
        } else {
            format!("cannot write {TASK_REL}: {e}")
        }
    })?;
    file.write_all(task.as_bytes()).map_err(|e| format!("cannot write {TASK_REL}: {e}"))
}

/// A repo that commits anything named `.factory` (any case; a report, or a symlink such as a dangling `PLAN.md`) could
/// pre-seed a gate verdict or redirect the agent's scoped Write outside the worktree. Checked on the base commit
/// BEFORE any worktree or branch exists, so a refusal leaves no trace.
pub(crate) fn refuse_tracked_factory_entries(repo: &Path, base_commit: &str) -> Result<(), String> {
    // Top-level names only, compared case-insensitively: on a case-insensitive filesystem `.FACTORY/` checks out as
    // `.factory/`, so a case-sensitive pathspec would miss it.
    let top = git(repo, &["ls-tree", "--name-only", "-z", base_commit])?;
    let ships = top.split(|b| *b == 0).any(|name| String::from_utf8_lossy(name).eq_ignore_ascii_case(FACTORY_DIR));
    if ships {
        return Err("the repository ships its own .factory/ entry; refusing to prepare a factory worktree".into());
    }
    Ok(())
}

/// A loop's own run: worktree `<project>/system/loop-worktrees/<slug>` on branch `loop/<slug>`. The slug is the run id.
/// - No worktree and no branch: a new branch from `base` (default HEAD).
/// - The worktree exists: it is reused and the run continues on its branch, so every run's commits join one draft MR.
///   Exception: when the branch is merged into the repo's checked-out branch (its tip is an ancestor after a fetch) or
///   the caller says the provider merged it (`fresh`), and the worktree has nothing uncommitted, the old worktree and
///   branch are removed and a fresh branch is cut from the base. Uncommitted work is never removed.
/// - A branch with no worktree (the folder was removed) is checked out again unless merged.
pub fn prepare_loop_in(project: &Path, repo: &Path, slug: &str, base: Option<&str>, task: &str, fresh: bool, on_removed: &dyn Fn(&str, &[PathBuf])) -> Result<RunInfo, String> {
    if !valid_loop_slug(slug) {
        return Err("invalid loop name for the branch".into());
    }
    if task.trim().is_empty() || task.len() > TASK_MAX {
        return Err("the work item is empty or larger than 1 MiB".into());
    }
    let project = crate::paths::checked_root(project).map_err(|e| e.message)?;
    let repo = checked_repo(&project, repo)?;
    let branch = format!("loop/{slug}");
    let dir = worktrees_dir(&project);
    let wt = dir.join(slug);
    let branch_ref = format!("refs/heads/{branch}");
    let branch_exists = git(&repo, &["rev-parse", "--verify", "--quiet", &branch_ref]).is_ok();
    let merged = branch_exists && (fresh || branch_merged_in(&repo, &branch));
    if wt.exists() {
        let info = resolve_in(&project, slug)?;
        if info.branch != branch || info.repo != lossy(&repo) {
            return Err("that loop's worktree is not on its own branch; discard it first".into());
        }
        let status = status_in(&info)?;
        // `fresh` (the provider said merged) may drop only what is already pushed; a git-merged branch has nothing to lose.
        let droppable = merged && status.changed_files == 0 && (!fresh || status.local_commits == 0);
        if !droppable {
            refresh_task_file(&wt, task)?;
            return Ok(info);
        }
        remove_in(&info, on_removed)?;
    } else if merged {
        // The folder is gone but the branch is not: the provider-confirmed restart may drop only what is already pushed.
        if fresh {
            let remote = format!("refs/remotes/origin/{branch}");
            let from = if git(&repo, &["rev-parse", "--verify", "--quiet", &remote]).is_ok() { remote } else { loop_base_of(&repo, slug) };
            let unpushed = if from.is_empty() { None } else { text(git(&repo, &["rev-list", "--count", &format!("{from}..{branch_ref}")])?).parse::<usize>().ok() };
            if unpushed != Some(0) {
                return Err(format!("{branch} has commits that were never pushed, so it was not restarted. Push them or discard that branch first."));
            }
        }
        git(&repo, &["branch", "-D", &branch])?;
    }
    let base_commit = base_commit_of(&repo, base)?;
    refuse_tracked_factory_entries(&repo, &base_commit)?;
    exclude_worktrees(&project)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create the Loop worktree folder: {e}"))?;
    if dir.canonicalize().ok().as_deref() != Some(dir.as_path()) {
        return Err("system/loop-worktrees must be a plain folder inside the project, not a link".into());
    }
    let wt_s = lossy(&wt);
    // git gets the plain path: on Windows `wt` may be a verbatim `\\?\` path.
    let wt_git = lossy(&crate::paths::plain_path(&wt));
    let still_there = !merged && branch_exists;
    if still_there {
        git(&repo, &["worktree", "add", "--quiet", &wt_git, &branch])?;
    } else {
        git(&repo, &["worktree", "add", "--quiet", "-b", &branch, &wt_git, &base_commit])?;
    }
    if !still_there {
        git(&repo, &["update-ref", &base_ref(slug), &base_commit])?;
    }
    let info = RunInfo { run_id: slug.to_string(), project: lossy(&project), repo: lossy(&repo), worktree: wt_s, branch: branch.clone(), base_commit: if still_there { loop_base_of(&repo, slug) } else { base_commit } };
    if let Err(e) = write_task_file(&wt, task) {
        // A new branch goes with its worktree; a continued one keeps its commits.
        if still_there { let _ = git(&repo, &["worktree", "remove", "--force", &lossy(&wt)]); } else { let _ = remove_in(&info, on_removed); }
        return Err(e);
    }
    Ok(info)
}

/// Starts a reused worktree's `.factory/` over: the previous run's work item and reports go, the new work item is
/// written. Only a real folder is removed (never a link, never followed); anything else is refused by `write_task_file`.
pub(crate) fn refresh_task_file(wt: &Path, task: &str) -> Result<(), String> {
    let dir = wt.join(FACTORY_DIR);
    if std::fs::symlink_metadata(&dir).is_ok_and(|m| m.file_type().is_dir()) {
        std::fs::remove_dir_all(&dir).map_err(|e| format!("cannot reset .factory/: {e}"))?;
    }
    write_task_file(wt, task)
}

/// True when `branch` is already in the repo's checked-out branch: its tip is an ancestor of the local base or of the
/// `origin/<base>` this repo already has. A detached HEAD compares against HEAD. The host never touches the network (its
/// git has no credentials by design), so nothing is fetched here: the core fetches before a provider-confirmed restart.
/// A squash or rebase merge leaves no trace in git; the caller asks the provider for that (`fresh`).
pub(crate) fn branch_merged_in(repo: &Path, branch: &str) -> bool {
    let name = git(repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).map(text).unwrap_or_default();
    let mut targets: Vec<String> = Vec::new();
    if name.is_empty() {
        targets.push("HEAD".into());
    } else {
        targets.push(format!("refs/remotes/origin/{name}"));
        targets.push(format!("refs/heads/{name}"));
    }
    targets.iter().any(|t| {
        git(repo, &["rev-parse", "--verify", "--quiet", t]).is_ok() && git(repo, &["merge-base", "--is-ancestor", &format!("refs/heads/{branch}"), t]).is_ok()
    })
}

pub fn prepare_in(project: &Path, repo: &Path, run_id: &str, base: Option<&str>, task: &str, on_removed: &dyn Fn(&str, &[PathBuf])) -> Result<RunInfo, String> {
    // Every check that needs no git and no folder comes first: a refused call leaves no trace.
    if !valid_run_id(run_id) {
        return Err("invalid run id".into());
    }
    if task.trim().is_empty() || task.len() > TASK_MAX {
        return Err("the work item is empty or larger than 1 MiB".into());
    }
    let project = crate::paths::checked_root(project).map_err(|e| e.message)?;
    let repo = checked_repo(&project, repo)?;
    let base_commit = base_commit_of(&repo, base)?;
    let dir = worktrees_dir(&project);
    let wt = dir.join(run_id);
    if wt.exists() {
        return Err("that run already has a worktree".into());
    }
    refuse_tracked_factory_entries(&repo, &base_commit)?;
    exclude_worktrees(&project)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create the Loop worktree folder: {e}"))?;
    if dir.canonicalize().ok().as_deref() != Some(dir.as_path()) {
        return Err("system/loop-worktrees must be a plain folder inside the project, not a link".into());
    }
    let branch = format!("factory/{run_id}");
    let wt_s = lossy(&wt);
    // git gets the plain path: on Windows `wt` may be a verbatim `\\?\` path.
    let wt_git = lossy(&crate::paths::plain_path(&wt));
    git(&repo, &["worktree", "add", "--quiet", "-b", &branch, &wt_git, &base_commit])?;
    let info = RunInfo { run_id: run_id.to_string(), project: lossy(&project), repo: lossy(&repo), worktree: wt_s, branch, base_commit };
    if let Err(e) = write_task_file(&wt, task) {
        let _ = remove_in(&info, on_removed);
        return Err(e);
    }
    Ok(info)
}

/// The commit a run started from: the oldest entry of its branch's reflog ("branch: Created from <base>"), so a later
/// Ship commit does not move it. Falls back to the worktree's HEAD when reflogs are off.
/// The base ref of a loop's branch, written when the branch is created (`refs/llmide/base/<slug>`), so it never depends
/// on a reflog that gc or a config can drop.
pub(crate) fn base_ref(slug: &str) -> String {
    format!("refs/llmide/base/{slug}")
}

/// A loop branch's base: the stored ref, else the merge-base with the repo's checked-out branch, else "" (unknown).
/// Unknown is never read as empty: `remove_if_empty_in` keeps a branch whose base it cannot name.
pub(crate) fn loop_base_of(repo: &Path, slug: &str) -> String {
    let stored = git(repo, &["rev-parse", "--verify", "--quiet", &base_ref(slug)]).map(text).unwrap_or_default();
    if !stored.is_empty() {
        return stored;
    }
    let name = git(repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).map(text).unwrap_or_default();
    let onto = if name.is_empty() { "HEAD".to_string() } else { format!("refs/heads/{name}") };
    git(repo, &["merge-base", &format!("refs/heads/loop/{slug}"), &onto]).map(text).unwrap_or_default()
}

pub(crate) fn base_of(wt: &Path, branch: &str) -> String {
    let log = git(wt, &["reflog", "show", "--format=%H", &format!("refs/heads/{branch}")]).map(text).unwrap_or_default();
    match log.lines().last().map(str::trim) {
        Some(h) if !h.is_empty() => h.to_string(),
        _ => git(wt, &["rev-parse", "HEAD"]).map(text).unwrap_or_default(),
    }
}

/// Rebuilds a run from disk (the registry's fallback). The worktree must be the plain folder
/// `<project>/system/loop-worktrees/<run_id>`, and its common git dir must be `<repo>/.git` for a repo inside the
/// project (Self-Heal's `worktree_of` check, generalised).
pub fn resolve_in(project: &Path, run_id: &str) -> Result<RunInfo, String> {
    if !valid_run_id(run_id) {
        return Err("invalid run id".into());
    }
    let project = crate::paths::checked_root(project).map_err(|e| e.message)?;
    let expected = worktrees_dir(&project).join(run_id);
    if !expected.join(".git").is_file() {
        return Err("that run's worktree no longer exists".into());
    }
    let wt = expected.canonicalize().map_err(|e| format!("cannot resolve the run's worktree: {e}"))?;
    if wt != expected {
        return Err("the run's worktree folder must not be a link".into());
    }
    let common = PathBuf::from(text(git(&wt, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?));
    let common = common.canonicalize().map_err(|e| format!("cannot resolve the worktree's repository: {e}"))?;
    let foreign = || "that worktree does not belong to a repo in this project".to_string();
    let repo = match (common.file_name(), common.parent()) {
        (Some(name), Some(parent)) if name == OsStr::new(".git") => parent.to_path_buf(),
        _ => return Err(foreign()),
    };
    if !repo.starts_with(&project) || !repo.join(".git").is_dir() {
        return Err(foreign());
    }
    // The branch the worktree is on, when it is one of the two shapes this run may use; anything else falls back to the
    // Factory name, which the ship check then refuses.
    let head = git(&wt, &["symbolic-ref", "--quiet", "--short", "HEAD"]).map(text).unwrap_or_default();
    let branch = if valid_run_branch(&head, run_id) { head } else { format!("factory/{run_id}") };
    let base_commit = if branch == format!("loop/{run_id}") { loop_base_of(&repo, run_id) } else { base_of(&wt, &branch) };
    Ok(RunInfo { run_id: run_id.to_string(), project: lossy(&project), repo: lossy(&repo), worktree: lossy(&wt), branch, base_commit })
}

/// Removes the run's worktree (dirty or not) and its branch, then reports the run through `on_removed`. Harmless when
/// already gone. Only ever removes `<project>/system/loop-worktrees/<run_id>`.
pub fn remove_in(info: &RunInfo, on_removed: &dyn Fn(&str, &[PathBuf])) -> Result<(), String> {
    if !valid_run_id(&info.run_id) {
        return Err("invalid run id".into());
    }
    let wt = worktrees_dir(Path::new(&info.project)).join(&info.run_id);
    if PathBuf::from(&info.worktree) != wt {
        return Err("that is not this run's worktree folder".into());
    }
    let repo = PathBuf::from(&info.repo);
    // Resolved before the folder goes: once it is gone the registered spelling can no longer be found.
    let resolved = std::fs::canonicalize(&wt).ok();
    // The branch to delete is the one the worktree is really on (read before it goes), never a name guessed from the id:
    // a detached or foreign HEAD deletes no branch. With the folder already gone, only the run's own recorded branch.
    let on = if wt.exists() { git(&wt, &["symbolic-ref", "--quiet", "--short", "HEAD"]).map(text).ok() } else { Some(info.branch.clone()) };
    if wt.exists() {
        git(&repo, &["worktree", "remove", "--force", &lossy(&wt)])?;
    } else {
        let _ = git(&repo, &["worktree", "prune"]);
    }
    if let Some(branch) = on.filter(|b| valid_run_branch(b, &info.run_id)) {
        if git(&repo, &["branch", "-D", &branch]).is_ok() && branch == format!("loop/{}", info.run_id) {
            let _ = git(&repo, &["update-ref", "-d", &base_ref(&info.run_id)]);
        }
    }
    // The host drops its registry entry and env-cache use for these paths; core cannot reach them. Called only on
    // success, so a refused removal forgets nothing.
    let mut gone = vec![wt];
    gone.extend(resolved);
    on_removed(&info.run_id, &gone);
    Ok(())
}

/// Removes the run's worktree and branch only when the branch has no commit beyond the commit it was cut from. Returns
/// false (and removes nothing) when it has some: its work, and its draft MR, stay. Uncommitted changes the caller has
/// already judged empty (the run diff) are discarded with the worktree.
pub fn remove_if_empty_in(info: &RunInfo, on_removed: &dyn Fn(&str, &[PathBuf])) -> Result<bool, String> {
    let wt = PathBuf::from(&info.worktree);
    // A base that cannot be named is not "nothing beyond the base": keep the branch.
    if info.base_commit.is_empty() || !info.base_commit.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Ok(false);
    }
    if status_in(info)?.changed_files > 0 {
        return Ok(false);
    }
    let ahead = text(git(&wt, &["rev-list", "--count", &format!("{}..HEAD", info.base_commit)])?).parse::<usize>().map_err(|_| "cannot count the branch's commits".to_string())?;
    if ahead > 0 {
        return Ok(false);
    }
    remove_in(info, on_removed)?;
    Ok(true)
}

/// Every factory worktree of the project that still passes the ownership check, sorted by run id (oldest first,
/// since ids start with a timestamp). Folders that fail the check are skipped, not reported.
pub fn list_in(project: &Path) -> Result<Vec<RunInfo>, String> {
    let project = crate::paths::checked_root(project).map_err(|e| e.message)?;
    let entries = match std::fs::read_dir(worktrees_dir(&project)) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("cannot read system/loop-worktrees: {e}")),
    };
    let mut names: Vec<String> = entries.flatten().filter_map(|e| e.file_name().to_str().map(str::to_string)).filter(|n| valid_run_id(n)).collect();
    names.sort();
    names.truncate(MAX_LISTED);
    Ok(names
        .iter()
        .filter_map(|n| {
            let fresh = resolve_in(&project, n).ok()?;
            Some(fresh)
        })
        .collect())
}
