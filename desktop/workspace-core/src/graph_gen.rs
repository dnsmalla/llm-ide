//! Generates a project's graph with the GraphKit CLI (`graph-kit.js`), run by the bundled Node.
//!
//! The desktop host and the SSH helper both call [`generate`], so the arguments, the output paths and the atomic
//! install are one copy. The caller passes the Node binary and the CLI path ([`GraphTools`]): the host finds them in
//! the app bundle, the helper in the server bundle. Each mode is one file under `system/graph/`, which the Graph
//! screen reads (`graph-code.json`, `graph-memory.json`, `graph-all.json`).
//!
//! NOTE: the CLI is copied to a `.cjs` file before it runs. A checkout's `package.json` says `"type": "module"`, so
//! Node would read the CLI's `require` calls as ESM; the copy also keeps the run independent of the package scope the
//! install sits in. The copy and every scratch file live in one private folder per run (see [`PrivateDir`]), never at
//! a predictable name in the shared temp dir.
//!
//! NOTE: the server's graph comes from the TypeScript scanner (TS/JS call edges), the same engine as the desktop.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::commands::to_value;
use crate::fs::resolve_existing;
use crate::loops::exec::strip_credential_env;
use crate::paths::checked_root;
use crate::private_dir::PrivateDir;
use crate::proc::{run_capped, Ending, Limits};
use crate::FsError;

/// The error a cancelled run returns. Callers tell it apart from "the generator failed" by this text.
pub const CANCELLED: &str = "graph generation cancelled";

/// The default time a helper job may run before it is stopped. A large repo scan takes minutes, not hours.
pub const JOB_TIMEOUT_SECS: u64 = 1800;

/// A limit that never fires in practice. The desktop has never had a generation timeout, so its runs keep that.
pub const NO_LIMIT: Duration = Duration::from_secs(60 * 60 * 24 * 7);

const NOT_USABLE: &str = "the project folder is not usable";
const STDERR_KEPT: usize = 4096;
const STDERR_SHOWN: usize = 2048;

/// The Node binary and the GraphKit CLI that run a generation. Both must exist.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GraphTools {
    pub node: PathBuf,
    pub cli: PathBuf,
}

/// What to generate, as the caller asked for it. `target` is a project-relative folder to scan; `out` is a
/// project-relative folder under `system/loop-runs/` (a Loop run's graph, never the project's main one). `auto` asks
/// the project for its default repo (the only `code/<child>`), resolved where the project is: the SSH refresh has no
/// local folder to look in.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphSpec {
    /// `code`, `memory` or `all`; an empty value means `code`.
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub out: Option<String>,
    #[serde(default)]
    pub auto: bool,
}

/// The result of a generation: the project-relative file written, and its node and edge counts.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GraphGenerated {
    /// Project-relative mode file: `graph-code.json`, `graph-memory.json` or `graph-all.json`.
    pub path: String,
    pub nodes: usize,
    pub edges: usize,
}

/// The project-relative file a mode writes. An unknown mode is a code graph, as it always was.
pub fn graph_rel(mode: &str) -> &'static str {
    match mode {
        "memory" => "system/graph/graph-memory.json",
        "all" => "system/graph/graph-all.json",
        _ => "system/graph/graph-code.json",
    }
}

/// `graph-kit code` arguments. A Loop run (`light`) passes `--no-calls`: call edges are most of a large graph and the
/// Loop never reads them, while the Graph screen keeps the full graph.
pub fn code_args(scan: &str, out: &str, light: bool) -> Vec<String> {
    let mut args = vec!["code".to_string(), scan.to_string(), "--out".to_string(), out.to_string()];
    if light {
        args.push("--no-calls".to_string());
    }
    args
}

/// A project-relative graph output folder a Loop run may use: under `system/loop-runs/`, no `..`, safe characters only.
pub fn valid_out(out: &str) -> bool {
    out.starts_with("system/loop-runs/")
        && out.split('/').all(|seg| !seg.is_empty() && seg != "..")
        && out.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'))
}

/// The repo the Graph screen picks by default: the only `code/<child>`, or None when there are zero or many.
pub fn default_auto_target(root: &Path) -> Option<String> {
    let dirs = crate::git::code_children(root);
    (dirs.len() == 1).then(|| format!("code/{}", dirs[0]))
}

/// The folder a memory graph scans when no target is given: InfiniteBrain walks the first code repo for `.md`/`.txt`
/// (the Mac's activeRepoRoot), so a repo's README and docs are its doc graph. Without a repo it is the library's llm-doc.
fn default_doc_root(root: &Path) -> PathBuf {
    crate::git::code_children(root)
        .into_iter()
        .next()
        .map(|name| root.join("code").join(name))
        .unwrap_or_else(|| root.join("llm-doc"))
}

/// `dir` with symlinks resolved, or an error when it lands outside the project (a symlinked `system/loop-runs/<id>`).
fn confine(root: &Path, dir: &Path) -> Result<PathBuf, String> {
    let real = dir.canonicalize().map_err(|e| format!("cannot resolve the graph output folder: {e}"))?;
    let root = root.canonicalize().map_err(|e| format!("cannot resolve the project folder: {e}"))?;
    if real.starts_with(&root) { Ok(real) } else { Err("the graph output folder is outside the project".into()) }
}

/// Creates `dir` (under `root`) and returns it resolved. Existing folders on the way are checked BEFORE anything is
/// created, so a symlinked `system/loop-runs/<id>` never makes a folder at its target.
pub fn create_confined(root: &Path, dir: &Path, label: &str) -> Result<PathBuf, String> {
    let rel = dir.strip_prefix(root).map_err(|_| "the graph output folder is outside the project".to_string())?;
    let mut walk = root.to_path_buf();
    for part in rel.components() {
        walk.push(part);
        match std::fs::symlink_metadata(&walk) {
            Ok(m) if m.file_type().is_symlink() => return Err("the graph output folder is outside the project".into()),
            Ok(_) => {}
            Err(_) => break,
        }
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {label}: {e}"))?;
    confine(root, dir)
}

/// Splits the `memory` output into the canonical document and its chunk array. `memory` adds `chunks` and `docCount`,
/// but `merge` parses the document strictly, so both keys are taken out here.
pub fn split_memory(raw: &str) -> Result<(Vec<u8>, Vec<u8>), String> {
    let mut value: Value = serde_json::from_str(raw).map_err(|e| format!("invalid memory graph JSON: {e}"))?;
    let chunks = value.get("chunks").cloned().unwrap_or_else(|| Value::Array(vec![]));
    if let Some(obj) = value.as_object_mut() {
        obj.remove("chunks");
        obj.remove("docCount");
    }
    let doc = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
    let chunk_bytes = serde_json::to_vec(&chunks).map_err(|e| e.to_string())?;
    Ok((doc, chunk_bytes))
}

/// Writes `bytes` to `dest` through a sibling that is renamed into place, so a reader never sees half a graph. The
/// sibling's name is unique per write, so two concurrent generators never share (or rename away) one temp file.
pub fn write_atomic(dest: &Path, bytes: &[u8], rel: &str) -> Result<(), String> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let partial = dest.with_extension(format!("json.{}.{}.partial", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
    // A planted symlink at the sibling's name is removed, never followed.
    let _ = std::fs::remove_file(&partial);
    std::fs::write(&partial, bytes).map_err(|e| format!("cannot write {rel}: {e}"))?;
    std::fs::rename(&partial, dest).map_err(|e| {
        let _ = std::fs::remove_file(&partial);
        format!("cannot install {rel}: {e}")
    })
}

/// Copies the CLI to `dest`, a `.cjs` file in the run's private folder, so Node loads it as CommonJS whatever package
/// it sits in. The copy is created with `create_new`: a file already at that name is refused, never written through.
fn copy_cli(cli: &Path, dest: &Path) -> Result<(), String> {
    let prepare = |e: std::io::Error| format!("cannot prepare the GraphKit CLI: {e}");
    let mut source = std::fs::File::open(cli).map_err(prepare)?;
    let mut copy = std::fs::OpenOptions::new().write(true).create_new(true).open(dest).map_err(prepare)?;
    std::io::copy(&mut source, &mut copy).map(|_| ()).map_err(prepare)
}

/// The CLI command without its stdio. The CLI reads repositories the user only cloned and reads no credential variable
/// (its env reads are display and TypeScript watch settings, see graph-kit/bin/graph-kit.js), so the Loop's scrub applies.
fn cli_command(tools: &GraphTools, script: &Path, args: &[String]) -> Command {
    let mut cmd = Command::new(&tools.node);
    cmd.arg(script).args(args).env("GIT_TERMINAL_PROMPT", "0");
    strip_credential_env(&mut cmd);
    cmd
}

/// Runs `script` (the CLI copy in the run's folder) once with `args` under `timeout`. `cancel` stops it (its process
/// tree is killed) and the run returns [`CANCELLED`]. The CLI's stdout is discarded: the helper's stdout is its
/// protocol channel.
pub fn run_cli(tools: &GraphTools, script: &Path, args: &[String], timeout: Duration, cancel: &AtomicBool) -> Result<(), String> {
    let mut cmd = cli_command(tools, script, args);
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    // Its own process group, so the cancel/timeout kill reaches the generator's descendants too.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let spawned = cmd.spawn();
    let result = match spawned {
        Ok(mut child) => {
            let limits = Limits { timeout, cancel: Some(cancel), stdout_cap: None, stderr_keep: STDERR_KEPT, stop_on_stdout_end: false };
            let ran = run_capped(&mut child, &limits, |_| Ok(()));
            match ran.ending {
                Ending::Exited(status) if status.success() => Ok(()),
                Ending::Cancelled => Err(CANCELLED.into()),
                _ => {
                    // The text names the failure for the user; the generator's own message is for the log.
                    let tail = String::from_utf8_lossy(&ran.stderr);
                    let shown: String = tail.chars().rev().take(STDERR_SHOWN).collect::<Vec<_>>().into_iter().rev().collect();
                    if !shown.trim().is_empty() {
                        eprintln!("graph-kit: {}", shown.trim_end());
                    }
                    Err("the GraphKit generator failed".into())
                }
            }
        }
        Err(e) => Err(format!("cannot run the GraphKit generator: {e}")),
    };
    result
}

/// Which scan a mode runs and the file it leaves behind, as one function so the mode table is in one place.
fn run_mode(tools: &GraphTools, mode: &str, scan_code: &Path, scan_docs: &Path, paths: &Paths, scratch: &PrivateDir, out_given: bool, deadline: Instant, cancel: &AtomicBool) -> Result<PathBuf, String> {
    let code_args_for = || code_args(&scan_code.to_string_lossy(), &paths.code.to_string_lossy(), out_given);
    match mode {
        "code" => {
            run_cli(tools, &paths.script, &code_args_for(), left(deadline), cancel)?;
            Ok(paths.code.clone())
        }
        "memory" => {
            if !scan_docs.is_dir() {
                return Err("this project has no folder to scan for documents".into());
            }
            run_memory(tools, scan_docs, paths, deadline, cancel)?;
            Ok(paths.doc.clone())
        }
        "all" => {
            run_cli(tools, &paths.script, &code_args_for(), left(deadline), cancel)?;
            if !scan_docs.is_dir() {
                return Err("this project has no folder to scan for documents".into());
            }
            run_memory(tools, scan_docs, paths, deadline, cancel)?;
            let raw = std::fs::read_to_string(&paths.doc).map_err(|e| format!("cannot read the memory graph: {e}"))?;
            let (doc, chunks) = split_memory(&raw)?;
            scratch.write_new("doc-clean.json", &doc)?;
            scratch.write_new("chunks.json", &chunks)?;
            run_cli(
                tools,
                &paths.script,
                &[
                    "merge".into(),
                    paths.code.to_string_lossy().into_owned(),
                    paths.clean_doc.to_string_lossy().into_owned(),
                    paths.chunks.to_string_lossy().into_owned(),
                    "--out".into(),
                    paths.final_out.to_string_lossy().into_owned(),
                ],
                left(deadline),
                cancel,
            )?;
            Ok(paths.final_out.clone())
        }
        other => Err(format!("unknown graph mode: {other}")),
    }
}

fn run_memory(tools: &GraphTools, scan_docs: &Path, paths: &Paths, deadline: Instant, cancel: &AtomicBool) -> Result<(), String> {
    let args = ["memory".into(), scan_docs.to_string_lossy().into_owned(), "--out".into(), paths.doc.to_string_lossy().into_owned()];
    run_cli(tools, &paths.script, &args, left(deadline), cancel)
}

/// The time the generation has left. A run that starts after the deadline is cut at once, not given a fresh budget.
fn left(deadline: Instant) -> Duration {
    deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1))
}

/// The scratch files of one run, all inside the run's private [`PrivateDir`] folder.
struct Paths {
    script: PathBuf,
    code: PathBuf,
    doc: PathBuf,
    final_out: PathBuf,
    clean_doc: PathBuf,
    chunks: PathBuf,
}

/// Generates the graph of `spec` for the project at `root` and installs it. `tools` runs the CLI; `timeout` bounds the
/// whole generation, all of its CLI runs together (mode `all` runs two scans and a merge); `cancel` stops it. Errors
/// are the text the screen shows.
pub fn generate(root: &Path, tools: &GraphTools, spec: &GraphSpec, timeout: Duration, cancel: &AtomicBool) -> Result<GraphGenerated, String> {
    generate_in(&std::env::temp_dir(), root, tools, spec, timeout, cancel)
}

/// [`generate`] with the folder its scratch folder is made in. Production passes the temp dir; a test passes its own
/// folder, so it can see what a run leaves behind.
fn generate_in(base: &Path, root: &Path, tools: &GraphTools, spec: &GraphSpec, timeout: Duration, cancel: &AtomicBool) -> Result<GraphGenerated, String> {
    let mode = if spec.mode.is_empty() { "code" } else { spec.mode.as_str() };
    if checked_root(root).is_err() {
        return Err(NOT_USABLE.into());
    }
    // A worktree run writes into its own system/loop-runs folder, so the project's main graph is never replaced.
    let out_dir = match spec.out.as_deref() {
        Some(o) if !valid_out(o) => return Err("the graph output folder must be under system/loop-runs/".into()),
        Some(o) => root.join(o),
        None => root.join("system").join("graph"),
    };
    let out_dir = create_confined(root, &out_dir, spec.out.as_deref().unwrap_or("system/graph"))?;
    let target = match (spec.target.as_deref().map(str::trim).filter(|t| !t.is_empty()), spec.auto) {
        (Some(t), _) => Some(t.to_string()),
        (None, true) => default_auto_target(root),
        (None, false) => None,
    };
    let explicit = match target.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => {
            let p = resolve_existing(root, t).map_err(|e| e.message)?;
            if !p.is_dir() {
                return Err("the graph target is not a folder".into());
            }
            Some(p)
        }
        None => None,
    };
    let scan_code = explicit.clone().unwrap_or_else(|| root.to_path_buf());
    let scan_docs = explicit.unwrap_or_else(|| default_doc_root(root));
    let scratch = PrivateDir::create(base, "llmide-graph-run-")?;
    let in_run = |name: &str| scratch.path().join(name);
    let paths = Paths {
        script: in_run("graph-kit.cjs"),
        code: in_run("code.json"),
        doc: in_run("doc.json"),
        final_out: in_run("final.json"),
        clean_doc: in_run("doc-clean.json"),
        chunks: in_run("chunks.json"),
    };
    copy_cli(&tools.cli, &paths.script)?;
    let deadline = Instant::now() + timeout;
    let source = run_mode(tools, mode, &scan_code, &scan_docs, &paths, &scratch, spec.out.is_some(), deadline, cancel)?;
    let text = std::fs::read_to_string(&source).map_err(|e| format!("cannot read the generated graph: {e}"))?;
    let value: Value = serde_json::from_str(&text).map_err(|e| format!("the generator produced invalid JSON: {e}"))?;
    let nodes = value.get("nodes").and_then(|v| v.as_array()).map(|v| v.len()).unwrap_or(0);
    let edges = value.get("edges").and_then(|v| v.as_array()).map(|v| v.len()).unwrap_or(0);
    if mode == "memory" && nodes == 0 {
        return Err("This target has no .md/.txt documents to graph yet.".into());
    }
    let file = graph_rel(mode).rsplit('/').next().unwrap_or("graph.json");
    let rel = match spec.out.as_deref() {
        Some(o) => format!("{o}/{file}"),
        None => graph_rel(mode).to_string(),
    };
    // One graph per mode: a memory graph never replaces the code graph.
    write_atomic(&out_dir.join(file), text.as_bytes(), &rel)?;
    // The project's code graph also gets its markdown overview, which the core's project memory reads
    // (extension/graphkit/paths.mjs graphIndexFile). A Loop run's graph does not. Best effort: the graph is installed.
    if mode == "code" && spec.out.is_none() {
        if let Err(e) = write_index(tools, &paths, &source, &scratch, &out_dir, deadline, cancel) {
            eprintln!("graph-kit index: {e}");
        }
    }
    Ok(GraphGenerated { path: rel, nodes, edges })
}

/// Renders `system/graph/index.md` from the generated code graph and installs it atomically.
fn write_index(tools: &GraphTools, paths: &Paths, source: &Path, scratch: &PrivateDir, out_dir: &Path, deadline: Instant, cancel: &AtomicBool) -> Result<(), String> {
    let md = scratch.path().join("index.md");
    let args = ["index".into(), source.to_string_lossy().into_owned(), "--out".into(), md.to_string_lossy().into_owned()];
    run_cli(tools, &paths.script, &args, left(deadline), cancel)?;
    let text = std::fs::read(&md).map_err(|e| format!("cannot read the graph index: {e}"))?;
    write_atomic(&out_dir.join("index.md"), &text, "system/graph/index.md")
}

/// Runs a graph job the helper was asked for. The job's spec comes from its request; the result is a
/// [`GraphGenerated`] as JSON. The timeout is the job's own, from [`crate::loops::jobs::job_timeout_secs`].
pub fn run_graph_job(root: &Path, spec: Option<&GraphSpec>, tools: &GraphTools, timeout: Duration, cancel: &AtomicBool) -> Result<Value, FsError> {
    let Some(spec) = spec else {
        return Err(FsError { code: "loop_failed", message: "a graph job needs its graph spec".into() });
    };
    let generated = generate(root, tools, spec, timeout, cancel).map_err(|message| FsError { code: "loop_failed", message })?;
    to_value(&generated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("llmide-graph-core-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn each_mode_has_its_own_project_relative_graph() {
        assert_eq!(graph_rel("code"), "system/graph/graph-code.json");
        assert_eq!(graph_rel("memory"), "system/graph/graph-memory.json");
        assert_eq!(graph_rel("all"), "system/graph/graph-all.json");
        assert!(!Path::new(graph_rel("code")).is_absolute());
    }

    #[test]
    fn a_loop_run_scan_skips_call_edges_and_the_graph_screen_keeps_them() {
        assert_eq!(code_args("/repo", "/out.json", true), ["code", "/repo", "--out", "/out.json", "--no-calls"]);
        assert_eq!(code_args("/repo", "/out.json", false), ["code", "/repo", "--out", "/out.json"]);
    }

    #[test]
    fn only_loop_run_folders_are_valid_graph_outputs() {
        assert!(valid_out("system/loop-runs/r1/graph"));
        assert!(!valid_out("system/graph"));
        assert!(!valid_out("system/loop-runs/../x"));
        assert!(!valid_out("/abs"));
        assert!(!valid_out("system/loop-runs/a b"));
    }

    #[test]
    fn the_auto_target_is_the_only_repo_or_none() {
        let dir = scratch("target");
        std::fs::create_dir_all(dir.join("code/b")).unwrap();
        std::fs::create_dir_all(dir.join("code/a")).unwrap();
        assert_eq!(default_auto_target(&dir), None, "two repos need the screen's choice");
        std::fs::remove_dir_all(dir.join("code/b")).unwrap();
        assert_eq!(default_auto_target(&dir).as_deref(), Some("code/a"));
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(default_auto_target(&dir), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_child_of_code_is_not_a_scan_root() {
        let base = scratch("symlinked-child");
        let (root, outside) = (base.join("p"), base.join("outside"));
        std::fs::create_dir_all(root.join("code")).unwrap();
        std::fs::create_dir_all(outside.join("secret-repo")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("code/linked")).unwrap();
        assert_eq!(default_auto_target(&root), None, "a symlinked child is not the project's repo");
        assert_eq!(default_doc_root(&root), root.join("llm-doc"), "a symlinked child is not the doc root");
        std::fs::create_dir_all(root.join("code/real")).unwrap();
        assert_eq!(default_auto_target(&root).as_deref(), Some("code/real"));
        assert_eq!(default_doc_root(&root), root.join("code/real"));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn the_memory_split_keeps_the_chunks_out_of_the_document() {
        let raw = r#"{"nodes":[{"id":"a"}],"edges":[],"chunks":[{"id":"c"}],"docCount":1}"#;
        let (doc, chunks) = split_memory(raw).unwrap();
        let doc: Value = serde_json::from_slice(&doc).unwrap();
        assert!(doc.get("chunks").is_none() && doc.get("docCount").is_none());
        assert_eq!(doc["nodes"].as_array().unwrap().len(), 1);
        assert_eq!(serde_json::from_slice::<Value>(&chunks).unwrap()[0]["id"], "c");
        assert!(split_memory("not json").is_err());
    }

    #[test]
    fn an_atomic_write_replaces_the_graph_and_leaves_no_sibling() {
        let dir = scratch("atomic");
        let dest = dir.join("graph-code.json");
        std::fs::write(&dest, b"old").unwrap();
        write_atomic(&dest, b"new", "system/graph/graph-code.json").unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"new");
        let leftovers = std::fs::read_dir(&dir).unwrap().flatten().count();
        assert_eq!(leftovers, 1, "only the graph is left behind");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn an_output_folder_symlinked_out_of_the_project_is_refused() {
        let base = scratch("confine");
        let (root, outside) = (base.join("p"), base.join("outside"));
        std::fs::create_dir_all(root.join("system/loop-runs")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("system/loop-runs/r1")).unwrap();
        assert!(confine(&root, &root.join("system/loop-runs/r1")).is_err());
        std::fs::create_dir_all(root.join("system/loop-runs/r2")).unwrap();
        assert!(confine(&root, &root.join("system/loop-runs/r2")).is_ok());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_output_parent_is_refused_before_any_folder_is_created() {
        let base = scratch("create-confined");
        let (root, outside) = (base.join("p"), base.join("outside"));
        std::fs::create_dir_all(root.join("system")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("system/loop-runs")).unwrap();
        assert!(create_confined(&root, &root.join("system/loop-runs/r1"), "x").is_err());
        assert!(!outside.join("r1").exists());
        assert!(create_confined(&root, &root.join("system/graph"), "x").is_ok());
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// A fake Node: `sh` runs the copied CLI, which writes a one-node graph to its `--out` path.
    #[cfg(unix)]
    fn fake_tools(dir: &Path, body: &str) -> GraphTools {
        let cli = dir.join("fake-cli.js");
        std::fs::write(&cli, body).unwrap();
        GraphTools { node: PathBuf::from("/bin/sh"), cli }
    }

    #[cfg(unix)]
    const WRITES_ONE_NODE: &str = "out=\"\"\nwhile [ $# -gt 0 ]; do if [ \"$1\" = \"--out\" ]; then out=\"$2\"; fi; shift; done\nprintf '{\"nodes\":[{\"id\":\"a\"}],\"edges\":[]}' > \"$out\"\n";

    #[cfg(unix)]
    #[test]
    fn a_code_generation_installs_the_graph_under_system_graph() {
        let dir = scratch("generate");
        let tools = fake_tools(&dir, WRITES_ONE_NODE);
        let cancel = AtomicBool::new(false);
        let spec = GraphSpec { mode: "code".into(), ..GraphSpec::default() };
        let done = generate(&dir, &tools, &spec, Duration::from_secs(30), &cancel).unwrap();
        assert_eq!(done, GraphGenerated { path: "system/graph/graph-code.json".into(), nodes: 1, edges: 0 });
        assert!(dir.join("system/graph/graph-code.json").is_file());
        assert!(dir.join("system/graph/index.md").is_file(), "the project's code graph gets its overview for the core's project memory");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The overview is best effort: a failing `index` step never fails a generation whose graph is installed.
    #[cfg(unix)]
    #[test]
    fn a_failed_index_step_still_installs_the_graph() {
        let dir = scratch("index-fails");
        let body = format!("if [ \"$1\" = index ]; then exit 4; fi\n{WRITES_ONE_NODE}");
        let tools = fake_tools(&dir, &body);
        let cancel = AtomicBool::new(false);
        let spec = GraphSpec { mode: "code".into(), ..GraphSpec::default() };
        assert_eq!(generate(&dir, &tools, &spec, Duration::from_secs(30), &cancel).unwrap().nodes, 1);
        assert!(dir.join("system/graph/graph-code.json").is_file());
        assert!(!dir.join("system/graph/index.md").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_cancelled_run_reports_cancellation_not_a_generator_failure() {
        let dir = scratch("cancel");
        let tools = fake_tools(&dir, "sleep 30\n");
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&cancel);
        let stopper = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            flag.store(true, Ordering::SeqCst);
        });
        let started = std::time::Instant::now();
        let outcome = run_cli(&tools, &tools.cli, &[], Duration::from_secs(60), &cancel);
        stopper.join().unwrap();
        assert_eq!(outcome.unwrap_err(), CANCELLED);
        assert!(started.elapsed() < Duration::from_secs(20), "the cancel killed the child");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_generator_is_reported_as_a_failure() {
        let dir = scratch("fail");
        let tools = fake_tools(&dir, "exit 3\n");
        let cancel = AtomicBool::new(false);
        assert_eq!(run_cli(&tools, &tools.cli, &[], Duration::from_secs(30), &cancel).unwrap_err(), "the GraphKit generator failed");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A Loop run's graph (an `out` folder) is scanned without call edges; the Graph screen's own graph keeps them.
    #[cfg(unix)]
    #[test]
    fn a_loop_run_graph_is_scanned_without_call_edges() {
        let dir = scratch("no-calls");
        std::fs::create_dir_all(dir.join("system/loop-runs/r1")).unwrap();
        let args_file = dir.join("args.txt");
        let body = format!("printf '%s\\n' \"$@\" > '{}'\n{}", args_file.display(), WRITES_ONE_NODE);
        let tools = fake_tools(&dir, &body);
        let cancel = AtomicBool::new(false);
        let loop_spec = GraphSpec { mode: "code".into(), out: Some("system/loop-runs/r1/graph".into()), ..GraphSpec::default() };
        generate(&dir, &tools, &loop_spec, Duration::from_secs(30), &cancel).unwrap();
        assert!(std::fs::read_to_string(&args_file).unwrap().lines().any(|a| a == "--no-calls"));
        assert!(!dir.join("system/loop-runs/r1/graph/index.md").exists() && !dir.join("system/graph/index.md").exists(), "a Loop run writes no overview");
        let screen_spec = GraphSpec { mode: "code".into(), ..GraphSpec::default() };
        generate(&dir, &tools, &screen_spec, Duration::from_secs(30), &cancel).unwrap();
        assert!(!std::fs::read_to_string(&args_file).unwrap().lines().any(|a| a == "--no-calls"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The timeout is one budget for the whole job: mode `all` (a scan, a memory scan and a merge) cannot take three
    /// budgets, so its second scan is cut when the first two used up the time.
    #[cfg(unix)]
    #[test]
    fn the_timeout_bounds_the_whole_all_generation() {
        let dir = scratch("deadline");
        std::fs::create_dir_all(dir.join("llm-doc")).unwrap();
        let tools = fake_tools(&dir, &format!("sleep 0.6\n{WRITES_ONE_NODE}"));
        let cancel = AtomicBool::new(false);
        let spec = GraphSpec { mode: "all".into(), ..GraphSpec::default() };
        let started = std::time::Instant::now();
        let outcome = generate(&dir, &tools, &spec, Duration::from_secs(1), &cancel);
        assert_eq!(outcome.unwrap_err(), "the GraphKit generator failed");
        assert!(started.elapsed() < Duration::from_millis(1900), "three 0.6 s runs cannot fit a 1 s budget");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A run's scratch folder is private (`drwx------`), new for every run, and gone once the run ends. The fake CLI
    /// records its own script path and the mode of that script's folder, since the folder is removed afterwards.
    #[cfg(unix)]
    #[test]
    fn each_run_gets_a_private_folder_that_is_removed_after() {
        let base = scratch("private-folder");
        let (bin, runs, root) = (base.join("bin"), base.join("runs"), base.join("project"));
        for dir in [&bin, &runs, &root] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let (seen, mode) = (base.join("seen.txt"), base.join("mode.txt"));
        let body = format!(
            "printf '%s' \"$0\" > '{}'\nls -ld \"$(dirname \"$0\")\" > '{}'\n{WRITES_ONE_NODE}",
            seen.display(),
            mode.display()
        );
        let tools = fake_tools(&bin, &body);
        let cancel = AtomicBool::new(false);
        let spec = GraphSpec { mode: "code".into(), ..GraphSpec::default() };
        let mut run_dirs = Vec::new();
        for _ in 0..2 {
            generate_in(&runs, &root, &tools, &spec, Duration::from_secs(30), &cancel).unwrap();
            let script = PathBuf::from(std::fs::read_to_string(&seen).unwrap());
            let run_dir = script.parent().unwrap().to_path_buf();
            assert!(std::fs::read_to_string(&mode).unwrap().starts_with("drwx------"), "the run folder is 0700");
            assert_eq!(run_dir.parent(), Some(runs.as_path()), "the run folder is made under the given base");
            assert!(!run_dir.exists(), "the run folder is removed when the run ends");
            run_dirs.push(run_dir);
        }
        assert_ne!(run_dirs[0], run_dirs[1], "every run gets a new folder name");
        assert_eq!(std::fs::read_dir(&runs).unwrap().count(), 0, "no scratch is left behind");
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// Old runs used predictable names in the shared temp dir. A file or symlink planted at those names is never
    /// written through or removed, because the run never uses those names.
    #[cfg(unix)]
    #[test]
    fn a_file_planted_at_the_old_scratch_names_is_never_touched() {
        let base = scratch("planted");
        let (bin, runs, root) = (base.join("bin"), base.join("runs"), base.join("project"));
        for dir in [&bin, &runs, &root] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let victim = base.join("victim.txt");
        std::fs::write(&victim, b"keep").unwrap();
        let pid = std::process::id();
        for n in 0..8 {
            std::os::unix::fs::symlink(&victim, runs.join(format!("llmide-graphkit-{pid}-{n}.cjs"))).unwrap();
        }
        let tools = fake_tools(&bin, WRITES_ONE_NODE);
        let cancel = AtomicBool::new(false);
        let spec = GraphSpec { mode: "code".into(), ..GraphSpec::default() };
        generate_in(&runs, &root, &tools, &spec, Duration::from_secs(30), &cancel).unwrap();
        assert_eq!(std::fs::read(&victim).unwrap(), b"keep");
        assert_eq!(std::fs::read_link(runs.join(format!("llmide-graphkit-{pid}-0.cjs"))).unwrap(), victim);
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// A failed run removes its scratch folder too, so an error leaves nothing behind.
    #[cfg(unix)]
    #[test]
    fn a_failed_run_leaves_no_scratch_folder() {
        let base = scratch("failed-cleanup");
        let (bin, runs, root) = (base.join("bin"), base.join("runs"), base.join("project"));
        for dir in [&bin, &runs, &root] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let tools = fake_tools(&bin, "exit 3\n");
        let cancel = AtomicBool::new(false);
        let spec = GraphSpec { mode: "code".into(), ..GraphSpec::default() };
        let outcome = generate_in(&runs, &root, &tools, &spec, Duration::from_secs(30), &cancel);
        assert_eq!(outcome.unwrap_err(), "the GraphKit generator failed");
        assert_eq!(std::fs::read_dir(&runs).unwrap().count(), 0, "the failed run removed its folder");
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// A scratch file is created new: a symlink already at its name is refused and its target is left alone.
    #[cfg(unix)]
    #[test]
    fn a_scratch_write_refuses_a_planted_symlink() {
        let base = scratch("write-new");
        let run = PrivateDir::create(&base, "t-").unwrap();
        let victim = base.join("victim.txt");
        std::fs::write(&victim, b"keep").unwrap();
        let planted = run.path().join("chunks.json");
        std::os::unix::fs::symlink(&victim, &planted).unwrap();
        assert!(run.write_new("chunks.json", b"attack").is_err());
        assert_eq!(std::fs::read(&victim).unwrap(), b"keep");
        drop(run);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn the_cli_gets_no_credential_env_but_keeps_ordinary_ones() {
        std::env::set_var("LLMIDE_GRAPH_TEST_TOKEN", "secret");
        let tools = GraphTools { node: PathBuf::from("node"), cli: PathBuf::from("cli.js") };
        let cmd = cli_command(&tools, Path::new("cli.js"), &[]);
        std::env::remove_var("LLMIDE_GRAPH_TEST_TOKEN");
        let removed: Vec<String> = cmd.get_envs().filter(|(_, v)| v.is_none()).map(|(k, _)| k.to_string_lossy().into_owned()).collect();
        assert!(removed.contains(&"LLMIDE_GRAPH_TEST_TOKEN".to_string()));
        assert!(!removed.contains(&"PATH".to_string()));
        assert!(cmd.get_envs().any(|(k, v)| k == "GIT_TERMINAL_PROMPT" && v.is_some()));
    }
}
