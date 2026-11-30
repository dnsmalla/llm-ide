//! Spawn a child as the root of its own process tree and stop the WHOLE tree.
//!
//! The Node core spawns children of its own (the user's `claude` CLI, git, MCP servers), and a Loop stage spawns its
//! own; killing only the leader would leave them orphaned. The type and its kill live in workspace-core
//! (`proc_group`), shared with the SSH helper, so there is one implementation of the stop:
//! - unix: SIGTERM to the process group, up to the grace period for the group to empty, then SIGKILL.
//! - windows: a Job Object with KILL_ON_JOB_CLOSE; there is no graceful signal for a console-less process.

pub use llmide_workspace_core::proc_group::ManagedChild;

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::Command;
    use std::thread;
    use std::time::{Duration, Instant};
    use std::io::{BufRead, BufReader};
    use std::process::Stdio;

    fn alive(pid: i32) -> bool {
        // SAFETY: signal 0 only checks existence. A zombie still "exists"; reaped by init quickly.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    fn wait_dead(pids: &[i32]) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if pids.iter().all(|p| !alive(*p)) {
                return true;
            }
            thread::sleep(Duration::from_millis(50));
        }
        false
    }

    /// Starts `sh -c script`, which prints the leader and two grandchild pids.
    fn spawn_tree(script: &str) -> (ManagedChild, Vec<i32>) {
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(script).stdout(Stdio::piped()).stdin(Stdio::null());
        let mut c = ManagedChild::spawn(&mut cmd).unwrap();
        let out = c.child_mut().stdout.take().unwrap();
        let mut line = String::new();
        BufReader::new(out).read_line(&mut line).unwrap();
        let pids: Vec<i32> = line.split_whitespace().map(|p| p.parse().unwrap()).collect();
        assert_eq!(pids.len(), 3, "line: {line:?}");
        (c, pids)
    }

    #[test]
    fn terminate_kills_grandchildren_too() {
        let (c, pids) = spawn_tree("sleep 300 & a=$!; sleep 301 & b=$!; echo $$ $a $b; wait");
        assert!(pids.iter().all(|p| alive(*p)));
        c.terminate(Duration::from_secs(2));
        assert!(wait_dead(&pids), "orphans survived: {pids:?}");
    }

    #[test]
    fn terminate_escalates_to_kill_when_sigterm_is_ignored() {
        // The shell and its children ignore TERM, so only the SIGKILL escalation works.
        let (c, pids) = spawn_tree("trap '' TERM; sleep 300 & a=$!; sleep 301 & b=$!; echo $$ $a $b; while :; do sleep 1; done");
        let started = Instant::now();
        c.terminate(Duration::from_millis(300));
        assert!(started.elapsed() < Duration::from_secs(4));
        assert!(wait_dead(&pids), "stubborn tree survived: {pids:?}");
    }

    #[test]
    fn terminate_after_the_leader_already_exited_still_reaps_members() {
        // Leader exits at once; the member keeps running in the group.
        let (c, pids) = spawn_tree("sleep 300 & a=$!; sleep 301 & b=$!; echo $$ $a $b");
        thread::sleep(Duration::from_millis(200));
        c.terminate(Duration::from_secs(1));
        assert!(wait_dead(&pids), "members outlived their leader: {pids:?}");
    }
}
