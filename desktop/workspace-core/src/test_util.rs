//! Scratch folders and git helpers for tests. Compiled for this crate's own tests and for dependents that enable the
//! `test-util` feature (the desktop and the SSH helper do, as a dev-dependency feature).

use std::path::{Path, PathBuf};
use std::process::Command;

/// Owns a scratch folder (or marker file) and removes it on drop, including while a panic unwinds, so a failing test
/// leaves nothing behind. Derefs to `Path`, so a test uses the guard as the folder itself.
pub struct TempDirGuard(pub PathBuf);

impl TempDirGuard {
    /// An empty folder at `<temp>/<prefix>-<pid>-<name>`, canonical so macOS `/var` paths compare as `/private/var`.
    pub fn scratch(prefix: &str, name: &str) -> TempDirGuard {
        let d = std::env::temp_dir().join(format!("{prefix}-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        TempDirGuard(std::fs::canonicalize(&d).unwrap())
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        // A marker file is removed too; a folder is removed by the first call, so the second finds nothing.
        let _ = std::fs::remove_dir_all(&self.0);
        let _ = std::fs::remove_file(&self.0);
    }
}

impl std::ops::Deref for TempDirGuard {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.0
    }
}

impl AsRef<Path> for TempDirGuard {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}

/// Runs git with a fixed identity and no global config; `date` pins the author and committer date.
pub fn g_at(root: &Path, args: &[&str], date: Option<&str>) {
    let mut c = Command::new("git");
    c.args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(root)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1");
    if let Some(d) = date {
        c.env("GIT_COMMITTER_DATE", d).env("GIT_AUTHOR_DATE", d);
    }
    let out = c.output().unwrap();
    assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
}

/// `ETXTBSY` ("Text file busy") on macOS and Linux. A script written while another test thread forks can still be open
/// for writing in that child, so its exec fails until the child execs.
#[cfg(unix)]
const ETXTBSY: i32 = 26;

/// Writes an executable `sh` script that stands in for git. `body` runs with git's arguments in `$@`. The file is
/// synced and closed before any spawn, and a probe run (`--llmide-probe`, which exits at once) is retried on
/// `ETXTBSY` a bounded number of times, so the first real spawn cannot race another thread's fork.
#[cfg(unix)]
pub fn fake_git(dir: &Path, body: &str) -> PathBuf {
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join("fake-git");
    {
        let mut file = std::fs::File::create(&path).unwrap();
        file.write_all(format!("#!/bin/sh\n[ \"$1\" = --llmide-probe ] && exit 0\n{body}\n").as_bytes()).unwrap();
        file.sync_all().unwrap();
    }
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    for attempt in 1..=50 {
        match Command::new(&path).arg("--llmide-probe").status() {
            Ok(status) => {
                assert!(status.success(), "the fake git probe exits 0");
                return path;
            }
            Err(e) if e.raw_os_error() == Some(ETXTBSY) && attempt < 50 => std::thread::sleep(std::time::Duration::from_millis(20)),
            Err(e) => panic!("the fake git cannot run: {e}"),
        }
    }
    unreachable!("the last attempt returns or panics")
}
