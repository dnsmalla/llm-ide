use super::*;
use serde_json::json;

#[test]
fn unknown_loop_command_unsupported() {
    let dir = std::env::temp_dir();
    assert!(!is_loop_command("loop_no_such"));
    assert_eq!(run(&dir, "loop_no_such", &json!({})).unwrap_err().code, "unsupported");
}

/// A project repo with one Factory run prepared in it. Returns the project root and the run id.
fn project_with_run(name: &str, run_id: &str) -> (std::path::PathBuf, String) {
    use crate::loops::worktree::prepare_in;
    use crate::loops::worktree_test_support::{no_forget, project_repo};
    let root = project_repo(name);
    prepare_in(&root, &root, run_id, None, "task", &no_forget).unwrap();
    (root, run_id.to_string())
}

#[test]
fn table_args_match_host() {
    use crate::loops::worktree::{list_in, resolve_in};
    use crate::loops::worktree_git::{changed_since_base_in, repo_branch_in, status_in};
    use crate::loops::spec::work_root;
    let (root, run) = project_with_run("table-args", "tbl1");
    let info = resolve_in(&root, &run).unwrap();
    // The argument objects are the ones the host's Tauri wrappers receive (camelCase, as Tauri maps them).
    let status = run_cmd(&root, "loop_worktree_status", &json!({"runId": run}));
    assert_eq!(status, serde_json::to_value(status_in(&info).unwrap()).unwrap());
    let since = run_cmd(&root, "loop_changed_paths", &json!({"runId": run, "expectedRoot": null, "sinceBase": true}));
    assert_eq!(since, serde_json::to_value(changed_since_base_in(&info).unwrap()).unwrap());
    let branch = run_cmd(&root, "loop_repo_branch", &json!({"runId": run}));
    assert_eq!(branch, serde_json::to_value(repo_branch_in(&info)).unwrap());
    let listed = run_cmd(&root, "loop_worktree_list", &json!({}));
    assert_eq!(listed, serde_json::to_value(list_in(&root).unwrap()).unwrap());
    let work = run_cmd(&root, "loop_work_root", &json!({}));
    assert_eq!(work, Value::String(work_root(&root).to_string_lossy().into_owned()));
    let _ = std::fs::remove_dir_all(&root);
}

fn run_cmd(root: &std::path::Path, cmd: &str, args: &Value) -> Value {
    run(root, cmd, args).unwrap_or_else(|e| panic!("{cmd}: {} {}", e.code, e.message))
}

#[test]
fn every_short_command_is_routed_and_others_are_not() {
    for cmd in LOOP_COMMANDS {
        assert!(is_loop_command(cmd), "{cmd}");
    }
    assert!(!is_loop_command("fs_list_dir"));
    assert!(!is_loop_command("loop_run_stage"), "long jobs are not in the table");
}

#[test]
fn a_run_less_call_refuses_a_changed_project_root() {
    let root = crate::loops::worktree_test_support::project_repo("table-expected");
    let err = run(&root, "loop_changed_paths", &json!({"runId": null, "expectedRoot": "/somewhere/else", "sinceBase": false})).unwrap_err();
    assert_eq!(err.code, "loop_failed");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn loop_spec_stage_reply_names_the_loop_and_stage() {
    let root = crate::loops::worktree_test_support::project_repo("table-spec");
    std::fs::create_dir_all(root.join("system")).unwrap();
    std::fs::write(root.join("lock.txt"), "v1\n").unwrap();
    let loop_json = json!({
        "loops": [{ "id": "l1", "name": "Build loop", "config": { "stages": [
            { "id": "s1", "name": "Test", "kind": "shellCommand", "enabled": true, "command": "make test" }
        ] } }]
    });
    std::fs::write(root.join("system").join("loop.json"), loop_json.to_string()).unwrap();
    let reply = run_cmd(&root, "loop_spec", &json!({"kind": "stage", "stageId": "s1", "loopId": "l1", "runId": null}));
    assert_eq!(reply["command"], json!("make test"));
    assert_eq!(reply["hash"], json!(command_hash("make test")));
    assert_eq!(reply["loopId"], json!("l1"));
    assert_eq!(reply["loopName"], json!("Build loop"));
    assert_eq!(reply["stageName"], json!("Test"));
    let _ = std::fs::remove_dir_all(&root);
}

/// `loop_spec` kind `loop` is the approval's item list: the enabled shell stages, the environment setup under its
/// reserved id, and no faults when the loop has no Regression stage.
#[test]
fn loop_spec_loop_kind_lists_the_approval_items() {
    let root = crate::loops::worktree_test_support::project_repo("table-items");
    std::fs::create_dir_all(root.join("system")).unwrap();
    let loop_json = json!({
        "loops": [{ "id": "l1", "name": "Build loop", "config": {
            "stages": [
                { "id": "s1", "name": "Test", "kind": "shellCommand", "enabled": true, "command": "make test" },
                { "id": "s2", "name": "Off", "kind": "shellCommand", "enabled": false, "command": "make off" }
            ],
            "envCache": { "keyFiles": ["lock.txt"], "setup": "npm ci", "paths": ["node_modules"] }
        } }]
    });
    std::fs::write(root.join("system").join("loop.json"), loop_json.to_string()).unwrap();
    let items = run_cmd(&root, "loop_spec", &json!({"kind": "loop", "loopId": "l1"}));
    assert_eq!(items["loopName"], json!("Build loop"));
    let stages = items["stages"].as_array().unwrap();
    assert_eq!(stages.len(), 2, "the disabled stage is not approved");
    assert_eq!(stages[0]["stage_id"], json!("s1"));
    assert_eq!(stages[0]["command"], json!("make test"));
    assert_eq!(stages[1]["stage_id"], json!(crate::loops::env_cache::ENV_CACHE_STAGE_ID));
    assert_eq!(stages[1]["command"], json!("npm ci"));
    assert_eq!(items["faults"], json!([]));
    let parsed: LoopItems = serde_json::from_value(items).unwrap();
    assert_eq!(parsed.stages.len(), 2);
    let _ = std::fs::remove_dir_all(&root);
}

/// `prepare_run` refuses a folder with no `.git` of its own: a run is cut only in a real repository.
#[test]
fn prepare_run_refuses_a_folder_that_is_not_a_git_repository() {
    use crate::loops::worktree_test_support::{no_forget, project_repo};
    let project = project_repo("prepare-run-refuse");
    std::fs::create_dir_all(project.join("plain")).unwrap();
    let err = prepare_run(&project, "plain", "r-plain", None, "task", None, false, &no_forget).unwrap_err();
    assert_eq!(err.code, "loop_failed");
    assert_eq!(err.message, "that folder is not a git repository");
    let _ = std::fs::remove_dir_all(&project);
}

/// `prepare_run` cuts a run's worktree in a normal git project and returns the run it made.
#[test]
fn prepare_run_cuts_a_run_in_a_git_project() {
    use crate::loops::worktree_test_support::{no_forget, project_repo};
    let project = project_repo("prepare-run-cut");
    let info = prepare_run(&project, "", "r-cut", None, "task", None, false, &no_forget).unwrap();
    assert_eq!(info.run_id, "r-cut");
    assert!(std::path::Path::new(&info.worktree).exists(), "the worktree folder exists");
    let _ = std::fs::remove_dir_all(&project);
}
