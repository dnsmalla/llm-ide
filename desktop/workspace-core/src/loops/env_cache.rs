//! Environment cache for Factory runs.
//!
//! Every Factory run works in a brand-new git worktree, so a project whose tests need an installed environment (a
//! Python `.venv`, `node_modules`) would rebuild it from scratch for every run. A loop can declare
//! `config.envCache = { keyFiles, setup, paths }` in `system/loop.json`:
//!
//! - `keyFiles`: manifest files (`requirements.txt`, `package-lock.json`, ...) whose bytes, together with `setup`, make
//!   the cache key. A changed manifest is a new key, so a stale environment is never reused.
//! - `setup`: the command that builds the environment in the worktree. It is ONE MORE COMMAND IN THE LOOP'S NATIVE
//!   APPROVAL (`loop_approval.rs` lists it under `ENV_CACHE_STAGE_ID`, pinned to its SHA-256 like every other
//!   command), and it runs only on a cache miss.
//! - `paths`: what `setup` produces, relative to the worktree (`.venv`, `node_modules`).
//!
//! A hit is a plain file copy made by the host itself (no shell, no approval needed). Each run gets its OWN copy, never
//! a link to one shared folder, so two runs in parallel cannot disturb each other's environment. Text files that name
//! the folder the environment was built in (a venv's script shebangs, `pyvenv.cfg`, `.pth` files) are rewritten to the
//! new worktree, because a venv is not relocatable without it.
//!
//! A prepared environment is also put to use: while the run is alive, every stage command started in its worktree gets
//! the environment's `bin` folders (`.venv/bin`, `node_modules/.bin`) first on `PATH` and `VIRTUAL_ENV` set
//! (`apply_env`), so `make test` runs the cached `pytest`, not whichever one the machine has.
//!
//! The cache lives in `<project>/system/loop-env-cache/<key>/`, outside every worktree, and at most `MAX_KEYS_KEPT`
//! keys are kept (least recently used go first).

use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::loops::exec::{run_command_cancellable, ShellEnv, StageRun};
use crate::loops::spec::{read_loop_json, work_root};
use crate::paths::checked_root;

mod files;
mod store;
mod use_env;

use self::files::*;
use self::store::*;
use self::use_env::*;

// The crate API lives in the root; these are the two submodule items a host or a test reaches by path.
pub use self::store::save;
pub use self::use_env::{apply_env, forget_env_use};

/// The reserved stage id under which the setup command is approved. A real stage must not use it.
pub const ENV_CACHE_STAGE_ID: &str = "__env_cache_setup__";
pub const ENV_CACHE_STAGE_NAME: &str = "Set up environment";

const MAX_KEY_FILES: usize = 16;
const MAX_PATHS: usize = 8;
const MAX_KEY_FILE_BYTES: u64 = 8 * 1024 * 1024;
const DEFAULT_SETUP_TIMEOUT_SECS: u64 = 30 * 60;
const OUTPUT_TAIL_CHARS: usize = 4000;

/// A plain relative path inside the worktree: no `..`, no root, no `\`, never `.git` or `.factory`.
fn safe_rel(rel: &str, what: &str) -> Result<String, String> {
    let t = rel.trim();
    if t.is_empty() || t.len() > 200 || t.contains('\0') || t.contains('\\') {
        return Err(format!("envCache.{what}: “{}” is not a usable path", display(t)));
    }
    let p = Path::new(t);
    if p.is_absolute() {
        return Err(format!("envCache.{what}: “{t}” must be relative to the repository"));
    }
    let mut parts: Vec<&str> = Vec::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::Normal(s) => parts.push(s.to_str().ok_or_else(|| format!("envCache.{what}: “{t}” is not valid text"))?),
            _ => return Err(format!("envCache.{what}: “{t}” must stay inside the repository")),
        }
    }
    match parts.first() {
        None => Err(format!("envCache.{what}: “{t}” is empty")),
        Some(&".git") | Some(&".factory") => Err(format!("envCache.{what}: “{t}” is reserved")),
        _ => Ok(parts.join("/")),
    }
}

fn display(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).take(80).collect()
}

fn string_list(v: Option<&serde_json::Value>, what: &str, max: usize) -> Result<Vec<String>, String> {
    let arr = v.and_then(|x| x.as_array()).ok_or_else(|| format!("envCache.{what} must be a list"))?;
    if arr.is_empty() || arr.len() > max {
        return Err(format!("envCache.{what} needs between 1 and {max} entries"));
    }
    let mut out: Vec<String> = Vec::new();
    for item in arr {
        let rel = safe_rel(item.as_str().ok_or_else(|| format!("envCache.{what} holds a non-text entry"))?, what)?;
        if !out.contains(&rel) {
            out.push(rel);
        }
    }
    Ok(out)
}

pub fn parse_spec(raw: &serde_json::Value) -> Result<EnvCacheSpec, String> {
    if !raw.is_object() {
        return Err("envCache must be an object with keyFiles, setup and paths".into());
    }
    let setup = raw.get("setup").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
    if setup.is_empty() {
        return Err("envCache.setup is empty".into());
    }
    let key_files = string_list(raw.get("keyFiles"), "keyFiles", MAX_KEY_FILES)?;
    let paths = string_list(raw.get("paths"), "paths", MAX_PATHS)?;
    Ok(EnvCacheSpec { key_files, setup, paths })
}

/// The loop's `config.envCache`, or `None` when it declares none. A declared but invalid one is an error, never a
/// silent skip: a typo must not quietly turn the cache off.
pub fn read_spec(root: &Path, loop_id: &str) -> Result<Option<EnvCacheSpec>, String> {
    let v = read_loop_json(root)?;
    let loops = v.get("loops").and_then(|x| x.as_array()).ok_or("system/loop.json has no loops")?;
    let l = loops.iter().find(|l| l.get("id").and_then(|x| x.as_str()) == Some(loop_id)).ok_or("that loop is not in system/loop.json")?;
    match l.get("config").and_then(|c| c.get("envCache")) {
        None => Ok(None),
        Some(raw) if raw.is_null() => Ok(None),
        Some(raw) => parse_spec(raw).map(Some),
    }
}

pub fn cache_root(project: &Path) -> PathBuf {
    project.join("system").join("loop-env-cache")
}

/// SHA-256 over the setup command, the declared paths, this OS and CPU, and every key file (path and bytes; a missing
/// file counts as absent). The key is a hex string, so it is also a safe folder name.
pub fn cache_key(work: &Path, spec: &EnvCacheSpec) -> Result<String, String> {
    let mut h = Sha256::new();
    h.update(b"llmide-env-cache-v1\0");
    h.update(std::env::consts::OS.as_bytes());
    h.update([0]);
    h.update(std::env::consts::ARCH.as_bytes());
    h.update([0]);
    h.update(spec.setup.as_bytes());
    h.update([0]);
    for p in &spec.paths {
        h.update(p.as_bytes());
        h.update([0]);
    }
    h.update([1]);
    for rel in &spec.key_files {
        h.update(rel.as_bytes());
        h.update([0]);
        let path = work.join(rel);
        match std::fs::symlink_metadata(&path) {
            Ok(m) if m.is_file() => {
                if m.len() > MAX_KEY_FILE_BYTES {
                    return Err(format!("envCache key file {rel} is larger than 8 MiB"));
                }
                let bytes = std::fs::read(&path).map_err(|e| format!("cannot read key file {rel}: {e}"))?;
                h.update((bytes.len() as u64).to_le_bytes());
                h.update(&bytes);
            }
            Ok(_) => return Err(format!("envCache key file {rel} is not a regular file")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => h.update(b"absent"),
            Err(e) => return Err(format!("cannot read key file {rel}: {e}")),
        }
        h.update([0]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn tail(s: &str) -> String {
    let n = s.chars().count();
    if n <= OUTPUT_TAIL_CHARS { s.to_string() } else { s.chars().skip(n - OUTPUT_TAIL_CHARS).collect() }
}

/// Written under `.factory/` (never tracked: the worktree refuses tracked `.factory` entries) when this host restored or
/// built the environment in a worktree.
const PREPARED_MARKER: &str = ".factory/env-prepared";

fn write_prepared_marker(worktree: &Path) {
    let dir = worktree.join(".factory");
    if std::fs::symlink_metadata(&dir).map(|m| m.file_type().is_symlink()).unwrap_or(false) {
        return;
    }
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(worktree.join(PREPARED_MARKER), b"prepared by LLM-IDE\n");
}

fn has_prepared_marker(worktree: &Path) -> bool {
    std::fs::symlink_metadata(worktree.join(PREPARED_MARKER)).map(|m| m.is_file()).unwrap_or(false)
}

/// What `loop_env_prepare` did. `status`: `none` (no envCache), `present` (every path already exists in the worktree),
/// `restored` (copied from the cache), `built` (setup ran), `failed` (setup did not succeed; `output` has its tail).
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EnvPrepare {
    pub status: &'static str,
    pub message: String,
    pub key: Option<String>,
    pub output: Option<String>,
}

impl EnvPrepare {
    fn of(status: &'static str, message: impl Into<String>, key: Option<String>) -> Self {
        EnvPrepare { status, message: message.into(), key, output: None }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnvCacheSpec {
    pub key_files: Vec<String>,
    pub setup: String,
    pub paths: Vec<String>,
}

/// What `prepare_with` calls into. The core owns the cache; the host supplies what is specific to it: the native
/// approval gate and its own stage runner (exit gate, live output, cancel registry).
pub struct SetupHooks<'a> {
    /// Called first, before anything is read or restored. The host clears a Stop left over from an earlier prepare.
    pub begin: &'a dyn Fn(),
    /// Called only on a cache miss, just before the setup command runs, with the canonical project root and the
    /// Loop working folder. An error aborts before any command runs. The host checks its approval here, so a hit
    /// (which runs no command) needs no approval.
    pub authorize: &'a dyn Fn(&EnvCacheSpec, &Path, &Path) -> Result<(), String>,
    /// Runs the setup command in the worktree (the host passes its stage runner).
    pub run: &'a dyn Fn(&Path, &str, Option<u64>) -> Result<StageRun, String>,
}

/// The canonical project root and the Loop working folder: the pair an approval is bound to.
fn project_and_work(root: &Path) -> Result<(PathBuf, PathBuf), String> {
    let project = checked_root(root).map_err(|e| e.message)?;
    let work = std::fs::canonicalize(work_root(&project)).map_err(|e| format!("cannot resolve the Loop working folder: {e}"))?;
    Ok((project, work))
}

fn prepare_inner(root: &Path, worktree: &Path, loop_id: &str, timeout_secs: Option<u64>, hooks: &SetupHooks<'_>) -> Result<EnvPrepare, String> {
    let Some(spec) = read_spec(root, loop_id)? else {
        return Ok(EnvPrepare::of("none", "No environment cache is set for this loop.", None));
    };
    let (project, work) = project_and_work(root)?;
    // A Stop pressed during an earlier prepare must not make this one (a Resume of the same run) cancel at once.
    (hooks.begin)();
    if spec.paths.iter().all(|p| entry_exists(&worktree.join(p))) {
        return Ok(EnvPrepare::of("present", "The environment is already in the worktree.", None));
    }
    let key = cache_key(worktree, &spec)?;
    let short = key[..12].to_string();
    let mut note = String::new();
    match restore_classified(&project, worktree, &spec, &key) {
        Ok(true) => return Ok(EnvPrepare::of("restored", format!("Environment restored from the cache ({short})."), Some(key))),
        Ok(false) => {}
        Err(e) if e.entry_is_bad() => {
            // A bad entry would fail every later run with this key, so drop it and fall through to a normal miss.
            evict(&project, &key);
            note = format!(" The cached environment ({short}) could not be restored and was discarded: {}", e.message());
        }
        Err(e) => {
            // The worktree (symlinked parent, full disk) is at fault, not the entry: keep it for the next run.
            note = format!(" The cached environment ({short}) could not be restored here and was kept: {}", e.message());
        }
    }
    (hooks.authorize)(&spec, &project, &work)?;
    // Only what setup itself creates may be undone on failure, so remember what was absent before it ran.
    let absent: Vec<&String> = spec.paths.iter().filter(|p| !entry_exists(&worktree.join(p))).collect();
    let run = (hooks.run)(worktree, &spec.setup, Some(timeout_secs.unwrap_or(DEFAULT_SETUP_TIMEOUT_SECS)))?;
    let output = tail(&format!("{}{}", run.stdout, run.stderr));
    if run.cancelled || run.timed_out || run.exit_code != Some(0) {
        let why = if run.cancelled { "was cancelled" } else if run.timed_out { "timed out" } else { "failed" };
        let mut message = format!("The environment setup {why}.{note}");
        // A half-built environment must not look ready to the next prepare (failed runs keep their worktree).
        if let Err(e) = remove_created(worktree, &absent) {
            message.push_str(&format!(" The half-built environment could not be removed: {e}"));
        }
        return Ok(EnvPrepare { status: "failed", message, key: Some(key), output: Some(output) });
    }
    match save(&project, worktree, &spec, &key) {
        Ok(()) => Ok(EnvPrepare { status: "built", message: format!("Environment built and cached ({short}).{note}"), key: Some(key), output: Some(output) }),
        Err(e) => Ok(EnvPrepare { status: "built", message: format!("Environment built; it could not be cached: {e}{note}"), key: Some(key), output: Some(output) }),
    }
}



/// Makes the run's environment ready before its first stage: restored from the cache on a hit, built by the setup
/// command on a miss (after `hooks.authorize`), and put to use for the run's stage commands. The setup command is
/// never run without `hooks.authorize` passing.
pub fn prepare_with(root: &Path, worktree: &Path, loop_id: &str, timeout_secs: Option<u64>, hooks: &SetupHooks<'_>) -> Result<EnvPrepare, String> {
    let prepared = prepare_inner(root, worktree, loop_id, timeout_secs, hooks)?;
    let spec = read_spec(root, loop_id)?;
    match (prepared.status, spec) {
        // Restored or built by this host just now: put it to use, and mark the worktree so a resumed run can again.
        ("restored" | "built", Some(spec)) => {
            write_prepared_marker(worktree);
            register_env_use(worktree, &spec);
        }
        // Already there: only an environment this host prepared (the marker) goes on PATH. A `node_modules/.bin` the
        // repository itself committed was never approved, so it must not shadow the tools an approved command runs.
        ("present", Some(spec)) if has_prepared_marker(worktree) => register_env_use(worktree, &spec),
        _ => forget_env_use(worktree),
    }
    Ok(prepared)
}

/// `prepare_with` with the core's own stage runner and no approval check: the setup command runs on a miss, and the
/// caller must have approved it already. The desktop host does not use this; it goes through `prepare_with` and its
/// gate. `_run_id` is kept so the signature matches the host's keyed runs; the core keys nothing by run id.
pub fn prepare(root: &Path, worktree: &Path, _run_id: &str, loop_id: &str, timeout_secs: Option<u64>, env: &ShellEnv, cancel: &AtomicBool) -> Result<EnvPrepare, String> {
    let begin = || cancel.store(false, Ordering::SeqCst);
    let authorize = |_: &EnvCacheSpec, _: &Path, _: &Path| -> Result<(), String> { Ok(()) };
    let run = |work: &Path, command: &str, timeout: Option<u64>| run_command_cancellable(work, command, env, timeout, None, cancel);
    prepare_with(root, worktree, loop_id, timeout_secs, &SetupHooks { begin: &begin, authorize: &authorize, run: &run })
}

#[cfg(test)]
mod tests;
