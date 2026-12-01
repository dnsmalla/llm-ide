//! Loop jobs: the long-running stage, fault-verify and environment-setup commands, run by the core for both the desktop
//! host and the SSH helper.
//!
//! Every job re-reads its command from the project's files and refuses to run it when the command's SHA-256 is not the
//! one the caller approved (`approval_stale`). The host checks its native approval before it calls in, but the file can
//! change between the approval and the run, so the core compares the hash again at the moment it would run the command.
//!
//! NOTE: the helper cannot show a native dialog, so the approval itself stays on the Mac; this module only enforces that
//! the command text is still the approved one.

#[cfg(test)]
#[path = "jobs_tests.rs"]
mod tests;

use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::commands::to_value;
use crate::graph_gen::{GraphSpec, JOB_TIMEOUT_SECS};
use crate::graph_gen::GraphTools;
use crate::loops::env_cache::{apply_env, prepare_with, EnvCacheSpec, SetupHooks, DEFAULT_SETUP_TIMEOUT_SECS};
use crate::loops::exec::{run_stage_with, OutputSink, ShellEnv, StageHooks, StageRun, DEFAULT_TIMEOUT_SECS};
use crate::loops::lint;
use crate::loops::spec::{command_hash, fault_verify_command_in, has_fixed_faults, resolve_stage, walk_faults, work_root, REGRESSIONS_DIR};
use crate::loops::worktree::{resolve_in, RunInfo};
use crate::paths::checked_root;
use crate::FsError;

/// What a job runs. `Stage` is a `shellCommand` stage (or the Regression sweep), `Fault` a fault report's `verify:`
/// command, `Env` the environment cache's setup command, and `Graph` a GraphKit generation (see [`run_graph_job`]).
/// The wire form is the lower-case name (`"stage"`, `"fault"`, `"env"`, `"graph"`), the same word the `loop_spec`
/// command takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JobKind {
    Stage,
    Fault,
    Env,
    Graph,
}

/// One job as the caller asked for it. Fields that a kind does not use are empty strings (or `None`), so the caller
/// can build every kind from the same JSON shape. Keys are camelCase, as the UI and the other Loop commands send them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobReq {
    pub kind: JobKind,
    /// `Stage` only: the stage id in `system/loop.json`.
    #[serde(default)]
    pub stage_id: String,
    /// `Stage` (optional, first match when empty) and `Env` (required): the loop id.
    #[serde(default)]
    pub loop_id: String,
    /// `Fault` only: the project-relative path of the fault report.
    #[serde(default)]
    pub rel: String,
    /// The run whose worktree the job runs in. `None` is the legacy work root of the project.
    #[serde(default)]
    pub run_id: Option<String>,
    /// Lower-case SHA-256 of the command text the caller approved. Required for `Stage` and `Fault`. `Env` may omit it:
    /// the setup command is checked only on a cache miss, so a host that holds no grant sends none, and a hit still
    /// runs; a miss without the hash is refused with `approval_stale`.
    #[serde(default)]
    pub expected_hash: Option<String>,
    /// `Stage` only: run the linter's auto-fixer (`lint::fix_command`) instead of the command. The hash above still pins
    /// the ORIGINAL command, which is what the caller was approved for.
    #[serde(default)]
    pub fix: bool,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
    /// `Graph` only: what to generate. Absent for the other kinds, so an older caller's request decodes unchanged.
    #[serde(default)]
    pub graph: Option<GraphSpec>,
}

/// The `code` of a job refused because its command changed after it was approved.
pub const APPROVAL_STALE: &str = "approval_stale";

/// The text the UI shows for a refused job. The host displays it as-is, so it must say what to do next.
pub const APPROVAL_STALE_MESSAGE: &str = "This command changed after it was approved. Approve it again.";

/// The timeout a job runs under, in seconds: its own, or its kind's default, clamped to a day. This is the one place
/// the default is decided; the job runs with it and the SSH host waits for the job's result with it plus a grace.
pub fn job_timeout_secs(kind: JobKind, timeout_secs: Option<u64>) -> u64 {
    let default = match kind {
        JobKind::Env => DEFAULT_SETUP_TIMEOUT_SECS,
        JobKind::Stage | JobKind::Fault => DEFAULT_TIMEOUT_SECS,
        JobKind::Graph => JOB_TIMEOUT_SECS,
    };
    timeout_secs.unwrap_or(default).clamp(1, 86_400)
}

/// Key of a running job in the cancel and output registries: one per run and kind, so Stop on one run never stops another.
pub fn job_key(req: &JobReq) -> String {
    let run = req.run_id.as_deref().unwrap_or("");
    let tail = match req.kind {
        JobKind::Stage => req.stage_id.clone(),
        JobKind::Fault => format!("fault:{}", req.rel),
        JobKind::Env => "env".to_string(),
        JobKind::Graph => format!("graph:{}", req.graph.as_ref().map_or("", |g| g.mode.as_str())),
    };
    format!("{run}:{tail}")
}

/// Runs one job. Returns a `StageRun` (Stage, Fault) or an `EnvPrepare` (Env) as JSON. `cancel` stops the command; the
/// output goes to `sink` as it arrives. Errors carry the code `loop_failed`, or `approval_stale` on a hash mismatch.
pub fn run_job(root: &Path, req: &JobReq, env: &ShellEnv, sink: Option<OutputSink>, cancel: &AtomicBool) -> Result<Value, FsError> {
    match req.kind {
        JobKind::Stage => run_stage_job(root, req, env, sink, cancel),
        JobKind::Fault => run_fault_job(root, req, env, sink, cancel),
        JobKind::Env => run_env_job(root, req, env, sink, cancel),
        // A graph job needs the GraphKit tools, which only the helper knows where to find; it goes through run_graph_job.
        JobKind::Graph => fail("a graph job runs through the graph generator, not the Loop job runner"),
    }
}

/// Runs a `Graph` job with the GraphKit tools the caller found in its bundle. The result is the generated graph's
/// `{path, nodes, edges}`. `timeout_secs` is the job's own limit, the same one the host waits on.
pub fn run_graph_job(root: &Path, req: &JobReq, tools: &GraphTools, cancel: &AtomicBool) -> Result<Value, FsError> {
    let timeout = Duration::from_secs(job_timeout_secs(JobKind::Graph, req.timeout_secs));
    crate::graph_gen::run_graph_job(root, req.graph.as_ref(), tools, timeout, cancel)
}

/// Wraps a core error text in the code the UI shows for a failed Loop command.
pub(crate) fn loop_failed(message: String) -> FsError {
    FsError { code: "loop_failed", message }
}

fn fail<T>(message: &str) -> Result<T, FsError> {
    Err(loop_failed(message.to_string()))
}

/// Refuses a command whose text is no longer the approved one.
fn check_hash(command: &str, expected_hash: Option<&str>) -> Result<(), FsError> {
    if expected_hash.is_some_and(|expected| command_hash(command) == expected) {
        return Ok(());
    }
    Err(FsError { code: APPROVAL_STALE, message: APPROVAL_STALE_MESSAGE.to_string() })
}

/// The loop id a stage read takes: `None` means the first stage with the id across the file (older callers).
fn opt(text: &str) -> Option<&str> {
    if text.is_empty() { None } else { Some(text) }
}

/// The folder a job runs in: the run's worktree, or the project's legacy work root when no run is named. The project
/// is canonical and the folder must resolve, as the host's approval is bound to these exact paths.
fn job_work(root: &Path, run_id: Option<&str>) -> Result<PathBuf, FsError> {
    match run_id {
        Some(id) => Ok(PathBuf::from(run_info(root, id)?.worktree)),
        None => {
            let project = checked_root(root)?;
            std::fs::canonicalize(work_root(&project))
                .map_err(|e| loop_failed(format!("cannot resolve the Loop working folder: {e}")))
        }
    }
}

fn run_info(root: &Path, run_id: &str) -> Result<RunInfo, FsError> {
    resolve_in(root, run_id).map_err(loop_failed)
}

/// Runs a shell command in `work` with the per-worktree environment applied, stopped only by `cancel`.
pub(crate) fn run_shell(work: &Path, command: &str, env: &ShellEnv, timeout_secs: Option<u64>, sink: Option<OutputSink>, cancel: &AtomicBool) -> Result<StageRun, String> {
    let stop = || cancel.load(Ordering::SeqCst);
    // The environment cache puts the run's prepared tools on PATH; without this hook a stage in the helper would not
    // find them, while the host's own runner applies it.
    let prepare = |cmd: &mut Command| apply_env(work, cmd);
    let started = |_: u32| {};
    run_stage_with(work, command, env, timeout_secs, sink, &StageHooks { stop: &stop, prepare: &prepare, started: &started })
}

fn run_stage_job(root: &Path, req: &JobReq, env: &ShellEnv, sink: Option<OutputSink>, cancel: &AtomicBool) -> Result<Value, FsError> {
    let spec = resolve_stage(root, &req.stage_id, opt(&req.loop_id)).map_err(loop_failed)?;
    if spec.kind == "regressionSweep" {
        // The sweep is deterministic and needs no approval. It reads the project's own fault reports, so it cannot run
        // in a worktree.
        if req.run_id.is_some() {
            return fail("Regression stages cannot run in a factory worktree");
        }
        return to_value(&run_regression(root)?);
    }
    if spec.kind != "shellCommand" {
        return fail("only shellCommand and regressionSweep stages can run in this slice");
    }
    if spec.command.is_empty() {
        return fail("this stage has no command");
    }
    // A lint fix edits files: it runs only in a Factory run's own worktree, never in the main work root.
    if req.fix && req.run_id.is_none() {
        return fail("a lint auto-fix runs only in a Factory run's worktree");
    }
    check_hash(&spec.command, req.expected_hash.as_deref())?;
    let Some(command) = (if req.fix { lint::fix_command(&spec.command) } else { Some(spec.command.clone()) }) else {
        return fail("this stage has no auto-fixer");
    };
    let work = job_work(root, req.run_id.as_deref())?;
    let run = run_shell(&work, &command, env, Some(job_timeout_secs(req.kind, req.timeout_secs)), sink, cancel).map_err(loop_failed)?;
    to_value(&run)
}

fn run_fault_job(root: &Path, req: &JobReq, env: &ShellEnv, sink: Option<OutputSink>, cancel: &AtomicBool) -> Result<Value, FsError> {
    if req.rel.is_empty() {
        return fail("a fault verify needs the path of its fault report");
    }
    let command = fault_verify_command_in(root, &req.rel).map_err(loop_failed)?;
    check_hash(&command, req.expected_hash.as_deref())?;
    let work = job_work(root, req.run_id.as_deref())?;
    let run = run_shell(&work, &command, env, Some(job_timeout_secs(req.kind, req.timeout_secs)), sink, cancel).map_err(loop_failed)?;
    to_value(&run)
}

fn run_env_job(root: &Path, req: &JobReq, env: &ShellEnv, sink: Option<OutputSink>, cancel: &AtomicBool) -> Result<Value, FsError> {
    let Some(run_id) = req.run_id.as_deref() else {
        return fail("invalid run id");
    };
    let info = run_info(root, run_id)?;
    // Set only when the approval check refused; prepare_with reports every refusal as a String, so this tells the
    // stale case apart from a failed restore.
    let stale = Cell::new(false);
    let authorize = |spec: &EnvCacheSpec, _project: &Path, _work: &Path| -> Result<(), String> {
        if req.expected_hash.as_deref().is_some_and(|expected| command_hash(&spec.setup) == expected) {
            return Ok(());
        }
        stale.set(true);
        Err(APPROVAL_STALE_MESSAGE.to_string())
    };
    let run = |work: &Path, command: &str, timeout: Option<u64>| run_shell(work, command, env, timeout, sink.clone(), cancel);
    let hooks = SetupHooks { begin: &|| {}, authorize: &authorize, run: &run };
    let timeout = Some(job_timeout_secs(req.kind, req.timeout_secs));
    let prepared = prepare_with(root, Path::new(&info.worktree), &req.loop_id, timeout, &hooks);
    match prepared {
        Ok(prep) => to_value(&prep),
        Err(_) if stale.get() => Err(FsError { code: APPROVAL_STALE, message: APPROVAL_STALE_MESSAGE.to_string() }),
        Err(e) => Err(loop_failed(e)),
    }
}

/// The Regression sweep: passes when no fixed fault and no regression check is pending (the agent-driven re-check is
/// not ported, so a pending one is refused rather than reported green).
pub fn run_regression(root: &Path) -> Result<StageRun, FsError> {
    let project = checked_root(root)?;
    if has_fixed_faults(&project.join("system").join("faults"), 0) {
        return fail("the Regression sweep has fixed faults to re-ask; the native regression/agent slice is not ported yet");
    }
    let (mut checks, mut budget) = (Vec::new(), 0usize);
    if walk_faults(&project.join(REGRESSIONS_DIR), REGRESSIONS_DIR, 0, &mut checks, &mut budget).map_or(true, |_| !checks.is_empty()) {
        return fail("the Regression sweep has regression checks to run; run it from the Loop page");
    }
    Ok(StageRun {
        exit_code: Some(0), stdout: "No fixed faults to re-check.".into(), stderr: String::new(),
        timed_out: false, cancelled: false, duration_ms: 0,
    })
}
