//! Saved-state copy tests: the Loop's machine state goes into a worktree and back, and never enters the diff.

use std::path::{Path, PathBuf};

use super::*;
use crate::loops::worktree::*;
use crate::loops::worktree_git::diff_in;
use crate::loops::worktree_test_support::{no_forget, project_repo, sh_git, temp};

fn prepare_loop_in(project: &Path, repo: &Path, slug: &str, base: Option<&str>, task: &str, fresh: bool) -> Result<RunInfo, String> {
    crate::loops::worktree::prepare_loop_in(project, repo, slug, base, task, fresh, &no_forget)
}

#[cfg(unix)]
#[test]
fn copy_in_trusts_the_main_tree_unless_the_last_copy_back_never_happened() {
    let p = project_repo("state-authority");
    std::fs::create_dir_all(p.join("system/loop")).unwrap();
    std::fs::write(p.join("system/loop/a.json"), "main v1\n").unwrap();
    std::fs::write(p.join("system/loop/gone.json"), "main only\n").unwrap();
    let info = prepare_loop_in(&p, &p, "test", None, "t", false).unwrap();
    let wt = PathBuf::from(&info.worktree);
    sync_state_in(&info, true).unwrap();
    std::fs::write(wt.join("system/loop/a.json"), "worktree v2\n").unwrap();
    sync_state_in(&info, false).unwrap();
    assert_eq!(std::fs::read_to_string(p.join("system/loop/a.json")).unwrap(), "worktree v2\n", "copied back");
    // The user edits the main tree between runs; the worktree file is stamped NEWER (as git stamps checked-out files).
    std::fs::write(p.join("system/loop/a.json"), "user edit\n").unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1100));
    std::fs::write(wt.join("system/loop/a.json"), "stale but newer\n").unwrap();
    sync_state_in(&info, true).unwrap();
    assert_eq!(std::fs::read_to_string(wt.join("system/loop/a.json")).unwrap(), "user edit\n", "the main tree is the authority, mtimes mean nothing");
    // Deleted in the worktree, then copied back: it stays gone.
    std::fs::remove_file(wt.join("system/loop/gone.json")).unwrap();
    sync_state_in(&info, false).unwrap();
    assert!(!p.join("system/loop/gone.json").exists());
    sync_state_in(&info, true).unwrap();
    assert!(!wt.join("system/loop/gone.json").exists(), "and it stays gone");
    // The run never copied back (crash): its worktree state is copied back FIRST at the next start, not overwritten.
    // The copy-back takes only files modified after the marker, and file times can be coarse.
    std::thread::sleep(std::time::Duration::from_millis(1100));
    std::fs::write(wt.join("system/loop/a.json"), "unsaved work\n").unwrap();
    sync_state_in(&info, true).unwrap();
    assert_eq!(std::fs::read_to_string(p.join("system/loop/a.json")).unwrap(), "unsaved work\n", "the unsaved state reached the main tree");
    assert_eq!(std::fs::read_to_string(wt.join("system/loop/a.json")).unwrap(), "unsaved work\n");
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn a_state_file_git_tracks_in_the_main_tree_is_never_overwritten_by_a_run() {
    let p = project_repo("state-tracked");
    std::fs::create_dir_all(p.join("llm-doc/loop/test")).unwrap();
    std::fs::write(p.join("llm-doc/loop/test/TEST-MAP.md"), "committed\n").unwrap();
    sh_git(&p, &["add", "-f", "llm-doc/loop/test/TEST-MAP.md"]);
    sh_git(&p, &["commit", "-q", "-m", "track the map"]);
    // The user edits the tracked file and has not committed it.
    std::fs::write(p.join("llm-doc/loop/test/TEST-MAP.md"), "user edit, uncommitted\n").unwrap();
    std::fs::write(p.join("llm-doc/loop/test/UNTRACKED.md"), "u1\n").unwrap();
    let info = prepare_loop_in(&p, &p, "test", None, "t", false).unwrap();
    let wt = PathBuf::from(&info.worktree);
    sync_state_in(&info, true).unwrap();
    // The run rewrites both files in the worktree; the tracked one is the stale committed content plus its changes.
    std::fs::write(wt.join("llm-doc/loop/test/TEST-MAP.md"), "run output\n").unwrap();
    std::fs::write(wt.join("llm-doc/loop/test/UNTRACKED.md"), "u2\n").unwrap();
    std::fs::remove_file(wt.join("llm-doc/loop/test/UNTRACKED.md")).unwrap();
    std::fs::write(wt.join("llm-doc/loop/test/NEW.md"), "new\n").unwrap();
    sync_state_in(&info, false).unwrap();
    assert_eq!(std::fs::read_to_string(p.join("llm-doc/loop/test/TEST-MAP.md")).unwrap(), "user edit, uncommitted\n", "the uncommitted edit survives a full run");
    assert!(p.join("llm-doc/loop/test/NEW.md").exists(), "untracked state still goes back");
    assert!(!p.join("llm-doc/loop/test/UNTRACKED.md").exists());
    // A tracked file deleted in the worktree is not deleted from the main tree either.
    std::fs::remove_file(wt.join("llm-doc/loop/test/TEST-MAP.md")).unwrap();
    sync_state_in(&info, true).unwrap();
    std::fs::remove_file(wt.join("llm-doc/loop/test/TEST-MAP.md")).ok();
    sync_state_in(&info, false).unwrap();
    assert!(p.join("llm-doc/loop/test/TEST-MAP.md").exists());
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn saved_state_goes_in_and_back_and_never_enters_the_diff() {
    let p = project_repo("state");
    std::fs::create_dir_all(p.join("system/loop")).unwrap();
    std::fs::create_dir_all(p.join("llm-doc/loop/test")).unwrap();
    std::fs::write(p.join("system/loop/ledger.json"), "main\n").unwrap();
    std::fs::write(p.join("llm-doc/loop/test/TEST-MAP.md"), "map\n").unwrap();
    let info = prepare_loop_in(&p, &p, "test", None, "t", false).unwrap();
    let wt = PathBuf::from(&info.worktree);
    assert_eq!(sync_state_in(&info, true).unwrap(), 2);
    assert_eq!(std::fs::read_to_string(wt.join("system/loop/ledger.json")).unwrap(), "main\n");
    std::fs::write(wt.join("system/loop/ledger.json"), "worktree\n").unwrap();
    std::fs::write(wt.join("llm-doc/loop/test/NEW.md"), "new\n").unwrap();
    assert!(diff_in(&info).unwrap().files.is_empty(), "state is never part of the diff");
    sync_state_in(&info, false).unwrap();
    assert_eq!(std::fs::read_to_string(p.join("system/loop/ledger.json")).unwrap(), "worktree\n");
    assert!(p.join("llm-doc/loop/test/NEW.md").exists());
    // Only those folders move.
    std::fs::write(wt.join("other.txt"), "o\n").unwrap();
    sync_state_in(&info, false).unwrap();
    assert!(!p.join("other.txt").exists());
    // A link inside the state folder is skipped; a link AS the folder is refused.
    let outside = temp("state-outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret"), "s\n").unwrap();
    std::os::unix::fs::symlink(outside.join("secret"), wt.join("system/loop/link")).unwrap();
    sync_state_in(&info, false).unwrap();
    assert!(!p.join("system/loop/link").exists());
    std::fs::remove_dir_all(wt.join("system/loop")).unwrap();
    std::os::unix::fs::symlink(&outside, wt.join("system/loop")).unwrap();
    assert!(sync_state_in(&info, false).is_err());
    std::fs::remove_file(p.join("system/loop/ledger.json")).unwrap();
    std::fs::remove_file(wt.join("system/loop")).unwrap();
    std::fs::create_dir_all(wt.join("system")).unwrap();
    std::os::unix::fs::symlink(&outside, wt.join("system/loop")).unwrap();
    assert!(sync_state_in(&info, true).is_err(), "a link as the destination is refused");
    assert!(!outside.join("ledger.json").exists(), "nothing was written through it");
    let _ = std::fs::remove_dir_all(&p);
    let _ = std::fs::remove_dir_all(&outside);
}

#[cfg(unix)]
#[test]
fn an_interrupted_runs_copy_back_takes_only_its_newer_files_and_deletes_nothing() {
    let p = project_repo("state-interrupted");
    std::fs::create_dir_all(p.join("system/loop")).unwrap();
    std::fs::write(p.join("system/loop/shared.json"), "v1\n").unwrap();
    std::fs::write(p.join("system/loop/gone.json"), "kept\n").unwrap();
    let info = prepare_loop_in(&p, &p, "test", None, "t", false).unwrap();
    let wt = PathBuf::from(&info.worktree);
    // The copy-in writes the marker; the run then quits without copying back.
    sync_state_in(&info, true).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1100));
    // Another loop saves the shared file to the main tree after the marker, and the interrupted run deletes one file.
    std::fs::write(p.join("system/loop/shared.json"), "another loop saved\n").unwrap();
    std::fs::remove_file(wt.join("system/loop/gone.json")).unwrap();
    // The interrupted run's own change, made after the marker.
    std::fs::write(wt.join("system/loop/new.json"), "interrupted work\n").unwrap();
    sync_state_in(&info, true).unwrap();
    assert_eq!(std::fs::read_to_string(p.join("system/loop/new.json")).unwrap(), "interrupted work\n", "its newer file is saved");
    assert_eq!(std::fs::read_to_string(p.join("system/loop/shared.json")).unwrap(), "another loop saved\n", "the other loop's save is not overwritten");
    assert_eq!(std::fs::read_to_string(p.join("system/loop/gone.json")).unwrap(), "kept\n", "a file the run deleted is not deleted from the main tree");
    let _ = std::fs::remove_dir_all(&p);
}
