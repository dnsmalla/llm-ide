//! The one git runner for Loop work: `git` with the inherited repository overrides removed, the Explorer's config
//! overrides applied, the repository config guarded, and a wall-clock deadline.
//!
//! Every Loop git call (worktrees, status, diffs, revert) goes through `run_git_guarded`, on the desktop and on the
//! SSH helper alike, so a repo that runs a program through its own config is refused in the same way on both.

use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

use crate::git::{base_args, check_repo_opts, git_binary, git_env_list};
use crate::paths::plain_path;
use crate::proc::{run_capped, Ending, Limits};
use crate::proc_group::ManagedChild;

/// Repo overrides an inherited environment can carry (a host started from a git hook or a terminal with GIT_DIR set):
/// with one of them, every git call below would act on some other repository or index.
///
/// The shared redirects come from `crate::git::GIT_REDIRECT_ENV` (the same list `scrub_env` uses). The rest are the
/// Loop's own: alternates and pathspec modes change what git reads, and the Explorer and clone paths do not strip them.
pub const GIT_OVERRIDES: &[&str] = git_env_list!(
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_PREFIX",
    "GIT_LITERAL_PATHSPECS",
    "GIT_GLOB_PATHSPECS",
    "GIT_NOGLOB_PATHSPECS",
    "GIT_ICASE_PATHSPECS",
);

/// Wall-clock limit for one Loop git call: long enough for a worktree checkout of a big tree, never unbounded.
const GIT_DEADLINE: Duration = Duration::from_secs(30 * 60);
/// Most stdout one git call may return. A patch is hashed, so a cut-off one would be silently wrong: over this, the
/// call is an error instead.
const GIT_OUTPUT_CAP: usize = 256 * 1024 * 1024;
/// Stderr kept for an error message; the rest is drained so git never blocks on a full pipe.
const GIT_STDERR_KEEP: usize = 64 * 1024;

pub fn strip_git_env(c: &mut Command) {
    for k in GIT_OVERRIDES {
        c.env_remove(k);
    }
}

/// `git` with the inherited repo overrides removed and the same command-line config overrides the Explorer uses.
/// Run it through `run_git_guarded` (or `guard_repo` first): the repo's own `.git/config` is untrusted.
pub fn git_command() -> Command {
    let mut c = Command::new(git_binary().unwrap_or_else(|| "git".into()));
    strip_git_env(&mut c);
    c.args(base_args());
    c
}

/// Refuses a repository whose `.git/config` is not on workspace-core's allowlist (a filter, a merge driver, ...):
/// git could run a program it names. Same check as the Explorer. A project that is a subfolder of a repository is
/// checked at the repository above it, which is the one git will use.
pub fn guard_repo(dir: &Path) -> Result<(), String> {
    let repo = dir.ancestors().find(|p| p.join(".git").exists()).unwrap_or(dir);
    check_repo_opts(repo, true).map_err(|e| {
        if e.code == "untrusted_repo_config" {
            format!("This repository has git settings Loop does not allow, so Loop will not run git in it. ({})", e.message)
        } else {
            e.message
        }
    })
}

/// What a guarded git call wrote, as bytes: a patch is hashed, so it must not pass through a lossy text conversion.
pub struct GitOutput {
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// Runs a `git_command()` in `dir` after `guard_repo`, with a deadline. Success is exit code 0.
///
/// NOTE: the child is started as the root of its own process group, so a timeout kills git's helpers too (a filter,
/// `gc`, a credential helper), not only git itself.
pub fn run_git_guarded(dir: &Path, mut cmd: Command) -> Result<GitOutput, String> {
    guard_repo(dir)?;
    cmd.current_dir(plain_path(dir)).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = ManagedChild::spawn(&mut cmd).map_err(|e| format!("cannot run git: {e}"))?;
    let limits = Limits {
        timeout: GIT_DEADLINE,
        cancel: None,
        stdout_cap: Some(GIT_OUTPUT_CAP),
        stderr_keep: GIT_STDERR_KEEP,
        stop_on_stdout_end: false,
    };
    let ran = run_capped(child.child_mut(), &limits, |_| Ok(()));
    let code = match ran.ending {
        Ending::Exited(status) => status.code(),
        // Same text as before the core runner: the wait for the pipes or the process ended at the deadline.
        _ => return Err("cannot run git: the ssh call did not finish before its deadline".into()),
    };
    if ran.stdout_truncated {
        return Err(format!("cannot run git: its output is larger than {} MiB and cannot be held whole", GIT_OUTPUT_CAP / (1024 * 1024)));
    }
    Ok(GitOutput { code, stdout: ran.stdout, stderr: ran.stderr })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PINNED_LOOP_OVERRIDES: [&str; 12] = [
        "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX", "GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS",
        "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS",
    ];

    #[test]
    fn the_loop_path_strips_exactly_the_pinned_set() {
        let mut listed = GIT_OVERRIDES.to_vec();
        listed.sort();
        let mut pinned = PINNED_LOOP_OVERRIDES.to_vec();
        pinned.sort();
        assert_eq!(listed, pinned, "the Loop's scrubbed set changed");
        let mut c = Command::new("git");
        for name in PINNED_LOOP_OVERRIDES {
            c.env(name, "1");
        }
        c.env("KEEP_ME", "1");
        strip_git_env(&mut c);
        let mut removed: Vec<String> = c.get_envs().filter(|(_, v)| v.is_none()).map(|(k, _)| k.to_string_lossy().into_owned()).collect();
        removed.sort();
        assert_eq!(removed, pinned);
    }

    #[test]
    fn the_shared_redirects_are_the_loops_redirects() {
        for name in crate::git::GIT_REDIRECT_ENV {
            assert!(GIT_OVERRIDES.contains(name), "{name} is shared but the Loop does not strip it");
        }
    }

    #[test]
    fn git_commands_drop_inherited_repo_overrides() {
        let c = git_command();
        let removed: Vec<String> = c.get_envs().filter(|(_, v)| v.is_none()).map(|(k, _)| k.to_string_lossy().into_owned()).collect();
        for k in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_LITERAL_PATHSPECS"] {
            assert!(removed.iter().any(|r| r == k), "{k} is not stripped");
        }
    }
}
