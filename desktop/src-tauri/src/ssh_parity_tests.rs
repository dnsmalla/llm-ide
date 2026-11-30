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

#[test]
fn mac_only_has_reasons() {
    for (name, reason) in MAC_ONLY {
        assert!(!reason.trim().is_empty(), "`{name}` has an empty MAC_ONLY reason");
    }
}
