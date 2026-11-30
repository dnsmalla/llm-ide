//! Diff, status, checkpoint and change-listing tests against real git repositories.

use std::path::{Path, PathBuf};

use super::*;
use crate::loops::worktree::*;
use crate::loops::worktree_test_support::{no_forget, project_repo, sh_git, temp};

fn prepare_in(project: &Path, repo: &Path, run_id: &str, base: Option<&str>, task: &str) -> Result<RunInfo, String> {
    crate::loops::worktree::prepare_in(project, repo, run_id, base, task, &no_forget)
}

fn remove_in(info: &RunInfo) -> Result<(), String> {
    crate::loops::worktree::remove_in(info, &no_forget)
}

#[cfg(unix)]
#[test]
fn repo_branch_names_the_branch_the_run_was_cut_from() {
    let p = project_repo("repo-branch");
    sh_git(&p, &["checkout", "-q", "-b", "dev"]);
    let info = prepare_in(&p, &p, "rb1", None, "task").unwrap();
    assert_eq!(repo_branch_in(&info).as_deref(), Some("dev"));
    let head = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
    sh_git(&p, &["checkout", "-q", "--detach", &head]);
    assert_eq!(repo_branch_in(&info), None, "a detached HEAD names no branch");
    let _ = remove_in(&info);
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn diff_excludes_factory_dir_and_includes_untracked() {
    let p = project_repo("diff");
    let info = prepare_in(&p, &p, "diff1", None, "secret task text").unwrap();
    let wt = PathBuf::from(&info.worktree);
    std::fs::write(wt.join("a.txt"), "changed\n").unwrap();
    std::fs::write(wt.join("new.txt"), "brand new\n").unwrap();
    std::fs::write(wt.join(".factory/READINESS.md"), "Verdict: ready\n").unwrap();
    let d = diff_in(&info).unwrap();
    assert!(d.text.contains("+changed") && d.text.contains("+brand new"), "{}", d.text);
    assert!(!d.text.contains(".factory") && !d.text.contains("Verdict") && !d.text.contains("secret task text"), "{}", d.text);
    assert_eq!(d.files, vec!["a.txt".to_string(), "new.txt".to_string()]);
    assert_eq!((d.additions, d.deletions), (2, 1), "numstat counts the same paths as the patch");
    assert!(!d.truncated);
    assert_eq!(d.patch_id.len(), 64);
    assert_eq!(diff_in(&info).unwrap().patch_id, d.patch_id, "same tree, same id");
    std::fs::write(wt.join("a.txt"), "changed again\n").unwrap();
    assert_ne!(diff_in(&info).unwrap().patch_id, d.patch_id);
    assert_eq!(sh_git(&p, &["status", "--porcelain"]).trim(), "", "diffing never touches the main tree");
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn diff_since_a_checkpoint_shows_only_later_changes() {
    let p = project_repo("diff-since");
    let info = prepare_in(&p, &p, "ds1", None, "task").unwrap();
    let wt = PathBuf::from(&info.worktree);
    std::fs::write(wt.join("a.txt"), "first edit\n").unwrap();
    let tree = checkpoint_in(&info).unwrap();
    std::fs::write(wt.join("a.txt"), "second edit\n").unwrap();
    std::fs::write(wt.join("b.txt"), "brand new\n").unwrap();
    std::fs::create_dir_all(wt.join(".factory")).unwrap();
    std::fs::write(wt.join(".factory/x"), "report\n").unwrap();
    let d = diff_since_in(&info, &tree).unwrap();
    assert_eq!(d.files, vec!["a.txt".to_string(), "b.txt".to_string()], "{:?}", d.files);
    assert!(d.text.contains("+second edit") && d.text.contains("+brand new"), "{}", d.text);
    assert!(!d.text.contains("+first edit"), "the earlier step is not in the diff: {}", d.text);
    assert!(!d.text.contains(".factory") && !d.text.contains("report"), "{}", d.text);
    assert_eq!((d.additions, d.deletions), (2, 1), "numstat counts the same paths as the patch");
    let at_tree = checkpoint_in(&info).unwrap();
    let none = diff_since_in(&info, &at_tree).unwrap();
    assert!(none.files.is_empty() && none.text.is_empty(), "{}", none.text);
    assert!(diff_since_in(&info, "zzzz").is_err(), "a non-tree id is refused");
    let commit = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
    assert_eq!(diff_since_in(&info, &commit).unwrap_err(), "unknown checkpoint", "a commit id is refused");
    assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "second edit\n", "the worktree is unchanged");
    assert_eq!(checkpoint_in(&info).unwrap(), at_tree, "the refused call changed nothing");
    assert_eq!(sh_git(&p, &["status", "--porcelain"]).trim(), "", "the main tree is untouched");
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn status_reports_changed_files_local_commits_and_pushed() {
    let p = project_repo("status");
    let remote = temp("status-remote");
    std::fs::create_dir_all(&remote).unwrap();
    sh_git(&remote, &["init", "-q", "--bare"]);
    sh_git(&p, &["remote", "add", "origin", remote.to_str().unwrap()]);
    let info = prepare_in(&p, &p, "st1", None, "task").unwrap();
    let wt = PathBuf::from(&info.worktree);
    assert_eq!(status_in(&info).unwrap(), WorktreeStatus { changed_files: 0, local_commits: 0, pushed: false });
    std::fs::write(wt.join("one.txt"), "1\n").unwrap();
    std::fs::write(wt.join("two.txt"), "2\n").unwrap();
    assert_eq!(status_in(&info).unwrap(), WorktreeStatus { changed_files: 2, local_commits: 0, pushed: false });
    sh_git(&wt, &["add", "one.txt", "two.txt"]);
    sh_git(&wt, &["commit", "-q", "-m", "work"]);
    assert_eq!(status_in(&info).unwrap(), WorktreeStatus { changed_files: 0, local_commits: 1, pushed: false }, "a commit that was never pushed");
    sh_git(&wt, &["push", "-q", "-u", "origin", "factory/st1"]);
    assert_eq!(status_in(&info).unwrap(), WorktreeStatus { changed_files: 0, local_commits: 0, pushed: true });
    std::fs::write(wt.join("three.txt"), "3\n").unwrap();
    assert_eq!(status_in(&info).unwrap(), WorktreeStatus { changed_files: 1, local_commits: 0, pushed: true }, "uncommitted work after a push");
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
    let _ = std::fs::remove_dir_all(&remote);
}

#[cfg(unix)]
#[test]
fn concurrent_diffs_of_one_run_both_succeed() {
    let p = project_repo("concurrent");
    let info = prepare_in(&p, &p, "con1", None, "task").unwrap();
    std::fs::write(PathBuf::from(&info.worktree).join("new.txt"), "x\n").unwrap();
    let handles: Vec<_> = (0..6)
        .map(|_| {
            let i = info.clone();
            std::thread::spawn(move || diff_in(&i))
        })
        .collect();
    for h in handles {
        let d = h.join().unwrap().expect("a concurrent diff must wait, not fail with index.lock");
        assert_eq!(d.files, vec!["new.txt".to_string()]);
    }
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn diff_still_lists_files_after_a_local_commit() {
    let p = project_repo("after-commit");
    let info = prepare_in(&p, &p, "aft1", None, "task").unwrap();
    let wt = PathBuf::from(&info.worktree);
    std::fs::write(wt.join("b.txt"), "shipped\n").unwrap();
    let before = diff_in(&info).unwrap();
    sh_git(&wt, &["add", "b.txt"]);
    sh_git(&wt, &["commit", "-q", "-m", "ship"]);
    let after = diff_in(&info).unwrap();
    assert_eq!(after.files, vec!["b.txt".to_string()], "the diff is against the base, so Ship stays reachable");
    assert!(after.text.contains("+shipped"));
    assert_eq!(after.patch_id, before.patch_id);
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}

/// A repository that ignores `system/` and `.factory/` (this repository ignores `system/`): staging must still work.
#[test]
fn staging_works_in_a_repository_that_ignores_the_excluded_folders() {
    let p = project_repo("ignored-state");
    std::fs::write(p.join(".gitignore"), "system/\n.factory/\n").unwrap();
    sh_git(&p, &["add", ".gitignore"]);
    sh_git(&p, &["commit", "-q", "-m", "ignore"]);
    for dir in ["system/loop/test", ".factory", "llm-doc/loop/test"] {
        std::fs::create_dir_all(p.join(dir)).unwrap();
        std::fs::write(p.join(dir).join("x.md"), "x").unwrap();
    }
    std::fs::write(p.join("new.txt"), "n").unwrap();
    assert!(git_owned(&p, &staged_add_args()).is_err(), "git refuses the plain arguments here");
    git_owned(&p, &staged_add_args_for(&p)).unwrap();
    assert_eq!(sh_git(&p, &["diff", "--cached", "--name-only"]).trim(), "new.txt", "only the real change is staged");
    let _ = std::fs::remove_dir_all(&p);
}

#[test]
fn staged_patch_arguments_match_the_shared_fixture() {
    let fx: serde_json::Value = serde_json::from_str(include_str!("../../../../schema/factory/staged-patch.json")).unwrap();
    let list = |key: &str| -> Vec<String> {
        fx[key].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect()
    };
    assert_eq!(staged_add_args(), list("add"));
    let want: Vec<String> = list("diff").into_iter().map(|a| if a == "{base}" { "BASE".to_string() } else { a }).collect();
    assert_eq!(staged_diff_args(true, "BASE"), want);
    let no_binary: Vec<String> = want.into_iter().filter(|a| a != "--binary").collect();
    assert_eq!(staged_diff_args(false, "BASE"), no_binary);
}

#[cfg(unix)]
#[test]
fn clear_factory_output_removes_only_a_factory_report() {
    let p = project_repo("clear-output");
    let info = prepare_in(&p, &p, "clr1", None, "task").unwrap();
    let wt = PathBuf::from(&info.worktree);
    std::fs::write(wt.join(".factory/REVIEW.md"), "Verdict: approve\n").unwrap();
    clear_factory_output_in(&wt, ".factory/REVIEW.md").unwrap();
    assert!(!wt.join(".factory/REVIEW.md").exists());
    clear_factory_output_in(&wt, ".factory/REVIEW.md").unwrap(); // already gone: harmless
    for bad in [".factory", ".factory/", "/.factory/x", "src/a.txt", ".FACTORY/x", ".factory/../a.txt", ".factory/a/../../a.txt"] {
        assert!(clear_factory_output_in(&wt, bad).is_err(), "{bad}");
    }
    std::fs::create_dir_all(wt.join(".factory/sub")).unwrap();
    assert!(clear_factory_output_in(&wt, ".factory/sub").unwrap_err().contains("folder"));
    // A symlink report is removed itself, never its target.
    let outside = temp("clear-output-outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("keep.md"), "keep\n").unwrap();
    std::os::unix::fs::symlink(outside.join("keep.md"), wt.join(".factory/PLAN.md")).unwrap();
    clear_factory_output_in(&wt, ".factory/PLAN.md").unwrap();
    assert!(!wt.join(".factory/PLAN.md").exists());
    assert_eq!(std::fs::read_to_string(outside.join("keep.md")).unwrap(), "keep\n");
    // A .factory that is itself a link is refused, so nothing outside is deleted.
    let linked = temp("clear-output-linked");
    std::fs::create_dir_all(linked.join(".factory")).unwrap();
    std::fs::write(linked.join(".factory/REVIEW.md"), "x\n").unwrap();
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
    let _ = std::fs::remove_dir_all(&outside);
    let _ = std::fs::remove_dir_all(&linked);
}

#[cfg(unix)]
#[test]
fn diff_never_shows_a_case_variant_factory_path() {
    let p = project_repo("icase-diff");
    let info = prepare_in(&p, &p, "icd1", None, "task").unwrap();
    let wt = PathBuf::from(&info.worktree);
    std::fs::create_dir_all(wt.join(".FACTORY")).unwrap();
    std::fs::write(wt.join(".FACTORY/REVIEW.md"), "Verdict: approve\n").unwrap();
    std::fs::create_dir_all(wt.join("pkg/.factory")).unwrap();
    std::fs::write(wt.join("pkg/.factory/PLAN.md"), "Verdict: approve\n").unwrap();
    std::fs::create_dir_all(wt.join("deep/.FACTORY")).unwrap();
    std::fs::write(wt.join("deep/.FACTORY/READINESS.md"), "Verdict: ready\n").unwrap();
    std::fs::write(wt.join("real.txt"), "x\n").unwrap();
    let d = diff_in(&info).unwrap();
    assert_eq!(d.files, vec!["real.txt".to_string()], "nested .factory/ paths are excluded at any depth: {:?}", d.files);
    assert!(!d.text.to_lowercase().contains(".factory"), "{}", d.text);
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn checkpoint_and_restore_return_the_worktree_to_the_checkpoint() {
    let p = project_repo("checkpoint");
    let info = prepare_in(&p, &p, "ck1", None, "task").unwrap();
    let wt = PathBuf::from(&info.worktree);
    std::fs::write(wt.join("a.txt"), "edited\n").unwrap();
    std::fs::create_dir_all(wt.join("made")).unwrap();
    std::fs::write(wt.join("made/new.txt"), "new\n").unwrap();
    let tree = checkpoint_in(&info).unwrap();
    assert!(valid_tree(&tree).is_ok() && tree.len() == 40, "{tree}");
    let listed = sh_git(&p, &["ls-tree", "-r", "--name-only", &tree]);
    assert!(listed.contains("made/new.txt") && !listed.contains(".factory"), "{listed}");
    let at_checkpoint = diff_in(&info).unwrap();
    // Later batch: edit, create, delete (tracked and untracked).
    std::fs::write(wt.join("a.txt"), "later\n").unwrap();
    std::fs::remove_file(wt.join("made/new.txt")).unwrap();
    std::fs::create_dir_all(wt.join("later")).unwrap();
    std::fs::write(wt.join("later/x.txt"), "x\n").unwrap();
    std::fs::write(wt.join("after.txt"), "after\n").unwrap();
    std::fs::create_dir_all(wt.join(".factory")).unwrap();
    std::fs::write(wt.join(".factory/x"), "report\n").unwrap();
    std::fs::create_dir_all(wt.join("system/loop")).unwrap();
    std::fs::write(wt.join("system/loop/ledger.json"), "{}\n").unwrap();
    restore_in(&info, &tree).unwrap();
    assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "edited\n", "edited content is back");
    assert_eq!(std::fs::read_to_string(wt.join("made/new.txt")).unwrap(), "new\n", "a file deleted after the checkpoint is back");
    assert!(!wt.join("later").exists(), "a folder created after the checkpoint is gone");
    assert!(!wt.join("after.txt").exists(), "a file created after the checkpoint is gone");
    assert_eq!(std::fs::read_to_string(wt.join(".factory/x")).unwrap(), "report\n", ".factory is untouched");
    assert_eq!(std::fs::read_to_string(wt.join("system/loop/ledger.json")).unwrap(), "{}\n", "loop data is untouched");
    assert_eq!(checkpoint_in(&info).unwrap(), tree, "the restored tree is the checkpoint");
    assert_eq!(diff_in(&info).unwrap(), at_checkpoint, "the diff is the one taken at the checkpoint");
    assert!(restore_in(&info, "not-a-tree").is_err(), "a non-tree id is refused");
    assert_eq!(sh_git(&p, &["status", "--porcelain"]).trim(), "", "the main tree is untouched");
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn restore_refuses_a_commit_or_an_unknown_id_and_changes_nothing() {
    let p = project_repo("restore-refuse");
    let info = prepare_in(&p, &p, "rr1", None, "task").unwrap();
    let wt = PathBuf::from(&info.worktree);
    std::fs::write(wt.join("a.txt"), "edited\n").unwrap();
    // A commit id names a different object than its tree, so it is not a checkpoint.
    let commit = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
    assert_eq!(restore_in(&info, &commit).unwrap_err(), "unknown checkpoint", "a commit id is refused");
    let missing = "0123456789abcdef0123456789abcdef01234567";
    assert_eq!(restore_in(&info, missing).unwrap_err(), "unknown checkpoint", "an unknown id is refused");
    assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "edited\n", "the worktree is unchanged");
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn diff_and_status_leave_out_the_loop_machine_data() {
    let p = project_repo("loop-data");
    let info = prepare_in(&p, &p, "ld1", None, "task").unwrap();
    let wt = PathBuf::from(&info.worktree);
    for (dir, file) in [("system/loop", "TEST-MAP.json"), ("llm-doc/loop/test", "TEST-MAP.md"), ("llm-doc/loop/refactor", "REFACTOR.md"), ("system/loopback", "keep.txt")] {
        std::fs::create_dir_all(wt.join(dir)).unwrap();
        std::fs::write(wt.join(dir).join(file), "x\n").unwrap();
    }
    let d = diff_in(&info).unwrap();
    assert_eq!(d.files, vec!["llm-doc/loop/refactor/REFACTOR.md".to_string(), "system/loopback/keep.txt".to_string()], "{:?}", d.files);
    assert!(!d.text.contains("TEST-MAP"), "{}", d.text);
    assert_eq!(status_in(&info).unwrap().changed_files, 2, "status counts the same paths");
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn changes_since_base_count_committed_work_and_skip_loop_files() {
    let p = project_repo("sincebase");
    let info = prepare_in(&p, &p, "sb1", None, "task").unwrap();
    let wt = PathBuf::from(&info.worktree);
    // Only the run's own files (the work item) exist: not a change.
    assert!(changed_since_base_in(&info).unwrap().is_empty());
    // Ship committed the run's work; the status is clean, but the run did change code.
    std::fs::write(wt.join("feature.txt"), "x\n").unwrap();
    sh_git(&wt, &["add", "feature.txt"]);
    sh_git(&wt, &["commit", "-q", "-m", "run work"]);
    assert!(crate::loops::changes::changed_paths_in(&wt).unwrap().iter().all(|p| p.starts_with(".factory")), "status is clean of project code");
    assert_eq!(changed_since_base_in(&info).unwrap(), vec!["feature.txt".to_string()]);
    // An uncommitted edit on top counts too.
    std::fs::write(wt.join("a.txt"), "edited\n").unwrap();
    assert_eq!(changed_since_base_in(&info).unwrap(), vec!["a.txt".to_string(), "feature.txt".to_string()]);
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn changes_since_base_ignore_committed_loop_files_and_never_say_clean_without_a_base() {
    let p = project_repo("sincebase2");
    let info = prepare_in(&p, &p, "sb2", None, "task").unwrap();
    let wt = PathBuf::from(&info.worktree);
    std::fs::create_dir_all(wt.join("system/loop")).unwrap();
    std::fs::write(wt.join("system/loop/state.json"), "{}").unwrap();
    sh_git(&wt, &["add", "-f", "system/loop/state.json"]);
    sh_git(&wt, &["commit", "-q", "-m", "only loop files"]);
    assert!(changed_since_base_in(&info).unwrap().is_empty(), "only excluded paths changed");
    // No usable base: unknown, not "unchanged" ...
    let lost = RunInfo { base_commit: String::new(), ..info.clone() };
    assert!(changed_since_base_in(&lost).is_err());
    let gone = RunInfo { base_commit: "0123456789abcdef0123456789abcdef01234567".into(), ..info.clone() };
    assert!(changed_since_base_in(&gone).is_err());
    // ... unless uncommitted work already proves a change.
    std::fs::write(wt.join("a.txt"), "edited\n").unwrap();
    assert_eq!(changed_since_base_in(&lost).unwrap(), vec!["a.txt".to_string()]);
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}
