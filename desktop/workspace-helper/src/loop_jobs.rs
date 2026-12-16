//! Loop jobs on the server helper: each running job gets its own thread, its output and its end go out as `loop_output`
//! and `loop_done` events, and a registry lets a cancel reach a job while the worker is busy with other requests.
//!
//! The job itself is the core's `run_job`, so the approval check, the output cap and the process-group kill are the
//! same code the desktop runs. This module owns the threads, the registry, the short-command accounting and the exit
//! paths (input end, hang-up, failed stdout write).

use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

use llmide_workspace_core::graph_gen::GraphTools;
use llmide_workspace_core::loops::exec::{capped_sink, OutputSink, ShellEnv};
use llmide_workspace_core::loops::jobs::{job_key, run_graph_job, run_job, JobKind, JobReq};
use llmide_workspace_core::wire::{event, BUSY_CODE, EVENT_LOOP_DONE, EVENT_LOOP_OUTPUT, LOOP_IDLE_CANCEL_SECS};
use llmide_workspace_core::{err, FsError, R};
use serde_json::{json, Value};

use crate::protocol::Out;
use crate::session::Clones;

/// How long the helper waits for its jobs to end once input is closed, the terminal hangs up, or stdout fails. The
/// core's stop is TERM, then 3 s, then KILL on the process group, so a stage that ignores TERM is gone inside this bound.
pub const EXIT_WAIT: Duration = Duration::from_secs(4);

/// How often the idle watch checks whether the host has gone quiet. Short against the limit, so a stage is stopped
/// about a second after the limit passes.
const IDLE_POLL: Duration = Duration::from_secs(1);

const INTERNAL_MESSAGE: &str = "the Loop job stopped unexpectedly on the server";

/// What a graph job says when this server bundle has no GraphKit generator beside the helper (a dev build run from a
/// checkout, or an older bundle). The desktop shows it as is.
const GRAPH_MISSING_MESSAGE: &str = "the graph generator is not installed on this server; update the server";

/// Set by the SIGHUP handler. A signal handler may only store into an atomic, so the watcher thread does the rest.
static HANGUP: AtomicBool = AtomicBool::new(false);

/// Why a job was not started.
enum Refusal {
    /// A job with the same key is still running.
    Busy,
    /// The helper is ending, so no new job may start: it would outlive the process.
    Closing,
}

pub struct Jobs {
    /// The running jobs by key. `end` holds this lock while it sends the job's end event, so a start with the same key
    /// cannot be answered before that event is out. Nothing that can run during a failed write may take this lock.
    state: Mutex<State>,
    /// What is still running, for the cancel-all and the bounded waits. Never held across a send, so the stdout-failure
    /// path can cancel from inside a send without deadlocking.
    active: Mutex<Active>,
    /// Notified whenever `active` shrinks.
    settled: Condvar,
    /// Set before `active` is read for the cancel, so a start that checks it under `active` is refused.
    closing: AtomicBool,
    /// Serialises the short Loop commands that change a worktree or the index, so two never contend on git's locks.
    mutations: Mutex<()>,
    /// When the host last sent a line. Every line counts, the pings included, so the idle watch measures how long the
    /// host has been silent. A silent network drop leaves no EOF, so this is the only signal the helper gets.
    last_heard: Mutex<Instant>,
}

#[derive(Default)]
struct State {
    running: HashMap<String, Arc<AtomicBool>>,
}

#[derive(Default)]
struct Active {
    /// The cancel flag of each job whose command has not returned yet (its processes may still be alive).
    stage_flags: Vec<Arc<AtomicBool>>,
    /// Short Loop commands in flight. They cannot be cancelled, so a stop only waits for them.
    commands: usize,
}

/// Counts one short Loop command as in flight until it is dropped, so a stop waits for its git child.
pub struct CommandGuard {
    jobs: Arc<Jobs>,
}

impl Drop for CommandGuard {
    fn drop(&mut self) {
        lock(&self.jobs.active).commands -= 1;
        self.jobs.settled.notify_all();
    }
}

impl Jobs {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(State::default()),
            active: Mutex::new(Active::default()),
            settled: Condvar::new(),
            closing: AtomicBool::new(false),
            mutations: Mutex::new(()),
            last_heard: Mutex::new(Instant::now()),
        }
    }

    /// Records that the host sent a line. Called for every line read, so any traffic keeps the running jobs alive.
    pub fn heard_from_host(&self) {
        *lock(&self.last_heard) = Instant::now();
    }

    /// How long the host has been silent, measured from its last line.
    pub fn silent_for(&self) -> Duration {
        lock(&self.last_heard).elapsed()
    }

    /// Whether a job's command is still in flight. A job whose command has returned has no processes left to stop.
    pub fn has_stages(&self) -> bool {
        !lock(&self.active).stage_flags.is_empty()
    }

    /// Claims `key` for a new job and returns the job's cancel flag.
    fn begin(&self, key: &str) -> Result<Arc<AtomicBool>, Refusal> {
        let mut state = lock(&self.state);
        if state.running.contains_key(key) {
            return Err(Refusal::Busy);
        }
        let flag = Arc::new(AtomicBool::new(false));
        {
            let mut active = lock(&self.active);
            // Checked under `active`, the lock the cancel-all takes after it sets `closing`: a job is either refused here
            // or is in the list that the cancel-all reads.
            if self.closing.load(Ordering::SeqCst) {
                return Err(Refusal::Closing);
            }
            active.stage_flags.push(Arc::clone(&flag));
        }
        state.running.insert(key.to_string(), Arc::clone(&flag));
        Ok(flag)
    }

    /// Called on the job thread once its command has returned, so its processes are gone, and before its end event.
    fn stage_finished(&self, flag: &Arc<AtomicBool>) {
        lock(&self.active).stage_flags.retain(|f| !Arc::ptr_eq(f, flag));
        self.settled.notify_all();
    }

    /// Sends the job's end event and then frees the key. The registry lock is held across the send on purpose: a start
    /// with this key is answered only after this job's end event is out, so a client never sees the old and the new job
    /// interleave. A failed send can reach the stdout-failure path while this lock is held, which is why that path
    /// takes only `active` and never this lock.
    fn end(&self, key: &str, announce: impl FnOnce()) {
        let mut state = lock(&self.state);
        announce();
        state.running.remove(key);
    }

    /// Sets the cancel flag of the job `key` if it is running. An unknown key does nothing.
    pub fn cancel(&self, key: &str) {
        if let Some(flag) = lock(&self.state).running.get(key) {
            flag.store(true, Ordering::SeqCst);
        }
    }

    /// Sets the cancel flag of every running stage. Takes only `active` and returns at once, so it is safe to call from
    /// the stdout-failure path, which can run inside a job's end event, and from the idle watch.
    pub fn cancel_all(&self) {
        for flag in &lock(&self.active).stage_flags {
            flag.store(true, Ordering::SeqCst);
        }
    }

    /// Waits, at most `wait`, until no stage is running and, when `with_commands`, no short command is in flight. The
    /// wait releases `active` while it sleeps.
    fn wait_settled(&self, wait: Duration, with_commands: bool) {
        let deadline = Instant::now() + wait;
        let mut active = lock(&self.active);
        loop {
            let settled = active.stage_flags.is_empty() && (!with_commands || active.commands == 0);
            if settled {
                return;
            }
            let Some(left) = deadline.checked_duration_since(Instant::now()) else { return };
            active = match self.settled.wait_timeout(active, left) {
                Ok((guard, _)) => guard,
                Err(poisoned) => poisoned.into_inner().0,
            };
        }
    }

    /// The end of input: cancels every stage, refuses new ones, and waits at most `wait` for the stages and the short
    /// commands in flight. Not for the stdout-failure path (use `stop_for_exit` there).
    pub fn stop_and_wait(&self, wait: Duration) {
        self.closing.store(true, Ordering::SeqCst);
        self.cancel_all();
        self.wait_settled(wait, true);
    }

    /// The stdout-failure and hang-up exit: cancels every stage, refuses new ones, and waits at most `wait` for the
    /// stages to end, so no process group outlives the helper. Short commands are not waited for here, because a
    /// command whose own answer failed to send would otherwise wait on itself. Safe inside a send.
    pub fn stop_for_exit(&self, wait: Duration) {
        self.closing.store(true, Ordering::SeqCst);
        self.cancel_all();
        self.wait_settled(wait, false);
    }

    /// Counts a short Loop command as in flight until the returned guard is dropped. None, and nothing counted, when
    /// `cap` commands are already in flight.
    pub fn command_started(self: &Arc<Self>, cap: usize) -> Option<CommandGuard> {
        let mut active = lock(&self.active);
        if active.commands >= cap {
            return None;
        }
        active.commands += 1;
        Some(CommandGuard { jobs: Arc::clone(self) })
    }

    /// Held by a short Loop command that changes a worktree or the index for as long as it runs.
    pub fn mutation_guard(&self) -> MutexGuard<'_, ()> {
        lock(&self.mutations)
    }

    /// The same guard without waiting: None while a Loop mutation holds it. A poisoned lock is taken as `mutation_guard` takes it.
    pub fn try_mutation_guard(&self) -> Option<MutexGuard<'_, ()>> {
        match self.mutations.try_lock() {
            Ok(guard) => Some(guard),
            Err(TryLockError::Poisoned(poisoned)) => Some(poisoned.into_inner()),
            Err(TryLockError::WouldBlock) => None,
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Whether a short Loop command changes a worktree or the index. Those run one at a time; the others run in parallel.
pub fn is_mutating(cmd: &str) -> bool {
    matches!(
        cmd,
        "loop_worktree_prepare"
            | "loop_worktree_remove"
            | "loop_worktree_remove_if_empty"
            | "loop_worktree_checkpoint"
            | "loop_worktree_restore"
            // Copies state out into the main repo's system/loop and llm-doc/loop/test folders, next to the llm-doc folder the notes writes change.
            | "loop_worktree_state_sync"
            | "loop_revert_paths"
            | "loop_clear_factory_output"
            // A revision compares the hash of the saved file and then renames over it, so a second revision must not
            // run between those two steps.
            | "docgen_write"
            // The notes writes change the same llm-doc folder a Doc Gen revision renames into, so they wait for it.
            | "note_save"
            | "note_create"
            | "note_rename"
            | "notes_delete_many"
    )
}

/// The Explorer's git commands that change the index, HEAD, refs, the stash or the working tree. Each runs under the
/// mutation guard without waiting: a busy answer is given when a Loop mutation holds it. The read-only git commands
/// (status, diff, show, log, branches, tags, stash list, commit files and diff, identity) are not here. The table has
/// no fetch, pull or push command, so none is listed.
pub fn is_git_write(cmd: &str) -> bool {
    matches!(
        cmd,
        "git_stage"
            | "git_stage_hunks"
            | "git_stage_all"
            | "git_discard"
            | "git_discard_all"
            | "git_checkout"
            | "git_branch_delete"
            | "git_create_branch"
            | "git_tag_create"
            | "git_stash_push"
            | "git_stash_apply"
            | "git_stash_pop"
            | "git_stash_drop"
            | "git_merge"
            | "git_merge_abort"
            | "git_commit"
            | "git_commit_amend"
    )
}

/// Cancels every running job when the host has been silent for `limit`, and reports whether it did. Nothing running
/// means nothing to cancel, so a quiet helper with no job is left alone.
pub fn cancel_if_host_silent(jobs: &Jobs, limit: Duration) -> bool {
    if jobs.has_stages() && jobs.silent_for() >= limit {
        jobs.cancel_all();
        return true;
    }
    false
}

/// Starts the idle watch: every `IDLE_POLL` it applies `cancel_if_host_silent` with the Loop idle limit. A dropped
/// network leaves no EOF or hang-up, so without this the jobs would run on until the server's own timeout.
pub fn watch_host_silence(jobs: Arc<Jobs>) {
    let limit = Duration::from_secs(LOOP_IDLE_CANCEL_SECS);
    std::thread::spawn(move || loop {
        std::thread::sleep(IDLE_POLL);
        cancel_if_host_silent(&jobs, limit);
    });
}

/// Starts `req` on its own thread in the open folder `root` and returns `{key}` at once. The output and the end of the
/// job arrive as events. Refused with `busy` while a job with the same key runs, and with `unavailable` once the helper
/// is ending.
pub fn start(jobs: &Arc<Jobs>, out: &Arc<Out>, root: &Path, req: JobReq) -> R<Value> {
    let key = job_key(&req);
    let cancel = match jobs.begin(&key) {
        Ok(flag) => flag,
        Err(Refusal::Busy) => return err(BUSY_CODE, "this Loop job is already running on the server"),
        Err(Refusal::Closing) => return err("unavailable", "the server helper is stopping"),
    };
    let root = root.to_path_buf();
    let tools = graph_tools();
    let thread_jobs = Arc::clone(jobs);
    let thread_out = Arc::clone(out);
    let thread_key = key.clone();
    let thread_flag = Arc::clone(&cancel);
    let spawned = std::thread::Builder::new().name("loop-job".into()).spawn(move || {
        // The helper runs as the SSH user with no terminal, so the login shell's environment is the one the Loop expects.
        let sink = output_sink(&thread_out, &thread_key);
        let ran = catch_unwind(AssertUnwindSafe(|| run_req(&root, &req, &thread_flag, sink, tools.as_ref())));
        thread_jobs.stage_finished(&thread_flag);
        let data = done_data(&thread_key, ran);
        thread_jobs.end(&thread_key, || {
            thread_out.send(&event(EVENT_LOOP_DONE, data));
        });
    });
    if spawned.is_err() {
        // The thread never ran, so nothing else frees the key or the stage; without this the job would stay busy for good.
        jobs.stage_finished(&cancel);
        jobs.end(&key, || {});
        return err("internal", "the helper could not start the Loop job");
    }
    Ok(json!({ "key": key }))
}

/// The GraphKit tools this server bundle ships: the bundled Node and the CLI, both under the core folder the helper
/// sits in (`core/bin/llmide-workspace` finds `core/node/node` and `core/root/graph-kit/bin/graph-kit.js`). `None`
/// when either is missing.
pub fn graph_tools() -> Option<GraphTools> {
    let core = std::env::current_exe().ok()?.parent()?.parent()?.to_path_buf();
    let node = core.join("node").join("node");
    let cli = core.join("root").join("graph-kit").join("bin").join("graph-kit.js");
    (node.is_file() && cli.is_file()).then_some(GraphTools { node, cli })
}

/// Runs one job. A graph job needs the bundle's tools; every other kind is the core's Loop job runner.
fn run_req(root: &Path, req: &JobReq, cancel: &AtomicBool, sink: OutputSink, tools: Option<&GraphTools>) -> Result<Value, FsError> {
    match req.kind {
        JobKind::Graph => match tools {
            Some(tools) => run_graph_job(root, req, tools, cancel),
            None => Err(FsError { code: "unavailable", message: GRAPH_MISSING_MESSAGE.into() }),
        },
        _ => run_job(root, req, &ShellEnv::LoginShell, Some(sink), cancel),
    }
}

/// The sink that turns the job's output into `loop_output` events, one per chunk, tagged with the job's key. It is the
/// core's capped sink, so the SSH channel carries at most what the desktop's live view shows: a stage that prints for
/// minutes must not stream its whole output over the link.
fn output_sink(out: &Arc<Out>, key: &str) -> OutputSink {
    let out = Arc::clone(out);
    let key = key.to_string();
    capped_sink(move |text: &str, is_stdout: bool| {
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

/// Makes SIGHUP stop the jobs and end the helper, after the clone is stopped too, the same as the end of input. The jobs
/// run in their own process groups, so without this they would keep running after the helper is gone. A watcher thread
/// does the work, since a signal handler may only touch an atomic. The file watcher and the searches run in this process
/// with no child processes, so exiting leaves nothing of theirs behind.
pub fn exit_on_hangup(jobs: Arc<Jobs>, clones: Arc<Clones>) {
    let handler: extern "C" fn(libc::c_int) = on_hangup;
    // SAFETY: the handler only stores into an atomic, which is allowed inside a signal handler. The action is zeroed and
    // then given its handler, an empty mask and SA_RESTART, so a read on stdin is restarted rather than failing with EINTR,
    // which the reader would take for the end of input.
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = handler as libc::sighandler_t;
        action.sa_flags = libc::SA_RESTART;
        libc::sigemptyset(&mut action.sa_mask);
        libc::sigaction(libc::SIGHUP, &action, std::ptr::null_mut());
    }
    std::thread::spawn(move || loop {
        if HANGUP.load(Ordering::SeqCst) {
            jobs.stop_and_wait(EXIT_WAIT);
            clones.stop_for_exit();
            std::process::exit(0);
        }
        std::thread::sleep(Duration::from_millis(100));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The end of input waits for a short command that is still running, so its git child is not cut mid-write.
    #[test]
    fn stop_waits_for_a_short_command_in_flight() {
        let jobs = Arc::new(Jobs::new());
        let guard = jobs.command_started(usize::MAX).expect("a command starts");
        let finisher = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(guard);
        });
        let started = Instant::now();
        jobs.stop_and_wait(Duration::from_secs(4));
        assert!(started.elapsed() >= Duration::from_millis(250), "the stop did not wait for the command");
        finisher.join().unwrap();
    }

    /// The bound holds: a command that never ends does not keep the stop waiting past `wait`.
    #[test]
    fn stop_gives_up_after_its_bound() {
        let jobs = Arc::new(Jobs::new());
        let _stuck = jobs.command_started(usize::MAX).expect("a command starts");
        let started = Instant::now();
        jobs.stop_and_wait(Duration::from_millis(200));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    /// At the cap a new short command is refused and not counted; a finished one frees its place again.
    #[test]
    fn a_command_over_the_cap_is_refused_and_not_counted() {
        let jobs = Arc::new(Jobs::new());
        let first = jobs.command_started(2).expect("the first command starts");
        let _second = jobs.command_started(2).expect("the second command starts");
        assert!(jobs.command_started(2).is_none(), "a third command is over the cap of two");
        drop(first);
        assert!(jobs.command_started(2).is_some(), "a freed place is taken again");
    }

    /// The try-guard answers at once while a mutation holds the lock, and is free again after it is released.
    #[test]
    fn the_try_guard_does_not_wait_for_a_mutation() {
        let jobs = Arc::new(Jobs::new());
        let held = jobs.mutation_guard();
        let other = Arc::clone(&jobs);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(other.try_mutation_guard().is_none());
        });
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)), Ok(true), "the try-guard must not wait for the mutation");
        drop(held);
        assert!(jobs.try_mutation_guard().is_some());
    }

    /// The cancel-all takes only `active`, so it returns even while the registry lock is held, as during an end event
    /// whose send failed.
    #[test]
    fn cancel_all_does_not_need_the_registry_lock() {
        let jobs = Arc::new(Jobs::new());
        let _held = lock(&jobs.state);
        let (tx, rx) = std::sync::mpsc::channel();
        let other = Arc::clone(&jobs);
        std::thread::spawn(move || {
            other.cancel_all();
            let _ = tx.send(());
        });
        assert!(rx.recv_timeout(Duration::from_secs(2)).is_ok(), "cancel_all waited for the registry lock");
    }

    /// The host's silence cancels a running job once the limit passes, without any EOF or hang-up.
    #[test]
    fn silent_host_cancels_a_running_job() {
        let jobs = Jobs::new();
        let flag = jobs.begin("run:stage").ok().expect("the job starts");
        let limit = Duration::from_millis(100);
        assert!(!cancel_if_host_silent(&jobs, limit), "the limit has not passed yet");
        std::thread::sleep(Duration::from_millis(150));
        assert!(cancel_if_host_silent(&jobs, limit), "a silent host past the limit cancels the job");
        assert!(flag.load(Ordering::SeqCst));
    }

    /// Lines from the host keep the job alive: each one restarts the silence clock.
    #[test]
    fn host_lines_keep_a_running_job_alive() {
        let jobs = Jobs::new();
        let flag = jobs.begin("run:stage").ok().expect("the job starts");
        let limit = Duration::from_millis(200);
        for _ in 0..4 {
            std::thread::sleep(Duration::from_millis(100));
            jobs.heard_from_host();
            assert!(!cancel_if_host_silent(&jobs, limit));
        }
        assert!(!flag.load(Ordering::SeqCst));
    }

    /// With no job running a silent host costs nothing: there is nothing to cancel.
    #[test]
    fn silence_without_a_job_cancels_nothing() {
        let jobs = Jobs::new();
        assert!(!cancel_if_host_silent(&jobs, Duration::ZERO));
    }

    /// The git commands that change the repository are guarded; the read-only ones answer without waiting.
    #[test]
    fn only_the_writing_git_commands_are_guarded() {
        for cmd in ["git_stage", "git_discard", "git_commit", "git_checkout", "git_stash_pop", "git_merge", "git_tag_create"] {
            assert!(is_git_write(cmd), "{cmd} must be guarded");
        }
        for cmd in ["git_status", "git_diff", "git_show", "git_log", "git_branches", "git_tags", "git_stash_list", "git_identity"] {
            assert!(!is_git_write(cmd), "{cmd} is a read");
        }
    }

    /// The commands that change a worktree or the index are the serialised ones; the reads are not.
    #[test]
    fn only_the_writing_commands_are_serialised() {
        for cmd in [
            "loop_worktree_prepare",
            "loop_worktree_remove",
            "loop_worktree_remove_if_empty",
            "loop_worktree_checkpoint",
            "loop_worktree_restore",
            "loop_worktree_state_sync",
            "loop_revert_paths",
            "loop_clear_factory_output",
            "docgen_write",
            "note_save",
            "note_create",
            "note_rename",
            "notes_delete_many",
        ] {
            assert!(is_mutating(cmd), "{cmd} must be serialised");
        }
        for cmd in ["loop_worktree_list", "loop_worktree_status", "loop_worktree_diff", "loop_work_root", "loop_spec"] {
            assert!(!is_mutating(cmd), "{cmd} is a read and must stay parallel");
        }
    }

    /// A fake Node: `sh` runs the copied CLI, which writes a one-node graph to its `--out` path.
    #[cfg(unix)]
    fn fake_tools(name: &str, body: &str) -> (std::path::PathBuf, GraphTools) {
        let dir = std::env::temp_dir().join(format!("llmide-helper-graph-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("project")).unwrap();
        let cli = dir.join("fake-cli.js");
        std::fs::write(&cli, body).unwrap();
        (dir.join("project"), GraphTools { node: "/bin/sh".into(), cli })
    }

    #[cfg(unix)]
    fn graph_req(mode: &str) -> JobReq {
        JobReq {
            kind: JobKind::Graph,
            stage_id: String::new(),
            loop_id: String::new(),
            rel: String::new(),
            run_id: None,
            expected_hash: None,
            timeout_secs: None,
            graph: Some(llmide_workspace_core::graph_gen::GraphSpec { mode: mode.into(), ..Default::default() }),
            fix: false,
        }
    }

    #[cfg(unix)]
    const WRITES_ONE_NODE: &str = "out=\"\"\nwhile [ $# -gt 0 ]; do if [ \"$1\" = \"--out\" ]; then out=\"$2\"; fi; shift; done\nprintf '{\"nodes\":[{\"id\":\"a\"}],\"edges\":[]}' > \"$out\"\n";

    fn silent_sink() -> OutputSink {
        capped_sink(|_: &str, _: bool| {})
    }

    /// A graph job runs the bundle's generator on the open folder and its result is the generated file's summary.
    #[cfg(unix)]
    #[test]
    fn a_graph_job_runs_the_generator_and_reports_the_graph() {
        let (root, tools) = fake_tools("ok", WRITES_ONE_NODE);
        let result = run_req(&root, &graph_req("code"), &AtomicBool::new(false), silent_sink(), Some(&tools)).unwrap();
        assert_eq!(result, json!({"path": "system/graph/graph-code.json", "nodes": 1, "edges": 0}));
        assert!(root.join("system/graph/graph-code.json").is_file());
        let _ = std::fs::remove_dir_all(root.parent().unwrap());
    }

    /// Without the bundle's tools the job is refused with a message the desktop can show, not a crash.
    #[cfg(unix)]
    #[test]
    fn a_graph_job_without_the_bundled_generator_says_so() {
        let (root, _tools) = fake_tools("missing", WRITES_ONE_NODE);
        let refused = run_req(&root, &graph_req("code"), &AtomicBool::new(false), silent_sink(), None).unwrap_err();
        assert_eq!(refused.code, "unavailable");
        assert_eq!(refused.message, GRAPH_MISSING_MESSAGE);
        let _ = std::fs::remove_dir_all(root.parent().unwrap());
    }

    /// The job's cancel flag stops the generator, and the job ends as a cancellation.
    #[cfg(unix)]
    #[test]
    fn a_cancelled_graph_job_ends_as_a_cancellation() {
        let (root, tools) = fake_tools("cancel", "sleep 30\n");
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&cancel);
        let stopper = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            flag.store(true, Ordering::SeqCst);
        });
        let refused = run_req(&root, &graph_req("code"), &cancel, silent_sink(), Some(&tools)).unwrap_err();
        stopper.join().unwrap();
        assert_eq!(refused.message, llmide_workspace_core::graph_gen::CANCELLED);
        let _ = std::fs::remove_dir_all(root.parent().unwrap());
    }
}
