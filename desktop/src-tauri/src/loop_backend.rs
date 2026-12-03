//! Where the Loop's host commands run: on this computer, or on the SSH server's helper.
//!
//! The Loop commands in `loop_runner`, `loop_worktree`, `loop_env_cache` and `loop_approval` keep their local bodies.
//! [`switch`] picks the body by backend, so the local path is unchanged. In SSH mode the same command runs on the
//! helper: a short command is one request ([`remote_short`]), and a long job (stage, fault verify, environment setup)
//! is one `loop_job_start` whose output and result come back as events ([`remote_job`]).
//!
//! Approval stays on this computer. The host checks its grant for the command text it read from the server, then sends
//! the hash of that text (`expected_hash`); the helper refuses if the file changed since. The grant is bound to the
//! link's identity, so a grant for this computer or another server never covers a run here.
//!
//! Runs are resolved by the helper against the open server folder. The host's run index and registry stay local-only,
//! so an SSH run is never recorded there.
//!
//! NOTE: a helper older than [`LOOP_PROTOCOL`] answers the Explorer but has no Loop commands. Every Loop call checks
//! that first and fails with `workspace_version` before anything is sent, so the Explorer keeps working.

#[cfg(test)]
#[path = "loop_backend_tests.rs"]
mod tests;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use llmide_workspace_core::loops::env_cache::{EnvPrepare, ENV_CACHE_STAGE_ID};
use llmide_workspace_core::loops::exec::{OutputSink, StageRun};
use llmide_workspace_core::loops::jobs::{job_key, job_timeout_secs, JobKind, JobReq};
use llmide_workspace_core::loops::spec::{command_hash, normalized_rel};
use llmide_workspace_core::wire::{BUSY_CODE, CMD_LOOP_CANCEL, CMD_LOOP_JOB_START, CMD_LOOP_PING, LOOP_PING_SECS};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::confirm::herr;
use crate::fs_ops::{FsError, R};
use crate::loop_approval::ApprovalStore;
use crate::loop_runner::request_cancel;
use crate::ssh_workspace::{decode_error, lost, LOST_CODE};
use crate::workspace_backend::{is_ssh_mode, on_blocking, on_remote, Connector, Remote};

/// What the user sees when the server link has no pinned host key, so no identity can bind an approval.
const RECONNECT_MESSAGE: &str = "Connect to the server again before running a Loop.";
const BAD_ANSWER_CODE: &str = "bad_response";
const BAD_ANSWER_MESSAGE: &str = "The server sent an answer this app does not understand.";
/// How often a waiting job checks that its channel is still up. A dropped link ends the wait within this.
const JOB_POLL: Duration = Duration::from_millis(250);
/// The grace the host adds to a job's own timeout before it gives up on the helper's result: the helper kills the
/// command at its timeout and then reports, and that report needs time to arrive.
const JOB_GRACE: Duration = Duration::from_secs(30);
const TIMEOUT_CODE: &str = "loop_timeout";
const TIMEOUT_MESSAGE: &str = "The Loop step ran longer than its limit and was stopped.";
const HASH_MISMATCH_MESSAGE: &str = "The server's command does not match its hash; nothing ran.";

/// One job the helper is running, keyed by its `job_key`. Its output goes to `sink` and its result to `done`.
/// `id` tells two jobs with the same key apart, so a finished job cannot remove the next one's entry.
struct Running {
    id: u64,
    sink: Option<OutputSink>,
    done: mpsc::Sender<R<Value>>,
}

static NEXT_JOB: AtomicU64 = AtomicU64::new(1);

/// The jobs waiting for their result. Filled before `loop_job_start` is sent, because output can arrive right after
/// the start reply and a job that is not registered yet would lose it.
static RUNNING: LazyLock<Mutex<HashMap<String, Running>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Keys a Stop has been pressed for. A Stop that comes before the helper's start reply is sent again once the reply
/// arrives, because the helper cannot stop a job it has not started yet.
static CANCELLED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

fn running() -> MutexGuard<'static, HashMap<String, Running>> {
    RUNNING.lock().unwrap_or_else(|p| p.into_inner())
}

fn cancelled() -> MutexGuard<'static, HashSet<String>> {
    CANCELLED.lock().unwrap_or_else(|p| p.into_inner())
}

/// Removes a job from [`RUNNING`] on every way out of [`remote_job_within`], unless a later job has taken its key.
struct Registered(String, u64);

impl Drop for Registered {
    fn drop(&mut self) {
        let mut jobs = running();
        if jobs.get(&self.0).is_some_and(|job| job.id == self.1) {
            jobs.remove(&self.0);
        }
        cancelled().remove(&self.0);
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

/// What a Loop command returns on failure. Every failure is the text the screen has always shown, except a lost
/// server link: the screen ends that run as Interrupted (with Resume) only when the error carries its `code`, so that
/// one keeps `{code, message}`, the shape every file command uses. Untagged, so each variant serializes as its own.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum LoopError {
    Text(String),
    Coded(FsError),
}

impl From<String> for LoopError {
    fn from(message: String) -> Self {
        Self::Text(message)
    }
}

impl From<&str> for LoopError {
    fn from(message: &str) -> Self {
        Self::Text(message.to_string())
    }
}

impl LoopError {
    /// The error a server failure becomes. Only the lost link keeps its code; the rest is its message, as before.
    fn from_remote(error: FsError) -> Self {
        if error.code == LOST_CODE {
            Self::Coded(error)
        } else {
            Self::Text(error.message)
        }
    }

    /// The message alone, for a caller that returns text and has no use for the code.
    pub(crate) fn into_text(self) -> String {
        match self {
            Self::Text(message) => message,
            Self::Coded(error) => error.message,
        }
    }
}

/// Runs `local` on this computer, or `remote` on the open server folder when SSH mode is on. A failure reaches the
/// screen as its message, the text a Loop command has always shown; a lost server link also carries its code.
pub(crate) async fn switch<T: Send + 'static>(
    local: impl FnOnce() -> Result<T, String> + Send + 'static,
    remote: impl FnOnce(&Remote, &dyn Connector) -> R<T> + Send + 'static,
) -> Result<T, LoopError> {
    if is_ssh_mode() {
        return on_remote(remote).await.map_err(LoopError::from_remote);
    }
    let value = on_blocking(local).await?;
    value.map_err(LoopError::from)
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
/// grant is bound to, and the time the grant is checked against.
pub(crate) struct Grant<'a> {
    pub store: &'a ApprovalStore,
    pub token: Option<&'a str>,
    pub backend: Option<&'a str>,
    pub now: u64,
}

/// A saved command as the helper reads it from the project's files: its text, its hash, and the names the approval
/// dialog shows. Optional fields are optional so an older helper that omits them still decodes.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteSpec {
    pub command: String,
    pub hash: String,
    #[serde(default)]
    pub kind: Option<String>,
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

/// The hash the host approves and sends. It is computed here from the command text the helper returned, never taken
/// from the helper's own `hash` field: a helper that paired a text with another text's hash is refused.
fn checked_hash(saved: &RemoteSpec) -> R<String> {
    let hash = command_hash(&saved.command);
    if saved.hash != hash {
        return Err(herr("loop_failed", HASH_MISMATCH_MESSAGE));
    }
    Ok(hash)
}

/// Runs one saved shell stage on the server after the host approved its exact command. The grant is checked here,
/// before anything is sent; the helper then refuses with `approval_stale` if the file changed since. A Regression stage
/// needs no approval, as on this computer, and cannot run in a worktree.
pub(crate) fn remote_stage(
    remote: &Remote,
    connector: &dyn Connector,
    grant: &Grant<'_>,
    stage_id: &str,
    loop_id: Option<&str>,
    run_id: Option<&str>,
    timeout_secs: Option<u64>,
    fix: bool,
    sink: Option<OutputSink>,
) -> R<StageRun> {
    let saved: RemoteSpec = remote_short(remote, connector, "loop_spec", json!({"kind": "stage", "stageId": stage_id, "loopId": loop_id}))?;
    let loop_id = loop_id.unwrap_or_default().to_string();
    match saved.kind.as_deref().unwrap_or("shellCommand") {
        "regressionSweep" => {
            if run_id.is_some() {
                return Err(herr("loop_failed", "Regression stages cannot run in a factory worktree"));
            }
            let req = stage_job(stage_id, loop_id, None, None, timeout_secs, false);
            return decode(remote_job(remote, connector, &req, sink)?);
        }
        "shellCommand" => {}
        _ => return Err(herr("loop_failed", "only shellCommand and regressionSweep stages can run in this slice")),
    }
    if saved.command.is_empty() {
        return Err(herr("loop_failed", "this stage has no command"));
    }
    let hash = checked_hash(&saved)?;
    let token = grant.token.ok_or_else(|| herr("loop_failed", "this shell stage needs a native host approval before it can run"))?;
    let resolved = saved.loop_id.clone().ok_or_else(|| herr("loop_failed", "this stage's loop could not be read on the server"))?;
    let (project, work) = approval_roots(remote, connector)?;
    grant.store.authorize_stage_at(token, &project, &work, &resolved, stage_id, &saved.command, grant.backend, grant.now).map_err(approval_error)?;
    let req = stage_job(stage_id, resolved, run_id, Some(hash), timeout_secs, fix);
    decode(remote_job(remote, connector, &req, sink)?)
}

fn stage_job(stage_id: &str, loop_id: String, run_id: Option<&str>, hash: Option<String>, timeout_secs: Option<u64>, fix: bool) -> JobReq {
    JobReq {
        graph: None,
        kind: JobKind::Stage,
        stage_id: stage_id.to_string(),
        loop_id,
        rel: String::new(),
        run_id: run_id.map(str::to_string),
        expected_hash: hash,
        timeout_secs,
        fix,
    }
}

/// Runs one fault report's `verify:` command on the server after the host approved it for this path. `run_id` names the
/// run whose worktree on the server is the command's cwd; the fault report and the grant stay the project's.
pub(crate) fn remote_fault(remote: &Remote, connector: &dyn Connector, grant: &Grant<'_>, rel: &str, run_id: Option<&str>, timeout_secs: Option<u64>) -> R<StageRun> {
    let saved: RemoteSpec = remote_short(remote, connector, "loop_spec", json!({"kind": "fault", "rel": rel}))?;
    let hash = checked_hash(&saved)?;
    let token = grant.token.ok_or_else(|| herr("loop_failed", "this fault verify command needs a native host approval before it can run"))?;
    let key = normalized_rel(rel).map_err(approval_error)?;
    let (project, work) = approval_roots(remote, connector)?;
    grant.store.authorize_fault_at(token, &project, &work, &key, &saved.command, grant.backend, grant.now).map_err(approval_error)?;
    let req = JobReq {
        fix: false,
        graph: None,
        kind: JobKind::Fault,
        stage_id: String::new(),
        loop_id: String::new(),
        rel: rel.to_string(),
        run_id: run_id.map(str::to_string),
        expected_hash: Some(hash),
        timeout_secs,
    };
    decode(remote_job(remote, connector, &req, None)?)
}

/// Makes a run's environment ready on the server. The setup command is checked only on a cache miss, as on this
/// computer, so the hash is sent only when the host holds a grant for it: without one the helper runs a hit and
/// refuses a miss. A cache hit therefore needs no approval.
pub(crate) fn remote_env(remote: &Remote, connector: &dyn Connector, grant: &Grant<'_>, loop_id: &str, run_id: &str, timeout_secs: Option<u64>, sink: Option<OutputSink>) -> R<EnvPrepare> {
    let saved: RemoteSpec = remote_short(remote, connector, "loop_spec", json!({"kind": "env", "loopId": loop_id}))?;
    let hash = checked_hash(&saved)?;
    let granted = match grant.token {
        Some(token) => {
            let (project, work) = approval_roots(remote, connector)?;
            grant.store.authorize_stage_at(token, &project, &work, loop_id, ENV_CACHE_STAGE_ID, &saved.command, grant.backend, grant.now).is_ok()
        }
        None => false,
    };
    let req = JobReq {
        fix: false,
        graph: None,
        kind: JobKind::Env,
        stage_id: String::new(),
        loop_id: loop_id.to_string(),
        rel: String::new(),
        run_id: Some(run_id.to_string()),
        expected_hash: granted.then_some(hash),
        timeout_secs,
    };
    decode(remote_job(remote, connector, &req, sink)?)
}

/// The payload the screen gets for one line of a stage's output. Its shape is the `loop-stage-output` event's.
pub(crate) fn output_payload(stage_id: &str, run_id: Option<&str>, stdout: bool, text: &str) -> Value {
    json!({"stageId": stage_id, "runId": run_id, "stream": if stdout { "stdout" } else { "stderr" }, "text": text})
}

/// How long the host waits for a job's result: the job's own timeout (or the default) plus [`JOB_GRACE`].
pub(crate) fn job_ceiling(req: &JobReq) -> Duration {
    Duration::from_secs(job_timeout_secs(req.kind, req.timeout_secs)) + JOB_GRACE
}

/// Runs one job on the helper and waits for its result, within [`job_ceiling`]. `sink` gets each output line as it
/// arrives. The result is the job's `StageRun` or `EnvPrepare` JSON, or the helper's error.
pub(crate) fn remote_job(remote: &Remote, connector: &dyn Connector, req: &JobReq, sink: Option<OutputSink>) -> R<Value> {
    remote_job_within(remote, connector, req, sink, job_ceiling(req))
}

/// [`remote_job`] with the wait given. A job whose key is already running is refused, so two waiters never share one
/// result. Past `ceiling` the host sends `loop_cancel` and returns `loop_timeout`.
pub(crate) fn remote_job_within(remote: &Remote, connector: &dyn Connector, req: &JobReq, sink: Option<OutputSink>, ceiling: Duration) -> R<Value> {
    remote_job_paced(remote, connector, req, sink, ceiling, Duration::from_secs(LOOP_PING_SECS))
}

/// [`remote_job_within`] with the ping interval given. While the job waits, the host sends `loop_ping` every `ping_every`,
/// so the helper, which cancels its jobs after a minute of silence, can tell a dead link from a quiet stage. The pings
/// stop with the wait, so an idle server gets none.
pub(crate) fn remote_job_paced(
    remote: &Remote,
    connector: &dyn Connector,
    req: &JobReq,
    sink: Option<OutputSink>,
    ceiling: Duration,
    ping_every: Duration,
) -> R<Value> {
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
    // A Stop pressed during the round trips before this point found no job to mark; the run's own flag still holds it.
    // Graph jobs have their own stop and may carry no run id, so a stale legacy flag must not stop them.
    if req.kind != JobKind::Graph && crate::loop_runner::is_cancelled(req.run_id.as_deref().unwrap_or("")) {
        cancelled().insert(key.clone());
    }
    let deadline = Instant::now() + ceiling;
    let started = remote.settle(client.call(CMD_LOOP_JOB_START, json!({"req": req}), None))?;
    if started.get("key").and_then(Value::as_str) != Some(key.as_str()) {
        return Err(herr(BAD_ANSWER_CODE, BAD_ANSWER_MESSAGE));
    }
    // A Stop pressed before the reply reached the helper while it had no job to stop. It is sent again now.
    if cancelled().contains(&key) {
        let _ = client.call(CMD_LOOP_CANCEL, json!({"key": key}), None);
    }
    let mut last_ping = Instant::now();
    loop {
        let now = Instant::now();
        if now >= deadline {
            let _ = client.call(CMD_LOOP_CANCEL, json!({"key": key}), None);
            return Err(herr(TIMEOUT_CODE, TIMEOUT_MESSAGE));
        }
        if last_ping.elapsed() >= ping_every {
            // The answer is not needed: a dead link shows up through `is_closed` below, not through a missed ping. Sent
            // from its own thread: on a silently dropped network the call blocks for its whole timeout, and the wait
            // (deadline, result, closed link) must go on meanwhile.
            let pinger = Arc::clone(&client);
            std::thread::spawn(move || {
                let _ = pinger.call(CMD_LOOP_PING, json!({}), None);
            });
            last_ping = Instant::now();
        }
        match outcome.recv_timeout(JOB_POLL.min(deadline - now)) {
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
fn done_result(data: &Value) -> R<Value> {
    match data.get("error") {
        Some(error) => Err(decode_error(error)),
        None => Ok(data.get("ok").cloned().unwrap_or(Value::Null)),
    }
}

/// Stop for one run: sets the local cancel flag for `run_key` (a run id, or `""`) and, in SSH mode, stops the run's
/// jobs on the helper. Nothing starts a helper just to stop a job.
pub(crate) fn cancel(run_key: &str) {
    request_cancel(run_key);
    if is_ssh_mode() {
        cancel_remote_jobs(Some(crate::workspace_backend::remote()), run_key);
    }
}

/// The keys of the running jobs that `keep` accepts.
fn running_keys(keep: impl Fn(&str) -> bool) -> Vec<String> {
    running().keys().filter(|key| keep(key)).cloned().collect()
}

/// How many SSH Loop jobs are waiting for a result: a stage, an env setup or a fault verify on the server that has not
/// ended. The app counts them with its local stages before an update or a rebuild.
pub(crate) fn remote_jobs_running() -> usize {
    running().len()
}

/// Sends `loop_cancel` for every running job whose key belongs to `run_key`, and marks each one so a job whose start
/// reply is still on its way is stopped once it runs. Returns how many jobs were sent a stop.
pub(crate) fn cancel_remote_jobs(remote: Option<&Remote>, run_key: &str) -> usize {
    let prefix = format!("{run_key}:");
    cancel_keys(remote, running_keys(|key| key.starts_with(&prefix)))
}

/// Stops one job by its key: marks it cancelled, so a job whose start reply is still on its way is stopped once it runs,
/// and sends `loop_cancel` when the job is already on the helper. Returns how many jobs were sent a stop.
pub(crate) fn cancel_remote_key(remote: Option<&Remote>, key: &str) -> usize {
    cancel_keys(remote, vec![key.to_string()])
}

/// Forgets a stop mark for `key` once nothing can be waiting on that key any more. A mark is only meaningful for a job
/// that is about to start; one left behind would stop the next job with the same key.
pub(crate) fn clear_cancel_mark(key: &str) {
    cancelled().remove(key);
}

/// Marks `keys` as cancelled and sends each one `loop_cancel` over the live link, if there is one.
fn cancel_keys(remote: Option<&Remote>, keys: Vec<String>) -> usize {
    cancelled().extend(keys.iter().cloned());
    let Some(client) = remote.and_then(Remote::live_client) else {
        return 0;
    };
    for key in &keys {
        let _ = client.call(CMD_LOOP_CANCEL, json!({"key": key}), None);
    }
    keys.len()
}

/// The exit's stop for every SSH Loop job: marks them all and sends `loop_cancel` for each, from a thread, and waits for
/// those sends only until `until`. The send is off the caller's thread because a helper whose network has vanished
/// answers nothing, and a plain call would hold the app's exit for the call's own minute.
pub(crate) fn send_remote_stops(remote: &Remote, until: Instant) {
    let keys = running_keys(|_| true);
    if keys.is_empty() {
        return;
    }
    cancelled().extend(keys.iter().cloned());
    let Some(client) = remote.live_client() else {
        return;
    };
    let (done, sent) = mpsc::channel();
    std::thread::spawn(move || {
        for key in keys {
            let _ = client.call(CMD_LOOP_CANCEL, json!({"key": key}), None);
        }
        let _ = done.send(());
    });
    let _ = sent.recv_timeout(until.saturating_duration_since(Instant::now()));
}

/// Waits, at most until `until`, for every SSH Loop job to end, and returns how many were still running then. A job
/// ends when its result arrives or its channel closes, so a stop sent to a live helper ends the wait at once.
pub(crate) fn wait_remote_jobs(until: Instant) -> usize {
    loop {
        let left = remote_jobs_running();
        if left == 0 || Instant::now() >= until {
            return left;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}
