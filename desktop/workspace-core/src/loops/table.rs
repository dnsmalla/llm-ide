//! The Loop's short commands (worktree, changes, environment and spec reads) as one table, called by the desktop host
//! and the SSH helper with the argument objects the UI sends (camelCase keys, as Tauri maps them).
//!
//! Every path is resolved against the `root` the caller gives (the project) plus the run id through
//! `worktree::resolve_in`; the table never reads a host registry. A run-less call uses the project's legacy work root.
//! The long jobs (stage, fault verify, environment setup) are in `jobs`.
//!
//! Hooks: the only host callback a command needs is the one a removal reports through (the host forgets the run in its
//! registry). The table takes it as a `TableHooks` parameter in `run_with`, and `run` passes a no-op for the helper. A
//! return value would not do: `remove_in` and friends already take that callback and must call it at the moment the
//! worktree is gone, so the table just forwards it.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::commands::{arg, to_value};
use crate::fs::resolve_existing;
use crate::loops::changes::{changed_paths_in, revert_paths_in};
use crate::loops::env_cache::{forget_env_use, read_spec, ENV_CACHE_STAGE_ID, ENV_CACHE_STAGE_NAME};
use crate::loops::jobs::loop_failed;
use crate::loops::spec::{
    command_hash, fault_commands, fault_verify_command_in, loop_has_enabled_kind, loop_name, loop_shell_stages, resolve_stage, work_root,
    FaultSpec, StageSpec,
};
use crate::loops::worktree::{list_in, prepare_in, prepare_loop_in, remove_if_empty_in, remove_in, resolve_in, RunInfo};
use crate::loops::worktree_git::{
    changed_since_base_in, checkpoint_in, clear_factory_output_in, diff_in, diff_since_in, repo_branch_in, restore_in, status_in,
};
use crate::loops::worktree_state::sync_state_in;
use crate::paths::checked_root;
use crate::{err, R};

#[cfg(test)]
#[path = "table_tests.rs"]
mod tests;

/// The host's hook for the commands that remove a run. `on_removed` gets the run id and the worktree folders that went.
pub struct TableHooks<'a> {
    pub on_removed: &'a dyn Fn(&str, &[PathBuf]),
}

/// The short commands, one entry each. The names are the UI's, and the wrappers in the desktop host use the same.
const LOOP_COMMANDS: [&str; 16] = [
    "loop_work_root",
    "loop_changed_paths",
    "loop_revert_paths",
    "loop_clear_factory_output",
    "loop_environment_check",
    "loop_repo_branch",
    "loop_worktree_prepare",
    "loop_worktree_list",
    "loop_worktree_status",
    "loop_worktree_diff",
    "loop_worktree_checkpoint",
    "loop_worktree_restore",
    "loop_worktree_remove",
    "loop_worktree_remove_if_empty",
    "loop_worktree_state_sync",
    "loop_spec",
];

/// Whether `cmd` is one of the Loop's short commands handled here (the long jobs go through `jobs`).
pub fn is_loop_command(cmd: &str) -> bool {
    LOOP_COMMANDS.contains(&cmd)
}

/// Runs one short Loop command with the no-op removal hook (the helper has no run registry to forget a run in).
pub fn run(root: &Path, cmd: &str, args: &Value) -> R<Value> {
    run_with(root, cmd, args, &TableHooks { on_removed: &no_forget })
}

/// Runs one short Loop command. `hooks` lets the host forget a removed run from its registry.
pub fn run_with(root: &Path, cmd: &str, args: &Value, hooks: &TableHooks<'_>) -> R<Value> {
    match cmd {
        "loop_work_root" => {
            let project = checked_root(root)?;
            to_value(&work_root(&project).to_string_lossy().into_owned())
        }
        "loop_changed_paths" => changed_paths(root, args),
        "loop_revert_paths" => revert_paths(root, args),
        "loop_clear_factory_output" => {
            let (_, work) = scope(root, arg::<Option<String>>(args, "runId")?.as_deref())?;
            clear_factory_output_in(&work, &arg::<String>(args, "path")?).map_err(loop_failed)?;
            Ok(Value::Null)
        }
        "loop_environment_check" => environment(root),
        "loop_repo_branch" => {
            let info = run_info(root, &arg::<String>(args, "runId")?)?;
            to_value(&repo_branch_in(&info))
        }
        "loop_worktree_prepare" => worktree_prepare(root, args, hooks),
        "loop_worktree_list" => to_value(&list_in(&checked_root(root)?).map_err(loop_failed)?),
        "loop_worktree_status" => to_value(&status_in(&run_info(root, &arg::<String>(args, "runId")?)?).map_err(loop_failed)?),
        "loop_worktree_diff" => {
            let info = run_info(root, &arg::<String>(args, "runId")?)?;
            let diff = match arg::<Option<String>>(args, "since")? {
                Some(tree) => diff_since_in(&info, &tree),
                None => diff_in(&info),
            };
            to_value(&diff.map_err(loop_failed)?)
        }
        "loop_worktree_checkpoint" => to_value(&checkpoint_in(&run_info(root, &arg::<String>(args, "runId")?)?).map_err(loop_failed)?),
        "loop_worktree_restore" => {
            let info = run_info(root, &arg::<String>(args, "runId")?)?;
            restore_in(&info, &arg::<String>(args, "tree")?).map_err(loop_failed)?;
            Ok(Value::Null)
        }
        "loop_worktree_remove" => {
            let info = run_info(root, &arg::<String>(args, "runId")?)?;
            remove_in(&info, &|id: &str, wts: &[PathBuf]| forget_removed(hooks, id, wts)).map_err(loop_failed)?;
            Ok(Value::Null)
        }
        "loop_worktree_remove_if_empty" => {
            let info = run_info(root, &arg::<String>(args, "runId")?)?;
            to_value(&remove_if_empty_in(&info, &|id: &str, wts: &[PathBuf]| forget_removed(hooks, id, wts)).map_err(loop_failed)?)
        }
        "loop_worktree_state_sync" => worktree_state_sync(root, args),
        "loop_spec" => loop_spec(root, args),
        other => err("unsupported", format!("the helper does not run `{other}`")),
    }
}

fn no_forget(_run_id: &str, _worktrees: &[PathBuf]) {}

/// The host's hook is called after the helper's own forgetting, so the env cache never keeps a removed folder on PATH.
fn forget_removed(hooks: &TableHooks<'_>, run_id: &str, worktrees: &[PathBuf]) {
    for worktree in worktrees {
        forget_env_use(worktree);
    }
    (hooks.on_removed)(run_id, worktrees);
}

fn run_info(root: &Path, run_id: &str) -> R<RunInfo> {
    resolve_in(root, run_id).map_err(loop_failed)
}

/// (project, work) for a command: the run's own project and worktree, or the project's legacy work root when no run is
/// named. A run id is checked against the project, so a run from another project is refused.
fn scope(root: &Path, run_id: Option<&str>) -> R<(PathBuf, PathBuf)> {
    match run_id {
        None => {
            let project = checked_root(root)?;
            let work = work_root(&project);
            Ok((project, work))
        }
        Some(id) => {
            let info = run_info(root, id)?;
            Ok((PathBuf::from(info.project), PathBuf::from(info.worktree)))
        }
    }
}

/// True when `expected` (the project root the UI was given when the run started) names `active`. Separators are
/// compared as one kind: the Auto Task scheduler sends its root with `\` turned into `/`, and a false mismatch would
/// refuse every scheduled call on Windows.
pub fn same_project_root(active: &Path, expected: &str) -> bool {
    let norm = |s: &str| s.replace('\\', "/").trim_end_matches('/').to_string();
    norm(&active.to_string_lossy()) == norm(expected)
}

/// A main-tree run (no run id) works in whatever project is active at the moment of the call. If the project changed
/// mid-run, the run's "dirty before" snapshot belongs to the old project, so the call is refused. A worktree run is
/// pinned by its run id and needs no check.
pub fn check_expected_root(run_id: Option<&str>, project: &Path, expected_root: Option<&str>) -> R<()> {
    match (run_id, expected_root) {
        (None, Some(expected)) if !same_project_root(project, expected) => Err(loop_failed(
            "the project changed while this run was working; nothing was read or reverted in the other project".into(),
        )),
        _ => Ok(()),
    }
}

/// `loop_changed_paths`. `sinceBase` answers "what did this run change in total": its uncommitted work plus what it
/// committed since its base, with the Loop's own files left out. Only a worktree run has a base.
fn changed_paths(root: &Path, args: &Value) -> R<Value> {
    let run_id = arg::<Option<String>>(args, "runId")?;
    let expected = arg::<Option<String>>(args, "expectedRoot")?;
    let since_base = arg::<Option<bool>>(args, "sinceBase")?.unwrap_or(false);
    let (project, work) = scope(root, run_id.as_deref())?;
    to_value(&changed_paths_scoped(&project, &work, run_id.as_deref(), expected.as_deref(), since_base, |id| run_info(root, id))?)
}

/// The changed paths of a run's scope, once the caller has resolved `project` and `work`. `resolve_run` is asked for
/// the run only for a since-base answer. Hosts resolve a run their own way (a registry in front of the disk lookup),
/// so the root check and the since-base choice are shared here rather than copied into each side.
pub fn changed_paths_scoped(
    project: &Path,
    work: &Path,
    run_id: Option<&str>,
    expected_root: Option<&str>,
    since_base: bool,
    resolve_run: impl FnOnce(&str) -> R<RunInfo>,
) -> R<Vec<String>> {
    check_expected_root(run_id, project, expected_root)?;
    match run_id {
        Some(id) if since_base => changed_since_base_in(&resolve_run(id)?).map_err(loop_failed),
        _ => changed_paths_in(work).map_err(loop_failed),
    }
}

/// `loop_revert_paths`: `created` is the paths the run itself created, which a revert may remove.
fn revert_paths(root: &Path, args: &Value) -> R<Value> {
    let run_id = arg::<Option<String>>(args, "runId")?;
    let expected = arg::<Option<String>>(args, "expectedRoot")?;
    let paths = arg::<Vec<String>>(args, "paths")?;
    let created = arg::<Option<Vec<String>>>(args, "created")?.unwrap_or_default();
    let (project, work) = scope(root, run_id.as_deref())?;
    revert_paths_scoped(&project, &work, run_id.as_deref(), expected.as_deref(), &paths, &created)?;
    Ok(Value::Null)
}

/// The revert of `paths` (and removal of `created`) in a run's scope, once the caller has resolved `project` and `work`.
/// The same root check as `changed_paths_scoped` runs first, so a stale project is refused before anything is touched.
pub fn revert_paths_scoped(
    project: &Path,
    work: &Path,
    run_id: Option<&str>,
    expected_root: Option<&str>,
    paths: &[String],
    created: &[String],
) -> R<()> {
    check_expected_root(run_id, project, expected_root)?;
    revert_paths_in(work, paths, created).map_err(loop_failed)
}

/// `loop_worktree_prepare`: a Loop run cuts its branch in the named repo, or a Factory run cuts `run_id`'s branch.
fn worktree_prepare(root: &Path, args: &Value, hooks: &TableHooks<'_>) -> R<Value> {
    let repo_rel = arg::<String>(args, "repoRel")?;
    let run_id = arg::<String>(args, "runId")?;
    let base = arg::<Option<String>>(args, "base")?;
    let task = arg::<String>(args, "task")?;
    let loop_slug = arg::<Option<String>>(args, "loopSlug")?;
    let fresh = arg::<Option<bool>>(args, "fresh")?;
    let project = checked_root(root)?;
    let forget = |id: &str, wts: &[PathBuf]| forget_removed(hooks, id, wts);
    let info = prepare_run(&project, &repo_rel, &run_id, base.as_deref(), &task, loop_slug.as_deref(), fresh == Some(true), &forget)?;
    to_value(&info)
}

/// Cuts a run's branch and worktree in `repo_rel` of `project`: a Loop run under `loop_slug`, or a Factory run under
/// `run_id`. The checks a call needs before it cuts (a real folder, a git repository) live here once, for the host and
/// the helper alike. The caller records the run it gets back.
#[allow(clippy::too_many_arguments)]
pub fn prepare_run(
    project: &Path,
    repo_rel: &str,
    run_id: &str,
    base: Option<&str>,
    task: &str,
    loop_slug: Option<&str>,
    fresh: bool,
    on_removed: &dyn Fn(&str, &[PathBuf]),
) -> R<RunInfo> {
    let project = checked_root(project)?;
    let repo = resolve_existing(&project, repo_rel)?;
    if !repo.join(".git").exists() {
        return Err(loop_failed("that folder is not a git repository".into()));
    }
    match loop_slug {
        Some(slug) => prepare_loop_in(&project, &repo, slug, base, task, fresh, on_removed),
        None => prepare_in(&project, &repo, run_id, base, task, on_removed),
    }
    .map_err(loop_failed)
}

/// `loop_worktree_state_sync`: `direction` "in" copies the Loop's saved state into the worktree, "out" copies it back.
fn worktree_state_sync(root: &Path, args: &Value) -> R<Value> {
    let info = run_info(root, &arg::<String>(args, "runId")?)?;
    let to_worktree = match arg::<String>(args, "direction")?.as_str() {
        "in" => true,
        "out" => false,
        _ => return Err(loop_failed("direction must be in or out".into())),
    };
    to_value(&sync_state_in(&info, to_worktree).map_err(loop_failed)?)
}

/// What a Loop's approval covers, read from the project's files: the enabled shell stages (the environment setup
/// included, under its reserved id) and the fault verify commands when the loop has a Regression stage. The host
/// approves exactly these texts, so the host and the helper read them with this one function.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoopItems {
    pub loop_name: String,
    pub stages: Vec<StageSpec>,
    pub faults: Vec<FaultSpec>,
}

/// The approval items of one loop, in the order the native dialog lists them.
pub fn loop_items(root: &Path, loop_id: &str) -> Result<LoopItems, String> {
    let loop_name = loop_name(root, loop_id)?;
    let mut stages = loop_shell_stages(root, loop_id)?;
    // The environment setup command is approved with the loop's other commands, under a reserved stage id, so a cache
    // miss never needs a second dialog in the middle of a run.
    if let Some(spec) = read_spec(root, loop_id)? {
        if stages.iter().any(|s| s.stage_id == ENV_CACHE_STAGE_ID) {
            return Err("a stage uses the reserved id of the environment setup; rename it".into());
        }
        stages.push(StageSpec {
            loop_id: loop_id.to_string(),
            stage_id: ENV_CACHE_STAGE_ID.to_string(),
            name: ENV_CACHE_STAGE_NAME.to_string(),
            kind: "shellCommand".to_string(),
            command: spec.setup,
        });
    }
    let faults = if loop_has_enabled_kind(root, loop_id, "regressionSweep")? { fault_commands(root)? } else { Vec::new() };
    Ok(LoopItems { loop_name, stages, faults })
}

/// `loop_spec`: the command an approval is bound to, and its hash, read from the project's own `system/loop.json` or
/// fault reports. The command comes from the project's files, never from the caller. A run id is only checked, so the
/// read is the same file the host reads when it mints the approval.
fn loop_spec(root: &Path, args: &Value) -> R<Value> {
    if let Some(id) = arg::<Option<String>>(args, "runId")? {
        run_info(root, &id)?;
    }
    let project = checked_root(root)?;
    if arg::<String>(args, "kind")? == "loop" {
        return to_value(&loop_items(&project, &arg::<String>(args, "loopId")?).map_err(loop_failed)?);
    }
    let mut names = json!({});
    let command = match arg::<String>(args, "kind")?.as_str() {
        "stage" => {
            let loop_id = arg::<Option<String>>(args, "loopId")?;
            let spec = resolve_stage(&project, &arg::<String>(args, "stageId")?, loop_id.as_deref()).map_err(loop_failed)?;
            // The host words its approval dialog from these names, and reads no project file itself in SSH mode.
            names = json!({
                "kind": spec.kind,
                "loopId": spec.loop_id,
                "loopName": loop_name(&project, &spec.loop_id).map_err(loop_failed)?,
                "stageName": spec.name,
            });
            spec.command
        }
        "fault" => fault_verify_command_in(&project, &arg::<String>(args, "rel")?).map_err(loop_failed)?,
        "env" => {
            let loop_id = arg::<String>(args, "loopId")?;
            read_spec(&project, &loop_id).map_err(loop_failed)?.ok_or_else(|| loop_failed("No environment cache is set for this loop.".into()))?.setup
        }
        other => return err("bad_request", format!("the loop spec kind `{other}` is not stage, fault or env")),
    };
    let mut reply = json!({ "command": command, "hash": command_hash(&command) });
    if let (Some(reply), Some(names)) = (reply.as_object_mut(), names.as_object()) {
        reply.extend(names.clone());
    }
    Ok(reply)
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentStatus {
    pub python: Option<String>,
    pub node: Option<String>,
    pub git: Option<String>,
}

/// The versions of the tools a Loop needs, as the Loop page's environment check reports them.
fn environment(root: &Path) -> R<Value> {
    to_value(&environment_at(root)?)
}

/// `environment` without the JSON, for a host that answers in its own types.
pub fn environment_at(root: &Path) -> R<EnvironmentStatus> {
    checked_root(root)?;
    Ok(EnvironmentStatus {
        python: version_of("python3", &["--version"]),
        node: version_of("node", &["--version"]),
        git: version_of("git", &["--version"]),
    })
}

fn version_of(program: &str, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new(program).args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).lines().next()?.trim().to_string();
    if text.is_empty() { None } else { Some(text.chars().take(160).collect()) }
}
