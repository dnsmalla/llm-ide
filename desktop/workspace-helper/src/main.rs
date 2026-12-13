//! `llmide-workspace`: serves the Explorer's file, git, search and watch commands for one server folder.
//!
//! It reads one JSON request per line on stdin and writes responses and events on stdout (see `protocol`). It has
//! no network listener and runs as the SSH user. Requests run one at a time in order, except that a search cancel
//! and a clone cancel are answered at once. A clone runs on its own thread, so the other requests are answered while
//! it runs. A Loop job runs on its own thread, and so does a short Loop command, which is answered by its id. The
//! process ends when stdin closes or the terminal hangs up: the Loop jobs are stopped first, then the watcher, any
//! search and any clone, so no child process outlives the helper.

mod clone_credential;
mod dispatch;
mod loop_jobs;
mod project_setup;
mod protocol;
mod session;

use std::io::{self, BufRead, BufReader};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

use llmide_workspace_core::search::Searches;
use loop_jobs::Jobs;
use session::Clones;

use protocol::{err_response, parse_request, read_bounded_line, Line, Out, Request, MAX_LINE_BYTES};
use serde_json::Value;

/// How many requests may wait for the worker. When the queue is full the reader blocks, so a flood of requests
/// stops being read instead of piling up in memory. A `project_search_cancel` is answered by the reader only while
/// the reader is not blocked here; behind a full queue it waits its turn, so the cap is kept small.
const QUEUE_CAPACITY: usize = 8;

/// One item for the worker, in the order the lines arrived. Answers to refused lines travel the same queue, so
/// every reply comes out in request order, not ahead of a request still waiting.
enum Job {
    Run(Request),
    Refused(Value),
}

fn main() {
    let clones = Arc::new(Clones::new());
    let jobs = Arc::new(Jobs::new());
    // A failed write ends the process, so the clone is stopped first: git runs in its own process group and would
    // otherwise outlive the helper.
    let stop_clone = Arc::clone(&clones);
    // A failed write also ends the process, so the Loop jobs are stopped first: their process groups would otherwise
    // outlive the helper. Each stop waits within its own bound.
    let stop_jobs = Arc::clone(&jobs);
    let out = Arc::new(Out::stdout(Box::new(move || {
        stop_jobs.stop_for_exit(loop_jobs::EXIT_WAIT);
        stop_clone.stop_for_exit();
    })));
    let searches = Arc::new(Searches::new());
    let (tx, rx) = mpsc::sync_channel::<Job>(QUEUE_CAPACITY);
    let worker = {
        let out = Arc::clone(&out);
        let searches = Arc::clone(&searches);
        let clones = Arc::clone(&clones);
        let jobs = Arc::clone(&jobs);
        thread::spawn(move || {
            let mut session = session::Session::new(Arc::clone(&out), searches, clones, jobs);
            for job in rx {
                match job {
                    // Spawns the command's thread and returns at once, so the queue keeps moving.
                    Job::Run(req) if dispatch::runs_in_background(&req) => dispatch::run_in_background(&session, req),
                    Job::Run(req) => {
                        let reply = dispatch::handle_request(&mut session, &req);
                        out.send(&reply);
                    }
                    Job::Refused(reply) => {
                        out.send(&reply);
                    }
                }
            }
            session.shutdown();
        })
    };
    loop_jobs::exit_on_hangup(Arc::clone(&jobs), Arc::clone(&clones));
    loop_jobs::watch_host_silence(Arc::clone(&jobs));
    read_requests(BufReader::new(io::stdin().lock()), &out, &searches, &clones, &jobs, &tx);
    // The jobs are stopped before the queue drains, so a start still queued behind them is refused, not run.
    jobs.stop_and_wait(loop_jobs::EXIT_WAIT);
    drop(tx);
    if !join_within(&worker, WORKER_WAIT) {
        // The worker's own shutdown did not run, so the clone it would have stopped is stopped here: git runs in its
        // own process group and would outlive the helper.
        clones.stop_for_exit();
    }
    std::process::exit(0);
}

/// How long the helper waits for the worker once input has ended. A command stuck in a blocked syscall (a hung network
/// mount) would otherwise keep the process on the server forever. Leaving it behind is safe: file writes go to a
/// temp file that is renamed into place (workspace-core `fs::write_file`), so the target is never half-written.
const WORKER_WAIT: Duration = Duration::from_secs(10);

/// Waits at most `wait` for `handle` to finish and returns whether it did. A thread still running at the bound is
/// left to the process exit.
fn join_within(handle: &thread::JoinHandle<()>, wait: Duration) -> bool {
    let deadline = Instant::now() + wait;
    while !handle.is_finished() {
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(20));
    }
    true
}

/// Reads lines until end of input. A line that is too long is refused and reading goes on. Every line the host sends
/// counts as a sign of life for the Loop idle watch, the pings included.
fn read_requests<R: BufRead>(mut reader: R, out: &Out, searches: &Searches, clones: &Clones, jobs: &Jobs, tx: &mpsc::SyncSender<Job>) {
    loop {
        let line = match read_bounded_line(&mut reader, MAX_LINE_BYTES) {
            Ok(Line::Eof) | Err(_) => return,
            Ok(line) => line,
        };
        jobs.heard_from_host();
        match line {
            Line::Eof => return,
            Line::TooLong => {
                let reply = err_response(0, "bad_request", "the request line is longer than 64 MB");
                queue(tx, jobs, Job::Refused(reply));
            }
            Line::Text(bytes) | Line::Unterminated(bytes) if bytes.iter().all(u8::is_ascii_whitespace) => {}
            Line::Text(bytes) | Line::Unterminated(bytes) => route(out, searches, clones, jobs, tx, &bytes),
        }
    }
}

fn route(out: &Out, searches: &Searches, clones: &Clones, jobs: &Jobs, tx: &mpsc::SyncSender<Job>, bytes: &[u8]) {
    match parse_request(bytes) {
        Err(reply) => {
            queue(tx, jobs, Job::Refused(reply));
        }
        Ok(req) if dispatch::is_immediate(&req) => {
            out.send(&dispatch::cancel_now(searches, clones, jobs, &req));
        }
        Ok(req) => {
            // The worker only stops after this loop ends, so the send cannot fail while input is still open.
            queue(tx, jobs, Job::Run(req));
        }
    }
}

/// Hands `job` to the worker. While the queue is full the reader cannot read, so the host's pings go unread; the line
/// being queued is itself a sign of life, so the idle watch is kept quiet until the worker takes it. Silence is then
/// measured again only while the reader is waiting for input.
fn queue(tx: &mpsc::SyncSender<Job>, jobs: &Jobs, mut job: Job) {
    loop {
        match tx.try_send(job) {
            Err(mpsc::TrySendError::Full(back)) => {
                jobs.heard_from_host();
                job = back;
                thread::sleep(std::time::Duration::from_millis(50));
            }
            // Sent, or the worker is gone (it only stops after the reader ends).
            _ => return,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A worker that has finished is joined at once; one still running is left behind at the bound, not waited for.
    #[test]
    fn the_worker_wait_is_bounded() {
        let done = thread::spawn(|| {});
        thread::sleep(Duration::from_millis(50));
        let started = Instant::now();
        assert!(join_within(&done, Duration::from_secs(5)));
        assert!(started.elapsed() < Duration::from_secs(1));

        let stuck = thread::spawn(|| thread::sleep(Duration::from_secs(30)));
        let started = Instant::now();
        assert!(!join_within(&stuck, Duration::from_millis(300)), "a worker still running at the bound is not joined");
        let waited = started.elapsed();
        assert!(waited >= Duration::from_millis(280) && waited < Duration::from_secs(2), "waited {waited:?}");
    }

    /// A reader blocked on a full queue keeps the idle watch quiet, so a busy worker never gets healthy Loop jobs cancelled.
    #[test]
    fn a_reader_waiting_on_a_full_queue_is_not_host_silence() {
        let jobs = Arc::new(Jobs::new());
        let (tx, rx) = mpsc::sync_channel::<Job>(1);
        tx.send(Job::Refused(Value::Null)).unwrap();
        let waiter = {
            let jobs = Arc::clone(&jobs);
            thread::spawn(move || queue(&tx, &jobs, Job::Refused(Value::Null)))
        };
        thread::sleep(std::time::Duration::from_millis(300));
        // Sample until it refreshes: on a loaded runner one sample can land between the waiter's 50 ms refreshes.
        // Without refreshes the silence only grows (already >= 300 ms), so no sample could ever be under 100 ms.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while jobs.silent_for() >= std::time::Duration::from_millis(100) {
            assert!(std::time::Instant::now() < deadline, "the blocked reader counts as hearing the host");
            thread::sleep(std::time::Duration::from_millis(20));
        }
        let _ = rx.recv();
        waiter.join().unwrap();
        assert!(rx.try_recv().is_ok(), "the queued job reaches the worker");
    }

    /// A ping is answered by the reader itself and resets the host-silence clock, so a healthy link never looks dead.
    #[test]
    fn a_ping_is_answered_and_counts_as_a_sign_of_life() {
        let buf = Arc::new(std::sync::Mutex::new(Vec::new()));
        let out = Out::new(Box::new(protocol::Capture(buf.clone())), false);
        let searches = Searches::new();
        let clones = Clones::new();
        let jobs = Jobs::new();
        let (tx, _rx) = mpsc::sync_channel::<Job>(2);
        thread::sleep(std::time::Duration::from_millis(150));
        assert!(jobs.silent_for() >= std::time::Duration::from_millis(150));
        let input = "{\"id\":9,\"cmd\":\"loop_ping\",\"args\":{}}\n";
        read_requests(io::Cursor::new(input.as_bytes().to_vec()), &out, &searches, &clones, &jobs, &tx);
        let text = String::from_utf8(buf.lock().unwrap().clone()).unwrap();
        assert_eq!(text, "{\"id\":9,\"ok\":null}\n");
        assert!(jobs.silent_for() < std::time::Duration::from_millis(100), "the ping restarted the silence clock");
    }

    #[test]
    fn a_full_queue_blocks_the_reader_without_dropping_requests() {
        let (tx, rx) = mpsc::sync_channel::<Job>(2);
        let input: String = (1..=5).map(|i| format!("{{\"id\":{i},\"cmd\":\"hello\",\"args\":{{}}}}\n")).collect();
        let out = Arc::new(Out::new(Box::new(io::sink()), false));
        let searches = Arc::new(Searches::new());
        let clones = Clones::new();
        let jobs = Jobs::new();
        let reader_tx = tx.clone();
        let reader = thread::spawn(move || read_requests(io::Cursor::new(input.into_bytes()), &out, &searches, &clones, &jobs, &reader_tx));
        thread::sleep(std::time::Duration::from_millis(300));
        assert!(!reader.is_finished(), "the reader must wait while the queue is full");
        let ids: Vec<u64> = (0..5)
            .map(|_| match rx.recv().expect("a queued request") {
                Job::Run(req) => req.id,
                Job::Refused(_) => panic!("every line here is a valid request"),
            })
            .collect();
        reader.join().unwrap();
        assert_eq!(ids, [1, 2, 3, 4, 5]);
    }
}
