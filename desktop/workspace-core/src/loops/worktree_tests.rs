//! Worktree lifecycle tests: prepare, resolve, remove and list against real git repositories.

use std::path::{Path, PathBuf};
use std::process::Command;

use super::*;
use crate::loops::worktree_test_support::{init_repo, no_forget, project_repo, sh_git, temp};

fn prepare_in(project: &Path, repo: &Path, run_id: &str, base: Option<&str>, task: &str) -> Result<RunInfo, String> {
    crate::loops::worktree::prepare_in(project, repo, run_id, base, task, &no_forget)
}

fn prepare_loop_in(project: &Path, repo: &Path, slug: &str, base: Option<&str>, task: &str, fresh: bool) -> Result<RunInfo, String> {
    crate::loops::worktree::prepare_loop_in(project, repo, slug, base, task, fresh, &no_forget)
}

fn remove_in(info: &RunInfo) -> Result<(), String> {
    crate::loops::worktree::remove_in(info, &no_forget)
}

fn remove_if_empty_in(info: &RunInfo) -> Result<bool, String> {
    crate::loops::worktree::remove_if_empty_in(info, &no_forget)
}

#[cfg(unix)]
#[test]
fn prepare_creates_branch_worktree_and_task_file() {
    let p = project_repo("prepare");
    let info = prepare_in(&p, &p, "r1", None, "# Fix the login bug\n").unwrap();
    let wt = PathBuf::from(&info.worktree);
    let head = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
    assert_eq!(wt, p.join("system/loop-worktrees/r1"));
    assert_eq!(info.run_id, "r1");
    assert_eq!(info.project, lossy(&p));
    assert_eq!(info.repo, lossy(&p));
    assert_eq!(info.branch, "factory/r1");
    assert_eq!(info.base_commit, head);
    assert_eq!(sh_git(&p, &["rev-parse", "--verify", "refs/heads/factory/r1"]).trim(), head, "the branch exists at the base");
    assert_eq!(std::fs::read_to_string(wt.join(TASK_REL)).unwrap(), "# Fix the login bug\n");
    assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "committed\n");
    assert!(prepare_in(&p, &p, "r1", None, "again").unwrap_err().contains("already has a worktree"));
    assert!(prepare_in(&p, &p, "r1x", Some("-x"), "task").unwrap_err().contains("invalid base"));
    assert!(prepare_in(&p, &p, "r1y", Some("no-such-branch"), "task").is_err());
    let explicit = prepare_in(&p, &p, "r1z", Some(&head), "task").unwrap();
    assert_eq!(explicit.base_commit, head);
    remove_in(&explicit).unwrap();
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}

/// A repo with a Git LFS file whose object is not stored locally: checking it out would make git-lfs download it,
/// which fails without credentials (or here, an unreachable LFS server). The worktree gets the pointer instead.
/// Needs git-lfs; without it there is no LFS filter to skip, so the test has nothing to check.
#[cfg(unix)]
#[test]
fn prepare_skips_lfs_download() {
    if !Command::new("git").args(["lfs", "version"]).output().is_ok_and(|o| o.status.success()) {
        return;
    }
    let p = project_repo("lfs");
    let pointer = format!("version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize 12\n", "a".repeat(64));
    std::fs::write(p.join(".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n").unwrap();
    std::fs::write(p.join("big.bin"), &pointer).unwrap();
    sh_git(&p, &["-c", "filter.lfs.process=git-lfs filter-process", "add", ".gitattributes", "big.bin"]);
    sh_git(&p, &["commit", "-q", "-m", "lfs file"]);
    sh_git(&p, &["config", "filter.lfs.process", "git-lfs filter-process"]);
    sh_git(&p, &["config", "filter.lfs.required", "true"]);
    sh_git(&p, &["config", "lfs.url", "http://127.0.0.1:9/"]);
    let info = prepare_in(&p, &p, "lfs1", None, "task").unwrap();
    let wt = PathBuf::from(&info.worktree);
    assert_eq!(std::fs::read_to_string(wt.join("big.bin")).unwrap(), pointer, "the pointer is checked out, nothing downloaded");
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn prepare_ignores_dirty_main_tree() {
    let p = project_repo("dirty");
    std::fs::write(p.join("a.txt"), "user edit\n").unwrap();
    std::fs::write(p.join("user.txt"), "mine\n").unwrap();
    let before = sh_git(&p, &["status", "--porcelain"]);
    let info = prepare_in(&p, &p, "dirty1", None, "task").unwrap();
    let wt = PathBuf::from(&info.worktree);
    assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "committed\n", "cut from HEAD, not from the dirty tree");
    assert!(!wt.join("user.txt").exists());
    assert_eq!(sh_git(&p, &["status", "--porcelain"]), before, "the main tree's status is unchanged");
    assert_eq!(std::fs::read_to_string(p.join("a.txt")).unwrap(), "user edit\n");
    // A detached HEAD works too: the worktree starts from the commit HEAD points at.
    sh_git(&p, &["switch", "-q", "--detach"]);
    let head = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
    let detached = prepare_in(&p, &p, "dirty2", None, "task").unwrap();
    assert_eq!(detached.base_commit, head);
    assert_eq!(sh_git(&p, &["status", "--porcelain"]), before);
    remove_in(&detached).unwrap();
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn prepare_rejects_bad_run_ids() {
    let p = project_repo("badid");
    let long = "a".repeat(65);
    for bad in ["../x", "", long.as_str(), "a/b", "a b", "r.lock"] {
        assert!(prepare_in(&p, &p, bad, None, "task").unwrap_err().contains("invalid run id"), "{bad:?}");
    }
    assert!(prepare_in(&p, &p, "okid", None, "  \n").is_err(), "an empty work item is refused");
    assert!(!p.join("system").exists(), "a refused call creates no folder");
    assert_eq!(sh_git(&p, &["branch", "--list", "factory/*"]).trim(), "", "and no branch");
    assert!(valid_run_id(&"a".repeat(64)) && valid_run_id("20261109-101500-a1b2c3") && valid_run_id("R_1-x"));
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn prepare_refuses_repo_committed_factory_symlink() {
    // Case 1: `.factory` itself is committed as a symlink to a folder outside the repo.
    let p = project_repo("symlink-dir");
    let outside = temp("symlink-dir-outside");
    std::fs::create_dir_all(&outside).unwrap();
    let outside = outside.canonicalize().unwrap();
    std::os::unix::fs::symlink(&outside, p.join(".factory")).unwrap();
    sh_git(&p, &["add", ".factory"]);
    sh_git(&p, &["commit", "-q", "-m", "link"]);
    let err = prepare_in(&p, &p, "sym1", None, "task").unwrap_err();
    assert!(err.contains("refusing to prepare a factory worktree"), "{err}");
    assert!(!outside.join("TASK.md").exists(), "nothing written outside the worktree");
    assert!(!p.join("system/loop-worktrees/sym1").exists(), "the refused worktree is removed");
    assert_eq!(sh_git(&p, &["branch", "--list", "factory/*"]).trim(), "", "and its branch");
    let _ = std::fs::remove_dir_all(&p);
    let _ = std::fs::remove_dir_all(&outside);

    // Case 2: `.factory/TASK.md` is committed as a symlink to a file outside the repo.
    let q = project_repo("symlink-file");
    let outside_file = temp("symlink-file-outside");
    std::fs::create_dir_all(&outside_file).unwrap();
    let outside_file = outside_file.canonicalize().unwrap().join("keep.txt");
    std::fs::write(&outside_file, "keep\n").unwrap();
    std::fs::create_dir_all(q.join(".factory")).unwrap();
    std::os::unix::fs::symlink(&outside_file, q.join(TASK_REL)).unwrap();
    sh_git(&q, &["add", "-f", TASK_REL]);
    sh_git(&q, &["commit", "-q", "-m", "link"]);
    let err = prepare_in(&q, &q, "sym2", None, "task").unwrap_err();
    assert!(err.contains("refusing to prepare a factory worktree"), "{err}");
    assert_eq!(std::fs::read_to_string(&outside_file).unwrap(), "keep\n", "the outside file is untouched");
    assert!(!q.join("system/loop-worktrees/sym2").exists(), "the refused worktree is removed");
    assert_eq!(sh_git(&q, &["branch", "--list", "factory/*"]).trim(), "", "and its branch");
    let _ = std::fs::remove_dir_all(&q);
    let _ = std::fs::remove_dir_all(outside_file.parent().unwrap());
}

#[cfg(unix)]
#[test]
fn prepare_excludes_worktree_dir_when_project_is_repo() {
    let p = project_repo("exclude");
    let one = prepare_in(&p, &p, "ex1", None, "task").unwrap();
    let two = prepare_in(&p, &p, "ex2", None, "task").unwrap();
    let exclude = std::fs::read_to_string(p.join(".git/info/exclude")).unwrap();
    assert_eq!(exclude.lines().filter(|l| l.trim() == EXCLUDE_LINE).count(), 1, "added once: {exclude}");
    assert_eq!(sh_git(&p, &["status", "--porcelain"]).trim(), "", "the worktrees never show as untracked");
    remove_in(&one).unwrap();
    remove_in(&two).unwrap();
    let _ = std::fs::remove_dir_all(&p);
    // Split layout: the repo is code/app and the worktrees sit outside it, so its exclude file is not touched.
    let q = temp("exclude-split");
    init_repo(&q.join("code/app"));
    let q = q.canonicalize().unwrap();
    let app = q.join("code/app");
    let before = std::fs::read_to_string(app.join(".git/info/exclude")).unwrap_or_default();
    let info = prepare_in(&q, &app, "ex3", None, "task").unwrap();
    assert_eq!(info.repo, lossy(&app));
    assert_eq!(PathBuf::from(&info.worktree), q.join("system/loop-worktrees/ex3"));
    assert_eq!(std::fs::read_to_string(app.join(".git/info/exclude")).unwrap_or_default(), before);
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&q);
}

#[cfg(unix)]
#[test]
fn resolve_rejects_worktree_of_another_repo() {
    let p = project_repo("owner");
    let other = project_repo("owner-other");
    let wt = p.join("system/loop-worktrees/foreign1");
    std::fs::create_dir_all(wt.parent().unwrap()).unwrap();
    sh_git(&other, &["worktree", "add", "-q", "-b", "factory/foreign1", wt.to_str().unwrap()]);
    let err = resolve_in(&p, "foreign1").unwrap_err();
    assert!(err.contains("does not belong"), "{err}");
    // A repo outside the project is refused before any git call or folder.
    assert!(prepare_in(&p, &other, "foreign2", None, "task").unwrap_err().contains("inside the project"));
    assert!(!p.join("system/loop-worktrees/foreign2").exists());
    assert!(resolve_in(&p, "../x").unwrap_err().contains("invalid run id"));
    sh_git(&other, &["worktree", "remove", "--force", wt.to_str().unwrap()]);
    let _ = std::fs::remove_dir_all(&p);
    let _ = std::fs::remove_dir_all(&other);
}

#[cfg(unix)]
#[test]
fn resolve_in_and_list_in_rebuild_a_run_after_restart() {
    let p = project_repo("restart");
    let info = prepare_in(&p, &p, "restart1", None, "task").unwrap();
    assert_eq!(resolve_in(&p, "restart1").unwrap(), info);
    // A commit in the worktree (Ship) does not move the recorded base.
    let wt = PathBuf::from(&info.worktree);
    std::fs::write(wt.join("b.txt"), "x\n").unwrap();
    sh_git(&wt, &["add", "b.txt"]);
    sh_git(&wt, &["commit", "-q", "-m", "ship"]);
    assert_eq!(resolve_in(&p, "restart1").unwrap().base_commit, info.base_commit);
    let listed = list_in(&p).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].run_id, "restart1");
    assert_eq!(listed[0].worktree, info.worktree);
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&p);
}

#[test]
fn the_branch_rule_accepts_two_shapes_and_nothing_else() {
    assert!(valid_run_branch("factory/r1", "r1"));
    assert!(valid_run_branch("loop/regression", "regression"));
    assert!(valid_run_branch("loop/a-1", "a-1"));
    for (bad, id) in [
        ("factory/r2", "r1"), ("loop/regression", "other"), ("loop/regression/r1", "r1"), ("loop/regression/r1", "regression"), ("loop/", ""), ("loop//x", "x"),
        ("loop/-x", "-x"), ("loop/x-", "x-"), ("loop/Up", "Up"), ("loop/a b", "a b"), ("loop/..", ".."), ("loop/a..b", "a..b"),
        ("refs/heads/loop/x", "x"), ("-loop/x", "x"), ("main", "main"), ("", ""),
    ] {
        assert!(!valid_run_branch(bad, id), "{bad} for {id}");
    }
    assert!(valid_loop_slug("test-and-fix") && !valid_loop_slug("") && !valid_loop_slug(&"a".repeat(33)) && !valid_loop_slug("a/b"));
}

#[cfg(unix)]
#[test]
fn a_loop_keeps_one_worktree_and_branch_across_runs_until_it_is_merged() {
    let p = project_repo("loop-branch");
    let main = sh_git(&p, &["symbolic-ref", "--short", "HEAD"]).trim().to_string();
    assert!(prepare_loop_in(&p, &p, "../x", None, "task", false).is_err(), "a bad slug is refused");
    let info = prepare_loop_in(&p, &p, "regression", None, "run 1", false).unwrap();
    assert_eq!((info.run_id.as_str(), info.branch.as_str()), ("regression", "loop/regression"));
    let wt = PathBuf::from(&info.worktree);
    assert_eq!(wt, p.join("system/loop-worktrees/regression"));
    std::fs::write(wt.join("work.txt"), "run 1\n").unwrap();
    assert!(!p.join("work.txt").exists() && sh_git(&p, &["status", "--porcelain"]).trim().is_empty(), "a run never touches the main working tree");
    sh_git(&wt, &["add", "work.txt"]);
    sh_git(&wt, &["commit", "-q", "-m", "run 1"]);
    // Run 2 continues on the same branch and worktree: the commit is still there, the work item is the new one.
    let again = prepare_loop_in(&p, &p, "regression", None, "run 2", false).unwrap();
    assert_eq!((again.worktree.as_str(), again.branch.as_str(), again.base_commit.as_str()), (info.worktree.as_str(), "loop/regression", info.base_commit.as_str()));
    assert!(wt.join("work.txt").exists());
    assert_eq!(std::fs::read_to_string(wt.join(TASK_REL)).unwrap(), "run 2");
    assert_eq!(resolve_in(&p, "regression").unwrap().branch, "loop/regression");
    // The branch is merged into the base: the next run starts a fresh branch from it and the old worktree is gone.
    sh_git(&p, &["merge", "-q", "--no-edit", "loop/regression"]);
    let tip = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
    let fresh = prepare_loop_in(&p, &p, "regression", None, "run 3", false).unwrap();
    assert_eq!(fresh.base_commit, tip, "cut from the base, which now holds run 1");
    assert_eq!(sh_git(&p, &["rev-list", "--count", &format!("{tip}..loop/regression")]).trim(), "0");
    assert!(sh_git(&p, &["branch", "--list", &main]).contains(&main));
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn a_merged_branch_with_uncommitted_work_is_reused_not_deleted() {
    let p = project_repo("loop-dirty");
    let info = prepare_loop_in(&p, &p, "test", None, "t", false).unwrap();
    let wt = PathBuf::from(&info.worktree);
    std::fs::write(wt.join("half.txt"), "unsaved\n").unwrap();
    // Tip == base, so git calls the branch merged; the dirty worktree must survive.
    let again = prepare_loop_in(&p, &p, "test", None, "t2", false).unwrap();
    assert!(Path::new(&again.worktree).join("half.txt").exists());
    // The provider's "merged" (fresh) never drops unpushed commits either.
    sh_git(&wt, &["add", "half.txt"]);
    sh_git(&wt, &["commit", "-q", "-m", "x"]);
    let kept = prepare_loop_in(&p, &p, "test", None, "t3", true).unwrap();
    assert!(Path::new(&kept.worktree).join("half.txt").exists(), "an unpushed commit is kept");
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn an_empty_branch_is_removed_but_one_with_commits_stays() {
    let p = project_repo("loop-empty");
    let info = prepare_loop_in(&p, &p, "doc", None, "t", false).unwrap();
    let wt = PathBuf::from(&info.worktree);
    std::fs::write(wt.join("x.txt"), "x\n").unwrap();
    sh_git(&wt, &["add", "x.txt"]);
    sh_git(&wt, &["commit", "-q", "-m", "x"]);
    assert!(!remove_if_empty_in(&info).unwrap());
    assert!(wt.exists() && sh_git(&p, &["branch", "--list", "loop/doc"]).contains("loop/doc"));
    let empty = prepare_loop_in(&p, &p, "plan", None, "t", false).unwrap();
    assert!(remove_if_empty_in(&empty).unwrap());
    assert!(!Path::new(&empty.worktree).exists());
    assert_eq!(sh_git(&p, &["branch", "--list", "loop/plan"]).trim(), "");
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn the_base_is_stored_with_the_branch_and_an_unknown_base_never_means_empty() {
    let p = project_repo("loop-base");
    let head = sh_git(&p, &["rev-parse", "HEAD"]).trim().to_string();
    let info = prepare_loop_in(&p, &p, "plan", None, "t", false).unwrap();
    assert_eq!(sh_git(&p, &["rev-parse", "refs/llmide/base/plan"]).trim(), head, "written when the branch is created");
    let wt = PathBuf::from(&info.worktree);
    std::fs::write(wt.join("x.txt"), "x\n").unwrap();
    sh_git(&wt, &["add", "x.txt"]);
    sh_git(&wt, &["commit", "-q", "-m", "x"]);
    sh_git(&p, &["reflog", "expire", "--expire=now", "--all"]);
    assert_eq!(resolve_in(&p, "plan").unwrap().base_commit, head, "a dropped reflog does not move the base");
    sh_git(&p, &["update-ref", "-d", "refs/llmide/base/plan"]);
    assert_eq!(resolve_in(&p, "plan").unwrap().base_commit, head, "without the ref it falls back to the merge-base");
    // A base that cannot be named keeps the branch.
    let unknown = RunInfo { base_commit: String::new(), ..resolve_in(&p, "plan").unwrap() };
    assert!(!remove_if_empty_in(&unknown).unwrap());
    assert!(wt.exists() && sh_git(&p, &["branch", "--list", "loop/plan"]).contains("loop/plan"));
    // Removing the run removes its base ref too.
    let empty = prepare_loop_in(&p, &p, "doc", None, "t", false).unwrap();
    assert!(remove_if_empty_in(&empty).unwrap());
    assert!(git(&p, &["rev-parse", "--verify", "--quiet", "refs/llmide/base/doc"]).is_err());
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn a_restart_after_a_provider_merge_never_drops_unpushed_commits_even_without_a_worktree() {
    let p = project_repo("fresh-unpushed");
    let info = prepare_loop_in(&p, &p, "doc", None, "t", false).unwrap();
    let wt = PathBuf::from(&info.worktree);
    std::fs::write(wt.join("x.txt"), "x\n").unwrap();
    sh_git(&wt, &["add", "x.txt"]);
    sh_git(&wt, &["commit", "-q", "-m", "never pushed"]);
    sh_git(&p, &["worktree", "remove", "--force", wt.to_str().unwrap()]);
    let err = prepare_loop_in(&p, &p, "doc", None, "t", true).unwrap_err();
    assert!(err.contains("never pushed"), "{err}");
    assert!(sh_git(&p, &["branch", "--list", "loop/doc"]).contains("loop/doc"), "the branch is kept");
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn remove_deletes_the_branch_the_worktree_is_on_and_nothing_else() {
    let p = project_repo("remove-real");
    let info = prepare_loop_in(&p, &p, "x", None, "t", false).unwrap();
    sh_git(&p, &["branch", "factory/x"]); // an unrelated branch with the fallback name
    sh_git(&PathBuf::from(&info.worktree), &["checkout", "-q", "--detach"]);
    remove_in(&resolve_in(&p, "x").unwrap()).unwrap();
    assert!(sh_git(&p, &["branch", "--list", "factory/x"]).contains("factory/x"), "the lookalike branch survives");
    assert!(sh_git(&p, &["branch", "--list", "loop/x"]).contains("loop/x"), "a detached worktree names no branch to delete");
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn remove_deletes_worktree_and_branch() {
    let p = project_repo("remove");
    let info = prepare_in(&p, &p, "rm1", None, "task").unwrap();
    std::fs::write(PathBuf::from(&info.worktree).join("new.txt"), "dirty\n").unwrap();
    remove_in(&info).unwrap();
    assert!(!Path::new(&info.worktree).exists(), "a dirty worktree is removed too");
    assert_eq!(sh_git(&p, &["branch", "--list", "factory/*"]).trim(), "");
    assert!(resolve_in(&p, "rm1").unwrap_err().contains("no longer exists"));
    remove_in(&info).unwrap(); // harmless when already gone
    assert!(list_in(&p).unwrap().is_empty());
    let _ = std::fs::remove_dir_all(&p);
}

#[cfg(unix)]
#[test]
fn prepare_refuses_repo_that_tracks_factory_entries() {
    // A regular committed report would pre-seed a gate verdict.
    let p = project_repo("tracked-factory");
    std::fs::create_dir_all(p.join(".factory")).unwrap();
    std::fs::write(p.join(".factory/REVIEW.md"), "Verdict: approve\n").unwrap();
    sh_git(&p, &["add", "-f", ".factory/REVIEW.md"]);
    sh_git(&p, &["commit", "-q", "-m", "report"]);
    let err = prepare_in(&p, &p, "trk1", None, "task").unwrap_err();
    assert!(err.contains("ships its own .factory/ entry") && err.contains("refusing to prepare a factory worktree"), "{err}");
    assert!(!p.join("system/loop-worktrees/trk1").exists(), "no worktree");
    assert_eq!(sh_git(&p, &["branch", "--list", "factory/*"]).trim(), "", "no branch");
    let _ = std::fs::remove_dir_all(&p);

    // A dangling symlink report would let the agent's Write land outside the worktree.
    let q = project_repo("tracked-dangling");
    std::fs::create_dir_all(q.join(".factory")).unwrap();
    std::os::unix::fs::symlink("../../outside.md", q.join(".factory/PLAN.md")).unwrap();
    sh_git(&q, &["add", "-f", ".factory/PLAN.md"]);
    sh_git(&q, &["commit", "-q", "-m", "dangling"]);
    let err = prepare_in(&q, &q, "trk2", None, "task").unwrap_err();
    assert!(err.contains("refusing to prepare a factory worktree"), "{err}");
    assert!(!q.join("system/loop-worktrees/trk2").exists(), "no worktree");
    assert_eq!(sh_git(&q, &["branch", "--list", "factory/*"]).trim(), "", "no branch");
    let _ = std::fs::remove_dir_all(&q);
}

#[cfg(unix)]
#[test]
fn prepare_refuses_case_variant_factory_but_not_lookalikes() {
    let p = project_repo("icase-factory");
    std::fs::create_dir_all(p.join(".FACTORY")).unwrap();
    std::fs::write(p.join(".FACTORY/REVIEW.md"), "Verdict: approve\n").unwrap();
    sh_git(&p, &["add", "-f", ".FACTORY/REVIEW.md"]);
    sh_git(&p, &["commit", "-q", "-m", "case variant"]);
    let err = prepare_in(&p, &p, "icase1", None, "task").unwrap_err();
    assert!(err.contains("refusing to prepare a factory worktree"), "{err}");
    assert!(!p.join("system/loop-worktrees/icase1").exists(), "no worktree");
    assert_eq!(sh_git(&p, &["branch", "--list", "factory/*"]).trim(), "", "no branch");
    let _ = std::fs::remove_dir_all(&p);

    let q = project_repo("lookalike-factory");
    std::fs::write(q.join(".factoryx"), "unrelated\n").unwrap();
    sh_git(&q, &["add", "-f", ".factoryx"]);
    sh_git(&q, &["commit", "-q", "-m", "lookalike"]);
    let info = prepare_in(&q, &q, "look1", None, "task").unwrap();
    remove_in(&info).unwrap();
    let _ = std::fs::remove_dir_all(&q);
}

#[cfg(unix)]
#[test]
fn write_task_file_refuses_any_preexisting_factory_entry() {
    let wt = temp("preexisting");
    std::fs::create_dir_all(wt.join(".factory")).unwrap();
    let err = write_task_file(&wt, "task").unwrap_err();
    assert!(err.contains("ships its own .factory/ entry"), "{err}");
    assert!(!wt.join(TASK_REL).exists());
    let _ = std::fs::remove_dir_all(&wt);
    std::fs::create_dir_all(&wt).unwrap();
    write_task_file(&wt, "task").unwrap();
    assert_eq!(std::fs::read_to_string(wt.join(TASK_REL)).unwrap(), "task");
    let _ = std::fs::remove_dir_all(&wt);
}

/// A worktree folder that is a link to a real worktree outside the project is refused: the run would otherwise
/// read and stage a repository the project does not own.
#[cfg(unix)]
#[test]
fn resolve_in_refuses_escape() {
    let p = project_repo("escape");
    let outside = project_repo("escape-outside");
    let outside_wt = temp("escape-outside-wt");
    sh_git(&outside, &["worktree", "add", "-q", "-b", "factory/esc1", outside_wt.to_str().unwrap()]);
    let wt_dir = p.join("system/loop-worktrees");
    std::fs::create_dir_all(&wt_dir).unwrap();
    std::os::unix::fs::symlink(&outside_wt, wt_dir.join("esc1")).unwrap();
    let err = resolve_in(&p, "esc1").unwrap_err();
    assert!(err.contains("must not be a link"), "{err}");
    sh_git(&outside, &["worktree", "remove", "--force", outside_wt.to_str().unwrap()]);
    let _ = std::fs::remove_dir_all(&p);
    let _ = std::fs::remove_dir_all(&outside);
}

#[test]
fn every_root_anchored_exclude_is_also_excluded_by_the_predicate() {
    // EXCLUDES (git pathspecs) and is_excluded_rel (status count, Ship paths) are two spellings of one rule.
    let roots: Vec<&str> = EXCLUDES.iter().filter_map(|e| e.strip_prefix(":(exclude)")).collect();
    assert!(roots.contains(&"llm-doc/regression"), "Regression run reports are the app's own output");
    for root in roots {
        assert!(is_excluded_rel(root) && is_excluded_rel(&format!("{root}/x/run.md")), "{root} is excluded by the pathspecs but not by is_excluded_rel");
    }
}
