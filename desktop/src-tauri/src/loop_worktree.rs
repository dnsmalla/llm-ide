//! Factory Loop worktrees, host side (Software Factory Phase A).
//!
//! A factory run works in its own git worktree at `<project>/system/loop-worktrees/<run_id>` on branch
//! `factory/<run_id>`, cut from the chosen repo's `HEAD` (or a chosen base), with the work item at `.factory/TASK.md`.
//! Generalised from `self_heal_fix.rs` (prepare / worktree_of / staged_patch / diff / remove); Self-Heal is unchanged.
//!
//! The webview names a run id only, never a path. The host keeps an in-memory registry (run id -> RunInfo) so a run
//! keeps its own project after the user switches project; after a restart `resolve` rebuilds the entry from disk.
//! Every lookup re-checks ownership with git (the worktree's common git dir must be `<repo>/.git` for a repo inside
//! the project), so neither the registry nor a planted `.git` file can point a run at another repository. Git runs
//! with `git::base_args()` (hooks, fsmonitor, pager, external diff, credential helpers off) and the inherited GIT_*
//! overrides stripped (`loop_runner::git_command`).

use std::collections::{BTreeMap, HashSet};
use std::ffi::OsStr;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use sha2::{Digest, Sha256};

pub const TASK_REL: &str = ".factory/TASK.md";
const FACTORY_DIR: &str = ".factory";
/// Added to `<project>/.git/info/exclude` when the project root is itself a git repo, so the worktrees folder never
/// shows as untracked in the user's main tree. `.git/info/exclude` is untracked; `.gitignore` is never touched.
const EXCLUDE_LINE: &str = "system/loop-worktrees/";
/// The environment cache (`loop_env_cache.rs`) sits next to the worktrees and is never committed either.
const ENV_CACHE_EXCLUDE_LINE: &str = "system/loop-env-cache/";
const TASK_MAX: usize = 1024 * 1024;
const DIFF_TEXT_MAX: usize = 2 * 1024 * 1024;
const MAX_DIFF_FILES: usize = 1000;
const MAX_LISTED: usize = 500;
/// Never part of the diff, so never part of what Ship commits: the run's work item and reports. The top-level
/// `.factory` plus `.factory` at ANY depth (`pkg/.factory/x`), both case-insensitively (R-036 A8). Also the Loop's
/// generated machine data (`system/loop/`, `llm-doc/loop/test/`) and the app's own run reports (`llm-doc/loop/runs/`), root-anchored; `llm-doc/loop/refactor/` is NOT
/// excluded, its plan and rule review document the change. Mirrored in factory-ship.mjs (STAGED_PATCH_EXCLUDES).
const EXCLUDES: &[&str] = &[
    ":(exclude,icase).factory",
    ":(exclude,icase,glob)**/.factory/**",
    ":(exclude)system/loop",
    ":(exclude)llm-doc/loop/test",
    ":(exclude)llm-doc/loop/runs",
];

/// True when `p` is excluded from the run's diff and status: any `.factory` segment in any case, or a path under one
/// of the root-anchored `EXCLUDES` folders. The one predicate the status count and the Ship paths filter use.
fn is_excluded_rel(p: &str) -> bool {
    p.split('/').any(|seg| seg.eq_ignore_ascii_case(FACTORY_DIR))
        || under(p, "system/loop")
        || under(p, "llm-doc/loop/test")
        || under(p, "llm-doc/loop/runs")
}

/// `p` is `dir` or a path under it (whole path segments only, so `system/loopback` is not under `system/loop`).
fn under(p: &str, dir: &str) -> bool {
    p == dir || p.strip_prefix(dir).is_some_and(|rest| rest.starts_with('/'))
}

#[derive(Serialize, Debug, Clone, PartialEq)]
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

#[derive(Serialize, Debug, PartialEq)]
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

static RUNS: Mutex<BTreeMap<String, RunInfo>> = Mutex::new(BTreeMap::new());

fn runs() -> MutexGuard<'static, BTreeMap<String, RunInfo>> {
    RUNS.lock().unwrap_or_else(|p| p.into_inner())
}

/// One lock per run id: `diff_in` stages with `git add -A`, and two stagings of one worktree at once fail with
/// `index.lock`. A second caller waits for the first instead of failing.
static DIFF_LOCKS: Mutex<BTreeMap<String, Arc<Mutex<()>>>> = Mutex::new(BTreeMap::new());

fn diff_lock(run_id: &str) -> Arc<Mutex<()>> {
    let mut map = DIFF_LOCKS.lock().unwrap_or_else(|p| p.into_inner());
    map.entry(run_id.to_string()).or_default().clone()
}

fn register(info: RunInfo) {
    remember_project(&info.run_id, &info.project);
    runs().insert(info.run_id.clone(), info);
}

// ---- run id -> project, persisted -----------------------------------------------------------------------------
// The registry above is memory only, so after an app restart with ANOTHER project active a run of this one could not
// be found (`resolve` only looked at the active project). The host keeps the mapping in its private data folder and
// `resolve` re-checks ownership through `resolve_in`, exactly as for the active project.

const INDEX_FILE: &str = "loop-run-projects.json";
const INDEX_MAX_BYTES: usize = 1024 * 1024;
/// Entries kept; the oldest ids (they start with a timestamp) are dropped first.
const INDEX_MAX_ENTRIES: usize = 2000;
static INDEX_LOCK: Mutex<()> = Mutex::new(());

/// Tests never touch the real app data folder.
fn index_dir() -> Option<PathBuf> {
    if cfg!(test) { None } else { crate::fsutil::desktop_data_dir().ok() }
}

fn read_index_in(dir: &Path) -> BTreeMap<String, String> {
    std::fs::read(dir.join(INDEX_FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn update_index_in(dir: &Path, change: impl FnOnce(&mut BTreeMap<String, String>)) {
    let _guard = INDEX_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut map = read_index_in(dir);
    change(&mut map);
    while map.len() > INDEX_MAX_ENTRIES {
        let Some(oldest) = map.keys().next().cloned() else { break };
        map.remove(&oldest);
    }
    let Ok(body) = serde_json::to_vec(&map) else { return };
    if crate::fsutil::private_dir(dir).is_ok() {
        // Best effort: without the file a restart falls back to the active project, as before.
        let _ = crate::fsutil::write_private_atomic(&dir.join(INDEX_FILE), &body, INDEX_MAX_BYTES);
    }
}

fn remember_project(run_id: &str, project: &str) {
    if let Some(dir) = index_dir() {
        update_index_in(&dir, |m| { m.insert(run_id.to_string(), project.to_string()); });
    }
}

fn forget_project(run_id: &str) {
    if let Some(dir) = index_dir() {
        update_index_in(&dir, |m| { m.remove(run_id); });
    }
}

fn registered(run_id: &str) -> Option<RunInfo> {
    runs().get(run_id).cloned()
}

fn unregister(run_id: &str) {
    runs().remove(run_id);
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
fn valid_base(base: &str) -> bool {
    !base.is_empty()
        && base.len() <= 200
        && !base.starts_with('-')
        && !base.contains("..")
        && base.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '-' | '.'))
}

fn lossy(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn text(bytes: Vec<u8>) -> String {
    String::from_utf8_lossy(&bytes).trim().to_string()
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn git(dir: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let mut cmd = crate::loop_runner::git_command();
    cmd.args(args)
        // A worktree checkout must not download Git LFS objects: credential helpers are off and there is no terminal,
        // so git-lfs would fail asking for a username. The run works with the pointer files instead.
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .env("GIT_TERMINAL_PROMPT", "0");
    let out = crate::loop_runner::run_git_guarded(dir, cmd)?;
    if out.code != Some(0) {
        return Err(format!("git {} failed: {}", args.first().copied().unwrap_or(""), String::from_utf8_lossy(&out.stderr).lines().next().unwrap_or("unknown error")));
    }
    Ok(out.stdout)
}

fn worktrees_dir(project: &Path) -> PathBuf {
    project.join("system").join("loop-worktrees")
}

/// The repo a run is cut from: inside the project (checked BEFORE any git call), a main checkout (`.git` is a folder,
/// so a linked worktree is refused), and the top of its repository. Canonical.
fn checked_repo(project: &Path, repo: &Path) -> Result<PathBuf, String> {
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

fn base_commit_of(repo: &Path, base: Option<&str>) -> Result<String, String> {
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
fn exclude_worktrees(project: &Path) -> Result<(), String> {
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
fn write_task_file(wt: &Path, task: &str) -> Result<(), String> {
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
fn refuse_tracked_factory_entries(repo: &Path, base_commit: &str) -> Result<(), String> {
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
pub fn prepare_loop_in(project: &Path, repo: &Path, slug: &str, base: Option<&str>, task: &str, fresh: bool) -> Result<RunInfo, String> {
    if !valid_loop_slug(slug) {
        return Err("invalid loop name for the branch".into());
    }
    if task.trim().is_empty() || task.len() > TASK_MAX {
        return Err("the work item is empty or larger than 1 MiB".into());
    }
    let project = crate::fs_ops::checked_root(project).map_err(|e| e.message)?;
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
            register(info.clone());
            return Ok(info);
        }
        remove_in(&info)?;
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
    let wt_git = lossy(&crate::fsutil::plain_path(&wt));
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
        if still_there { let _ = git(&repo, &["worktree", "remove", "--force", &lossy(&wt)]); } else { let _ = remove_in(&info); }
        return Err(e);
    }
    register(info.clone());
    Ok(info)
}

/// Starts a reused worktree's `.factory/` over: the previous run's work item and reports go, the new work item is
/// written. Only a real folder is removed (never a link, never followed); anything else is refused by `write_task_file`.
fn refresh_task_file(wt: &Path, task: &str) -> Result<(), String> {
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
fn branch_merged_in(repo: &Path, branch: &str) -> bool {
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

pub fn prepare_in(project: &Path, repo: &Path, run_id: &str, base: Option<&str>, task: &str) -> Result<RunInfo, String> {
    // Every check that needs no git and no folder comes first: a refused call leaves no trace.
    if !valid_run_id(run_id) {
        return Err("invalid run id".into());
    }
    if task.trim().is_empty() || task.len() > TASK_MAX {
        return Err("the work item is empty or larger than 1 MiB".into());
    }
    let project = crate::fs_ops::checked_root(project).map_err(|e| e.message)?;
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
    let wt_git = lossy(&crate::fsutil::plain_path(&wt));
    git(&repo, &["worktree", "add", "--quiet", "-b", &branch, &wt_git, &base_commit])?;
    let info = RunInfo { run_id: run_id.to_string(), project: lossy(&project), repo: lossy(&repo), worktree: wt_s, branch, base_commit };
    if let Err(e) = write_task_file(&wt, task) {
        let _ = remove_in(&info);
        return Err(e);
    }
    register(info.clone());
    Ok(info)
}

/// The commit a run started from: the oldest entry of its branch's reflog ("branch: Created from <base>"), so a later
/// Ship commit does not move it. Falls back to the worktree's HEAD when reflogs are off.
/// The base ref of a loop's branch, written when the branch is created (`refs/llmide/base/<slug>`), so it never depends
/// on a reflog that gc or a config can drop.
fn base_ref(slug: &str) -> String {
    format!("refs/llmide/base/{slug}")
}

/// A loop branch's base: the stored ref, else the merge-base with the repo's checked-out branch, else "" (unknown).
/// Unknown is never read as empty: `remove_if_empty_in` keeps a branch whose base it cannot name.
fn loop_base_of(repo: &Path, slug: &str) -> String {
    let stored = git(repo, &["rev-parse", "--verify", "--quiet", &base_ref(slug)]).map(text).unwrap_or_default();
    if !stored.is_empty() {
        return stored;
    }
    let name = git(repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).map(text).unwrap_or_default();
    let onto = if name.is_empty() { "HEAD".to_string() } else { format!("refs/heads/{name}") };
    git(repo, &["merge-base", &format!("refs/heads/loop/{slug}"), &onto]).map(text).unwrap_or_default()
}

fn base_of(wt: &Path, branch: &str) -> String {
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
    let project = crate::fs_ops::checked_root(project).map_err(|e| e.message)?;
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

/// Re-validates a registry entry against git. The repo and worktree must still be what the entry says.
fn check(info: &RunInfo) -> Result<RunInfo, String> {
    let fresh = resolve_in(Path::new(&info.project), &info.run_id)?;
    if fresh.repo != info.repo || fresh.worktree != info.worktree {
        return Err("that worktree does not belong to the run's repo".into());
    }
    Ok(RunInfo { base_commit: info.base_commit.clone(), ..fresh })
}

/// The run, from the registry (whatever project is active now), else from the project the persisted index names,
/// else from the active project's worktrees folder.
pub fn resolve(run_id: &str) -> Result<RunInfo, String> {
    resolve_via(run_id, index_dir().as_deref(), crate::project::active_root)
}

fn resolve_via(run_id: &str, dir: Option<&Path>, active: impl FnOnce() -> Option<PathBuf>) -> Result<RunInfo, String> {
    if !valid_run_id(run_id) {
        return Err("invalid run id".into());
    }
    if let Some(info) = registered(run_id) {
        return check(&info);
    }
    if let Some(project) = dir.and_then(|d| read_index_in(d).remove(run_id)) {
        // Same ownership checks as for the active project; a stale or tampered entry fails them and falls through.
        if let Ok(info) = resolve_in(Path::new(&project), run_id) {
            register(info.clone());
            return Ok(info);
        }
    }
    let project = active().ok_or_else(|| "open a project first".to_string())?;
    let info = resolve_in(&project, run_id)?;
    register(info.clone());
    Ok(info)
}

fn pathspec() -> Vec<&'static str> {
    let mut v = vec!["--", "."];
    v.extend_from_slice(EXCLUDES);
    v
}

/// The `git add` args that stage a run's worktree (`.factory/` excluded). The shared fixture
/// `schema/factory/staged-patch.json` pins these and `staged_diff_args`; the Ship route mirrors them to
/// compute the same patch id it then verifies.
fn staged_add_args() -> Vec<String> {
    let mut v = vec!["add".to_string(), "-A".to_string()];
    v.extend(pathspec().into_iter().map(str::to_string));
    v
}

/// [`staged_add_args`] for this worktree. Git refuses the whole `add` ("paths are ignored by one of your .gitignore
/// files") when an exclude names a folder the repository ignores, e.g. `system/` or `.factory/`, and a run in such
/// a repository could take no checkpoint, diff or ship. An ignored folder is never staged anyway, so its exclude
/// is left out. Glob excludes never trigger the refusal and always stay.
fn staged_add_args_for(wt: &Path) -> Vec<String> {
    staged_add_args()
        .into_iter()
        .filter(|arg| {
            let Some(path) = arg.strip_prefix(":(exclude)").or_else(|| arg.strip_prefix(":(exclude,icase)")) else { return true };
            git(wt, &["check-ignore", "-q", "--", path]).is_err()
        })
        .collect()
}

/// The `git diff` args that turn the staged index into the patch whose sha256 is the run's patch id.
fn staged_diff_args(binary: bool, base: &str) -> Vec<String> {
    let mut v: Vec<String> = vec!["diff".into(), "--cached".into(), "--no-ext-diff".into(), "--no-textconv".into()];
    if binary {
        v.push("--binary".into());
    }
    v.push(base.to_string());
    v.extend(pathspec().into_iter().map(str::to_string));
    v
}

fn git_owned(dir: &Path, args: &[String]) -> Result<Vec<u8>, String> {
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    git(dir, &refs)
}

/// Stages everything outside `.factory/` in the worktree's own index and returns the diff against HEAD.
fn staged_patch(wt: &Path, base: &str, binary: bool) -> Result<Vec<u8>, String> {
    git_owned(wt, &staged_add_args_for(wt))?;
    git_owned(wt, &staged_diff_args(binary, base))
}

/// The commit the diff is taken against: the run's base (equal to HEAD until Ship commits, so Ship stays reachable
/// after a local commit). Anything that is not a plain hex object name falls back to HEAD.
fn diff_base(info: &RunInfo) -> &str {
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
fn diff_against(info: &RunInfo, base: &str) -> Result<WorktreeDiff, String> {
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
fn valid_tree(tree: &str) -> Result<(), String> {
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
fn resolve_checkpoint(wt: &Path, tree: &str) -> Result<String, String> {
    let resolved = git(wt, &["rev-parse", "--verify", "--quiet", &format!("{tree}^{{tree}}")])
        .map(text)
        .map_err(|_| "unknown checkpoint".to_string())?;
    if !resolved.eq_ignore_ascii_case(tree) {
        return Err("unknown checkpoint".into());
    }
    Ok(resolved)
}

/// True when `rel` is a plain path under the literal `.factory/` folder (no absolute path, no `..`, no root/prefix).
fn is_factory_output_rel(rel: &str) -> bool {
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

/// `loop_clear_factory_output` without Tauri: the legacy work root, or the run's worktree when `run_id` is given.
pub(crate) fn clear_factory_output_for(run_id: Option<&str>, rel: &str) -> Result<(), String> {
    let (_, work) = crate::loop_runner::root_for(run_id)?;
    clear_factory_output_in(&work, rel)
}

#[tauri::command]
pub async fn loop_clear_factory_output(path: String, run_id: Option<String>) -> Result<(), String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    blocking(move || clear_factory_output_for(run_id.as_deref(), &path)).await
}

#[derive(Serialize, Debug, PartialEq)]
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
    let mut paths: Vec<String> = crate::loop_runner::changed_paths_in(&wt)?.into_iter().filter(live).collect();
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
    let changed = crate::loop_runner::changed_paths_in(&wt)?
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

#[tauri::command]
pub async fn loop_worktree_status(run_id: String) -> Result<WorktreeStatus, String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    blocking(move || status_in(&resolve(&run_id)?)).await
}

#[tauri::command]
pub async fn loop_worktree_checkpoint(run_id: String) -> Result<String, String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    blocking(move || checkpoint_in(&resolve(&run_id)?)).await
}

#[tauri::command]
pub async fn loop_worktree_restore(run_id: String, tree: String) -> Result<(), String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    blocking(move || restore_in(&resolve(&run_id)?, &tree)).await
}

/// The branch the run's repo has checked out (what its worktree was cut from), or None for a detached HEAD. The draft
/// MR a Factory run opens targets it. Read-only.
pub fn repo_branch_in(info: &RunInfo) -> Option<String> {
    let out = git(Path::new(&info.repo), &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok()?;
    let name = text(out);
    let ok = !name.is_empty() && name.len() <= 200 && !name.starts_with('-') && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-'));
    ok.then_some(name)
}

#[tauri::command]
pub async fn loop_repo_branch(run_id: String) -> Result<Option<String>, String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    blocking(move || Ok(repo_branch_in(&resolve(&run_id)?))).await
}

/// Removes the run's worktree (dirty or not) and its branch, and forgets the run. Harmless when already gone.
/// Only ever removes `<project>/system/loop-worktrees/<run_id>`.
pub fn remove_in(info: &RunInfo) -> Result<(), String> {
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
    unregister(&info.run_id);
    forget_project(&info.run_id);
    crate::loop_env_cache::forget_env_use(&wt);
    if let Some(resolved) = resolved {
        crate::loop_env_cache::forget_env_use(&resolved);
    }
    Ok(())
}

/// Removes the run's worktree and branch only when the branch has no commit beyond the commit it was cut from. Returns
/// false (and removes nothing) when it has some: its work, and its draft MR, stay. Uncommitted changes the caller has
/// already judged empty (the run diff) are discarded with the worktree.
pub fn remove_if_empty_in(info: &RunInfo) -> Result<bool, String> {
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
    remove_in(info)?;
    Ok(true)
}

// ---- machine state carried between the main tree and a run's worktree ----------------------------------------
// The Loop's generated state (`system/loop/`, `llm-doc/loop/test/`) is excluded from every diff, so a worktree starts
// without it and would end holding the only copy. It is copied in at the start of a run and back at the end of every
// run (passed, failed or cancelled), before any removal. Only these two folders; no link is ever followed.

const STATE_DIRS: &[&str] = &["system/loop", "llm-doc/loop/test"];
const STATE_MAX_FILES: usize = 20_000;
const STATE_MAX_BYTES: u64 = 256 * 1024 * 1024;

/// One folder of the copy. `tracked` is `Some` only when copying BACK to the main tree: files git tracks there are never
/// overwritten or removed (the branch carries them), and the worktree is authoritative, so files it no longer has are
/// removed from the main tree too and a deletion is not undone by the next copy-in. Copying IN always overwrites: the
/// main tree is the authority (mtimes mean nothing, `git worktree add` stamps every tracked file with the current time).
fn copy_state_tree(src: &Path, dst: &Path, rel: &str, depth: usize, files: &mut usize, bytes: &mut u64, tracked: Option<&HashSet<String>>) -> Result<(), String> {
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
            copy_state_tree(&from, &to, &child, depth + 1, files, bytes, tracked)?;
        } else if meta.is_file() {
            *files += 1;
            *bytes += meta.len();
            if *files > STATE_MAX_FILES || *bytes > STATE_MAX_BYTES {
                return Err("the Loop's saved state is too large to copy".into());
            }
            if tracked.is_some_and(|t| t.contains(&child)) {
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
    if let Some(t) = tracked {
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
fn tracked_state_files(repo: &Path) -> Result<HashSet<String>, String> {
    let mut args = vec!["ls-files", "-z", "--"];
    args.extend(STATE_DIRS.iter().copied());
    Ok(String::from_utf8_lossy(&git(repo, &args)?).split('\0').filter(|p| !p.is_empty()).map(str::to_string).collect())
}

/// Present while a run's state is only in its worktree (set when the state goes in, cleared when it is copied back).
/// It lives in the worktree's git dir, so it survives a `.factory/` reset and goes away with the worktree. Present at
/// the next copy-in means the previous run never got its state back: the worktree copy is authoritative then.
fn state_marker(info: &RunInfo) -> Result<PathBuf, String> {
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
            copy_state_dirs(info, false)?;
            let _ = std::fs::remove_file(&marker);
        }
        let n = copy_state_dirs(info, true)?;
        std::fs::write(&marker, b"unsaved\n").map_err(|e| format!("cannot record the state marker: {e}"))?;
        Ok(n)
    } else {
        let n = copy_state_dirs(info, false)?;
        let _ = std::fs::remove_file(&marker);
        Ok(n)
    }
}

/// One direction of the copy. A source folder that is a link, or a destination that resolves outside its root, is refused.
fn copy_state_dirs(info: &RunInfo, to_worktree: bool) -> Result<usize, String> {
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
        copy_state_tree(&src, &dst, rel, 0, &mut files, &mut bytes, tracked.as_ref())?;
        if !dst.canonicalize().map_err(|e| e.to_string())?.starts_with(&to_canon) {
            return Err("the saved state resolved outside the folder it belongs to".into());
        }
        copied += 1;
    }
    Ok(copied)
}

/// Every factory worktree of the project that still passes the ownership check, sorted by run id (oldest first,
/// since ids start with a timestamp). Folders that fail the check are skipped, not reported.
pub fn list_in(project: &Path) -> Result<Vec<RunInfo>, String> {
    let project = crate::fs_ops::checked_root(project).map_err(|e| e.message)?;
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
            Some(match registered(n) {
                Some(r) if r.worktree == fresh.worktree => RunInfo { base_commit: r.base_commit, ..fresh },
                _ => fresh,
            })
        })
        .collect())
}

fn active_project() -> Result<PathBuf, String> {
    let root = crate::project::active_root().ok_or_else(|| "open a project first".to_string())?;
    crate::fs_ops::checked_root(&root).map_err(|e| e.message)
}

#[tauri::command]
pub async fn loop_worktree_prepare(repo_rel: String, run_id: String, base: Option<String>, task: String, loop_slug: Option<String>, fresh: Option<bool>) -> Result<RunInfo, String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    blocking(move || {
        let project = active_project()?;
        let repo = crate::fs_ops::resolve_existing(&project, &repo_rel).map_err(|e| e.message)?;
        if !repo.join(".git").exists() {
            return Err("that folder is not a git repository".into());
        }
        match loop_slug.as_deref() {
            Some(slug) => prepare_loop_in(&project, &repo, slug, base.as_deref(), &task, fresh == Some(true)),
            None => prepare_in(&project, &repo, &run_id, base.as_deref(), &task),
        }
    })
    .await
}

/// `since` absent is the whole run diff; present is the diff against that checkpoint tree (one step's change).
#[tauri::command]
pub async fn loop_worktree_diff(run_id: String, since: Option<String>) -> Result<WorktreeDiff, String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    blocking(move || {
        let info = resolve(&run_id)?;
        match since {
            Some(tree) => diff_since_in(&info, &tree),
            None => diff_in(&info),
        }
    })
    .await
}

#[tauri::command]
pub async fn loop_worktree_remove(run_id: String) -> Result<(), String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    blocking(move || remove_in(&resolve(&run_id)?)).await
}

/// True when the worktree and branch were removed because the branch holds no commit beyond its base.
#[tauri::command]
pub async fn loop_worktree_remove_if_empty(run_id: String) -> Result<bool, String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    blocking(move || remove_if_empty_in(&resolve(&run_id)?)).await
}

/// `direction`: "in" copies the Loop's saved state into the worktree, "out" copies it back to the main tree.
#[tauri::command]
pub async fn loop_worktree_state_sync(run_id: String, direction: String) -> Result<usize, String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    blocking(move || {
        let to_worktree = match direction.as_str() {
            "in" => true,
            "out" => false,
            _ => return Err("direction must be in or out".into()),
        };
        sync_state_in(&resolve(&run_id)?, to_worktree)
    })
    .await
}

#[tauri::command]
pub async fn loop_worktree_list() -> Result<Vec<RunInfo>, String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    blocking(|| list_in(&active_project()?)).await
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| format!("Loop worktree task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn sh_git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git").arg("-C").arg(dir).args(args)
            .env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@t").env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@t")
            .output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// `git init` in `dir` with one commit holding `a.txt` = "committed\n".
    fn init_repo(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        sh_git(dir, &["init", "-q"]);
        std::fs::write(dir.join("a.txt"), "committed\n").unwrap();
        sh_git(dir, &["add", "a.txt"]);
        sh_git(dir, &["commit", "-q", "-m", "init"]);
    }

    fn temp(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("llmide-lwt-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        root
    }

    /// A project whose root is itself the git repo. Canonical.
    fn project_repo(name: &str) -> PathBuf {
        let root = temp(name);
        init_repo(&root);
        root.canonicalize().unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn prepare_creates_branch_worktree_and_task_file() {
        let p = project_repo("prepare");
        let info = prepare_in(&p, &p, "r1", None, "# Fix the login bug\n").unwrap();
        let wt = PathBuf::from(&info.worktree);
        let head = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
        assert_eq!(wt, p.join("system/loop-worktrees/r1"));
        assert_eq!(info.run_id, "r1");
        assert_eq!(info.project, lossy(&p));
        assert_eq!(info.repo, lossy(&p));
        assert_eq!(info.branch, "factory/r1");
        assert_eq!(info.base_commit, head);
        assert_eq!(sh_git(&p, &["rev-parse", "--verify", "refs/heads/factory/r1"]).trim(), head, "the branch exists at the base");
        assert_eq!(std::fs::read_to_string(wt.join(TASK_REL)).unwrap(), "# Fix the login bug\n");
        assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "committed\n");
        assert_eq!(registered("r1"), Some(info.clone()), "prepare registers the run");
        assert!(prepare_in(&p, &p, "r1", None, "again").unwrap_err().contains("already has a worktree"));
        assert!(prepare_in(&p, &p, "r1x", Some("-x"), "task").unwrap_err().contains("invalid base"));
        assert!(prepare_in(&p, &p, "r1y", Some("no-such-branch"), "task").is_err());
        let explicit = prepare_in(&p, &p, "r1z", Some(&head), "task").unwrap();
        assert_eq!(explicit.base_commit, head);
        remove_in(&explicit).unwrap();
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    /// A repo with a Git LFS file whose object is not stored locally: checking it out would make git-lfs download it,
    /// which fails without credentials (or here, an unreachable LFS server). The worktree gets the pointer instead.
    /// Needs git-lfs; without it there is no LFS filter to skip, so the test has nothing to check.
    #[cfg(unix)]
    #[test]
    fn prepare_skips_lfs_download() {
        if !Command::new("git").args(["lfs", "version"]).output().is_ok_and(|o| o.status.success()) {
            return;
        }
        let p = project_repo("lfs");
        let pointer = format!("version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize 12\n", "a".repeat(64));
        std::fs::write(p.join(".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n").unwrap();
        std::fs::write(p.join("big.bin"), &pointer).unwrap();
        sh_git(&p, &["-c", "filter.lfs.process=git-lfs filter-process", "add", ".gitattributes", "big.bin"]);
        sh_git(&p, &["commit", "-q", "-m", "lfs file"]);
        sh_git(&p, &["config", "filter.lfs.process", "git-lfs filter-process"]);
        sh_git(&p, &["config", "filter.lfs.required", "true"]);
        sh_git(&p, &["config", "lfs.url", "http://127.0.0.1:9/"]);
        let info = prepare_in(&p, &p, "lfs1", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        assert_eq!(std::fs::read_to_string(wt.join("big.bin")).unwrap(), pointer, "the pointer is checked out, nothing downloaded");
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn prepare_ignores_dirty_main_tree() {
        let p = project_repo("dirty");
        std::fs::write(p.join("a.txt"), "user edit\n").unwrap();
        std::fs::write(p.join("user.txt"), "mine\n").unwrap();
        let before = sh_git(&p, &["status", "--porcelain"]);
        let info = prepare_in(&p, &p, "dirty1", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "committed\n", "cut from HEAD, not from the dirty tree");
        assert!(!wt.join("user.txt").exists());
        assert_eq!(sh_git(&p, &["status", "--porcelain"]), before, "the main tree's status is unchanged");
        assert_eq!(std::fs::read_to_string(p.join("a.txt")).unwrap(), "user edit\n");
        // A detached HEAD works too: the worktree starts from the commit HEAD points at.
        sh_git(&p, &["switch", "-q", "--detach"]);
        let head = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
        let detached = prepare_in(&p, &p, "dirty2", None, "task").unwrap();
        assert_eq!(detached.base_commit, head);
        assert_eq!(sh_git(&p, &["status", "--porcelain"]), before);
        remove_in(&detached).unwrap();
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn prepare_rejects_bad_run_ids() {
        let p = project_repo("badid");
        let long = "a".repeat(65);
        for bad in ["../x", "", long.as_str(), "a/b", "a b", "r.lock"] {
            assert!(prepare_in(&p, &p, bad, None, "task").unwrap_err().contains("invalid run id"), "{bad:?}");
        }
        assert!(prepare_in(&p, &p, "okid", None, "  \n").is_err(), "an empty work item is refused");
        assert!(!p.join("system").exists(), "a refused call creates no folder");
        assert_eq!(sh_git(&p, &["branch", "--list", "factory/*"]).trim(), "", "and no branch");
        assert!(valid_run_id(&"a".repeat(64)) && valid_run_id("20261109-101500-a1b2c3") && valid_run_id("R_1-x"));
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn prepare_refuses_repo_committed_factory_symlink() {
        // Case 1: `.factory` itself is committed as a symlink to a folder outside the repo.
        let p = project_repo("symlink-dir");
        let outside = temp("symlink-dir-outside");
        std::fs::create_dir_all(&outside).unwrap();
        let outside = outside.canonicalize().unwrap();
        std::os::unix::fs::symlink(&outside, p.join(".factory")).unwrap();
        sh_git(&p, &["add", ".factory"]);
        sh_git(&p, &["commit", "-q", "-m", "link"]);
        let err = prepare_in(&p, &p, "sym1", None, "task").unwrap_err();
        assert!(err.contains("refusing to prepare a factory worktree"), "{err}");
        assert!(!outside.join("TASK.md").exists(), "nothing written outside the worktree");
        assert!(!p.join("system/loop-worktrees/sym1").exists(), "the refused worktree is removed");
        assert_eq!(sh_git(&p, &["branch", "--list", "factory/*"]).trim(), "", "and its branch");
        let _ = std::fs::remove_dir_all(&p);
        let _ = std::fs::remove_dir_all(&outside);

        // Case 2: `.factory/TASK.md` is committed as a symlink to a file outside the repo.
        let q = project_repo("symlink-file");
        let outside_file = temp("symlink-file-outside");
        std::fs::create_dir_all(&outside_file).unwrap();
        let outside_file = outside_file.canonicalize().unwrap().join("keep.txt");
        std::fs::write(&outside_file, "keep\n").unwrap();
        std::fs::create_dir_all(q.join(".factory")).unwrap();
        std::os::unix::fs::symlink(&outside_file, q.join(TASK_REL)).unwrap();
        sh_git(&q, &["add", "-f", TASK_REL]);
        sh_git(&q, &["commit", "-q", "-m", "link"]);
        let err = prepare_in(&q, &q, "sym2", None, "task").unwrap_err();
        assert!(err.contains("refusing to prepare a factory worktree"), "{err}");
        assert_eq!(std::fs::read_to_string(&outside_file).unwrap(), "keep\n", "the outside file is untouched");
        assert!(!q.join("system/loop-worktrees/sym2").exists(), "the refused worktree is removed");
        assert_eq!(sh_git(&q, &["branch", "--list", "factory/*"]).trim(), "", "and its branch");
        let _ = std::fs::remove_dir_all(&q);
        let _ = std::fs::remove_dir_all(outside_file.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn prepare_excludes_worktree_dir_when_project_is_repo() {
        let p = project_repo("exclude");
        let one = prepare_in(&p, &p, "ex1", None, "task").unwrap();
        let two = prepare_in(&p, &p, "ex2", None, "task").unwrap();
        let exclude = std::fs::read_to_string(p.join(".git/info/exclude")).unwrap();
        assert_eq!(exclude.lines().filter(|l| l.trim() == EXCLUDE_LINE).count(), 1, "added once: {exclude}");
        assert_eq!(sh_git(&p, &["status", "--porcelain"]).trim(), "", "the worktrees never show as untracked");
        remove_in(&one).unwrap();
        remove_in(&two).unwrap();
        let _ = std::fs::remove_dir_all(&p);
        // Split layout: the repo is code/app and the worktrees sit outside it, so its exclude file is not touched.
        let q = temp("exclude-split");
        init_repo(&q.join("code/app"));
        let q = q.canonicalize().unwrap();
        let app = q.join("code/app");
        let before = std::fs::read_to_string(app.join(".git/info/exclude")).unwrap_or_default();
        let info = prepare_in(&q, &app, "ex3", None, "task").unwrap();
        assert_eq!(info.repo, lossy(&app));
        assert_eq!(PathBuf::from(&info.worktree), q.join("system/loop-worktrees/ex3"));
        assert_eq!(std::fs::read_to_string(app.join(".git/info/exclude")).unwrap_or_default(), before);
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&q);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_rejects_worktree_of_another_repo() {
        let p = project_repo("owner");
        let other = project_repo("owner-other");
        let wt = p.join("system/loop-worktrees/foreign1");
        std::fs::create_dir_all(wt.parent().unwrap()).unwrap();
        sh_git(&other, &["worktree", "add", "-q", "-b", "factory/foreign1", wt.to_str().unwrap()]);
        let err = resolve_in(&p, "foreign1").unwrap_err();
        assert!(err.contains("does not belong"), "{err}");
        // A registry entry that claims this project's repo is re-checked against git, not trusted.
        let forged = RunInfo {
            run_id: "foreign1".into(),
            project: lossy(&p),
            repo: lossy(&p),
            worktree: lossy(&wt),
            branch: "factory/foreign1".into(),
            base_commit: String::new(),
        };
        assert!(check(&forged).unwrap_err().contains("does not belong"));
        // A repo outside the project is refused before any git call or folder.
        assert!(prepare_in(&p, &other, "foreign2", None, "task").unwrap_err().contains("inside the project"));
        assert!(!p.join("system/loop-worktrees/foreign2").exists());
        assert!(resolve_in(&p, "../x").unwrap_err().contains("invalid run id"));
        sh_git(&other, &["worktree", "remove", "--force", wt.to_str().unwrap()]);
        let _ = std::fs::remove_dir_all(&p);
        let _ = std::fs::remove_dir_all(&other);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_in_and_list_in_rebuild_a_run_after_restart() {
        let p = project_repo("restart");
        let info = prepare_in(&p, &p, "restart1", None, "task").unwrap();
        unregister("restart1"); // as after an app restart
        assert_eq!(resolve_in(&p, "restart1").unwrap(), info);
        // A commit in the worktree (Ship) does not move the recorded base.
        let wt = PathBuf::from(&info.worktree);
        std::fs::write(wt.join("b.txt"), "x\n").unwrap();
        sh_git(&wt, &["add", "b.txt"]);
        sh_git(&wt, &["commit", "-q", "-m", "ship"]);
        assert_eq!(resolve_in(&p, "restart1").unwrap().base_commit, info.base_commit);
        let listed = list_in(&p).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].run_id, "restart1");
        assert_eq!(listed[0].worktree, info.worktree);
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn a_run_of_another_project_is_found_through_the_persisted_index_after_a_restart() {
        let p = project_repo("index-a");
        let other = project_repo("index-b");
        let data = temp("index-data");
        let info = prepare_in(&p, &p, "idx1", None, "task").unwrap();
        runs().remove("idx1"); // as after an app restart; project B is now the active one
        let active_b = || Some(other.clone());
        // Without the index only the active project is searched.
        assert!(resolve_via("idx1", Some(&data), active_b).is_err());
        update_index_in(&data, |m| { m.insert("idx1".into(), info.project.clone()); });
        assert_eq!(resolve_via("idx1", Some(&data), active_b).unwrap(), info);
        // A tampered entry pointing at a project that does not own the worktree is refused.
        runs().remove("idx1");
        update_index_in(&data, |m| { m.insert("idx1".into(), other.to_string_lossy().into_owned()); });
        assert!(resolve_via("idx1", Some(&data), active_b).is_err());
        // The entry is removed with the run.
        update_index_in(&data, |m| { m.remove("idx1"); });
        assert!(read_index_in(&data).is_empty());
        remove_in(&info).unwrap();
        for d in [p, other, data] { let _ = std::fs::remove_dir_all(&d); }
    }

    #[cfg(unix)]
    #[test]
    fn repo_branch_names_the_branch_the_run_was_cut_from() {
        let p = project_repo("repo-branch");
        sh_git(&p, &["checkout", "-q", "-b", "dev"]);
        let info = prepare_in(&p, &p, "rb1", None, "task").unwrap();
        assert_eq!(repo_branch_in(&info).as_deref(), Some("dev"));
        let head = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
        sh_git(&p, &["checkout", "-q", "--detach", &head]);
        assert_eq!(repo_branch_in(&info), None, "a detached HEAD names no branch");
        let _ = remove_in(&info);
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn diff_excludes_factory_dir_and_includes_untracked() {
        let p = project_repo("diff");
        let info = prepare_in(&p, &p, "diff1", None, "secret task text").unwrap();
        let wt = PathBuf::from(&info.worktree);
        std::fs::write(wt.join("a.txt"), "changed\n").unwrap();
        std::fs::write(wt.join("new.txt"), "brand new\n").unwrap();
        std::fs::write(wt.join(".factory/READINESS.md"), "Verdict: ready\n").unwrap();
        let d = diff_in(&info).unwrap();
        assert!(d.text.contains("+changed") && d.text.contains("+brand new"), "{}", d.text);
        assert!(!d.text.contains(".factory") && !d.text.contains("Verdict") && !d.text.contains("secret task text"), "{}", d.text);
        assert_eq!(d.files, vec!["a.txt".to_string(), "new.txt".to_string()]);
        assert_eq!((d.additions, d.deletions), (2, 1), "numstat counts the same paths as the patch");
        assert!(!d.truncated);
        assert_eq!(d.patch_id.len(), 64);
        assert_eq!(diff_in(&info).unwrap().patch_id, d.patch_id, "same tree, same id");
        std::fs::write(wt.join("a.txt"), "changed again\n").unwrap();
        assert_ne!(diff_in(&info).unwrap().patch_id, d.patch_id);
        assert_eq!(sh_git(&p, &["status", "--porcelain"]).trim(), "", "diffing never touches the main tree");
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn diff_since_a_checkpoint_shows_only_later_changes() {
        let p = project_repo("diff-since");
        let info = prepare_in(&p, &p, "ds1", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        std::fs::write(wt.join("a.txt"), "first edit\n").unwrap();
        let tree = checkpoint_in(&info).unwrap();
        std::fs::write(wt.join("a.txt"), "second edit\n").unwrap();
        std::fs::write(wt.join("b.txt"), "brand new\n").unwrap();
        std::fs::create_dir_all(wt.join(".factory")).unwrap();
        std::fs::write(wt.join(".factory/x"), "report\n").unwrap();
        let d = diff_since_in(&info, &tree).unwrap();
        assert_eq!(d.files, vec!["a.txt".to_string(), "b.txt".to_string()], "{:?}", d.files);
        assert!(d.text.contains("+second edit") && d.text.contains("+brand new"), "{}", d.text);
        assert!(!d.text.contains("+first edit"), "the earlier step is not in the diff: {}", d.text);
        assert!(!d.text.contains(".factory") && !d.text.contains("report"), "{}", d.text);
        assert_eq!((d.additions, d.deletions), (2, 1), "numstat counts the same paths as the patch");
        let at_tree = checkpoint_in(&info).unwrap();
        let none = diff_since_in(&info, &at_tree).unwrap();
        assert!(none.files.is_empty() && none.text.is_empty(), "{}", none.text);
        assert!(diff_since_in(&info, "zzzz").is_err(), "a non-tree id is refused");
        let commit = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
        assert_eq!(diff_since_in(&info, &commit).unwrap_err(), "unknown checkpoint", "a commit id is refused");
        assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "second edit\n", "the worktree is unchanged");
        assert_eq!(checkpoint_in(&info).unwrap(), at_tree, "the refused call changed nothing");
        assert_eq!(sh_git(&p, &["status", "--porcelain"]).trim(), "", "the main tree is untouched");
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn status_reports_changed_files_local_commits_and_pushed() {
        let p = project_repo("status");
        let remote = temp("status-remote");
        std::fs::create_dir_all(&remote).unwrap();
        sh_git(&remote, &["init", "-q", "--bare"]);
        sh_git(&p, &["remote", "add", "origin", remote.to_str().unwrap()]);
        let info = prepare_in(&p, &p, "st1", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        assert_eq!(status_in(&info).unwrap(), WorktreeStatus { changed_files: 0, local_commits: 0, pushed: false });
        std::fs::write(wt.join("one.txt"), "1\n").unwrap();
        std::fs::write(wt.join("two.txt"), "2\n").unwrap();
        assert_eq!(status_in(&info).unwrap(), WorktreeStatus { changed_files: 2, local_commits: 0, pushed: false });
        sh_git(&wt, &["add", "one.txt", "two.txt"]);
        sh_git(&wt, &["commit", "-q", "-m", "work"]);
        assert_eq!(status_in(&info).unwrap(), WorktreeStatus { changed_files: 0, local_commits: 1, pushed: false }, "a commit that was never pushed");
        sh_git(&wt, &["push", "-q", "-u", "origin", "factory/st1"]);
        assert_eq!(status_in(&info).unwrap(), WorktreeStatus { changed_files: 0, local_commits: 0, pushed: true });
        std::fs::write(wt.join("three.txt"), "3\n").unwrap();
        assert_eq!(status_in(&info).unwrap(), WorktreeStatus { changed_files: 1, local_commits: 0, pushed: true }, "uncommitted work after a push");
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
        let _ = std::fs::remove_dir_all(&remote);
    }

    #[test]
    fn the_branch_rule_accepts_two_shapes_and_nothing_else() {
        assert!(valid_run_branch("factory/r1", "r1"));
        assert!(valid_run_branch("loop/regression", "regression"));
        assert!(valid_run_branch("loop/a-1", "a-1"));
        for (bad, id) in [
            ("factory/r2", "r1"), ("loop/regression", "other"), ("loop/regression/r1", "r1"), ("loop/regression/r1", "regression"), ("loop/", ""), ("loop//x", "x"),
            ("loop/-x", "-x"), ("loop/x-", "x-"), ("loop/Up", "Up"), ("loop/a b", "a b"), ("loop/..", ".."), ("loop/a..b", "a..b"),
            ("refs/heads/loop/x", "x"), ("-loop/x", "x"), ("main", "main"), ("", ""),
        ] {
            assert!(!valid_run_branch(bad, id), "{bad} for {id}");
        }
        assert!(valid_loop_slug("test-and-fix") && !valid_loop_slug("") && !valid_loop_slug(&"a".repeat(33)) && !valid_loop_slug("a/b"));
    }

    #[cfg(unix)]
    #[test]
    fn a_loop_keeps_one_worktree_and_branch_across_runs_until_it_is_merged() {
        let p = project_repo("loop-branch");
        let main = sh_git(&p, &["symbolic-ref", "--short", "HEAD"]).trim().to_string();
        assert!(prepare_loop_in(&p, &p, "../x", None, "task", false).is_err(), "a bad slug is refused");
        let info = prepare_loop_in(&p, &p, "regression", None, "run 1", false).unwrap();
        assert_eq!((info.run_id.as_str(), info.branch.as_str()), ("regression", "loop/regression"));
        let wt = PathBuf::from(&info.worktree);
        assert_eq!(wt, p.join("system/loop-worktrees/regression"));
        std::fs::write(wt.join("work.txt"), "run 1\n").unwrap();
        assert!(!p.join("work.txt").exists() && sh_git(&p, &["status", "--porcelain"]).trim().is_empty(), "a run never touches the main working tree");
        sh_git(&wt, &["add", "work.txt"]);
        sh_git(&wt, &["commit", "-q", "-m", "run 1"]);
        // Run 2 continues on the same branch and worktree: the commit is still there, the work item is the new one.
        let again = prepare_loop_in(&p, &p, "regression", None, "run 2", false).unwrap();
        assert_eq!((again.worktree.as_str(), again.branch.as_str(), again.base_commit.as_str()), (info.worktree.as_str(), "loop/regression", info.base_commit.as_str()));
        assert!(wt.join("work.txt").exists());
        assert_eq!(std::fs::read_to_string(wt.join(TASK_REL)).unwrap(), "run 2");
        assert_eq!(resolve_in(&p, "regression").unwrap().branch, "loop/regression");
        // The branch is merged into the base: the next run starts a fresh branch from it and the old worktree is gone.
        sh_git(&p, &["merge", "-q", "--no-edit", "loop/regression"]);
        let tip = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
        let fresh = prepare_loop_in(&p, &p, "regression", None, "run 3", false).unwrap();
        assert_eq!(fresh.base_commit, tip, "cut from the base, which now holds run 1");
        assert_eq!(sh_git(&p, &["rev-list", "--count", &format!("{tip}..loop/regression")]).trim(), "0");
        assert!(sh_git(&p, &["branch", "--list", &main]).contains(&main));
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn a_merged_branch_with_uncommitted_work_is_reused_not_deleted() {
        let p = project_repo("loop-dirty");
        let info = prepare_loop_in(&p, &p, "test", None, "t", false).unwrap();
        let wt = PathBuf::from(&info.worktree);
        std::fs::write(wt.join("half.txt"), "unsaved\n").unwrap();
        // Tip == base, so git calls the branch merged; the dirty worktree must survive.
        let again = prepare_loop_in(&p, &p, "test", None, "t2", false).unwrap();
        assert!(Path::new(&again.worktree).join("half.txt").exists());
        // The provider's "merged" (fresh) never drops unpushed commits either.
        sh_git(&wt, &["add", "half.txt"]);
        sh_git(&wt, &["commit", "-q", "-m", "x"]);
        let kept = prepare_loop_in(&p, &p, "test", None, "t3", true).unwrap();
        assert!(Path::new(&kept.worktree).join("half.txt").exists(), "an unpushed commit is kept");
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn an_empty_branch_is_removed_but_one_with_commits_stays() {
        let p = project_repo("loop-empty");
        let info = prepare_loop_in(&p, &p, "doc", None, "t", false).unwrap();
        let wt = PathBuf::from(&info.worktree);
        std::fs::write(wt.join("x.txt"), "x\n").unwrap();
        sh_git(&wt, &["add", "x.txt"]);
        sh_git(&wt, &["commit", "-q", "-m", "x"]);
        assert!(!remove_if_empty_in(&info).unwrap());
        assert!(wt.exists() && sh_git(&p, &["branch", "--list", "loop/doc"]).contains("loop/doc"));
        let empty = prepare_loop_in(&p, &p, "plan", None, "t", false).unwrap();
        assert!(remove_if_empty_in(&empty).unwrap());
        assert!(!Path::new(&empty.worktree).exists());
        assert_eq!(sh_git(&p, &["branch", "--list", "loop/plan"]).trim(), "");
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn the_base_is_stored_with_the_branch_and_an_unknown_base_never_means_empty() {
        let p = project_repo("loop-base");
        let head = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
        let info = prepare_loop_in(&p, &p, "plan", None, "t", false).unwrap();
        assert_eq!(sh_git(&p, &["rev-parse", "refs/llmide/base/plan"]).trim(), head, "written when the branch is created");
        let wt = PathBuf::from(&info.worktree);
        std::fs::write(wt.join("x.txt"), "x\n").unwrap();
        sh_git(&wt, &["add", "x.txt"]);
        sh_git(&wt, &["commit", "-q", "-m", "x"]);
        sh_git(&p, &["reflog", "expire", "--expire=now", "--all"]);
        assert_eq!(resolve_in(&p, "plan").unwrap().base_commit, head, "a dropped reflog does not move the base");
        sh_git(&p, &["update-ref", "-d", "refs/llmide/base/plan"]);
        assert_eq!(resolve_in(&p, "plan").unwrap().base_commit, head, "without the ref it falls back to the merge-base");
        // A base that cannot be named keeps the branch.
        let unknown = RunInfo { base_commit: String::new(), ..resolve_in(&p, "plan").unwrap() };
        assert!(!remove_if_empty_in(&unknown).unwrap());
        assert!(wt.exists() && sh_git(&p, &["branch", "--list", "loop/plan"]).contains("loop/plan"));
        // Removing the run removes its base ref too.
        let empty = prepare_loop_in(&p, &p, "doc", None, "t", false).unwrap();
        assert!(remove_if_empty_in(&empty).unwrap());
        assert!(git(&p, &["rev-parse", "--verify", "--quiet", "refs/llmide/base/doc"]).is_err());
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn copy_in_trusts_the_main_tree_unless_the_last_copy_back_never_happened() {
        let p = project_repo("state-authority");
        std::fs::create_dir_all(p.join("system/loop")).unwrap();
        std::fs::write(p.join("system/loop/a.json"), "main v1\n").unwrap();
        std::fs::write(p.join("system/loop/gone.json"), "main only\n").unwrap();
        let info = prepare_loop_in(&p, &p, "test", None, "t", false).unwrap();
        let wt = PathBuf::from(&info.worktree);
        sync_state_in(&info, true).unwrap();
        std::fs::write(wt.join("system/loop/a.json"), "worktree v2\n").unwrap();
        sync_state_in(&info, false).unwrap();
        assert_eq!(std::fs::read_to_string(p.join("system/loop/a.json")).unwrap(), "worktree v2\n", "copied back");
        // The user edits the main tree between runs; the worktree file is stamped NEWER (as git stamps checked-out files).
        std::fs::write(p.join("system/loop/a.json"), "user edit\n").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        std::fs::write(wt.join("system/loop/a.json"), "stale but newer\n").unwrap();
        sync_state_in(&info, true).unwrap();
        assert_eq!(std::fs::read_to_string(wt.join("system/loop/a.json")).unwrap(), "user edit\n", "the main tree is the authority, mtimes mean nothing");
        // Deleted in the worktree, then copied back: it stays gone.
        std::fs::remove_file(wt.join("system/loop/gone.json")).unwrap();
        sync_state_in(&info, false).unwrap();
        assert!(!p.join("system/loop/gone.json").exists());
        sync_state_in(&info, true).unwrap();
        assert!(!wt.join("system/loop/gone.json").exists(), "and it stays gone");
        // The run never copied back (crash): its worktree state is copied back FIRST at the next start, not overwritten.
        std::fs::write(wt.join("system/loop/a.json"), "unsaved work\n").unwrap();
        sync_state_in(&info, true).unwrap();
        assert_eq!(std::fs::read_to_string(p.join("system/loop/a.json")).unwrap(), "unsaved work\n", "the unsaved state reached the main tree");
        assert_eq!(std::fs::read_to_string(wt.join("system/loop/a.json")).unwrap(), "unsaved work\n");
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn a_state_file_git_tracks_in_the_main_tree_is_never_overwritten_by_a_run() {
        let p = project_repo("state-tracked");
        std::fs::create_dir_all(p.join("llm-doc/loop/test")).unwrap();
        std::fs::write(p.join("llm-doc/loop/test/TEST-MAP.md"), "committed\n").unwrap();
        sh_git(&p, &["add", "-f", "llm-doc/loop/test/TEST-MAP.md"]);
        sh_git(&p, &["commit", "-q", "-m", "track the map"]);
        // The user edits the tracked file and has not committed it.
        std::fs::write(p.join("llm-doc/loop/test/TEST-MAP.md"), "user edit, uncommitted\n").unwrap();
        std::fs::write(p.join("llm-doc/loop/test/UNTRACKED.md"), "u1\n").unwrap();
        let info = prepare_loop_in(&p, &p, "test", None, "t", false).unwrap();
        let wt = PathBuf::from(&info.worktree);
        sync_state_in(&info, true).unwrap();
        // The run rewrites both files in the worktree; the tracked one is the stale committed content plus its changes.
        std::fs::write(wt.join("llm-doc/loop/test/TEST-MAP.md"), "run output\n").unwrap();
        std::fs::write(wt.join("llm-doc/loop/test/UNTRACKED.md"), "u2\n").unwrap();
        std::fs::remove_file(wt.join("llm-doc/loop/test/UNTRACKED.md")).unwrap();
        std::fs::write(wt.join("llm-doc/loop/test/NEW.md"), "new\n").unwrap();
        sync_state_in(&info, false).unwrap();
        assert_eq!(std::fs::read_to_string(p.join("llm-doc/loop/test/TEST-MAP.md")).unwrap(), "user edit, uncommitted\n", "the uncommitted edit survives a full run");
        assert!(p.join("llm-doc/loop/test/NEW.md").exists(), "untracked state still goes back");
        assert!(!p.join("llm-doc/loop/test/UNTRACKED.md").exists());
        // A tracked file deleted in the worktree is not deleted from the main tree either.
        std::fs::remove_file(wt.join("llm-doc/loop/test/TEST-MAP.md")).unwrap();
        sync_state_in(&info, true).unwrap();
        std::fs::remove_file(wt.join("llm-doc/loop/test/TEST-MAP.md")).ok();
        sync_state_in(&info, false).unwrap();
        assert!(p.join("llm-doc/loop/test/TEST-MAP.md").exists());
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn a_restart_after_a_provider_merge_never_drops_unpushed_commits_even_without_a_worktree() {
        let p = project_repo("fresh-unpushed");
        let info = prepare_loop_in(&p, &p, "doc", None, "t", false).unwrap();
        let wt = PathBuf::from(&info.worktree);
        std::fs::write(wt.join("x.txt"), "x\n").unwrap();
        sh_git(&wt, &["add", "x.txt"]);
        sh_git(&wt, &["commit", "-q", "-m", "never pushed"]);
        sh_git(&p, &["worktree", "remove", "--force", wt.to_str().unwrap()]);
        let err = prepare_loop_in(&p, &p, "doc", None, "t", true).unwrap_err();
        assert!(err.contains("never pushed"), "{err}");
        assert!(sh_git(&p, &["branch", "--list", "loop/doc"]).contains("loop/doc"), "the branch is kept");
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn remove_deletes_the_branch_the_worktree_is_on_and_nothing_else() {
        let p = project_repo("remove-real");
        let info = prepare_loop_in(&p, &p, "x", None, "t", false).unwrap();
        sh_git(&p, &["branch", "factory/x"]); // an unrelated branch with the fallback name
        sh_git(&PathBuf::from(&info.worktree), &["checkout", "-q", "--detach"]);
        remove_in(&resolve_in(&p, "x").unwrap()).unwrap();
        assert!(sh_git(&p, &["branch", "--list", "factory/x"]).contains("factory/x"), "the lookalike branch survives");
        assert!(sh_git(&p, &["branch", "--list", "loop/x"]).contains("loop/x"), "a detached worktree names no branch to delete");
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn saved_state_goes_in_and_back_and_never_enters_the_diff() {
        let p = project_repo("state");
        std::fs::create_dir_all(p.join("system/loop")).unwrap();
        std::fs::create_dir_all(p.join("llm-doc/loop/test")).unwrap();
        std::fs::write(p.join("system/loop/ledger.json"), "main\n").unwrap();
        std::fs::write(p.join("llm-doc/loop/test/TEST-MAP.md"), "map\n").unwrap();
        let info = prepare_loop_in(&p, &p, "test", None, "t", false).unwrap();
        let wt = PathBuf::from(&info.worktree);
        assert_eq!(sync_state_in(&info, true).unwrap(), 2);
        assert_eq!(std::fs::read_to_string(wt.join("system/loop/ledger.json")).unwrap(), "main\n");
        std::fs::write(wt.join("system/loop/ledger.json"), "worktree\n").unwrap();
        std::fs::write(wt.join("llm-doc/loop/test/NEW.md"), "new\n").unwrap();
        assert!(diff_in(&info).unwrap().files.is_empty(), "state is never part of the diff");
        sync_state_in(&info, false).unwrap();
        assert_eq!(std::fs::read_to_string(p.join("system/loop/ledger.json")).unwrap(), "worktree\n");
        assert!(p.join("llm-doc/loop/test/NEW.md").exists());
        // Only those folders move.
        std::fs::write(wt.join("other.txt"), "o\n").unwrap();
        sync_state_in(&info, false).unwrap();
        assert!(!p.join("other.txt").exists());
        // A link inside the state folder is skipped; a link AS the folder is refused.
        let outside = temp("state-outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret"), "s\n").unwrap();
        std::os::unix::fs::symlink(outside.join("secret"), wt.join("system/loop/link")).unwrap();
        sync_state_in(&info, false).unwrap();
        assert!(!p.join("system/loop/link").exists());
        std::fs::remove_dir_all(wt.join("system/loop")).unwrap();
        std::os::unix::fs::symlink(&outside, wt.join("system/loop")).unwrap();
        assert!(sync_state_in(&info, false).is_err());
        std::fs::remove_file(p.join("system/loop/ledger.json")).unwrap();
        std::fs::remove_file(wt.join("system/loop")).unwrap();
        std::fs::create_dir_all(wt.join("system")).unwrap();
        std::os::unix::fs::symlink(&outside, wt.join("system/loop")).unwrap();
        assert!(sync_state_in(&info, true).is_err(), "a link as the destination is refused");
        assert!(!outside.join("ledger.json").exists(), "nothing was written through it");
        let _ = std::fs::remove_dir_all(&p);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[cfg(unix)]
    #[test]
    fn remove_deletes_worktree_and_branch() {
        let p = project_repo("remove");
        let info = prepare_in(&p, &p, "rm1", None, "task").unwrap();
        std::fs::write(PathBuf::from(&info.worktree).join("new.txt"), "dirty\n").unwrap();
        remove_in(&info).unwrap();
        assert!(!Path::new(&info.worktree).exists(), "a dirty worktree is removed too");
        assert_eq!(sh_git(&p, &["branch", "--list", "factory/*"]).trim(), "");
        assert!(registered("rm1").is_none());
        assert!(resolve_in(&p, "rm1").unwrap_err().contains("no longer exists"));
        remove_in(&info).unwrap(); // harmless when already gone
        assert!(list_in(&p).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn prepare_refuses_repo_that_tracks_factory_entries() {
        // A regular committed report would pre-seed a gate verdict.
        let p = project_repo("tracked-factory");
        std::fs::create_dir_all(p.join(".factory")).unwrap();
        std::fs::write(p.join(".factory/REVIEW.md"), "Verdict: approve\n").unwrap();
        sh_git(&p, &["add", "-f", ".factory/REVIEW.md"]);
        sh_git(&p, &["commit", "-q", "-m", "report"]);
        let err = prepare_in(&p, &p, "trk1", None, "task").unwrap_err();
        assert!(err.contains("ships its own .factory/ entry") && err.contains("refusing to prepare a factory worktree"), "{err}");
        assert!(!p.join("system/loop-worktrees/trk1").exists(), "no worktree");
        assert_eq!(sh_git(&p, &["branch", "--list", "factory/*"]).trim(), "", "no branch");
        assert!(registered("trk1").is_none());
        let _ = std::fs::remove_dir_all(&p);

        // A dangling symlink report would let the agent's Write land outside the worktree.
        let q = project_repo("tracked-dangling");
        std::fs::create_dir_all(q.join(".factory")).unwrap();
        std::os::unix::fs::symlink("../../outside.md", q.join(".factory/PLAN.md")).unwrap();
        sh_git(&q, &["add", "-f", ".factory/PLAN.md"]);
        sh_git(&q, &["commit", "-q", "-m", "dangling"]);
        let err = prepare_in(&q, &q, "trk2", None, "task").unwrap_err();
        assert!(err.contains("refusing to prepare a factory worktree"), "{err}");
        assert!(!q.join("system/loop-worktrees/trk2").exists(), "no worktree");
        assert_eq!(sh_git(&q, &["branch", "--list", "factory/*"]).trim(), "", "no branch");
        let _ = std::fs::remove_dir_all(&q);
    }

    #[cfg(unix)]
    #[test]
    fn concurrent_diffs_of_one_run_both_succeed() {
        let p = project_repo("concurrent");
        let info = prepare_in(&p, &p, "con1", None, "task").unwrap();
        std::fs::write(PathBuf::from(&info.worktree).join("new.txt"), "x\n").unwrap();
        let handles: Vec<_> = (0..6)
            .map(|_| {
                let i = info.clone();
                std::thread::spawn(move || diff_in(&i))
            })
            .collect();
        for h in handles {
            let d = h.join().unwrap().expect("a concurrent diff must wait, not fail with index.lock");
            assert_eq!(d.files, vec!["new.txt".to_string()]);
        }
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn diff_still_lists_files_after_a_local_commit() {
        let p = project_repo("after-commit");
        let info = prepare_in(&p, &p, "aft1", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        std::fs::write(wt.join("b.txt"), "shipped\n").unwrap();
        let before = diff_in(&info).unwrap();
        sh_git(&wt, &["add", "b.txt"]);
        sh_git(&wt, &["commit", "-q", "-m", "ship"]);
        let after = diff_in(&info).unwrap();
        assert_eq!(after.files, vec!["b.txt".to_string()], "the diff is against the base, so Ship stays reachable");
        assert!(after.text.contains("+shipped"));
        assert_eq!(after.patch_id, before.patch_id);
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn prepare_refuses_case_variant_factory_but_not_lookalikes() {
        let p = project_repo("icase-factory");
        std::fs::create_dir_all(p.join(".FACTORY")).unwrap();
        std::fs::write(p.join(".FACTORY/REVIEW.md"), "Verdict: approve\n").unwrap();
        sh_git(&p, &["add", "-f", ".FACTORY/REVIEW.md"]);
        sh_git(&p, &["commit", "-q", "-m", "case variant"]);
        let err = prepare_in(&p, &p, "icase1", None, "task").unwrap_err();
        assert!(err.contains("refusing to prepare a factory worktree"), "{err}");
        assert!(!p.join("system/loop-worktrees/icase1").exists(), "no worktree");
        assert_eq!(sh_git(&p, &["branch", "--list", "factory/*"]).trim(), "", "no branch");
        let _ = std::fs::remove_dir_all(&p);

        let q = project_repo("lookalike-factory");
        std::fs::write(q.join(".factoryx"), "unrelated\n").unwrap();
        sh_git(&q, &["add", "-f", ".factoryx"]);
        sh_git(&q, &["commit", "-q", "-m", "lookalike"]);
        let info = prepare_in(&q, &q, "look1", None, "task").unwrap();
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&q);
    }

    #[cfg(unix)]
    #[test]
    fn write_task_file_refuses_any_preexisting_factory_entry() {
        let wt = temp("preexisting");
        std::fs::create_dir_all(wt.join(".factory")).unwrap();
        let err = write_task_file(&wt, "task").unwrap_err();
        assert!(err.contains("ships its own .factory/ entry"), "{err}");
        assert!(!wt.join(TASK_REL).exists());
        let _ = std::fs::remove_dir_all(&wt);
        std::fs::create_dir_all(&wt).unwrap();
        write_task_file(&wt, "task").unwrap();
        assert_eq!(std::fs::read_to_string(wt.join(TASK_REL)).unwrap(), "task");
        let _ = std::fs::remove_dir_all(&wt);
    }

    /// A repository that ignores `system/` and `.factory/` (this repository ignores `system/`): staging must still work.
    #[test]
    fn staging_works_in_a_repository_that_ignores_the_excluded_folders() {
        let p = project_repo("ignored-state");
        std::fs::write(p.join(".gitignore"), "system/\n.factory/\n").unwrap();
        sh_git(&p, &["add", ".gitignore"]);
        sh_git(&p, &["commit", "-q", "-m", "ignore"]);
        for dir in ["system/loop/test", ".factory", "llm-doc/loop/test"] {
            std::fs::create_dir_all(p.join(dir)).unwrap();
            std::fs::write(p.join(dir).join("x.md"), "x").unwrap();
        }
        std::fs::write(p.join("new.txt"), "n").unwrap();
        assert!(git_owned(&p, &staged_add_args()).is_err(), "git refuses the plain arguments here");
        git_owned(&p, &staged_add_args_for(&p)).unwrap();
        assert_eq!(sh_git(&p, &["diff", "--cached", "--name-only"]).trim(), "new.txt", "only the real change is staged");
        let _ = std::fs::remove_dir_all(&p);
    }

    #[test]
    fn staged_patch_arguments_match_the_shared_fixture() {
        let fx: serde_json::Value = serde_json::from_str(include_str!("../../../schema/factory/staged-patch.json")).unwrap();
        let list = |key: &str| -> Vec<String> {
            fx[key].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect()
        };
        assert_eq!(staged_add_args(), list("add"));
        let want: Vec<String> = list("diff").into_iter().map(|a| if a == "{base}" { "BASE".to_string() } else { a }).collect();
        assert_eq!(staged_diff_args(true, "BASE"), want);
        let no_binary: Vec<String> = want.into_iter().filter(|a| a != "--binary").collect();
        assert_eq!(staged_diff_args(false, "BASE"), no_binary);
    }

    #[cfg(unix)]
    #[test]
    fn clear_factory_output_removes_only_a_factory_report() {
        let p = project_repo("clear-output");
        let info = prepare_in(&p, &p, "clr1", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        std::fs::write(wt.join(".factory/REVIEW.md"), "Verdict: approve\n").unwrap();
        clear_factory_output_in(&wt, ".factory/REVIEW.md").unwrap();
        assert!(!wt.join(".factory/REVIEW.md").exists());
        clear_factory_output_in(&wt, ".factory/REVIEW.md").unwrap(); // already gone: harmless
        for bad in [".factory", ".factory/", "/.factory/x", "src/a.txt", ".FACTORY/x", ".factory/../a.txt", ".factory/a/../../a.txt"] {
            assert!(clear_factory_output_in(&wt, bad).is_err(), "{bad}");
        }
        std::fs::create_dir_all(wt.join(".factory/sub")).unwrap();
        assert!(clear_factory_output_in(&wt, ".factory/sub").unwrap_err().contains("folder"));
        // A symlink report is removed itself, never its target.
        let outside = temp("clear-output-outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("keep.md"), "keep\n").unwrap();
        std::os::unix::fs::symlink(outside.join("keep.md"), wt.join(".factory/PLAN.md")).unwrap();
        clear_factory_output_in(&wt, ".factory/PLAN.md").unwrap();
        assert!(!wt.join(".factory/PLAN.md").exists());
        assert_eq!(std::fs::read_to_string(outside.join("keep.md")).unwrap(), "keep\n");
        // A .factory that is itself a link is refused, so nothing outside is deleted.
        let linked = temp("clear-output-linked");
        std::fs::create_dir_all(linked.join(".factory")).unwrap();
        std::fs::write(linked.join(".factory/REVIEW.md"), "x\n").unwrap();
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
        let _ = std::fs::remove_dir_all(&outside);
        let _ = std::fs::remove_dir_all(&linked);
    }

    #[cfg(unix)]
    #[test]
    fn clear_factory_output_with_run_id_touches_only_that_worktree() {
        let p = project_repo("clear-run");
        let info = prepare_in(&p, &p, "clr2", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        std::fs::create_dir_all(p.join(".factory")).unwrap();
        std::fs::write(p.join(".factory/REVIEW.md"), "main tree\n").unwrap();
        std::fs::write(wt.join(".factory/REVIEW.md"), "worktree\n").unwrap();
        clear_factory_output_for(Some("clr2"), ".factory/REVIEW.md").unwrap();
        assert!(!wt.join(".factory/REVIEW.md").exists());
        assert_eq!(std::fs::read_to_string(p.join(".factory/REVIEW.md")).unwrap(), "main tree\n");
        assert!(clear_factory_output_for(Some("clr2"), ".factory/../../x").is_err());
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn diff_never_shows_a_case_variant_factory_path() {
        let p = project_repo("icase-diff");
        let info = prepare_in(&p, &p, "icd1", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        std::fs::create_dir_all(wt.join(".FACTORY")).unwrap();
        std::fs::write(wt.join(".FACTORY/REVIEW.md"), "Verdict: approve\n").unwrap();
        std::fs::create_dir_all(wt.join("pkg/.factory")).unwrap();
        std::fs::write(wt.join("pkg/.factory/PLAN.md"), "Verdict: approve\n").unwrap();
        std::fs::create_dir_all(wt.join("deep/.FACTORY")).unwrap();
        std::fs::write(wt.join("deep/.FACTORY/READINESS.md"), "Verdict: ready\n").unwrap();
        std::fs::write(wt.join("real.txt"), "x\n").unwrap();
        let d = diff_in(&info).unwrap();
        assert_eq!(d.files, vec!["real.txt".to_string()], "nested .factory/ paths are excluded at any depth: {:?}", d.files);
        assert!(!d.text.to_lowercase().contains(".factory"), "{}", d.text);
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn checkpoint_and_restore_return_the_worktree_to_the_checkpoint() {
        let p = project_repo("checkpoint");
        let info = prepare_in(&p, &p, "ck1", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        std::fs::write(wt.join("a.txt"), "edited\n").unwrap();
        std::fs::create_dir_all(wt.join("made")).unwrap();
        std::fs::write(wt.join("made/new.txt"), "new\n").unwrap();
        let tree = checkpoint_in(&info).unwrap();
        assert!(valid_tree(&tree).is_ok() && tree.len() == 40, "{tree}");
        let listed = sh_git(&p, &["ls-tree", "-r", "--name-only", &tree]);
        assert!(listed.contains("made/new.txt") && !listed.contains(".factory"), "{listed}");
        let at_checkpoint = diff_in(&info).unwrap();
        // Later batch: edit, create, delete (tracked and untracked).
        std::fs::write(wt.join("a.txt"), "later\n").unwrap();
        std::fs::remove_file(wt.join("made/new.txt")).unwrap();
        std::fs::create_dir_all(wt.join("later")).unwrap();
        std::fs::write(wt.join("later/x.txt"), "x\n").unwrap();
        std::fs::write(wt.join("after.txt"), "after\n").unwrap();
        std::fs::create_dir_all(wt.join(".factory")).unwrap();
        std::fs::write(wt.join(".factory/x"), "report\n").unwrap();
        std::fs::create_dir_all(wt.join("system/loop")).unwrap();
        std::fs::write(wt.join("system/loop/ledger.json"), "{}\n").unwrap();
        restore_in(&info, &tree).unwrap();
        assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "edited\n", "edited content is back");
        assert_eq!(std::fs::read_to_string(wt.join("made/new.txt")).unwrap(), "new\n", "a file deleted after the checkpoint is back");
        assert!(!wt.join("later").exists(), "a folder created after the checkpoint is gone");
        assert!(!wt.join("after.txt").exists(), "a file created after the checkpoint is gone");
        assert_eq!(std::fs::read_to_string(wt.join(".factory/x")).unwrap(), "report\n", ".factory is untouched");
        assert_eq!(std::fs::read_to_string(wt.join("system/loop/ledger.json")).unwrap(), "{}\n", "loop data is untouched");
        assert_eq!(checkpoint_in(&info).unwrap(), tree, "the restored tree is the checkpoint");
        assert_eq!(diff_in(&info).unwrap(), at_checkpoint, "the diff is the one taken at the checkpoint");
        assert!(restore_in(&info, "not-a-tree").is_err(), "a non-tree id is refused");
        assert_eq!(sh_git(&p, &["status", "--porcelain"]).trim(), "", "the main tree is untouched");
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn restore_refuses_a_commit_or_an_unknown_id_and_changes_nothing() {
        let p = project_repo("restore-refuse");
        let info = prepare_in(&p, &p, "rr1", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        std::fs::write(wt.join("a.txt"), "edited\n").unwrap();
        // A commit id names a different object than its tree, so it is not a checkpoint.
        let commit = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
        assert_eq!(restore_in(&info, &commit).unwrap_err(), "unknown checkpoint", "a commit id is refused");
        let missing = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(restore_in(&info, missing).unwrap_err(), "unknown checkpoint", "an unknown id is refused");
        assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "edited\n", "the worktree is unchanged");
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn diff_and_status_leave_out_the_loop_machine_data() {
        let p = project_repo("loop-data");
        let info = prepare_in(&p, &p, "ld1", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        for (dir, file) in [("system/loop", "TEST-MAP.json"), ("llm-doc/loop/test", "TEST-MAP.md"), ("llm-doc/loop/refactor", "REFACTOR.md"), ("system/loopback", "keep.txt")] {
            std::fs::create_dir_all(wt.join(dir)).unwrap();
            std::fs::write(wt.join(dir).join(file), "x\n").unwrap();
        }
        let d = diff_in(&info).unwrap();
        assert_eq!(d.files, vec!["llm-doc/loop/refactor/REFACTOR.md".to_string(), "system/loopback/keep.txt".to_string()], "{:?}", d.files);
        assert!(!d.text.contains("TEST-MAP"), "{}", d.text);
        assert_eq!(status_in(&info).unwrap().changed_files, 2, "status counts the same paths");
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn changes_since_base_count_committed_work_and_skip_loop_files() {
        let p = project_repo("sincebase");
        let info = prepare_in(&p, &p, "sb1", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        // Only the run's own files (the work item) exist: not a change.
        assert!(changed_since_base_in(&info).unwrap().is_empty());
        // Ship committed the run's work; the status is clean, but the run did change code.
        std::fs::write(wt.join("feature.txt"), "x\n").unwrap();
        sh_git(&wt, &["add", "feature.txt"]);
        sh_git(&wt, &["commit", "-q", "-m", "run work"]);
        assert!(crate::loop_runner::changed_paths_in(&wt).unwrap().iter().all(|p| p.starts_with(".factory")), "status is clean of project code");
        assert_eq!(changed_since_base_in(&info).unwrap(), vec!["feature.txt".to_string()]);
        // An uncommitted edit on top counts too.
        std::fs::write(wt.join("a.txt"), "edited\n").unwrap();
        assert_eq!(changed_since_base_in(&info).unwrap(), vec!["a.txt".to_string(), "feature.txt".to_string()]);
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }

    #[cfg(unix)]
    #[test]
    fn changes_since_base_ignore_committed_loop_files_and_never_say_clean_without_a_base() {
        let p = project_repo("sincebase2");
        let info = prepare_in(&p, &p, "sb2", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        std::fs::create_dir_all(wt.join("system/loop")).unwrap();
        std::fs::write(wt.join("system/loop/state.json"), "{}").unwrap();
        sh_git(&wt, &["add", "-f", "system/loop/state.json"]);
        sh_git(&wt, &["commit", "-q", "-m", "only loop files"]);
        assert!(changed_since_base_in(&info).unwrap().is_empty(), "only excluded paths changed");
        // No usable base: unknown, not "unchanged" ...
        let lost = RunInfo { base_commit: String::new(), ..info.clone() };
        assert!(changed_since_base_in(&lost).is_err());
        let gone = RunInfo { base_commit: "0123456789abcdef0123456789abcdef01234567".into(), ..info.clone() };
        assert!(changed_since_base_in(&gone).is_err());
        // ... unless uncommitted work already proves a change.
        std::fs::write(wt.join("a.txt"), "edited\n").unwrap();
        assert_eq!(changed_since_base_in(&lost).unwrap(), vec!["a.txt".to_string()]);
        remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&p);
    }
}
