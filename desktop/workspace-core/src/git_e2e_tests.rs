//! End-to-end tests of the Source Control actions against real git, fully offline.
//!
//! Each test calls the same public functions the desktop commands call (`git::status`, `git::stage`, `scm::commit`,
//! `scm::checkout`, ...) on a temporary repository. The owner's global config is modelled in a temporary HOME: an SSH
//! rewrite of github.com. The ordinary runner clears the environment, so the rewrite must not change local actions,
//! and `commit`, which reads the user's identity from HOME, must still work with the rewrite present. Remotes are
//! local folders, so nothing here reaches the network. Clone and the https pin have their own tests in
//! `project/clone.rs` and `project/existing_clone.rs`.

use crate::git::{stage, status};
use crate::scm::{branch_delete, branches, checkout, commit, create_branch, discard, log};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The owner's shape of `~/.gitconfig`: github.com https URLs are rewritten to SSH, and an identity for commits.
const OWNER_CONFIG: &str = "[url \"git@github.com:\"]\n\tinsteadOf = https://github.com/\n\tpushInsteadOf = https://github.com/\n[user]\n\tname = Tester\n\temail = tester@example.com\n";

/// A scratch folder removed on drop, so a failing assertion leaves nothing behind.
struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn scratch(name: &str) -> Dir {
    let dir = std::env::temp_dir().join(format!("llmide-git-e2e-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    Dir(fs::canonicalize(&dir).unwrap())
}

/// Runs git for test setup with the global config and system config disabled, so the owner's file is never read.
fn git(root: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(root)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// A HOME whose `.gitconfig` is the owner's shape. Passed to `commit`, which reads the identity from it.
fn owner_home(dir: &Dir) -> Option<PathBuf> {
    let home = dir.0.join("home");
    fs::create_dir_all(&home).unwrap();
    fs::write(home.join(".gitconfig"), OWNER_CONFIG).unwrap();
    Some(home)
}

/// A repository with one commit of `README.md` on `main`.
fn repo(dir: &Dir) -> PathBuf {
    let root = dir.0.join("repo");
    fs::create_dir_all(&root).unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    fs::write(root.join("README.md"), "hello\n").unwrap();
    git(&root, &["add", "README.md"]);
    git(&root, &["commit", "-qm", "first"]);
    root
}

fn always_confirm(_: &str) -> bool {
    true
}

/// Status reports a new file as untracked; staging it turns the index column to `A`; unstaging returns it to untracked.
#[test]
fn status_stage_and_unstage_round_trip() {
    let dir = scratch("stage");
    let root = repo(&dir);
    fs::write(root.join("a.txt"), "a\n").unwrap();

    let st = status(&root).unwrap();
    let entry = st.entries.iter().find(|e| e.path == "a.txt").expect("a.txt listed");
    assert_eq!(entry.kind, "untracked");

    stage(&root, &["a.txt".to_string()], true).unwrap();
    let st = status(&root).unwrap();
    let entry = st.entries.iter().find(|e| e.path == "a.txt").expect("a.txt listed after stage");
    assert_eq!(entry.index, 'A', "staged file has index column A");

    stage(&root, &["a.txt".to_string()], false).unwrap();
    let st = status(&root).unwrap();
    let entry = st.entries.iter().find(|e| e.path == "a.txt").expect("a.txt listed after unstage");
    assert_eq!(entry.kind, "untracked", "unstaged file is untracked again");
}

/// Discard restores a modified tracked file to the committed content. A tracked file is restored, never trashed.
#[test]
fn discard_restores_a_modified_tracked_file() {
    let dir = scratch("discard");
    let root = repo(&dir);
    fs::write(root.join("README.md"), "changed\n").unwrap();

    let result = discard(&root, &["README.md".to_string()], &always_confirm).unwrap();
    assert_eq!(result.restored, 1);
    assert_eq!(fs::read_to_string(root.join("README.md")).unwrap(), "hello\n");
}

/// Commit records the staged file under the owner's identity, with the owner's SSH rewrite present in HOME.
#[test]
fn commit_under_the_owner_global_config_records_the_staged_file() {
    let dir = scratch("commit");
    let root = repo(&dir);
    let home = owner_home(&dir);
    fs::write(root.join("b.txt"), "b\n").unwrap();
    stage(&root, &["b.txt".to_string()], true).unwrap();

    let result = commit(&root, "add b", &home).unwrap();
    assert!(!result.hash.is_empty(), "commit returns the new hash");
    assert_eq!(git(&root, &["log", "-1", "--format=%s"]).trim(), "add b");
    assert!(status(&root).unwrap().entries.is_empty(), "tree is clean after the commit");
}

/// Create a branch, switch to it, switch back, then delete it. The confirm closure stands in for the native dialog,
/// which the user accepts here.
#[test]
fn branch_create_checkout_and_delete() {
    let dir = scratch("branch");
    let root = repo(&dir);

    create_branch(&root, "feature/x").unwrap();
    checkout(&root, "feature/x", &always_confirm).unwrap();
    let list = branches(&root).unwrap();
    assert!(list.branches.iter().any(|b| b.name == "feature/x" && b.current), "feature/x is current");

    checkout(&root, "main", &always_confirm).unwrap();
    branch_delete(&root, "feature/x", false, &always_confirm).unwrap();
    let list = branches(&root).unwrap();
    assert!(!list.branches.iter().any(|b| b.name == "feature/x"), "feature/x is gone");
    assert!(list.branches.iter().any(|b| b.name == "main" && b.current), "main is current again");
}

/// Log lists the commits newest first with their subjects.
#[test]
fn log_lists_commits_newest_first() {
    let dir = scratch("log");
    let root = repo(&dir);
    fs::write(root.join("c.txt"), "c\n").unwrap();
    stage(&root, &["c.txt".to_string()], true).unwrap();
    commit(&root, "second", &owner_home(&dir)).unwrap();

    let page = log(&root, 0, 10).unwrap();
    let subjects: Vec<&str> = page.entries.iter().map(|e| e.subject.as_str()).collect();
    assert_eq!(subjects, ["second", "first"]);
    assert!(!page.has_more);
}

/// Stash pop prints the restored status on stdout when it is not quiet. With enough dirty files that is past the
/// 64 KiB output cap; the pop must run to the end and drop the stash, never be stopped half-way and reported as done.
#[test]
fn stash_pop_with_many_dirty_files_finishes_and_drops_the_stash() {
    use crate::scm::{stash_list, stash_pop, stash_push};
    let dir = scratch("stash-many");
    let root = repo(&dir);
    let names: Vec<String> = (0..2000).map(|i| format!("file-{i:05}-with-a-long-enough-name.txt")).collect();
    for n in &names {
        fs::write(root.join(n), "base\n").unwrap();
    }
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-qm", "many"]);
    for n in &names {
        fs::write(root.join(n), "changed\n").unwrap();
    }
    stash_push(&root, "many", false, &owner_home(&dir)).unwrap();
    assert!(status(&root).unwrap().entries.is_empty(), "stash push cleaned the tree");

    let list = stash_list(&root).unwrap();
    let hash = list.stashes[0].hash.clone();
    stash_pop(&root, 0, &hash, &always_confirm).unwrap();

    assert!(stash_list(&root).unwrap().stashes.is_empty(), "the stash is dropped after the pop");
    let changed = status(&root).unwrap().entries.iter().filter(|e| e.worktree == 'M').count();
    assert_eq!(changed, names.len(), "every file came back");
}
