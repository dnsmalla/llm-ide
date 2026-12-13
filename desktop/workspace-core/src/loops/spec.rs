//! Readers of `system/loop.json` and of the fault reports, shared by the desktop host and the SSH helper.
//!
//! Every function here is read-only. The command an approval is bound to is always read from the project's own
//! files, never from the webview, so the host and the helper derive the same exact text and the same
//! `command_hash`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::sha256_hex;
use crate::fs::{resolve_existing, split_rel};
use crate::paths::checked_root;

/// The folder a Loop works in. A git clone under `code/` wins over the project folder, and a project folder that is
/// itself a repository wins over a plain folder under `code/` (the shared rule in `git::project_repo`). With no
/// repository at all, the first `code/` folder (from `git::code_children`), else the project root.
/// NOTE: a project that is a repository and also has a clone works in the clone; the owner chose this order.
/// NOTE: a folder under `code/` without `.git` is never a repository, so a project repo still wins over it.
pub fn work_root(root: &Path) -> PathBuf {
    if let Some(repo) = crate::git::project_repo(root) {
        return repo.repo;
    }
    crate::git::code_children(root).into_iter().next().map(|name| root.join("code").join(name)).unwrap_or_else(|| root.to_path_buf())
}

/// One stage read by the host from `system/loop.json`. `command` is the exact string that was approved and will be
/// run; the webview never supplies it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct StageSpec {
    pub loop_id: String,
    pub stage_id: String,
    pub name: String,
    pub kind: String,
    pub command: String,
}

/// One saved fault `verify:` command read by the host. `rel` is the project-relative, `/`-separated path.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct FaultSpec {
    pub rel: String,
    pub command: String,
}

/// A real loop.json is a few kilobytes; the file lives in the project, so it is capped before it is read.
const LOOP_JSON_MAX: u64 = 4 * 1024 * 1024;

pub fn read_loop_json(root: &Path) -> Result<serde_json::Value, String> {
    use std::io::Read;
    let path = root.join("system").join("loop.json");
    let too_large = || "system/loop.json is too large to read".to_string();
    let file = std::fs::File::open(&path).map_err(|e| format!("cannot read system/loop.json: {e}"))?;
    let size = file.metadata().map_err(|e| format!("cannot read system/loop.json: {e}"))?.len();
    if size > LOOP_JSON_MAX { return Err(too_large()); }
    // `take` bounds the read too, in case the file grows after the size check.
    let mut text = String::new();
    file.take(LOOP_JSON_MAX + 1).read_to_string(&mut text).map_err(|e| format!("cannot read system/loop.json: {e}"))?;
    if text.len() as u64 > LOOP_JSON_MAX { return Err(too_large()); }
    serde_json::from_str(&text).map_err(|e| format!("system/loop.json is not valid JSON: {e}"))
}

pub fn loop_name(root: &Path, loop_id: &str) -> Result<String, String> {
    let v = read_loop_json(root)?;
    let loops = v.get("loops").and_then(|x| x.as_array()).ok_or("system/loop.json has no loops")?;
    let l = loops.iter().find(|l| l.get("id").and_then(|x| x.as_str()) == Some(loop_id)).ok_or("that loop is not in system/loop.json")?;
    Ok(l.get("name").and_then(|x| x.as_str()).unwrap_or("Loop").to_string())
}

pub fn loop_has_enabled_kind(root: &Path, loop_id: &str, kind: &str) -> Result<bool, String> {
    let v = read_loop_json(root)?;
    let loops = v.get("loops").and_then(|x| x.as_array()).ok_or("system/loop.json has no loops")?;
    let l = loops.iter().find(|l| l.get("id").and_then(|x| x.as_str()) == Some(loop_id)).ok_or("that loop is not in system/loop.json")?;
    let stages = l.get("config").and_then(|c| c.get("stages")).and_then(|s| s.as_array()).ok_or("loop has no stages")?;
    Ok(stages.iter().any(|s| s.get("enabled").and_then(|x| x.as_bool()) == Some(true) && s.get("kind").and_then(|x| x.as_str()) == Some(kind)))
}

/// Resolves a stage by id, host-side. When `loop_id` is given the stage must belong to that loop; otherwise the
/// first matching stage across the file wins (older callers). No command is accepted from the caller.
pub fn resolve_stage(root: &Path, stage_id: &str, loop_id: Option<&str>) -> Result<StageSpec, String> {
    let v = read_loop_json(root)?;
    let loops = v.get("loops").and_then(|x| x.as_array()).ok_or("system/loop.json has no loops")?;
    for l in loops {
        let lid = l.get("id").and_then(|x| x.as_str()).unwrap_or("");
        if loop_id.is_some_and(|want| want != lid) { continue; }
        let Some(stages) = l.get("config").and_then(|c| c.get("stages")).and_then(|s| s.as_array()) else { continue };
        for s in stages {
            if s.get("id").and_then(|x| x.as_str()) != Some(stage_id) { continue; }
            if s.get("enabled").and_then(|x| x.as_bool()) != Some(true) { return Err("that stage is switched off in system/loop.json".into()); }
            return Ok(StageSpec {
                loop_id: lid.to_string(),
                stage_id: stage_id.to_string(),
                name: s.get("name").and_then(|x| x.as_str()).unwrap_or("Stage").to_string(),
                kind: s.get("kind").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                command: s.get("command").and_then(|x| x.as_str()).unwrap_or("").trim().to_string(),
            });
        }
    }
    Err("that stage is not in system/loop.json".into())
}

/// Every ENABLED `shellCommand` stage of one loop, in file order. This is the host's own derivation of what an
/// approval for this loop must cover; it never comes from the webview.
pub fn loop_shell_stages(root: &Path, loop_id: &str) -> Result<Vec<StageSpec>, String> {
    let v = read_loop_json(root)?;
    let loops = v.get("loops").and_then(|x| x.as_array()).ok_or("system/loop.json has no loops")?;
    let l = loops.iter().find(|l| l.get("id").and_then(|x| x.as_str()) == Some(loop_id)).ok_or("that loop is not in system/loop.json")?;
    let stages = l.get("config").and_then(|c| c.get("stages")).and_then(|s| s.as_array()).ok_or("loop has no stages")?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for s in stages {
        if s.get("enabled").and_then(|x| x.as_bool()) != Some(true) { continue; }
        if s.get("kind").and_then(|x| x.as_str()) != Some("shellCommand") { continue; }
        let name = s.get("name").and_then(|x| x.as_str()).unwrap_or("Stage").to_string();
        let id = s.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string();
        if id.is_empty() { return Err(format!("“{name}” has no stage id")); }
        if !seen.insert(id.clone()) { return Err(format!("“{name}” reuses a stage id in this loop; an approval could not tell the stages apart")); }
        let command = s.get("command").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        if command.is_empty() { return Err(format!("“{name}” has no command")); }
        out.push(StageSpec {
            loop_id: loop_id.to_string(),
            stage_id: id,
            name,
            kind: "shellCommand".to_string(),
            command,
        });
    }
    Ok(out)
}

fn stage_frontmatter_verify(text: &str) -> Option<String> {
    let mut verify = None;
    for line in text.lines() {
        let t = line.trim();
        if let Some(v) = t.strip_prefix("verify:") {
            let v = v.trim();
            if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
                if let Ok(s) = serde_json::from_str::<String>(v) { verify = Some(s); }
            } else if !v.is_empty() { verify = Some(v.to_string()); }
            break;
        }
    }
    verify.filter(|c| !c.trim().is_empty())
}

/// Reads one fault report's `verify:` command. The caller names the project-relative path; never a command.
pub fn fault_verify_command_in(root: &Path, rel: &str) -> Result<String, String> {
    let p = resolve_existing(root, rel).map_err(|e| e.message)?;
    let text = std::fs::read_to_string(&p).map_err(|e| format!("cannot read the fault report: {e}"))?;
    stage_frontmatter_verify(&text).ok_or_else(|| "this fault has no verify command".into())
}

pub fn walk_faults(dir: &Path, rel_prefix: &str, depth: usize, out: &mut Vec<FaultSpec>, budget: &mut usize) -> Result<(), String> {
    if depth > 8 { return Err("the fault reports are nested too deeply to approve".into()); }
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return Ok(()),
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        let Ok(meta) = std::fs::symlink_metadata(&p) else { continue };
        if meta.file_type().is_symlink() { continue; }
        let Some(name) = p.file_name().and_then(|n| n.to_str()) else { continue };
        if name.starts_with('.') { continue; }
        let rel = format!("{rel_prefix}/{name}");
        if meta.is_dir() {
            walk_faults(&p, &rel, depth + 1, out, budget)?;
            continue;
        }
        if p.extension().and_then(|x| x.to_str()).map(|x| x.eq_ignore_ascii_case("md")) != Some(true) { continue; }
        let Ok(meta) = std::fs::metadata(&p) else { continue };
        if meta.len() > 2_000_000 { continue; }
        if meta.len() as usize > FAULT_SCAN_BYTES.saturating_sub(*budget) {
            return Err("there is too much fault text to show in one approval dialog; run the faults individually".into());
        }
        *budget += meta.len() as usize;
        let text = std::fs::read_to_string(&p).unwrap_or_default();
        if let Some(command) = stage_frontmatter_verify(&text) {
            out.push(FaultSpec { rel, command });
            if out.len() > 500 { return Err("there are more than 500 fault verify commands to approve; run the faults individually".into()); }
        }
    }
    Ok(())
}

/// The project's regression checks folder: `.md` files whose `verify:` the Regression stage runs every time.
pub const REGRESSIONS_DIR: &str = "system/self-improvement/regressions";

/// Most fault text one approval scans, so a huge faults folder cannot make the dialog allocate without bound.
const FAULT_SCAN_BYTES: usize = 8_000_000;

/// Every fault `verify:` command under the project's `system/faults` AND, when the Loop runs in a `code/<repo>`
/// working tree, that tree's `system/faults` (the UI lists the latter). Paths are project-relative, so they match
/// what `loop_run_fault_verify` resolves. The host's own list, never the webview's.
pub fn fault_commands(root: &Path) -> Result<Vec<FaultSpec>, String> {
    let project = checked_root(root).map_err(|e| e.message)?;
    let work = work_root(&project);
    let mut out = Vec::new();
    let mut budget = 0usize;
    walk_faults(&project.join("system").join("faults"), "system/faults", 0, &mut out, &mut budget)?;
    // The user's regression checks (Settings → Self-improvement): project root only, beside lessons.json.
    walk_faults(&project.join(REGRESSIONS_DIR), REGRESSIONS_DIR, 0, &mut out, &mut budget)?;
    if let Ok(rel) = work.strip_prefix(&project) {
        let rel = rel.to_string_lossy().replace('\\', "/");
        if !rel.is_empty() {
            walk_faults(&work.join("system").join("faults"), &format!("{rel}/system/faults"), 0, &mut out, &mut budget)?;
        }
    }
    out.sort_by(|a, b| a.rel.cmp(&b.rel));
    out.dedup_by(|a, b| a.rel == b.rel);
    Ok(out)
}

/// Normalises a project-relative path (`a/b/c`) for use as an approval key.
pub fn normalized_rel(rel: &str) -> Result<String, String> {
    let parts = split_rel(rel).map_err(|e| e.message)?;
    Ok(parts.join("/"))
}

/// SHA-256 of the EXACT command bytes. An approval is valid only for this hash; editing the command changes it.
pub fn command_hash(command: &str) -> String {
    sha256_hex(command.as_bytes())
}

/// True when any `system/faults/**/*.md` is still marked `status: fixed`. The desktop's deterministic slice cannot
/// re-ask the agent those questions, so it refuses rather than reporting a green sweep it never performed.
pub fn has_fixed_faults(dir: &Path, depth: usize) -> bool {
    // Same limits as `walk_faults`: no symlinked folders (a loop would never end), bounded depth and file size.
    // Too deep counts as "has fixed faults", because the sweep must refuse what it did not read.
    if depth > 8 { return true; }
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    for e in entries.flatten() {
        let p = e.path();
        let Ok(meta) = std::fs::symlink_metadata(&p) else { continue };
        if meta.is_dir() { if has_fixed_faults(&p, depth + 1) { return true; } continue; }
        if p.extension().and_then(|x| x.to_str()).map(|x| x.eq_ignore_ascii_case("md")) != Some(true) { continue; }
        // A report that is not read (a symlink, or too large) counts as fixed, like a folder that is too deep.
        if meta.file_type().is_symlink() || meta.len() > 2_000_000 { return true; }
        let text = std::fs::read_to_string(&p).unwrap_or_default();
        let head = text.split("\n---").next().unwrap_or("");
        if head.lines().any(|l| l.trim().eq_ignore_ascii_case("status: fixed")) { return true; }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("llmide-core-spec-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_loop_json(root: &Path, stages: &str) {
        std::fs::create_dir_all(root.join("system")).unwrap();
        std::fs::write(root.join("system/loop.json"), format!(r#"{{"schemaVersion":2,"loops":[{{"id":"l1","name":"L","config":{{"stages":[{stages}]}}}}]}}"#)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn work_root_never_follows_a_symlinked_clone_out_of_the_project() {
        // Same rule as Source Control (`git::code_children`): a link out of the project is not a clone, so the Loop
        // does not run in a repository outside it. A plain folder beside it is used instead.
        let base = std::env::temp_dir().join(format!("llmide-core-cwd-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("project");
        let outside_repo = base.join("elsewhere/repo");
        std::fs::create_dir_all(root.join("code/a")).unwrap();
        std::fs::create_dir_all(outside_repo.join(".git")).unwrap();
        std::os::unix::fs::symlink(&outside_repo, root.join("code/b")).unwrap();
        assert_eq!(work_root(&root), root.join("code/a"));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn work_root_takes_a_clone_behind_an_inside_symlink_over_the_project_repo() {
        // A link that resolves inside the project is a clone like any other, and it beats the project repository.
        let root = std::env::temp_dir().join(format!("llmide-core-cwd-inside-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("source/app/.git")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("code")).unwrap();
        std::os::unix::fs::symlink(root.join("source/app"), root.join("code/app")).unwrap();
        assert_eq!(work_root(&root), root.join("code/app"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn work_root_uses_the_project_repo_over_a_non_git_code_folder() {
        // A folder copied into code/ without `git init` is not a clone: the project repository is the Loop's folder.
        let root = std::env::temp_dir().join(format!("llmide-core-cwd-nongit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("code/app")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        assert_eq!(work_root(&root), root);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn work_root_prefers_a_code_clone_then_the_project_repo_then_the_first_code_dir() {
        let root = std::env::temp_dir().join(format!("llmide-core-cwd-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        // Nothing yet: the project root.
        assert_eq!(work_root(&root), root);
        // A plain folder under code/ and no repository: the first code/* folder.
        std::fs::create_dir_all(root.join("code/a-plain")).unwrap();
        assert_eq!(work_root(&root), root.join("code/a-plain"));
        // A clone under code/ wins, even when the project folder is itself a repository (owner rule, shared with SCM).
        std::fs::create_dir_all(root.join("code/repo/.git")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        assert_eq!(work_root(&root), root.join("code/repo"));
        // No clone: the project repository is used.
        std::fs::remove_dir_all(root.join("code/repo")).unwrap();
        assert_eq!(work_root(&root), root);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_loop_under_faults_does_not_hang_the_regression_check() {
        let root = scratch("symlink-loop");
        let faults = root.join("system").join("faults");
        std::fs::create_dir_all(&faults).unwrap();
        std::os::unix::fs::symlink(&faults, faults.join("again")).unwrap();
        std::fs::write(faults.join("f.md"), "status: open\n---\n").unwrap();
        assert!(!has_fixed_faults(&faults, 0));
        std::os::unix::fs::symlink(faults.join("f.md"), faults.join("link.md")).unwrap();
        assert!(has_fixed_faults(&faults, 0), "a symlinked report is not read, so the sweep must refuse");
        std::fs::remove_file(faults.join("link.md")).unwrap();
        std::fs::write(faults.join("g.md"), "status: fixed\n---\n").unwrap();
        assert!(has_fixed_faults(&faults, 0));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn read_loop_json_names_the_missing_and_the_invalid_file() {
        let root = scratch("read-json");
        assert!(read_loop_json(&root).unwrap_err().starts_with("cannot read system/loop.json"));
        std::fs::create_dir_all(root.join("system")).unwrap();
        std::fs::write(root.join("system/loop.json"), "{not json").unwrap();
        assert!(read_loop_json(&root).unwrap_err().starts_with("system/loop.json is not valid JSON"));
        // Over the cap is refused before its bytes are read; a normal file still parses.
        std::fs::File::create(root.join("system/loop.json")).unwrap().set_len(LOOP_JSON_MAX + 1).unwrap();
        assert_eq!(read_loop_json(&root).unwrap_err(), "system/loop.json is too large to read");
        std::fs::write(root.join("system/loop.json"), r#"{"loops":[]}"#).unwrap();
        assert!(read_loop_json(&root).unwrap()["loops"].is_array());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_stage_refuses_a_switched_off_or_unknown_stage_and_trims_the_command() {
        let root = scratch("resolve");
        write_loop_json(&root, r#"{"id":"s1","name":"T","kind":"shellCommand","command":" echo hi ","enabled":false,"order":0}"#);
        assert_eq!(resolve_stage(&root, "s1", Some("l1")).unwrap_err(), "that stage is switched off in system/loop.json");
        assert_eq!(resolve_stage(&root, "missing", None).unwrap_err(), "that stage is not in system/loop.json");
        write_loop_json(&root, r#"{"id":"s1","name":"T","kind":"shellCommand","command":" echo hi ","enabled":true,"order":0}"#);
        let stage = resolve_stage(&root, "s1", Some("l1")).unwrap();
        assert_eq!((stage.loop_id.as_str(), stage.command.as_str()), ("l1", "echo hi"));
        assert!(resolve_stage(&root, "s1", Some("another-loop")).is_err(), "a stage belongs to its own loop");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn loop_shell_stages_refuses_a_reused_id_or_an_empty_command() {
        let root = scratch("shell-stages");
        let stage = |id: &str, command: &str| format!(r#"{{"id":"{id}","name":"T","kind":"shellCommand","command":"{command}","enabled":true,"order":0}}"#);
        write_loop_json(&root, &format!("{},{}", stage("s1", "echo a"), stage("s1", "echo b")));
        assert!(loop_shell_stages(&root, "l1").unwrap_err().contains("reuses a stage id"));
        write_loop_json(&root, &stage("s2", "  "));
        assert!(loop_shell_stages(&root, "l1").unwrap_err().contains("has no command"));
        write_loop_json(&root, &format!("{},{}", stage("s3", "echo a"), stage("s4", "echo b")));
        let got = loop_shell_stages(&root, "l1").unwrap();
        assert_eq!(got.iter().map(|s| s.stage_id.as_str()).collect::<Vec<_>>(), ["s3", "s4"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn command_hash_is_the_sha256_of_the_exact_bytes() {
        assert_eq!(command_hash(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_ne!(command_hash("echo a"), command_hash("echo a "), "one trailing space changes the approval");
    }

    #[test]
    fn normalized_rel_accepts_a_clean_path_and_refuses_an_escape() {
        assert_eq!(normalized_rel("system/faults/f.md").unwrap(), "system/faults/f.md");
        assert!(normalized_rel("../outside.md").is_err());
    }

    #[test]
    fn fault_commands_lists_the_project_and_the_work_tree_faults_sorted() {
        let root = scratch("faults");
        std::fs::create_dir_all(root.join("code/repo/.git")).unwrap();
        std::fs::create_dir_all(root.join("system/faults")).unwrap();
        std::fs::create_dir_all(root.join("code/repo/system/faults")).unwrap();
        std::fs::write(root.join("system/faults/a.md"), "---\nverify: \"printf a\"\nstatus: open\n---\n").unwrap();
        std::fs::write(root.join("code/repo/system/faults/b.md"), "---\nverify: printf b\n---\n").unwrap();
        std::fs::write(root.join("system/faults/no-verify.md"), "---\nstatus: open\n---\n").unwrap();
        let got = fault_commands(&root).unwrap();
        assert_eq!(got.iter().map(|f| f.rel.as_str()).collect::<Vec<_>>(), ["code/repo/system/faults/b.md", "system/faults/a.md"]);
        assert_eq!(got[0].command, "printf b");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn fault_verify_command_in_reads_the_saved_command_of_one_report() {
        // The real path, as the host passes it: resolve_existing compares against the canonical root.
        let root = std::fs::canonicalize(scratch("fault-verify")).unwrap();
        std::fs::create_dir_all(root.join("system/faults")).unwrap();
        std::fs::write(root.join("system/faults/f.md"), "---\nverify: \"printf verified\"\nstatus: fixed\n---\n").unwrap();
        assert_eq!(fault_verify_command_in(&root, "system/faults/f.md").unwrap(), "printf verified");
        assert!(fault_verify_command_in(&root, "system/faults/none.md").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }
}
