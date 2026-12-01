//! The Factory baseline's auto-fixer for a known linter. The table is `ui/screens/loop/native/lint-tools.json`, the same
//! file the page classifies commands with, so the host and the page never disagree about what a linter is.
//!
//! The fixer is derived from the approved lint command by a fixed rule (insert, drop or replace tokens). The host
//! authorises the ORIGINAL command's hash and then runs the derived one, so a fix never runs under an approval for a
//! different command.

use std::sync::LazyLock;

const TABLE: &str = include_str!("../../../../ui/screens/loop/native/lint-tools.json");

static TABLE_JSON: LazyLock<serde_json::Value> = LazyLock::new(|| serde_json::from_str(TABLE).expect("lint-tools.json is valid JSON"));

/// The shell syntax that makes a command more than one invocation. Such a command is never a linter (matches lint.ts).
fn is_compound(command: &str) -> bool {
    command.contains("$(") || command.chars().any(|c| matches!(c, '&' | ';' | '|' | '<' | '>' | '`' | '\n' | '\r'))
}

/// The table entry a command matches, with the index of its first token after the wrapper prefix (`uv run`, `npx`).
fn matching(tokens: &[&str]) -> Option<(&'static serde_json::Value, usize)> {
    let table: &'static serde_json::Value = &TABLE_JSON;
    let wrappers = table["wrappers"].as_array()?;
    let start = wrappers
        .iter()
        .filter_map(|w| w.as_array())
        .find(|w| w.iter().enumerate().all(|(i, t)| tokens.get(i).copied() == t.as_str()))
        .map_or(0, |w| w.len());
    let rest = &tokens[start..];
    for spec in table["tools"].as_array()? {
        let matches = spec["match"].as_array()?.iter().enumerate().all(|(i, t)| rest.get(i).copied() == t.as_str());
        if !matches {
            continue;
        }
        let requires_ok = spec.get("requires").and_then(|r| r.as_array()).is_none_or(|r| r.iter().all(|t| rest.contains(&t.as_str().unwrap_or_default())));
        if requires_ok {
            return Some((spec, start));
        }
    }
    None
}

/// Whether `command` is a known linter (the tool name), and whether it has an auto-fixer. `None` for anything else.
pub fn lint_tool(command: &str) -> Option<(&'static str, bool)> {
    let command = command.trim();
    if command.is_empty() || is_compound(command) {
        return None;
    }
    let tokens: Vec<&str> = command.split_whitespace().collect();
    let (spec, _) = matching(&tokens)?;
    Some((spec["tool"].as_str()?, !spec["fix"].is_null()))
}

/// The exit codes that mean the linter ran and found problems, or `None` when the command is not a known linter. Any
/// other failing exit (timeout, 126/127, a signal, a crash) is not lint red: the run stops as a plain failure.
pub fn findings_exit(command: &str) -> Option<Vec<i32>> {
    let command = command.trim();
    if command.is_empty() || is_compound(command) {
        return None;
    }
    let tokens: Vec<&str> = command.split_whitespace().collect();
    let (spec, _) = matching(&tokens)?;
    spec["findingsExit"].as_array().map(|codes| codes.iter().filter_map(|c| c.as_i64().map(|c| c as i32)).collect())
}

/// The auto-fix command for a known linter, or `None` when the command is not a linter or has no fixer. The tokens keep
/// their order (the same paths and arguments), only the fix flags change.
pub fn fix_command(command: &str) -> Option<String> {
    let command = command.trim();
    if command.is_empty() || is_compound(command) {
        return None;
    }
    let tokens: Vec<&str> = command.split_whitespace().collect();
    let (spec, start) = matching(&tokens)?;
    let fix = spec["fix"].as_object()?;
    let match_end = start + spec["match"].as_array()?.len();
    let mut out: Vec<String> = Vec::new();
    for (i, token) in tokens.iter().enumerate() {
        if i == match_end {
            push_all(&mut out, fix.get("insert"));
        }
        let mut keep = true;
        if i >= match_end {
            if let Some(drop) = fix.get("drop").and_then(|d| d.as_array()) {
                keep = !drop.iter().any(|d| d.as_str() == Some(token));
            }
        }
        if !keep {
            continue;
        }
        let replaced = if i >= match_end { fix.get("replace").and_then(|r| r.get(*token)).and_then(|v| v.as_str()) } else { None };
        out.push(replaced.unwrap_or(*token).to_string());
    }
    if match_end == tokens.len() {
        push_all(&mut out, fix.get("insert"));
    }
    Some(out.join(" "))
}

fn push_all(out: &mut Vec<String>, values: Option<&serde_json::Value>) {
    for v in values.and_then(|v| v.as_array()).into_iter().flatten() {
        if let Some(s) = v.as_str() {
            out.push(s.to_string());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_known_linters_and_refuses_everything_else() {
        assert_eq!(lint_tool("ruff check ."), Some(("ruff check", true)));
        assert_eq!(lint_tool("uv run ruff check src"), Some(("ruff check", true)));
        assert_eq!(lint_tool("ruff format --check ."), Some(("ruff format", true)));
        assert_eq!(lint_tool("ruff format ."), None, "a formatter that writes is not a lint check");
        assert_eq!(lint_tool("flake8 ."), Some(("flake8", false)), "lint with no auto-fixer");
        assert_eq!(lint_tool("cargo clippy -- -D warnings"), None, "clippy exit 101 is also a compile error: never lint");
        assert_eq!(lint_tool("ruff check . && pytest"), None, "a compound command is not a single linter");
        assert_eq!(lint_tool("pytest -q"), None);
        assert_eq!(lint_tool(""), None);
    }

    #[test]
    fn a_background_ampersand_is_never_a_linter() {
        assert_eq!(lint_tool("ruff check . & pytest"), None);
        assert_eq!(fix_command("ruff check . & pytest"), None);
        assert_eq!(findings_exit("ruff check . & pytest"), None);
    }

    #[test]
    fn findings_exit_codes_come_from_the_shared_table() {
        assert_eq!(findings_exit("ruff check ."), Some(vec![1]));
        assert_eq!(findings_exit("cargo clippy"), None, "clippy is an ordinary check");
        assert_eq!(findings_exit("cargo fmt --check"), Some(vec![1]));
        assert_eq!(findings_exit("pytest -q"), None);
    }

    /// The JS classifier (lint.ts) reads the same cases from lint-parity-cases.json: both suites must agree.
    #[test]
    fn parity_with_the_shared_case_list() {
        let cases: serde_json::Value = serde_json::from_str(include_str!("../../../../ui/screens/loop/native/lint-parity-cases.json")).unwrap();
        for case in cases["cases"].as_array().unwrap() {
            let command = case["command"].as_str().unwrap();
            let got = lint_tool(command);
            match case["tool"].as_str() {
                Some(tool) => assert_eq!(got.map(|(t, f)| (t, f)), Some((tool, case["fixable"].as_bool().unwrap())), "{command}"),
                None => assert_eq!(got, None, "{command}"),
            }
            assert_eq!(fix_command(command), case["fix"].as_str().map(str::to_string), "fix for {command}");
        }
    }

    #[test]
    fn derives_the_fixer_from_the_approved_lint_command() {
        assert_eq!(fix_command("ruff check .").as_deref(), Some("ruff check --fix ."));
        assert_eq!(fix_command("uv run ruff check src tests").as_deref(), Some("uv run ruff check --fix src tests"));
        assert_eq!(fix_command("ruff format --check .").as_deref(), Some("ruff format ."));
        assert_eq!(fix_command("cargo fmt --all -- --check").as_deref(), Some("cargo fmt --all --"));
        assert_eq!(fix_command("prettier --check src").as_deref(), Some("prettier --write src"));
        assert_eq!(fix_command("eslint src").as_deref(), Some("eslint --fix src"));
        assert_eq!(fix_command("flake8 ."), None, "no auto-fixer");
        assert_eq!(fix_command("pytest"), None);
        assert_eq!(fix_command("ruff check . && pytest"), None);
    }
}
