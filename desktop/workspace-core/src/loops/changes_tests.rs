//! Revert and change-listing tests against real git repositories.

use std::path::{Path, PathBuf};
use std::process::Command;

use super::*;

fn git(dir: &Path, args: &[&str]) {
    let ok = Command::new("git").arg("-C").arg(dir).args(args)
        .env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@t").env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@t")
        .output().map(|o| o.status.success()).unwrap_or(false);
    assert!(ok, "git {args:?} failed");
}

fn repo(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("llmide-loop-repo-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    git(&dir, &["init", "-q"]);
    std::fs::write(dir.join("a.txt"), "committed\n").unwrap();
    std::fs::write(dir.join("b.txt"), "committed\n").unwrap();
    git(&dir, &["add", "."]);
    git(&dir, &["commit", "-q", "-m", "init"]);
    dir
}

#[cfg(unix)]
#[test]
fn revert_restores_tracked_files_and_removes_only_files_the_agent_created() {
    let dir = repo("revert");
    std::fs::write(dir.join("a.txt"), "agent edit\n").unwrap();
    std::fs::write(dir.join("new.txt"), "agent new\n").unwrap();
    let both = ["a.txt".to_string(), "new.txt".to_string()];
    assert!(revert_paths_in(&dir, &both, &[]).is_err());
    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "agent edit\n", "a refused call changes nothing");
    assert!(dir.join("new.txt").exists());
    revert_paths_in(&dir, &both, &["new.txt".to_string()]).unwrap();
    assert!(!dir.join("new.txt").exists(), "a file the agent created is removed");
    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "committed\n");
    assert_eq!(std::fs::read_to_string(dir.join("b.txt")).unwrap(), "committed\n");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn revert_refuses_unsafe_paths_and_untracked_directories_without_changing_anything() {
    let dir = repo("refuse");
    std::fs::write(dir.join("a.txt"), "agent edit\n").unwrap();
    std::fs::create_dir_all(dir.join("newdir")).unwrap();
    std::fs::write(dir.join("newdir/x.txt"), "x\n").unwrap();
    assert!(revert_paths_in(&dir, &["../etc/passwd".to_string()], &[]).is_err());
    assert!(revert_paths_in(&dir, &["/abs".to_string()], &[]).is_err());
    assert!(revert_paths_in(&dir, &["a.txt".to_string(), "newdir".to_string()], &[]).is_err());
    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "agent edit\n");
    assert!(dir.join("newdir/x.txt").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn revert_never_removes_an_untracked_or_ignored_file_the_agent_did_not_create() {
    let dir = repo("keep-untracked");
    std::fs::write(dir.join(".gitignore"), ".env\n").unwrap();
    std::fs::write(dir.join("user notes.txt"), "mine\n").unwrap();
    std::fs::write(dir.join(".env"), "SECRET=1\n").unwrap();
    std::fs::write(dir.join("a.txt"), "agent edit\n").unwrap();
    // The agent overwrote these, but they existed before (not in createdPaths): refused, nothing changed.
    assert!(revert_paths_in(&dir, &["a.txt".to_string(), "user notes.txt".to_string()], &[]).is_err());
    assert!(revert_paths_in(&dir, &[".env".to_string()], &[]).is_err());
    assert_eq!(std::fs::read_to_string(dir.join("user notes.txt")).unwrap(), "mine\n");
    assert_eq!(std::fs::read_to_string(dir.join(".env")).unwrap(), "SECRET=1\n");
    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "agent edit\n");
    let _ = std::fs::remove_dir_all(&dir);
}

// Unix only for now: these use file names Windows cannot create ('>', '*', '?') and the Loop revert belongs to the Windows
// port (shell stages cannot start there yet; MASTER-PLAN S2 'Windows cargo test').

#[cfg(unix)]
#[test]
fn revert_handles_names_with_spaces_and_glob_characters_literally() {
    let dir = repo("spaces");
    std::fs::write(dir.join("my file.txt"), "committed\n").unwrap();
    std::fs::write(dir.join("x[1].txt"), "committed\n").unwrap();
    std::fs::write(dir.join("x1.txt"), "committed\n").unwrap();
    git(&dir, &["add", "."]);
    git(&dir, &["commit", "-q", "-m", "more"]);
    std::fs::write(dir.join("my file.txt"), "agent\n").unwrap();
    std::fs::write(dir.join("x1.txt"), "user edit\n").unwrap();
    revert_paths_in(&dir, &["my file.txt".to_string(), "x[1].txt".to_string()], &[]).unwrap();
    assert_eq!(std::fs::read_to_string(dir.join("my file.txt")).unwrap(), "committed\n");
    // "x[1].txt" is a literal name, never a pattern that also matches x1.txt.
    assert_eq!(std::fs::read_to_string(dir.join("x1.txt")).unwrap(), "user edit\n");
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn revert_never_removes_through_a_symlinked_directory() {
    let dir = repo("symlink");
    let outside = std::env::temp_dir().join(format!("llmide-loop-outside-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&outside);
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("victim.txt"), "keep\n").unwrap();
    std::os::unix::fs::symlink(&outside, dir.join("link")).unwrap();
    assert!(revert_paths_in(&dir, &["link/victim.txt".to_string()], &["link/victim.txt".to_string()]).is_err(), "created or not, never through a symlinked folder");
    assert!(outside.join("victim.txt").exists());
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&outside);
}

// Unix only for now: these use file names Windows cannot create ('>', '*', '?') and the Loop revert belongs to the Windows
// port (shell stages cannot start there yet; MASTER-PLAN S2 'Windows cargo test').

#[cfg(unix)]
#[test]
fn changed_paths_reads_raw_names_for_spaces_arrows_unicode_and_renames() {
    let dir = repo("names");
    for n in ["my file.txt", "a -> b.txt", "日本.txt", "old.txt"] { std::fs::write(dir.join(n), "c\n").unwrap(); }
    git(&dir, &["add", "."]);
    git(&dir, &["commit", "-q", "-m", "names"]);
    for n in ["my file.txt", "a -> b.txt", "日本.txt"] { std::fs::write(dir.join(n), "user edit\n").unwrap(); }
    git(&dir, &["mv", "old.txt", "new.txt"]);
    let got = changed_paths_in(&dir).unwrap();
    for want in ["my file.txt", "a -> b.txt", "日本.txt", "new.txt", "old.txt"] {
        assert!(got.iter().any(|p| p == want), "{want} missing from {got:?}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// A repo whose config makes git run a program is refused before git starts: the marker must not appear.
#[cfg(unix)]
#[test]
fn loop_git_refuses_a_repo_config_that_runs_a_program() {
    let dir = repo("fsmonitor");
    let marker = dir.join("ran.marker");
    let hook = dir.join("hook.sh");
    std::fs::write(&hook, format!("#!/bin/sh\ntouch '{}'\n", marker.display())).unwrap();
    git(&dir, &["config", "core.fsmonitor", hook.to_str().unwrap()]);
    let e = changed_paths_in(&dir).unwrap_err();
    assert!(e.contains("Loop will not run git"), "{e}");
    assert!(revert_paths_in(&dir, &["a.txt".to_string()], &[]).unwrap_err().contains("Loop will not run git"));
    assert!(!marker.exists(), "the fsmonitor program ran");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn revert_refuses_git_metadata_paths() {
    let dir = repo("gitmeta");
    std::fs::create_dir_all(dir.join("sub/.git")).unwrap();
    std::fs::write(dir.join("sub/.git/config"), "x").unwrap();
    for p in [".git/index", ".git", "sub/.git/config", ".GIT/index"] {
        let e = revert_paths_in(&dir, &[p.to_string()], &[p.to_string()]).unwrap_err();
        assert_eq!(e, format!("unsafe path: {p}"));
    }
    assert!(dir.join(".git/index").exists() && dir.join("sub/.git/config").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn changed_paths_lists_dirty_files_and_errors_outside_a_repo() {
    let dir = repo("changed");
    std::fs::write(dir.join("a.txt"), "edit\n").unwrap();
    std::fs::write(dir.join("new.txt"), "new\n").unwrap();
    assert_eq!(changed_paths_in(&dir).unwrap(), vec!["a.txt".to_string(), "new.txt".to_string()]);
    let _ = std::fs::remove_dir_all(&dir);
    let plain = std::env::temp_dir().join(format!("llmide-loop-plain-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&plain);
    std::fs::create_dir_all(&plain).unwrap();
    assert!(changed_paths_in(&plain).is_err(), "a non-repo must not read as clean");
    let _ = std::fs::remove_dir_all(&plain);
}

#[test]
fn porcelain_parse_skips_an_entry_whose_status_ends_inside_a_character() {
    // "ab日x" puts byte 3 inside the three-byte "日": the old split_at(3) panicked there.
    let listing = " M a.txt\0ab日x\0?? 日本.txt\0R  new.txt\0old.txt\0";
    let want: Vec<String> = ["a.txt", "new.txt", "old.txt", "日本.txt"].iter().map(|s| s.to_string()).collect();
    assert_eq!(parse_porcelain_z(listing).unwrap(), want);
}

#[test]
fn a_created_file_goes_to_the_trasher_and_is_gone_from_the_tree() {
    use crate::trash::tests::FakeTrash;
    let dir = repo("trash");
    let bin = std::env::temp_dir().join(format!("llmide-loop-trash-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&bin);
    std::fs::write(dir.join("new.txt"), "agent new\n").unwrap();
    let fake = FakeTrash::into(&bin);
    revert_paths_with(&dir, &["new.txt".to_string()], &["new.txt".to_string()], Some(&fake)).unwrap();
    assert_eq!(fake.seen.borrow().as_slice(), [dir.join("new.txt")]);
    assert!(!dir.join("new.txt").exists(), "the created file left the tree");
    assert!(bin.join("1-new.txt").exists(), "and sits in the trash");
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&bin);
}

#[test]
fn a_refusing_trash_fails_the_revert_and_keeps_the_file() {
    use crate::trash::tests::FakeTrash;
    let dir = repo("trash-refused");
    std::fs::write(dir.join("new.txt"), "agent new\n").unwrap();
    let fake = FakeTrash::refusing();
    let err = revert_paths_with(&dir, &["new.txt".to_string()], &["new.txt".to_string()], Some(&fake)).unwrap_err();
    assert!(err.contains("to the trash"), "{err}");
    assert_eq!(fake.seen.borrow().len(), 1, "the trash was tried");
    assert!(dir.join("new.txt").exists(), "nothing is deleted for good in the user's tree");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn no_trasher_never_hands_a_file_to_the_trash() {
    // `revert_paths_in` is `revert_paths_with(.., None)`: the plain removal is the only path, so nothing can be trashed.
    let dir = repo("trash-none");
    std::fs::write(dir.join("new.txt"), "agent new\n").unwrap();
    revert_paths_in(&dir, &["new.txt".to_string()], &["new.txt".to_string()]).unwrap();
    assert!(!dir.join("new.txt").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn a_created_symlink_is_removed_itself_and_never_trashed() {
    use crate::trash::tests::FakeTrash;
    let dir = repo("trash-symlink");
    let outside = std::env::temp_dir().join(format!("llmide-loop-trash-outside-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&outside);
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("target.txt"), "keep\n").unwrap();
    std::os::unix::fs::symlink(outside.join("target.txt"), dir.join("link.txt")).unwrap();
    let fake = FakeTrash::refusing();
    revert_paths_with(&dir, &["link.txt".to_string()], &["link.txt".to_string()], Some(&fake)).unwrap();
    assert!(fake.seen.borrow().is_empty(), "a symlink is never handed to the trash");
    assert!(std::fs::symlink_metadata(dir.join("link.txt")).is_err(), "the link itself is removed");
    assert!(outside.join("target.txt").exists(), "its target is untouched");
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&outside);
}
