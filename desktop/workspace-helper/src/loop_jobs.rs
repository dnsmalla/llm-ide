//! Loop jobs on the server helper: each running job gets its own thread, its output and its end go out as `loop_output`
//! and `loop_done` events, and a registry lets a cancel reach a job while the worker is busy with other requests.
//!
//! The job itself is the core's `run_job`, so the approval check, the output cap and the process-group kill are the
//! same code the desktop runs. This module only owns the threads, the registry and the exit path.

use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use llmide_workspace_core::loops::exec::{OutputSink, ShellEnv};
use llmide_workspace_core::loops::jobs::{job_key, run_job, JobReq};
use llmide_workspace_core::wire::{event, BUSY_CODE, EVENT_LOOP_DONE, EVENT_LOOP_OUTPUT};
use llmide_workspace_core::{err, FsError, R};
use serde_json::{json, Value};

use crate::protocol::Out;

/// How long the helper waits for its jobs to end once input is closed or the terminal hangs up. The core's stop is TERM,
/// then 3 s, then KILL on the process group, so a stage that ignores TERM is gone inside this bound.
pub const EXIT_WAIT: Duration = Duration::from_secs(4);

const INTERNAL_MESSAGE: &str = "the Loop job stopped unexpectedly on the server";

/// Set by the SIGHUP handler. A signal handler may only store into an atomic, so the watcher thread does the rest.
static HANGUP: AtomicBool = AtomicBool::new(false);

/// Why a job was not started.
enum Refusal {
    /// A job with the same key is still running.
    Busy,
    /// The helper is ending its input and no new job may start, or it would outlive the process.
    Closing,
}

/// The running jobs by key. `closing` lives under the same lock, so a start that races the end of input is refused
/// rather than left running after the process has been told to stop.
#[derive(Default)]
pub struct Jobs {
    state: Mutex<State>,
    ended: Condvar,
}

#[derive(Default)]
struct State {
    running: HashMap<String, Arc<AtomicBool>>,
    closing: bool,
}

impl Jobs {
    pub fn new() -> Self {
        Self::default()
    }

    /// Claims `key` for a new job and returns the job's cancel flag.
    fn begin(&self, key: &str) -> Result<Arc<AtomicBool>, Refusal> {
        let mut state = lock(&self.state);
        if state.closing {
            return Err(Refusal::Closing);
        }
        if state.running.contains_key(key) {
            return Err(Refusal::Busy);
        }
        let flag = Arc::new(AtomicBool::new(false));
        state.running.insert(key.to_string(), Arc::clone(&flag));
        Ok(flag)
    }

    /// Sends the job's end event with the registry still locked, then frees the key. A start with the same key can
    /// therefore only succeed after the end event is out, so a client never sees a new job before the old one's end.
    fn end(&self, key: &str, announce: impl FnOnce()) {
        let mut state = lock(&self.state);
        announce();
        state.running.remove(key);
        self.ended.notify_all();
    }

    /// Sets the cancel flag of the job `key` if it is running. An unknown key does nothing.
    pub fn cancel(&self, key: &str) {
        if let Some(flag) = lock(&self.state).running.get(key) {
            flag.store(true, Ordering::SeqCst);
        }
    }

    /// Cancels every running job, refuses new ones, and waits up to `wait` for the running ones to end. Called when the
    /// input ends and when the terminal hangs up, so no job is left in its own process group after the helper exits.
    pub fn stop_and_wait(&self, wait: Duration) {
        let mut state = lock(&self.state);
        state.closing = true;
        for flag in state.running.values() {
            flag.store(true, Ordering::SeqCst);
        }
        let deadline = Instant::now() + wait;
        while !state.running.is_empty() {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else { break };
            state = match self.ended.wait_timeout(state, left) {
                Ok((guard, _)) => guard,
                Err(poisoned) => poisoned.into_inner().0,
            };
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Starts `req` on its own thread in the open folder `root` and returns `{key}` at once. The output and the end of the
/// job arrive as events. Refused with `busy` while a job with the same key runs, and with `unavailable` once the helper
/// is ending its input.
pub fn start(jobs: &Arc<Jobs>, out: &Arc<Out>, root: &Path, req: JobReq) -> R<Value> {
    let key = job_key(&req);
    let cancel = match jobs.begin(&key) {
        Ok(flag) => flag,
        Err(Refusal::Busy) => return err(BUSY_CODE, "this Loop job is already running on the server"),
        Err(Refusal::Closing) => return err("unavailable", "the server helper is stopping"),
    };
    let root = root.to_path_buf();
    let thread_jobs = Arc::clone(jobs);
    let thread_out = Arc::clone(out);
    let thread_key = key.clone();
    let spawned = std::thread::Builder::new().name("loop-job".into()).spawn(move || {
        // The helper runs as the SSH user with no terminal, so the login shell's environment is the one the Loop expects.
        let sink = output_sink(&thread_out, &thread_key);
        let ran = catch_unwind(AssertUnwindSafe(|| run_job(&root, &req, &ShellEnv::LoginShell, Some(sink), &cancel)));
        let data = done_data(&thread_key, ran);
        thread_jobs.end(&thread_key, || {
            thread_out.send(&event(EVENT_LOOP_DONE, data));
        });
    });
    if spawned.is_err() {
        // The thread never ran, so nothing else frees the key; without this the job would stay busy for good.
        jobs.end(&key, || {});
        return err("internal", "the helper could not start the Loop job");
    }
    Ok(json!({ "key": key }))
}

/// The sink that turns the job's output into `loop_output` events, one per chunk, tagged with the job's key.
fn output_sink(out: &Arc<Out>, key: &str) -> OutputSink {
    let out = Arc::clone(out);
    let key = key.to_string();
    Arc::new(move |text: &str, is_stdout: bool| {
        let stream = if is_stdout { "stdout" } else { "stderr" };
        out.send(&event(EVENT_LOOP_OUTPUT, json!({ "key": key, "stream": stream, "text": text })));
    })
}

/// The data of a `loop_done` event: the job's result, or its error with the code the UI shows.
fn done_data(key: &str, ran: std::thread::Result<Result<Value, FsError>>) -> Value {
    match ran {
        Ok(Ok(ok)) => json!({ "key": key, "ok": ok }),
        Ok(Err(e)) => json!({ "key": key, "error": { "code": e.code, "message": e.message } }),
        // A panic's text could name a path or a value, so only the fixed message is sent.
        Err(_) => json!({ "key": key, "error": { "code": "internal", "message": INTERNAL_MESSAGE } }),
    }
}

extern "C" fn on_hangup(_signal: libc::c_int) {
    HANGUP.store(true, Ordering::SeqCst);
}

/// Makes SIGHUP stop the jobs and end the helper. The jobs run in their own process groups, so without this they would
/// keep running after the helper is gone. A watcher thread does the work, since the handler itself may not.
pub fn exit_on_hangup(jobs: Arc<Jobs>) {
    let handler: extern "C" fn(libc::c_int) = on_hangup;
    // SAFETY: the handler only stores into an atomic, which is allowed inside a signal handler.
    unsafe {
        libc::signal(libc::SIGHUP, handler as libc::sighandler_t);
    }
    std::thread::spawn(move || loop {
        if HANGUP.load(Ordering::SeqCst) {
            jobs.stop_and_wait(EXIT_WAIT);
            std::process::exit(0);
        }
        std::thread::sleep(Duration::from_millis(100));
    });
}
