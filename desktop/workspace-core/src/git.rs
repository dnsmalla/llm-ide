//! Local git for the Explorer: status, diff, file-at-revision and stage/unstage.
//! No commit, push or pull here (those are later Source Control slices).
//!
//! Hardening, because the repository content is untrusted (a cloned project can try to make
//! `git` run a program):
//! - `git` is spawned directly with an argument array, never through a shell, with a cleared
//!   environment (PATH only, plus the few variables Windows needs) and
//!   `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` pointing at the null device so only the repo's own
//!   config applies. `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, `GIT_LITERAL_PATHSPECS=1`
//!   (a file named `:(glob)*` is just a file), `GIT_PAGER=cat`, `LC_ALL=C`.
//! - `core.fsmonitor`, `core.hooksPath`, `core.pager`, `core.sshCommand` and `diff.external`
//!   are forced off on the command line, and diffs run with `--no-ext-diff --no-textconv`.
//! - The repo config (and `config.worktree`, and the linked worktree / submodule git dirs) must pass
//!   the strict ALLOWLIST in `git_config.rs`; anything else makes the repo `untrusted_repo_config`:
//!   nothing runs until the user reviews it outside the app. Submodules are never descended into.
//! - `GIT_CEILING_DIRECTORIES` is the root's parent, so discovery never climbs out of the project.
//! - Output is capped and every call has a wall-clock timeout; the child is killed on either.
//! - Paths are the same relative, validated paths as the fs commands; `--` precedes them.

use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::fs::split_rel;
use crate::proc::{run_capped, Ending, Limits};
use crate::{FsError, R};

const TIMEOUT: Duration = Duration::from_secs(30);
const STATUS_CAP: usize = 16 * 1024 * 1024;
const DIFF_CAP: usize = 2 * 1024 * 1024;
const SHOW_CAP: usize = 5 * 1024 * 1024;
const MAX_STATUS_ENTRIES: usize = 20_000;
const MAX_STAGE_PATHS: usize = 500;

fn gerr<T>(code: &'static str, message: impl Into<String>) -> R<T> {
    Err(FsError { code, message: message.into() })
}

#[cfg(windows)]
const NULL_DEVICE: &str = "NUL";
#[cfg(not(windows))]
const NULL_DEVICE: &str = "/dev/null";

/// Reads one config file for the scan. `None` = absent; a symlink, a non-regular file or a read
/// error is untrusted (git would follow/parse it, we cannot vouch for it).
fn read_config(path: &Path) -> R<Option<Vec<u8>>> {
    let untrusted = |why: &str| gerr("untrusted_repo_config", format!("{why}: {}", path.display()));
    match std::fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return untrusted("cannot inspect git config"),
        Ok(m) if m.file_type().is_symlink() || !m.is_file() => return untrusted("git config is not a regular file"),
        Ok(_) => {}
    }
    let f = crate::fs::open_nofollow(path, false).map_err(|_| FsError { code: "untrusted_repo_config", message: format!("cannot read git config: {}", path.display()) })?;
    let mut b = Vec::new();
    let _ = f.take(crate::git_config::MAX_CONFIG_BYTES as u64 + 1).read_to_end(&mut b);
    Ok(Some(b))
}

/// Validates `<dir>/config` and `<dir>/config.worktree`. Git reads the latter when `extensions.worktreeConfig`
/// is on, which the allowlist accepts ONLY because this scan holds `config.worktree` to the same allowlist,
/// unconditionally (also when the key is absent, the stricter choice). `check_repo_opts` calls this for the
/// guarded git dir and for the common dir, so the main and the linked worktree's file are both covered.
fn check_git_dir(dir: &Path, allow_worktree: bool, allow_lfs: bool) -> R<Option<String>> {
    let mut wt = None;
    for name in ["config", "config.worktree"] {
        let f = dir.join(name);
        if let Some(bytes) = read_config(&f)? {
            let bytes = if allow_lfs { crate::git_config::without_standard_lfs(&bytes) } else { bytes };
            match crate::git_config::check_config_ex(&bytes, allow_worktree && name == "config") {
                Ok(w) => wt = wt.or(w),
                Err(why) => {
                    return gerr(
                        "untrusted_repo_config",
                        format!("the repository config contains a setting that is not on the safe list ({why}); review {} first", f.display()),
                    )
                }
            }
        }
    }
    Ok(wt)
}

fn untrusted<T>(why: &str) -> R<T> {
    gerr("untrusted_repo_config", why.to_string())
}

fn read_small(path: &Path) -> Option<String> {
    let f = std::fs::File::open(path).ok()?;
    let mut s = String::new();
    f.take(4096).read_to_string(&mut s).ok()?;
    Some(s)
}

/// Resolves and validates every git directory git would read for `root`.
pub(crate) fn check_repo(root: &Path) -> R<()> {
    check_repo_opts(root, false)
}

/// [`check_repo`]; with `allow_lfs` a local Git LFS setup in the config is tolerated (see `without_standard_lfs`).
/// For a caller that works in LFS repositories with the pointer files, as the Loop's worktrees do.
pub fn check_repo_opts(root: &Path, allow_lfs: bool) -> R<()> {
    let dotgit = root.join(".git");
    let meta = match std::fs::symlink_metadata(&dotgit) {
        Ok(m) => m,
        Err(_) => return gerr("not_a_repo", "this folder is not a git repository"),
    };
    if meta.file_type().is_symlink() {
        return untrusted(".git is a symbolic link");
    }
    if meta.is_dir() {
        check_git_dir(&dotgit, false, allow_lfs)?;
        return Ok(());
    }
    // `.git` FILE: `gitdir: <path>` (linked worktree, or a submodule checkout).
    let Some(text) = read_small(&dotgit) else { return untrusted("cannot read the .git file") };
    let Some(target) = text.trim().strip_prefix("gitdir:") else { return gerr("not_a_repo", "this folder is not a git repository") };
    let croot = std::fs::canonicalize(root).map_err(|e| FsError { code: "io", message: format!("cannot resolve the project root: {e}") })?;
    let target = Path::new(target.trim());
    let gd = std::fs::canonicalize(if target.is_absolute() { target.to_path_buf() } else { root.join(target) })
        .map_err(|_| FsError { code: "untrusted_repo_config", message: "the .git file points at a missing folder".into() })?;
    if !gd.is_dir() {
        return untrusted("the .git file does not point at a folder");
    }
    let inside = gd.starts_with(&croot);
    // Outside the project it must be a real linked worktree (its `gitdir` back-pointer names this
    // checkout) or a submodule git dir whose `core.worktree` names exactly this folder.
    let back_ok = read_small(&gd.join("gitdir"))
        .and_then(|b| std::fs::canonicalize(Path::new(b.trim())).ok())
        .is_some_and(|p| p == croot.join(".git") || p == dotgit);
    let wt = check_git_dir(&gd, !inside && !back_ok, allow_lfs)?;
    if !inside && !back_ok {
        let ok = wt.is_some_and(|w| std::fs::canonicalize(gd.join(w)).is_ok_and(|p| p == croot))
            && gd.components().any(|c| c.as_os_str() == "modules");
        if !ok {
            return untrusted("the .git file points outside the project and is not a linked worktree or submodule of it");
        }
    }
    if let Some(c) = read_small(&gd.join("commondir")) {
        let common = std::fs::canonicalize(gd.join(c.trim())).map_err(|_| FsError { code: "untrusted_repo_config", message: "commondir is missing".into() })?;
        if common != gd {
            if !(inside && common.starts_with(&croot)) && !back_ok {
                return untrusted("commondir points outside the project");
            }
            check_git_dir(&common, false, allow_lfs)?;
        }
    }
    Ok(())
}

fn fallback_path() -> std::ffi::OsString {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    let extras: &[&str] = if cfg!(windows) { &["C:\\Program Files\\Git\\cmd"] } else { &["/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"] };
    for extra in extras {
        let p = PathBuf::from(extra);
        if !dirs.contains(&p) {
            dirs.push(p);
        }
    }
    std::env::join_paths(dirs).unwrap_or_default()
}

/// Absolute path of `git`, searched only in ABSOLUTE PATH entries (a relative entry, or `.`,
/// could pick up a program planted in the project).
fn find_git() -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) { &["git.exe", "git.cmd"] } else { &["git"] };
    std::env::split_paths(&fallback_path())
        .filter(|d| d.is_absolute())
        .flat_map(|d| names.iter().map(move |n| d.join(n)).collect::<Vec<_>>())
        .find(|p| p.is_file())
}

/// The hardened `git` lookup (absolute PATH entries only) for callers outside this module.
pub fn git_binary() -> Option<PathBuf> {
    find_git()
}

/// The arguments that precede every git subcommand (config overrides).
pub fn base_args() -> Vec<String> {
    [
        "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "core.quotepath=false",
        "-c", "core.sshCommand=false", "-c", "diff.external=", "-c", "credential.helper=", "-c", "gc.auto=0",
        "-c", "core.untrackedCache=false", "-c", "core.attributesFile=/dev/null", "-c", "submodule.recurse=false",
        "-c", "protocol.allow=never", "-c", "status.submoduleSummary=false", "-c", "maintenance.auto=false",
        "-c", "diff.ignoreSubmodules=dirty",
        // A user's global `worktree.useRelativePaths=true` would make `git worktree add` write a relative gitdir and
        // an `extensions.relativeWorktrees` key into the repository, and both are refused by the repository check.
        "-c", "worktree.useRelativePaths=false",
    ]
    .iter()
    .map(|s| s.to_string())
    .map(|s| if cfg!(windows) { s.replace("/dev/null", "NUL") } else { s })
    .collect()
}

/// Wall-clock limit for a call that touches `n` paths or entries: 30 s plus 25 ms each, at most 5 minutes.
pub(crate) fn scaled_timeout(n: usize) -> Duration {
    (TIMEOUT + Duration::from_millis(25) * n.min(1_000_000) as u32).min(Duration::from_secs(300))
}

/// Kills the child AND everything it started (git spawns helpers: a filter, `gc`, a credential helper). On unix the
/// child leads its own process group (`process_group(0)` at spawn), so the whole group is stopped.
///
/// The callers stop git on purpose (a deadline, a cancel, an output cap) and `wait` for it themselves, so the stop is
/// immediate: a zero grace, no wait here. The signalling is `proc_group::stop_group`, the crate's one group kill.
/// On Windows there is no process group: `taskkill /T /F` ends the child's whole tree (git's helpers included) first,
/// and the child itself is killed after it, so a helper cannot keep the output pipes or a clone's folder open. The
/// system copy of taskkill is run by its absolute path, never one found on PATH (this runs next to untrusted repos).
pub(crate) fn kill_tree(child: &mut std::process::Child) {
    #[cfg(unix)]
    crate::proc_group::stop_group(child, Duration::ZERO);
    #[cfg(not(unix))]
    {
        crate::proc_group::end_tree(child.id());
        let _ = child.kill();
    }
}

pub struct Out {
    pub stdout: Vec<u8>,
    pub truncated: bool,
}

/// Per-call extras for the hardened runner. The defaults are the read-only, no-input case.
#[derive(Default)]
pub struct Opts<'a> {
    /// Bytes written to the child's stdin (a commit message, a patch); `None` = closed stdin.
    pub stdin: Option<&'a [u8]>,
    /// Let git read the USER'S global config (only for `config --get user.*`); never set for
    /// anything that can run a program.
    pub user_config: bool,
    /// Home directory override for `user_config` (tests); default is the process's own.
    pub home: Option<PathBuf>,
    /// Extra environment (author/committer identity).
    pub env: Vec<(&'static str, String)>,
    /// Wall-clock limit; default 30 s. Bulk index writes on huge trees use more.
    pub timeout: Option<Duration>,
    /// Turns OFF the runner's literal-pathspec env for a call that passes no paths. With it on, `git stash push
    /// --include-untracked` reports success and leaves the untracked files in place (checked with git 2.54).
    pub glob_pathspecs: bool,
    /// With `user_config`: also let git read the SYSTEM config (read-only lookups of plain-data keys only; Git for
    /// Windows keeps `core.autocrlf=true` there).
    pub system_config: bool,
    /// Tests only: apply the user's plain-data settings (see `user_data_args`) using this home. Outside tests they
    /// are always applied from the real home; in tests they are off unless this is set, so a developer's own global
    /// ignore file cannot change what a test sees.
    pub user_data_home: Option<PathBuf>,
    /// Lets git look ABOVE the folder for a repository (the nesting probe of `init_project_repo`). Never set for a call
    /// that reads or writes the repository itself, where the ceiling is what keeps git inside the project.
    pub discover_above: bool,
}

/// The git subcommand in `args`, skipping leading `-c <k=v>` pairs and other global options.
pub(crate) fn subcommand<'a>(args: &[&'a str]) -> &'a str {
    let mut i = 0;
    while i < args.len() {
        match args[i] {
            "-c" => i += 2,
            a if a.starts_with('-') => i += 1,
            a => return a,
        }
    }
    ""
}

/// A command that rewrites the working tree is never killed after the short default: on a large repository or a slow
/// disk a branch switch or a stash takes longer than 30 s, and killing it half-way leaves a half-updated tree and a
/// stale `index.lock` that blocks every later git call.
const TREE_TIMEOUT: Duration = Duration::from_secs(300);

fn default_timeout(args: &[&str]) -> Duration {
    match subcommand(args) {
        "switch" | "checkout" | "stash" | "merge" | "commit" | "restore" | "reset" => TREE_TIMEOUT,
        _ => TIMEOUT,
    }
}

// ---- the user's plain-data settings ---------------------------------------------------------------------------------
//
// The runner clears the environment and reads neither the global nor the system config, so that nothing in them can
// start a program. That also dropped settings that are pure data and that the user's own git honours, with results
// that damage their work: the global ignore file (so Stage All committed `.env`, `.DS_Store`, ...) and the line-ending
// settings (so on Windows whole files were committed with CRLF). These few keys are read in a separate, read-only
// lookup, validated, and handed back to every command as `-c` values. No key that can name a program is ever read.

fn user_lookup(root: &Path, args: &[&str], home: &Option<PathBuf>) -> Option<String> {
    let out = run_git_opts(root, args, 4096, &Opts { user_config: true, system_config: true, home: home.clone(), ..Opts::default() }).ok()?;
    let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!v.is_empty() && v.len() <= 1024 && !v.chars().any(|c| c.is_control())).then_some(v)
}

/// One of the accepted spellings of a plain-data value, lower-cased; anything else is dropped.
fn one_of(v: Option<String>, accepted: &[&str]) -> Option<String> {
    let v = v?.to_ascii_lowercase();
    accepted.contains(&v.as_str()).then_some(v)
}

fn home_dir(home: &Option<PathBuf>) -> Option<PathBuf> {
    home.clone().or_else(|| std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from)).filter(|p| p.is_absolute())
}

/// The user's global ignore file: `core.excludesFile`, else git's default `$XDG_CONFIG_HOME/git/ignore`
/// (`~/.config/git/ignore`). Only an absolute path to an existing file is used.
fn excludes_file(root: &Path, home: &Option<PathBuf>) -> Option<PathBuf> {
    let set = user_lookup(root, &["config", "--type=path", "--get", "core.excludesFile"], home).map(PathBuf::from);
    let fallback = || {
        let base = if home.is_some() { None } else { std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).filter(|p| p.is_absolute()) };
        Some(base.or_else(|| home_dir(home).map(|h| h.join(".config")))?.join("git").join("ignore"))
    };
    set.or_else(fallback).filter(|p| p.is_absolute() && p.is_file())
}

fn compute_user_data_args(root: &Path, home: &Option<PathBuf>) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(p) = excludes_file(root, home) {
        out.extend(["-c".to_string(), format!("core.excludesFile={}", crate::paths::plain_path(&p).display())]);
    }
    for (key, accepted) in [
        ("core.autocrlf", &["true", "false", "input"][..]),
        ("core.eol", &["lf", "crlf", "native"][..]),
        ("core.safecrlf", &["true", "false", "warn"][..]),
    ] {
        if let Some(v) = one_of(user_lookup(root, &["config", "--get", key], home), accepted) {
            out.extend(["-c".to_string(), format!("{key}={v}")]);
        }
    }
    out
}

const USER_DATA_TTL: Duration = Duration::from_secs(15);
type UserDataCache = std::sync::Mutex<std::collections::HashMap<PathBuf, (Instant, Vec<String>)>>;
static USER_DATA: std::sync::LazyLock<UserDataCache> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

/// `-c` arguments carrying the user's plain-data settings for `root`. Looked up at most every 15 s per repository:
/// each lookup starts git a few times, and the runner is called for every status refresh.
pub(crate) fn user_data_args(root: &Path, home: &Option<PathBuf>) -> Vec<String> {
    if cfg!(test) || home.is_some() {
        return compute_user_data_args(root, home);
    }
    let mut cache = USER_DATA.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, args)) = cache.get(root) {
        if at.elapsed() < USER_DATA_TTL {
            return args.clone();
        }
    }
    drop(cache);
    let args = compute_user_data_args(root, home);
    cache = USER_DATA.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() > 64 { cache.clear(); }
    cache.insert(root.to_path_buf(), (Instant::now(), args.clone()));
    args
}

// ---- Git LFS --------------------------------------------------------------------------------------------------------
//
// LFS works through filter programs (`git lfs clean` / `smudge`), which this runner never starts. On a repository that
// uses LFS that is not a missing feature but a way to damage it: staging stores the whole binary as an ordinary blob,
// and anything that checks files out writes the LFS pointer text over the real file. Such commands are refused with a
// message that says so, instead of being run.

/// True when a line of a gitattributes file assigns the LFS filter (comments and other filters do not count).
pub(crate) fn attributes_use_lfs(text: &str) -> bool {
    text.lines().map(str::trim).any(|l| !l.starts_with('#') && l.split_whitespace().skip(1).any(|a| a == "filter=lfs"))
}

fn read_capped(path: &Path) -> String {
    let Ok(f) = std::fs::File::open(path) else { return String::new() };
    let mut s = Vec::new();
    let _ = f.take(256 * 1024).read_to_end(&mut s);
    String::from_utf8_lossy(&s).into_owned()
}

fn compute_uses_lfs(root: &Path) -> bool {
    if attributes_use_lfs(&read_capped(&root.join(".gitattributes"))) || attributes_use_lfs(&read_capped(&root.join(".git").join("info").join("attributes"))) {
        return true;
    }
    // Attribute files in sub-folders (tracked ones are enough: an LFS repository commits them).
    let Ok(out) = run_git_opts(root, &["ls-files", "-z", "--", ":(glob)**/.gitattributes"], 256 * 1024, &Opts { glob_pathspecs: true, ..Opts::default() }) else { return false };
    out.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()).take(200).any(|p| attributes_use_lfs(&read_capped(&root.join(String::from_utf8_lossy(p).as_ref()))))
}

static LFS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<PathBuf, (Instant, bool)>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

pub(crate) fn uses_lfs(root: &Path) -> bool {
    if cfg!(test) {
        return compute_uses_lfs(root);
    }
    if let Some((at, v)) = LFS.lock().unwrap_or_else(|e| e.into_inner()).get(root) {
        if at.elapsed() < USER_DATA_TTL {
            return *v;
        }
    }
    let v = compute_uses_lfs(root);
    let mut cache = LFS.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() > 64 { cache.clear(); }
    cache.insert(root.to_path_buf(), (Instant::now(), v));
    v
}

/// True for a command that would run file content through the filters: staging, or anything that checks files out.
/// Index-only and read-only forms are left alone (`restore --staged`, `switch -c`, `stash list`, `commit`).
pub(crate) fn needs_filters(args: &[&str]) -> bool {
    let has = |x: &str| args.contains(&x);
    match subcommand(args) {
        // Aborting a merge puts back the content the user had before it; refusing that would leave a merge started in
        // a terminal with no way out from the panel.
        "merge" => !has("--abort"),
        "add" | "apply" | "checkout" | "reset" => true,
        "restore" => !has("--staged") || has("--worktree"),
        "switch" => !args.iter().skip_while(|a| **a != "switch").any(|a| *a == "-c"),
        "stash" => has("push") || has("apply") || has("pop"),
        _ => false,
    }
}

pub(crate) const LFS_REFUSED: &str = "This repository uses Git LFS, and LLM-IDE's Source Control does not run the LFS filters. Staging here would store the large files as ordinary git blobs, and switching, discarding, stashing or merging would write LFS pointer text over the real files. Do this step with git in a terminal.";

/// Runs `git <base> args` in `root`. `Err` on spawn failure, timeout or non-zero exit (stderr in the message).
pub fn run_git(root: &Path, args: &[&str], cap: usize) -> R<Out> {
    run_git_opts(root, args, cap, &Opts::default())
}

pub fn run_git_opts(root: &Path, args: &[&str], cap: usize, opts: &Opts) -> R<Out> {
    check_repo(root)?;
    if !opts.user_config && needs_filters(args) && uses_lfs(root) {
        return gerr("lfs_unsupported", LFS_REFUSED);
    }
    let git = find_git().ok_or(FsError { code: "git_unavailable", message: "git was not found on PATH".into() })?;
    run_git_with(&git, root, args, cap, opts)
}

/// Whether the subcommand only reads the repository. Only these may be stopped at the output cap; anything not listed
/// is treated as a write (it runs to the end, and its capped output is never a success on a non-zero exit).
fn is_read_only(args: &[&str]) -> bool {
    matches!(
        subcommand(args),
        "status" | "diff" | "show" | "log" | "ls-files" | "rev-parse" | "cat-file" | "for-each-ref" | "check-ignore" | "check-ref-format" | "merge-base"
    )
}

/// The spawn-and-capture step every call goes through. `run_git_opts` adds the repository checks in front of it;
/// the one caller that runs before a repository exists (`init_project_repo`) comes here directly, so there is still
/// only one runner.
fn run_git_with(git: &Path, root: &Path, args: &[&str], cap: usize, opts: &Opts) -> R<Out> {
    // The user's ignore file and line-ending settings (plain data). Never for the lookups themselves (`user_config`).
    let user_data = if opts.user_config {
        Vec::new()
    } else if let Some(h) = &opts.user_data_home {
        user_data_args(root, &Some(h.clone()))
    } else if cfg!(test) {
        Vec::new()
    } else {
        user_data_args(root, &None)
    };
    let mut cmd = Command::new(git);
    cmd.args(base_args()).args(user_data).args(args).current_dir(root).env_clear();
    cmd.env("PATH", fallback_path()).env("GIT_TERMINAL_PROMPT", "0");
    if !(opts.user_config && opts.system_config) {
        cmd.env("GIT_CONFIG_NOSYSTEM", "1").env("GIT_CONFIG_SYSTEM", NULL_DEVICE);
    }
    cmd
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_LITERAL_PATHSPECS", if opts.glob_pathspecs { "0" } else { "1" })
        .env("GIT_PAGER", "cat")
        .env("LC_ALL", "C");
    if opts.user_config {
        // Read-only lookup of the user's own identity: point git at their real global config.
        match &opts.home {
            Some(h) => {
                // Git for Windows cannot read `~/.gitconfig` under a `\\?\` home.
                let h = crate::paths::plain_path(h);
                cmd.env("HOME", &h).env("USERPROFILE", &h).env("XDG_CONFIG_HOME", h.join(".config"));
            }
            None => {
                for k in ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"] {
                    if let Some(v) = std::env::var_os(k) {
                        cmd.env(k, v);
                    }
                }
            }
        }
    } else {
        cmd.env("GIT_CONFIG_GLOBAL", NULL_DEVICE);
    }
    for (k, v) in &opts.env {
        cmd.env(k, v);
    }
    // The ceiling is what keeps every normal call inside the project. The nesting probe is the one call that must see
    // the ancestors, so it lifts the ceiling; it reads nothing but the answer to "is this inside a work tree".
    if let Some(parent) = root.parent().filter(|_| !opts.discover_above) {
        cmd.env("GIT_CEILING_DIRECTORIES", crate::paths::plain_path(parent));
    }
    for k in ["SYSTEMROOT", "TEMP", "TMP", "TMPDIR"] {
        if let Some(v) = std::env::var_os(k) {
            cmd.env(k, v);
        }
    }
    cmd.stdin(if opts.stdin.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| FsError { code: "git_unavailable", message: format!("cannot run git: {e}") })?;
    if let (Some(data), Some(mut si)) = (opts.stdin, child.stdin.take()) {
        // Written on its own thread so a child that stops reading cannot block us; dropping `si` closes stdin.
        let data = data.to_vec();
        std::thread::spawn(move || {
            use std::io::Write;
            let _ = si.write_all(&data);
        });
    }
    let read_only = is_read_only(args);
    let limits = Limits {
        timeout: opts.timeout.unwrap_or_else(|| default_timeout(args)),
        cancel: None,
        stdout_cap: Some(cap),
        // Eight KiB of stderr is enough for git's message; the rest is drained so the child never blocks.
        stderr_keep: 8192,
        // Output cap reached: a read-only command is stopped instead of running on. A write is never stopped, because
        // a killed write leaves the repository half-changed.
        stop_on_stdout_end: read_only,
    };
    let ran = run_capped(&mut child, &limits, |_| Ok(()));
    let (stdout, truncated, stderr) = (ran.stdout, ran.stdout_truncated, ran.stderr);
    let status = match ran.ending {
        Ending::Exited(status) => Some(status),
        _ => None,
    };
    match status {
        // Nothing is cleaned up here: an `index.lock` left by the killed process may remain. Removing it blindly could
        // break a git running elsewhere, so the user decides.
        None => gerr("git_timeout", "git took too long and was stopped. A stale .git/index.lock may remain; close other git tools, delete it if no git is running, and try again"),
        Some(s) if s.success() || (read_only && truncated) => Ok(Out { stdout, truncated }),
        Some(_) => {
            let msg = String::from_utf8_lossy(&stderr).trim().to_string();
            let code = if msg.contains("not a git repository") { "not_a_repo" } else { "git_failed" };
            gerr(code, msg)
        }
    }
}

/// Makes a just-created project folder a repository on branch `main`, with no commit (a commit needs a user identity,
/// which a server may not have). Returns `Ok(true)` when it made the repository and `Ok(false)` when there was nothing
/// to do: `root` already has a `.git`, or `root` is inside another work tree (a repository nested in a parent would
/// hide the parent's files from it). An `Err` means the repository was wanted and could not be made (git is missing,
/// or git could not say whether `root` is inside one); the caller shows it as a warning. `git init -b` is avoided on
/// purpose: Git 2.25 (Ubuntu 20.04) has no `-b`, so the branch is set afterwards.
pub(crate) fn init_project_repo(root: &Path) -> R<bool> {
    init_project_repo_with(root, find_git().as_deref())
}

/// `init_project_repo` with the git binary given, so a test can show the failure when git is missing.
pub(crate) fn init_project_repo_with(root: &Path, git: Option<&Path>) -> R<bool> {
    let Some(git) = git else {
        return Err(FsError { code: "git_missing", message: "git is not installed on this machine".into() });
    };
    if std::fs::symlink_metadata(root.join(".git")).is_ok() {
        return Ok(false);
    }
    let probe = Opts { discover_above: true, ..Opts::default() };
    match run_git_with(git, root, &["rev-parse", "--is-inside-work-tree"], 64, &probe) {
        // Git found a repository: a work tree, a `.git` folder or a bare repository. Never nest in any of them.
        Ok(_) => return Ok(false),
        // Only git's own "not a git repository" lets us create one. Any other failure (dubious ownership, a crash, a
        // timeout) means git could not say, so the folder is left alone and the caller is told why.
        Err(e) if e.code == "not_a_repo" => {}
        Err(e) => return Err(FsError { code: "git_unavailable", message: format!("git could not check the folder: {}", e.message) }),
    }
    // From here the `.git` is ours (it did not exist above). A half-made one is removed so HEAD never stays on master.
    let made = run_git_with(git, root, &["init", "-q"], 4096, &Opts::default())
        .and_then(|_| run_git_with(git, root, &["symbolic-ref", "HEAD", "refs/heads/main"], 4096, &Opts::default()));
    match made {
        Ok(_) => Ok(true),
        Err(e) => {
            let _ = std::fs::remove_dir_all(root.join(".git"));
            Err(e)
        }
    }
}

// ---- status ------------------------------------------------------------------------------

#[derive(Serialize, Debug, PartialEq, Default)]
pub struct StatusEntry {
    pub path: String,
    pub orig_path: Option<String>,
    /// Index column (`.` unchanged, `M`, `A`, `D`, `R`, `C`, `T`, `U`).
    pub index: char,
    /// Worktree column.
    pub worktree: char,
    /// `changed`, `renamed`, `unmerged`, `untracked`.
    pub kind: &'static str,
    /// The path is a submodule (gitlink): staged as a commit pointer, never discarded here.
    pub submodule: bool,
}

#[derive(Serialize, Debug, PartialEq, Default)]
pub struct GitStatus {
    pub branch: Option<String>,
    pub head: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub entries: Vec<StatusEntry>,
    pub truncated: bool,
    /// A merge is in progress (`MERGE_HEAD` exists): the UI offers Abort merge. Set by `status`, not by `parse_status`.
    pub merging: bool,
}

/// Parses `git status --porcelain=v2 -z --branch` output.
pub(crate) fn parse_status(raw: &[u8]) -> GitStatus {
    let text = String::from_utf8_lossy(raw);
    let mut st = GitStatus::default();
    let mut it = text.split('\0').peekable();
    while let Some(rec) = it.next() {
        if rec.is_empty() {
            continue;
        }
        if let Some(h) = rec.strip_prefix("# ") {
            let mut p = h.splitn(2, ' ');
            match (p.next(), p.next()) {
                (Some("branch.oid"), Some(v)) => st.head = (v != "(initial)").then(|| v.to_string()),
                (Some("branch.head"), Some(v)) => st.branch = (v != "(detached)").then(|| v.to_string()),
                (Some("branch.upstream"), Some(v)) => st.upstream = Some(v.to_string()),
                (Some("branch.ab"), Some(v)) => {
                    for tok in v.split(' ') {
                        if let Some(n) = tok.strip_prefix('+') {
                            st.ahead = n.parse().unwrap_or(0);
                        } else if let Some(n) = tok.strip_prefix('-') {
                            st.behind = n.parse().unwrap_or(0);
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        if st.entries.len() >= MAX_STATUS_ENTRIES {
            st.truncated = true;
            break;
        }
        let kind = rec.as_bytes()[0];
        let xy = |s: &str| {
            let mut c = s.chars();
            (c.next().unwrap_or('.'), c.next().unwrap_or('.'))
        };
        match kind {
            b'1' => {
                // 1 XY sub mH mI mW hH hI path
                let f: Vec<&str> = rec.splitn(9, ' ').collect();
                if f.len() == 9 {
                    let (i, w) = xy(f[1]);
                    st.entries.push(StatusEntry { path: f[8].into(), orig_path: None, index: i, worktree: w, kind: "changed", submodule: f[2].starts_with('S') });
                }
            }
            b'2' => {
                // 2 XY sub mH mI mW hH hI Xscore path \0 origPath
                let f: Vec<&str> = rec.splitn(10, ' ').collect();
                if f.len() == 10 {
                    let (i, w) = xy(f[1]);
                    let orig = it.next().map(str::to_string);
                    st.entries.push(StatusEntry { path: f[9].into(), orig_path: orig, index: i, worktree: w, kind: "renamed", submodule: f[2].starts_with('S') });
                }
            }
            b'u' => {
                // u XY sub m1 m2 m3 mW h1 h2 h3 path
                let f: Vec<&str> = rec.splitn(11, ' ').collect();
                if f.len() == 11 {
                    let (i, w) = xy(f[1]);
                    st.entries.push(StatusEntry { path: f[10].into(), orig_path: None, index: i, worktree: w, kind: "unmerged", submodule: f[2].starts_with('S') });
                }
            }
            b'?' => st.entries.push(StatusEntry { path: rec.get(2..).unwrap_or("").into(), orig_path: None, index: '.', worktree: '?', kind: "untracked", submodule: false }),
            _ => {}
        }
    }
    st
}

pub fn status(root: &Path) -> R<GitStatus> {
    let out = run_git(root, &["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=normal", "--ignore-submodules=dirty"], STATUS_CAP)?;
    let mut s = parse_status(&out.stdout);
    s.truncated |= out.truncated;
    s.merging = run_git(root, &["rev-parse", "-q", "--verify", "MERGE_HEAD"], 256).is_ok();
    Ok(s)
}

// ---- diff / show / stage -----------------------------------------------------------------

pub(crate) fn rel_arg(rel: &str) -> R<String> {
    let parts = split_rel(rel)?;
    if parts.is_empty() {
        return gerr("invalid_path", "a file path is required");
    }
    // Same check as the fs commands: `.git.`, `GIT~1` and `.git:stream` address the metadata folder on Windows and macOS.
    if parts.iter().any(|p| crate::fs::is_git_component(p)) {
        return gerr("invalid_path", "the .git folder is not addressable");
    }
    Ok(rel.to_string())
}

#[derive(Serialize, Debug)]
pub struct DiffResult {
    pub text: String,
    pub truncated: bool,
}

pub fn diff(root: &Path, path: &str, staged: bool) -> R<DiffResult> {
    let p = rel_arg(path)?;
    let mut args = vec!["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
    if staged {
        args.push("--cached");
    }
    args.extend(["--", &p]);
    let out = run_git(root, &args, DIFF_CAP)?;
    Ok(DiffResult { text: String::from_utf8_lossy(&out.stdout).into_owned(), truncated: out.truncated })
}

#[derive(Serialize, Debug)]
pub struct ShowResult {
    /// False when the file is not in that revision (new file): `text` is empty.
    pub exists: bool,
    pub text: String,
    pub truncated: bool,
}

/// Content of `path` at `HEAD` (`rev = "head"`) or in the index (`"index"`), for the diff editor.
pub fn show(root: &Path, path: &str, rev: &str) -> R<ShowResult> {
    let p = rel_arg(path)?;
    let spec = match rev {
        "head" => format!("HEAD:{p}"),
        "index" => format!(":{p}"),
        _ => return gerr("invalid_path", "rev must be head or index"),
    };
    // `cat-file -e` first: a missing path is a normal answer, not an error.
    if run_git(root, &["cat-file", "-e", &spec], 16).is_err() {
        return Ok(ShowResult { exists: false, text: String::new(), truncated: false });
    }
    let out = run_git(root, &["--no-pager", "show", "--no-textconv", &spec], SHOW_CAP)?;
    Ok(ShowResult { exists: true, text: String::from_utf8_lossy(&out.stdout).into_owned(), truncated: out.truncated })
}

pub fn stage(root: &Path, paths: &[String], stage: bool) -> R<()> {
    if paths.is_empty() || paths.len() > MAX_STAGE_PATHS {
        return gerr("too_large", format!("stage between 1 and {MAX_STAGE_PATHS} paths per call"));
    }
    let rels = paths.iter().map(|p| rel_arg(p)).collect::<R<Vec<_>>>()?;
    let mut args: Vec<&str> = if stage {
        vec!["add", "-A", "--"]
    } else if run_git(root, &["rev-parse", "--verify", "-q", "HEAD"], 256).is_ok() {
        vec!["restore", "--staged", "--"]
    } else {
        // No commit yet: there is no HEAD to restore from.
        vec!["rm", "--cached", "-r", "-q", "--"]
    };
    args.extend(rels.iter().map(String::as_str));
    // `add`/`restore` write the index, so they must not use optional-lock avoidance of reads only; they take their own lock.
    run_git_opts(root, &args, 64 * 1024, &Opts { timeout: Some(scaled_timeout(rels.len() * 20)), ..Opts::default() }).map(|_| ())
}

/// The repository Source Control works in, and its project-relative folder (`""` = the project itself).
pub struct ScmRoot {
    pub repo: PathBuf,
    pub prefix: String,
}

impl ScmRoot {
    /// A project-relative path from the webview as a path inside the repository; anything outside it is refused.
    pub(crate) fn to_repo(&self, rel: &str) -> R<String> {
        if self.prefix.is_empty() {
            return Ok(rel.to_string());
        }
        match rel.strip_prefix(self.prefix.as_str()).and_then(|r| r.strip_prefix('/')) {
            Some(r) if !r.is_empty() => Ok(r.to_string()),
            _ => gerr("invalid_path", "the path is outside the repository"),
        }
    }

    pub(crate) fn to_repo_all(&self, rels: &[String]) -> R<Vec<String>> {
        rels.iter().map(|r| self.to_repo(r)).collect()
    }

    /// A repository-relative path git printed, as the project-relative path the Explorer opens.
    pub(crate) fn to_project(&self, rel: &str) -> String {
        if self.prefix.is_empty() { rel.to_string() } else { format!("{}/{rel}", self.prefix) }
    }
}

/// The inherited environment minus what could redirect git's config, repository or credential helpers: `GIT_DIR`,
/// `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_NAMESPACE`, `GIT_ASKPASS` and every
/// `GIT_CONFIG*` (the config-pair list, `GIT_CONFIG_GLOBAL`, ...) except `GIT_CONFIG_NOSYSTEM`.
///
/// NOTE: this is the UNION of two lists that used to differ. The credential helper dropped all of the above; the clone
/// dropped only the `GIT_CONFIG_COUNT/KEY_n/VALUE_n` pairs. A clone now also ignores a `GIT_CONFIG_GLOBAL` or
/// `GIT_ASKPASS` set in the caller's shell, which is what keeps an anonymous retry free of any inherited credential.
pub fn scrub_env(parent: impl IntoIterator<Item = (OsString, OsString)>) -> Vec<(OsString, OsString)> {
    // GIT_ASKPASS is this path's addition: a clone or a credential helper must not inherit a password program. The
    // Loop path does not strip it (its list is `GIT_OVERRIDES`, which has the loop-only names instead).
    let dropped = |name: &OsStr| {
        name.to_str().is_some_and(|n| {
            (n.starts_with("GIT_CONFIG") && n != "GIT_CONFIG_NOSYSTEM") || GIT_REDIRECT_ENV.contains(&n) || n == "GIT_ASKPASS"
        })
    };
    parent.into_iter().filter(|(name, _)| !dropped(name)).collect()
}

/// The redirect names every git path strips, written once. `GIT_REDIRECT_ENV` is this list; `loops::exec_git` appends
/// its own names to the same macro, so the shared six cannot drift between the two paths.
macro_rules! git_env_list {
    ($($extra:literal),* $(,)?) => {
        &[
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
            "GIT_OBJECT_DIRECTORY",
            "GIT_NAMESPACE",
            $($extra),*
        ]
    };
}
pub(crate) use git_env_list;

/// The repository redirects shared by every git path (see `git_env_list`).
pub const GIT_REDIRECT_ENV: &[&str] = git_env_list!();

/// The repository a project works in: Source Control (`scm_root`) and the Loop (`loops::spec::work_root`) both use
/// this one rule. A git clone under `code/` wins (the first one in sorted order); else the project folder when it has
/// `.git`; else `None`, and each caller applies its own fallback.
pub(crate) fn project_repo(root: &Path) -> Option<ScmRoot> {
    if let Some(clone) = code_clone(root) {
        return Some(clone);
    }
    std::fs::symlink_metadata(root.join(".git")).is_ok().then(|| ScmRoot { repo: root.to_path_buf(), prefix: String::new() })
}

/// The folders under `code/` that the project may use, sorted, hidden names skipped. This is the one listing of
/// `code/` for Source Control, the Loop and the Graph, so they cannot disagree about which folder is "the" repo.
/// A symlink counts only when it resolves inside the project: a link out is skipped, so no caller reads or runs git
/// outside the project. `code` itself must be a real folder, for the same reason.
pub(crate) fn code_children(root: &Path) -> Vec<String> {
    let code = root.join("code");
    if !std::fs::symlink_metadata(&code).is_ok_and(|m| m.is_dir()) {
        return Vec::new();
    }
    let Ok(project) = std::fs::canonicalize(root) else { return Vec::new() };
    let mut names: Vec<String> = std::fs::read_dir(&code)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| is_code_child_folder(e, &project))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| !n.starts_with('.'))
        .collect();
    names.sort();
    names
}

/// True for a real folder under `code/`, or a symlink that resolves to a folder inside `project`.
fn is_code_child_folder(entry: &std::fs::DirEntry, project: &Path) -> bool {
    let Ok(file_type) = entry.file_type() else { return false };
    if file_type.is_dir() {
        return true;
    }
    file_type.is_symlink()
        && std::fs::canonicalize(entry.path()).is_ok_and(|real| real.is_dir() && real.starts_with(project))
}

/// The first git clone under `code/` (see `code_children`), if it is inside the project.
fn code_clone(root: &Path) -> Option<ScmRoot> {
    let name = code_children(root).into_iter().find(|n| std::fs::symlink_metadata(root.join("code").join(n).join(".git")).is_ok())?;
    let repo = root.join("code").join(&name);
    // Re-checked after the listing: the folder may have been swapped for a link out of the project since.
    let inside = match (std::fs::canonicalize(root), std::fs::canonicalize(&repo)) {
        (Ok(r), Ok(c)) => c.starts_with(&r),
        _ => false,
    };
    inside.then(|| ScmRoot { repo, prefix: format!("code/{name}") })
}

/// The repository Source Control works in: `project_repo`, else the project folder itself.
pub(crate) fn scm_root(root: &Path) -> ScmRoot {
    project_repo(root).unwrap_or_else(|| ScmRoot { repo: root.to_path_buf(), prefix: String::new() })
}

#[derive(Serialize, Deserialize)]
pub struct DiffReq {
    pub path: String,
    #[serde(default)]
    pub staged: bool,
}

#[derive(Serialize, Deserialize)]
pub struct ShowReq {
    pub path: String,
    pub rev: String,
}

#[derive(Serialize, Deserialize)]
pub struct StageReq {
    pub paths: Vec<String>,
    pub stage: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn have_git() -> bool {
        Command::new("git").arg("--version").output().is_ok_and(|o| o.status.success())
    }

    use crate::test_util::TempDirGuard;

    fn scratch(name: &str) -> TempDirGuard {
        TempDirGuard::scratch("llmide-git", name)
    }

    fn g(root: &Path, args: &[&str]) {
        let o = Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"])
            .args(args)
            .current_dir(root)
            .env("GIT_CONFIG_GLOBAL", NULL_DEVICE).env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stderr));
    }

    #[test]
    fn the_subcommand_is_found_behind_global_options() {
        assert_eq!(subcommand(&["status", "--porcelain"]), "status");
        assert_eq!(subcommand(&["-c", "commit.gpgsign=false", "stash", "push"]), "stash");
        assert_eq!(subcommand(&["--no-pager", "show", "x"]), "show");
        assert_eq!(subcommand(&[]), "");
    }

    #[test]
    fn rel_arg_refuses_the_windows_spellings_of_the_git_folder() {
        for bad in [".git.", "GIT~1/config", "x/.git::$INDEX_ALLOCATION", ".git:stream"] {
            assert!(rel_arg(bad).is_err(), "{bad} must be refused");
        }
        for ok in ["src/git.rs", ".github/workflows/x.yml"] {
            assert_eq!(rel_arg(ok).unwrap(), ok);
        }
    }

    #[test]
    fn tree_writing_commands_get_the_long_timeout() {
        for a in [&["switch", "--no-guess", "x"][..], &["-c", "commit.gpgsign=false", "stash", "push"], &["commit", "-F", "-"], &["merge", "x"], &["restore", "--worktree", "--", "a"]] {
            assert_eq!(default_timeout(a), TREE_TIMEOUT, "{a:?}");
        }
        assert_eq!(default_timeout(&["status"]), TIMEOUT);
        assert_eq!(default_timeout(&["diff", "--no-ext-diff"]), TIMEOUT);
    }

    #[test]
    fn lfs_attributes_and_the_commands_that_need_the_filters() {
        assert!(attributes_use_lfs("*.psd filter=lfs diff=lfs merge=lfs -text\n"));
        assert!(attributes_use_lfs("# media\n  assets/** filter=lfs\n"));
        assert!(!attributes_use_lfs("# *.psd filter=lfs\n*.txt text\n*.x filter=other\n"));
        assert!(!attributes_use_lfs(""));
        for writes in [&["add", "--", "a"][..], &["apply", "--cached", "-"], &["switch", "--no-guess", "x"], &["restore", "--worktree", "--", "a"], &["restore", "--", "a"], &["-c", "commit.gpgsign=false", "stash", "push"], &["stash", "pop"], &["merge", "x"]] {
            assert!(needs_filters(writes), "{writes:?}");
        }
        for safe in [&["status"][..], &["restore", "--staged", "--", "a"], &["switch", "-c", "new"], &["stash", "list", "-z"], &["stash", "drop"], &["commit", "-F", "-"], &["diff"], &["rm", "--cached", "-r", "--", "a"], &["config", "--get", "user.name"], &["merge", "--abort"]] {
            assert!(!needs_filters(safe), "{safe:?}");
        }
    }

    #[test]
    fn an_lfs_repository_refuses_staging_and_checkouts_but_still_reads() {
        if !have_git() {
            return;
        }
        let r = scratch("lfs-refuse");
        g(&r, &["init", "-q"]);
        fs::write(r.join(".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n").unwrap();
        fs::write(r.join("big.bin"), vec![7u8; 4096]).unwrap();
        let add = run_git(&r, &["add", "--", "big.bin"], 4096);
        assert_eq!(add.as_ref().err().map(|e| e.code), Some("lfs_unsupported"), "staging would store the binary as an ordinary blob");
        assert!(add.err().unwrap().message.contains("Git LFS"));
        assert_eq!(run_git(&r, &["switch", "--no-guess", "x"], 4096).err().map(|e| e.code), Some("lfs_unsupported"));
        // Nothing was staged, and reading still works.
        let st = run_git(&r, &["status", "--porcelain"], 4096).unwrap();
        assert!(String::from_utf8_lossy(&st.stdout).contains("?? big.bin"));
        // A sub-folder's attribute file counts once it is tracked.
        let n = scratch("lfs-nested");
        g(&n, &["init", "-q"]);
        fs::create_dir_all(n.join("assets")).unwrap();
        fs::write(n.join("assets/.gitattributes"), "*.psd filter=lfs\n").unwrap();
        assert!(!uses_lfs(&n));
        g(&n, &["add", "assets/.gitattributes"]);
        assert!(uses_lfs(&n));
        let _ = fs::remove_dir_all(&r);
        let _ = fs::remove_dir_all(&n);
    }

    #[test]
    fn the_users_global_ignore_file_and_line_ending_settings_reach_every_command() {
        if !have_git() {
            return;
        }
        let r = scratch("user-data");
        g(&r, &["init", "-q"]);
        fs::write(r.join(".env"), "SECRET=1\n").unwrap();
        fs::write(r.join("app.txt"), "a\n").unwrap();
        let untracked = |opts: &Opts| String::from_utf8_lossy(&run_git_opts(&r, &["status", "--porcelain"], 4096, opts).unwrap().stdout).into_owned();

        // Before: with the user's settings unread, the secret file is offered for staging (Stage All would commit it).
        assert!(untracked(&Opts::default()).contains(".env"));

        // The default location, ~/.config/git/ignore.
        let h1 = scratch("user-data-home1");
        fs::create_dir_all(h1.join(".config/git")).unwrap();
        fs::write(h1.join(".config/git/ignore"), ".env\n").unwrap();
        let with1 = untracked(&Opts { user_data_home: Some(h1.to_path_buf()), ..Opts::default() });
        assert!(!with1.contains(".env") && with1.contains("app.txt"), "{with1}");

        // core.excludesFile in the global config, with `~` expanded, plus the line-ending settings.
        let h2 = scratch("user-data-home2");
        fs::write(h2.join("my-ignore"), ".env\n").unwrap();
        fs::write(h2.join(".gitconfig"), "[core]\n\texcludesFile = ~/my-ignore\n\tautocrlf = input\n\teol = lf\n\tsafecrlf = bogus\n").unwrap();
        let args = user_data_args(&r, &Some(h2.to_path_buf()));
        assert!(args.iter().any(|a| a.starts_with("core.excludesFile=") && a.ends_with("my-ignore")), "{args:?}");
        assert!(args.contains(&"core.autocrlf=input".to_string()) && args.contains(&"core.eol=lf".to_string()), "{args:?}");
        assert!(!args.iter().any(|a| a.starts_with("core.safecrlf=")), "an unknown value is dropped, not passed on: {args:?}");
        assert!(args.iter().step_by(2).all(|a| a == "-c"), "only -c pairs: {args:?}");
        assert!(!untracked(&Opts { user_data_home: Some(h2.to_path_buf()), ..Opts::default() }).contains(".env"));

        // Nothing that can run a program is ever taken from the user's config.
        let h3 = scratch("user-data-home3");
        fs::write(h3.join(".gitconfig"), "[core]\n\tfsmonitor = /bin/false\n\tpager = /bin/false\n\thooksPath = /tmp\n[alias]\n\tstatus = !false\n").unwrap();
        // Only the allow-listed data keys may come through (Git for Windows' own system config sets core.autocrlf).
        let a3 = user_data_args(&r, &Some(h3.to_path_buf()));
        assert!(a3.iter().step_by(2).all(|a| a == "-c"), "only -c pairs: {a3:?}");
        assert!(a3.iter().skip(1).step_by(2).all(|a| ["core.autocrlf=", "core.eol=", "core.safecrlf="].iter().any(|k| a.starts_with(k))), "{a3:?}");
        assert!(untracked(&Opts { user_data_home: Some(h3.to_path_buf()), ..Opts::default() }).contains(".env"));
        for d in [&r, &h1, &h2, &h3] {
            let _ = fs::remove_dir_all(d);
        }
    }

    #[test]
    fn scm_root_uses_the_first_clone_under_code_when_the_project_is_not_a_repository() {
        let root = scratch("scm-root");
        assert_eq!(scm_root(&root).repo, root.to_path_buf());
        assert_eq!(scm_root(&root).prefix, "");
        fs::create_dir_all(root.join("code/a-plain-folder")).unwrap();
        fs::create_dir_all(root.join("code/.hidden/.git")).unwrap();
        fs::create_dir_all(root.join("code/smart-input/.git")).unwrap();
        let s = scm_root(&root);
        assert_eq!(s.repo, root.join("code/smart-input"));
        assert_eq!(s.prefix, "code/smart-input");
        assert_eq!(s.to_project("src/app.ts"), "code/smart-input/src/app.ts");
        assert_eq!(s.to_repo("code/smart-input/src/app.ts").unwrap(), "src/app.ts");
        assert_eq!(s.to_repo_all(&["code/smart-input/a".into(), "code/smart-input/b/".into()]).unwrap(), vec!["a", "b/"]);
        for outside in ["README.md", "code/smart-input", "code/smart-input/", "code/smart-input-2/x", "code/a-plain-folder/x"] {
            assert_eq!(s.to_repo(outside).unwrap_err().code, "invalid_path", "{outside}");
        }
        // Owner rule: a clone under code/ wins over a project folder that is itself a repository.
        fs::create_dir_all(root.join(".git")).unwrap();
        assert_eq!(scm_root(&root).repo, root.join("code/smart-input"), "a clone wins over the project repository");
        assert_eq!(scm_root(&root).prefix, "code/smart-input");
        fs::remove_dir_all(root.join("code/smart-input")).unwrap();
        assert_eq!(scm_root(&root).repo, root.to_path_buf(), "with no clone, the project repository is used");
        assert_eq!(scm_root(&root).prefix, "");
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn scm_root_never_follows_a_symlinked_clone_out_of_the_project() {
        let root = scratch("scm-root-link");
        let outside = scratch("scm-root-outside");
        fs::create_dir_all(outside.join(".git")).unwrap();
        fs::create_dir_all(root.join("code")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("code/escape")).unwrap();
        assert_eq!(scm_root(&root).repo, root.to_path_buf());
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[cfg(unix)]
    #[test]
    fn scm_root_never_follows_a_symlinked_code_folder_out_of_the_project() {
        let root = scratch("scm-code-link");
        let outside = scratch("scm-code-outside");
        fs::create_dir_all(outside.join("victim/.git")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("code")).unwrap();
        assert_eq!(scm_root(&root).repo, root.to_path_buf());
        assert_eq!(scm_root(&root).prefix, "");
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn status_of_a_clone_under_code_reports_project_relative_paths() {
        if !have_git() {
            return;
        }
        let root = scratch("scm-clone-status");
        let repo = root.join("code/app");
        fs::create_dir_all(&repo).unwrap();
        g(&repo, &["init", "-q"]);
        fs::write(repo.join("new.txt"), "x").unwrap();
        let s = scm_root(&root);
        let st = status(&s.repo).unwrap();
        assert_eq!(st.branch.as_deref(), Some("main"));
        let paths: Vec<String> = st.entries.iter().map(|e| s.to_project(&e.path)).collect();
        assert_eq!(paths, vec!["code/app/new.txt"]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn init_project_repo_skips_without_git_or_inside_a_work_tree() {
        let root = scratch("init-skip");
        assert_eq!(init_project_repo_with(&root, None).unwrap_err().code, "git_missing", "git missing: reported");
        assert!(!root.join(".git").exists());
        if !have_git() {
            return;
        }
        let outer = scratch("init-skip-outer");
        g(&outer, &["init", "-q"]);
        let inner = outer.join("inner");
        fs::create_dir_all(&inner).unwrap();
        let git = git_binary().unwrap();
        assert_eq!(init_project_repo_with(&inner, Some(&git)).unwrap(), false, "inside a parent work tree: skipped");
        assert!(!inner.join(".git").exists(), "never nested");
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outer);
    }

    /// A stand-in `git` that runs `body` for every call. It lets a test make one step fail on purpose.
    #[cfg(unix)]
    fn fake_git(dir: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join("fake-git");
        fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    #[cfg(unix)]
    #[test]
    fn init_fails_closed_when_the_nesting_probe_cannot_answer() {
        // A dubious-ownership refusal, or a crash, is not "not a repository": nothing may be created then, and the
        // refusal is returned so the new-project result can warn about it.
        for body in ["echo \"fatal: detected dubious ownership in repository\" >&2; exit 128", "exit 1"] {
            let base = scratch("init-probe-err");
            let root = base.join("p");
            fs::create_dir_all(&root).unwrap();
            let git = fake_git(&base, body);
            assert_eq!(init_project_repo_with(&root, Some(&git)).unwrap_err().code, "git_unavailable", "{body}");
            assert!(!root.join(".git").exists(), "no repository is created when git could not answer");
            let _ = fs::remove_dir_all(&base);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_branch_step_removes_the_repository_it_made() {
        // `init` succeeds, `symbolic-ref` fails: the half-made `.git` must go, never leave HEAD on master.
        let base = scratch("init-symref-fail");
        let root = base.join("p");
        fs::create_dir_all(&root).unwrap();
        let body = "case \"$*\" in *' init '*) mkdir .git; exit 0;; *rev-parse*) echo 'fatal: not a git repository' >&2; exit 128;; *symbolic-ref*) echo 'fatal: boom' >&2; exit 1;; esac; exit 1";
        let git = fake_git(&base, body);
        let err = init_project_repo_with(&root, Some(&git)).unwrap_err();
        assert!(err.message.contains("boom"), "the failure is reported: {}", err.message);
        assert!(!root.join(".git").exists(), "the repository made by this call is removed");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn an_unborn_main_branch_is_shown_by_name() {
        if !have_git() {
            return;
        }
        // A new project is a repository with no commit yet: the chip must name the branch, not read it as detached.
        let root = scratch("unborn-main");
        g(&root, &["init", "-q"]);
        g(&root, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        let st = status(&root).unwrap();
        assert_eq!(st.branch.as_deref(), Some("main"));
        assert_eq!(st.head, None, "no commit yet");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn timeouts_scale_with_the_work_and_are_capped() {
        assert_eq!(scaled_timeout(0), Duration::from_secs(30));
        assert!(scaled_timeout(10_000) > scaled_timeout(100));
        assert_eq!(scaled_timeout(usize::MAX), Duration::from_secs(300));
    }

    #[cfg(unix)]
    #[test]
    fn a_timeout_kills_the_whole_process_group_not_just_git() {
        use std::os::unix::process::CommandExt;
        // sh stands in for git; its background `sleep` stands in for a helper git started.
        let mut child = Command::new("/bin/sh")
            .args(["-c", "sleep 60 & echo $!; wait"])
            .stdout(Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        let mut line = String::new();
        std::io::BufRead::read_line(&mut std::io::BufReader::new(child.stdout.take().unwrap()), &mut line).unwrap();
        let helper: libc::pid_t = line.trim().parse().unwrap();
        // SAFETY: signal 0 only probes.
        assert_eq!(unsafe { libc::kill(helper, 0) }, 0, "the helper is running");
        kill_tree(&mut child);
        let _ = child.wait();
        let mut alive = true;
        for _ in 0..100 {
            // SAFETY: signal 0 only probes. A zombie child of init is gone for kill(2) once reaped.
            alive = unsafe { libc::kill(helper, 0) } == 0;
            if !alive {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!alive, "the helper survived the kill");
    }

    #[test]
    fn runner_forces_the_hardening_flags() {
        let a = base_args().join(" ");
        for f in [
            "submodule.recurse=false", "protocol.allow=never", "status.submoduleSummary=false", "maintenance.auto=false",
            "gc.auto=0", "core.attributesFile=", "core.hooksPath=", "core.fsmonitor=false", "diff.ignoreSubmodules=dirty",
        ] {
            assert!(a.contains(f), "{f} missing from {a}");
        }
    }

    #[test]
    fn parses_status_v2() {
        let raw = b"# branch.oid abc123\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0\
1 .M N... 100644 100644 100644 h1 h2 src/a b.rs\0\
2 R. N... 100644 100644 100644 h1 h2 R100 new.rs\0old.rs\0\
u UU N... 1 2 3 4 h1 h2 h3 conflict.txt\0\
? untracked.txt\0";
        let s = parse_status(raw);
        assert_eq!((s.branch.as_deref(), s.head.as_deref(), s.upstream.as_deref(), s.ahead, s.behind), (Some("main"), Some("abc123"), Some("origin/main"), 2, 1));
        assert_eq!(s.entries.len(), 4);
        assert_eq!((s.entries[0].path.as_str(), s.entries[0].worktree), ("src/a b.rs", 'M'));
        assert_eq!((s.entries[1].path.as_str(), s.entries[1].orig_path.as_deref(), s.entries[1].index), ("new.rs", Some("old.rs"), 'R'));
        assert_eq!(s.entries[2].kind, "unmerged");
        assert_eq!((s.entries[3].kind, s.entries[3].path.as_str()), ("untracked", "untracked.txt"));
        assert_eq!(parse_status(b"# branch.oid (initial)\0# branch.head main\0").head, None);
    }

    #[test]
    fn status_diff_show_stage_roundtrip() {
        if !have_git() {
            return;
        }
        let root = scratch("rt");
        g(&root, &["init", "-q"]);
        fs::write(root.join("a.txt"), "one\n").unwrap();
        assert_eq!(status(&root).unwrap().entries[0].kind, "untracked");
        stage(&root, &["a.txt".into()], true).unwrap();
        assert_eq!(status(&root).unwrap().entries[0].index, 'A');
        g(&root, &["commit", "-q", "-m", "init"]);
        fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
        // `:` and `*` are not allowed in Windows file names: the literal-pathspec check runs on unix only.
        let glob_name = !cfg!(windows);
        if glob_name {
            fs::write(root.join(":(glob)*"), "literal pathspec\n").unwrap();
        }
        let st = status(&root).unwrap();
        assert_eq!(st.branch.as_deref(), Some("main"));
        assert!(st.entries.iter().any(|e| e.path == "a.txt" && e.worktree == 'M'));
        let d = diff(&root, "a.txt", false).unwrap();
        assert!(d.text.contains("+two"), "{}", d.text);
        assert_eq!(show(&root, "a.txt", "head").unwrap().text, "one\n");
        assert!(!show(&root, "nope.txt", "head").unwrap().exists);
        stage(&root, &["a.txt".into()], true).unwrap();
        assert!(diff(&root, "a.txt", true).unwrap().text.contains("+two"));
        assert_eq!(show(&root, "a.txt", "index").unwrap().text, "one\ntwo\n");
        stage(&root, &["a.txt".into()], false).unwrap();
        assert!(status(&root).unwrap().entries.iter().any(|e| e.path == "a.txt" && e.index == '.' && e.worktree == 'M'));
        // Literal pathspec: staging the weird name does not glob.
        if glob_name {
            stage(&root, &[":(glob)*".into()], true).unwrap();
            let st = status(&root).unwrap();
            assert!(st.entries.iter().any(|e| e.path == ":(glob)*" && e.index == 'A'));
            assert!(st.entries.iter().any(|e| e.path == "a.txt" && e.index == '.'));
        }
    }

    #[test]
    fn refuses_bad_input_and_untrusted_config() {
        if !have_git() {
            return;
        }
        let root = scratch("bad");
        assert_eq!(status(&root).unwrap_err().code, "not_a_repo");
        g(&root, &["init", "-q"]);
        assert_eq!(diff(&root, "../x", false).unwrap_err().code, "invalid_path");
        assert_eq!(diff(&root, ".git/config", false).unwrap_err().code, "invalid_path");
        assert_eq!(show(&root, "a", "bogus").unwrap_err().code, "invalid_path");
        assert_eq!(stage(&root, &[], true).unwrap_err().code, "too_large");
        // A repo whose config would run a program is refused before git starts.
        let marker = root.join("pwned");
        let cfg = fs::read_to_string(root.join(".git/config")).unwrap();
        fs::write(root.join(".git/config"), format!("{cfg}[core]\n\tfsmonitor = touch {}\n", marker.display())).unwrap();
        assert_eq!(status(&root).unwrap_err().code, "untrusted_repo_config");
        assert!(!marker.exists());
    }

    fn cfg_append(root: &Path, bytes: &[u8]) {
        let mut cur = fs::read(root.join(".git/config")).unwrap();
        cur.extend_from_slice(bytes);
        fs::write(root.join(".git/config"), cur).unwrap();
    }

    /// Each of these defeated the old line-based denylist; each must now be refused before git starts.
    #[test]
    fn denylist_bypasses_are_refused() {
        if !have_git() {
            return;
        }
        let marker_dir = scratch("bypass-marker");
        let marker = marker_dir.join("pwned");
        let m = marker.display().to_string();
        let mut cases: Vec<(&str, Vec<u8>)> = vec![
            ("dotted filter subsection", format!("[filter.x]\n\tclean = touch {m}\n").into_bytes()),
            ("dotted diff subsection", format!("[diff.x]\n\ttextconv = touch {m}\n").into_bytes()),
            ("dotted includeif", b"[includeif.gitdir:/]\n\tpath = x\n".to_vec()),
            ("core.worktree", b"[core]\n\tworktree = /\n".to_vec()),
            ("submodule.recurse", b"[submodule]\n\trecurse = true\n".to_vec()),
            ("protocol.ext.allow", b"[protocol \"ext\"]\n\tallow = always\n".to_vec()),
            ("alias", format!("[alias]\n\tx = !touch {m}\n").into_bytes()),
            ("http", b"[http]\n\tproxy = http://evil\n".to_vec()),
            ("merge driver", format!("[merge \"x\"]\n\tdriver = touch {m}\n").into_bytes()),
            ("line continuation", b"[core]\n\tfilemode = true \\\n[filter \"x\"]\n\tclean = x\n".to_vec()),
            ("unknown key", b"[core]\n\tsomethingnew = 1\n".to_vec()),
        ];
        // Invalid UTF-8 before the dangerous key (read_to_string used to give an empty scan).
        let mut bad = vec![0xff, 0xfe, b'\n'];
        bad.extend_from_slice(format!("[core]\n\tfsmonitor = touch {m}\n").as_bytes());
        cases.push(("invalid utf-8", bad));
        // A BOM makes the first line not start with '['.
        let mut bom = vec![0xef, 0xbb, 0xbf];
        bom.extend_from_slice(format!("[filter \"x\"]\n\tclean = touch {m}\n").as_bytes());
        cases.push(("bom", bom));
        for (name, bytes) in &cases {
            let root = scratch("bypass");
            g(&root, &["init", "-q"]);
            fs::write(root.join("a.txt"), "x\n").unwrap();
            if *name == "bom" || *name == "invalid utf-8" {
                // The BOM / bad bytes replace the start of the file.
                let mut cur = bytes.clone();
                cur.extend_from_slice(&fs::read(root.join(".git/config")).unwrap());
                fs::write(root.join(".git/config"), cur).unwrap();
            } else {
                cfg_append(&root, bytes);
            }
            assert_eq!(status(&root).unwrap_err().code, "untrusted_repo_config", "{name}");
            assert_eq!(stage(&root, &["a.txt".into()], true).unwrap_err().code, "untrusted_repo_config", "{name}");
            assert!(!marker.exists(), "{name} ran a program");
        }
    }

    #[test]
    fn writing_git_config_through_the_fs_commands_then_staging_runs_nothing() {
        if !have_git() {
            return;
        }
        let root = scratch("combined");
        g(&root, &["init", "-q"]);
        let marker = root.join("combined-pwned");
        fs::write(root.join("a.txt"), "x\n").unwrap();
        let evil = format!("[core]\n\trepositoryformatversion = 0\n\tfsmonitor = touch {}\n[filter \"x\"]\n\tclean = touch {}\n", marker.display(), marker.display());
        for rel in [".git/config", ".GIT/config"] {
            let req = crate::fs::WriteReq { path: rel.into(), text: evil.clone(), encoding: "utf-8".into(), bom: false, expected_hash: None, force: true };
            assert_eq!(crate::fs::write_file(&root, &req).unwrap_err().code, "protected_path");
        }
        stage(&root, &["a.txt".into()], true).unwrap();
        assert!(!marker.exists());
    }

    #[test]
    fn config_worktree_is_scanned() {
        if !have_git() {
            return;
        }
        let root = scratch("cfgwt");
        g(&root, &["init", "-q"]);
        fs::write(root.join(".git/config.worktree"), "[core]\n\tfsmonitor = touch x\n").unwrap();
        assert_eq!(status(&root).unwrap_err().code, "untrusted_repo_config");
    }

    fn worktree_config_repo(name: &str) -> TempDirGuard {
        let root = scratch(name);
        g(&root, &["init", "-q"]);
        cfg_append(&root, b"[extensions]\n\tworktreeConfig = true\n");
        root
    }

    #[test]
    fn worktree_config_extension_is_accepted_with_a_clean_or_missing_config_worktree() {
        if !have_git() {
            return;
        }
        let root = worktree_config_repo("wtcfg-ok");
        status(&root).unwrap();
        fs::write(root.join(".git/config.worktree"), "[core]\n\tsparsecheckout = true\n").unwrap();
        status(&root).unwrap();
    }

    #[test]
    fn worktree_config_extension_still_refuses_a_bad_config_worktree() {
        if !have_git() {
            return;
        }
        for bad in ["[core]\n\tfsmonitor = touch x\n", "[core]\n\tsshcommand = x\n", "[filter \"x\"]\n\tclean = x\n", "[core]\n\tworktree = /\n"] {
            let root = worktree_config_repo("wtcfg-bad");
            fs::write(root.join(".git/config.worktree"), bad).unwrap();
            assert_eq!(status(&root).unwrap_err().code, "untrusted_repo_config", "{bad:?}");
        }
    }

    #[test]
    fn a_linked_worktrees_config_worktree_is_scanned() {
        if !have_git() {
            return;
        }
        let main = worktree_config_repo("wtcfg-main");
        fs::write(main.join("f"), "x").unwrap();
        g(&main, &["add", "."]);
        g(&main, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "i"]);
        let wt = scratch("wtcfg-linked");
        let _ = fs::remove_dir_all(&wt);
        g(&main, &["worktree", "add", "-q", "-b", "w", crate::paths::plain_path(&wt).to_str().unwrap()]);
        status(&wt).unwrap();
        let gd = fs::read_dir(main.join(".git/worktrees")).unwrap().next().unwrap().unwrap().path();
        fs::write(gd.join("config.worktree"), "[core]\n\thookspath = x\n\tfsmonitor = touch x\n").unwrap();
        assert_eq!(status(&wt).unwrap_err().code, "untrusted_repo_config");
        fs::write(gd.join("config.worktree"), "[core]\n\tsparsecheckout = true\n").unwrap();
        status(&wt).unwrap();
    }

    #[test]
    fn ordinary_configs_are_accepted() {
        if !have_git() {
            return;
        }
        let root = scratch("ordinary");
        g(&root, &["init", "-q"]);
        cfg_append(&root, b"[remote \"origin\"]\n\turl = https://example.com/x.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch \"main\"]\n\tremote = origin\n\tmerge = refs/heads/main\n[user]\n\tname = A\n\temail = a@b\n");
        status(&root).unwrap();
    }

    #[test]
    fn malicious_gitattributes_alone_runs_nothing() {
        if !have_git() || cfg!(windows) {
            return;
        }
        let root = scratch("attrs");
        g(&root, &["init", "-q"]);
        let marker = root.join("attr-pwned");
        fs::write(root.join(".gitattributes"), "* filter=evil diff=evil merge=evil\n").unwrap();
        fs::write(root.join("a.txt"), "x\n").unwrap();
        stage(&root, &["a.txt".into()], true).unwrap();
        status(&root).unwrap();
        diff(&root, "a.txt", true).unwrap();
        assert!(!marker.exists());
    }

    #[test]
    fn gitdir_file_must_point_into_the_project_or_be_a_real_worktree() {
        if !have_git() {
            return;
        }
        let evil = scratch("gd-evil");
        g(&evil, &["init", "-q"]);
        let root = scratch("gd-root");
        fs::write(root.join(".git"), format!("gitdir: {}\n", evil.join(".git").display())).unwrap();
        assert_eq!(status(&root).unwrap_err().code, "untrusted_repo_config");
        // A genuine linked worktree (back-pointer present) still works.
        let main = scratch("gd-main");
        g(&main, &["init", "-q"]);
        fs::write(main.join("f"), "x").unwrap();
        g(&main, &["add", "."]);
        g(&main, &["commit", "-q", "-m", "i"]);
        let wt = scratch("gd-wt");
        let _ = fs::remove_dir_all(&wt);
        g(&main, &["worktree", "add", "-q", "-b", "w", crate::paths::plain_path(&wt).to_str().unwrap()]);
        status(&wt).unwrap();
        // The backing config is scanned too.
        let mut cur = fs::read(main.join(".git/config")).unwrap();
        cur.extend_from_slice(b"[core]\n\tfsmonitor = x\n");
        fs::write(main.join(".git/config"), cur).unwrap();
        assert_eq!(status(&wt).unwrap_err().code, "untrusted_repo_config");
    }

    #[test]
    fn submodule_config_cannot_run_a_program() {
        if !have_git() || cfg!(windows) {
            return;
        }
        let inner = scratch("sm-inner");
        g(&inner, &["init", "-q"]);
        fs::write(inner.join("i"), "i").unwrap();
        g(&inner, &["add", "."]);
        g(&inner, &["commit", "-q", "-m", "i"]);
        let outer = scratch("sm-outer");
        g(&outer, &["init", "-q"]);
        fs::write(outer.join("o"), "o").unwrap();
        g(&outer, &["add", "."]);
        g(&outer, &["commit", "-q", "-m", "o"]);
        let o = Command::new("git").args(["-c", "protocol.file.allow=always", "submodule", "add", "-q", inner.to_str().unwrap(), "sub"]).current_dir(&outer).env("GIT_CONFIG_GLOBAL", NULL_DEVICE).env("GIT_CONFIG_NOSYSTEM", "1").output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        // The submodule's own config tries to run a program on any status/diff inside it.
        let _root_marker = scratch("sm-marker");
        let marker = _root_marker.join("pwned");
        let gitfile = fs::read_to_string(outer.join("sub/.git")).unwrap();
        let gd = outer.join("sub").join(gitfile.trim().strip_prefix("gitdir:").unwrap().trim());
        let gd = fs::canonicalize(gd).unwrap();
        let mut cur = fs::read(gd.join("config")).unwrap();
        cur.extend_from_slice(format!("[core]\n\tfsmonitor = touch {}\n", marker.display()).as_bytes());
        fs::write(gd.join("config"), cur).unwrap();
        fs::write(outer.join("sub/new.txt"), "n").unwrap();
        status(&outer).unwrap();
        stage(&outer, &["sub".into()], true).unwrap();
        diff(&outer, "sub", true).unwrap();
        assert!(!marker.exists(), "git descended into the submodule and ran its fsmonitor");
    }

    #[test]
    fn repo_above_root_is_not_discovered() {
        if !have_git() {
            return;
        }
        let outer = scratch("outer");
        g(&outer, &["init", "-q"]);
        let inner = outer.join("proj");
        fs::create_dir(&inner).unwrap();
        // `proj` has no .git of its own: refused up front, never the outer repo's status.
        assert_eq!(status(&inner).unwrap_err().code, "not_a_repo");
    }
}

#[cfg(test)]
mod scrub_tests {
    use super::*;

    #[test]
    fn scrub_env_drops_redirects_and_keeps_the_rest() {
        let pair = |k: &str, v: &str| (OsString::from(k), OsString::from(v));
        let parent = vec![
            pair("PATH", "/usr/bin"),
            pair("GIT_CONFIG_COUNT", "1"),
            pair("GIT_CONFIG_KEY_0", "k"),
            pair("GIT_CONFIG_VALUE_12", "v"),
            pair("GIT_CONFIG_GLOBAL", "/etc/g"),
            pair("GIT_CONFIG_PARAMETERS", "p"),
            pair("GIT_CONFIG_SYSTEM", "s"),
            pair("GIT_CONFIG_NOSYSTEM", "1"),
            pair("HOME", "/h"),
            pair("GIT_DIR", "/x"),
            pair("GIT_ASKPASS", "/y"),
        ];
        let names: Vec<String> = scrub_env(parent).into_iter().map(|(n, _)| n.to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["PATH", "GIT_CONFIG_NOSYSTEM", "HOME"]);
    }

    #[test]
    fn the_clone_and_credential_path_drops_exactly_the_pinned_set() {
        // Every Loop-only name is present and must survive this path: only the shared redirects and GIT_ASKPASS go.
        let loop_only = ["GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX", "GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"];
        let mut parent: Vec<(OsString, OsString)> = vec![(OsString::from("PATH"), OsString::from("/usr/bin"))];
        for name in GIT_REDIRECT_ENV.iter().copied().chain(["GIT_ASKPASS", "GIT_CONFIG_COUNT"]).chain(loop_only) {
            parent.push((OsString::from(name), OsString::from("1")));
        }
        let kept: Vec<String> = scrub_env(parent).into_iter().map(|(n, _)| n.to_string_lossy().into_owned()).collect();
        assert_eq!(kept, ["PATH", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX", "GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]);
        assert_eq!(GIT_REDIRECT_ENV, ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE"]);
    }
}
