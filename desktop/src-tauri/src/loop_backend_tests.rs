//! Tests for the Loop's SSH routing. A fake helper answers the requests and sends the events a real one would, so no
//! ssh process starts.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use llmide_workspace_core::loops::exec::OutputSink;
use llmide_workspace_core::loops::jobs::JobKind;
use llmide_workspace_core::loops::spec::command_hash;

use super::*;
use crate::confirm::herr;
use crate::project::ProjectInfo;
use crate::ssh_workspace::{EventKind, EventSink, LOOP_PROTOCOL, VERSION_CODE, VERSION_MESSAGE};
use crate::fs_ops::R;
use crate::loop_approval::{remote_approval_status, remote_approve_loop, ApprovalStore};
use crate::workspace_backend::{Connector, WorkspaceApi};
use llmide_workspace_core::loops::env_cache::{ENV_CACHE_STAGE_ID, ENV_CACHE_STAGE_NAME};

/// The Loop jobs of every test share one process-wide registry, and the exit and quit tests check that registry as a
/// whole. Each test takes this lock first, so no other test's job is in the registry while one of them checks it.
static SERIAL: Mutex<()> = Mutex::new(());

fn serial() -> std::sync::MutexGuard<'static, ()> {
    SERIAL.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

type Answer = dyn Fn(&str, &Value) -> Result<Value, FsError> + Send + Sync;

/// A fake helper: it records each request, answers with `answer`, and sends events to the subscribed sinks.
struct FakeHelper {
    protocol: u64,
    calls: Mutex<Vec<(String, Value)>>,
    /// The commands sent with `post`, which get no answer. They are also in `calls`.
    posts: Mutex<Vec<String>>,
    answer: Box<Answer>,
    closed: AtomicBool,
    sinks: Mutex<Vec<(EventKind, EventSink)>>,
}

impl FakeHelper {
    fn new(protocol: u64, answer: impl Fn(&str, &Value) -> Result<Value, FsError> + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            protocol,
            calls: Mutex::new(Vec::new()),
            posts: Mutex::new(Vec::new()),
            answer: Box::new(answer),
            closed: AtomicBool::new(false),
            sinks: Mutex::new(Vec::new()),
        })
    }

    fn calls(&self) -> Vec<(String, Value)> {
        self.calls.lock().unwrap().clone()
    }

    fn sent(&self, cmd: &str) -> Vec<Value> {
        self.calls().into_iter().filter(|(name, _)| name == cmd).map(|(_, args)| args).collect()
    }

    /// Sends one event of `kind` to every subscribed sink, the way the reader thread does.
    fn emit(&self, kind: EventKind, data: Value) {
        for (subscribed, sink) in self.sinks.lock().unwrap().iter() {
            if *subscribed == kind {
                sink(data.clone());
            }
        }
    }

    /// Waits until the helper has been sent `cmd`, so a test can send that command's events after it.
    fn wait_for(&self, cmd: &str) {
        let until = Instant::now() + Duration::from_secs(5);
        while self.sent(cmd).is_empty() {
            assert!(Instant::now() < until, "the helper was sent {cmd}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

impl WorkspaceApi for FakeHelper {
    fn call(&self, cmd: &str, args: Value, _confirm: Option<&str>) -> Result<Value, FsError> {
        self.calls.lock().unwrap().push((cmd.to_string(), args.clone()));
        (self.answer)(cmd, &args)
    }

    fn post(&self, cmd: &str, args: Value) -> Result<(), FsError> {
        self.calls.lock().unwrap().push((cmd.to_string(), args));
        self.posts.lock().unwrap().push(cmd.to_string());
        Ok(())
    }

    fn subscribe(&self, kind: EventKind, sink: EventSink) {
        self.sinks.lock().unwrap().push((kind, sink));
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    fn protocol(&self) -> u64 {
        self.protocol
    }
}

struct FakeConnector(Arc<FakeHelper>);

impl Connector for FakeConnector {
    fn connect(&self) -> R<Arc<dyn WorkspaceApi>> {
        let api: Arc<dyn WorkspaceApi> = self.0.clone();
        Ok(api)
    }
}

/// Answers the calls a connect and a Loop job make: `open`, and `loop_job_start` with the key the helper derives.
fn answers(cmd: &str, args: &Value) -> Result<Value, FsError> {
    match cmd {
        "open" => Ok(json!({"name": "proj", "root": "/srv/proj"})),
        "loop_job_start" => {
            let req: JobReq = serde_json::from_value(args["req"].clone()).expect("a JobReq");
            Ok(json!({"key": job_key(&req)}))
        }
        _ => Ok(json!({})),
    }
}

/// A remote with the server folder already open, so calls go straight to the helper.
fn open_remote() -> Remote {
    let remote = Remote::new();
    remote.set_folder_for_test(Some(ProjectInfo { name: "proj".into(), root: "/srv/proj".into() }));
    remote
}

fn stage_req(run: &str, stage: &str, hash: &str) -> JobReq {
    JobReq {
        fix: false,
        graph: None,
        kind: JobKind::Stage,
        stage_id: stage.into(),
        loop_id: "main".into(),
        rel: String::new(),
        run_id: Some(run.into()),
        expected_hash: Some(hash.into()),
        timeout_secs: None,
    }
}

/// Runs a job on its own thread, so the test can send the helper's events while it waits.
fn spawn_job(remote: Arc<Remote>, helper: Arc<FakeHelper>, req: JobReq, sink: Option<OutputSink>) -> std::thread::JoinHandle<Result<Value, FsError>> {
    std::thread::spawn(move || remote_job(&remote, &FakeConnector(helper), &req, sink))
}

#[test]
fn v2_helper_loop_command_says_server_older() {
    let _serial = serial();
    let helper = FakeHelper::new(2, answers);
    let remote = open_remote();
    let connector = FakeConnector(helper.clone());
    let no = |_: &str, _: bool, _: &str| Ok::<bool, FsError>(false);

    // The Explorer keeps working on a protocol 2 helper.
    let listed = remote.call(&connector, "fs_list_dir", json!({"req": {}}), &no);
    assert!(listed.is_ok(), "the Explorer call still works on protocol 2");

    let refused = remote_short::<Value>(&remote, &connector, "loop_work_root", json!({})).unwrap_err();
    assert_eq!(refused.code, "workspace_version");
    assert!(helper.calls().iter().all(|(cmd, _)| !cmd.starts_with("loop_")), "nothing Loop-related was sent");
}

#[test]
fn stage_flow_ssh_uses_expected_hash() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let hash = command_hash("make test");
    let job = spawn_job(remote, helper.clone(), stage_req("run-hash", "test", &hash), None);
    helper.wait_for("loop_job_start");
    helper.emit(EventKind::Loop, json!({"key": "run-hash:test", "ok": {"exitCode": 0, "cancelled": false}}));

    let result = job.join().unwrap().expect("the job finishes");
    assert_eq!(result, json!({"exitCode": 0, "cancelled": false}));
    let sent = helper.sent("loop_job_start");
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["req"]["expectedHash"], json!(hash));
    assert_eq!(sent[0]["req"]["kind"], json!("stage"));
    assert!(!sent[0].to_string().to_lowercase().contains("token"), "no approval token crosses the wire");
}

#[test]
fn ssh_output_translated_to_ui_event() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let lines: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let collected = lines.clone();
    let sink: OutputSink = Arc::new(move |text: &str, stdout: bool| {
        collected.lock().unwrap().push(output_payload("test", Some("run-out"), stdout, text));
    });
    let job = spawn_job(remote, helper.clone(), stage_req("run-out", "test", "h"), Some(sink));
    helper.wait_for("loop_job_start");
    helper.emit(EventKind::Loop, json!({"key": "run-out:test", "stream": "stdout", "text": "building\n"}));
    helper.emit(EventKind::Loop, json!({"key": "run-out:test", "stream": "stderr", "text": "warning\n"}));
    helper.emit(EventKind::Loop, json!({"key": "run-out:test", "ok": {"exitCode": 0}}));
    job.join().unwrap().expect("the job finishes");

    assert_eq!(
        *lines.lock().unwrap(),
        vec![
            json!({"stageId": "test", "runId": "run-out", "stream": "stdout", "text": "building\n"}),
            json!({"stageId": "test", "runId": "run-out", "stream": "stderr", "text": "warning\n"}),
        ]
    );
}

#[test]
fn helper_error_becomes_the_coded_result() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let job = spawn_job(remote, helper.clone(), stage_req("run-err", "test", "h"), None);
    helper.wait_for("loop_job_start");
    helper.emit(EventKind::Loop, json!({"key": "run-err:test", "error": {"code": "approval_stale", "message": "changed"}}));
    let error = job.join().unwrap().unwrap_err();
    assert_eq!(error.code, "approval_stale");
}

#[test]
fn cancel_sends_loop_cancel_in_ssh() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let job = spawn_job(remote.clone(), helper.clone(), stage_req("run-cancel", "slow", "h"), None);
    helper.wait_for("loop_job_start");

    assert_eq!(cancel_remote_jobs(Some(&remote), "other-run"), 0, "another run's job is left alone");
    assert_eq!(cancel_remote_jobs(Some(&remote), "run-cancel"), 1);
    assert_eq!(helper.sent("loop_cancel"), vec![json!({"key": "run-cancel:slow"})]);

    helper.emit(EventKind::Loop, json!({"key": "run-cancel:slow", "ok": {"cancelled": true}}));
    job.join().unwrap().expect("the job ends with its result");
}

/// A Stop pressed while the host was still asking the server for the spec and roots (no job registered yet) is not lost:
/// the job is stopped as soon as the helper has it.
#[test]
fn stop_before_the_job_starts_still_stops_it_in_ssh() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    crate::loop_runner::request_cancel("run-early");
    let job = spawn_job(remote.clone(), helper.clone(), stage_req("run-early", "s", "h"), None);
    helper.wait_for("loop_cancel");
    assert_eq!(helper.sent("loop_cancel"), vec![json!({"key": "run-early:s"})]);

    helper.emit(EventKind::Loop, json!({"key": "run-early:s", "ok": {"cancelled": true}}));
    job.join().unwrap().expect("the job ends with its result");
    crate::loop_runner::clear_cancel("run-early");
}

#[test]
fn same_job_key_is_refused_while_running() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let first = spawn_job(remote.clone(), helper.clone(), stage_req("run-busy", "s", "h"), None);
    helper.wait_for("loop_job_start");

    let second = remote_job(&remote, &FakeConnector(helper.clone()), &stage_req("run-busy", "s", "h"), None).unwrap_err();
    assert_eq!(second.code, BUSY_CODE);

    helper.emit(EventKind::Loop, json!({"key": "run-busy:s", "ok": {}}));
    first.join().unwrap().expect("the first job finishes");
}

/// Stopping the SSH graph sends `loop_cancel` for the graph job only; a Loop job of the same run keeps running.
#[test]
fn stopping_the_graph_leaves_the_loop_jobs_alone() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let graph_req = JobReq {
        fix: false,
        kind: JobKind::Graph,
        stage_id: String::new(),
        loop_id: String::new(),
        rel: String::new(),
        run_id: None,
        expected_hash: None,
        timeout_secs: None,
        graph: Some(llmide_workspace_core::graph_gen::GraphSpec { mode: "code".into(), ..Default::default() }),
    };
    let graph = {
        let (remote, helper) = (remote.clone(), helper.clone());
        std::thread::spawn(move || remote_job(&remote, &FakeConnector(helper), &graph_req, None))
    };
    helper.wait_for("loop_job_start");
    let stage = spawn_job(remote.clone(), helper.clone(), stage_req("run-keep", "s", "h"), None);
    // The graph's start already counts as one: wait for the stage job's own start, or its result could be sent first.
    wait_until(|| helper.sent("loop_job_start").len() >= 2);

    assert_eq!(cancel_remote_key(Some(&remote), ":graph:code"), 1, "only the graph job is stopped");
    let cancels: Vec<Value> = helper.sent(CMD_LOOP_CANCEL);
    assert_eq!(cancels, vec![json!({"key": ":graph:code"})]);

    helper.emit(EventKind::Loop, json!({"key": ":graph:code", "ok": {"path": "x", "nodes": 0, "edges": 0}}));
    helper.emit(EventKind::Loop, json!({"key": "run-keep:s", "ok": {}}));
    graph.join().unwrap().expect("the graph job ends");
    stage.join().unwrap().expect("the stage job ends");
}

/// A Loop's graph step carries its run id, so the run's Stop (`cancel_remote_jobs` with that id) stops the server's
/// generation. Without the id the job key has no run prefix and the Stop left it running on the server.
#[test]
fn stopping_a_loop_run_stops_its_graph_step() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let run = {
        let (remote, helper) = (remote.clone(), helper.clone());
        std::thread::spawn(move || crate::graph_gen::generate_remote_for_run(&remote, &FakeConnector(helper), graph_spec(None), Some("run-graph")))
    };
    helper.wait_for("loop_job_start");
    assert_eq!(helper.sent("loop_job_start")[0]["req"]["runId"], "run-graph");

    assert_eq!(cancel_remote_jobs(Some(&remote), "other-run"), 0, "another run's graph is left alone");
    assert_eq!(cancel_remote_jobs(Some(&remote), "run-graph"), 1, "the run's graph step is stopped");
    assert_eq!(helper.sent(CMD_LOOP_CANCEL), vec![json!({"key": "run-graph:graph:code"})]);

    helper.emit(EventKind::Loop, json!({"key": "run-graph:graph:code", "ok": {"path": "x", "nodes": 0, "edges": 0}}));
    run.join().unwrap().expect("the graph job ends with its result");
}

/// Answers like `answers`, but refuses a graph start the way a helper that predates the Graph kind does.
fn answers_older_helper(cmd: &str, args: &Value) -> Result<Value, FsError> {
    if cmd == "loop_job_start" && args["req"]["kind"] == "graph" {
        return Err(FsError {
            code: "bad_request",
            message: "the argument `req` is missing or invalid: unknown variant `graph`, expected one of `stage`, `fault`, `env`".into(),
        });
    }
    answers(cmd, args)
}

fn graph_spec(target: Option<&str>) -> llmide_workspace_core::graph_gen::GraphSpec {
    llmide_workspace_core::graph_gen::GraphSpec { mode: "code".into(), target: target.map(str::to_string), out: None, auto: false }
}

/// The SSH graph generation starts a `graph` job carrying the spec, and its result is the server's graph summary.
#[test]
fn ssh_graph_generation_sends_the_spec_as_a_graph_job() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let run = {
        let (remote, helper) = (remote.clone(), helper.clone());
        std::thread::spawn(move || crate::graph_gen::generate_remote(&remote, &FakeConnector(helper), graph_spec(Some("code/app"))))
    };
    helper.wait_for("loop_job_start");
    let sent = helper.sent("loop_job_start");
    assert_eq!(sent[0]["req"]["kind"], "graph");
    assert_eq!(sent[0]["req"]["graph"], json!({"mode": "code", "target": "code/app", "out": null, "auto": false}));
    assert_eq!(sent[0]["req"]["timeoutSecs"], json!(crate::graph_gen::REMOTE_TIMEOUT_SECS), "the SSH run asks for the longest limit");
    helper.emit(EventKind::Loop, json!({"key": ":graph:code", "ok": {"path": "system/graph/graph-code.json", "nodes": 3, "edges": 2}}));
    let done = run.join().unwrap().expect("the graph job ends");
    assert_eq!(done.path, "system/graph/graph-code.json");
    assert_eq!((done.nodes, done.edges), (3, 2));
}

/// A helper that predates the Graph kind refuses the start; the user is told the server part is older.
#[test]
fn an_older_helper_refusing_the_graph_kind_says_its_part_is_older() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers_older_helper);
    let remote = Arc::new(open_remote());
    let refused = crate::graph_gen::generate_remote(&remote, &FakeConnector(helper), graph_spec(None)).unwrap_err();
    assert_eq!((refused.code, refused.message.as_str()), (VERSION_CODE, VERSION_MESSAGE));
}

/// Other refusals keep their own text: only the unknown graph kind and an `unsupported` answer mean an older server.
#[test]
fn other_graph_start_refusals_keep_their_text() {
    let _serial = serial();
    let remote = Arc::new(open_remote());
    let other = FakeHelper::new(LOOP_PROTOCOL, |cmd, args| {
        if cmd == "loop_job_start" {
            return Err(FsError { code: "loop_failed", message: "boom".into() });
        }
        answers(cmd, args)
    });
    let refused = crate::graph_gen::generate_remote(&remote, &FakeConnector(other), graph_spec(None)).unwrap_err();
    assert_eq!((refused.code, refused.message.as_str()), ("loop_failed", "boom"));
    let unsupported = FakeHelper::new(LOOP_PROTOCOL, |cmd, args| {
        if cmd == "loop_job_start" {
            return Err(FsError { code: "unsupported", message: "no such command".into() });
        }
        answers(cmd, args)
    });
    // A fresh remote: the first one keeps the client it connected to, which answers `loop_failed`.
    let fresh = Arc::new(open_remote());
    let mapped = crate::graph_gen::generate_remote(&fresh, &FakeConnector(unsupported), graph_spec(None)).unwrap_err();
    assert_eq!(mapped.code, VERSION_CODE);
}

/// A connector that cannot reach the server, so a run returns before its job registers.
struct RefusingConnector;

impl Connector for RefusingConnector {
    fn connect(&self) -> R<Arc<dyn WorkspaceApi>> {
        Err(FsError { code: "lost_connection", message: "no link".into() })
    }
}

/// A Stop that lands before a run registers, followed by a run that returns early, must not stop the next run of the
/// same mode: the early return clears the stop mark it left behind.
#[test]
fn a_stop_left_by_an_early_return_does_not_stop_the_next_graph_run() {
    let _serial = serial();
    cancel_remote_key(Some(&open_remote()), ":graph:code");
    let early = crate::graph_gen::generate_remote(&open_remote(), &RefusingConnector, graph_spec(None));
    assert_eq!(early.unwrap_err().code, "lost_connection", "the first run returns before its job registers");

    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let next = {
        let (remote, helper) = (remote.clone(), helper.clone());
        std::thread::spawn(move || crate::graph_gen::generate_remote(&remote, &FakeConnector(helper), graph_spec(None)))
    };
    helper.wait_for("loop_job_start");
    helper.emit(EventKind::Loop, json!({"key": ":graph:code", "ok": {"path": "system/graph/graph-code.json", "nodes": 1, "edges": 0}}));
    assert!(next.join().unwrap().is_ok(), "the next run completes");
    assert_eq!(helper.sent(CMD_LOOP_CANCEL), Vec::<Value>::new(), "the stale stop was not sent to the next run");
}

/// A Stop that lands after the graph job's key is published but before the helper has the job is not lost: the job is
/// stopped as soon as it starts.
#[test]
fn a_stop_before_the_graph_job_starts_is_sent_once_it_starts() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    cancel_remote_key(Some(&remote), ":graph:code");
    let run = {
        let (remote, helper) = (remote.clone(), helper.clone());
        std::thread::spawn(move || crate::graph_gen::generate_remote(&remote, &FakeConnector(helper), graph_spec(None)))
    };
    helper.wait_for(CMD_LOOP_CANCEL);
    assert_eq!(helper.sent(CMD_LOOP_CANCEL), vec![json!({"key": ":graph:code"})]);
    helper.emit(EventKind::Loop, json!({"key": ":graph:code", "error": {"code": "loop_failed", "message": llmide_workspace_core::graph_gen::CANCELLED}}));
    let stopped = run.join().unwrap().unwrap_err();
    assert_eq!(stopped.message, llmide_workspace_core::graph_gen::CANCELLED);
}

#[test]
fn backend_identity_requires_pin() {
    let _serial = serial();
    assert_eq!(identity_text(Some(("alice@host:22".into(), "SHA256:abc".into()))), Ok("ssh:alice@host:22#SHA256:abc".into()));
    assert_eq!(identity_text(Some(("alice@host:22".into(), String::new()))), Err(RECONNECT_MESSAGE.to_string()));
    assert_eq!(identity_text(None), Err(RECONNECT_MESSAGE.to_string()));
}

#[test]
fn local_backend_has_no_identity() {
    let _serial = serial();
    // The test process is not in SSH mode, so an approval keeps the local binding (no backend).
    assert_eq!(backend_identity(), Ok(None));
}

// ---- A fake server that holds the Loop's items, for the approval and job flows ----------------------------------

const PROJECT: &str = "/srv/proj";
const WORK: &str = "/srv/proj/.factory/work";
const SSH_AA: &str = "ssh:u@h:22#aa";
const SSH_BB: &str = "ssh:u@h:22#bb";
const NOW: u64 = 1_000;

/// Loop "l1" as the server holds it: one shell stage `s1` (with the given command), the setup command, a Regression
/// stage `r1`, and one fault verify.
fn items(stage_command: &str) -> Value {
    json!({
        "loopName": "Build",
        "stages": [
            {"loop_id": "l1", "stage_id": "s1", "name": "Test", "kind": "shellCommand", "command": stage_command},
            {"loop_id": "l1", "stage_id": ENV_CACHE_STAGE_ID, "name": ENV_CACHE_STAGE_NAME, "kind": "shellCommand", "command": "npm ci"}
        ],
        "faults": [{"rel": "system/faults/f.md", "command": "printf ok"}]
    })
}

/// The server's answer to `loop_spec`. `bad_hash` makes it pair every text with a wrong hash.
fn spec_reply(items: &Value, args: &Value, bad_hash: bool) -> Value {
    let (command, name, loop_id, kind) = match args["kind"].as_str() {
        Some("loop") => return items.clone(),
        Some("fault") => (items["faults"][0]["command"].as_str().unwrap_or_default().to_string(), "Fault".to_string(), "l1", "shellCommand"),
        Some("env") => ("npm ci".to_string(), ENV_CACHE_STAGE_NAME.to_string(), "l1", "shellCommand"),
        _ if args["stageId"] == json!("r1") => (String::new(), "Regression".to_string(), "l1", "regressionSweep"),
        _ => {
            let stage = items["stages"].as_array().into_iter().flatten().find(|st| st["stage_id"] == args["stageId"]).cloned().unwrap_or(Value::Null);
            (stage["command"].as_str().unwrap_or_default().to_string(), stage["name"].as_str().unwrap_or_default().to_string(), "l1", "shellCommand")
        }
    };
    let hash = if bad_hash { "0".repeat(64) } else { command_hash(&command) };
    json!({"command": command, "hash": hash, "loopId": loop_id, "loopName": items["loopName"], "stageName": name, "kind": kind})
}

/// A helper that answers as the server: `loop_spec` reads the shared items, which a test may change.
fn server_helper(items: Arc<Mutex<Value>>, bad_hash: bool) -> Arc<FakeHelper> {
    FakeHelper::new(LOOP_PROTOCOL, move |cmd, args| match cmd {
        "loop_spec" => Ok(spec_reply(&items.lock().unwrap(), args, bad_hash)),
        "loop_work_root" => Ok(json!(WORK)),
        _ => answers(cmd, args),
    })
}

/// Waits until `done` holds, for at most two seconds, so a broken fix fails instead of hanging.
fn wait_until(done: impl Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(2);
    while !done() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Sends the helper's `loop_done` for `key` once the `nth` job (1-based) has been started, from another thread. The
/// count matters when one test starts several jobs: an earlier start must not release a later job's emitter early.
fn finish_job_later(helper: Arc<FakeHelper>, nth: usize, key: &'static str, ok: Value) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        wait_until(|| helper.sent("loop_job_start").len() >= nth);
        helper.emit(EventKind::Loop, json!({"key": key, "ok": ok}));
    })
}

fn stage_run_json() -> Value {
    json!({"exitCode": 0, "stdout": "", "stderr": "", "timedOut": false, "cancelled": false, "durationMs": 1})
}

#[test]
fn approve_loop_mints_a_grant_bound_to_the_link_for_every_item() {
    let _serial = serial();
    let server = Arc::new(Mutex::new(items("make test")));
    let helper = server_helper(server, false);
    let (remote, conn, store) = (open_remote(), FakeConnector(helper), ApprovalStore::new());
    let out = remote_approve_loop(&remote, &conn, "l1", Some(SSH_AA), &store, NOW, |_, _| true).unwrap().expect("accepted");
    let (project, work) = (PathBuf::from(PROJECT), PathBuf::from(WORK));
    let later = NOW + 1;
    assert!(store.authorize_stage_at(&out.token, &project, &work, "l1", "s1", "make test", Some(SSH_AA), later).is_ok());
    assert!(store.authorize_stage_at(&out.token, &project, &work, "l1", ENV_CACHE_STAGE_ID, "npm ci", Some(SSH_AA), later).is_ok(), "the setup is covered");
    assert!(store.authorize_fault_at(&out.token, &project, &work, "system/faults/f.md", "printf ok", Some(SSH_AA), later).is_ok());
    assert!(store.authorize_stage_at(&out.token, &project, &work, "l1", "s1", "make test", None, later).is_err(), "not this computer");
    assert!(store.authorize_stage_at(&out.token, &project, &work, "l1", "s1", "make test", Some(SSH_BB), later).is_err(), "not another host key");
    let status = remote_approval_status(&remote, &conn, "l1", Some(SSH_AA), &store, later).unwrap();
    assert!(status.approved);
    assert_eq!(status.token.as_deref(), Some(out.token.as_str()));
}

#[test]
fn approval_status_is_pending_until_the_loop_is_approved() {
    let _serial = serial();
    let server = Arc::new(Mutex::new(items("make test")));
    let (remote, conn, store) = (open_remote(), FakeConnector(server_helper(server, false)), ApprovalStore::new());
    let before = remote_approval_status(&remote, &conn, "l1", Some(SSH_AA), &store, NOW).unwrap();
    assert!(!before.approved);
    assert_eq!(before.pending, 3, "two stages and one fault verify");
    remote_approve_loop(&remote, &conn, "l1", Some(SSH_AA), &store, NOW, |_, _| true).unwrap();
    assert!(remote_approval_status(&remote, &conn, "l1", Some(SSH_AA), &store, NOW + 1).unwrap().approved);
}

#[test]
fn command_changed_between_dialog_and_reread_is_declined() {
    let _serial = serial();
    let server = Arc::new(Mutex::new(items("make test")));
    let (remote, conn, store) = (open_remote(), FakeConnector(server_helper(server.clone(), false)), ApprovalStore::new());
    let err = remote_approve_loop(&remote, &conn, "l1", Some(SSH_AA), &store, NOW, |_, _| {
        // The file changes while the dialog is open.
        *server.lock().unwrap() = items("make test -j9");
        true
    })
    .unwrap_err();
    assert!(err.message.contains("changed while the approval was open"), "{}", err.message);
    assert!(!remote_approval_status(&remote, &conn, "l1", Some(SSH_AA), &store, NOW + 1).unwrap().approved, "nothing was granted");
}

#[test]
fn stage_run_refuses_a_hash_the_server_does_not_match() {
    let _serial = serial();
    let server = Arc::new(Mutex::new(items("make test")));
    let helper = server_helper(server, true);
    let (remote, store) = (open_remote(), ApprovalStore::new());
    let grant = Grant { store: &store, token: Some("any"), backend: Some(SSH_AA), now: NOW };
    let err = remote_stage(&remote, &FakeConnector(helper.clone()), &grant, "s1", Some("l1"), None, None, false, None).unwrap_err();
    assert_eq!(err.code, "loop_failed");
    assert!(err.message.contains("does not match"));
    assert!(helper.sent("loop_job_start").is_empty(), "nothing was sent");
}

#[test]
fn stage_run_sends_the_hash_of_the_text_the_host_approved() {
    let _serial = serial();
    let server = Arc::new(Mutex::new(items("make test")));
    let helper = server_helper(server.clone(), false);
    let (remote, conn, store) = (open_remote(), FakeConnector(helper.clone()), ApprovalStore::new());
    let out = remote_approve_loop(&remote, &conn, "l1", Some(SSH_AA), &store, NOW, |_, _| true).unwrap().expect("accepted");
    let grant = Grant { store: &store, token: Some(&out.token), backend: Some(SSH_AA), now: NOW + 1 };
    let emitter = finish_job_later(helper.clone(), 1, ":s1", stage_run_json());
    let run = remote_stage(&remote, &conn, &grant, "s1", Some("l1"), None, None, false, None).unwrap();
    emitter.join().unwrap();
    assert_eq!(run.exit_code, Some(0));
    let sent = helper.sent("loop_job_start");
    assert_eq!(sent[0]["req"]["expectedHash"], json!(command_hash("make test")));
}

#[test]
fn regression_stage_runs_without_approval_and_not_in_a_worktree() {
    let _serial = serial();
    let server = Arc::new(Mutex::new(items("make test")));
    let helper = server_helper(server, false);
    let (remote, store) = (open_remote(), ApprovalStore::new());
    let grant = Grant { store: &store, token: None, backend: None, now: NOW };
    let emitter = finish_job_later(helper.clone(), 1, ":r1", stage_run_json());
    remote_stage(&remote, &FakeConnector(helper.clone()), &grant, "r1", Some("l1"), None, None, false, None).expect("the sweep runs");
    emitter.join().unwrap();
    let sent = helper.sent("loop_job_start");
    assert_eq!(sent[0]["req"]["stageId"], json!("r1"));
    assert!(sent[0]["req"]["expectedHash"].is_null(), "the sweep needs no hash");

    let refused = remote_stage(&remote, &FakeConnector(helper.clone()), &grant, "r1", Some("l1"), Some("w1"), None, false, None).unwrap_err();
    assert_eq!(refused.message, "Regression stages cannot run in a factory worktree");
    assert_eq!(helper.sent("loop_job_start").len(), 1, "the refused run sent nothing");
}

#[test]
fn env_hit_runs_without_a_grant_and_sends_no_hash() {
    let _serial = serial();
    let server = Arc::new(Mutex::new(items("make test")));
    let helper = server_helper(server, false);
    let (remote, store) = (open_remote(), ApprovalStore::new());
    let conn = FakeConnector(helper.clone());
    // No token at all, then a token with no grant behind it: neither sends a hash, so a hit still runs.
    for (nth, token) in [(1, None), (2, Some("no-such-grant"))] {
        let grant = Grant { store: &store, token, backend: Some(SSH_AA), now: NOW };
        let emitter = finish_job_later(helper.clone(), nth, "run-env:env", json!({"status": "restored", "message": "m", "key": null, "output": null}));
        let prepared = remote_env(&remote, &conn, &grant, "l1", "run-env", None, None).expect("a hit needs no grant");
        emitter.join().unwrap();
        assert_eq!(prepared.status, "restored");
    }
    for sent in helper.sent("loop_job_start") {
        assert!(sent["req"]["expectedHash"].is_null());
    }
}

#[test]
fn env_setup_sends_the_hash_when_the_host_holds_a_grant() {
    let _serial = serial();
    let server = Arc::new(Mutex::new(items("make test")));
    let helper = server_helper(server.clone(), false);
    let (remote, conn, store) = (open_remote(), FakeConnector(helper.clone()), ApprovalStore::new());
    let out = remote_approve_loop(&remote, &conn, "l1", Some(SSH_AA), &store, NOW, |_, _| true).unwrap().expect("accepted");
    let grant = Grant { store: &store, token: Some(&out.token), backend: Some(SSH_AA), now: NOW + 1 };
    let emitter = finish_job_later(helper.clone(), 1, "run-env2:env", json!({"status": "built", "message": "m", "key": "k", "output": ""}));
    remote_env(&remote, &conn, &grant, "l1", "run-env2", None, None).unwrap();
    emitter.join().unwrap();
    assert_eq!(helper.sent("loop_job_start")[0]["req"]["expectedHash"], json!(command_hash("npm ci")));
}

#[test]
fn a_job_past_its_ceiling_is_stopped_and_reported() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = open_remote();
    let req = stage_req("run-slow", "slow", "h");
    let err = remote_job_within(&remote, &FakeConnector(helper.clone()), &req, None, Duration::from_millis(200)).unwrap_err();
    assert_eq!(err.code, "loop_timeout");
    assert_eq!(helper.sent("loop_cancel"), vec![json!({"key": "run-slow:slow"})], "the helper is told to stop it");
}

/// A Stop pressed after the job is registered but before the start reply has been handled: the helper had no job to
/// stop, so the host sends the stop again once the reply arrives.
#[test]
fn stop_before_the_start_reply_is_sent_again_after_it() {
    let _serial = serial();
    let slot: Arc<Mutex<Option<Arc<Remote>>>> = Arc::new(Mutex::new(None));
    let stopper = slot.clone();
    let helper = FakeHelper::new(LOOP_PROTOCOL, move |cmd, args| {
        if cmd == "loop_job_start" {
            let remote = stopper.lock().unwrap().clone();
            if let Some(remote) = remote {
                cancel_remote_jobs(Some(&remote), "run-race");
            }
        }
        answers(cmd, args)
    });
    let remote = Arc::new(open_remote());
    *slot.lock().unwrap() = Some(remote.clone());
    let req = stage_req("run-race", "s", "h");
    let emitter = {
        let helper = helper.clone();
        std::thread::spawn(move || {
            wait_until(|| helper.sent("loop_cancel").len() >= 2);
            helper.emit(EventKind::Loop, json!({"key": "run-race:s", "ok": stage_run_json()}));
        })
    };
    remote_job(&remote, &FakeConnector(helper.clone()), &req, None).expect("the job ends");
    emitter.join().unwrap();
    assert_eq!(helper.sent("loop_cancel").len(), 2, "the stop before the reply, and again after it");
}

/// Each kind's wait is its own limit plus the grace: env setup defaults to 30 minutes, a stage to 10.
#[test]
fn job_ceiling_follows_the_kinds_default_limit() {
    let _serial = serial();
    let mut env = stage_req("run-ceil", "s", "h");
    env.kind = JobKind::Env;
    env.timeout_secs = None;
    assert_eq!(job_ceiling(&env), Duration::from_secs(1830));
    let mut stage = stage_req("run-ceil", "s", "h");
    stage.timeout_secs = None;
    assert_eq!(job_ceiling(&stage), Duration::from_secs(630));
    stage.timeout_secs = Some(60);
    assert_eq!(job_ceiling(&stage), Duration::from_secs(90));
}

/// While a remote job waits the host pings the helper, and once the job has ended the pings stop, so an idle server
/// is never pinged.
#[test]
fn host_pings_the_helper_only_while_a_job_runs() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let req = stage_req("run-ping", "quiet", "h");
    let (helper_for_job, remote_for_job) = (helper.clone(), remote.clone());
    let job = std::thread::spawn(move || {
        remote_job_paced(&remote_for_job, &FakeConnector(helper_for_job), &req, None, Duration::from_secs(60), Duration::from_millis(40))
    });
    helper.wait_for("loop_job_start");
    wait_until(|| helper.sent(CMD_LOOP_PING).len() >= 2);
    assert_eq!(helper.sent(CMD_LOOP_PING)[0], json!({}), "a ping carries no arguments");

    helper.emit(EventKind::Loop, json!({"key": "run-ping:quiet", "ok": {}}));
    job.join().unwrap().expect("the job ends with its result");
    let after_end = helper.sent(CMD_LOOP_PING).len();
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(helper.sent(CMD_LOOP_PING).len(), after_end, "no ping once the job has ended");
}

/// A ping that gets no answer (a silently dropped network holds the call for its whole timeout) does not hold the
/// wait: the job's result is still taken at once.
#[test]
fn a_ping_that_hangs_does_not_hold_the_wait() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, |cmd, args| {
        if cmd == CMD_LOOP_PING {
            std::thread::sleep(Duration::from_secs(3));
        }
        answers(cmd, args)
    });
    let remote = Arc::new(open_remote());
    let req = stage_req("run-hung-ping", "quiet", "h");
    let (helper_for_job, remote_for_job) = (helper.clone(), remote.clone());
    let job = std::thread::spawn(move || {
        remote_job_paced(&remote_for_job, &FakeConnector(helper_for_job), &req, None, Duration::from_secs(60), Duration::from_millis(40))
    });
    helper.wait_for("loop_job_start");
    wait_until(|| !helper.sent(CMD_LOOP_PING).is_empty());
    let asked = Instant::now();
    helper.emit(EventKind::Loop, json!({"key": "run-hung-ping:quiet", "ok": {}}));
    job.join().unwrap().expect("the job ends with its result");
    assert!(asked.elapsed() < Duration::from_secs(2), "the result did not wait for the hung ping");
}

/// A helper that never answers a ping does not end the channel: pings are posted and nothing waits for them. Before
/// `post`, each ping waited out its timeout, and an unanswered one ended the channel and the job with it.
#[test]
fn unanswered_pings_do_not_end_the_job() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let req = stage_req("run-silent-ping", "quiet", "h");
    let (helper_for_job, remote_for_job) = (helper.clone(), remote.clone());
    let job = std::thread::spawn(move || {
        remote_job_paced(&remote_for_job, &FakeConnector(helper_for_job), &req, None, Duration::from_secs(60), Duration::from_millis(40))
    });
    helper.wait_for("loop_job_start");
    wait_until(|| helper.posts.lock().unwrap().len() >= 3);
    assert!(helper.posts.lock().unwrap().iter().all(|cmd| cmd == CMD_LOOP_PING), "only pings are posted");
    assert!(!helper.is_closed(), "unanswered pings leave the channel open");

    helper.emit(EventKind::Loop, json!({"key": "run-silent-ping:quiet", "ok": {}}));
    job.join().unwrap().expect("the job ends with its result");
    assert!(!helper.is_closed(), "the channel is still open after the job");
}

/// Quitting the app stops an SSH stage: the exit sends `loop_cancel` for it, and the wait ends when the helper reports
/// the job's end.
#[test]
fn exit_sends_loop_cancel_and_waits_for_the_remote_job() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let job = spawn_job(remote.clone(), helper.clone(), stage_req("run-quit", "slow", "h"), None);
    helper.wait_for("loop_job_start");

    let until = Instant::now() + Duration::from_secs(5);
    send_remote_stops(&remote, until);
    assert_eq!(helper.sent("loop_cancel"), vec![json!({"key": "run-quit:slow"})]);

    helper.emit(EventKind::Loop, json!({"key": "run-quit:slow", "ok": {"cancelled": true}}));
    assert_eq!(wait_remote_jobs(until), 0, "the job ended within the budget");
    job.join().unwrap().expect("the job ends with its result");
}

/// A helper that never reports the end does not hold the exit past its budget: the wait gives up and reports the job.
#[test]
fn exit_gives_up_on_a_remote_job_that_never_ends() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let job = spawn_job(remote.clone(), helper.clone(), stage_req("run-stuck", "slow", "h"), None);
    helper.wait_for("loop_job_start");

    let started = Instant::now();
    let left = wait_remote_jobs(Instant::now() + Duration::from_millis(300));
    assert!(left >= 1, "the stuck job is still counted");
    assert!(started.elapsed() < Duration::from_secs(3), "the wait stayed within its budget");

    helper.emit(EventKind::Loop, json!({"key": "run-stuck:slow", "ok": {}}));
    job.join().unwrap().expect("the job ends once the helper reports it");
}

/// A running SSH stage refuses an update or a rebuild, as a local one does.
#[test]
fn a_running_remote_stage_blocks_an_update() {
    let _serial = serial();
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let job = spawn_job(remote.clone(), helper.clone(), stage_req("run-block", "slow", "h"), None);
    helper.wait_for("loop_job_start");

    assert!(crate::loop_runner::refuse_if_stage_running().is_err(), "a remote stage counts as running");

    helper.emit(EventKind::Loop, json!({"key": "run-block:slow", "ok": {}}));
    job.join().unwrap().expect("the job finishes");
}

/// The output of an SSH environment setup reaches the live sink while the setup runs, as a local stage's does.
#[test]
fn env_setup_output_reaches_the_sink_live() {
    let _serial = serial();
    let server = Arc::new(Mutex::new(items("npm ci")));
    let helper = server_helper(server, false);
    let (remote, conn, store) = (open_remote(), FakeConnector(helper.clone()), ApprovalStore::new());
    let seen: Arc<Mutex<Vec<(String, bool)>>> = Arc::new(Mutex::new(Vec::new()));
    let sink_seen = seen.clone();
    let sink: OutputSink = Arc::new(move |text: &str, stdout: bool| sink_seen.lock().unwrap().push((text.to_string(), stdout)));
    let grant = Grant { store: &store, token: None, backend: Some(SSH_AA), now: NOW };
    let setup = {
        let helper = helper.clone();
        std::thread::scope(|scope| {
            let job = scope.spawn(|| remote_env(&remote, &conn, &grant, "l1", "run-envout", None, Some(sink.clone())));
            wait_until(|| helper.sent("loop_job_start").len() >= 1);
            helper.emit(EventKind::Loop, json!({"key": "run-envout:env", "text": "added 412 packages\n", "stream": "stdout"}));
            helper.emit(EventKind::Loop, json!({"key": "run-envout:env", "ok": {"status": "built", "message": "m", "key": "k", "output": ""}}));
            job.join().unwrap()
        })
    };
    assert_eq!(setup.expect("the setup ends with its result").status, "built");
    assert_eq!(seen.lock().unwrap().clone(), vec![("added 412 packages\n".to_string(), true)]);
}

/// The lost link keeps its code on the wire, because the screen ends the run as Interrupted only on that code. The
/// exact JSON pinned here is what `loop-kit/packages/core/test/native-stage-exec.test.mjs` feeds through `isLostConnection`.
#[test]
fn a_lost_server_link_reaches_the_screen_with_its_code() {
    let error = LoopError::from_remote(crate::ssh_workspace::lost());
    let wire = serde_json::to_value(&error).expect("a Loop error serializes");
    assert_eq!(wire, json!({"code": "lost_connection", "message": "The connection to the server was lost."}));
}

/// Every other failure stays the plain text the screen has always shown, with the same message.
#[test]
fn every_other_loop_failure_reaches_the_screen_as_its_text() {
    let error = LoopError::from_remote(herr("loop_failed", "The stage could not start."));
    assert_eq!(serde_json::to_value(&error).expect("a Loop error serializes"), json!("The stage could not start."));
    assert_eq!(LoopError::from_remote(herr("io", "disk full")).into_text(), "disk full");
    assert_eq!(LoopError::from("local failure".to_string()).into_text(), "local failure");
}
