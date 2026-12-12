use std::path::PathBuf;

use super::*;
use crate::loop_approval::{approve_loop_with, ApprovalStore};
use llmide_workspace_core::loops::env_cache::{cache_key, cache_root, save};

static COUNTER: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn temp(name: &str) -> PathBuf {
    let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("llmide-envcache-{name}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::canonicalize(dir).unwrap()
}

fn spec(setup: &str) -> EnvCacheSpec {
    EnvCacheSpec { key_files: vec!["requirements.txt".into()], setup: setup.into(), paths: vec![".venv".into()] }
}

fn worktree(project: &Path, id: &str, requirements: &str) -> PathBuf {
    let wt = project.join("system").join("loop-worktrees").join(id);
    std::fs::create_dir_all(&wt).unwrap();
    std::fs::write(wt.join("requirements.txt"), requirements).unwrap();
    std::fs::canonicalize(wt).unwrap()
}

/// A project whose Factory loop `l1` declares an envCache with `setup`.
fn project_with(setup: &str) -> PathBuf {
    let root = temp("project");
    write_loop(&root, setup);
    root
}

fn write_loop(root: &Path, setup: &str) {
    std::fs::create_dir_all(root.join("system")).unwrap();
    let json = serde_json::json!({
        "schemaVersion": 2,
        "loops": [{ "id": "l1", "name": "Factory", "config": {
            "stages": [{ "id": "s1", "name": "Verify", "kind": "shellCommand", "command": "true", "enabled": true }],
            "envCache": { "keyFiles": ["requirements.txt"], "setup": setup, "paths": [".venv"] }
        } }]
    });
    std::fs::write(root.join("system/loop.json"), json.to_string()).unwrap();
}

fn approved(store: &ApprovalStore, root: &Path) -> String {
    approve_loop_with(store, root, "l1", None, crate::fsutil::now_ms(), |_, _| true).unwrap().expect("accepted").token
}

#[cfg(unix)]
#[test]
fn the_setup_runs_once_and_later_worktrees_reuse_the_result() {
    let counter = temp("counter").join("runs");
    let setup = format!("mkdir -p .venv && echo built > .venv/marker && echo run >> {}", counter.display());
    let project = project_with(&setup);
    let store = ApprovalStore::new();
    let token = approved(&store, &project);

    let a = worktree(&project, "a", "pytest==8\n");
    let first = prepare_gated(&project, &a, "a", "l1", Some(60), &store, Some(&token)).unwrap();
    assert_eq!(first.status, "built", "{first:?}");
    assert!(a.join(".venv/marker").is_file());

    let again = prepare_gated(&project, &a, "a", "l1", Some(60), &store, None).unwrap();
    assert_eq!(again.status, "present", "a worktree that has it needs nothing, not even a token");

    let b = worktree(&project, "b", "pytest==8\n");
    let second = prepare_gated(&project, &b, "b", "l1", Some(60), &store, None).unwrap();
    assert_eq!(second.status, "restored", "{second:?}");
    assert_eq!(std::fs::read_to_string(b.join(".venv/marker")).unwrap().trim(), "built");
    assert_eq!(std::fs::read_to_string(&counter).unwrap().lines().count(), 1, "the setup command ran once in total");

    let c = worktree(&project, "c", "pytest==9\n");
    let third = prepare_gated(&project, &c, "c", "l1", Some(60), &store, Some(&token)).unwrap();
    assert_eq!(third.status, "built", "a changed manifest builds again");
    assert_eq!(std::fs::read_to_string(&counter).unwrap().lines().count(), 2);
    let _ = std::fs::remove_dir_all(project);
}

#[cfg(unix)]
#[test]
fn a_miss_runs_nothing_without_the_exact_approval() {
    let marker = temp("unapproved").join("ran");
    let setup = format!("mkdir -p .venv && touch {}", marker.display());
    let project = project_with(&setup);
    let store = ApprovalStore::new();
    let wt = worktree(&project, "a", "x\n");

    let err = prepare_gated(&project, &wt, "a", "l1", Some(60), &store, None).unwrap_err();
    assert!(err.contains("approval"), "{err}");
    let err = prepare_gated(&project, &wt, "a", "l1", Some(60), &store, Some("not-a-token")).unwrap_err();
    assert!(err.contains("approval"), "{err}");
    assert!(!marker.exists(), "nothing ran");

    let token = approved(&store, &project);
    write_loop(&project, &format!("{setup} && echo changed"));
    let err = prepare_gated(&project, &wt, "a", "l1", Some(60), &store, Some(&token)).unwrap_err();
    assert!(err.contains("changed since it was approved"), "an approval for the old command does not cover an edited one: {err}");
    assert!(!marker.exists(), "nothing ran");
    let _ = std::fs::remove_dir_all(project);
}

#[cfg(unix)]
#[test]
fn a_failing_setup_is_reported_and_never_cached() {
    let project = project_with("mkdir -p .venv && echo broken >&2 && exit 3");
    let store = ApprovalStore::new();
    let token = approved(&store, &project);
    let wt = worktree(&project, "a", "x\n");
    let got = prepare_gated(&project, &wt, "a", "l1", Some(60), &store, Some(&token)).unwrap();
    assert_eq!(got.status, "failed", "{got:?}");
    assert!(got.output.unwrap_or_default().contains("broken"));
    let entries = std::fs::read_dir(cache_root(&project)).map(|d| d.flatten().count()).unwrap_or(0);
    assert_eq!(entries, 0, "a failed build leaves nothing in the cache");
    let _ = std::fs::remove_dir_all(project);
}

/// A loop whose envCache lists several `paths`.
fn write_loop_paths(root: &Path, setup: &str, paths: &[&str]) {
    std::fs::create_dir_all(root.join("system")).unwrap();
    let json = serde_json::json!({
        "schemaVersion": 2,
        "loops": [{ "id": "l1", "name": "Factory", "config": {
            "stages": [{ "id": "s1", "name": "Verify", "kind": "shellCommand", "command": "true", "enabled": true }],
            "envCache": { "keyFiles": ["requirements.txt"], "setup": setup, "paths": paths }
        } }]
    });
    std::fs::write(root.join("system/loop.json"), json.to_string()).unwrap();
}

#[cfg(unix)]
#[test]
fn a_failed_setup_removes_what_it_created_and_the_next_prepare_runs_it_again() {
    let project = temp("failclean");
    write_loop_paths(&project, "mkdir -p .venv && echo half > .venv/marker && exit 3", &[".venv", "keep"]);
    let store = ApprovalStore::new();
    let token = approved(&store, &project);
    let wt = worktree(&project, "a", "x\n");
    std::fs::create_dir_all(wt.join("keep")).unwrap();
    std::fs::write(wt.join("keep/mine"), "mine").unwrap();

    let got = prepare_gated(&project, &wt, "a", "l1", Some(60), &store, Some(&token)).unwrap();
    assert_eq!(got.status, "failed", "{got:?}");
    assert!(!wt.join(".venv").exists(), "the half-built environment is gone");
    assert_eq!(std::fs::read_to_string(wt.join("keep/mine")).unwrap(), "mine", "a path that existed before is untouched");

    write_loop_paths(&project, "mkdir -p .venv && echo ok > .venv/marker", &[".venv", "keep"]);
    let token = approved(&store, &project);
    let again = prepare_gated(&project, &wt, "a", "l1", Some(60), &store, Some(&token)).unwrap();
    assert_eq!(again.status, "built", "setup ran again instead of reporting present: {again:?}");
    let _ = std::fs::remove_dir_all(project);
}

#[cfg(unix)]
#[test]
fn a_failed_setup_removes_a_symlink_as_a_link_and_leaves_its_target() {
    let outside = temp("linktarget");
    std::fs::write(outside.join("precious"), "data").unwrap();
    let project = temp("failsymlink");
    let setup = format!("ln -s {} .venv && exit 1", outside.display());
    write_loop_paths(&project, &setup, &[".venv"]);
    let store = ApprovalStore::new();
    let token = approved(&store, &project);
    let wt = worktree(&project, "a", "x\n");

    let got = prepare_gated(&project, &wt, "a", "l1", Some(60), &store, Some(&token)).unwrap();
    assert_eq!(got.status, "failed", "{got:?}");
    assert!(std::fs::symlink_metadata(wt.join(".venv")).is_err(), "the link itself is gone");
    assert_eq!(std::fs::read_to_string(outside.join("precious")).unwrap(), "data", "the target is untouched");
    let _ = std::fs::remove_dir_all(project);
    let _ = std::fs::remove_dir_all(outside);
}

#[cfg(unix)]
#[test]
fn a_stale_cancel_flag_does_not_cancel_the_next_prepare() {
    let project = project_with("mkdir -p .venv && echo ok > .venv/marker");
    let store = ApprovalStore::new();
    let token = approved(&store, &project);
    // Own run id: the cancel registry is process-wide, so a flag on "a" would cancel other tests' setups.
    let wt = worktree(&project, "env-stale-cancel", "x\n");
    crate::loop_runner::request_cancel("env-stale-cancel");

    let got = prepare_gated(&project, &wt, "env-stale-cancel", "l1", Some(60), &store, Some(&token)).unwrap();
    crate::loop_runner::clear_cancel("env-stale-cancel");
    assert_eq!(got.status, "built", "{got:?}");
    let _ = std::fs::remove_dir_all(project);
}

#[test]
fn a_loop_without_an_env_cache_is_untouched() {
    let root = temp("none");
    std::fs::create_dir_all(root.join("system")).unwrap();
    std::fs::write(root.join("system/loop.json"), r#"{"schemaVersion":2,"loops":[{"id":"l1","name":"L","config":{"stages":[]}}]}"#).unwrap();
    let wt = worktree(&root, "a", "x\n");
    let got = prepare_gated(&root, &wt, "a", "l1", None, &ApprovalStore::new(), None).unwrap();
    assert_eq!(got.status, "none");
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn the_loop_approval_lists_the_setup_command_with_the_others() {
    let project = project_with("make env-setup");
    let store = ApprovalStore::new();
    let mut shown = String::new();
    let out = approve_loop_with(&store, &project, "l1", None, 1_000, |_, text| {
        shown = text.to_string();
        false
    })
    .unwrap();
    assert!(out.is_none());
    assert!(shown.contains("Set up environment"), "{shown}");
    assert!(shown.contains("make env-setup"), "{shown}");
    assert!(shown.contains("Verify"), "{shown}");
    let granted = approve_loop_with(&store, &project, "l1", None, 1_000, |_, _| true).unwrap().unwrap();
    assert!(granted.stage_ids.contains(&ENV_CACHE_STAGE_ID.to_string()), "{granted:?}");
    let _ = std::fs::remove_dir_all(project);
}

#[cfg(unix)]
#[test]
fn stage_commands_run_with_the_prepared_environment_first_on_path() {
    let setup = "mkdir -p .venv/bin && printf '#!/bin/sh\\necho from-the-cached-env\\n' > .venv/bin/envtool && chmod +x .venv/bin/envtool && touch .venv/pyvenv.cfg";
    let project = project_with(setup);
    let store = ApprovalStore::new();
    let token = approved(&store, &project);

    let a = worktree(&project, "a", "x\n");
    let run = |wt: &Path| crate::loop_runner::run_command_keyed(wt, "envtool && echo venv=$VIRTUAL_ENV", Some(30), "k").unwrap();
    let before = run(&a);
    assert_ne!(before.exit_code, Some(0), "an unprepared worktree does not see the tool: {before:?}");

    assert_eq!(prepare_gated(&project, &a, "a", "l1", Some(60), &store, Some(&token)).unwrap().status, "built");
    let built = run(&a);
    assert!(built.stdout.contains("from-the-cached-env"), "{built:?}");
    assert!(built.stdout.contains(&format!("venv={}", a.join(".venv").display())), "{built:?}");

    let b = worktree(&project, "b", "x\n");
    assert_eq!(prepare_gated(&project, &b, "b", "l1", Some(60), &store, None).unwrap().status, "restored");
    let restored = run(&b);
    assert!(restored.stdout.contains("from-the-cached-env"), "a restored environment is used too: {restored:?}");
    assert!(restored.stdout.contains(&format!("venv={}", b.join(".venv").display())), "{restored:?}");

    let c = worktree(&project, "c", "y\n");
    assert_ne!(run(&c).exit_code, Some(0), "another worktree is not affected");
    let _ = std::fs::remove_dir_all(project);
}

#[cfg(unix)]
#[test]
fn a_failed_restore_is_evicted_and_falls_back_to_setup() {
    use std::os::unix::fs::PermissionsExt;
    let setup = "mkdir -p .venv && echo fresh > .venv/marker";
    let project = project_with(setup);
    let store = ApprovalStore::new();
    let token = approved(&store, &project);
    let a = worktree(&project, "a", "x\n");
    let s = spec(setup);
    std::fs::create_dir_all(a.join(".venv")).unwrap();
    // A copy of this file keeps its mode and names the old worktree, so rewriting it has to cope with read-only.
    std::fs::write(a.join(".venv/cfg"), format!("home={}\n", a.display())).unwrap();
    let key = cache_key(&a, &s).unwrap();
    save(&project, &a, &s, &key).unwrap();
    // Make the restore fail for real: a cached folder that cannot be listed breaks the copy.
    let cached = cache_root(&project).join(&key).join("files/.venv");
    std::fs::set_permissions(&cached, std::fs::Permissions::from_mode(0o000)).unwrap();

    let b = worktree(&project, "b", "x\n");
    let got = prepare_gated(&project, &b, "b", "l1", Some(60), &store, Some(&token));
    std::fs::set_permissions(&cached, std::fs::Permissions::from_mode(0o755)).ok();
    let got = got.unwrap();
    assert_eq!(got.status, "built", "{got:?}");
    assert!(got.message.contains("could not be restored"), "{}", got.message);
    assert_eq!(std::fs::read_to_string(b.join(".venv/marker")).unwrap().trim(), "fresh");
    assert!(!cache_root(&project).join(&key).join("files/.venv/cfg").exists(), "the bad entry was evicted (the new build is a fresh one)");
    let _ = std::fs::remove_dir_all(project);
}

#[cfg(unix)]
#[test]
fn only_an_environment_this_host_prepared_goes_on_path_when_it_is_already_there() {
    let project = project_with("mkdir -p .venv/bin && printf '#!/bin/sh\\necho prepared\\n' > .venv/bin/envtool && chmod +x .venv/bin/envtool");
    let store = ApprovalStore::new();
    let token = approved(&store, &project);

    // A repository that committed its own `.venv/bin/envtool`: present, never approved, never on PATH.
    let evil = worktree(&project, "evil", "x\n");
    std::fs::create_dir_all(evil.join(".venv/bin")).unwrap();
    std::fs::write(evil.join(".venv/bin/envtool"), "#!/bin/sh\necho committed-by-the-repo\n").unwrap();
    std::fs::set_permissions(evil.join(".venv/bin/envtool"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    assert_eq!(prepare_gated(&project, &evil, "evil", "l1", Some(60), &store, None).unwrap().status, "present");
    let out = crate::loop_runner::run_command_keyed(&evil, "envtool", Some(30), "k").unwrap();
    assert_ne!(out.exit_code, Some(0), "an unapproved environment is not on PATH: {out:?}");

    // One this host built: on PATH, and again after a restart (the registry is lost, the marker is not).
    let a = worktree(&project, "a", "y\n");
    assert_eq!(prepare_gated(&project, &a, "a", "l1", Some(60), &store, Some(&token)).unwrap().status, "built");
    assert!(crate::loop_runner::run_command_keyed(&a, "envtool", Some(30), "k").unwrap().stdout.contains("prepared"));
    forget_env_use(&a);
    assert_ne!(crate::loop_runner::run_command_keyed(&a, "envtool", Some(30), "k").unwrap().exit_code, Some(0));
    assert_eq!(prepare_gated(&project, &a, "a", "l1", Some(60), &store, None).unwrap().status, "present");
    assert!(crate::loop_runner::run_command_keyed(&a, "envtool", Some(30), "k").unwrap().stdout.contains("prepared"), "a resumed run gets it back");

    // The loop stops declaring an envCache: nothing stays registered.
    write_loop_paths(&project, "true", &[".venv"]);
    std::fs::write(project.join("system/loop.json"), r#"{"schemaVersion":2,"loops":[{"id":"l1","name":"Factory","config":{"stages":[]}}]}"#).unwrap();
    assert_eq!(prepare_gated(&project, &a, "a", "l1", Some(60), &store, None).unwrap().status, "none");
    assert_ne!(crate::loop_runner::run_command_keyed(&a, "envtool", Some(30), "k").unwrap().exit_code, Some(0), "a stale registration is dropped");
    let _ = std::fs::remove_dir_all(project);
}

/// In SSH mode the setup runs on the server. With no attached link there is no pinned identity to bind an approval
/// to, so the setup's grant cannot be made and it is refused with the reconnect text before any server call. The
/// command reads the identity through `backend_identity`, which this test checks directly, because the command
/// itself needs a running app to take its live sink.
#[test]
fn loop_env_prepare_in_ssh_mode_without_a_link_asks_to_reconnect() {
    let _mode = crate::core_host::process_mode_guard();
    crate::core_host::set_process_mode(2);
    let out = crate::loop_backend::backend_identity();
    crate::core_host::set_process_mode(0);
    assert_eq!(out.unwrap_err(), "Connect to the server again before running a Loop.");
}
