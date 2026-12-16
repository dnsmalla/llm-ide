// Loop commands and jobs through the dispatcher: `loop_job_start`, `loop_cancel`, and the short commands answered
// off the queue. Included into the dispatcher's test module, so it shares that module's fixture and imports.

/// A project whose one loop has one stage running `command`, the stage the Loop jobs below start.
fn write_loop(project: &Path, command: &str) {
    std::fs::create_dir_all(project.join("system")).unwrap();
    let loop_json = json!({"loops": [{"id": "l1", "name": "Loop", "config": {"stages": [
        {"id": "s1", "name": "Stage", "kind": "shellCommand", "enabled": true, "command": command}
    ]}}]});
    std::fs::write(project.join("system").join("loop.json"), loop_json.to_string()).unwrap();
}

/// `loop_job_start` for stage `s1` of loop `l1`, approved with the hash of `command`.
fn job_start_line(id: u64, command: &str) -> String {
    let req = json!({"kind": "stage", "stageId": "s1", "loopId": "l1", "expectedHash": command_hash(command), "timeoutSecs": 30});
    json!({"id": id, "cmd": "loop_job_start", "args": {"req": req}}).to_string()
}

/// The reply to `loop_cancel {key}`, taken the way the reader answers it: outside the serial worker.
fn cancel_job(f: &Fixture, key: &str) -> Value {
    let line = json!({"id": 91, "cmd": "loop_cancel", "args": {"key": key}}).to_string();
    let req = parse_request(line.as_bytes()).unwrap();
    cancel_now(&f.session.searches, &f.session.clones, &f.session.jobs, &req)
}

/// Every line the helper has written so far, parsed.
fn wire_lines(captured: &Arc<Mutex<Vec<u8>>>) -> Vec<Value> {
    let text = String::from_utf8(captured.lock().unwrap().clone()).unwrap();
    text.lines().map(|l| serde_json::from_str::<Value>(l).unwrap()).collect()
}

/// Waits for the `loop_done` event of job `key` and returns its data.
fn job_done(captured: &Arc<Mutex<Vec<u8>>>, key: &str) -> Value {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    loop {
        if let Some(event) = wire_lines(captured).into_iter().find(|v| v["event"] == "loop_done" && v["data"]["key"] == key) {
            return event["data"].clone();
        }
        assert!(std::time::Instant::now() < deadline, "no loop_done for {key}");
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

/// The text job `key` wrote to `stream` ("stdout" or "stderr"), in the order it arrived.
fn job_output(captured: &Arc<Mutex<Vec<u8>>>, key: &str, stream: &str) -> String {
    wire_lines(captured)
        .iter()
        .filter(|v| v["event"] == "loop_output" && v["data"]["key"] == key && v["data"]["stream"] == stream)
        .map(|v| v["data"]["text"].as_str().unwrap().to_string())
        .collect()
}

/// Waits for the reply with `id` (events have no id, so they are skipped) and returns it.
fn reply_to(captured: &Arc<Mutex<Vec<u8>>>, id: u64) -> Value {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    loop {
        if let Some(reply) = wire_lines(captured).into_iter().find(|v| v["id"] == id) {
            return reply;
        }
        assert!(std::time::Instant::now() < deadline, "no reply to {id}");
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

#[test]
fn loop_job_streams_and_finishes() {
    let mut f = Fixture::new("loop-job");
    let project = f.open_project();
    let command = "printf out; printf err >&2";
    write_loop(&project, command);
    let started = ok_of(&f.call(&job_start_line(1, command))).clone();
    assert_eq!(started["key"], ":s1");
    let done = job_done(&f.captured, ":s1");
    assert_eq!(done["ok"]["exitCode"], 0, "{done}");
    assert!(done.get("error").is_none(), "{done}");
    assert_eq!(job_output(&f.captured, ":s1", "stdout"), "out");
    assert_eq!(job_output(&f.captured, ":s1", "stderr"), "err");
}

#[test]
fn loop_cancel_bypasses_queue() {
    let mut f = Fixture::new("loop-cancel");
    let project = f.open_project();
    write_loop(&project, "sleep 30");
    ok_of(&f.call(&job_start_line(1, "sleep 30")));
    assert_eq!(cancel_job(&f, ":s1"), json!({"id": 91, "ok": null}));
    let done = job_done(&f.captured, ":s1");
    assert_eq!(done["ok"]["cancelled"], true, "{done}");
}

#[test]
fn second_start_with_the_same_key_is_busy() {
    let mut f = Fixture::new("loop-busy");
    let project = f.open_project();
    write_loop(&project, "sleep 30");
    ok_of(&f.call(&job_start_line(1, "sleep 30")));
    assert_eq!(code_of(&f.call(&job_start_line(2, "sleep 30"))), "busy");
    cancel_job(&f, ":s1");
    job_done(&f.captured, ":s1");
}

#[test]
fn large_output_is_capped_in_the_reply() {
    let mut f = Fixture::new("loop-large");
    let project = f.open_project();
    let command = "dd if=/dev/zero bs=1000000 count=6 2>/dev/null | tr '\\0' a";
    write_loop(&project, command);
    ok_of(&f.call(&job_start_line(1, command)));
    let done = job_done(&f.captured, ":s1");
    assert_eq!(done["ok"]["exitCode"], 0, "{done}");
    let stdout = done["ok"]["stdout"].as_str().unwrap();
    // The core keeps the head and the tail of at most 400 000 bytes, with a marker for what it dropped between them.
    assert!(stdout.contains("bytes omitted"), "the reply says the output was cut");
    assert!(stdout.len() < 401_000, "the reply keeps the core cap, kept {} bytes", stdout.len());
}

#[test]
fn loop_short_command_answers_by_its_id_off_the_queue() {
    let mut f = Fixture::new("loop-short");
    f.open_project();
    let line = json!({"id": 9, "cmd": "loop_work_root", "args": {}}).to_string();
    let req = parse_request(line.as_bytes()).unwrap();
    assert!(runs_in_background(&req));
    run_in_background(&f.session, req);
    let reply = reply_to(&f.captured, 9);
    assert!(reply["ok"].is_string(), "{reply}");
}

#[test]
fn notes_reads_run_in_background_but_a_delete_stays_on_the_reader() {
    // Why: a walk or a batch of heads can take a while and must not hold the reader; a delete needs the session's trasher.
    let read = parse_request(json!({"id": 11, "cmd": "notes_list", "args": {}}).to_string().as_bytes()).unwrap();
    let heads = parse_request(json!({"id": 12, "cmd": "notes_heads", "args": {"rels": []}}).to_string().as_bytes()).unwrap();
    let delete = parse_request(json!({"id": 13, "cmd": "notes_delete_many", "args": {"rels": []}}).to_string().as_bytes()).unwrap();
    assert!(runs_in_background(&read));
    assert!(runs_in_background(&heads));
    assert!(!runs_in_background(&delete));
}

#[test]
fn a_note_write_is_answered_busy_while_a_doc_gen_write_holds_the_guard() {
    // Why: a Doc Gen revision runs on its own thread and renames inside the same llm-doc folder a note write touches.
    // Both take the mutation guard, so a note write must not wait for it (a Loop git step can hold it for 30 minutes and
    // this worker serves every file read): it is answered `busy` at once, as the git writes are. The guard is held
    // here by a thread the test controls, because the session's trasher is not Send and cannot move to a thread.
    let mut f = Fixture::new("note-write-guard");
    f.open_project();
    let jobs = Arc::clone(&f.session.jobs);
    let (held_tx, held_rx) = std::sync::mpsc::channel();
    let holder = std::thread::spawn(move || {
        let _guard = jobs.mutation_guard();
        held_tx.send(()).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(400));
    });
    held_rx.recv().unwrap();
    let started = std::time::Instant::now();
    let reply = f.call(&json!({"id": 21, "cmd": "notes_delete_many", "args": {"rels": []}}).to_string());
    assert_eq!(reply["err"]["code"], "busy", "{reply}");
    assert!(started.elapsed() < std::time::Duration::from_millis(300), "the note write did not wait for the guard");
    holder.join().unwrap();
}

/// The names git has staged in `dir`, read by the test itself so the check does not depend on the helper.
fn staged_names(dir: &Path) -> String {
    let out = std::process::Command::new("git").args(["diff", "--cached", "--name-only"]).current_dir(dir).output().expect("git runs");
    String::from_utf8(out.stdout).unwrap()
}

/// A repository with `f.txt` committed and then changed, in the open project.
fn changed_repo(f: &mut Fixture) -> PathBuf {
    let project = f.open_project();
    std::fs::write(project.join("f.txt"), "one\n").unwrap();
    git(&project, &["init", "-q"]);
    git(&project, &["add", "f.txt"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    std::fs::write(project.join("f.txt"), "two\n").unwrap();
    project
}

#[test]
fn a_git_write_is_busy_while_a_loop_step_holds_the_repository() {
    // Why: a Changes-panel write and a Loop step's git work in the same `.git` collide on index.lock. The write is
    // answered busy at once, changes nothing, and runs once the step is done.
    let mut f = Fixture::new("git-write-busy");
    let project = changed_repo(&mut f);
    let jobs = Arc::clone(&f.session.jobs);
    let held = jobs.mutation_guard();
    let stage = json!({"id": 1, "cmd": "git_stage", "args": {"req": {"paths": ["f.txt"], "stage": true}}}).to_string();
    let reply = f.call(&stage);
    assert_eq!(code_of(&reply), BUSY_CODE);
    assert_eq!(reply["err"]["message"], REPO_BUSY_MESSAGE);
    assert_eq!(staged_names(&project), "", "a busy write changes nothing");
    let status = f.call(r#"{"id":2,"cmd":"git_status","args":{}}"#);
    assert!(ok_of(&status)["entries"].as_array().is_some_and(|e| !e.is_empty()), "a read is answered while the step holds the repository");
    drop(held);
    ok_of(&f.call(&stage.replace("\"id\":1", "\"id\":3")));
    assert_eq!(staged_names(&project), "f.txt\n", "the same write succeeds once the step is done");
}

#[test]
fn a_busy_discard_clears_the_pending_question() {
    // Why: phase 1 of a discard that a Loop step blocks is answered busy; no question is left pending for phase 2.
    let mut f = Fixture::new("busy-discard");
    changed_repo(&mut f);
    let first = f.call(r#"{"id":1,"cmd":"git_discard","args":{"paths":["f.txt"]}}"#);
    assert_eq!(code_of(&first), CONFIRM_REQUIRED_CODE);
    assert!(f.session.pending_confirm.borrow().is_some());
    let jobs = Arc::clone(&f.session.jobs);
    let held = jobs.mutation_guard();
    let busy = f.call(r#"{"id":2,"cmd":"git_discard","args":{"paths":["f.txt"]}}"#);
    assert_eq!(code_of(&busy), BUSY_CODE);
    assert!(f.session.pending_confirm.borrow().is_none(), "a busy answer leaves no pending question");
    drop(held);
}

#[test]
fn background_commands_are_capped_and_a_freed_place_is_taken_again() {
    // Why: each background command is a thread. At the cap a request is refused before its thread exists; a place
    // freed by a finished command is taken again. The guards are held directly, so no real threads are spawned.
    let mut f = Fixture::new("background-cap");
    f.open_project();
    let jobs = Arc::clone(&f.session.jobs);
    let mut held: Vec<_> = (0..MAX_BACKGROUND_COMMANDS).map(|_| jobs.command_started(MAX_BACKGROUND_COMMANDS).expect("under the cap")).collect();
    let line = json!({"id": 31, "cmd": "loop_work_root", "args": {}}).to_string();
    run_in_background(&f.session, parse_request(line.as_bytes()).unwrap());
    let refused = wire_lines(&f.captured).into_iter().find(|l| l["id"] == 31).expect("the refusal is answered");
    assert_eq!(refused["err"]["code"], BUSY_CODE);
    assert_eq!(refused["err"]["message"], BACKGROUND_BUSY_MESSAGE);

    held.pop();
    let line = json!({"id": 32, "cmd": "loop_work_root", "args": {}}).to_string();
    run_in_background(&f.session, parse_request(line.as_bytes()).unwrap());
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let answer = loop {
        if let Some(l) = wire_lines(&f.captured).into_iter().find(|l| l["id"] == 32) {
            break l;
        }
        assert!(std::time::Instant::now() < deadline, "the accepted command is answered");
        std::thread::sleep(std::time::Duration::from_millis(10));
    };
    assert_ne!(answer["err"]["code"], BUSY_CODE, "a place freed by a finished command is taken again: {answer}");
}
