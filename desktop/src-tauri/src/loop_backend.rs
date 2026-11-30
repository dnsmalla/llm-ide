//! Where the Loop's host commands run: on this computer, or on the SSH server's helper.
//!
//! The Loop commands in `loop_runner`, `loop_worktree` and `loop_env_cache` keep their local bodies. [`switch`] picks
//! the body by backend, so the local path is unchanged. In SSH mode the same command runs on the helper: a short
//! command is one request ([`remote_short`]), and a long job (stage, fault verify, environment setup) is one
//! `loop_job_start` whose output and result come back as events ([`remote_job`]).
//!
//! Approval stays on this computer. The helper only checks that the command it runs still hashes to the value the
//! host approved (`expected_hash`), the same check the local runner makes.
//!
//! NOTE: a helper older than [`LOOP_PROTOCOL`] answers the Explorer but has no Loop commands. Every Loop call checks
//! that first and fails with `workspace_version` before anything is sent, so the Explorer keeps working.

#[cfg(test)]
#[path = "loop_backend_tests.rs"]
mod tests;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use llmide_workspace_core::loops::env_cache::{EnvPrepare, ENV_CACHE_STAGE_ID};
use llmide_workspace_core::loops::exec::{OutputSink, StageRun};
use llmide_workspace_core::loops::jobs::{job_key, JobKind, JobReq};
use llmide_workspace_core::loops::spec::normalized_rel;
use llmide_workspace_core::wire::{BUSY_CODE, CMD_LOOP_CANCEL, CMD_LOOP_JOB_START};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::confirm::herr;
use crate::fs_ops::{FsError, R};
use crate::loop_approval::ApprovalStore;
use crate::loop_runner::request_cancel;
use crate::ssh_workspace::{decode_error, lost};
use crate::workspace_backend::{is_ssh_mode, on_blocking, on_remote, Connector, Remote};

/// What the user sees when the server link has no pinned host key, so no identity can bind an approval.
const RECONNECT_MESSAGE: &str = "Connect to the server again before running a Loop.";
const BAD_ANSWER_CODE: &str = "bad_response";
const BAD_ANSWER_MESSAGE: &str = "The server sent an answer this app does not understand.";
/// How often a waiting job checks that its channel is still up. A dropped link ends the wait within this.
const JOB_POLL: Duration = Duration::from_millis(250);

/// One job the helper is running, keyed by its `job_key`. Its output goes to `sink` and its result to `done`.
/// `id` tells two jobs with the same key apart, so a finished job cannot remove the next one's entry.
struct Running {
    id: u64,
    sink: Option<OutputSink>,
    done: mpsc::Sender<Result<Value, FsError>>,
}

static NEXT_JOB: AtomicU64 = AtomicU64::new(1);

/// The jobs waiting for their result. Filled before `loop_job_start` is sent, because output can arrive right after
/// the start reply and a job that is not registered yet would lose it.
static RUNNING: LazyLock<Mutex<HashMap<String, Running>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn running() -> MutexGuard<'static, HashMap<String, Running>> {
    RUNNING.lock().unwrap_or_else(|p| p.into_inner())
}

/// Removes a job from [`RUNNING`] on every way out of [`remote_job`], unless a later job has taken its key.
struct Registered(String, u64);

impl Drop for Registered {
    fn drop(&mut self) {
        let mut jobs = running();
        if jobs.get(&self.0).is_some_and(|job| job.id == self.1) {
            jobs.remove(&self.0);
        }
    }
}

/// The identity an approval is bound to in SSH mode: the server's key and the pinned host key. `None` on this
/// computer, where grants keep their existing binding. Refused when the link has no pinned host key, because a grant
/// bound to an empty key would match any server.
pub fn backend_identity() -> Result<Option<String>, String> {
    if !is_ssh_mode() {
        return Ok(None);
    }
    identity_text(crate::CORE.get().and_then(|host| host.ssh_link_identity())).map(Some)
}

/// The identity text for a link's `(server key, host key fingerprint)`. Split out so the pin rule is testable
/// without a live link.
fn identity_text(link: Option<(String, String)>) -> Result<String, String> {
    match link {
        Some((server, fingerprint)) if !fingerprint.is_empty() => Ok(format!("ssh:{server}#{fingerprint}")),
        _ => Err(RECONNECT_MESSAGE.to_string()),
    }
}

/// Runs `local` on this computer, or `remote` on the open server folder when SSH mode is on. A server failure reaches
/// the screen as its message, the text a Loop command has always shown.
pub(crate) async fn switch<T: Send + 'static>(
    local: impl FnOnce() -> Result<T, String> + Send + 'static,
    remote: impl FnOnce(&Remote, &dyn Connector) -> Result<T, FsError> + Send + 'static,
) -> Result<T, String> {
    if is_ssh_mode() {
        return on_remote(remote).await.map_err(|e| e.message);
    }
    on_blocking(local).await?
}

/// One short Loop command on the helper, its answer decoded as `T`.
pub(crate) fn remote_short<T: DeserializeOwned>(remote: &Remote, connector: &dyn Connector, cmd: &str, args: Value) -> R<T> {
    decode(remote.loop_call(connector, cmd, args)?)
}

/// Decodes a helper answer; one that does not fit the expected shape is the app's `bad_response`.
pub(crate) fn decode<T: DeserializeOwned>(value: Value) -> R<T> {
    serde_json::from_value(value).map_err(|_| herr(BAD_ANSWER_CODE, BAD_ANSWER_MESSAGE))
}

/// The host's approval inputs for one remote run: the store, the token the user's dialog minted, the identity the
/// grant is bound to (`None` on this computer), and the time the grant is checked against.
pub(crate) struct Grant<'a> {
    pub store: &'a ApprovalStore,
    pub token: Option<&'a str>,
    pub backend: Option<&'a str>,
    pub now: u64,
}

/// A saved command as the helper reads it from the project's files: its text and hash, and the names the approval
/// dialog shows. The names are optional so an older helper that omits them still decodes.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteSpec {
    pub command: String,
    pub hash: String,
    #[serde(default)]
    pub loop_id: Option<String>,
    #[serde(default)]
    pub loop_name: Option<String>,
    #[serde(default)]
    pub stage_name: Option<String>,
}

/// Turns a grant check's text into the error a Loop run returns.
pub(crate) fn approval_error(message: String) -> FsError {
    herr("loop_failed", message)
}

/// The two paths an approval is bound to, named by the server: the open project and the Loop's work folder. The
/// host never reads them from its own disk in SSH mode.
pub(crate) fn approval_roots(remote: &Remote, connector: &dyn Connector) -> R<(PathBuf, PathBuf)> {
    let folder = remote.folder().ok_or_else(|| herr("no_project", "no project is open"))?;
    let work: String = remote_short(remote, connector, "loop_work_root", json!({}))?;
    Ok((PathBuf::from(folder.root), PathBuf::from(work)))
}

/// Runs one saved shell stage on the server after the host approved its exact command. The grant is checked here,
/// before anything is sent; the helper then refuses with `approval_stale` if the file changed since.
pub(crate) fn remote_stage(remote: &Remote, connector: &dyn Connector, grant: &Grant<'_>, stage_id: &str, loop_id: Option<&str>, run_id: Option<&str>, timeout_secs: Option<u64>, sink: Option<OutputSink>) -> R<StageRun> {
    let saved: RemoteSpec = remote_short(remote, connector, "loop_spec", json!({"kind": "stage", "stageId": stage_id, "loopId": loop_id}))?;
    if saved.command.is_empty() {
        return Err(herr("loop_failed", "this stage has no command"));
    }
    let token = grant.token.ok_or_else(|| herr("loop_failed", "this shell stage needs a native host approval before it can run"))?;
    let loop_id = saved.loop_id.clone().ok_or_else(|| herr("loop_failed", "this stage's loop could not be read on the server"))?;
    let (project, work) = approval_roots(remote, connector)?;
    grant.store.authorize_stage_at(token, &project, &work, &loop_id, stage_id, &saved.command, grant.backend, grant.now).map_err(approval_error)?;
    let req = JobReq {
        kind: JobKind::Stage,
        stage_id: stage_id.to_string(),
        loop_id,
        rel: String::new(),
        run_id: run_id.map(str::to_string),
        expected_hash: saved.hash,
        timeout_secs,
    };
    decode(remote_job(remote, connector, &req, sink)?)
}

/// Runs one fault report's `verify:` command on the server after the host approved it for this path.
pub(crate) fn remote_fault(remote: &Remote, connector: &dyn Connector, grant: &Grant<'_>, rel: &str, run_id: Option<&str>, timeout_secs: Option<u64>) -> R<StageRun> {
    let saved: RemoteSpec = remote_short(remote, connector, "loop_spec", json!({"kind": "fault", "rel": rel}))?;
    let token = grant.token.ok_or_else(|| herr("loop_failed", "this fault verify command needs a native host approval before it can run"))?;
    let key = normalized_rel(rel).map_err(approval_error)?;
    let (project, work) = approval_roots(remote, connector)?;
    grant.store.authorize_fault_at(token, &project, &work, &key, &saved.command, grant.backend, grant.now).map_err(approval_error)?;
    let req = JobReq {
        kind: JobKind::Fault,
        stage_id: String::new(),
        loop_id: String::new(),
        rel: rel.to_string(),
        run_id: run_id.map(str::to_string),
        expected_hash: saved.hash,
        timeout_secs,
    };
    decode(remote_job(remote, connector, &req, None)?)
}

/// Makes a run's environment ready on the server. The host's approval is required up front, even when the cache
/// would hit, because the helper cannot ask the host mid-run; a run without a token is refused before anything starts.
pub(crate) fn remote_env(remote: &Remote, connector: &dyn Connector, grant: &Grant<'_>, loop_id: &str, run_id: &str, timeout_secs: Option<u64>) -> R<EnvPrepare> {
    let saved: RemoteSpec = remote_short(remote, connector, "loop_spec", json!({"kind": "env", "loopId": loop_id}))?;
    let token = grant.token.ok_or_else(|| herr("loop_failed", "the environment setup needs a native host approval before it can run"))?;
    let (project, work) = approval_roots(remote, connector)?;
    grant.store.authorize_stage_at(token, &project, &work, loop_id, ENV_CACHE_STAGE_ID, &saved.command, grant.backend, grant.now).map_err(approval_error)?;
    let req = JobReq {
        kind: JobKind::Env,
        stage_id: String::new(),
        loop_id: loop_id.to_string(),
        rel: String::new(),
        run_id: Some(run_id.to_string()),
        expected_hash: saved.hash,
        timeout_secs,
    };
    decode(remote_job(remote, connector, &req, None)?)
}

/// The payload the screen gets for one line of a stage's output. Its shape is the `loop-stage-output` event's.
pub(crate) fn output_payload(stage_id: &str, run_id: Option<&str>, stdout: bool, text: &str) -> Value {
    json!({"stageId": stage_id, "runId": run_id, "stream": if stdout { "stdout" } else { "stderr" }, "text": text})
}

/// Runs one job on the helper and waits for its result. `sink` gets each output line as it arrives. The result is the
/// job's `StageRun` or `EnvPrepare` JSON, or the helper's error. A job whose key is already running is refused, so
/// two waiters never share one result.
pub(crate) fn remote_job(remote: &Remote, connector: &dyn Connector, req: &JobReq, sink: Option<OutputSink>) -> R<Value> {
    let client = remote.loop_client(connector)?;
    let key = job_key(req);
    let (done, outcome) = mpsc::channel();
    let id = NEXT_JOB.fetch_add(1, Ordering::SeqCst);
    {
        let mut jobs = running();
        if jobs.contains_key(&key) {
            return Err(herr(BUSY_CODE, "This Loop step is already running."));
        }
        jobs.insert(key.clone(), Running { id, sink, done });
    }
    let _registered = Registered(key.clone(), id);
    let started = remote.settle(client.call(CMD_LOOP_JOB_START, json!({"req": req}), None))?;
    if started.get("key").and_then(Value::as_str) != Some(key.as_str()) {
        return Err(herr(BAD_ANSWER_CODE, BAD_ANSWER_MESSAGE));
    }
    loop {
        match outcome.recv_timeout(JOB_POLL) {
            Ok(result) => return result,
            Err(RecvTimeoutError::Timeout) if client.is_closed() => {
                // A result that landed just before the channel closed still counts; anything else is a lost job.
                return outcome.try_recv().unwrap_or_else(|_| Err(lost()));
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return Err(lost()),
        }
    }
}

/// Routes one `loop_output` or `loop_done` event (the Loop subscription's sink, run on the reader thread). An output
/// line carries `text`; a result carries `ok` or `error`. Neither lock is held while a sink runs.
pub(crate) fn route_event(data: Value) {
    let Some(key) = data.get("key").and_then(Value::as_str) else {
        return;
    };
    if let Some(text) = data.get("text").and_then(Value::as_str) {
        let sink = running().get(key).and_then(|job| job.sink.clone());
        if let Some(sink) = sink {
            let stdout = data.get("stream").and_then(Value::as_str) == Some("stdout");
            sink(text, stdout);
        }
        return;
    }
    let job = running().remove(key);
    if let Some(job) = job {
        // The waiting job may already have given up; then nothing is listening and the result is dropped.
        let _ = job.done.send(done_result(&data));
    }
}

/// The result a `loop_done` event carries: its `ok` value, or the helper's error.
fn done_result(data: &Value) -> Result<Value, FsError> {
    match data.get("error") {
        Some(error) => Err(decode_error(error)),
        None => Ok(data.get("ok").cloned().unwrap_or(Value::Null)),
    }
}

/// Stop for one run: sets the local cancel flag for `run_key` (a run id, or `""`) and, in SSH mode, sends
/// `loop_cancel` for each job of that run the helper is running. Nothing starts a helper just to stop a job.
pub(crate) fn cancel(run_key: &str) {
    request_cancel(run_key);
    if is_ssh_mode() {
        cancel_remote_jobs(Some(crate::workspace_backend::remote()), run_key);
    }
}

/// Sends `loop_cancel` for every running job whose key belongs to `run_key`. Returns how many were sent.
pub(crate) fn cancel_remote_jobs(remote: Option<&Remote>, run_key: &str) -> usize {
    let Some(client) = remote.and_then(Remote::live_client) else {
        return 0;
    };
    let prefix = format!("{run_key}:");
    let keys: Vec<String> = running().keys().filter(|key| key.starts_with(&prefix)).cloned().collect();
    for key in &keys {
        let _ = client.call(CMD_LOOP_CANCEL, json!({"key": key}), None);
    }
    keys.len()
}
