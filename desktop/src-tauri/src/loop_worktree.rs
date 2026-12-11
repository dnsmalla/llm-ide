//! Factory Loop worktrees, host side: the in-memory run registry, the persisted run-id -> project index, and the Tauri
//! commands. The git work (cut, diff, status, checkpoint, remove, state copy) is `workspace-core`'s `loops::worktree*`,
//! shared with the SSH helper, so a run behaves the same on either side.
//!
//! The webview names a run id only, never a path. The host keeps an in-memory registry (run id -> RunInfo) so a run
//! keeps its own project after the user switches project; after a restart `resolve` rebuilds the entry from disk.
//! Every lookup re-checks ownership with git (`resolve_in` in core), so neither the registry nor a planted `.git` file
//! can point a run at another repository.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde_json::json;

use crate::loop_backend::{self, LoopError};

use llmide_workspace_core::loops::worktree as wt_core;
#[cfg(test)]
use llmide_workspace_core::loops::worktree::TASK_REL;
pub(crate) use llmide_workspace_core::loops::worktree::{resolve_in, valid_run_id, RunInfo};
pub(crate) use llmide_workspace_core::loops::worktree_git::{
    checkpoint_in, clear_factory_output_in, diff_in, diff_since_in, repo_branch_in, restore_in, status_in,
    WorktreeDiff, WorktreeStatus,
};
pub(crate) use llmide_workspace_core::loops::worktree_state::sync_state_in;

/// The runs this app has resolved or prepared, by run id. Only this computer's runs live here: an SSH run is resolved
/// by the server's helper and never recorded in this registry.
static RUNS: Mutex<BTreeMap<String, RunInfo>> = Mutex::new(BTreeMap::new());

fn runs() -> MutexGuard<'static, BTreeMap<String, RunInfo>> {
    RUNS.lock().unwrap_or_else(|p| p.into_inner())
}

fn register(info: RunInfo) {
    remember_project(&info.run_id, &info.project);
    runs().insert(info.run_id.clone(), info);
}

const INDEX_FILE: &str = "loop-run-projects.json";

const INDEX_MAX_BYTES: usize = 1024 * 1024;

/// Entries kept; the oldest ids (they start with a timestamp) are dropped first.
const INDEX_MAX_ENTRIES: usize = 2000;

static INDEX_LOCK: Mutex<()> = Mutex::new(());

/// The persisted index: run id -> the project folder the run belongs to. The file is read by older builds too, so its
/// shape stays a plain map of project paths.
type Index = BTreeMap<String, String>;

/// Tests never touch the real app data folder.
fn index_dir() -> Option<PathBuf> {
    if cfg!(test) { None } else { crate::fsutil::desktop_data_dir().ok() }
}

fn read_index_in(dir: &Path) -> Index {
    std::fs::read(dir.join(INDEX_FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn update_index_in(dir: &Path, change: impl FnOnce(&mut Index)) {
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

/// The run, from the registry (whatever project is active now), else from the project the persisted index names,
/// else from the active project's worktrees folder.
pub fn resolve(run_id: &str) -> Result<RunInfo, String> {
    resolve_via(run_id, index_dir().as_deref(), crate::project::active_root)
}

fn resolve_via(run_id: &str, dir: Option<&Path>, active: impl FnOnce() -> Option<PathBuf>) -> Result<RunInfo, String> {
    if !valid_run_id(run_id) {
        return Err("invalid run id".into());
    }
    // Cloned out so the registry lock is released before any git call or re-registration below.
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

/// Re-validates a registry entry against git. The repo and worktree must still be what the entry says.
fn check(info: &RunInfo) -> Result<RunInfo, String> {
    let fresh = resolve_in(Path::new(&info.project), &info.run_id)?;
    if fresh.repo != info.repo || fresh.worktree != info.worktree {
        return Err("that worktree does not belong to the run's repo".into());
    }
    Ok(RunInfo { base_commit: info.base_commit.clone(), ..fresh })
}

/// `loop_clear_factory_output` without Tauri: the legacy work root, or the run's worktree when `run_id` is given.
pub(crate) fn clear_factory_output_for(run_id: Option<&str>, rel: &str) -> Result<(), String> {
    let (_, work) = crate::loop_runner::root_for(run_id)?;
    clear_factory_output_in(&work, rel)
}

#[tauri::command]
pub async fn loop_clear_factory_output(path: String, run_id: Option<String>) -> Result<(), LoopError> {
    let (local_path, local_run) = (path.clone(), run_id.clone());
    loop_backend::switch(
        move || clear_factory_output_for(local_run.as_deref(), &local_path),
        move |remote, connector| {
            loop_backend::remote_short(remote, connector, "loop_clear_factory_output", json!({"path": path, "runId": run_id}))
        },
    )
    .await
}

#[tauri::command]
pub async fn loop_worktree_status(run_id: String) -> Result<WorktreeStatus, LoopError> {
    let local_run = run_id.clone();
    loop_backend::switch(
        move || status_in(&resolve(&local_run)?),
        move |remote, connector| loop_backend::remote_short(remote, connector, "loop_worktree_status", json!({"runId": run_id})),
    )
    .await
}

#[tauri::command]
pub async fn loop_worktree_checkpoint(run_id: String) -> Result<String, LoopError> {
    let local_run = run_id.clone();
    loop_backend::switch(
        move || checkpoint_in(&resolve(&local_run)?),
        move |remote, connector| loop_backend::remote_short(remote, connector, "loop_worktree_checkpoint", json!({"runId": run_id})),
    )
    .await
}

#[tauri::command]
pub async fn loop_worktree_restore(run_id: String, tree: String) -> Result<(), LoopError> {
    let (local_run, local_tree) = (run_id.clone(), tree.clone());
    loop_backend::switch(
        move || restore_in(&resolve(&local_run)?, &local_tree),
        move |remote, connector| {
            loop_backend::remote_short(remote, connector, "loop_worktree_restore", json!({"runId": run_id, "tree": tree}))
        },
    )
    .await
}

#[tauri::command]
pub async fn loop_repo_branch(run_id: String) -> Result<Option<String>, LoopError> {
    let local_run = run_id.clone();
    loop_backend::switch(
        move || Ok(repo_branch_in(&resolve(&local_run)?)),
        move |remote, connector| loop_backend::remote_short(remote, connector, "loop_repo_branch", json!({"runId": run_id})),
    )
    .await
}

fn active_project() -> Result<PathBuf, String> {
    let root = crate::project::active_root().ok_or_else(|| "open a project first".to_string())?;
    llmide_workspace_core::paths::checked_root(&root).map_err(|e| e.message)
}

/// `loop_worktree_prepare` on this computer: a Loop run cuts its branch in the named repo, or a Factory run cuts
/// `run_id`'s branch.
fn prepare_local(repo_rel: String, run_id: String, base: Option<String>, task: String, loop_slug: Option<String>, fresh: Option<bool>) -> Result<RunInfo, String> {
    let project = active_project()?;
    let info = llmide_workspace_core::loops::table::prepare_run(
        &project,
        &repo_rel,
        &run_id,
        base.as_deref(),
        &task,
        loop_slug.as_deref(),
        fresh == Some(true),
        &forget_removed,
    )
    .map_err(|e| e.message)?;
    register(info.clone());
    Ok(info)
}

#[tauri::command]
pub async fn loop_worktree_prepare(repo_rel: String, run_id: String, base: Option<String>, task: String, loop_slug: Option<String>, fresh: Option<bool>) -> Result<RunInfo, LoopError> {
    // A loop's run id is its slug, reused by every run of that loop: a Stop left from the last run must not stop this one.
    // Cleared before the local/remote switch, so an SSH run clears this computer's flag (the one the host checks) too.
    crate::loop_runner::clear_cancel(&run_id);
    let args = json!({"repoRel": repo_rel, "runId": run_id, "base": base, "task": task, "loopSlug": loop_slug, "fresh": fresh});
    loop_backend::switch(
        move || prepare_local(repo_rel, run_id, base, task, loop_slug, fresh),
        move |remote, connector| loop_backend::remote_short(remote, connector, "loop_worktree_prepare", args),
    )
    .await
}

/// `since` absent is the whole run diff; present is the diff against that checkpoint tree (one step's change).
#[tauri::command]
pub async fn loop_worktree_diff(run_id: String, since: Option<String>) -> Result<WorktreeDiff, LoopError> {
    let (local_run, local_since) = (run_id.clone(), since.clone());
    loop_backend::switch(
        move || {
            let info = resolve(&local_run)?;
            match local_since {
                Some(tree) => diff_since_in(&info, &tree),
                None => diff_in(&info),
            }
        },
        move |remote, connector| {
            loop_backend::remote_short(remote, connector, "loop_worktree_diff", json!({"runId": run_id, "since": since}))
        },
    )
    .await
}

#[tauri::command]
pub async fn loop_worktree_remove(run_id: String) -> Result<(), LoopError> {
    let local_run = run_id.clone();
    loop_backend::switch(
        move || remove_in(&resolve(&local_run)?),
        move |remote, connector| loop_backend::remote_short(remote, connector, "loop_worktree_remove", json!({"runId": run_id})),
    )
    .await
}

/// True when the worktree and branch were removed because the branch holds no commit beyond its base.
#[tauri::command]
pub async fn loop_worktree_remove_if_empty(run_id: String) -> Result<bool, LoopError> {
    let local_run = run_id.clone();
    loop_backend::switch(
        move || remove_if_empty_in(&resolve(&local_run)?),
        move |remote, connector| loop_backend::remote_short(remote, connector, "loop_worktree_remove_if_empty", json!({"runId": run_id})),
    )
    .await
}

/// `direction`: "in" copies the Loop's saved state into the worktree, "out" copies it back to the main tree.
#[tauri::command]
pub async fn loop_worktree_state_sync(run_id: String, direction: String) -> Result<usize, LoopError> {
    let (local_run, local_direction) = (run_id.clone(), direction.clone());
    loop_backend::switch(
        move || {
            let to_worktree = match local_direction.as_str() {
                "in" => true,
                "out" => false,
                _ => return Err("direction must be in or out".into()),
            };
            sync_state_in(&resolve(&local_run)?, to_worktree)
        },
        move |remote, connector| {
            loop_backend::remote_short(remote, connector, "loop_worktree_state_sync", json!({"runId": run_id, "direction": direction}))
        },
    )
    .await
}

#[tauri::command]
pub async fn loop_worktree_list() -> Result<Vec<RunInfo>, LoopError> {
    loop_backend::switch(
        || list_in(&active_project()?),
        |remote, connector| loop_backend::remote_short(remote, connector, "loop_worktree_list", json!({})),
    )
    .await
}

/// Forgets a removed run on the host: its registry entry, its index entry, and the env cache's use of its worktree
/// folder (as registered and as it resolves). Core calls this only after a removal succeeded.
fn forget_removed(run_id: &str, worktrees: &[PathBuf]) {
    unregister(run_id);
    forget_project(run_id);
    for worktree in worktrees {
        crate::loop_env_cache::forget_env_use(worktree);
    }
}

/// Cuts a Factory run's branch and worktree, then registers it. Tests use it to make a run without the Tauri command.
#[cfg(test)]
pub(crate) fn prepare_in(project: &Path, repo: &Path, run_id: &str, base: Option<&str>, task: &str) -> Result<RunInfo, String> {
    let info = wt_core::prepare_in(project, repo, run_id, base, task, &forget_removed)?;
    register(info.clone());
    Ok(info)
}

/// Removes a run's worktree and branch and forgets it on the host.
pub(crate) fn remove_in(info: &RunInfo) -> Result<(), String> {
    wt_core::remove_in(info, &forget_removed)
}

/// Removes a run only when its branch holds no commit beyond its base, and forgets it on the host.
pub(crate) fn remove_if_empty_in(info: &RunInfo) -> Result<bool, String> {
    wt_core::remove_if_empty_in(info, &forget_removed)
}

/// Every run of the project that passes the ownership check, with the base commit the registry remembers (the
/// registry keeps the base a run was cut from even when git can no longer name it).
pub(crate) fn list_in(project: &Path) -> Result<Vec<RunInfo>, String> {
    Ok(wt_core::list_in(project)?
        .into_iter()
        .map(|fresh| match registered(&fresh.run_id) {
            Some(r) if r.worktree == fresh.worktree => RunInfo { base_commit: r.base_commit, ..fresh },
            _ => fresh,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn lossy(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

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

    #[test]
    fn local_index_is_a_plain_map_of_project_paths() {
        // The file keeps the shape older builds wrote, so an older app still reads it.
        let index: Index = BTreeMap::from([("r1".to_string(), "/proj".to_string())]);
        assert_eq!(serde_json::to_string(&index).unwrap(), r#"{"r1":"/proj"}"#);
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
}
