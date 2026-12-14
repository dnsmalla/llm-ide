//! Self-Heal fix runs, host side (plan B).
//!
//! Every command refuses unless `self_heal::enabled()` (on by default in a debug build, opt-in with
//! `LLMIDE_SELF_HEAL=1` in a release build). The webview drives one manual run:
//! 1. the core picks the batch (`POST /kb/self-heal/runs`);
//! 2. `self_heal_prepare` adds a fresh git worktree of the source checkout at
//!    `<data dir>/self-heal/loop-worktrees/<run id>` (the `loop-worktrees` segment is what the core's Loop agent
//!    accepts) on branch `self-heal/<run id>`, and writes `.self-heal/BATCH.md` there;
//! 3. the core's Loop agent (`POST /kb/loop/agent-run`) edits the worktree;
//! 4. `self_heal_verify` reads the answered batch, reverts the verifier's own files, notes whether a diff is left, and
//!    runs the SOURCE CHECKOUT's `scripts/self-heal-verify.sh` (`make regression`) in the worktree;
//! 5. `self_heal_diff` / `self_heal_apply` show and apply exactly the reviewed patch to the source checkout (never a
//!    commit); `self_heal_remove` removes the worktree and its branch.
//!
//! The webview names a run id only, never a path or a command. Git runs directly (`loop_runner::git_command`, the
//! GIT_* overrides stripped) with `git::base_args()` (hooks, fsmonitor, pager, external diff and credential helpers
//! off). The hardened Explorer runner (`git::run_git_opts`) is not used: its config allowlist refuses this repo's own
//! config (`core.hookspath` from setup.sh), and the source checkout is the developer's own repository.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::AtomicBool;

use serde::Serialize;

pub const BATCH_REL: &str = ".self-heal/BATCH.md";
const BATCH_MAX: usize = 1024 * 1024;
/// The Mac's Verify stage budget: a cold `make regression` builds graph-kit in release mode.
const VERIFY_TIMEOUT_SECS: u64 = 5_400;
const OUTPUT_TAIL: usize = 4_000;
const DIFF_TEXT_MAX: usize = 2 * 1024 * 1024;
/// Never part of a proposal: the batch, the submodule copies and the borrowed dependencies.
// `**/node_modules` alone matches the folder, not the files under it: a glob pathspec must match the whole path.
const EXCLUDES: &[&str] = &[":(exclude).self-heal", ":(exclude).skills", ":(exclude)graph-kit", ":(exclude,glob)**/node_modules/**"];

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Prepared {
    pub main_repo: String,
    pub worktree_path: String,
    pub branch: String,
    pub base_commit: String,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    /// The checkout moved since the fix was checked (its HEAD differs from the worktree's base, or another tracked file has edits).
    pub drifted: bool,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Verified {
    /// The answered `.self-heal/BATCH.md` (the core parses it), at most 1 MiB.
    pub batch: String,
    pub passed: bool,
    pub timed_out: bool,
    /// The worktree differs from its base outside the excluded paths (measured before the verify run).
    pub has_changes: bool,
    /// Protected paths the agent touched, reverted before anything was judged.
    pub reverted: Vec<String>,
    pub output: String,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProposalDiff {
    /// The text diff the page shows (binary changes read "Binary files differ"), at most 2 MiB.
    pub text: String,
    pub truncated: bool,
    /// sha256 of the `--binary` patch this text was derived from: Apply applies only that patch.
    pub patch_id: String,
    /// Paths in the staged patch, for the reviewer's file list.
    pub files: Vec<String>,
    /// Existing test files (see `is_test_path`) the patch modifies or deletes. Newly added tests are not listed.
    /// The reviewer is warned, nothing is reverted.
    pub existing_tests: Vec<String>,
}

/// A run id is the core's lowercase uuid: it becomes a folder and a branch name, so nothing else is accepted.
pub fn valid_run_id(id: &str) -> bool {
    id.len() == 36
        && id.char_indices().all(|(i, c)| if matches!(i, 8 | 13 | 18 | 23) { c == '-' } else { c.is_ascii_digit() || ('a'..='f').contains(&c) })
}

/// The verifier's own files: every file that configures a gate `make regression` runs, so an edit to one can never
/// make the gate pass by weakening it. Not protected on purpose: test files (a fix may change them; the UI warns,
/// see `is_test_path`), source, and Cargo (`make regression` never runs cargo).
/// - `makefile`, `gnumakefile`, `*.mk`: the gate targets themselves. GNU make reads `GNUmakefile` before `makefile` before
///   `Makefile`, so every spelling is protected.
/// - `scripts/` (any depth), `*.sh`: `self-heal-verify.sh`, the ratchet, conformance and the desktop check scripts.
/// - `package.json`, `package-lock.json`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `bunfig.toml`: the npm/yarn/bun scripts and
///   the pinned installs they run with.
/// - `pyproject.toml`: the Python tool settings (pytest, ruff, build backend) the Python checks run with.
/// - `.husky/`: git hooks that run the checks before a commit or push.
/// - `eslint*.config.*`, `.eslintrc*`: the ESLint configs `lint-ui` and the extension lint run with.
/// - `tsconfig*.json`: the type-check configs `typecheck-desktop` and the UI type-check run with.
/// - `.github/`, `.gitlab/`, `.gitlab-ci.yml`: CI configuration.
/// - `capabilities/*.json` (desktop Tauri permission grants): `check:security` (`check-capabilities.mjs`) reads them.
/// - `build.rs`, `.cargo/`, `.githooks/`, `vite|vitest|jest|playwright.config.*`, `pytest.ini`, `conftest.py`: build
///   hooks and test-runner configs the checks load.
///
/// `scripts/ui-lint-baseline.json` is under `scripts/`, so it is covered there.
///
/// NOTE: the match is on the ASCII-lowercased path. macOS volumes are case-insensitive by default, so `Package.JSON`,
/// `.SH` or `Scripts/` are the same files as the listed names, and a case-sensitive match lets an agent edit them.
pub fn protected(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let path = lower.as_str();
    let name = path.rsplit('/').next().unwrap_or(path);
    let dirs = &path.split('/').collect::<Vec<&str>>()[..path.matches('/').count()];
    let in_dir = |dir: &str| dirs.contains(&dir);
    matches!(name, "makefile" | "gnumakefile")
        || name.ends_with(".mk")
        || in_dir("scripts")
        || name.ends_with(".sh")
        || matches!(
            name,
            "package.json" | "package-lock.json" | ".npmrc" | ".yarnrc" | ".yarnrc.yml" | "bunfig.toml" | "pyproject.toml"
        )
        // Run on the user's next commit, checkout or editor action, outside any check that would catch them.
        || matches!(name, ".pre-commit-config.yaml" | "lefthook.yml" | "lefthook.yaml" | ".envrc" | ".gitmodules")
        || (in_dir(".vscode") && name == "tasks.json")
        || in_dir(".husky")
        || (name.starts_with("eslint") && name.contains(".config."))
        || name.starts_with(".eslintrc")
        || (name.starts_with("tsconfig") && name.ends_with(".json"))
        || in_dir(".github")
        || in_dir(".gitlab")
        || name == ".gitlab-ci.yml"
        || (in_dir("capabilities") && name.ends_with(".json"))
        // Build hooks and test-runner configs `make regression` loads: each can make a failing check pass.
        || name == "build.rs"
        || in_dir(".cargo")
        || in_dir(".githooks")
        || (["vite", "vitest", "jest", "playwright"].iter().any(|t| name.starts_with(&format!("{t}.config."))))
        || matches!(name, "pytest.ini" | "conftest.py")
}

/// Test files by convention: a `tests/` or `test/` folder, `*.test.*`, `*.spec.*`, `*_test.*`, `*_tests.rs`.
/// Only used to warn the reviewer about existing tests a patch changes; never to block a change.
pub fn is_test_path(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let dirs = &path.split('/').collect::<Vec<&str>>()[..path.matches('/').count()];
    dirs.iter().any(|d| *d == "tests" || *d == "test")
        || name.contains(".test.")
        || name.contains(".spec.")
        || name.contains("_test.")
        || name.ends_with("_tests.rs")
}

fn git(dir: &Path, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>, String> {
    crate::loop_runner::guard_repo(dir)?;
    let mut cmd = crate::loop_runner::git_command();
    cmd.args(args)
        .current_dir(crate::fsutil::plain_path(dir))
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("cannot run git: {e}"))?;
    if let (Some(data), Some(mut stdin)) = (input, child.stdin.take()) {
        // Written on its own thread so a git that exits early cannot block us (Rust ignores SIGPIPE: EPIPE is an Err).
        let data = data.to_vec();
        std::thread::spawn(move || {
            let _ = stdin.write_all(&data);
        });
    }
    let out = child.wait_with_output().map_err(|e| format!("git failed: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("git {} failed: {}", args.first().copied().unwrap_or(""), err.lines().next().unwrap_or("unknown error")));
    }
    Ok(out.stdout)
}

fn text(bytes: Vec<u8>) -> String {
    String::from_utf8_lossy(&bytes).trim().to_string()
}

/// The source checkout a run fixes: holds the core, is the top of a MAIN git checkout (the Loop agent accepts only
/// a worktree under `<root>/.git/worktrees`). Canonical.
pub fn checked_source(root: &Path) -> Result<PathBuf, String> {
    let root = root.canonicalize().map_err(|e| format!("cannot resolve the source checkout: {e}"))?;
    if !root.join("extension").join("server.mjs").is_file() {
        return Err(format!("{} has no extension/server.mjs", root.display()));
    }
    if !root.join(".git").is_dir() {
        return Err("the source checkout must be a main git checkout (its .git is a folder)".into());
    }
    let top = PathBuf::from(text(git(&root, &["rev-parse", "--show-toplevel"], None)?));
    if top.canonicalize().ok().as_deref() != Some(root.as_path()) {
        return Err("the source checkout is not the top of its git repository".into());
    }
    Ok(root)
}

/// The root the core runs from in this debug build (the repo checkout or the source-checkout backend).
fn source_root() -> Result<PathBuf, String> {
    let rt = crate::core_host::runtime_for(&crate::prefs::launch())?;
    if rt.mode == "bundled" {
        return Err("Self-Heal needs a source checkout, and this app runs its bundled core".into());
    }
    checked_source(&rt.root)
}

fn worktrees_dir() -> Result<PathBuf, String> {
    Ok(crate::fsutil::desktop_data_dir()?.join("self-heal").join("loop-worktrees"))
}

pub fn prepare_in(main: &Path, dir: &Path, run_id: &str, batch: &str) -> Result<Prepared, String> {
    if !valid_run_id(run_id) {
        return Err("invalid run id".into());
    }
    if batch.trim().is_empty() || batch.len() > BATCH_MAX {
        return Err("the batch is empty or larger than 1 MiB".into());
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create the Self-Heal worktree folder: {e}"))?;
    let wt = dir.join(run_id);
    if wt.exists() {
        return Err("that run already has a worktree".into());
    }
    let base = text(git(main, &["rev-parse", "HEAD"], None)?);
    let branch = format!("self-heal/{run_id}");
    let wt_s = wt.to_string_lossy().into_owned();
    git(main, &["worktree", "add", "--quiet", "-b", &branch, &wt_s, &base], None)?;
    let written = (|| -> Result<Prepared, String> {
        // git names the admin folder after the run id unless a stale one holds the name; pin_git_pointers relies on it.
        let admin = PathBuf::from(text(git(&wt, &["rev-parse", "--path-format=absolute", "--git-dir"], None)?));
        if admin.canonicalize().ok() != main.join(".git").join("worktrees").join(run_id).canonicalize().ok() {
            return Err("a stale Self-Heal worktree record holds this run's name; run `git worktree prune`".into());
        }
        std::fs::create_dir_all(wt.join(".self-heal")).map_err(|e| e.to_string())?;
        std::fs::write(wt.join(BATCH_REL), batch).map_err(|e| e.to_string())?;
        let real = wt.canonicalize().map_err(|e| e.to_string())?;
        Ok(Prepared {
            main_repo: main.to_string_lossy().into_owned(),
            worktree_path: real.to_string_lossy().into_owned(),
            branch: branch.clone(),
            base_commit: base.clone(),
        })
    })();
    if written.is_err() {
        let _ = remove_in(main, dir, run_id);
    }
    written.map_err(|e| format!("cannot write {BATCH_REL}: {e}"))
}

/// The run's worktree, only when it exists AND belongs to `main` (its common git dir is `main/.git`).
fn worktree_of(main: &Path, dir: &Path, run_id: &str) -> Result<PathBuf, String> {
    if !valid_run_id(run_id) {
        return Err("invalid run id".into());
    }
    let wt = dir.join(run_id);
    if !std::fs::symlink_metadata(wt.join(".git")).is_ok_and(|m| !m.is_dir()) {
        return Err("that Self-Heal worktree no longer exists".into());
    }
    pin_git_pointers(main, &wt, run_id)?;
    let common = PathBuf::from(text(git(&wt, &["rev-parse", "--path-format=absolute", "--git-common-dir"], None)?));
    if common.canonicalize().ok() != main.join(".git").canonicalize().ok() {
        return Err("that worktree does not belong to the source checkout".into());
    }
    Ok(wt)
}

/// Rewrites the pointers that tell git where the worktree's repository and config are. The fix agent and the verify
/// run can both write them (the worktree's `.git` file, its admin folder's `commondir`, `config.worktree`): left alone,
/// a planted config (`core.fsmonitor`, a filter driver) would run when the host next calls git here, unsandboxed.
fn pin_git_pointers(main: &Path, wt: &Path, run_id: &str) -> Result<(), String> {
    let admin = main.join(".git").join("worktrees").join(run_id);
    // A symlink in place of the admin folder would point every pointer below somewhere else.
    if !std::fs::symlink_metadata(&admin).is_ok_and(|m| m.is_dir()) {
        return Err("that worktree does not belong to the source checkout".into());
    }
    // remove first: a write through a planted symlink would land wherever it points.
    let rewrite = |path: &Path, body: &str| -> Result<(), String> {
        let _ = std::fs::remove_file(path);
        std::fs::write(path, body).map_err(|e| format!("cannot restore the worktree's git link: {e}"))
    };
    rewrite(&admin.join("commondir"), "../..\n")?;
    let _ = std::fs::remove_file(admin.join("config.worktree"));
    rewrite(&wt.join(".git"), &format!("gitdir: {}\n", admin.to_string_lossy()))
}

fn pathspec() -> Vec<&'static str> {
    let mut v = vec!["--", "."];
    v.extend_from_slice(EXCLUDES);
    v
}

/// The paths the agent changed, as measured after the protected revert and BEFORE the verify run. Build output the
/// verify run writes is therefore never proposed.
const RECORD_FILE: &str = "paths";
/// The id (SHA-256) of the patch whose verify run passed. Apply takes only that patch, so the desktop app itself, not
/// just the screen, refuses a proposal that never passed `make regression`.
const PASSED_FILE: &str = "passed";

/// The run's record folder: `<data dir>/self-heal/verify-records/<run id>`, beside the worktrees folder the host owns.
/// NOTE: never inside a worktree or its git dir. The verify sandbox may write both, so a record there could be forged
/// by the very code being verified. Only the host writes here, and only after the verify run exits.
fn records_dir(dir: &Path, run_id: &str) -> Result<PathBuf, String> {
    let state = dir.parent().ok_or("the Self-Heal worktrees folder has no parent folder")?;
    Ok(state.join("verify-records").join(run_id))
}

fn passed_file(rec: &Path) -> PathBuf {
    rec.join(PASSED_FILE)
}

/// The recorded change list: `None` for a run with no record (callers then use the whole tree).
fn recorded_paths(rec: &Path) -> Result<Option<Vec<String>>, String> {
    match std::fs::read_to_string(rec.join(RECORD_FILE)) {
        Ok(s) => Ok(Some(s.split('\0').filter(|p| !p.is_empty()).map(str::to_string).collect())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("cannot read the recorded change list: {e}")),
    }
}

/// The pathspec the staging and the diff are scoped to: the recorded paths (literal, so no glob in a name matches
/// more than itself), or the whole tree outside the excludes when nothing was recorded.
fn scope_args(recorded: Option<&[String]>) -> Vec<String> {
    match recorded {
        Some(paths) => std::iter::once("--".to_string()).chain(paths.iter().map(|p| format!(":(literal){p}"))).collect(),
        None => pathspec().into_iter().map(str::to_string).collect(),
    }
}

/// `(status, path)` of each path differing from HEAD inside `scope`. Renames are split so both sides are listed.
fn staged_status(wt: &Path, scope: &[String]) -> Result<Vec<(String, String)>, String> {
    let mut args = vec!["diff", "--cached", "--no-ext-diff", "--no-renames", "--name-status", "-z", "HEAD"];
    args.extend(scope.iter().map(String::as_str));
    let out = git(wt, &args, None)?;
    let fields: Vec<String> = out.split(|b| *b == 0).filter(|f| !f.is_empty()).map(|f| String::from_utf8_lossy(f).into_owned()).collect();
    Ok(fields.chunks(2).filter(|c| c.len() == 2).map(|c| (c[0].clone(), c[1].clone())).collect())
}

/// Stages the recorded paths (or, for an older run, everything outside the excludes) and returns the diff against
/// the base (HEAD: a run never commits). A recorded empty list means nothing to propose.
fn staged_patch(wt: &Path, rec: &Path, binary: bool) -> Result<Vec<u8>, String> {
    let recorded = recorded_paths(rec)?;
    if recorded.as_ref().is_some_and(Vec::is_empty) {
        return Ok(Vec::new());
    }
    match &recorded {
        Some(paths) => stage_recorded(wt, paths)?,
        None => {
            let mut add = vec!["add", "-A"];
            add.extend(pathspec());
            git(wt, &add, None)?;
        }
    }
    let scope = scope_args(recorded.as_deref());
    let mut diff = vec!["diff", "--cached", "--no-ext-diff", "--no-textconv"];
    if binary {
        diff.push("--binary");
    }
    diff.push("HEAD");
    diff.extend(scope.iter().map(String::as_str));
    git(wt, &diff, None)
}

/// Stages exactly the recorded paths. A path gone from the tree is unstaged from the index instead: `git add` refuses
/// a pathspec that matches nothing, which is the case once an earlier stage already staged its deletion.
fn stage_recorded(wt: &Path, paths: &[String]) -> Result<(), String> {
    let (present, gone): (Vec<String>, Vec<String>) = paths.iter().cloned().partition(|p| wt.join(p).symlink_metadata().is_ok());
    if !present.is_empty() {
        let mut add: Vec<String> = vec!["add".into(), "-A".into(), "--".into()];
        add.extend(present.iter().map(|p| format!(":(literal){p}")));
        let refs: Vec<&str> = add.iter().map(String::as_str).collect();
        git(wt, &refs, None)?;
    }
    if !gone.is_empty() {
        let mut rm: Vec<String> = vec!["rm".into(), "--cached".into(), "--ignore-unmatch".into(), "-q".into(), "--".into()];
        rm.extend(gone.iter().map(|p| format!(":(literal){p}")));
        let refs: Vec<&str> = rm.iter().map(String::as_str).collect();
        git(wt, &refs, None)?;
    }
    Ok(())
}

/// The verify command, confined. It runs code the agent wrote, unattended, for up to 90 minutes. On macOS it runs under
/// `sandbox-exec`: writes only in the worktree, its git dir, temp folders and the build caches (so a write through the
/// borrowed `node_modules` link into the user's checkout is refused: the sandbox judges the real path), no reads of the
/// usual secret folders, and no ssh agent. SwiftPM's own sandbox cannot start inside another one, so a `swift` shim
/// (written by the host into `dir`, outside every writable path) adds `--disable-sandbox` to build/run/test. On Linux
/// it runs under bubblewrap (`bwrap`, see [`bwrap_args`]), and a verify run is REFUSED when bwrap is missing or cannot
/// start: running the agent's code unconfined is never the silent fallback. `LLMIDE_SELF_HEAL_NO_SANDBOX=1` is the
/// explicit opt-in for that.
fn sandboxed(command: &str, wt: &Path, dir: &Path) -> Result<String, String> {
    let no_sandbox = no_sandbox_opt_in();
    // macOS uses Seatbelt, which needs no probe; elsewhere bwrap is probed once per verify.
    let bwrap = if cfg!(target_os = "macos") { None } else { usable_bwrap() };
    // The unset runs in the outer shell, before (never inside) the sandboxed command, which inherits the result.
    sandbox_command(command, wt, dir, no_sandbox, bwrap).map(|c| format!("{}{c}", unset_secret_env()))
}

/// The verify command for an explicit sandbox choice: `no_sandbox` is the opt-in, `bwrap` the usable bubblewrap on
/// Linux. Split from [`sandboxed`] so the tests can drive each branch without the environment.
fn sandbox_command(command: &str, wt: &Path, dir: &Path, no_sandbox: bool, bwrap: Option<PathBuf>) -> Result<String, String> {
    let unconfined = |why: &str| format!("echo 'Self-Heal verify: not sandboxed ({why})' >&2; {command}");
    if no_sandbox {
        return Ok(unconfined("LLMIDE_SELF_HEAL_NO_SANDBOX is set"));
    }
    let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    if cfg!(target_os = "macos") {
        let home = std::env::var_os("HOME").map(PathBuf::from).ok_or("HOME is not set")?;
        let git_dir = PathBuf::from(text(git(wt, &["rev-parse", "--path-format=absolute", "--git-dir"], None)?));
        let shims = swift_shim(dir)?;
        ensure_cargo_caches(&home)?;
        return Ok(format!(
            "env -u SSH_AUTH_SOCK PATH={}:\"$PATH\" sandbox-exec -p {} {command}",
            sh_quote(&shims.to_string_lossy()),
            sh_quote(&verify_profile(&canon(wt).to_string_lossy(), &canon(&git_dir).to_string_lossy(), &canon(&home).to_string_lossy()))
        ));
    }
    let Some(bwrap) = bwrap else {
        return Err(unconfined_refusal().into());
    };
    let home = std::env::var_os("HOME").map(PathBuf::from).ok_or("HOME is not set")?;
    ensure_cargo_caches(&home)?;
    let git_dir = PathBuf::from(text(git(wt, &["rev-parse", "--path-format=absolute", "--git-dir"], None)?));
    let args = bwrap_args(&canon(wt), &canon(&git_dir), &canon(&home), &canon(&std::env::temp_dir()));
    let args: Vec<String> = args.iter().map(|a| sh_quote(a)).collect();
    Ok(format!("env -u SSH_AUTH_SOCK {} {} -- sh -c {}", sh_quote(&bwrap.to_string_lossy()), args.join(" "), sh_quote(command)))
}

/// Names of environment variables that look like credentials (`GH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `*_API_KEY`,
/// `NPM_CONFIG__AUTH`...). The network stays open during verify, so none of them may reach the agent's code.
const SECRET_ENV_RE: &str = "TOKEN|SECRET|PASSW|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|_AUTH|AUTH_|_PWD";

/// A shell prefix that unsets every such variable, read when the command runs so a Loop environment's values are
/// covered too. A multi-line value can yield a bogus name; unsetting a variable that does not exist is harmless.
fn unset_secret_env() -> String {
    format!("unset $(env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p' | grep -iE '{SECRET_ENV_RE}'); ")
}

/// Why a verify run cannot be confined, for the given target OS. Linux is the only platform with a bubblewrap sandbox to
/// install; elsewhere the text must not point the user at a tool that does not exist there.
fn unconfined_refusal_for(os: &str) -> &'static str {
    if os == "linux" {
        "Self-Heal verify needs bubblewrap (bwrap) installed and able to start, so it cannot run the agent's code confined here. \
         Install it, or set LLMIDE_SELF_HEAL_NO_SANDBOX=1 to run verify unsandboxed (the code then runs with your full account)."
    } else {
        "Self-Heal verify has no sandbox on this platform; set LLMIDE_SELF_HEAL_NO_SANDBOX=1 to run it unsandboxed \
         (the code then runs with your full account)."
    }
}

/// The refusal for the running build. Shared by the prepare-time check and the verify-time backstop, so both refuse
/// with the same words.
fn unconfined_refusal() -> &'static str {
    unconfined_refusal_for(std::env::consts::OS)
}

/// Parses the `LLMIDE_SELF_HEAL_NO_SANDBOX` value. Only `1` or `true` (any case, surrounding whitespace ignored) opt in;
/// `0`, an empty value or any other text keeps the sandbox on. Presence alone must not disable it: the refusal text
/// tells the user to set `=1`, so `=0` meaning "unsandboxed" would be a silent surprise.
fn no_sandbox_value_opts_in(value: Option<&str>) -> bool {
    value.is_some_and(|v| {
        let v = v.trim();
        v == "1" || v.eq_ignore_ascii_case("true")
    })
}

/// Whether the user explicitly opted out of the sandbox for verify, read from the environment.
fn no_sandbox_opt_in() -> bool {
    no_sandbox_value_opts_in(std::env::var("LLMIDE_SELF_HEAL_NO_SANDBOX").ok().as_deref())
}

/// The refusal when verify could not confine the agent's code, as a pure decision: the explicit opt-in passes, macOS
/// confines with Seatbelt (no probe), and Linux needs a usable bwrap.
fn confinement_refusal(no_sandbox: bool, bwrap_usable: bool) -> Option<&'static str> {
    if no_sandbox || cfg!(target_os = "macos") || bwrap_usable {
        None
    } else {
        Some(unconfined_refusal())
    }
}

/// Checked when the run is prepared, before the fix agent is started: a run that verify would refuse later must not
/// spend the agent's tokens first. Verify checks again, because the sandbox can break between the two.
fn confinement_ready() -> Result<(), String> {
    let no_sandbox = no_sandbox_opt_in();
    let bwrap_usable = !no_sandbox && usable_bwrap().is_some();
    confinement_refusal(no_sandbox, bwrap_usable).map_or(Ok(()), |m| Err(m.into()))
}

/// Creates the cargo download caches that [`bwrap_args`] binds writable. bwrap cannot bind a missing path, and on a
/// fresh machine cargo cannot create them itself: `.cargo` is read-only inside the sandbox.
fn ensure_cargo_caches(home: &Path) -> Result<(), String> {
    for d in [".cargo/registry", ".cargo/git"] {
        std::fs::create_dir_all(home.join(d)).map_err(|e| format!("cannot create ~/{d} for the verify sandbox: {e}"))?;
    }
    Ok(())
}

/// bubblewrap arguments for [`sandboxed`], up to the `--` before the command. Everything is read-only; writes are
/// allowed only in the worktree, its git dir, the temp dir and the build caches under `home` that exist (`.cargo` only
/// its `registry` and `git`). The secret folders under `home` that exist are hidden behind empty tmpfs mounts, and the
/// credential files read as empty. Paths are canonical. The network stays shared on purpose (see [`verify_profile`]).
fn bwrap_args(wt: &Path, git_dir: &Path, home: &Path, tmp: &Path) -> Vec<String> {
    let s = |p: &Path| p.to_string_lossy().into_owned();
    // `--proc` needs its own PID namespace when bwrap runs unprivileged.
    let mut a: Vec<String> = ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc"].map(String::from).to_vec();
    for p in [wt, git_dir, tmp] {
        a.extend(["--bind".into(), s(p), s(p)]);
    }
    // NOTE: `.cargo` itself is not writable: only its download caches are, so a write cannot reach `.cargo/bin` (on PATH).
    for d in [".npm", ".cargo/registry", ".cargo/git", ".cache"] {
        let p = home.join(d);
        if p.exists() {
            a.extend(["--bind".into(), s(&p), s(&p)]);
        }
    }
    // bwrap cannot mount over a missing target, so only the folders that exist are hidden.
    for d in SECRET_DIRS {
        let p = home.join(d);
        if p.exists() {
            a.extend(["--tmpfs".into(), s(&p)]);
        }
    }
    // A read-only mount still shows the file, so the credential files are replaced by an empty one, as `.netrc` always was.
    for f in SECRET_FILES {
        let p = home.join(f);
        if p.exists() {
            a.extend(["--ro-bind".into(), "/dev/null".into(), s(&p)]);
        }
    }
    // A read-only mount still lets a process connect to a socket: hide the per-user agent/bus sockets and Docker's.
    if Path::new("/run/user").is_dir() {
        a.extend(["--tmpfs".into(), "/run/user".into()]);
    }
    // /var/run is a symlink to /run on most systems, and bwrap cannot mount over a path through a symlink: hide each
    // socket once, at its real path.
    let mut socks: Vec<PathBuf> = ["/run/docker.sock", "/var/run/docker.sock"].iter().filter_map(|p| std::fs::canonicalize(p).ok()).collect();
    socks.dedup();
    // The ssh agent: unsetting SSH_AUTH_SOCK only hides its name, and the socket usually sits in the temp dir bound
    // above, so the one it names and every `ssh-*` agent folder there are covered too.
    socks.extend(std::env::var_os("SSH_AUTH_SOCK").and_then(|p| std::fs::canonicalize(p).ok()));
    socks.dedup();
    for sock in socks {
        a.extend(["--ro-bind".into(), "/dev/null".into(), s(&sock)]);
    }
    for entry in std::fs::read_dir(tmp).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with("ssh-") && entry.path().is_dir() {
            a.extend(["--tmpfs".into(), s(&entry.path())]);
        }
    }
    a.extend(["--die-with-parent".into(), "--new-session".into(), "--chdir".into(), s(wt)]);
    a
}

/// The first executable file called `name` on PATH.
#[cfg(target_os = "linux")]
fn find_on_path(name: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    std::env::split_paths(&std::env::var_os("PATH")?).map(|d| d.join(name)).find(|p| {
        std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    })
}

/// bubblewrap, when it is installed AND can start: where unprivileged user namespaces are off (Ubuntu 24.04's AppArmor
/// default, many containers) it is refused, and a verify run that cannot start would fail every fix.
#[cfg(target_os = "linux")]
fn usable_bwrap() -> Option<PathBuf> {
    use std::process::{Command, Stdio};
    let bwrap = find_on_path("bwrap")?;
    let probe = Command::new(&bwrap)
        .args(["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--", "true"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    probe.is_ok_and(|s| s.success()).then_some(bwrap)
}

/// Only Linux uses bubblewrap.
#[cfg(not(target_os = "linux"))]
fn usable_bwrap() -> Option<PathBuf> {
    None
}

/// `<dir>/verify-bin/swift`: the real `swift` with `--disable-sandbox` after build/run/test (rewritten every run).
fn swift_shim(dir: &Path) -> Result<PathBuf, String> {
    let bin = dir.join("verify-bin");
    std::fs::create_dir_all(&bin).map_err(|e| format!("cannot create the verify shim folder: {e}"))?;
    let shim = bin.join("swift");
    let body = "#!/bin/sh\ncase \"$1\" in build|run|test) sub=$1; shift; exec /usr/bin/swift \"$sub\" --disable-sandbox \"$@\";; esac\nexec /usr/bin/swift \"$@\"\n";
    std::fs::write(&shim, body).map_err(|e| format!("cannot write the verify swift shim: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).map_err(|e| format!("cannot mark the verify swift shim runnable: {e}"))?;
    }
    Ok(bin)
}

/// Folders under `home` whose contents are credentials: no read, no write.
const SECRET_DIRS: &[&str] = &[
    ".ssh", ".aws", ".gnupg", ".config/gh", ".config/glab-cli", ".docker", ".kube", ".config/gcloud", ".azure", "Library/Keychains",
    // Browser profiles and cookie stores hold saved logins and session cookies: the fix's code must not read them either.
    "Library/Cookies", "Library/Safari", "Library/Application Support/Google/Chrome", "Library/Application Support/Chromium",
    "Library/Application Support/Firefox", "Library/Application Support/Microsoft Edge", "Library/Application Support/BraveSoftware",
    "Library/Application Support/Arc", "Library/Application Support/com.operasoftware.Opera",
];
/// Files under `home` that hold tokens or passwords a package tool reads: hidden the same way as [`SECRET_DIRS`].
const SECRET_FILES: &[&str] = &[
    ".netrc", ".npmrc", ".git-credentials", ".cargo/credentials", ".cargo/credentials.toml", ".pypirc",
    // The claude CLI's login on Linux (on macOS it is in the Keychain, closed by the profile's mach-lookup deny).
    ".claude/.credentials.json",
];
/// Folders on PATH: a write here would run again after the verify run, outside the sandbox.
const PATH_BIN_DIRS: &[&str] = &[".cargo/bin", ".local/bin"];
/// The files cargo itself writes directly under `~/.cargo` (package lock, global cache tracker database).
const CARGO_STATE_FILES: &[&str] = &[
    ".package-cache", ".package-cache-mutate", ".global-cache", ".global-cache-journal", ".global-cache-wal", ".global-cache-shm",
];

/// The Seatbelt profile for [`sandboxed`]. Paths are canonical (`/var` is `/private/var` on macOS).
///
/// NOTE: the network stays open on purpose. A verify run fetches dependencies (npm, cargo, Swift packages) and its
/// tests bind localhost, so cutting the network would fail honest fixes. Credentials are guarded by file access instead.
fn verify_profile(wt: &str, git_dir: &str, home: &str) -> String {
    let q = |p: &str| format!("\"{}\"", p.replace('\\', "\\\\").replace('"', "\\\""));
    // NOTE: not `.cargo` (config.toml, env) or `.rustup` (toolchain binaries): a write there would run outside the
    // sandbox at the user's next cargo call. Only the download caches and cargo's own lock/cache files are writable.
    let writable = [wt.to_string(), git_dir.to_string(), "/private/tmp".into(), "/private/var/folders".into(), "/dev".into()]
        .into_iter()
        .chain([".npm", ".cargo/registry", ".cargo/git", ".cache", "Library/Caches", "Library/org.swift.swiftpm", "Library/Developer"].iter().map(|r| format!("{home}/{r}")))
        .map(|p| format!("(subpath {})", q(&p)))
        .chain(CARGO_STATE_FILES.iter().map(|f| format!("(literal {})", q(&format!("{home}/.cargo/{f}")))))
        .collect::<Vec<_>>()
        .join(" ");
    let secret = SECRET_DIRS
        .iter()
        .map(|r| format!("(subpath {})", q(&format!("{home}/{r}"))))
        .chain(SECRET_FILES.iter().map(|r| format!("(literal {})", q(&format!("{home}/{r}")))))
        .collect::<Vec<_>>()
        .join(" ");
    let bin_dirs = PATH_BIN_DIRS.iter().map(|r| format!("(subpath {})", q(&format!("{home}/{r}")))).collect::<Vec<_>>().join(" ");
    // The ssh agent: launchd's socket, plus the one SSH_AUTH_SOCK names (1Password and others live elsewhere).
    let named_agent = std::env::var_os("SSH_AUTH_SOCK")
        .and_then(|p| std::fs::canonicalize(p).ok())
        .map(|p| format!(" (remote unix-socket (path-literal {}))", q(&p.to_string_lossy())))
        .unwrap_or_default();
    let agents = format!("(deny network-outbound (remote unix-socket (path-regex #\"^/private/tmp/com\\.apple\\.launchd\\.[^/]+/Listeners$\")){named_agent})");
    // The last matching rule wins, so the PATH-folder and credential write denies come after the writable allow above.
    // Hiding Library/Keychains is not enough: securityd reads the files for any caller, so `security
    // find-generic-password` would still hand over the claude CLI's login. Its Mach service is closed instead.
    format!(
        "(version 1)(allow default)(deny file-write*)(allow file-write* {writable})(deny file-read* {secret})(deny file-write* {secret} {bin_dirs})(deny mach-lookup (global-name \"com.apple.SecurityServer\")){agents}"
    )
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn tail(s: &str, max: usize) -> String {
    let mut start = s.len().saturating_sub(max);
    while !s.is_char_boundary(start) {
        start += 1;
    }
    s[start..].to_string()
}

pub fn verify_in(main: &Path, dir: &Path, run_id: &str, timeout_secs: u64) -> Result<Verified, String> {
    if cfg!(windows) {
        return Err("Self-Heal verify runs bash, so it needs macOS or Linux".into());
    }
    let wt = worktree_of(main, dir, run_id)?;
    let mut batch = String::new();
    if let Ok(f) = std::fs::File::open(wt.join(BATCH_REL)) {
        let _ = f.take(BATCH_MAX as u64).read_to_string(&mut batch);
    }
    let _ = std::fs::remove_dir_all(wt.join(".self-heal"));
    // A fresh record folder: nothing from an earlier verify of this run survives, a passed marker included, so a
    // failed run cannot leave a marker that an earlier pass wrote.
    let rec = records_dir(dir, run_id)?;
    let _ = std::fs::remove_dir_all(&rec);
    std::fs::create_dir_all(&rec).map_err(|e| format!("cannot create the verify record folder: {e}"))?;
    // The verifier's own files go back first, so an edit to them can never make `make regression` pass.
    let reverted: Vec<String> = crate::loop_runner::changed_paths_in(&wt)?.into_iter().filter(|p| protected(p)).collect();
    if !reverted.is_empty() {
        // A fresh worktree: nobody but the agent wrote in it, so every untracked path in it is the agent's.
        crate::loop_runner::revert_paths_in(&wt, &reverted, &reverted)?;
    }
    // Before the verify run, which borrows dependencies into the worktree and may write build output. Recorded
    // here so the proposal is the agent's change only, not what `make regression` writes afterwards.
    let has_changes = !staged_patch(&wt, &rec, false)?.is_empty();
    let changed: Vec<String> = if has_changes { staged_status(&wt, &scope_args(None))?.into_iter().map(|(_, p)| p).collect() } else { Vec::new() };
    std::fs::write(rec.join(RECORD_FILE), changed.join("\0")).map_err(|e| format!("cannot record the changed paths: {e}"))?;
    // Nothing to propose: `make regression` (up to 90 minutes) would only re-test the base commit. `passed` with
    // `has_changes: false` reads downstream as "the agent left no change", never as a failed regression.
    if !has_changes {
        return Ok(Verified { batch, passed: true, timed_out: false, has_changes, reverted, output: String::new() });
    }
    let script = main.join("scripts").join("self-heal-verify.sh");
    if !script.is_file() {
        return Err("scripts/self-heal-verify.sh is missing from the source checkout".into());
    }
    let never = AtomicBool::new(false);
    let command = sandboxed(&format!("bash {}", sh_quote(&script.to_string_lossy())), &wt, dir)?;
    let run = crate::loop_runner::run_command_cancellable(&wt, &command, Some(timeout_secs), None, &never)?;
    pin_git_pointers(main, &wt, run_id)?;
    // A kept proposal needs its sources only; a release build of graph-kit is hundreds of MB.
    let _ = std::fs::remove_dir_all(wt.join("graph-kit").join(".build"));
    let passed = !run.timed_out && run.exit_code == Some(0);
    // Only the host writes the marker, and only on a pass: a failed or timed-out run leaves none (the folder was
    // emptied before the run, and nothing writes it during the run).
    if passed {
        let id = sha256_hex(&staged_patch(&wt, &rec, true)?);
        std::fs::write(passed_file(&rec), id).map_err(|e| format!("cannot record the passed verify: {e}"))?;
    }
    Ok(Verified {
        batch,
        passed,
        timed_out: run.timed_out,
        has_changes,
        reverted,
        output: tail(&format!("{}\n{}", run.stdout, run.stderr), OUTPUT_TAIL),
    })
}

/// Removes the run's worktree (borrowed links and copies included) and its branch. Harmless when already gone.
pub fn remove_in(main: &Path, dir: &Path, run_id: &str) -> Result<(), String> {
    if !valid_run_id(run_id) {
        return Err("invalid run id".into());
    }
    let wt = dir.join(run_id);
    if wt.exists() {
        let wt_s = wt.to_string_lossy().into_owned();
        git(main, &["worktree", "remove", "--force", &wt_s], None)?;
    } else {
        let _ = git(main, &["worktree", "prune"], None);
    }
    let _ = git(main, &["branch", "-D", &format!("self-heal/{run_id}")], None);
    if let Ok(rec) = records_dir(dir, run_id) {
        let _ = std::fs::remove_dir_all(rec);
    }
    Ok(())
}

use crate::confirm::{sanitize_line, DialogGuard};
use crate::fsutil::sha256_hex;

/// Stages once; the shown text and the applicable patch come from that one index state (the Mac's reviewedPatch).
pub fn diff_in(main: &Path, dir: &Path, run_id: &str) -> Result<ProposalDiff, String> {
    let wt = worktree_of(main, dir, run_id)?;
    let rec = records_dir(dir, run_id)?;
    let recorded = recorded_paths(&rec)?;
    let patch = staged_patch(&wt, &rec, true)?;
    let scope = scope_args(recorded.as_deref());
    let full = if patch.is_empty() {
        String::new()
    } else {
        let mut args = vec!["diff", "--cached", "--no-ext-diff", "--no-textconv", "HEAD"];
        args.extend(scope.iter().map(String::as_str));
        String::from_utf8_lossy(&git(&wt, &args, None)?).into_owned()
    };
    let truncated = full.len() > DIFF_TEXT_MAX;
    let text = if truncated {
        let mut cut = DIFF_TEXT_MAX;
        while !full.is_char_boundary(cut) {
            cut -= 1;
        }
        full[..cut].to_string()
    } else {
        full
    };
    let status = if patch.is_empty() { Vec::new() } else { staged_status(&wt, &scope)? };
    let files: Vec<String> = status.iter().map(|(_, p)| p.clone()).take(100).collect();
    // Modified or deleted tests only: a new test file cannot weaken an existing check.
    let existing_tests = status.iter().filter(|(st, p)| matches!(st.as_str(), "M" | "D") && is_test_path(p)).map(|(_, p)| p.clone()).collect();
    Ok(ProposalDiff { text, truncated, patch_id: sha256_hex(&patch), files, existing_tests })
}

/// Every path a patch touches: `git apply --numstat -z` (which names only the target of a rename) plus each
/// `rename from` / `copy from` source, so a rename never deletes a source file the user has edited. A quoted
/// (unusual) source name is refused rather than guessed at.
fn patch_paths(numstat: &str, patch: &[u8]) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    let mut tokens = numstat.split('\0');
    while let Some(record) = tokens.next() {
        let Some(path) = record.splitn(3, '\t').nth(2) else { continue };
        if path.is_empty() {
            out.extend(tokens.next().into_iter().chain(tokens.next()).filter(|p| !p.is_empty()).map(str::to_string));
        } else {
            out.push(path.to_string());
        }
    }
    for line in String::from_utf8_lossy(patch).lines() {
        let Some(src) = line.strip_prefix("rename from ").or_else(|| line.strip_prefix("copy from ")) else { continue };
        if src.starts_with('"') { return Err("This fix renames a file with an unusual name; apply it by hand.".into()); }
        out.push(src.to_string());
    }
    Ok(out)
}

/// The Apply dialog's text: a fixed template; only the file count and the capped, sanitised paths vary.
pub(crate) fn apply_text(files: &[String]) -> String {
    const SHOWN: usize = 8;
    let plural = if files.len() == 1 { "" } else { "s" };
    let mut text = format!("It changes {} file{plural} in your source checkout. It is not committed.", files.len());
    for f in files.iter().take(SHOWN) {
        text.push('\n');
        text.push_str(&sanitize_line(f, 200));
    }
    if files.len() > SHOWN {
        text.push_str(&format!("\nand {} more", files.len() - SHOWN));
    }
    text
}

/// Applies exactly the reviewed patch to the source checkout, never a commit, then removes the worktree.
/// `confirm` shows the native dialog with the patch's own files; it runs only after every refusal above has passed.
pub fn apply_in(main: &Path, dir: &Path, run_id: &str, patch_id: &str, confirm: impl FnOnce(&[String]) -> bool) -> Result<Applied, String> {
    let wt = worktree_of(main, dir, run_id)?;
    let rec = records_dir(dir, run_id)?;
    let patch = staged_patch(&wt, &rec, true)?;
    if patch.is_empty() {
        return Err("The proposal has no changes.".into());
    }
    if patch.len() > DIFF_TEXT_MAX {
        return Err("This proposal is too large to review here, so it cannot be applied. Discard it.".into());
    }
    if sha256_hex(&patch) != patch_id {
        return Err("The proposal changed since you opened it. Close it and review it again.".into());
    }
    if std::fs::read_to_string(passed_file(&rec)).ok().as_deref() != Some(patch_id) {
        return Err("This proposal has not passed the regression check, so it cannot be applied.".into());
    }
    // The patch must not mix into the user's uncommitted edits.
    let numstat = String::from_utf8_lossy(&git(main, &["apply", "--numstat", "-z", "-"], Some(&patch))?).into_owned();
    let files = patch_paths(&numstat, &patch)?;
    // Verify reverts these before it runs; a patch that still carries one was not what passed.
    if let Some(p) = files.iter().find(|p| protected(p)) {
        return Err(format!("This proposal changes {p}, which a fix may not change, so it cannot be applied."));
    }
    // Run again after the dialog: it can stay open while the user edits a touched file.
    let refuse_if_dirty = || -> Result<(), String> {
        if files.is_empty() {
            return Ok(());
        }
        let mut args = vec!["status", "--porcelain", "--"];
        args.extend(files.iter().map(String::as_str));
        let dirty = String::from_utf8_lossy(&git(main, &args, None)?).lines().filter(|l| !l.is_empty()).count();
        if dirty > 0 {
            return Err(format!("Commit or stash your changes to {dirty} file(s) this fix touches, then Apply again."));
        }
        Ok(())
    };
    refuse_if_dirty()?;
    if !confirm(&files) {
        return Err("Not applied: the Apply dialog was cancelled or could not be shown. Nothing changed in your checkout.".into());
    }
    refuse_if_dirty()?;
    // Reported, not blocked: the tree after Apply is then not the tree that passed the regression check.
    let drifted = text(git(main, &["rev-parse", "HEAD"], None)?) != text(git(&wt, &["rev-parse", "HEAD"], None)?)
        || !text(git(main, &["status", "--porcelain", "--untracked-files=no"], None)?).is_empty();
    // All or nothing: a partial apply would leave the checkout half changed.
    git(main, &["apply", "--check", "-"], Some(&patch))?;
    git(main, &["apply", "-"], Some(&patch))?;
    // Applied: a failed cleanup must not read as a failed apply (a retry would then fail its --check).
    let _ = remove_in(main, dir, run_id);
    Ok(Applied { drifted })
}

#[tauri::command]
pub async fn self_heal_source() -> Result<String, String> {
    crate::workspace_backend::on_blocking(|| Ok(ready()?.0.to_string_lossy().into_owned())).await?
}

#[tauri::command]
pub async fn self_heal_prepare(run_id: String, batch: String) -> Result<Prepared, String> {
    crate::workspace_backend::on_blocking(move || {
        let (main, dir) = ready()?;
        confinement_ready()?;
        prepare_in(&main, &dir, &run_id, &batch)
    })
    .await?
}

#[tauri::command]
pub async fn self_heal_verify(run_id: String) -> Result<Verified, String> {
    crate::workspace_backend::on_blocking(move || {
        let (main, dir) = ready()?;
        verify_in(&main, &dir, &run_id, VERIFY_TIMEOUT_SECS)
    })
    .await?
}

#[tauri::command]
pub async fn self_heal_diff(run_id: String) -> Result<ProposalDiff, String> {
    crate::workspace_backend::on_blocking(move || {
        let (main, dir) = ready()?;
        diff_in(&main, &dir, &run_id)
    })
    .await?
}

static APPLY_DIALOG: DialogGuard = DialogGuard::new(1_000, 6);

#[tauri::command]
pub async fn self_heal_apply(run_id: String, patch_id: String) -> Result<Applied, String> {
    crate::workspace_backend::on_blocking(move || {
        let (main, dir) = ready()?;
        apply_in(&main, &dir, &run_id, &patch_id, |files| {
            APPLY_DIALOG.run(|| Ok(crate::confirm::ask("Apply this fix to your checkout?", &apply_text(files), "Apply fix", true))).unwrap_or(false)
        })
    })
    .await?
}

#[tauri::command]
pub async fn self_heal_remove(run_id: String) -> Result<(), String> {
    crate::workspace_backend::on_blocking(move || {
        let (main, dir) = ready()?;
        remove_in(&main, &dir, &run_id)
    })
    .await?
}

fn ready() -> Result<(PathBuf, PathBuf), String> {
    if !crate::self_heal::enabled() {
        return Err("Self-Heal is off: it runs by default in a debug build, or in a release build with LLMIDE_SELF_HEAL=1".into());
    }
    Ok((source_root()?, worktrees_dir()?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    const RUN: &str = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";

    /// The confirm closure of tests that are not about the dialog: the user accepts.
    fn yes(_: &[String]) -> bool {
        true
    }

    #[cfg(unix)]
    #[test]
    fn verify_unsets_registry_and_db_secrets_but_keeps_pwd() {
        // The stage filter keeps NPM_TOKEN for installs; verify (open network, agent code) must not.
        let script = format!("{}env", unset_secret_env());
        let out = Command::new("sh").arg("-c").arg(script)
            .env("NPM_TOKEN", "x").env("NODE_AUTH_TOKEN", "x").env("PGPASSWORD", "x").env("MYSQL_PWD", "x")
            .env("DOCKER_AUTH_CONFIG", "x").env("KEEP_ME", "1").output().unwrap();
        let env = String::from_utf8_lossy(&out.stdout);
        for gone in ["NPM_TOKEN=", "NODE_AUTH_TOKEN=", "PGPASSWORD=", "MYSQL_PWD=", "DOCKER_AUTH_CONFIG="] {
            assert!(!env.lines().any(|l| l.starts_with(gone)), "{gone} survived");
        }
        assert!(env.lines().any(|l| l == "KEEP_ME=1") && env.lines().any(|l| l.starts_with("PWD=")));
    }

    fn sh_git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git").arg("-C").arg(dir).args(args)
            .env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@t").env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@t")
            .output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// A source checkout shaped like this repo's (extension/server.mjs, a Makefile, the verify script = `exit <code>`),
    /// and the worktrees folder for it.
    pub(super) fn checkout(name: &str, verify_exit: i32) -> (PathBuf, PathBuf) {
        checkout_at(&std::env::temp_dir(), name, verify_exit)
    }

    pub(super) fn checkout_at(base: &Path, name: &str, verify_exit: i32) -> (PathBuf, PathBuf) {
        let root = base.join(format!("llmide-shfix-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let main = root.join("main");
        std::fs::create_dir_all(main.join("extension")).unwrap();
        std::fs::create_dir_all(main.join("scripts")).unwrap();
        std::fs::write(main.join("extension/server.mjs"), "export const v = 1;\n").unwrap();
        std::fs::write(main.join("Makefile"), "regression:\n\ttrue\n").unwrap();
        std::fs::write(main.join("scripts/self-heal-verify.sh"), format!("#!/usr/bin/env bash\nexit {verify_exit}\n")).unwrap();
        sh_git(&main, &["init", "-q"]);
        sh_git(&main, &["add", "."]);
        sh_git(&main, &["commit", "-q", "-m", "init"]);
        let root = root.canonicalize().unwrap();
        (root.join("main"), root.join("data").join("self-heal").join("loop-worktrees"))
    }

    pub(super) fn self_heal_branches(main: &Path) -> String {
        sh_git(main, &["branch", "--list", "self-heal/*"]).trim().to_string()
    }

    #[test]
    fn run_ids_and_protected_paths() {
        assert!(valid_run_id(RUN));
        for bad in ["", "6F1C2B3A-4D5E-4F60-8A7B-9C0D1E2F3A4B", "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4", "6f1c2b3a_4d5e-4f60-8a7b-9c0d1e2f3a4b", "../../../../../../../../../../../../x"] {
            assert!(!valid_run_id(bad), "{bad}");
        }
        for p in ["Makefile", "scripts/self-heal-verify.sh", "scripts/new/", "desktop/build.sh", "package.json", "desktop/package.json"] {
            assert!(protected(p), "{p}");
        }
        for p in ["extension/server.mjs", "docs/Makefile.md", "ui/kit/src/index.ts", "mk/scripts.txt"] {
            assert!(!protected(p), "{p}");
        }
    }

    #[test]
    fn protected_paths_cover_files_that_run_on_the_next_commit_or_checkout() {
        for p in [".pre-commit-config.yaml", "lefthook.yml", "lefthook.yaml", ".envrc", ".gitmodules", ".vscode/tasks.json", ".husky/pre-push", "desktop/.envrc"] {
            assert!(protected(p), "{p}");
        }
        for p in ["Cargo.toml", ".vscode/settings.json", "docs/envrc.md"] {
            assert!(!protected(p), "{p}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn verify_reads_the_answer_reverts_the_verifier_and_reports_a_diff() {
        let (main, dir) = checkout("verify", 0);
        let p = prepare_in(&main, &dir, RUN, "# Self-Heal batch\n\n## Results\n").unwrap();
        let wt = PathBuf::from(&p.worktree_path);
        assert!(wt.starts_with(&dir), "under the app's worktrees folder, not in the repo");
        assert_eq!(p.branch, format!("self-heal/{RUN}"));
        assert_eq!(p.base_commit, sh_git(&main, &["rev-parse", "HEAD"]).trim());
        assert_eq!(std::fs::read_to_string(wt.join(BATCH_REL)).unwrap(), "# Self-Heal batch\n\n## Results\n");
        assert!(prepare_in(&main, &dir, RUN, "x").is_err(), "one worktree per run");
        // The agent: a real fix, an edit to the verifier, a new script, and its verdict.
        std::fs::write(wt.join("extension/server.mjs"), "export const v = 2;\n").unwrap();
        std::fs::write(wt.join("Makefile"), "regression:\n\t@echo skipped\n").unwrap();
        std::fs::write(wt.join("scripts/evil.sh"), "exit 0\n").unwrap();
        std::fs::write(wt.join(BATCH_REL), "## Results\n\n- 3f9a1c0b7d2e4a65: fixed — off by one\n").unwrap();
        let v = verify_in(&main, &dir, RUN, 60).unwrap();
        assert!(v.passed && v.has_changes && !v.timed_out, "{v:?}");
        assert!(v.batch.contains("- 3f9a1c0b7d2e4a65: fixed"));
        assert_eq!(v.reverted, vec!["Makefile".to_string(), "scripts/evil.sh".to_string()]);
        assert!(!wt.join(".self-heal").exists() && !wt.join("scripts/evil.sh").exists());
        assert_eq!(std::fs::read_to_string(wt.join("Makefile")).unwrap(), "regression:\n\ttrue\n");
        assert_eq!(std::fs::read_to_string(wt.join("extension/server.mjs")).unwrap(), "export const v = 2;\n", "the fix stays");
        remove_in(&main, &dir, RUN).unwrap();
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn no_change_skips_the_verify_run() {
        // The verify script would fail: it must not run at all when the agent changed nothing.
        let (main, dir) = checkout("nochange", 1);
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        std::fs::write(PathBuf::from(&p.worktree_path).join("Makefile"), "regression:\n\t@echo edited\n").unwrap();
        let v = verify_in(&main, &dir, RUN, 60).unwrap();
        assert!(v.passed && !v.has_changes && !v.timed_out, "{v:?}");
        assert_eq!(v.output, "", "make regression was not run");
        assert_eq!(v.reverted, vec!["Makefile".to_string()], "a verifier-only edit is reverted and is no change");
        remove_in(&main, &dir, RUN).unwrap();
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_verify_is_reported_and_remove_cleans_up() {
        let (main, dir) = checkout("fail", 1);
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        std::fs::write(PathBuf::from(&p.worktree_path).join("extension/server.mjs"), "export const v = 3;\n").unwrap();
        let v = verify_in(&main, &dir, RUN, 60).unwrap();
        assert!(!v.passed && v.has_changes && v.reverted.is_empty(), "{v:?}");
        assert_eq!(v.batch, "batch");
        remove_in(&main, &dir, RUN).unwrap();
        assert!(!Path::new(&p.worktree_path).exists());
        assert_eq!(self_heal_branches(&main), "");
        assert!(verify_in(&main, &dir, RUN, 60).unwrap_err().contains("no longer exists"));
        remove_in(&main, &dir, RUN).unwrap();
        assert!(remove_in(&main, &dir, "../x").is_err());
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn the_source_checkout_must_be_a_main_git_checkout_with_the_core() {
        let (main, dir) = checkout("source", 0);
        assert_eq!(checked_source(&main).unwrap(), main);
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        assert!(checked_source(Path::new(&p.worktree_path)).unwrap_err().contains("main git checkout"), "a linked worktree is refused");
        assert!(checked_source(&main.join("extension")).unwrap_err().contains("extension/server.mjs"));
        let plain = main.parent().unwrap().join("plain");
        std::fs::create_dir_all(plain.join("extension")).unwrap();
        std::fs::write(plain.join("extension/server.mjs"), "").unwrap();
        assert!(checked_source(&plain).is_err(), "not a git repo");
        remove_in(&main, &dir, RUN).unwrap();
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    /// What a passed verify run leaves: the id of the patch it passed.
    fn mark_passed(dir: &Path, patch_id: &str) {
        let rec = records_dir(dir, RUN).unwrap();
        std::fs::create_dir_all(&rec).unwrap();
        std::fs::write(passed_file(&rec), patch_id).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn apply_takes_exactly_the_reviewed_patch_into_the_checkout_without_a_commit() {
        let (main, dir) = checkout("apply", 0);
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        let wt = PathBuf::from(&p.worktree_path);
        std::fs::write(wt.join("extension/server.mjs"), "export const v = 2;\n").unwrap();
        std::fs::create_dir_all(wt.join("extension/node_modules")).unwrap();
        std::fs::write(wt.join("extension/node_modules/x.js"), "borrowed\n").unwrap();
        let d = diff_in(&main, &dir, RUN).unwrap();
        assert!(d.text.contains("+export const v = 2;") && !d.text.contains("node_modules") && !d.truncated, "{}", d.text);
        assert_eq!(d.patch_id.len(), 64);
        // The worktree moves on after review: Apply refuses the stale id and changes nothing.
        std::fs::write(wt.join("extension/server.mjs"), "export const v = 3;\n").unwrap();
        assert!(apply_in(&main, &dir, RUN, &d.patch_id, yes).unwrap_err().contains("changed since"));
        assert_eq!(std::fs::read_to_string(main.join("extension/server.mjs")).unwrap(), "export const v = 1;\n");
        let d = diff_in(&main, &dir, RUN).unwrap();
        assert!(apply_in(&main, &dir, RUN, &d.patch_id, yes).unwrap_err().contains("not passed"), "no passed verify, no apply");
        mark_passed(&dir, &d.patch_id);
        apply_in(&main, &dir, RUN, &d.patch_id, yes).unwrap();
        assert_eq!(std::fs::read_to_string(main.join("extension/server.mjs")).unwrap(), "export const v = 3;\n");
        assert_eq!(sh_git(&main, &["status", "--porcelain"]).trim(), "M extension/server.mjs", "applied, never committed");
        assert_eq!(sh_git(&main, &["rev-parse", "HEAD"]).trim(), p.base_commit);
        assert!(!wt.exists(), "the worktree is removed after apply");
        assert_eq!(self_heal_branches(&main), "");
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn apply_asks_with_the_patch_files_and_a_decline_changes_nothing() {
        let (main, dir) = checkout("apply-ask", 0);
        let (_wt, id) = passed_fix(&main, &dir);
        let mut asked = Vec::new();
        let e = apply_in(&main, &dir, RUN, &id, |files| {
            asked = files.to_vec();
            false
        })
        .unwrap_err();
        assert!(e.starts_with("Not applied") && e.contains("Nothing changed"), "{e}");
        assert_eq!(asked, vec!["extension/server.mjs".to_string()], "the dialog names the patch's own files");
        assert_eq!(std::fs::read_to_string(main.join("extension/server.mjs")).unwrap(), "export const v = 1;\n");
        assert_eq!(sh_git(&main, &["status", "--porcelain"]).trim(), "", "a decline leaves the checkout clean");
        // The fix is still there: Apply again with the user's yes applies it.
        apply_in(&main, &dir, RUN, &id, yes).unwrap();
        assert_eq!(std::fs::read_to_string(main.join("extension/server.mjs")).unwrap(), "export const v = 2;\n");
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn apply_refusals_come_before_the_dialog() {
        let (main, dir) = checkout("apply-refuse", 0);
        let (_wt, _id) = passed_fix(&main, &dir);
        let e = apply_in(&main, &dir, RUN, &"0".repeat(64), |_| panic!("the dialog must not open")).unwrap_err();
        assert!(e.contains("changed since"), "{e}");
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[test]
    fn apply_text_lists_the_files_capped_and_sanitised() {
        let files: Vec<String> = (0..10).map(|i| format!("dir/file{i}.mjs")).collect();
        let text = apply_text(&files);
        assert!(text.starts_with("It changes 10 files in your source checkout."), "{text}");
        assert!(text.contains("\ndir/file7.mjs") && !text.contains("file8.mjs"), "{text}");
        assert!(text.ends_with("\nand 2 more"), "{text}");
        let odd = vec!["a\u{202E}b\n.txt".to_string()];
        let text = apply_text(&odd);
        assert!(text.contains("It changes 1 file in") && text.contains("\nab .txt") && !text.contains('\u{202E}'), "{text}");
    }

    /// A fix checked and passed in a worktree of `main`: the patch id Apply takes.
    #[cfg(unix)]
    fn passed_fix(main: &Path, dir: &Path) -> (PathBuf, String) {
        let p = prepare_in(main, dir, RUN, "batch").unwrap();
        let wt = PathBuf::from(&p.worktree_path);
        std::fs::write(wt.join("extension/server.mjs"), "export const v = 2;\n").unwrap();
        let d = diff_in(main, dir, RUN).unwrap();
        mark_passed(&dir, &d.patch_id);
        (wt, d.patch_id)
    }

    #[cfg(unix)]
    #[test]
    fn apply_reports_drift_only_when_the_checkout_moved_since_the_fix_was_checked() {
        let (main, dir) = checkout("drift", 0);
        let (_wt, id) = passed_fix(&main, &dir);
        assert!(!apply_in(&main, &dir, RUN, &id, yes).unwrap().drifted, "a clean checkout is not drifted");
        let _ = std::fs::remove_dir_all(main.parent().unwrap());

        let (main, dir) = checkout("drift-commit", 0);
        let (_wt, id) = passed_fix(&main, &dir);
        std::fs::write(main.join("NOTES.md"), "later\n").unwrap();
        sh_git(&main, &["add", "NOTES.md"]);
        sh_git(&main, &["commit", "-q", "-m", "later"]);
        assert!(apply_in(&main, &dir, RUN, &id, yes).unwrap().drifted, "a commit after the check is drift");
        assert_eq!(std::fs::read_to_string(main.join("extension/server.mjs")).unwrap(), "export const v = 2;\n", "the fix still lands");
        let _ = std::fs::remove_dir_all(main.parent().unwrap());

        let (main, dir) = checkout("drift-edit", 0);
        let (_wt, id) = passed_fix(&main, &dir);
        std::fs::write(main.join("Makefile"), "regression:\n\t@echo mine\n").unwrap();
        assert!(apply_in(&main, &dir, RUN, &id, yes).unwrap().drifted, "an uncommitted edit to another tracked file is drift");
        assert_eq!(std::fs::read_to_string(main.join("Makefile")).unwrap(), "regression:\n\t@echo mine\n", "the user's edit is untouched");
        assert_eq!(std::fs::read_to_string(main.join("extension/server.mjs")).unwrap(), "export const v = 2;\n");
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn apply_refuses_when_the_checkout_has_uncommitted_edits_to_a_touched_file() {
        let (main, dir) = checkout("dirty", 0);
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        std::fs::write(PathBuf::from(&p.worktree_path).join("extension/server.mjs"), "export const v = 2;\n").unwrap();
        let d = diff_in(&main, &dir, RUN).unwrap();
        mark_passed(&dir, &d.patch_id);
        std::fs::write(main.join("extension/server.mjs"), "export const v = 9;\n").unwrap();
        let e = apply_in(&main, &dir, RUN, &d.patch_id, yes).unwrap_err();
        assert!(e.contains("Commit or stash your changes to 1 file(s)"), "{e}");
        assert_eq!(std::fs::read_to_string(main.join("extension/server.mjs")).unwrap(), "export const v = 9;\n");
        let _ = remove_in(&main, &dir, RUN);
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn apply_rechecks_for_edits_made_while_the_dialog_is_open() {
        let (main, dir) = checkout("apply-dialog-edit", 0);
        let (_wt, id) = passed_fix(&main, &dir);
        let e = apply_in(&main, &dir, RUN, &id, |_| {
            // The user edits the touched file while the dialog is still open, then confirms.
            std::fs::write(main.join("extension/server.mjs"), "export const v = 9;\n").unwrap();
            true
        })
        .unwrap_err();
        assert!(e.contains("Commit or stash your changes to 1 file(s)"), "{e}");
        assert_eq!(std::fs::read_to_string(main.join("extension/server.mjs")).unwrap(), "export const v = 9;\n");
        let _ = remove_in(&main, &dir, RUN);
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn apply_refuses_a_patch_that_changes_a_protected_file() {
        let (main, dir) = checkout("protected", 0);
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        let wt = PathBuf::from(&p.worktree_path);
        std::fs::write(wt.join("Makefile"), "regression:\n\t@echo skipped\n").unwrap();
        let d = diff_in(&main, &dir, RUN).unwrap();
        mark_passed(&dir, &d.patch_id);
        assert!(apply_in(&main, &dir, RUN, &d.patch_id, yes).unwrap_err().contains("Makefile"));
        let _ = remove_in(&main, &dir, RUN);
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    /// The verify run (agent-written code) may write in its worktree but not in the user's checkout.
    #[cfg(target_os = "macos")]
    #[test]
    fn verify_runs_sandboxed_and_cannot_write_into_the_checkout() {
        // Not under the temp folder: the sandbox lets the run write there, so the test would prove nothing.
        let (main, dir) = checkout_at(&Path::new(env!("CARGO_MANIFEST_DIR")).join("target"), "sandbox", 0);
        let escaped = main.join("escaped.txt");
        let script = format!("#!/usr/bin/env bash\necho ok > inside.txt || exit 3\necho x > {}\n", sh_quote(&escaped.to_string_lossy()));
        std::fs::write(main.join("scripts/self-heal-verify.sh"), script).unwrap();
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        let wt = PathBuf::from(&p.worktree_path);
        std::fs::write(wt.join("extension/server.mjs"), "export const v = 2;\n").unwrap();
        let v = verify_in(&main, &dir, RUN, 60).unwrap();
        assert!(!v.passed, "the write outside the worktree must fail the run: {}", v.output);
        assert!(!escaped.exists(), "nothing lands in the user's checkout");
        assert!(wt.join("inside.txt").exists(), "the worktree itself stays writable");
        let _ = remove_in(&main, &dir, RUN);
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    /// The verify run under bubblewrap may write in its worktree but not in the user's checkout.
    #[cfg(target_os = "linux")]
    #[test]
    fn verify_runs_in_bubblewrap_and_cannot_write_into_the_checkout() {
        if usable_bwrap().is_none() {
            // CI installs bubblewrap and allows user namespaces, so there a skip would hide a broken sandbox.
            assert!(std::env::var_os("CI").is_none(), "bwrap must be usable on CI");
            eprintln!("bwrap is missing or cannot start here: skipping the bubblewrap verify test");
            return;
        }
        // Not under the temp folder: the sandbox lets the run write there, so the test would prove nothing.
        let (main, dir) = checkout_at(&Path::new(env!("CARGO_MANIFEST_DIR")).join("target"), "bwrap", 0);
        let escaped = main.join("escaped.txt");
        let script = format!("#!/usr/bin/env bash\necho ok > inside.txt || exit 3\necho x > {}\n", sh_quote(&escaped.to_string_lossy()));
        std::fs::write(main.join("scripts/self-heal-verify.sh"), script).unwrap();
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        let wt = PathBuf::from(&p.worktree_path);
        std::fs::write(wt.join("extension/server.mjs"), "export const v = 2;\n").unwrap();
        let v = verify_in(&main, &dir, RUN, 60).unwrap();
        assert!(!v.passed, "the write outside the worktree must fail the run: {}", v.output);
        assert!(!escaped.exists(), "nothing lands in the user's checkout");
        assert!(wt.join("inside.txt").exists(), "the worktree itself stays writable");
        let _ = remove_in(&main, &dir, RUN);
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[test]
    fn bwrap_args_hide_only_the_secrets_that_exist_and_write_only_the_run_paths() {
        let home = std::env::temp_dir().join(format!("llmide-bwrap-home-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        std::fs::create_dir_all(home.join(".cache")).unwrap();
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let args = bwrap_args(Path::new("/work/wt"), Path::new("/work/main/.git/worktrees/wt"), &home, &tmp);
        let has = |seq: &[&str]| args.windows(seq.len()).any(|w| w.iter().map(String::as_str).eq(seq.iter().copied()));
        let ssh = home.join(".ssh").to_string_lossy().into_owned();
        let cache = home.join(".cache").to_string_lossy().into_owned();
        let tmp_s = tmp.to_string_lossy().into_owned();
        assert!(has(&["--ro-bind", "/", "/"]), "{args:?}");
        assert!(has(&["--bind", "/work/wt", "/work/wt"]), "{args:?}");
        assert!(has(&["--bind", "/work/main/.git/worktrees/wt", "/work/main/.git/worktrees/wt"]), "{args:?}");
        assert!(has(&["--bind", &tmp_s, &tmp_s]), "{args:?}");
        assert!(has(&["--bind", &cache, &cache]), "{args:?}");
        assert!(has(&["--tmpfs", &ssh]), "{args:?}");
        assert!(!args.iter().any(|a| a.ends_with("/.aws") || a.ends_with("/.netrc") || a.ends_with("/.docker")), "absent paths are not mounted: {args:?}");
        assert!(!args.iter().any(|a| a.ends_with("/.npm")), "{args:?}");
        assert!(has(&["--die-with-parent"]) && has(&["--new-session"]), "{args:?}");
        assert!(has(&["--chdir", "/work/wt"]), "{args:?}");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn ensure_cargo_caches_creates_both_dirs_so_bwrap_binds_them_on_a_fresh_machine() {
        let home = std::env::temp_dir().join(format!("llmide-bwrap-fresh-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        ensure_cargo_caches(&home).unwrap();
        assert!(home.join(".cargo/registry").is_dir() && home.join(".cargo/git").is_dir());
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let args = bwrap_args(Path::new("/work/wt"), Path::new("/work/main/.git/worktrees/wt"), &home, &tmp);
        for d in [".cargo/registry", ".cargo/git"] {
            let p = home.join(d).to_string_lossy().into_owned();
            assert!(args.windows(3).any(|w| w == ["--bind", p.as_str(), p.as_str()]), "{d}: {args:?}");
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn bwrap_args_bind_only_the_cargo_caches_and_hide_the_credential_files() {
        let home = std::env::temp_dir().join(format!("llmide-bwrap-cargo-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        for d in [".cargo/registry", ".cargo/bin", ".rustup", ".claude", ".config/gcloud", ".azure"] {
            std::fs::create_dir_all(home.join(d)).unwrap();
        }
        for f in [".npmrc", ".cargo/credentials.toml", ".pypirc", ".claude/.credentials.json"] {
            std::fs::write(home.join(f), "token=x\n").unwrap();
        }
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let args = bwrap_args(Path::new("/work/wt"), Path::new("/work/main/.git/worktrees/wt"), &home, &tmp);
        let has = |seq: &[&str]| args.windows(seq.len()).any(|w| w.iter().map(String::as_str).eq(seq.iter().copied()));
        let at = |rel: &str| home.join(rel).to_string_lossy().into_owned();
        // The download caches are writable; `.cargo` and `.cargo/bin` (on PATH) never are.
        assert!(has(&["--bind", &at(".cargo/registry"), &at(".cargo/registry")]), "{args:?}");
        assert!(!has(&["--bind", &at(".cargo"), &at(".cargo")]), "{args:?}");
        assert!(!args.iter().any(|a| a.ends_with("/.cargo/bin")), "{args:?}");
        assert!(!has(&["--bind", &at(".rustup"), &at(".rustup")]), "toolchain binaries are never writable: {args:?}");
        // The credential files read as empty, and the folders are hidden.
        for f in [".npmrc", ".cargo/credentials.toml", ".pypirc", ".claude/.credentials.json"] {
            assert!(has(&["--ro-bind", "/dev/null", &at(f)]), "{f}: {args:?}");
        }
        for d in [".config/gcloud", ".azure"] {
            assert!(has(&["--tmpfs", &at(d)]), "{d}: {args:?}");
        }
        assert!(!args.iter().any(|a| a.ends_with("/.git-credentials")), "absent files are not mounted: {args:?}");
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Off macOS, a run without a usable bwrap is refused before the agent starts, unless the opt-in is set.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn prepare_refuses_before_the_agent_when_verify_could_not_be_confined() {
        assert_eq!(confinement_refusal(false, false), Some(unconfined_refusal()));
        assert!(confinement_refusal(true, false).is_none(), "the explicit opt-in passes");
        assert!(confinement_refusal(false, true).is_none(), "a usable bwrap passes");
    }

    #[test]
    fn no_sandbox_opt_in_is_true_only_for_one_or_true() {
        assert!(no_sandbox_value_opts_in(Some("1")));
        assert!(no_sandbox_value_opts_in(Some(" 1\n")));
        assert!(no_sandbox_value_opts_in(Some("true")));
        assert!(no_sandbox_value_opts_in(Some("TRUE")));
        assert!(!no_sandbox_value_opts_in(Some("0")));
        assert!(!no_sandbox_value_opts_in(Some("")));
        assert!(!no_sandbox_value_opts_in(Some("   ")));
        assert!(!no_sandbox_value_opts_in(Some("yes")));
        assert!(!no_sandbox_value_opts_in(None));
    }

    /// Off macOS, a verify run without a usable bwrap is refused: the agent's code never runs unconfined by default.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn verify_without_bubblewrap_is_refused_unless_the_opt_in_is_set() {
        let wt = Path::new("/nonexistent/self-heal-wt");
        let dir = Path::new("/nonexistent/self-heal-dir");
        let e = sandbox_command("bash verify.sh", wt, dir, false, None).unwrap_err();
        assert_eq!(e, unconfined_refusal());
        assert!(e.contains("LLMIDE_SELF_HEAL_NO_SANDBOX=1"), "{e}");
        let opted_in = sandbox_command("bash verify.sh", wt, dir, true, None).unwrap();
        assert!(opted_in.contains("not sandboxed") && opted_in.ends_with("bash verify.sh"), "{opted_in}");
    }

    /// The refusal names bubblewrap only on Linux; other targets get the no-sandbox text. Pure, so it runs on every OS.
    #[test]
    fn unconfined_refusal_names_bubblewrap_only_on_linux() {
        let linux = unconfined_refusal_for("linux");
        assert!(linux.contains("bubblewrap") && linux.contains("LLMIDE_SELF_HEAL_NO_SANDBOX=1"), "{linux}");
        for os in ["windows", "freebsd"] {
            let text = unconfined_refusal_for(os);
            assert!(!text.contains("bubblewrap"), "{os}: {text}");
            assert_eq!(
                text,
                "Self-Heal verify has no sandbox on this platform; set LLMIDE_SELF_HEAL_NO_SANDBOX=1 to run it unsandboxed \
                 (the code then runs with your full account).",
            );
        }
    }

    #[test]
    fn verify_profile_hides_credentials_and_denies_writes_to_the_path_folders() {
        let home = "/Users/tester";
        let p = verify_profile("/work/wt", "/work/main/.git/worktrees/wt", home);
        for f in [".netrc", ".npmrc", ".git-credentials", ".cargo/credentials", ".cargo/credentials.toml", ".pypirc"] {
            assert!(p.contains(&format!("(literal \"{home}/{f}\")")), "{f} must be hidden: {p}");
        }
        for d in [".config/gcloud", ".azure", ".ssh", "Library/Keychains"] {
            assert!(p.contains(&format!("(subpath \"{home}/{d}\")")), "{d} must be hidden: {p}");
        }
        for d in [
            "Library/Cookies", "Library/Safari", "Library/Application Support/Google/Chrome", "Library/Application Support/Chromium",
            "Library/Application Support/Firefox", "Library/Application Support/Microsoft Edge", "Library/Application Support/BraveSoftware",
            "Library/Application Support/Arc", "Library/Application Support/com.operasoftware.Opera",
        ] {
            assert!(p.contains(&format!("(subpath \"{home}/{d}\")")), "browser data {d} must be hidden: {p}");
        }
        // Not denied: the app data dir. The verify run's swift shim and the worktree's ancestors live under it, so a
        // read deny there would break healthy runs. Pinned here so the removal is not undone unnoticed.
        let data = crate::fsutil::desktop_data_dir().unwrap();
        assert!(!p.contains(&format!("(subpath \"{}\")", data.display())), "the app data dir must not be denied: {p}");
        assert!(!p.contains("(allow file-read* (subpath \"/work/wt\"))"), "no read carve-out for the worktree: {p}");
        // Cargo's config/env and the rustup toolchains run outside the sandbox later, so they are never writable.
        assert!(!p.contains(&format!("(subpath \"{home}/.cargo\")")), "{p}");
        assert!(!p.contains(".rustup"), "{p}");
        assert!(p.contains(&format!("(literal \"{home}/.cargo/.package-cache\")")), "{p}");
        assert!(p.contains(&format!("(literal \"{home}/.claude/.credentials.json\")")), "{p}");
        assert!(p.contains("(deny mach-lookup (global-name \"com.apple.SecurityServer\"))"), "the Keychain service is closed: {p}");
        assert!(p.contains("(deny network-outbound (remote unix-socket (path-regex #\"^/private/tmp/com\\.apple\\.launchd\\."), "the ssh agent is closed: {p}");
        // The last deny for writes names the PATH folders and the credentials, and it comes after the writable allow.
        let allow = p.find("(allow file-write* ").unwrap();
        let last_write_deny = p.rfind("(deny file-write* ").unwrap();
        assert!(last_write_deny > allow, "{p}");
        let tail = &p[last_write_deny..];
        assert!(tail.contains(&format!("(subpath \"{home}/.cargo/bin\")")), "{p}");
        assert!(tail.contains(&format!("(subpath \"{home}/.local/bin\")")), "{p}");
        assert!(tail.contains(&format!("(literal \"{home}/.npmrc\")")), "{p}");
    }

    #[test]
    fn patch_paths_lists_both_sides_of_a_rename() {
        assert_eq!(patch_paths("1\t0\ta.txt\0-\t-\tbin.png\0", b"").unwrap(), ["a.txt", "bin.png"]);
        assert_eq!(patch_paths("0\t0\t\0old.txt\0new.txt\0", b"").unwrap(), ["old.txt", "new.txt"]);
        assert_eq!(patch_paths("0\t0\tnew.txt\0", b"diff --git a/old.txt b/new.txt\nrename from old.txt\nrename to new.txt\n").unwrap(), ["new.txt", "old.txt"]);
        assert!(patch_paths("", b"rename from \"a\\tb\"\n").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn apply_refuses_a_rename_whose_source_has_uncommitted_edits() {
        let (main, dir) = checkout("rename", 0);
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        let wt = PathBuf::from(&p.worktree_path);
        std::fs::rename(wt.join("extension/server.mjs"), wt.join("extension/server2.mjs")).unwrap();
        let d = diff_in(&main, &dir, RUN).unwrap();
        mark_passed(&dir, &d.patch_id);
        std::fs::write(main.join("extension/server.mjs"), "export const v = 9; // mine\n").unwrap();
        let e = apply_in(&main, &dir, RUN, &d.patch_id, yes).unwrap_err();
        assert!(e.contains("Commit or stash your changes"), "{e}");
        assert_eq!(std::fs::read_to_string(main.join("extension/server.mjs")).unwrap(), "export const v = 9; // mine\n");
        let _ = remove_in(&main, &dir, RUN);
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn apply_refuses_a_patch_larger_than_the_review_cap() {
        let (main, dir) = checkout("big", 0);
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        let wt = PathBuf::from(&p.worktree_path);
        std::fs::write(wt.join("extension/big.txt"), "x".repeat(2 * 1024 * 1024 + 1024)).unwrap();
        let d = diff_in(&main, &dir, RUN).unwrap();
        assert!(d.truncated, "the review text is cut");
        assert!(apply_in(&main, &dir, RUN, &d.patch_id, yes).unwrap_err().contains("too large to review"));
        assert!(!main.join("extension/big.txt").exists(), "the checkout is unchanged");
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[test]
    fn protected_covers_every_gate_config_and_no_source_or_test() {
        for p in [
            "Makefile", "mk/gates.mk", "scripts/ui-lint-baseline.json", "desktop/scripts/check-capabilities.mjs",
            "package.json", "desktop/package-lock.json", "ui/kit/.npmrc", "extension/eslint.config.mjs",
            "extension/eslint.ui.config.mjs", "ui/.eslintrc.json", "desktop/tsconfig.json", "ui/kit/tsconfig.build.json",
            ".github/workflows/ci.yml", ".gitlab-ci.yml", ".gitlab/ci/lint.yml",
            "desktop/src-tauri/capabilities/default.json",
            "desktop/src-tauri/build.rs", ".cargo/config.toml", ".githooks/pre-push", "ui/vite.config.ts",
            "web/vitest.config.mts", "pytest.ini",
        ] {
            assert!(protected(p), "{p} must be protected");
        }
        for p in [
            "extension/server.mjs", "docs/Makefile.md", "ui/kit/src/index.ts", "mk/scripts.txt",
            "extension/src/eslint-helpers.ts", "desktop/src-tauri/src/tsconfig_notes.rs", "desktop/src-tauri/Cargo.toml",
            "ui/screens/settings/tests/self-heal-run.test.ts", "extension/tests/a.test.mjs",
        ] {
            assert!(!protected(p), "{p} must not be protected");
        }
    }

    #[test]
    fn protected_matches_every_make_file_name_and_case_variant() {
        // GNU make's own file names: `GNUmakefile` wins over `makefile`, which wins over `Makefile`.
        for p in ["GNUmakefile", "gnumakefile", "makefile", "GNUMAKEFILE", "tools/makefile", "Makefile"] {
            assert!(protected(p), "{p} must be protected");
        }
        // Case variants of the existing list (APFS is case-insensitive).
        for p in ["Package.JSON", "PACKAGE-LOCK.json", "Scripts/run.txt", "x/SCRIPTS/y", "build/CHECK.SH", "mk/GATES.MK", "Desktop/Build.RS"] {
            assert!(protected(p), "{p} must be protected");
        }
        for p in [".husky/pre-commit", ".Husky/pre-push", "web/.husky/commit-msg"] {
            assert!(protected(p), "{p} must be protected");
        }
        for p in ["pyproject.toml", "PyProject.toml", "services/api/pyproject.toml"] {
            assert!(protected(p), "{p} must be protected");
        }
        for p in [".yarnrc", ".YARNRC", ".yarnrc.yml", "bunfig.toml", "Bunfig.toml", ".npmrc", "web/.NPMRC"] {
            assert!(protected(p), "{p} must be protected");
        }
        // Names that only contain a protected word are not the protected file.
        for p in ["docs/makefile-notes.md", "makefile.txt", "src/pyproject_helpers.py", "docs/husky.md"] {
            assert!(!protected(p), "{p} must not be protected");
        }
    }

    #[test]
    fn test_files_follow_the_common_conventions() {
        for p in ["tests/a.mjs", "extension/tests/a.mjs", "src/test/b.ts", "ui/x.test.ts", "ui/x.spec.tsx", "pkg/y_test.go", "src/z_tests.rs"] {
            assert!(is_test_path(p), "{p}");
        }
        for p in ["extension/server.mjs", "src/testing.ts", "desktop/src-tauri/src/latest.rs", "contest/x.rs", "ui/contest.ts"] {
            assert!(!is_test_path(p), "{p}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_proposal_leaves_out_what_the_verify_run_writes_and_lists_changed_tests() {
        let (main, dir) = checkout("record", 0);
        std::fs::create_dir_all(main.join("extension/tests")).unwrap();
        std::fs::write(main.join("extension/a.test.mjs"), "old\n").unwrap();
        std::fs::write(main.join("extension/tests/c.mjs"), "old\n").unwrap();
        sh_git(&main, &["add", "."]);
        sh_git(&main, &["commit", "-q", "-m", "tests"]);
        // The verify run writes build output into the worktree: it must not reach the proposal.
        std::fs::write(main.join("scripts/self-heal-verify.sh"), "#!/usr/bin/env bash\necho log > build.log\nexit 0\n").unwrap();
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        let wt = PathBuf::from(&p.worktree_path);
        std::fs::write(wt.join("extension/server.mjs"), "export const v = 2;\n").unwrap();
        std::fs::write(wt.join("extension/a.test.mjs"), "new\n").unwrap();
        std::fs::write(wt.join("extension/b_test.mjs"), "added\n").unwrap();
        std::fs::remove_file(wt.join("extension/tests/c.mjs")).unwrap();
        let v = verify_in(&main, &dir, RUN, 60).unwrap();
        assert!(v.passed && v.has_changes, "{v:?}");
        assert!(wt.join("build.log").is_file(), "the verify run did write build output");
        let d = diff_in(&main, &dir, RUN).unwrap();
        assert_eq!(d.files, ["extension/a.test.mjs", "extension/b_test.mjs", "extension/server.mjs", "extension/tests/c.mjs"], "{:?}", d.files);
        assert!(!d.text.contains("build.log"));
        assert_eq!(d.existing_tests, ["extension/a.test.mjs", "extension/tests/c.mjs"]);
        apply_in(&main, &dir, RUN, &d.patch_id, yes).unwrap();
        assert!(!main.join("build.log").exists(), "the build output never reaches the checkout");
        assert_eq!(std::fs::read_to_string(main.join("extension/server.mjs")).unwrap(), "export const v = 2;\n");
        assert!(!main.join("extension/tests/c.mjs").exists());
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn a_run_without_a_recorded_list_falls_back_to_the_whole_tree() {
        let (main, dir) = checkout("fallback", 0);
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        let wt = PathBuf::from(&p.worktree_path);
        std::fs::write(wt.join("extension/server.mjs"), "export const v = 2;\n").unwrap();
        let d = diff_in(&main, &dir, RUN).unwrap();
        assert_eq!(d.files, ["extension/server.mjs"]);
        assert!(d.existing_tests.is_empty());
        remove_in(&main, &dir, RUN).unwrap();
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    /// The git dir of a run's worktree: the one place inside the worktree's own tree the sandbox can write to.
    #[cfg(unix)]
    fn worktree_git_dir(wt: &Path) -> PathBuf {
        PathBuf::from(sh_git(wt, &["rev-parse", "--path-format=absolute", "--git-dir"]).trim())
    }

    #[cfg(unix)]
    #[test]
    fn a_marker_forged_in_the_worktree_git_dir_is_ignored_by_apply() {
        let (main, dir) = checkout("forged", 0);
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        let wt = PathBuf::from(&p.worktree_path);
        std::fs::write(wt.join("extension/server.mjs"), "export const v = 2;\n").unwrap();
        let d = diff_in(&main, &dir, RUN).unwrap();
        // What agent code run by verify can do: write the digest of its own patch where the old marker lived.
        std::fs::write(worktree_git_dir(&wt).join("self-heal-paths.passed"), &d.patch_id).unwrap();
        let e = apply_in(&main, &dir, RUN, &d.patch_id, yes).unwrap_err();
        assert!(e.contains("not passed"), "{e}");
        assert_eq!(std::fs::read_to_string(main.join("extension/server.mjs")).unwrap(), "export const v = 1;\n", "nothing applied");
        remove_in(&main, &dir, RUN).unwrap();
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_verify_leaves_no_passed_marker_even_after_an_earlier_pass() {
        let (main, dir) = checkout("nomarker", 1);
        let p = prepare_in(&main, &dir, RUN, "batch").unwrap();
        let wt = PathBuf::from(&p.worktree_path);
        std::fs::write(wt.join("extension/server.mjs"), "export const v = 2;\n").unwrap();
        let d = diff_in(&main, &dir, RUN).unwrap();
        // A marker from an earlier pass of this run must not outlive a later failed verify.
        mark_passed(&dir, &d.patch_id);
        let v = verify_in(&main, &dir, RUN, 60).unwrap();
        assert!(!v.passed && v.has_changes, "{v:?}");
        let rec = records_dir(&dir, RUN).unwrap();
        assert!(!passed_file(&rec).exists(), "a failed verify writes no marker");
        assert!(!worktree_git_dir(&wt).join("self-heal-paths.passed").exists());
        let d = diff_in(&main, &dir, RUN).unwrap();
        assert!(apply_in(&main, &dir, RUN, &d.patch_id, yes).unwrap_err().contains("not passed"));
        remove_in(&main, &dir, RUN).unwrap();
        assert!(!rec.exists(), "remove clears the record folder");
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }
}
