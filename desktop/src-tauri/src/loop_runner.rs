//! Native Loop stage execution, first slice. Only a `shellCommand` stage read by the host from the project's
//! working-tree `system/loop.json` can run, and only after a NATIVE host approval pinned to that exact command's
//! SHA-256 (`loop_approval.rs`). The webview names a stage id, never a command string; it cannot ask the host to
//! execute arbitrary shell, and editing `system/loop.json` after approval invalidates the approval. The user starts
//! the stage from the Loop page (one native dialog per loop or stage).
//!
//! Output is captured with bounded buffers; the process is killed on timeout or when the caller cancels by dropping
//! the task (the async command is blocking, so cancellation is bounded by the timeout).
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::json;

use crate::confirm::herr;
use crate::loop_backend::{self, LoopError};
use llmide_workspace_core::loops::jobs::run_regression;
use llmide_workspace_core::loops::table::{changed_paths_scoped, environment_at, revert_paths_scoped, EnvironmentStatus};

use crate::loop_approval::ApprovalStore;

// The Loop readers of loop.json and the fault reports live in workspace-core, so the SSH helper runs the same code.
// The host keeps the approval, process and project wrappers below; these names stay reachable as `loop_runner::X`.
pub(crate) use llmide_workspace_core::loops::spec::*;
// The one stage runner and the one git runner also live in workspace-core: the host adds only its exit gate, its
// cancel registry, its live-output sink and its environment, and passes them in through `StageHooks`.
pub(crate) use llmide_workspace_core::loops::exec::{capped_sink, run_stage_with, OutputSink, ShellEnv, StageHooks, StageRun};
pub(crate) use llmide_workspace_core::loops::exec_git::{git_command, guard_repo};
#[cfg(test)]
pub(crate) use llmide_workspace_core::loops::exec_git::run_git_guarded;
pub(crate) use llmide_workspace_core::loops::changes::{changed_paths_in, revert_paths_in};

/// Cancel requests keyed by run id; `""` is the legacy run that has no id. Stop on one run never stops another.
static CANCEL: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

fn cancel_set() -> MutexGuard<'static, HashSet<String>> {
    CANCEL.lock().unwrap_or_else(|p| p.into_inner())
}

pub(crate) fn is_cancelled(key: &str) -> bool {
    cancel_set().contains(key)
}

/// A run (or its next stage) starts uncancelled: a Stop pressed while idle must not abort it.
pub(crate) fn clear_cancel(key: &str) {
    cancel_set().remove(key);
}

pub(crate) fn request_cancel(key: &str) {
    cancel_set().insert(key.to_string());
}

/// App exit: every stage command still running is stopped, and none starts afterwards.
///
/// A stage leads its own process group on unix, so it does not die with the app: a `make regression` started by a
/// Loop or by Self-Heal would keep writing in the project (or its worktree) with nothing watching it, and the next
/// launch would know nothing about it. Windows ends the stage's job with the process, so this only makes it prompt.
pub(crate) struct ExitGate {
    exiting: AtomicBool,
    live: std::sync::atomic::AtomicUsize,
    /// Process ids of the running stage commands (each leads its own process group).
    groups: Mutex<Vec<u32>>,
}

impl ExitGate {
    pub(crate) const fn new() -> Self {
        ExitGate { exiting: AtomicBool::new(false), live: std::sync::atomic::AtomicUsize::new(0), groups: Mutex::new(Vec::new()) }
    }
    fn exiting(&self) -> bool { self.exiting.load(Ordering::SeqCst) }
    /// Asks every running stage to stop without waiting (for a path that must not block, such as the panic hook).
    pub(crate) fn request_stop(&self) { self.exiting.store(true, Ordering::SeqCst); }
    /// For the panic hook: the process ends as soon as the hook returns, before any stage thread reaches its next
    /// poll, so the flag alone would leave the stage groups running. They are killed here, at once. `try_lock`: the
    /// panicking thread may be the one holding the list.
    pub(crate) fn kill_now(&self) {
        self.request_stop();
        #[cfg(unix)]
        if let Ok(groups) = self.groups.try_lock() {
            for pid in groups.iter() {
                // SAFETY: signals a process group this module created (`process_group(0)` at spawn); a group that
                // is already gone is ESRCH.
                unsafe { libc::killpg(*pid as libc::pid_t, libc::SIGKILL); }
            }
        }
    }
    /// The exit was called off and the app keeps running (an update whose install failed): stages may run again.
    /// Without this the gate would refuse every Loop and Self-Heal stage as "cancelled" until the next launch.
    pub(crate) fn reopen(&self) { self.exiting.store(false, Ordering::SeqCst); }
    /// Asks every running stage to stop and waits until they have (each is terminated with its process group), up to
    /// `wait`. Returns how many were still running when the wait ended.
    pub(crate) fn stop_all(&self, wait: Duration) -> usize {
        self.request_stop();
        let until = Instant::now() + wait;
        loop {
            let live = self.live.load(Ordering::SeqCst);
            if live == 0 || Instant::now() >= until { return live; }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

static EXIT_GATE: ExitGate = ExitGate::new();

/// The most a quit or an update waits for Loop stages to end. A stage gets 3 s to end after SIGTERM before it is killed,
/// so this covers that and a little more, and the group is gone before the app returns.
const EXIT_BUDGET: Duration = Duration::from_millis(4000);

/// Called from the app's exit paths (`exit_cleanup`, the signal handler). Local stages and SSH stages are stopped
/// together within one `EXIT_BUDGET`: the stops are sent first, then both are waited for. Returns how many were still
/// running when the wait ended.
pub(crate) fn stop_all_for_exit() -> usize {
    let until = Instant::now() + EXIT_BUDGET;
    // An SSH stage runs on the server, so the app cannot kill it; `loop_cancel` tells the helper to stop it, and the
    // helper's own stop reaches the process group. The helper's answer is what the wait below is for.
    loop_backend::send_remote_stops(crate::workspace_backend::remote(), until);
    let local = EXIT_GATE.stop_all(until.saturating_duration_since(Instant::now()));
    local + loop_backend::wait_remote_jobs(until)
}

/// Refuses while a stage command runs, local or on the SSH server: an update install or rebuild would stop it mid-work.
pub(crate) fn refuse_if_stage_running() -> Result<(), String> {
    if EXIT_GATE.live.load(Ordering::SeqCst) > 0 || loop_backend::remote_jobs_running() > 0 {
        return Err("A Loop step is running; install the update when it finishes.".into());
    }
    Ok(())
}

/// Non-blocking form for the panic hook: running stages stop on their own threads' next poll.
pub(crate) fn request_stop_all_for_exit() {
    EXIT_GATE.kill_now();
}

/// The app did not exit after all (see `ExitGate::reopen`).
pub(crate) fn resume_after_cancelled_exit() {
    EXIT_GATE.reopen();
}

/// The canonical project root and the Loop working folder an approval is bound to.
pub(crate) fn canonical_roots(root: &Path) -> Result<(PathBuf, PathBuf), String> {
    let project = crate::fs_ops::checked_root(root).map_err(|e| e.message)?;
    let work = work_root(&project);
    let work = std::fs::canonicalize(&work).map_err(|e| format!("cannot resolve the Loop working folder: {e}"))?;
    Ok((project, work))
}

/// (project, work) for a Loop host command. `None`: the active project and its `work_root`, exactly as before.
/// `Some(run_id)`: the run's own project and worktree from `loop_worktree::resolve` (registry first, ownership
/// re-checked), never `active_root()`, so switching project mid-run cannot move a run.
pub(crate) fn root_for(run_id: Option<&str>) -> Result<(PathBuf, PathBuf), String> {
    match run_id {
        None => {
            let root = crate::project::active_root().ok_or_else(|| "open a project first".to_string())?;
            crate::fs_ops::checked_root(&root).map_err(|e| e.message)?;
            let work = work_root(&root);
            Ok((root, work))
        }
        Some(id) => {
            let info = crate::loop_worktree::resolve(id)?;
            Ok((PathBuf::from(info.project), PathBuf::from(info.worktree)))
        }
    }
}

/// `run_fault_verify_gated_at` for the main working tree (no run). The tests use it; the command uses the `_at` form.
#[cfg(test)]
pub(crate) fn run_fault_verify_gated(root: &Path, rel: &str, timeout_secs: Option<u64>, store: &ApprovalStore, token: Option<&str>) -> Result<StageRun, String> {
    run_fault_verify_gated_at(root, None, rel, timeout_secs, store, token)
}

/// Reads a fault report's `verify` command (frontmatter) and runs it, but ONLY when the host holds a native approval
/// for this exact project-relative path and command hash. The webview supplies only the path. The fault report and the
/// approval are the PROJECT's (`root`), exactly as before; `run` is `Some((worktree, run_id))` only to choose the cwd:
/// the command then runs in the run's worktree and stops only on that run's cancel. `None` runs it in the work root.
pub(crate) fn run_fault_verify_gated_at(root: &Path, run: Option<(&Path, &str)>, rel: &str, timeout_secs: Option<u64>, store: &ApprovalStore, token: Option<&str>) -> Result<StageRun, String> {
    let command = fault_verify_command_in(root, rel)?;
    let (project, work) = canonical_roots(root)?;
    let key = normalized_rel(rel)?;
    let token = token.ok_or_else(|| "this fault verify command needs a native host approval before it can run".to_string())?;
    // This path runs on this computer only, so the grant is bound to no backend (None), as it always was.
    store.authorize_fault_at(token, &project, &work, &key, &command, None, crate::fsutil::now_ms())?;
    match run {
        Some((worktree, run_id)) => run_command_keyed(worktree, &command, timeout_secs, run_id),
        None => run_command_at(&work, &command, timeout_secs),
    }
}

/// Runs one already-saved stage. A shell stage requires a native host approval pinned to its exact command; a
/// Regression stage runs its deterministic slice without shell. Nothing is spawned until the approval checks pass.
/// NOTE: the commands call `run_stage_gated_at` directly; this project-root shorthand is kept for the tests.
#[cfg(test)]
pub(crate) fn run_stage_gated(root: &Path, stage_id: &str, loop_id: Option<&str>, timeout_secs: Option<u64>, store: &ApprovalStore, token: Option<&str>) -> Result<StageRun, String> {
    run_stage_gated_at(root, None, stage_id, loop_id, timeout_secs, store, token, false)
}

/// `run_stage_gated` for a factory run. `run` is `Some((worktree, run_id))`: the approval is still checked against
/// the PROJECT's canonical roots (the hash-pinned grant the Loop page minted for `root`), then the approved command
/// starts in the run's worktree and stops only on that run's cancel. `None` is the legacy path, unchanged.
/// `fix` runs the linter's auto-fixer instead of the stage's own command (`lint::fix_command`). The approval is still
/// checked against the ORIGINAL command, so a fix never runs under an approval for a different command.
pub(crate) fn run_stage_gated_at(root: &Path, run: Option<(&Path, &str)>, stage_id: &str, loop_id: Option<&str>, timeout_secs: Option<u64>, store: &ApprovalStore, token: Option<&str>, fix: bool) -> Result<StageRun, String> {
    let spec = resolve_stage(root, stage_id, loop_id)?;
    match spec.kind.as_str() {
        // NOTE: run_regression reads the MAIN project's system/faults, which a factory worktree run must never inspect.
        "regressionSweep" if run.is_some() => Err("Regression stages cannot run in a factory worktree".into()),
        "regressionSweep" => run_regression(root).map_err(|e| e.message),
        "shellCommand" => {
            if spec.command.is_empty() { return Err("this stage has no command".into()); }
            // A lint fix edits files: it runs only in a Factory run's own worktree, never in the main work root.
            if fix && run.is_none() { return Err("a lint auto-fix runs only in a Factory run's worktree".into()); }
            let (project, work) = canonical_roots(root)?;
            let token = token.ok_or_else(|| "this shell stage needs a native host approval before it can run".to_string())?;
            store.authorize_stage_at(token, &project, &work, &spec.loop_id, &spec.stage_id, &spec.command, None, crate::fsutil::now_ms())?;
            let command = if fix { llmide_workspace_core::loops::lint::fix_command(&spec.command).ok_or("this stage has no auto-fixer")? } else { spec.command.clone() };
            match run {
                Some((worktree, run_id)) => run_command_keyed(worktree, &command, timeout_secs, run_id),
                None => run_command_at(&work, &command, timeout_secs),
            }
        }
        _ => Err("only shellCommand and regressionSweep stages can run in this slice".into()),
    }
}

/// The shell command actually runs in `work` (the approved working folder), never in a folder re-derived later.
fn run_command_at(work: &Path, command: &str, timeout_secs: Option<u64>) -> Result<StageRun, String> {
    run_command_keyed(work, command, timeout_secs, "")
}

/// Where a run's stage output is sent while the stage is still running, keyed like `CANCEL` (a run id, or `""`).
/// A stage's output used to reach the screen only when the command had finished, so a 20-minute test stage showed
/// nothing and looked frozen.
static OUTPUT_SINKS: LazyLock<Mutex<std::collections::HashMap<String, OutputSink>>> = LazyLock::new(|| Mutex::new(std::collections::HashMap::new()));

/// Registers a live-output sink for `key` until the guard is dropped.
pub(crate) struct OutputSinkGuard(String);

impl Drop for OutputSinkGuard {
    fn drop(&mut self) {
        OUTPUT_SINKS.lock().unwrap_or_else(|p| p.into_inner()).remove(&self.0);
    }
}

pub(crate) fn watch_output(key: &str, sink: OutputSink) -> OutputSinkGuard {
    OUTPUT_SINKS.lock().unwrap_or_else(|p| p.into_inner()).insert(key.to_string(), sink);
    OutputSinkGuard(key.to_string())
}

/// `run_command_at`, stopped only by a cancel for `key` (a run id, or `""` for the legacy run).
pub(crate) fn run_command_keyed(work: &Path, command: &str, timeout_secs: Option<u64>, key: &str) -> Result<StageRun, String> {
    let sink = OUTPUT_SINKS.lock().unwrap_or_else(|p| p.into_inner()).get(key).cloned();
    run_command_at_cancellable(work, command, timeout_secs, sink, &|| is_cancelled(key))
}

/// The host-controlled shell helper for Self-Heal's fixed `scripts/self-heal-verify.sh` run. It is NOT a Loop entry
/// point: every Loop shell command goes through `run_stage_gated` / `run_fault_verify_gated`.
pub(crate) fn run_command_cancellable(root: &Path, command: &str, timeout_secs: Option<u64>, sink: Option<Arc<dyn Fn(&str, bool) + Send + Sync>>, cancel: &AtomicBool) -> Result<StageRun, String> {
    run_command_at_cancellable(&work_root(root), command, timeout_secs, sink, &|| cancel.load(Ordering::SeqCst))
}

fn run_command_at_cancellable(work: &Path, command: &str, timeout_secs: Option<u64>, sink: Option<Arc<dyn Fn(&str, bool) + Send + Sync>>, stop_requested: &dyn Fn() -> bool) -> Result<StageRun, String> {
    run_command_at_gated(work, command, timeout_secs, sink, stop_requested, &EXIT_GATE)
}

/// The host's stage runner: `run_stage_with` with the exit gate. A stage still running when the app exits is stopped,
/// and it counts in `live` until its group is really gone, so the exit path can wait for it.
fn run_command_at_gated(work: &Path, command: &str, timeout_secs: Option<u64>, sink: Option<OutputSink>, stop_requested: &dyn Fn() -> bool, gate: &ExitGate) -> Result<StageRun, String> {
    struct Live<'a>(&'a ExitGate);
    impl Drop for Live<'_> {
        fn drop(&mut self) { self.0.live.fetch_sub(1, Ordering::SeqCst); }
    }
    gate.live.fetch_add(1, Ordering::SeqCst);
    let _live = Live(gate);
    // Listed for as long as the command runs, so a dying app can kill its group without waiting for this thread.
    struct Listed<'a>(&'a ExitGate, std::cell::Cell<Option<u32>>);
    impl Drop for Listed<'_> {
        fn drop(&mut self) {
            if let Some(pid) = self.1.get() { self.0.groups.lock().unwrap_or_else(|p| p.into_inner()).retain(|p| *p != pid); }
        }
    }
    let listed = Listed(gate, std::cell::Cell::new(None));
    let stop = || stop_requested() || gate.exiting();
    let prepare = |cmd: &mut Command| crate::loop_env_cache::apply_env(work, cmd);
    let started = |pid: u32| {
        listed.1.set(Some(pid));
        gate.groups.lock().unwrap_or_else(|p| p.into_inner()).push(pid);
    };
    run_stage_with(work, command, &stage_env(), timeout_secs, sink, &StageHooks { stop: &stop, prepare: &prepare, started: &started })
}

/// The environment a host stage starts with: the user's login-shell PATH and tool variables when they could be read,
/// otherwise a login shell. Windows has no captured environment.
#[cfg(not(windows))]
fn stage_env() -> ShellEnv {
    match crate::user_path::user_shell_env() {
        Some(env) => ShellEnv::Captured { path: env.path, vars: env.vars },
        None => ShellEnv::LoginShell,
    }
}

#[cfg(windows)]
fn stage_env() -> ShellEnv {
    ShellEnv::LoginShell
}

/// Tauri command. The stage id is resolved against the active project's loop.json; no command crosses IPC. A shell
/// stage must carry the host-minted approval token for its exact command. In SSH mode the stage runs on the server
/// helper after the same approval check (`remote_run_stage`).
#[tauri::command]
pub async fn loop_run_stage(app: tauri::AppHandle, stage_id: String, loop_id: Option<String>, approval_token: Option<String>, timeout_secs: Option<u64>, run_id: Option<String>, fix: Option<bool>) -> Result<StageRun, LoopError> {
    // A run's own flag is cleared when the run starts (loop_worktree_prepare), never per stage: a Stop pressed after a
    // stage began must reach the next stage. The legacy key "" has no run start of its own, so it is cleared here.
    if run_id.is_none() { clear_cancel(""); }
    let fix = fix.unwrap_or(false);
    let remote_app = app.clone();
    let (remote_stage, remote_loop, remote_token, remote_run) = (stage_id.clone(), loop_id.clone(), approval_token.clone(), run_id.clone());
    loop_backend::switch(
        move || run_stage_local(app, stage_id, loop_id, approval_token, timeout_secs, run_id, fix),
        move |remote, connector| {
            remote_run_stage(remote, connector, &remote_app, &remote_stage, remote_loop.as_deref(), remote_token.as_deref(), remote_run.as_deref(), timeout_secs, fix)
        },
    )
    .await
}

/// A stage on this computer, with its output sent to the screen as it arrives.
fn run_stage_local(app: tauri::AppHandle, stage_id: String, loop_id: Option<String>, approval_token: Option<String>, timeout_secs: Option<u64>, run_id: Option<String>, fix: bool) -> Result<StageRun, String> {
    // Live output for the screen ("loop-stage-output"), tagged with the run so two runs never mix their logs.
    let (stage, run) = (stage_id.clone(), run_id.clone());
    let _live = watch_output(run_id.as_deref().unwrap_or(""), capped_sink(move |text, stdout| {
        use tauri::Emitter;
        let _ = app.emit("loop-stage-output", loop_backend::output_payload(&stage, run.as_deref(), stdout, text));
    }));
    let Some(id) = run_id.as_deref() else {
        let root = crate::project::active_root().ok_or_else(|| "open a project before running a Loop stage".to_string())?;
        crate::fs_ops::checked_root(&root).map_err(|e| e.message)?;
        return run_stage_gated_at(&root, None, &stage_id, loop_id.as_deref(), timeout_secs, crate::loop_approval::store(), approval_token.as_deref(), fix);
    };
    let (project, work) = root_for(Some(id))?;
    run_stage_gated_at(&project, Some((work.as_path(), id)), &stage_id, loop_id.as_deref(), timeout_secs, crate::loop_approval::store(), approval_token.as_deref(), fix)
}

/// A stage on the server helper. Its output reaches the same `loop-stage-output` event as a local run's.
/// NOTE: the run is resolved by the helper against the open server folder, so this branch never touches the host's run
/// index or registry (those stay local-only, Ruling 22).
#[allow(clippy::too_many_arguments)]
fn remote_run_stage(remote: &crate::workspace_backend::Remote, connector: &dyn crate::workspace_backend::Connector, app: &tauri::AppHandle, stage_id: &str, loop_id: Option<&str>, token: Option<&str>, run_id: Option<&str>, timeout_secs: Option<u64>, fix: bool) -> Result<StageRun, llmide_workspace_core::FsError> {
    let backend = loop_backend::backend_identity().map_err(loop_backend::approval_error)?;
    let grant = loop_backend::Grant { store: crate::loop_approval::store(), token, backend: backend.as_deref(), now: crate::fsutil::now_ms() };
    let sink = {
        let (app, stage, run) = (app.clone(), stage_id.to_string(), run_id.map(str::to_string));
        capped_sink(move |text, stdout| {
            use tauri::Emitter;
            let _ = app.emit("loop-stage-output", loop_backend::output_payload(&stage, run.as_deref(), stdout, text));
        })
    };
    loop_backend::remote_stage(remote, connector, &grant, stage_id, loop_id, run_id, timeout_secs, fix, Some(sink))
}

/// Stops one run: `None` is the legacy run (key ""), `Some(run_id)` only that run. A malformed id is ignored.
#[tauri::command]
pub fn loop_cancel(run_id: Option<String>) {
    let key = match run_id.as_deref() {
        None => String::new(),
        Some(id) if crate::loop_worktree::valid_run_id(id) => id.to_string(),
        Some(_) => return,
    };
    if crate::workspace_backend::is_ssh_mode() {
        // The stop is a `loop_cancel` sent over the SSH channel. A send to a helper whose network has vanished can wait for
        // the channel's own timeout, and this command is called from the Stop button, which must return at once. The
        // local flag is set by `cancel` either way, so the stop is not lost if the thread is slow.
        std::thread::spawn(move || loop_backend::cancel(&key));
    } else {
        request_cancel(&key);
    }
}

/// Tauri command. A run that resumes or continues an earlier one (a Factory Resume, continue or send-back) keeps its run id,
/// so a Stop left from that run's end is still set and would stop it at its first stage. Cleared here before the run's
/// first stage. It clears this computer's flag in both modes: an SSH job gets a fresh flag on the helper, and the host
/// checks this one when the job starts.
#[tauri::command]
pub fn loop_run_begin(run_id: String) -> Result<(), LoopError> {
    if !crate::loop_worktree::valid_run_id(&run_id) {
        return Err("invalid run id".into());
    }
    clear_cancel(&run_id);
    Ok(())
}

#[tauri::command]
pub async fn loop_work_root() -> Result<String, LoopError> {
    loop_backend::switch(
        || {
            let root = crate::project::active_root().ok_or_else(|| "open a project first".to_string())?;
            crate::fs_ops::checked_root(&root).map_err(|e| e.message)?;
            Ok(work_root(&root).to_string_lossy().into_owned())
        },
        |remote, connector| loop_backend::remote_short(remote, connector, "loop_work_root", json!({})),
    )
    .await
}

/// `loop_revert_paths` without Tauri: the legacy work root, or the run's worktree when `run_id` is given.
pub(crate) fn revert_paths_for(run_id: Option<&str>, expected_root: Option<&str>, paths: &[String], created: &[String]) -> Result<(), String> {
    let (project, work) = root_for(run_id)?;
    revert_paths_scoped(&project, &work, run_id, expected_root, paths, created).map_err(|e| e.message)
}

#[tauri::command]
pub async fn loop_revert_paths(paths: Vec<String>, created: Option<Vec<String>>, run_id: Option<String>, expected_root: Option<String>) -> Result<(), LoopError> {
    let args = json!({"paths": paths, "created": created, "runId": run_id, "expectedRoot": expected_root});
    let (local_run, local_expected) = (run_id.clone(), expected_root.clone());
    loop_backend::switch(
        move || revert_paths_for(local_run.as_deref(), local_expected.as_deref(), &paths, &created.unwrap_or_default()),
        move |remote, connector| loop_backend::remote_short(remote, connector, "loop_revert_paths", args),
    )
    .await
}

/// `since_base: true` answers "what did this run change in total": its uncommitted work PLUS what it committed since
/// its base (Ship commits inside the worktree, and a send-back or rework reuses it), with the Loop's own files left
/// out. Only a worktree run (`run_id`) has a base; otherwise, and for every other caller, it is `git status` alone.
/// The scope and the answer are core's; the host only resolves the run through its registry.
pub(crate) fn run_changes_for(run_id: Option<&str>, expected_root: Option<&str>, since_base: bool) -> Result<Vec<String>, String> {
    let (project, work) = root_for(run_id)?;
    changed_paths_scoped(&project, &work, run_id, expected_root, since_base, |id| {
        crate::loop_worktree::resolve(id).map_err(|message| herr("loop_failed", message))
    })
    .map_err(|e| e.message)
}

#[tauri::command]
pub async fn loop_changed_paths(run_id: Option<String>, expected_root: Option<String>, since_base: Option<bool>) -> Result<Vec<String>, LoopError> {
    let args = json!({"runId": run_id, "expectedRoot": expected_root, "sinceBase": since_base});
    let (local_run, local_expected) = (run_id.clone(), expected_root.clone());
    loop_backend::switch(
        move || run_changes_for(local_run.as_deref(), local_expected.as_deref(), since_base.unwrap_or(false)),
        move |remote, connector| loop_backend::remote_short(remote, connector, "loop_changed_paths", args),
    )
    .await
}

#[tauri::command]
pub async fn loop_environment_check() -> Result<EnvironmentStatus, LoopError> {
    loop_backend::switch(
        || {
            let root = crate::project::active_root().ok_or_else(|| "open a project first".to_string())?;
            environment_at(&root).map_err(|e| e.message)
        },
        |remote, connector| loop_backend::remote_short(remote, connector, "loop_environment_check", json!({})),
    )
    .await
}

#[tauri::command]
pub async fn loop_run_fault_verify(rel: String, approval_token: Option<String>, timeout_secs: Option<u64>, run_id: Option<String>) -> Result<StageRun, LoopError> {
    if run_id.is_none() { clear_cancel(""); } // as loop_run_stage
    let (local_run, remote_run) = (run_id.clone(), run_id.clone());
    let (remote_rel, remote_token) = (rel.clone(), approval_token.clone());
    loop_backend::switch(
        move || {
            let store = crate::loop_approval::store();
            let Some(id) = local_run.as_deref() else {
                let root = crate::project::active_root().ok_or_else(|| "open a project first".to_string())?;
                crate::fs_ops::checked_root(&root).map_err(|e| e.message)?;
                return run_fault_verify_gated_at(&root, None, &rel, timeout_secs, store, approval_token.as_deref());
            };
            // A worktree run names its own project and worktree (`root_for`); the grant check stays on the project.
            let (project, work) = root_for(Some(id))?;
            run_fault_verify_gated_at(&project, Some((work.as_path(), id)), &rel, timeout_secs, store, approval_token.as_deref())
        },
        move |remote, connector| {
            let backend = loop_backend::backend_identity().map_err(loop_backend::approval_error)?;
            let grant = loop_backend::Grant { store: crate::loop_approval::store(), token: remote_token.as_deref(), backend: backend.as_deref(), now: crate::fsutil::now_ms() };
            loop_backend::remote_fault(remote, connector, &grant, &remote_rel, remote_run.as_deref(), timeout_secs)
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use llmide_workspace_core::loops::table::check_expected_root;
    use std::process::Stdio;

    /// In SSH mode these read the server's folder, never this computer's project. With no server folder open the
    /// answer is the same `no_project` text the Explorer gives, before any connect is tried.
    #[test]
    fn project_commands_use_the_server_in_ssh_mode_not_this_computer() {
        let _mode = crate::core_host::process_mode_guard();
        crate::core_host::set_process_mode(2);
        let work_root = tauri::async_runtime::block_on(loop_work_root());
        let env_check = tauri::async_runtime::block_on(loop_environment_check());
        crate::core_host::set_process_mode(0);
        assert_eq!(work_root.unwrap_err().into_text(), "no project is open");
        assert_eq!(env_check.unwrap_err().into_text(), "no project is open");
    }

    /// A stage command for the host's stage shell: `printf` under `/bin/sh`, `echo` under `cmd.exe` (whose output
    /// then ends in CRLF, so tests compare `trim_end`).
    fn cmd(s: &str) -> String {
        if cfg!(windows) { s.replace("printf ", "echo ") } else { s.to_string() }
    }

    use crate::loop_approval::{approve_loop_with, approve_stage_with, ApprovalStore};

    fn project(name: &str, command: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("llmide-loop-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("system")).unwrap();
        std::fs::write(root.join("system/loop.json"), format!(r#"{{"schemaVersion":2,"loops":[{{"id":"l1","name":"L","config":{{"stages":[{{"id":"s1","name":"T","kind":"shellCommand","command":{command:?},"enabled":true,"order":0}}]}}}}]}}"#)).unwrap();
        root
    }

    fn approve_stage(store: &ApprovalStore, root: &Path, stage_id: &str) -> String {
        approve_stage_with(store, root, stage_id, Some("l1"), None, crate::fsutil::now_ms(), |_, _| true)
            .expect("the approval step itself failed").expect("the fake dialog accepted").token
    }

    fn run_approved(root: &Path, stage_id: &str, timeout_secs: u64) -> StageRun {
        let store = ApprovalStore::new();
        let token = approve_stage(&store, root, stage_id);
        run_stage_gated(root, stage_id, Some("l1"), Some(timeout_secs), &store, Some(&token)).unwrap()
    }

    #[test]
    fn only_saved_shell_stages_run_and_output_is_captured() {
        let line = if cfg!(windows) { "echo hello& echo err>&2& exit 3" } else { "printf hello; printf err >&2; exit 3" };
        let root = project("ok", line);
        assert_eq!(resolve_stage(&root, "s1", None).unwrap().command, line);
        let store = ApprovalStore::new();
        let token = approve_stage(&store, &root, "s1");
        let r = run_stage_gated(&root, "s1", Some("l1"), Some(10), &store, Some(&token)).unwrap();
        assert_eq!(r.stdout.trim_end(), "hello");
        assert_eq!(r.stderr.trim_end(), "err");
        assert_eq!(r.exit_code, Some(3));
        assert!(!r.timed_out);
        assert!(resolve_stage(&root, "missing", None).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_changed_command_refuses_before_any_process_starts() {
        let root = project("changed", "printf approved > marker.txt");
        let marker = root.join("marker.txt");
        let store = ApprovalStore::new();
        let token = approve_stage(&store, &root, "s1");
        run_stage_gated(&root, "s1", Some("l1"), Some(10), &store, Some(&token)).unwrap();
        assert!(marker.exists(), "the approved command ran");
        std::fs::remove_file(&marker).unwrap();
        std::fs::write(root.join("system/loop.json"), format!(r#"{{"schemaVersion":2,"loops":[{{"id":"l1","name":"L","config":{{"stages":[{{"id":"s1","name":"T","kind":"shellCommand","command":{command:?},"enabled":true,"order":0}}]}}}}]}}"#, command = cmd("printf changed > marker.txt"))).unwrap();
        std::fs::write(root.join("system/loop.json"), format!(r#"{{"schemaVersion":2,"loops":[{{"id":"l1","name":"L","config":{{"stages":[{{"id":"s1","name":"T","kind":"shellCommand","command":{command:?},"enabled":true,"order":0}}]}}}}]}}"#, command = cmd("printf changed > marker.txt"))).unwrap();
        let err = run_stage_gated(&root, "s1", Some("l1"), Some(10), &store, Some(&token)).unwrap_err();
        assert!(err.contains("changed since it was approved") || err.contains("not approved"), "{err}");
        assert!(!marker.exists(), "the single-stage path refuses too");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_denied_or_missing_native_approval_refuses_without_running() {
        let root = project("denied", "printf ran > marker.txt");
        let marker = root.join("marker.txt");
        let store = ApprovalStore::new();
        let denial = approve_loop_with(&store, &root, "l1", None, crate::fsutil::now_ms(), |_, _| false).unwrap();
        assert!(denial.is_none(), "Cancel mints no approval");
        let err = run_stage_gated(&root, "s1", Some("l1"), Some(10), &store, None).unwrap_err();
        assert!(err.contains("native host approval"), "{err}");
        assert!(!marker.exists(), "a direct caller without a token runs nothing");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn an_approval_for_another_loop_or_stage_does_not_run_this_command() {
        let root = project("wrong-scope", "printf ran > marker.txt");
        let store = ApprovalStore::new();
        let token = approve_stage(&store, &root, "s1");
        let err = run_stage_gated(&root, "s1", Some("another-loop"), Some(10), &store, Some(&token)).unwrap_err();
        assert!(err.contains("not approved") || err.contains("not in system/loop.json"), "{err}");
        assert!(!root.join("marker.txt").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn fault_verify_reads_the_saved_command_only() {
        let root = std::fs::canonicalize(project("fault", "printf ok")).unwrap();
        std::fs::create_dir_all(root.join("system/faults")).unwrap();
        std::fs::write(root.join("system/loop.json"), cmd(r#"{"schemaVersion":2,"loops":[{"id":"l1","name":"L","config":{"stages":[{"id":"r1","name":"Regression","kind":"regressionSweep","enabled":true,"severity":"blocking","order":0}]}}]}"#)).unwrap();
        std::fs::write(root.join("system/faults/f.md"), cmd("---\nverify: \"printf verified\"\nstatus: fixed\n---\nnotes\n")).unwrap();
        let store = ApprovalStore::new();
        let token = approve_stage(&store, &root, "r1");
        let r = run_fault_verify_gated(&root, "system/faults/f.md", Some(5), &store, Some(&token)).unwrap();
        assert_eq!(r.stdout.trim_end(), "verified");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_changed_fault_verify_command_refuses_and_runs_nothing() {
        let root = std::fs::canonicalize(project("fault-changed", "printf ok")).unwrap();
        std::fs::create_dir_all(root.join("system/faults")).unwrap();
        std::fs::write(root.join("system/loop.json"), cmd(r#"{"schemaVersion":2,"loops":[{"id":"l1","name":"L","config":{"stages":[{"id":"r1","name":"Regression","kind":"regressionSweep","enabled":true,"severity":"blocking","order":0}]}}]}"#)).unwrap();
        std::fs::write(root.join("system/faults/f.md"), cmd("---\nverify: \"printf approved > fault-marker.txt\"\nstatus: fixed\n---\nnotes\n")).unwrap();
        let store = ApprovalStore::new();
        let token = approve_stage(&store, &root, "r1");
        let marker = root.join("fault-marker.txt");
        run_fault_verify_gated(&root, "system/faults/f.md", Some(5), &store, Some(&token)).unwrap();
        assert!(marker.exists());
        std::fs::remove_file(&marker).unwrap();
        std::fs::write(root.join("system/faults/f.md"), cmd("---\nverify: \"printf changed > fault-marker.txt\"\nstatus: fixed\n---\nnotes\n")).unwrap();
        let err = run_fault_verify_gated(&root, "system/faults/f.md", Some(5), &store, Some(&token)).unwrap_err();
        assert!(err.contains("changed since it was approved") || err.contains("not approved"), "{err}");
        assert!(!marker.exists(), "nothing may run when the fault verify command changed");
        let err = run_fault_verify_gated(&root, "system/faults/f.md", Some(5), &store, None).unwrap_err();
        assert!(err.contains("native host approval"), "{err}");
        assert!(!marker.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn fault_verify_in_a_run_runs_in_its_worktree_and_keeps_the_project_approval() {
        let root = std::fs::canonicalize(project("fault-run", "printf ok")).unwrap();
        std::fs::create_dir_all(root.join("system/faults")).unwrap();
        std::fs::write(root.join("system/loop.json"), cmd(r#"{"schemaVersion":2,"loops":[{"id":"l1","name":"L","config":{"stages":[{"id":"r1","name":"Regression","kind":"regressionSweep","enabled":true,"severity":"blocking","order":0}]}}]}"#)).unwrap();
        std::fs::write(root.join("system/faults/f.md"), cmd("---\nverify: \"printf ran > where.txt\"\nstatus: fixed\n---\nnotes\n")).unwrap();
        let wt = root.join("system/loop-worktrees/run-1");
        std::fs::create_dir_all(&wt).unwrap();
        let wt = std::fs::canonicalize(&wt).unwrap();
        let store = ApprovalStore::new();
        let token = approve_stage(&store, &root, "r1");
        run_fault_verify_gated_at(&root, Some((&wt, "run-1")), "system/faults/f.md", Some(5), &store, Some(&token)).unwrap();
        assert!(wt.join("where.txt").exists(), "the verify command must run in the run's worktree");
        assert!(!root.join("where.txt").exists(), "the project's own tree must stay untouched");
        // The fault report is still read from the project, so the grant check is the project's: no token, no run.
        std::fs::remove_file(wt.join("where.txt")).unwrap();
        let err = run_fault_verify_gated_at(&root, Some((&wt, "run-1")), "system/faults/f.md", Some(5), &store, None).unwrap_err();
        assert!(err.contains("native host approval"), "{err}");
        assert!(!wt.join("where.txt").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_work_tree_faults_are_included_in_the_approval() {
        let root = std::env::temp_dir().join(format!("llmide-loop-worktree-faults-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("system")).unwrap();
        std::fs::create_dir_all(root.join("code/repo/.git")).unwrap();
        std::fs::create_dir_all(root.join("code/repo/system/faults")).unwrap();
        std::fs::write(root.join("system/loop.json"), cmd(r#"{"schemaVersion":2,"loops":[{"id":"l1","name":"L","config":{"stages":[{"id":"r1","name":"Regression","kind":"regressionSweep","enabled":true,"severity":"blocking","order":0}]}}]}"#)).unwrap();
        std::fs::write(root.join("code/repo/system/faults/f.md"), cmd("---\nverify: \"printf verified\"\nstatus: fixed\n---\n")).unwrap();
        let root = std::fs::canonicalize(root).unwrap();
        let rel = "code/repo/system/faults/f.md";
        let got = fault_commands(&root).unwrap();
        assert!(got.iter().any(|f| f.rel == rel), "the approval scan must see the working tree's faults: {got:?}");
        let store = ApprovalStore::new();
        let token = approve_stage(&store, &root, "r1");
        let r = run_fault_verify_gated(&root, rel, Some(5), &store, Some(&token)).unwrap();
        assert_eq!(r.stdout.trim_end(), "verified");
        let _ = std::fs::remove_dir_all(&root);
    }

    fn git(dir: &Path, args: &[&str]) {
        let ok = Command::new("git").arg("-C").arg(dir).args(args)
            .env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@t").env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@t")
            .output().map(|o| o.status.success()).unwrap_or(false);
        assert!(ok, "git {args:?} failed");
    }

    fn repo(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("llmide-loop-repo-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q"]);
        std::fs::write(dir.join("a.txt"), "committed\n").unwrap();
        std::fs::write(dir.join("b.txt"), "committed\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-q", "-m", "init"]);
        dir
    }

    // Unix only for now: these use file names Windows cannot create ('>', '*', '?') and the Loop revert belongs to the Windows
    // port (shell stages cannot start there yet; MASTER-PLAN S2 'Windows cargo test').

    /// Git output is hashed (a patch id), so bytes that are not UTF-8 must come back unchanged.
    #[cfg(unix)]
    #[test]
    fn guarded_git_output_keeps_bytes_that_are_not_utf8() {
        let dir = repo("rawbytes");
        std::fs::write(dir.join("latin1.txt"), b"caf\xe9\n").unwrap();
        let mut show = git_command();
        show.args(["hash-object", "-w", "latin1.txt"]);
        let id = String::from_utf8(run_git_guarded(&dir, show).unwrap().stdout).unwrap();
        let mut cat = git_command();
        cat.args(["cat-file", "blob", id.trim()]);
        assert_eq!(run_git_guarded(&dir, cat).unwrap().stdout, b"caf\xe9\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A repository set up with `git lfs install --local` runs Loop git (the CI-only LFS worktree test needs git-lfs
    /// installed, so this pins the guard itself); any other program under the same filter is still refused.
    #[test]
    fn the_guard_allows_a_local_lfs_setup_and_nothing_else_under_it() {
        let dir = repo("lfsguard");
        for (k, v) in [("filter.lfs.clean", "git-lfs clean -- %f"), ("filter.lfs.smudge", "git-lfs smudge -- %f"), ("filter.lfs.process", "git-lfs filter-process"), ("filter.lfs.required", "true"), ("lfs.url", "http://127.0.0.1:9/")] {
            git(&dir, &["config", k, v]);
        }
        guard_repo(&dir).unwrap();
        git(&dir, &["config", "filter.lfs.clean", "touch x"]);
        assert!(guard_repo(&dir).unwrap_err().contains("Loop will not run git"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn a_program_in_the_working_folder_does_not_shadow_path() {
        let root = project("shadow", "hostname");
        std::fs::write(root.join("hostname.bat"), "@echo planted\r\n").unwrap();
        let r = run_approved(&root, "s1", 10);
        assert!(!r.stdout.contains("planted"), "{r:?}");
        assert_eq!(r.exit_code, Some(0), "{r:?}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn timeout_kills_the_stage() {
        let root = project("timeout", if cfg!(windows) { "ping -n 6 127.0.0.1 >nul" } else { "sleep 5" });
        let r = run_approved(&root, "s1", 1);
        assert!(r.timed_out);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn timeout_kills_the_stage_and_its_grandchildren() {
        let pidfile = std::env::temp_dir().join(format!("llmide-loop-grandchild-{}.pid", std::process::id()));
        let _ = std::fs::remove_file(&pidfile);
        let root = project("grandchild", &format!("sleep 30 & echo $! > {}; wait", pidfile.display()));
        let r = run_approved(&root, "s1", 1);
        assert!(r.timed_out);
        let pid = std::fs::read_to_string(&pidfile).unwrap().trim().to_string();
        let alive = || Command::new("kill").args(["-0", &pid]).stderr(Stdio::null()).status().unwrap().success();
        let end = Instant::now() + Duration::from_secs(3);
        while Instant::now() < end && alive() {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!alive(), "grandchild {pid} survived the timeout");
        let _ = std::fs::remove_file(&pidfile);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn a_stage_that_backgrounds_a_process_still_returns_its_output_and_leaves_nothing_running() {
        let dir = std::env::temp_dir().join(format!("llmide-bg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let pidfile = dir.join("bg.pid");
        let command = format!("sleep 300 & echo $! > '{}'; echo printed; echo warned >&2", pidfile.display());
        let started = Instant::now();
        let r = run_command_at_gated(&dir, &command, Some(60), None, &|| false, &ExitGate::new()).unwrap();
        assert!(started.elapsed() < Duration::from_secs(10), "must not wait for the background process: {:?}", started.elapsed());
        assert_eq!(r.exit_code, Some(0));
        assert!(r.stdout.contains("printed"), "stdout lost: {r:?}");
        assert!(r.stderr.contains("warned"), "stderr lost: {r:?}");
        let pid: i32 = std::fs::read_to_string(&pidfile).unwrap().trim().parse().unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        // SAFETY: signal 0 only probes whether the pid exists.
        while unsafe { libc::kill(pid, 0) } == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(unsafe { libc::kill(pid, 0) } != 0, "the leftover background process is still running");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_caller_flag_cancels_and_the_loop_flag_is_not_read() {
        let stop = AtomicBool::new(true);
        let r = run_command_cancellable(&std::env::temp_dir(), &cmd("printf x"), Some(5), None, &stop).unwrap();
        assert!(r.cancelled && r.exit_code.is_none());
        let go = AtomicBool::new(false);
        let r = run_command_cancellable(&std::env::temp_dir(), &cmd("printf ran"), Some(5), None, &go).unwrap();
        assert_eq!(r.stdout.trim_end(), "ran");
    }

    /// A project that is itself a git repo (`a.txt` = "committed\n") with one saved shell stage `l1/s1`. Canonical.
    fn git_project(name: &str, command: &str) -> PathBuf {
        let root = project(name, command);
        git(&root, &["init", "-q"]);
        std::fs::write(root.join("a.txt"), "committed\n").unwrap();
        git(&root, &["add", "a.txt"]);
        git(&root, &["commit", "-q", "-m", "init"]);
        root.canonicalize().unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn app_exit_stops_a_running_stage_and_its_children_and_starts_none_after() {
        let dir = std::env::temp_dir();
        let gate = Arc::new(ExitGate::new());
        let pid_file = dir.join(format!("llmide-exit-gate-{}.pid", std::process::id()));
        let _ = std::fs::remove_file(&pid_file);
        // The stage leaves a grandchild behind (as `make` or `npm test` do) and then waits a long time.
        let command = format!("sleep 300 & echo $! > '{}'; wait", pid_file.display());
        let g = gate.clone();
        let d = dir.clone();
        let stage = std::thread::spawn(move || run_command_at_gated(&d, &command, Some(600), None, &|| false, &g).unwrap());
        let started = Instant::now();
        while !pid_file.exists() || std::fs::read_to_string(&pid_file).map(|s| s.trim().is_empty()).unwrap_or(true) {
            assert!(started.elapsed() < Duration::from_secs(10), "the stage never started");
            std::thread::sleep(Duration::from_millis(20));
        }
        let grandchild: i32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        let alive = |pid: i32| unsafe { libc::kill(pid, 0) == 0 };
        assert!(alive(grandchild));

        assert_eq!(gate.stop_all(Duration::from_secs(5)), 0, "the exit path waited until the stage was stopped");
        let run = stage.join().unwrap();
        assert!(run.cancelled && !run.timed_out);
        let gone = Instant::now();
        while alive(grandchild) && gone.elapsed() < Duration::from_secs(3) { std::thread::sleep(Duration::from_millis(20)); }
        assert!(!alive(grandchild), "the stage's own children are stopped with it, not left running after the app");

        // Nothing starts once the app is exiting.
        let late = run_command_at_gated(&dir, "printf late", Some(5), None, &|| false, &gate).unwrap();
        assert!(late.cancelled && late.stdout.is_empty());
        assert!(gate.groups.lock().unwrap().is_empty(), "a finished stage is no longer listed");
        // An exit that was called off (a failed update install) lets stages run again.
        gate.reopen();
        let again = run_command_at_gated(&dir, "printf again", Some(5), None, &|| false, &gate).unwrap();
        assert!(!again.cancelled);
        assert_eq!(again.stdout, "again");
        gate.request_stop();
        assert_eq!(gate.stop_all(Duration::from_millis(10)), 0);
        let _ = std::fs::remove_file(&pid_file);
    }

    #[test]
    fn a_reused_run_starts_uncancelled_and_a_bad_id_is_refused() {
        let key = "t-begin-reused";
        clear_cancel(key);
        request_cancel(key);
        assert!(loop_run_begin(key.to_string()).is_ok());
        assert!(!is_cancelled(key), "a Stop left from the run's end does not stop the run it resumes");
        assert!(loop_run_begin("../bad id".to_string()).is_err());
    }

    #[test]
    fn preparing_a_loop_run_clears_a_stop_left_from_its_last_run() {
        // The prepare fails afterwards (no project is open in tests): the clear runs before any worktree work.
        let key = "t-prep-slug";
        clear_cancel(key);
        request_cancel(key);
        let _ = tauri::async_runtime::block_on(crate::loop_worktree::loop_worktree_prepare(String::new(), key.to_string(), None, "t".to_string(), None, None));
        assert!(!is_cancelled(key), "the next run of this loop is not stopped by the last run's Stop");
    }

    #[cfg(unix)]
    #[test]
    fn stage_output_reaches_the_runs_own_sink_while_the_stage_is_still_running() {
        let dir = std::env::temp_dir();
        let seen: Arc<Mutex<Vec<(String, bool)>>> = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        let guard = watch_output("t-live-a", capped_sink(move |t, out| s.lock().unwrap().push((t.to_string(), out))));
        // The command prints, then keeps running: the text must arrive before it ends.
        let stage = std::thread::spawn({
            let dir = dir.clone();
            move || run_command_keyed(&dir, "printf early; sleep 2; printf late 1>&2", Some(20), "t-live-a").unwrap()
        });
        let started = Instant::now();
        while !seen.lock().unwrap().iter().any(|(t, out)| t.contains("early") && *out) {
            assert!(started.elapsed() < Duration::from_millis(1500), "the first output did not arrive while the stage was running");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!stage.is_finished(), "it arrived before the stage ended");
        let run = stage.join().unwrap();
        assert_eq!(run.stdout, "early");
        assert!(seen.lock().unwrap().iter().any(|(t, out)| t.contains("late") && !*out), "stderr is tagged as stderr");
        // Another run's stage sends nothing to this sink, and nothing is sent once the guard is gone.
        let before = seen.lock().unwrap().len();
        run_command_keyed(&dir, "printf other", Some(5), "t-live-b").unwrap();
        drop(guard);
        run_command_keyed(&dir, "printf after", Some(5), "t-live-a").unwrap();
        assert_eq!(seen.lock().unwrap().len(), before);
    }

    #[test]
    fn live_output_is_cut_once_so_a_chatty_stage_cannot_flood_the_screen() {
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        let sink = capped_sink(move |t, _| s.lock().unwrap().push(t.to_string()));
        let chunk = "x".repeat(64 * 1024);
        for _ in 0..10 { sink(&chunk, true); }
        let got = seen.lock().unwrap();
        assert_eq!(got.iter().filter(|t| t.starts_with('x')).count(), 4, "four 64 KB chunks reach the cap");
        assert_eq!(got.iter().filter(|t| t.contains("live output is cut here")).count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_dying_app_kills_the_running_stage_groups_at_once() {
        let dir = std::env::temp_dir();
        let gate = Arc::new(ExitGate::new());
        let g = gate.clone();
        let stage = std::thread::spawn(move || run_command_at_gated(&dir, "sleep 300", Some(600), None, &|| false, &g).unwrap());
        let started = Instant::now();
        while gate.groups.lock().unwrap().is_empty() {
            assert!(started.elapsed() < Duration::from_secs(10), "the stage never started");
            std::thread::sleep(Duration::from_millis(10));
        }
        let pid = gate.groups.lock().unwrap()[0] as libc::pid_t;
        // The panic hook's call: no waiting, no stage-thread poll involved in the kill itself.
        gate.kill_now();
        let gone = Instant::now();
        while unsafe { libc::killpg(pid, 0) } == 0 && gone.elapsed() < Duration::from_secs(3) { std::thread::sleep(Duration::from_millis(10)); }
        assert_ne!(unsafe { libc::killpg(pid, 0) }, 0, "the stage's process group is gone");
        // The stage call returns (killed by the signal, so no exit code) instead of running on.
        assert_eq!(stage.join().unwrap().exit_code, None);
    }

    #[test]
    fn a_main_tree_call_is_refused_once_the_project_changed() {
        let a = Path::new("/projects/a");
        // Same project (a trailing separator is not a different project): allowed.
        assert!(check_expected_root(None, a, Some("/projects/a")).is_ok());
        assert!(check_expected_root(None, a, Some("/projects/a/")).is_ok());
        // The user opened project B mid-run: the run's snapshot is A's, so nothing may be read or reverted in B.
        let err = check_expected_root(None, Path::new("/projects/b"), Some("/projects/a")).unwrap_err();
        assert!(err.message.contains("the project changed"), "{}", err.message);
        assert!(check_expected_root(None, Path::new("/projects/ab"), Some("/projects/a")).is_err(), "a prefix is not the same project");
        // The scheduler's spelling of a Windows root (separators normalised) is still the same project.
        let win = Path::new(r"\\?\C:\Users\me\proj");
        assert!(check_expected_root(None, win, Some("//?/C:/Users/me/proj")).is_ok());
        assert!(check_expected_root(None, win, Some(r"\\?\C:\Users\me\proj\")).is_ok());
        assert!(check_expected_root(None, win, Some("//?/C:/Users/me/other")).is_err());
        // No expectation given (an older caller): unchanged behaviour.
        assert!(check_expected_root(None, Path::new("/projects/b"), None).is_ok());
        // A worktree run is pinned by its id, whatever project is active.
        assert!(check_expected_root(Some("run-1"), Path::new("/projects/b"), Some("/projects/a")).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn a_lint_fix_is_refused_in_the_main_work_root_before_any_approval() {
        let root = git_project("fix-no-run", "ruff check .");
        let store = ApprovalStore::new();
        // No token and no run: the refusal comes first, so nothing is approved, authorised or run in the main folder.
        let err = run_stage_gated_at(&root, None, "s1", Some("l1"), Some(10), &store, None, true).unwrap_err();
        assert!(err.contains("runs only in a Factory run's worktree"), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn work_root_for_run_uses_worktree_not_active_root() {
        let root = git_project("run-root", "cat a.txt");
        let info = crate::loop_worktree::prepare_in(&root, &root, "t5-root", None, "task").unwrap();
        let (project, work) = root_for(Some("t5-root")).unwrap();
        assert_eq!(project, root, "the run's own project, whatever project is active");
        assert_eq!(work, PathBuf::from(&info.worktree));
        assert_ne!(work, work_root(&root), "not the project's main work root");
        // The main tree is edited; the run's stage and changed paths see only the worktree.
        std::fs::write(root.join("a.txt"), "main edit\n").unwrap();
        assert_eq!(run_changes_for(Some("t5-root"), None, false).unwrap(), vec![".factory/TASK.md".to_string()]);
        let store = ApprovalStore::new();
        let token = approve_stage(&store, &root, "s1"); // minted for the project, as the Loop page does today
        let r = run_stage_gated_at(&project, Some((work.as_path(), "t5-root")), "s1", Some("l1"), Some(10), &store, Some(&token), false).unwrap();
        assert_eq!(r.stdout.trim_end(), "committed", "the approved command ran in the worktree");
        let legacy = run_stage_gated(&root, "s1", Some("l1"), Some(10), &store, Some(&token)).unwrap();
        assert_eq!(legacy.stdout.trim_end(), "main edit", "no run id: the main work root, unchanged");
        // A run still needs the approval: no token, nothing runs.
        assert!(run_stage_gated_at(&project, Some((work.as_path(), "t5-root")), "s1", Some("l1"), Some(10), &store, None, false).unwrap_err().contains("native host approval"));
        assert!(root_for(Some("../x")).is_err());
        crate::loop_worktree::remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn cancel_one_run_leaves_other_running() {
        // Unique keys only: "" is the legacy key other tests run under, so this test never cancels it.
        for k in ["t5-cancel-a", "t5-cancel-b", "t5-cancel-c"] {
            clear_cancel(k);
        }
        loop_cancel(Some("t5-cancel-a".to_string()));
        assert!(is_cancelled("t5-cancel-a"));
        assert!(!is_cancelled("t5-cancel-b"), "Stop on one run never stops another");
        let dir = std::env::temp_dir();
        let a = run_command_keyed(&dir, "printf a", Some(5), "t5-cancel-a").unwrap();
        assert!(a.cancelled && a.exit_code.is_none(), "{a:?}");
        let b = run_command_keyed(&dir, "printf b", Some(5), "t5-cancel-b").unwrap();
        assert_eq!(b.stdout.trim_end(), "b");
        assert!(!b.cancelled);
        // Mid-run: cancelling run c stops c, and a run on b started at the same time finishes.
        let slow_b = std::thread::spawn(|| run_command_keyed(&std::env::temp_dir(), "sleep 1; printf done", Some(10), "t5-cancel-b").unwrap());
        let slow_c = std::thread::spawn(|| run_command_keyed(&std::env::temp_dir(), "sleep 5", Some(10), "t5-cancel-c").unwrap());
        std::thread::sleep(Duration::from_millis(300));
        let started = Instant::now();
        loop_cancel(Some("t5-cancel-c".to_string()));
        let c = slow_c.join().unwrap();
        assert!(c.cancelled && started.elapsed() < Duration::from_secs(4), "{c:?}");
        let b = slow_b.join().unwrap();
        assert!(!b.cancelled && b.stdout.trim_end() == "done", "{b:?}");
        // An id that is not a run id is ignored, never stored.
        loop_cancel(Some("../bad id".to_string()));
        assert!(!is_cancelled("../bad id"));
        for k in ["t5-cancel-a", "t5-cancel-b", "t5-cancel-c"] {
            clear_cancel(k);
        }
        assert!(!is_cancelled("t5-cancel-a"));
    }

    #[cfg(unix)]
    #[test]
    fn revert_with_run_id_touches_only_worktree() {
        let root = git_project("run-revert", "printf ok");
        let info = crate::loop_worktree::prepare_in(&root, &root, "t5-revert", None, "task").unwrap();
        let wt = PathBuf::from(&info.worktree);
        std::fs::write(root.join("a.txt"), "user edit in main\n").unwrap();
        std::fs::write(wt.join("a.txt"), "agent edit in worktree\n").unwrap();
        std::fs::write(wt.join("new.txt"), "agent new\n").unwrap();
        revert_paths_for(Some("t5-revert"), None, &["a.txt".to_string(), "new.txt".to_string()], &["new.txt".to_string()]).unwrap();
        assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "committed\n");
        assert!(!wt.join("new.txt").exists());
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "user edit in main\n", "the same path in the main tree is unchanged");
        assert!(revert_paths_for(Some("../x"), None, &["a.txt".to_string()], &[]).is_err());
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "user edit in main\n");
        crate::loop_worktree::remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn regression_stage_refuses_in_a_worktree_run() {
        let root = git_project("run-regression", "cat a.txt");
        std::fs::write(root.join("system/loop.json"), r#"{"schemaVersion":2,"loops":[{"id":"l1","name":"L","config":{"stages":[{"id":"r1","name":"Regression","kind":"regressionSweep","enabled":true,"severity":"blocking","order":0}]}}]}"#).unwrap();
        let info = crate::loop_worktree::prepare_in(&root, &root, "t5-reg", None, "task").unwrap();
        let work = PathBuf::from(&info.worktree);
        let store = ApprovalStore::new();
        let err = run_stage_gated_at(&root, Some((work.as_path(), "t5-reg")), "r1", Some("l1"), Some(10), &store, None, false).unwrap_err();
        assert!(err.contains("cannot run in a factory worktree"), "{err}");
        crate::loop_worktree::remove_in(&info).unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

}
