//! The one stage runner: runs a saved Loop shell stage under a timeout, a cancel check and an output cap.
//!
//! The desktop host and the SSH workspace helper both call `run_stage_with`, so a stage behaves the same on either
//! side. What is host-specific (the approval, the live-output sink, the exit gate, the per-worktree environment cache)
//! comes in through `StageHooks` and the arguments; nothing here reads Tauri state.

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
#[cfg(test)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::loops::exec_git::strip_git_env;
use crate::paths::plain_path;
use crate::proc_group::ManagedChild;

/// What a stage returns to the caller. The JSON shape is the Loop page's contract; do not rename fields.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StageRun {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub cancelled: bool,
    pub duration_ms: u64,
}

/// Receives the output of a running stage as it arrives: the text, and whether it came from stdout.
pub type OutputSink = Arc<dyn Fn(&str, bool) + Send + Sync>;

/// Most live output sent to the screen for one stage. The full output (up to `MAX_CAPTURE`) still comes back in the
/// stage result; this only keeps a very chatty command from flooding the webview, or the SSH channel that carries it.
pub const MAX_LIVE_BYTES: usize = 256 * 1024;

/// The line sent once in place of the output that the cap stopped.
pub const LIVE_CUT_NOTE: &str = "\n[live output is cut here; the full output is shown when the stage ends]\n";

/// Wraps `send` so it stops after `MAX_LIVE_BYTES`, sending `LIVE_CUT_NOTE` once. The desktop and the SSH helper both
/// use this one function, so a chatty stage costs the same over either path.
pub fn capped_sink(send: impl Fn(&str, bool) + Send + Sync + 'static) -> OutputSink {
    let sent = std::sync::atomic::AtomicUsize::new(0);
    Arc::new(move |text: &str, stdout: bool| {
        let before = sent.fetch_add(text.len(), std::sync::atomic::Ordering::SeqCst);
        if before < MAX_LIVE_BYTES {
            send(text, stdout);
            if before + text.len() >= MAX_LIVE_BYTES {
                send(LIVE_CUT_NOTE, stdout);
            }
        }
    })
}

/// The environment a stage's shell starts with. Unix only; Windows runs stages in `cmd.exe` and ignores it.
#[derive(Clone, Debug, PartialEq)]
pub enum ShellEnv {
    /// The user's login-shell PATH and tool variables, read once by the host. Run with `-c`, not `-lc`: on macOS a
    /// login `sh` runs `path_helper`, which puts /usr/bin back first and so picks Xcode's `python3` over the user's.
    Captured { path: String, vars: Vec<(String, String)> },
    /// The login shell could not be read: `/bin/sh -lc`, as before.
    LoginShell,
}

/// Host-side callbacks the runner consults. The core knows nothing of the host's cancel registry or exit gate.
pub struct StageHooks<'a> {
    /// Checked before the start and on every poll. True kills the stage's group and reports it as `cancelled`.
    pub stop: &'a dyn Fn() -> bool,
    /// The last change to the command before it starts (the host adds its per-worktree environment here).
    pub prepare: &'a dyn Fn(&mut Command),
    /// Called with the child's pid once it runs (the host lists the group so an app exit can kill it).
    pub started: &'a dyn Fn(u32),
}

/// Most output kept per stage. The full output is not returned; the head and the most recent tail are, because a
/// test summary prints last.
const MAX_CAPTURE: usize = 400_000;
/// Of `MAX_CAPTURE`, the part kept from the start; the rest is the most recent tail.
const CAPTURE_HEAD: usize = MAX_CAPTURE / 2;
/// The limit for a stage or fault command when the caller names none. Env setup has its own, longer default.
pub const DEFAULT_TIMEOUT_SECS: u64 = 600;
/// TERM, then this long for the group to stop, then KILL. A stage that cleans up on TERM gets the time to do so.
const KILL_GRACE: Duration = Duration::from_secs(3);
/// How long the pipes get to close once the stage is over; a background process may keep one open.
const COLLECT_GRACE: Duration = Duration::from_secs(2);

/// Runs `command` in `work` under `hooks`. Errors are text for the UI; a timeout or cancel is a `StageRun` flag.
pub fn run_stage_with(work: &Path, command: &str, env: &ShellEnv, timeout_secs: Option<u64>, sink: Option<OutputSink>, hooks: &StageHooks<'_>) -> Result<StageRun, String> {
    let timeout = Duration::from_secs(timeout_secs.unwrap_or(DEFAULT_TIMEOUT_SECS).clamp(1, 86_400));
    let started = Instant::now();
    if (hooks.stop)() {
        return Ok(StageRun { exit_code: None, stdout: String::new(), stderr: String::new(), timed_out: false, cancelled: true, duration_ms: 0 });
    }
    let mut cmd = stage_shell(command, env);
    strip_git_env(&mut cmd);
    strip_credential_env(&mut cmd);
    (hooks.prepare)(&mut cmd);
    cmd
        // cmd.exe cannot start in a `\\?\` folder (it falls back to the Windows folder).
        .current_dir(plain_path(work))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Own process group / job, so a timeout or cancel stops the stage's children too, not only the shell.
    let mut child = ManagedChild::spawn(&mut cmd).map_err(|e| format!("cannot start the stage command: {e}"))?;
    (hooks.started)(child.id());
    let out_rx = child.child_mut().stdout.take().map(|r| read_capped_stream(r, sink.clone(), true));
    let err_rx = child.child_mut().stderr.take().map(|r| read_capped_stream(r, sink, false));
    let mut timed_out = false;
    let mut cancelled = false;
    let status = loop {
        let waited = match child.try_wait() {
            Ok(w) => w,
            Err(e) => {
                // Never leave the stage's process group running behind an early return.
                child.terminate(KILL_GRACE);
                return Err(format!("cannot wait for the stage: {e}"));
            }
        };
        match waited {
            // The stage is over, but a background process it left (`cmd &`, a daemon) may still run in the worktree and
            // hold the pipes: the rest of the group is stopped the same way (TERM, grace, KILL).
            Some(s) => {
                child.terminate(KILL_GRACE);
                break Some(s);
            }
            None if (hooks.stop)() => {
                cancelled = true;
                child.terminate(KILL_GRACE);
                break None;
            }
            None if started.elapsed() >= timeout => {
                timed_out = true;
                child.terminate(KILL_GRACE);
                break None;
            }
            None => std::thread::sleep(Duration::from_millis(60)),
        }
    };
    let collect_by = Instant::now() + COLLECT_GRACE;
    let stdout = out_rx.map(|c| c.collect(collect_by)).unwrap_or_default();
    let stderr = err_rx.map(|c| c.collect(collect_by)).unwrap_or_default();
    Ok(StageRun {
        exit_code: status.and_then(|s| s.code()),
        stdout: clipped(stdout),
        stderr: clipped(stderr),
        timed_out,
        cancelled,
        duration_ms: started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64,
    })
}

/// Test helper: `run_stage_with` stopped only by `cancel`, with no host hooks. Production runs go through `jobs`.
#[cfg(test)]
pub(crate) fn run_command_cancellable(work: &Path, command: &str, env: &ShellEnv, timeout_secs: Option<u64>, sink: Option<OutputSink>, cancel: &AtomicBool) -> Result<StageRun, String> {
    let stop = || cancel.load(Ordering::SeqCst);
    let prepare = |_: &mut Command| {};
    let started = |_: u32| {};
    run_stage_with(work, command, env, timeout_secs, sink, &StageHooks { stop: &stop, prepare: &prepare, started: &started })
}

/// The shell a saved stage command runs in: `/bin/sh` (unix), so a Loop command behaves like the Mac app's.
/// Unix: a Finder or Dock launch gives the app a minimal PATH, and `-l` reads only /etc/profile and ~/.profile, so
/// tools from ~/.zshrc (conda, pyenv, nvm, Homebrew) are missing. When the user's login-shell PATH was read it is used
/// instead, with `-c`; otherwise `-lc` as before.
#[cfg(not(windows))]
fn stage_shell(command: &str, env: &ShellEnv) -> Command {
    let mut c = Command::new("/bin/sh");
    match env {
        ShellEnv::Captured { path, vars } => {
            c.arg("-c").arg(command).env("PATH", path);
            for (k, v) in vars {
                c.env(k, v);
            }
        }
        ShellEnv::LoginShell => {
            c.arg("-lc").arg(command);
        }
    }
    c
}

/// Windows has no `/bin/sh`: the system `cmd.exe /D /S /C` (`/D` skips AutoRun hooks; `/S` takes the quoted command
/// verbatim). The captured unix environment does not apply here.
#[cfg(windows)]
fn stage_shell(command: &str, _env: &ShellEnv) -> Command {
    use std::os::windows::process::CommandExt;
    let root = std::env::var_os("SystemRoot").filter(|s| !s.is_empty()).unwrap_or_else(|| "C:\\Windows".into());
    let mut c = Command::new(std::path::PathBuf::from(root).join("System32").join("cmd.exe"));
    c.raw_arg(format!("/D /S /C \"{command}\""));
    // cmd.exe otherwise runs a bare name from the working folder before PATH (a repo's own `git.bat`); sh never does.
    c.env("NoDefaultCurrentDirectoryInExePath", "1");
    c
}

/// True when an environment variable NAME looks like a credential (or is one of the core's own `LLMIDE_*` secrets).
/// Case-insensitive on Windows, where names are.
fn is_credential_env_name(name: &str) -> bool {
    let n = if cfg!(windows) { name.to_ascii_uppercase() } else { name.to_string() };
    const EXACT: [&str; 7] = ["GITHUB_TOKEN", "GH_TOKEN", "GITLAB_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];
    // `_KEY` covers `_API_KEY`, `_ACCESS_KEY`, `_PRIVATE_KEY` and bare ones (`STRIPE_KEY`); `_PAT` is a personal access token.
    const SUFFIX: [&str; 8] = ["_TOKEN", "_SECRET", "_PASSWORD", "_KEY", "_APIKEY", "_PAT", "_AUTH", "_CREDENTIALS"];
    // The private-registry tokens an install step (npm ci, yarn, pnpm via .npmrc) needs are kept.
    const KEEP: [&str; 2] = ["NPM_TOKEN", "NODE_AUTH_TOKEN"];
    if KEEP.contains(&n.as_str()) { return false; }
    n.starts_with("LLMIDE_") || EXACT.contains(&n.as_str()) || SUFFIX.iter().any(|s| n.ends_with(s))
}

/// Removes inherited credential-named variables (and any the shell setup added) from a stage command, so agent-written
/// test code run by Verify cannot read tokens exported where the app was launched. Not an `env_clear`: user test setups
/// still get the rest of their environment.
pub(crate) fn strip_credential_env(c: &mut Command) {
    let mut names: Vec<std::ffi::OsString> = std::env::vars_os().map(|(k, _)| k).collect();
    names.extend(c.get_envs().map(|(k, _)| k.to_os_string()));
    for k in names {
        if k.to_str().is_some_and(is_credential_env_name) { c.env_remove(&k); }
    }
}

/// Cuts `s` to `MAX_CAPTURE` bytes on a character boundary, with a note, when it is far over the cap.
fn clipped(mut s: String) -> String {
    // Slack for the head/tail marker `Kept::text` adds, so a capture already cut that way is not cut again.
    if s.len() > MAX_CAPTURE + 128 {
        let mut cut = MAX_CAPTURE;
        while !s.is_char_boundary(cut) { cut -= 1; }
        s.truncate(cut);
        s.push_str("\n… output truncated by the desktop host");
    }
    s
}

/// What a reader thread has captured so far. The bytes live in a shared buffer (not sent at EOF) so a stage that
/// leaves a background process holding the pipe open still returns what it printed.
/// The first `CAPTURE_HEAD` bytes and the most recent `MAX_CAPTURE - CAPTURE_HEAD`, with a count of what lay between.
#[derive(Default)]
struct Kept {
    head: Vec<u8>,
    tail: std::collections::VecDeque<u8>,
    omitted: usize,
}

impl Kept {
    fn push(&mut self, bytes: &[u8]) {
        let room = CAPTURE_HEAD.saturating_sub(self.head.len()).min(bytes.len());
        self.head.extend_from_slice(&bytes[..room]);
        self.tail.extend(&bytes[room..]);
        let over = self.tail.len().saturating_sub(MAX_CAPTURE - CAPTURE_HEAD);
        if over > 0 { self.tail.drain(..over); self.omitted += over; }
    }

    fn text(&self) -> String {
        let mut all = self.head.clone();
        if self.omitted > 0 { all.extend_from_slice(format!("\n[… {} bytes omitted …]\n", self.omitted).as_bytes()); }
        all.extend(self.tail.iter());
        String::from_utf8_lossy(&all).into_owned()
    }
}

struct Capture {
    buf: Arc<Mutex<Kept>>,
    done: mpsc::Receiver<()>,
}

impl Capture {
    /// Waits until `deadline` for EOF, then returns whatever was captured either way.
    fn collect(self, deadline: Instant) -> String {
        let _ = self.done.recv_timeout(deadline.saturating_duration_since(Instant::now()));
        self.buf.lock().unwrap_or_else(|p| p.into_inner()).text()
    }
}

/// Reads one stream on a detached thread into `Kept`, and hands each chunk to the sink as it arrives.
fn read_capped_stream<R: Read + Send + 'static>(mut reader: R, sink: Option<OutputSink>, stdout: bool) -> Capture {
    let (tx, rx) = mpsc::channel();
    let buf = Arc::new(Mutex::new(Kept::default()));
    let shared = Arc::clone(&buf);
    std::thread::spawn(move || {
        let mut chunk = [0u8; 4096];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    {
                        let mut kept = shared.lock().unwrap_or_else(|p| p.into_inner());
                        kept.push(&chunk[..n]);
                    }
                    if let Some(cb) = &sink { cb(&String::from_utf8_lossy(&chunk[..n]), stdout); }
                }
            }
        }
        let _ = tx.send(());
    });
    Capture { buf, done: rx }
}

#[cfg(test)]
mod tests {
    use super::*;

    // sh syntax, sh argv or POSIX signals: Windows runs a stage through cmd.exe.
    #[cfg(not(windows))]
    #[test]
    fn stage_shell_captured_env_sets_path_and_vars_and_is_sh_c() {
        let env = ShellEnv::Captured { path: "/probe/bin:/usr/bin".into(), vars: vec![("JAVA_HOME".into(), "/probe/jdk".into())] };
        let cmd = stage_shell("x", &env);
        let args: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(args, ["-c", "x"]);
    }

    // The user's PATH must win: a login `sh` on macOS would put /usr/bin first again (path_helper).
    #[cfg(not(windows))]
    #[test]
    fn a_stage_uses_the_users_path_first_and_falls_back_to_a_login_shell() {
        let dir = std::env::temp_dir().join(format!("llmide-userpath-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let tool = dir.join("llmide-probe-tool");
        std::fs::write(&tool, "#!/bin/sh\necho from-user-path\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:/usr/bin:/bin", dir.display());
        let env = ShellEnv::Captured { path, vars: vec![("JAVA_HOME".into(), "/probe/jdk".into())] };
        let out = stage_shell("llmide-probe-tool; printf '%s' \"$JAVA_HOME\"", &env).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "from-user-path\n/probe/jdk", "the user's tool and tool variables");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // sh syntax, sh argv or POSIX signals: Windows runs a stage through cmd.exe.
    #[cfg(not(windows))]
    #[test]
    fn stage_shell_login_is_sh_lc() {
        let args: Vec<String> = stage_shell("x", &ShellEnv::LoginShell).get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(args, ["-lc", "x"]);
    }

    // sh syntax, sh argv or POSIX signals: Windows runs a stage through cmd.exe.
    #[cfg(not(windows))]
    #[test]
    fn kill_order_term_then_kill() {
        let flag = AtomicBool::new(false);
        let flag_ref: &'static AtomicBool = Box::leak(Box::new(flag));
        let set = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            flag_ref.store(true, Ordering::SeqCst);
        });
        let started = Instant::now();
        let r = run_command_cancellable(&std::env::temp_dir(), "trap '' TERM; sleep 30", &ShellEnv::LoginShell, Some(60), None, flag_ref).unwrap();
        set.join().unwrap();
        assert!(r.cancelled);
        assert!(started.elapsed() < Duration::from_secs(4), "{:?}", started.elapsed());
    }

    #[cfg(unix)]
    #[test]
    fn grandchild_killed_with_group() {
        let dir = std::env::temp_dir().join(format!("llmide-exec-grandchild-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let flag: &'static AtomicBool = Box::leak(Box::new(AtomicBool::new(false)));
        let set = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            flag.store(true, Ordering::SeqCst);
        });
        let r = run_command_cancellable(&dir, "sleep 31 & echo $!; wait", &ShellEnv::LoginShell, Some(60), None, flag).unwrap();
        set.join().unwrap();
        assert!(r.cancelled);
        let pid: i32 = r.stdout.trim().parse().expect("the background pid");
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline && unsafe { libc::kill(pid, 0) } == 0 {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(unsafe { libc::kill(pid, 0) } != 0, "the grandchild survived the group kill");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // sh syntax, sh argv or POSIX signals: Windows runs a stage through cmd.exe.
    #[cfg(not(windows))]
    #[test]
    fn output_cap_same_as_before() {
        let never = AtomicBool::new(false);
        let sink_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = Arc::clone(&sink_calls);
        let sink: OutputSink = Arc::new(move |_: &str, _: bool| {
            counter.fetch_add(1, Ordering::SeqCst);
        });
        let r = run_command_cancellable(&std::env::temp_dir(), "dd if=/dev/zero bs=1000000 count=6 2>/dev/null | tr '\\0' a", &ShellEnv::LoginShell, Some(60), Some(sink), &never).unwrap();
        assert!(r.stdout.len() > MAX_CAPTURE && r.stdout.len() <= MAX_CAPTURE + 128, "{}", r.stdout.len());
        assert!(sink_calls.load(Ordering::SeqCst) > 0);
    }

    #[test]
    fn capture_keeps_the_head_and_the_tail() {
        let mut k = Kept::default();
        for i in 0..1000 { k.push(format!("line {i:04}\n").repeat(100).as_bytes()); }
        let t = k.text();
        assert!(t.starts_with("line 0000"));
        assert!(t.ends_with("line 0999\n"));
        assert!(t.contains("bytes omitted"));
        assert!(t.len() <= MAX_CAPTURE + 128);
        let mut small = Kept::default();
        small.push(b"short");
        assert_eq!(small.text(), "short");
    }

    #[test]
    fn clipped_cuts_on_a_char_boundary() {
        // 3 bytes per character: the 400 KB cut would land inside one.
        let out = clipped("あ".repeat(170_000));
        assert!(out.ends_with("\n… output truncated by the desktop host"));
        assert!(out.len() <= MAX_CAPTURE + 64);
    }

    #[test]
    fn credential_env_names_are_recognised() {
        for n in ["GITHUB_TOKEN", "MY_SERVICE_SECRET", "DB_PASSWORD", "STRIPE_API_KEY", "AWS_ACCESS_KEY", "X_PRIVATE_KEY", "GCP_CREDENTIALS", "AWS_SESSION_TOKEN", "LLMIDE_JWT", "ANTHROPIC_API_KEY", "STRIPE_KEY", "SENTRY_AUTH", "GITLAB_PAT", "MAPS_APIKEY"] {
            assert!(is_credential_env_name(n), "{n}");
        }
        // NPM_TOKEN / NODE_AUTH_TOKEN stay: an install step needs them for a private registry.
        for n in ["PATH", "HOME", "JAVA_HOME", "TOKEN_COUNT", "NODE_ENV", "LLMIDEX", "NPM_TOKEN", "NODE_AUTH_TOKEN", "KEYCHAIN_PATH", "SSH_AUTH_SOCK"] {
            assert!(!is_credential_env_name(n), "{n}");
        }
        let mut c = Command::new("x");
        c.env("ZZ_SECRET", "1").env("KEEP", "1");
        strip_credential_env(&mut c);
        let removed: Vec<_> = c.get_envs().filter(|(_, v)| v.is_none()).map(|(k, _)| k.to_string_lossy().into_owned()).collect();
        assert!(removed.contains(&"ZZ_SECRET".to_string()) && !removed.contains(&"KEEP".to_string()));
    }
}
