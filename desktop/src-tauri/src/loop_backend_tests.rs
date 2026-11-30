//! Tests for the Loop's SSH routing. A fake helper answers the requests and sends the events a real one would, so no
//! ssh process starts.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use llmide_workspace_core::loops::exec::OutputSink;
use llmide_workspace_core::loops::jobs::JobKind;
use llmide_workspace_core::loops::spec::command_hash;

use super::*;
use crate::project::ProjectInfo;
use crate::ssh_workspace::{EventKind, EventSink, LOOP_PROTOCOL};
use crate::fs_ops::R;
use crate::workspace_backend::{Connector, WorkspaceApi};

type Answer = dyn Fn(&str, &Value) -> Result<Value, FsError> + Send + Sync;

/// A fake helper: it records each request, answers with `answer`, and sends events to the subscribed sinks.
struct FakeHelper {
    protocol: u64,
    calls: Mutex<Vec<(String, Value)>>,
    answer: Box<Answer>,
    closed: AtomicBool,
    sinks: Mutex<Vec<(EventKind, EventSink)>>,
}

impl FakeHelper {
    fn new(protocol: u64, answer: impl Fn(&str, &Value) -> Result<Value, FsError> + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            protocol,
            calls: Mutex::new(Vec::new()),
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
        kind: JobKind::Stage,
        stage_id: stage.into(),
        loop_id: "main".into(),
        rel: String::new(),
        run_id: Some(run.into()),
        expected_hash: hash.into(),
        timeout_secs: None,
    }
}

/// Runs a job on its own thread, so the test can send the helper's events while it waits.
fn spawn_job(remote: Arc<Remote>, helper: Arc<FakeHelper>, req: JobReq, sink: Option<OutputSink>) -> std::thread::JoinHandle<Result<Value, FsError>> {
    std::thread::spawn(move || remote_job(&remote, &FakeConnector(helper), &req, sink))
}

#[test]
fn v2_helper_loop_command_says_server_older() {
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

#[test]
fn same_job_key_is_refused_while_running() {
    let helper = FakeHelper::new(LOOP_PROTOCOL, answers);
    let remote = Arc::new(open_remote());
    let first = spawn_job(remote.clone(), helper.clone(), stage_req("run-busy", "s", "h"), None);
    helper.wait_for("loop_job_start");

    let second = remote_job(&remote, &FakeConnector(helper.clone()), &stage_req("run-busy", "s", "h"), None).unwrap_err();
    assert_eq!(second.code, BUSY_CODE);

    helper.emit(EventKind::Loop, json!({"key": "run-busy:s", "ok": {}}));
    first.join().unwrap().expect("the first job finishes");
}

#[test]
fn backend_identity_requires_pin() {
    assert_eq!(identity_text(Some(("alice@host:22".into(), "SHA256:abc".into()))), Ok("ssh:alice@host:22#SHA256:abc".into()));
    assert_eq!(identity_text(Some(("alice@host:22".into(), String::new()))), Err(RECONNECT_MESSAGE.to_string()));
    assert_eq!(identity_text(None), Err(RECONNECT_MESSAGE.to_string()));
}

#[test]
fn local_backend_has_no_identity() {
    // The test process is not in SSH mode, so an approval keeps the local binding (no backend).
    assert_eq!(backend_identity(), Ok(None));
}
