use super::*;
use crate::loops::worktree_test_support::project_repo;
use crate::loops::spec::command_hash;
use std::sync::atomic::AtomicBool;

/// A project with one loop whose one stage writes `marker`. Returns the project root.
fn project_with_stage(name: &str, command: &str) -> std::path::PathBuf {
    let root = project_repo(name);
    std::fs::create_dir_all(root.join("system")).unwrap();
    let loop_json = serde_json::json!({
        "loops": [{
            "id": "l1",
            "name": "Loop",
            "config": { "stages": [{ "id": "s1", "name": "Stage", "kind": "shellCommand", "enabled": true, "command": command }] }
        }]
    });
    std::fs::write(root.join("system").join("loop.json"), loop_json.to_string()).unwrap();
    root
}

fn stage_req(hash: &str) -> JobReq {
    JobReq {
        fix: false,
        graph: None,
        kind: JobKind::Stage,
        stage_id: "s1".into(),
        loop_id: "l1".into(),
        rel: String::new(),
        run_id: None,
        expected_hash: Some(hash.into()),
        timeout_secs: Some(30),
    }
}

#[test]
fn stale_hash_refused() {
    let root = project_with_stage("jobs-stale", "printf a > marker.txt");
    let approved = command_hash("printf a > marker.txt");
    // The command is edited after the approval: the approved hash no longer matches what the file says now.
    let rewritten = serde_json::json!({
        "loops": [{ "id": "l1", "config": { "stages": [{ "id": "s1", "kind": "shellCommand", "enabled": true, "command": "printf b > marker.txt" }] } }]
    });
    std::fs::write(root.join("system").join("loop.json"), rewritten.to_string()).unwrap();
    let cancel = AtomicBool::new(false);
    let refused = run_job(&root, &stage_req(&approved), &ShellEnv::LoginShell, None, &cancel).unwrap_err();
    assert_eq!(refused.code, APPROVAL_STALE);
    assert_eq!(refused.message, APPROVAL_STALE_MESSAGE);
    assert!(!root.join("marker.txt").exists(), "a refused command must not run");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn job_key_separates_runs_and_kinds() {
    let mut req = stage_req("h");
    assert_eq!(job_key(&req), ":s1");
    req.run_id = Some("r1".into());
    assert_eq!(job_key(&req), "r1:s1");
    req.kind = JobKind::Env;
    assert_eq!(job_key(&req), "r1:env");
    req.kind = JobKind::Fault;
    req.rel = "system/faults/a.md".into();
    assert_eq!(job_key(&req), "r1:fault:system/faults/a.md");
}


#[test]
fn stage_runs_when_the_hash_matches() {
    let root = project_with_stage("jobs-ok", "printf ok > marker.txt");
    let cancel = AtomicBool::new(false);
    let run = run_job(&root, &stage_req(&command_hash("printf ok > marker.txt")), &ShellEnv::LoginShell, None, &cancel).unwrap();
    assert_eq!(run["exitCode"], 0);
    assert_eq!(std::fs::read_to_string(root.join("marker.txt")).unwrap(), "ok");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn stage_in_a_run_runs_in_the_worktree_not_the_project() {
    use crate::loops::worktree::prepare_in;
    use crate::loops::worktree_test_support::no_forget;
    let root = project_with_stage("jobs-wt", "printf wt > marker.txt");
    let info = prepare_in(&root, &root, "jr1", None, "task", &no_forget).unwrap();
    let mut req = stage_req(&command_hash("printf wt > marker.txt"));
    req.run_id = Some("jr1".into());
    let cancel = AtomicBool::new(false);
    run_job(&root, &req, &ShellEnv::LoginShell, None, &cancel).unwrap();
    assert!(std::path::Path::new(&info.worktree).join("marker.txt").exists());
    assert!(!root.join("marker.txt").exists(), "the project's own tree stays untouched");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn fault_verify_in_a_run_runs_in_the_worktree_and_reads_the_project_fault() {
    use crate::loops::worktree::prepare_in;
    use crate::loops::worktree_test_support::no_forget;
    let root = project_repo("jobs-fault-wt");
    let faults = root.join("system").join("faults");
    std::fs::create_dir_all(&faults).unwrap();
    std::fs::write(faults.join("f1.md"), "---\nverify: printf wt > marker.txt\n---\nbody\n").unwrap();
    let info = prepare_in(&root, &root, "jf2", None, "task", &no_forget).unwrap();
    let req = JobReq {
        fix: false,
        graph: None,
        kind: JobKind::Fault,
        stage_id: String::new(),
        loop_id: String::new(),
        rel: "system/faults/f1.md".into(),
        run_id: Some("jf2".into()),
        expected_hash: Some(command_hash("printf wt > marker.txt")),
        timeout_secs: Some(30),
    };
    let cancel = AtomicBool::new(false);
    let run = run_job(&root, &req, &ShellEnv::LoginShell, None, &cancel).unwrap();
    assert_eq!(run["exitCode"], 0);
    assert!(std::path::Path::new(&info.worktree).join("marker.txt").exists(), "the verify runs in the run's worktree");
    assert!(!root.join("marker.txt").exists(), "the project's own tree stays untouched");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn regression_stage_is_refused_in_a_worktree() {
    let root = project_repo("jobs-regr");
    std::fs::create_dir_all(root.join("system")).unwrap();
    let loop_json = serde_json::json!({ "loops": [{ "id": "l1", "config": { "stages": [
        { "id": "s1", "kind": "regressionSweep", "enabled": true, "command": "" }] } }] });
    std::fs::write(root.join("system").join("loop.json"), loop_json.to_string()).unwrap();
    let mut req = stage_req(&command_hash(""));
    req.run_id = Some("nope".into());
    let cancel = AtomicBool::new(false);
    let refused = run_job(&root, &req, &ShellEnv::LoginShell, None, &cancel).unwrap_err();
    assert_eq!(refused.code, "loop_failed");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn fault_verify_refuses_a_changed_command() {
    let root = project_repo("jobs-fault");
    let faults = root.join("system").join("faults");
    std::fs::create_dir_all(&faults).unwrap();
    std::fs::write(faults.join("f1.md"), "---\nverify: printf new > marker.txt\n---\nbody\n").unwrap();
    let req = JobReq {
        fix: false,
        graph: None,
        kind: JobKind::Fault,
        stage_id: String::new(),
        loop_id: String::new(),
        rel: "system/faults/f1.md".into(),
        run_id: None,
        expected_hash: Some(command_hash("printf old > marker.txt")),
        timeout_secs: Some(30),
    };
    let cancel = AtomicBool::new(false);
    let refused = run_job(&root, &req, &ShellEnv::LoginShell, None, &cancel).unwrap_err();
    assert_eq!(refused.code, APPROVAL_STALE);
    assert!(!root.join("marker.txt").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn env_setup_refuses_a_changed_command_on_a_miss() {
    use crate::loops::worktree::prepare_in;
    use crate::loops::worktree_test_support::no_forget;
    let root = project_repo("jobs-env");
    std::fs::write(root.join("lock.txt"), "v1\n").unwrap();
    std::fs::create_dir_all(root.join("system")).unwrap();
    let loop_json = serde_json::json!({ "loops": [{ "id": "l1", "config": { "envCache": {
        "keyFiles": ["lock.txt"], "setup": "printf x > made.txt", "paths": ["made.txt"] } } }] });
    std::fs::write(root.join("system").join("loop.json"), loop_json.to_string()).unwrap();
    let info = prepare_in(&root, &root, "je1", None, "task", &no_forget).unwrap();
    let req = JobReq {
        fix: false,
        graph: None,
        kind: JobKind::Env,
        stage_id: String::new(),
        loop_id: "l1".into(),
        rel: String::new(),
        run_id: Some("je1".into()),
        expected_hash: Some(command_hash("printf old > made.txt")),
        timeout_secs: Some(30),
    };
    let cancel = AtomicBool::new(false);
    let refused = run_job(&root, &req, &ShellEnv::LoginShell, None, &cancel).unwrap_err();
    assert_eq!(refused.code, APPROVAL_STALE);
    assert!(!std::path::Path::new(&info.worktree).join("made.txt").exists(), "a refused setup must not run");
    let _ = std::fs::remove_dir_all(&root);
}

/// A Regression stage with no run needs no approval: the sweep is deterministic, so the helper runs it with no hash.
#[test]
fn regression_stage_runs_without_a_hash_outside_a_worktree() {
    let root = project_repo("jobs-regr-ok");
    std::fs::create_dir_all(root.join("system")).unwrap();
    let loop_json = serde_json::json!({ "loops": [{ "id": "l1", "config": { "stages": [
        { "id": "r1", "kind": "regressionSweep", "enabled": true, "command": "" }] } }] });
    std::fs::write(root.join("system").join("loop.json"), loop_json.to_string()).unwrap();
    let req = JobReq {
        fix: false,
        graph: None,
        kind: JobKind::Stage,
        stage_id: "r1".into(),
        loop_id: "l1".into(),
        rel: String::new(),
        run_id: None,
        expected_hash: None,
        timeout_secs: Some(30),
    };
    let cancel = AtomicBool::new(false);
    let run = run_job(&root, &req, &ShellEnv::LoginShell, None, &cancel).expect("the sweep runs without approval");
    assert_eq!(run["exitCode"], serde_json::json!(0));
    let _ = std::fs::remove_dir_all(&root);
}

/// A setup command needs its hash only on a cache miss. The first run approves the command and builds the cache;
/// the second run, in a new worktree with no hash, restores it and never runs the setup.
#[test]
fn env_setup_runs_without_a_hash_on_a_cache_hit_only() {
    use crate::loops::worktree::prepare_in;
    use crate::loops::worktree_test_support::no_forget;
    let root = project_repo("jobs-env-hit");
    std::fs::write(root.join("lock.txt"), "v1\n").unwrap();
    std::fs::create_dir_all(root.join("system")).unwrap();
    let setup = "printf x > made.txt";
    let loop_json = serde_json::json!({ "loops": [{ "id": "l1", "config": { "envCache": {
        "keyFiles": ["lock.txt"], "setup": setup, "paths": ["made.txt"] } } }] });
    std::fs::write(root.join("system").join("loop.json"), loop_json.to_string()).unwrap();
    let cancel = AtomicBool::new(false);
    let first = prepare_in(&root, &root, "eh1", None, "task", &no_forget).unwrap();
    let approved = JobReq {
        fix: false,
        graph: None,
        kind: JobKind::Env,
        stage_id: String::new(),
        loop_id: "l1".into(),
        rel: String::new(),
        run_id: Some("eh1".into()),
        expected_hash: Some(command_hash(setup)),
        timeout_secs: Some(30),
    };
    let built = run_job(&root, &approved, &ShellEnv::LoginShell, None, &cancel).expect("the approved miss builds");
    assert_eq!(built["status"], serde_json::json!("built"));
    assert!(std::path::Path::new(&first.worktree).join("made.txt").exists());

    let second = prepare_in(&root, &root, "eh2", None, "task", &no_forget).unwrap();
    let hit = JobReq {
        fix: false,
        graph: None,
        run_id: Some("eh2".into()),
        expected_hash: None,
        ..approved.clone()
    };
    let restored = run_job(&root, &hit, &ShellEnv::LoginShell, None, &cancel).expect("a hit needs no hash");
    assert_eq!(restored["status"], serde_json::json!("restored"));
    assert!(std::path::Path::new(&second.worktree).join("made.txt").exists());
    let _ = std::fs::remove_dir_all(&root);
}

/// The same new worktree with no hash on a miss is refused: nothing runs without the approved hash.
#[test]
fn env_setup_without_a_hash_on_a_miss_is_refused() {
    use crate::loops::worktree::prepare_in;
    use crate::loops::worktree_test_support::no_forget;
    let root = project_repo("jobs-env-nohash");
    std::fs::write(root.join("lock.txt"), "v1\n").unwrap();
    std::fs::create_dir_all(root.join("system")).unwrap();
    let loop_json = serde_json::json!({ "loops": [{ "id": "l1", "config": { "envCache": {
        "keyFiles": ["lock.txt"], "setup": "printf x > made.txt", "paths": ["made.txt"] } } }] });
    std::fs::write(root.join("system").join("loop.json"), loop_json.to_string()).unwrap();
    let info = prepare_in(&root, &root, "en1", None, "task", &no_forget).unwrap();
    let req = JobReq {
        fix: false,
        graph: None,
        kind: JobKind::Env,
        stage_id: String::new(),
        loop_id: "l1".into(),
        rel: String::new(),
        run_id: Some("en1".into()),
        expected_hash: None,
        timeout_secs: Some(30),
    };
    let cancel = AtomicBool::new(false);
    let refused = run_job(&root, &req, &ShellEnv::LoginShell, None, &cancel).unwrap_err();
    assert_eq!(refused.code, APPROVAL_STALE);
    assert!(!std::path::Path::new(&info.worktree).join("made.txt").exists());
    let _ = std::fs::remove_dir_all(&root);
}

/// The default limit is decided per kind, in one place: env setup is 30 minutes, a stage or fault command 10.
#[test]
fn job_timeout_defaults_per_kind() {
    assert_eq!(job_timeout_secs(JobKind::Env, None), 1800);
    assert_eq!(job_timeout_secs(JobKind::Stage, None), 600);
    assert_eq!(job_timeout_secs(JobKind::Fault, None), 600);
    assert_eq!(job_timeout_secs(JobKind::Env, Some(60)), 60, "a named limit wins");
    assert_eq!(job_timeout_secs(JobKind::Stage, Some(0)), 1, "clamped to at least a second");
}

/// A fake `ruff` on a private PATH: it records its arguments in `args.txt` beside itself and exits 1 (findings left).
/// Unix only (a `#!/bin/sh` script with an execute bit), like the tests that use it.
#[cfg(unix)]
fn fake_ruff(name: &str) -> (std::path::PathBuf, ShellEnv) {
    use std::os::unix::fs::PermissionsExt;
    let bin = std::env::temp_dir().join(format!("llmide-fake-bin-{name}"));
    let _ = std::fs::remove_dir_all(&bin);
    std::fs::create_dir_all(&bin).unwrap();
    let script = bin.join("ruff");
    std::fs::write(&script, format!("#!/bin/sh\necho \"$@\" > '{}'\nexit 1\n", bin.join("args.txt").display())).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = format!("{}:/usr/bin:/bin", bin.display());
    (bin, ShellEnv::Captured { path, vars: vec![] })
}

#[cfg(unix)]
#[test]
fn stage_job_with_fix_runs_the_derived_fixer_under_the_original_approval() {
    use crate::loops::worktree::prepare_in;
    use crate::loops::worktree_test_support::no_forget;
    let root = project_with_stage("jobs-fix", "ruff check .");
    prepare_in(&root, &root, "jf1", None, "task", &no_forget).unwrap();
    let (bin, env) = fake_ruff("fix");
    let approved = command_hash("ruff check .");
    let cancel = AtomicBool::new(false);
    let mut req = stage_req(&approved);
    req.fix = true;
    req.run_id = Some("jf1".into());
    run_job(&root, &req, &env, None, &cancel).expect("the fix runs under the approval of the lint command");
    assert_eq!(std::fs::read_to_string(bin.join("args.txt")).unwrap().trim(), "check --fix .", "the fixer runs, not the lint");
    let _ = std::fs::remove_dir_all(&bin);
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn stage_job_without_fix_runs_the_approved_lint_unchanged_and_a_stale_hash_still_refuses_a_fix() {
    use crate::loops::worktree::prepare_in;
    use crate::loops::worktree_test_support::no_forget;
    let root = project_with_stage("jobs-plain", "ruff check .");
    prepare_in(&root, &root, "jp1", None, "task", &no_forget).unwrap();
    let (bin, env) = fake_ruff("plain");
    let cancel = AtomicBool::new(false);
    let mut plain = stage_req(&command_hash("ruff check ."));
    plain.run_id = Some("jp1".into());
    run_job(&root, &plain, &env, None, &cancel).unwrap();
    assert_eq!(std::fs::read_to_string(bin.join("args.txt")).unwrap().trim(), "check .");
    let mut stale = stage_req(&command_hash("ruff check src"));
    stale.fix = true;
    stale.run_id = Some("jp1".into());
    let refused = run_job(&root, &stale, &env, None, &cancel).unwrap_err();
    assert_eq!(refused.code, APPROVAL_STALE, "the fix is checked against the approved command too");
    let _ = std::fs::remove_dir_all(&bin);
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn a_lint_fix_is_refused_without_a_run_worktree() {
    let root = project_with_stage("jobs-fix-main", "ruff check .");
    let (bin, env) = fake_ruff("fix-main");
    let cancel = AtomicBool::new(false);
    let mut req = stage_req(&command_hash("ruff check ."));
    req.fix = true;
    req.run_id = None;
    let refused = run_job(&root, &req, &env, None, &cancel).unwrap_err();
    assert!(refused.message.contains("runs only in a Factory run's worktree"), "{}", refused.message);
    assert!(!bin.join("args.txt").exists(), "the fixer never ran in the main work root");
    let _ = std::fs::remove_dir_all(&bin);
    let _ = std::fs::remove_dir_all(&root);
}
