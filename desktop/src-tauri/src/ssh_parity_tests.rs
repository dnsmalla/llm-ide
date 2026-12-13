use std::fs;
use std::path::Path;

use crate::ssh_parity::{MAC_ONLY, SHARED, SSH_NOT_YET};

/// Reads the `COMMANDS` names out of build.rs, the single source of truth for
/// the command list (it is the AppManifest that Tauri checks against).
fn commands() -> Vec<String> {
    let build = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("build.rs"))
        .expect("build.rs is readable");
    let start = build.find("const COMMANDS").expect("COMMANDS array exists");
    let body = &build[start..];
    let body = &body[..body.find("];").expect("COMMANDS array closes")];
    body.split('"')
        .skip(1)
        .step_by(2)
        .map(str::to_string)
        .collect()
}

/// Returns each `*.rs` file directly under `src/`, the layout the refusal scan relies on.
fn source_files() -> Vec<String> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    fs::read_dir(dir)
        .expect("src is readable")
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|path| path.extension().is_some_and(|ext| ext == "rs"))
        .map(|path| fs::read_to_string(path).expect("source is readable"))
        .collect()
}

/// Returns every body of `fn <name>(` in `source`. A body runs until the next
/// column-0 item, which is good enough for this crate's rustfmt layout.
fn fn_bodies<'a>(source: &'a str, name: &str) -> Vec<&'a str> {
    let needle = format!("fn {name}(");
    source
        .match_indices(&needle)
        .map(|(start, _)| {
            let rest = &source[start..];
            let mut end = rest.len();
            let mut offset = 0;
            for (index, line) in rest.split_inclusive('\n').enumerate() {
                if index > 0 && is_top_item(line) {
                    end = offset;
                    break;
                }
                offset += line.len();
            }
            &rest[..end]
        })
        .collect()
}

fn is_top_item(line: &str) -> bool {
    ["fn ", "pub ", "async ", "#[", "impl ", "struct ", "enum ", "const ", "static "]
        .iter()
        .any(|prefix| line.starts_with(prefix))
}

#[test]
fn every_command_is_classified_once() {
    let commands = commands();
    assert!(!commands.is_empty(), "COMMANDS parsed empty");

    let shared: Vec<&str> = SHARED.to_vec();
    let mac_only: Vec<&str> = MAC_ONLY.iter().map(|(name, _)| *name).collect();
    let not_yet: Vec<&str> = SSH_NOT_YET.to_vec();

    for name in &commands {
        let hits = [&shared, &mac_only, &not_yet]
            .iter()
            .map(|list| list.iter().filter(|n| **n == name.as_str()).count())
            .sum::<usize>();
        assert_eq!(hits, 1, "`{name}` must be in exactly one parity list, found {hits}");
    }

    let known: Vec<&str> = commands.iter().map(String::as_str).collect();
    for name in shared.iter().chain(&mac_only).chain(&not_yet) {
        assert!(known.contains(name), "`{name}` is listed but is not in COMMANDS");
    }
}

#[test]
fn refusals_match_not_yet() {
    let commands = commands();
    let sources = source_files();
    let mut refused: Vec<String> = Vec::new();
    for name in &commands {
        let refuses = sources
            .iter()
            .flat_map(|source| fn_bodies(source, name))
            .any(|body| body.contains("refuse_in_ssh_mode"));
        if refuses {
            refused.push(name.clone());
        }
    }
    assert!(!refused.is_empty(), "expected some commands to refuse in SSH mode");

    // A refused command is not shared. It is either still SSH_NOT_YET, or Mac-only by
    // design (the approval store and native dialog live on this Mac), which also refuses.
    let mac_only: Vec<&str> = MAC_ONLY.iter().map(|(name, _)| *name).collect();
    for name in &refused {
        let is_not_shared = SSH_NOT_YET.contains(&name.as_str()) || mac_only.contains(&name.as_str());
        assert!(is_not_shared, "`{name}` refuses in SSH mode but is SHARED or unclassified");
    }
}

/// Commands that act on this computer's folders and apps. The UI never calls them in hub mode, and the host refuses
/// hub mode too (`require_local_mode`, like the file commands), not only SSH mode.
#[test]
fn local_project_and_reveal_commands_refuse_hub_mode_too() {
    let sources = source_files();
    for name in ["project_open", "project_open_recent", "project_create", "reveal_in_os"] {
        // The async fn is the Tauri command; a same-named helper elsewhere (workspace_backend) is not checked here.
        let command = format!("async fn {name}(");
        let bodies: Vec<&str> = sources.iter().filter(|source| source.contains(&command)).flat_map(|source| fn_bodies(source, name)).collect();
        assert!(!bodies.is_empty(), "`{name}` is not in src/");
        for body in bodies {
            assert!(body.contains("core_host::require_local_mode()"), "`{name}` must refuse hub mode too");
            assert!(!body.contains("refuse_in_ssh_mode"), "`{name}` still uses the SSH-only gate");
        }
    }
}

#[test]
fn hub_and_ssh_modes_fail_the_local_gate_with_their_codes() {
    let _mode = crate::core_host::process_mode_guard();
    for (value, code) in [(1u8, "remote_mode"), (2, "ssh_mode")] {
        crate::core_host::set_process_mode(value);
        assert_eq!(crate::core_host::require_local_mode().unwrap_err().code, code);
    }
    crate::core_host::set_process_mode(0);
    assert!(crate::core_host::require_local_mode().is_ok());
}

#[test]
fn mac_only_has_reasons() {
    for (name, reason) in MAC_ONLY {
        assert!(!reason.trim().is_empty(), "`{name}` has an empty MAC_ONLY reason");
    }
}

/// SHARED commands whose route is not visible in their own body. Each one is still SHARED
/// (it works in SSH mode today); the test just cannot see the route. Keep this list short.
const ROUTE_EXCEPTIONS: &[(&str, &str)] = &[
    // A one-line delegate: the switch lives in `graph_generate_on`, which the tests drive with a mock app. Tauri cannot
    // register a generic command, so the command itself cannot take the runtime parameter.
    ("graph_generate", "delegates to graph_generate_on, which routes through loop_backend::switch"),
    // Clears this computer\'s cancel flag only: an SSH job starts with a fresh flag on the helper, and the host checks this one.
    ("loop_run_begin", "clears this computer's cancel flag; no server work, the SSH helper's jobs have their own fresh flags"),
    // Id-keyed: the terminal table holds SSH terminals too; pty_spawn creates them on the server.
    ("pty_write", "id-keyed, acts on a terminal that pty_spawn created on the server"),
    ("pty_resize", "id-keyed, acts on a terminal that pty_spawn created on the server"),
    ("pty_ack", "id-keyed, acts on a terminal that pty_spawn created on the server"),
    ("pty_kill", "id-keyed, acts on a terminal that pty_spawn created on the server"),
    // Route through workspace_backend::project_info / reset, which call remote() internally.
    ("project_active", "routes via workspace_backend::project_info, which calls remote()"),
    ("project_close", "routes via workspace_backend::reset, which calls remote()"),
    ("remote_ssh_workspace_close", "routes via workspace_backend::reset, which calls remote()"),
    // Doc Gen's folder is kept on this computer, keyed by the link's identity; reading or forgetting it never calls the
    // server, so a helper that is down still shows and clears the folder.
    ("docgen_destination_status", "reads the folder kept for this server link on this computer, no server call"),
    ("docgen_destination_clear", "forgets the folder kept for this server link on this computer, no server call"),
];

/// True when the code after the signature routes to the server, by the Ruling 6 markers.
fn routes_to_server(body: &str) -> bool {
    let code = body.split_once('{').map_or(body, |(_, rest)| rest);
    [
        "dispatch(",
        "on_remote(",
        "project_call_with(",
        "workspace_backend::remote(",
        // Loop wrappers: `switch` branches on SSH mode into `on_remote`; `cancel` stops the
        // remote jobs through `workspace_backend::remote()`. Every Loop command uses one of them.
        "loop_backend::switch(",
        "loop_backend::cancel(",
    ]
        .iter()
        .any(|marker| code.contains(marker))
        || (code.contains("is_ssh_mode()") && (code.contains("_remote(") || code.contains("remote_")))
}

#[test]
fn shared_commands_route_to_server() {
    let sources = source_files();
    for name in SHARED {
        if ROUTE_EXCEPTIONS.iter().any(|(excepted, _)| excepted == name) {
            continue;
        }
        let routed = sources
            .iter()
            .flat_map(|source| fn_bodies(source, name))
            .any(routes_to_server);
        assert!(routed, "`{name}` is SHARED but its body has no server route (Ruling 6)");
    }
}

#[test]
fn route_exceptions_are_shared() {
    for (name, reason) in ROUTE_EXCEPTIONS {
        assert!(!reason.trim().is_empty(), "`{name}` route exception has no reason");
        assert!(SHARED.contains(name), "`{name}` is a route exception but not SHARED");
    }
}
