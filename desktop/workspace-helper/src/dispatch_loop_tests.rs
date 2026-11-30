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
fn a_note_write_waits_for_the_mutation_guard_a_doc_gen_write_holds() {
    // Why: a Doc Gen revision runs on its own thread and renames inside the same llm-doc folder a note write touches.
    // Both take the mutation guard, so a note write waits while another mutating command holds it. The guard is held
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
    assert!(reply.get("ok").is_some(), "{reply}");
    assert!(started.elapsed() >= std::time::Duration::from_millis(300), "the note write waited for the guard");
    holder.join().unwrap();
}
