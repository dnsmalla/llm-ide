//! End to end over the real binary's stdin and stdout: bad input is answered and the next request still runs, and
//! the process exits 0 when input ends.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use llmide_workspace_core::loops::exec::{LIVE_CUT_NOTE, MAX_LIVE_BYTES};
use llmide_workspace_core::loops::spec::command_hash;
use serde_json::{json, Value};

#[test]
fn bad_and_oversized_lines_are_answered_and_the_helper_keeps_running() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_llmide-workspace"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("the helper starts");
    let mut stdin = child.stdin.take().expect("stdin");
    let stdout = child.stdout.take().expect("stdout");

    // The oversized request is one line of 64 MB + 1 byte, so it must be refused without being parsed.
    let oversized_pad = "x".repeat(64 * 1024 * 1024);
    let writer = std::thread::spawn(move || {
        writeln!(stdin, r#"{{"id":1,"cmd":"hello","args":{{}}}}"#).unwrap();
        writeln!(stdin, "{{not json").unwrap();
        writeln!(stdin, r#"{{"id":2,"cmd":"hello","args":{{"pad":"{oversized_pad}"}}}}"#).unwrap();
        writeln!(stdin, r#"{{"id":3,"cmd":"hello","args":{{}}}}"#).unwrap();
        // Dropping stdin here is the end of input the desktop sends when it closes.
    });

    let lines: Vec<String> = BufReader::new(stdout).lines().map(Result::unwrap).collect();
    writer.join().unwrap();
    let status = child.wait().expect("the helper ends");
    assert!(status.success(), "the helper exits 0 at end of input");

    let replies: Vec<serde_json::Value> = lines.iter().map(|l| serde_json::from_str(l).expect("one JSON object per line")).collect();
    assert_eq!(replies.len(), 4, "{lines:?}");
    assert_eq!(replies[0]["id"], 1);
    assert_eq!(replies[0]["ok"]["protocol"], 3);
    assert_eq!(replies[1]["id"], 0);
    assert_eq!(replies[1]["err"]["code"], "bad_request");
    assert_eq!(replies[2]["id"], 0);
    assert_eq!(replies[2]["err"]["code"], "bad_request");
    assert_eq!(replies[3]["id"], 3);
    assert_eq!(replies[3]["ok"]["protocol"], 3);
}

/// A server user's home folder under the temp directory, canonical (macOS links `/var` to `/private/var`), removed on
/// drop so a failed test leaves nothing behind.
struct TempHome {
    path: PathBuf,
}

impl TempHome {
    fn new(tag: &str) -> Self {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("llmide-stdio-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Self { path: std::fs::canonicalize(&dir).unwrap() }
    }
}

impl Drop for TempHome {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// A running helper with its home folder set, its replies read on a thread so a test can time one.
struct Helper {
    child: Child,
    stdin: Option<ChildStdin>,
    replies: Receiver<Value>,
}

impl Helper {
    fn start(home: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_llmide-workspace"))
            .env("HOME", home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("the helper starts");
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().expect("stdout");
        let (tx, replies) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(value) = line.map_err(|_| ()).and_then(|l| serde_json::from_str::<Value>(&l).map_err(|_| ())) else {
                    return;
                };
                if tx.send(value).is_err() {
                    return;
                }
            }
        });
        Self { child, stdin, replies }
    }

    fn send(&mut self, line: &Value) {
        let stdin = self.stdin.as_mut().expect("input is still open");
        writeln!(stdin, "{line}").expect("the helper takes the request");
    }

    /// The reply to `id`, skipping events (which carry no id). Panics when it does not come within `wait`.
    fn reply(&self, id: u64, wait: Duration) -> Value {
        let deadline = Instant::now() + wait;
        loop {
            let left = deadline.checked_duration_since(Instant::now()).unwrap_or_else(|| panic!("no reply to {id} in time"));
            let value = self.replies.recv_timeout(left).unwrap_or_else(|_| panic!("no reply to {id} in time"));
            if value.get("id") == Some(&json!(id)) {
                return value;
            }
        }
    }

    /// Ends the input, which is what the desktop does when it closes the channel.
    fn close_input(&mut self) {
        self.stdin.take();
    }

    /// Stops reading the helper's output. The reader thread then ends on its next line and closes the pipe, so the
    /// helper's next write fails the way a dead SSH channel does.
    fn stop_reading(&mut self) {
        self.replies = mpsc::channel().1;
    }

    /// Waits for the helper to exit within `wait` and returns its status.
    fn wait_exit(&mut self, wait: Duration) -> ExitStatus {
        let deadline = Instant::now() + wait;
        loop {
            if let Some(status) = self.child.try_wait().expect("the helper can be polled") {
                return status;
            }
            assert!(Instant::now() < deadline, "the helper did not exit within {wait:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// Writes a project with one loop whose one stage runs `command`, and returns the project's folder.
fn project_with_stage(home: &Path, command: &str) -> PathBuf {
    let project = home.join("project");
    std::fs::create_dir_all(project.join("system")).unwrap();
    let loop_json = json!({"loops": [{"id": "l1", "name": "Loop", "config": {"stages": [
        {"id": "s1", "name": "Stage", "kind": "shellCommand", "enabled": true, "command": command}
    ]}}]});
    std::fs::write(project.join("system").join("loop.json"), loop_json.to_string()).unwrap();
    project
}

fn open_line(id: u64, project: &Path) -> Value {
    json!({"id": id, "cmd": "open", "args": {"root": project.to_string_lossy()}})
}

fn job_start_line(id: u64, command: &str) -> Value {
    let req = json!({"kind": "stage", "stageId": "s1", "loopId": "l1", "expectedHash": command_hash(command), "timeoutSecs": 60});
    json!({"id": id, "cmd": "loop_job_start", "args": {"req": req}})
}

/// Waits until `path` holds a process id (the stage writes its own pid there first thing).
fn wait_for_pid(path: &Path) -> i32 {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(pid) = std::fs::read_to_string(path).ok().and_then(|text| text.trim().parse::<i32>().ok()) {
            return pid;
        }
        assert!(Instant::now() < deadline, "the stage never wrote its pid");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Whether process `pid` is gone within `wait` (an exited process that is reaped answers ESRCH).
fn process_gone(pid: i32, wait: Duration) -> bool {
    let deadline = Instant::now() + wait;
    loop {
        // SAFETY: signal 0 only checks that the process exists; nothing is sent.
        let alive = unsafe { libc::kill(pid, 0) } == 0;
        if !alive {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn explorer_answers_during_a_loop_stage() {
    let home = TempHome::new("explorer");
    let command = "sleep 10";
    let project = project_with_stage(&home.path, command);
    let mut helper = Helper::start(&home.path);
    helper.send(&open_line(1, &project));
    assert!(helper.reply(1, Duration::from_secs(10))["ok"].is_object());
    helper.send(&job_start_line(2, command));
    assert_eq!(helper.reply(2, Duration::from_secs(10))["ok"]["key"], ":s1");
    // The stage sleeps for 10 s, so a listing answered inside 1 s proves the stage does not hold the Explorer.
    helper.send(&json!({"id": 3, "cmd": "fs_list_dir", "args": {"req": {"path": ""}}}));
    let listed = helper.reply(3, Duration::from_secs(1));
    assert!(listed["ok"]["entries"].is_array(), "{listed}");
    helper.close_input();
    // The end of input cancels the stage, so the helper exits well before the 10 s sleep would have ended.
    assert!(helper.wait_exit(Duration::from_secs(6)).success());
}

#[test]
fn stdin_eof_kills_a_running_stage() {
    let home = TempHome::new("eof");
    let pid_file = home.path.join("stage.pid");
    let command = format!("echo $$ > '{}'; sleep 60", pid_file.display());
    let project = project_with_stage(&home.path, &command);
    let mut helper = Helper::start(&home.path);
    helper.send(&open_line(1, &project));
    assert!(helper.reply(1, Duration::from_secs(10))["ok"].is_object());
    helper.send(&job_start_line(2, &command));
    assert_eq!(helper.reply(2, Duration::from_secs(10))["ok"]["key"], ":s1");
    let stage_pid = wait_for_pid(&pid_file);
    helper.close_input();
    assert!(helper.wait_exit(Duration::from_secs(6)).success());
    assert!(process_gone(stage_pid, Duration::from_secs(5)), "the stage {stage_pid} outlived the helper");
}

#[test]
fn a_failed_stdout_write_stops_the_stage() {
    let home = TempHome::new("pipe");
    let pid_file = home.path.join("stage.pid");
    // Prints a line every 0.1 s, so the helper has output to write once the pipe is gone. It ignores SIGPIPE: otherwise
    // the stage would die of the closed pipe by itself, and the test would pass without the helper stopping it.
    let command = format!("trap '' PIPE; echo $$ > '{}'; while true; do echo tick; sleep 0.1; done", pid_file.display());
    let project = project_with_stage(&home.path, &command);
    let mut helper = Helper::start(&home.path);
    helper.send(&open_line(1, &project));
    assert!(helper.reply(1, Duration::from_secs(10))["ok"].is_object());
    helper.send(&job_start_line(2, &command));
    assert_eq!(helper.reply(2, Duration::from_secs(10))["ok"]["key"], ":s1");
    let stage_pid = wait_for_pid(&pid_file);
    helper.stop_reading();
    // The helper's write fails, it stops the stage and exits; the stage must not outlive it.
    assert!(helper.wait_exit(Duration::from_secs(10)).success());
    assert!(process_gone(stage_pid, Duration::from_secs(5)), "the stage {stage_pid} outlived the dead channel");
}

#[test]
fn hangup_kills_a_running_stage() {
    let home = TempHome::new("hup");
    let pid_file = home.path.join("stage.pid");
    let command = format!("echo $$ > '{}'; sleep 60", pid_file.display());
    let project = project_with_stage(&home.path, &command);
    let mut helper = Helper::start(&home.path);
    helper.send(&open_line(1, &project));
    assert!(helper.reply(1, Duration::from_secs(10))["ok"].is_object());
    helper.send(&job_start_line(2, &command));
    assert_eq!(helper.reply(2, Duration::from_secs(10))["ok"]["key"], ":s1");
    let stage_pid = wait_for_pid(&pid_file);
    // SAFETY: the pid is the helper's own child, still running, so the signal reaches the helper and nothing else.
    assert_eq!(unsafe { libc::kill(helper.child.id() as i32, libc::SIGHUP) }, 0);
    assert!(helper.wait_exit(Duration::from_secs(6)).success());
    assert!(process_gone(stage_pid, Duration::from_secs(5)), "the stage {stage_pid} outlived the hang-up");
}

/// A chatty stage sends only the capped live output over the link: about `MAX_LIVE_BYTES` of `loop_output`, one cut
/// line, and nothing after it, while the Explorer keeps answering. The stage then sleeps, so the Explorer's answer is
/// certain to arrive while the job still runs.
#[test]
fn a_chatty_stage_sends_capped_live_output() {
    let home = TempHome::new("chatty");
    let command = r"head -c 6000000 /dev/zero | tr '\0' 'a'; sleep 2";
    let project = project_with_stage(&home.path, command);
    let mut helper = Helper::start(&home.path);
    helper.send(&open_line(1, &project));
    assert!(helper.reply(1, Duration::from_secs(10))["ok"].is_object());
    helper.send(&job_start_line(2, command));
    assert_eq!(helper.reply(2, Duration::from_secs(10))["ok"]["key"], ":s1");
    helper.send(&json!({"id": 3, "cmd": "fs_list_dir", "args": {"req": {"path": ""}}}));

    // Collect every line until the job's end, so the output and the Explorer answer can be counted together.
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut output_bytes = 0usize;
    let mut cut_notes = 0usize;
    let mut explorer_answer_before_end = None;
    let mut ended = false;
    while !ended || explorer_answer_before_end.is_none() {
        let left = deadline.checked_duration_since(Instant::now()).expect("the job ends in time");
        let value = helper.replies.recv_timeout(left).expect("a line from the helper");
        if value.get("id") == Some(&json!(3)) {
            assert!(value["ok"]["entries"].is_array(), "{value}");
            explorer_answer_before_end = Some(!ended);
        } else if value["event"] == "loop_output" {
            let text = value["data"]["text"].as_str().expect("output text");
            output_bytes += text.len();
            if text == LIVE_CUT_NOTE {
                cut_notes += 1;
            }
        } else if value["event"] == "loop_done" {
            ended = true;
        }
    }
    assert_eq!(explorer_answer_before_end, Some(true), "the Explorer answered only after the stage ended");
    assert_eq!(cut_notes, 1, "the cut line is sent exactly once");
    // The cap is reached, and the last 4 KiB chunk that crossed it is the only overshoot.
    assert!(output_bytes >= MAX_LIVE_BYTES, "{output_bytes} bytes of live output is less than the cap");
    assert!(output_bytes <= MAX_LIVE_BYTES + 4096 + LIVE_CUT_NOTE.len(), "{output_bytes} bytes of live output went over the link");
    helper.close_input();
    assert!(helper.wait_exit(Duration::from_secs(10)).success());
}
