//! A child started as the root of its own process tree, and the stop that takes the WHOLE tree down.
//!
//! Both the desktop host (the Node core it supervises, and every Loop stage) and the SSH helper need this, so the
//! kill lives here once. Killing only the leader would leave its children orphaned:
//! - unix: the child leads a new process group (`process_group(0)`); stopping sends SIGTERM to the group, waits up to
//!   `grace` for the members to exit, then SIGKILLs whatever is left. A grandchild that deliberately `setsid`s itself
//!   leaves the group and is out of reach; the callers do not do that.
//! - windows: the child is assigned to a Job Object with KILL_ON_JOB_CLOSE, so terminating the job (or the host dying,
//!   which closes the handle) kills the tree. There is no graceful signal for a console-less process, so `grace` is
//!   unused there. A grandchild spawned in the few milliseconds before the assignment is not in the job (std cannot
//!   create the child suspended); node's own startup is far slower than that.

use std::io;
use std::process::{Child, Command, ExitStatus};
#[cfg(unix)]
use std::thread;
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

#[cfg(unix)]
const GROUP_POLL: Duration = Duration::from_millis(25);

pub struct ManagedChild {
    child: Child,
    #[cfg(windows)]
    job: win::Job,
}

impl ManagedChild {
    /// Spawns `cmd` as the root of a new process group (unix) or Job Object (windows).
    pub fn spawn(cmd: &mut Command) -> io::Result<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let child = cmd.spawn()?;
        #[cfg(windows)]
        {
            let job = win::Job::new_for(&child);
            let job = match job {
                Ok(j) => j,
                Err(e) => {
                    let mut c = child;
                    let _ = c.kill();
                    let _ = c.wait();
                    return Err(e);
                }
            };
            Ok(Self { child, job })
        }
        #[cfg(not(windows))]
        Ok(Self { child })
    }

    pub fn id(&self) -> u32 {
        self.child.id()
    }

    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }

    pub fn child_mut(&mut self) -> &mut Child {
        &mut self.child
    }

    /// Stops the whole tree: graceful first (unix), then forced. Always reaps the leader.
    pub fn terminate(mut self, grace: Duration) {
        #[cfg(unix)]
        kill_group(&mut self.child, grace);
        #[cfg(windows)]
        {
            let _ = grace;
            self.job.terminate();
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

/// SIGTERM to the child's process group, up to `grace` for the leader and every member to be gone, then SIGKILL to
/// whatever is left, and the leader is reaped.
///
/// NOTE: the group is signalled even when the leader has already exited (a background job it left behind keeps the
/// group alive); that is why the wait runs on the group, not only on the leader. The grace gives a process that
/// cleans up on TERM the chance to do so before the uncatchable KILL.
#[cfg(unix)]
pub fn kill_group(child: &mut Child, grace: Duration) {
    stop_group(child, grace);
    let _ = child.wait();
}

/// The one function in the crate that signals a child's process group: SIGTERM, up to `grace` for the group to empty,
/// then SIGKILL, and a direct kill of the leader. It does NOT reap the leader (a zero `grace` is the immediate kill
/// that callers use before they `wait` themselves); `kill_group` is this plus the wait.
///
/// NOTE: the direct `child.kill()` is for a child that did not lead its own group, which `killpg` cannot reach.
#[cfg(unix)]
pub fn stop_group(child: &mut Child, grace: Duration) {
    let pgid = child.id() as libc::pid_t;
    // SAFETY: signals a process group this crate created (`process_group(0)` at spawn). A group that is already gone
    // is ESRCH, which is harmless here.
    let signal = |sig: libc::c_int| unsafe { libc::killpg(pgid, sig) };
    signal(libc::SIGTERM);
    let deadline = Instant::now() + grace;
    // `signal(0)` also sees a group whose only member is a zombie; the wait is bounded by `grace` either way.
    while Instant::now() < deadline && (matches!(child.try_wait(), Ok(None)) || signal(0) == 0) {
        thread::sleep(GROUP_POLL);
    }
    signal(libc::SIGKILL);
    let _ = child.kill();
}

#[cfg(windows)]
mod win {
    use std::io;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub struct Job(HANDLE);
    // SAFETY: a job handle is a plain kernel handle usable from any thread.
    unsafe impl Send for Job {}

    impl Job {
        pub fn new_for(child: &Child) -> io::Result<Job> {
            // SAFETY: plain Win32 calls with valid arguments; the handle is closed in Drop.
            unsafe {
                let h = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if h.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let job = Job(h);
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    h,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ) == 0
                {
                    return Err(io::Error::last_os_error());
                }
                if AssignProcessToJobObject(h, child.as_raw_handle() as HANDLE) == 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(job)
            }
        }

        pub fn terminate(&self) {
            // SAFETY: valid job handle.
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // KILL_ON_JOB_CLOSE: closing the last handle kills anything still in the job.
            // SAFETY: handle owned by this struct.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::Stdio;

    #[test]
    fn kill_group_ends_a_term_ignoring_leader_within_grace_plus_a_little() {
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg("trap '' TERM; sleep 30").stdin(Stdio::null());
        let child = ManagedChild::spawn(&mut cmd).unwrap();
        let started = Instant::now();
        child.terminate(Duration::from_millis(300));
        assert!(started.elapsed() < Duration::from_secs(4));
    }
}
