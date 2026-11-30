//! Git repositories for the worktree tests: a commit-bearing repo per test, so each test runs against real git.

use std::path::{Path, PathBuf};
use std::process::Command;

/// Runs git in `dir` with a fixed author and committer, and asserts it succeeded.
pub(crate) fn sh_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").arg("-C").arg(dir).args(args)
        .env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@t").env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@t")
        .output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// `git init` in `dir` with one commit holding `a.txt` = "committed\n".
pub(crate) fn init_repo(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    sh_git(dir, &["init", "-q"]);
    std::fs::write(dir.join("a.txt"), "committed\n").unwrap();
    sh_git(dir, &["add", "a.txt"]);
    sh_git(dir, &["commit", "-q", "-m", "init"]);
}

pub(crate) fn temp(name: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!("llmide-lwt-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    root
}

/// A project whose root is itself the git repo. Canonical.
pub(crate) fn project_repo(name: &str) -> PathBuf {
    let root = temp(name);
    init_repo(&root);
    root.canonicalize().unwrap()
}

/// The `on_removed` hook for tests that do not check the host's registry.
pub(crate) fn no_forget(_run_id: &str, _worktrees: &[PathBuf]) {}
