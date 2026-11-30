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
fn commands_run_routes_loop_commands_to_the_table() {
    use crate::commands;
    use crate::trash::OsTrash;
    let root = crate::loops::worktree_test_support::project_repo("table-route");
    let no = |_: &crate::scm::ConfirmSpec, _: &str| false;
    let via_commands = commands::run(&root, "loop_work_root", &json!({}), &no, &OsTrash).unwrap();
    assert_eq!(via_commands, run(&root, "loop_work_root", &json!({})).unwrap());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn loop_spec_stage_reply_names_the_loop_and_stage() {
    let root = crate::loops::worktree_test_support::project_repo("table-spec");
    std::fs::create_dir_all(root.join("system")).unwrap();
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
