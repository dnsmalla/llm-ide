//! Clone one saved repository into a project's `code/` folder, optionally authenticating with a token the user
//! pasted into Settings. Tauri-free: the desktop host and the SSH workspace helper run the same code.
//!
//! The token lives only in a config file that git reads through `-c include.path=<file>`. The file sits in a private
//! 0700 folder and is removed on every exit, so the token is never in argv, `.git/config`, an error or a log. Only
//! the file's path is in argv. `Token` redacts itself in `Debug` and `Display` and has no `Serialize`, and neither
//! has `CloneRequest`: the one way out is `CloneRequest::to_wire`, which builds the helper's request line. The
//! destination is chosen by the caller's root and is always `<root>/code/<name>`.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};

use super::existing_clone::pin_https_origin;
use crate::git::scrub_env;
use crate::private_dir::PrivateDir;
use crate::proc::{run_capped, Ending, Limits};

/// Error text of a clone that was stopped by its cancel flag. The desktop and the helper both show it as is.
pub const CANCELLED: &str = "clone cancelled";

/// A clone credential. Its text is reachable only through `expose`, which only the environment builder calls.
#[derive(Deserialize, Clone)]
#[serde(transparent)]
pub struct Token(String);

impl Token {
    /// The raw text. Only `auth_config` may use it, to build git's config file, and the helper's redeem request,
    /// which must send a grant to the core. Nothing else may print or store it.
    pub fn expose(&self) -> &str {
        &self.0
    }

    /// True when the token is non-blank, at most 512 bytes and free of control characters. An unusable token is
    /// ignored, as the desktop always did, so a clone still runs anonymously.
    pub fn is_usable(&self) -> bool {
        !self.0.trim().is_empty() && self.0.len() <= 512 && !self.0.chars().any(char::is_control)
    }
}

impl std::fmt::Debug for Token {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<redacted>")
    }
}

impl std::fmt::Display for Token {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<redacted>")
    }
}

impl From<&str> for Token {
    fn from(raw: &str) -> Self {
        Token(raw.to_string())
    }
}

impl From<String> for Token {
    fn from(raw: String) -> Self {
        Token(raw)
    }
}

/// One clone request as the caller sends it. `url` is `owner/repo` or an https repository URL.
#[derive(Deserialize, Debug)]
pub struct CloneRequest {
    pub provider: String,
    pub url: String,
    pub token: Option<Token>,
    pub folder: Option<String>,
    /// A single-use grant the server helper redeems for the saved provider token. Only the helper reads it, and
    /// only when no typed `token` is set. Absent from requests that come from an older desktop.
    #[serde(default)]
    pub grant: Option<Token>,
}

/// Which credential a clone request runs with. Exactly one applies, whatever else the request carries.
pub enum Credential {
    /// A usable typed token. It always wins, and no grant is redeemed.
    Token(Token),
    /// No usable typed token, but a grant: the helper redeems it for the saved token.
    Grant(Token),
    Anonymous,
}

impl CloneRequest {
    /// The one rule for which credential counts: a usable typed token beats a grant, and a blank or unusable typed
    /// token does not count as a token, so the grant (if any) is used. The desktop applies it before sending, the
    /// helper after receiving, so a request never carries both and the helper never sees a token it should not use.
    pub fn credential(&self) -> Credential {
        match (&self.token, &self.grant) {
            (Some(token), _) if token.is_usable() => Credential::Token(token.clone()),
            (_, Some(grant)) => Credential::Grant(grant.clone()),
            _ => Credential::Anonymous,
        }
    }
}

/// The helper's clone request line, and nothing else. A private type, so `CloneRequest` itself stays unserialisable.
/// Fields are in sorted order, the order the wire has always had.
#[derive(Serialize)]
struct WireRequest<'a> {
    folder: &'a Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    grant: Option<&'a str>,
    provider: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    token: Option<&'a str>,
    url: &'a str,
}

impl CloneRequest {
    /// The request as the desktop sends it to the helper: the credential rule applied, `folder` as `null` when absent.
    /// This is the ONLY place a token or grant is serialised, and only into the helper's stdin request.
    pub fn to_wire(&self) -> serde_json::Value {
        let credential = self.credential();
        let (token, grant) = match &credential {
            Credential::Token(token) => (Some(token.expose()), None),
            Credential::Grant(grant) => (None, Some(grant.expose())),
            Credential::Anonymous => (None, None),
        };
        let wire = WireRequest { folder: &self.folder, grant, provider: &self.provider, token, url: &self.url };
        serde_json::to_value(wire).unwrap_or(serde_json::Value::Null)
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CloneResult {
    pub path: String,
    pub name: String,
}

/// A validated clone: the https remote, the destination under `code/`, and the provider for the auth header.
#[derive(Debug, Clone, PartialEq)]
pub struct ClonePlan {
    pub remote: String,
    pub dest: PathBuf,
    pub provider: String,
    pub name: String,
}

/// A parsed repository: the full path under the host (`owner/repo`, or a GitLab `group/sub/project`) and its last
/// segment, which names the folder in `code/`.
#[derive(Debug, PartialEq, Clone)]
pub struct RepoRef {
    pub path: String,
    pub name: String,
}

/// Validates a request against `root` and names the destination `<root>/code/<name>`. The caller has already
/// checked `root` (canonical, a directory, not too broad). Errors name the rule that failed, never the token.
pub fn plan(root: &Path, req: &CloneRequest) -> Result<ClonePlan, String> {
    if req.provider != "github" && req.provider != "gitlab" {
        return Err("provider must be github or gitlab".into());
    }
    if let Some(mismatch) = provider_mismatch(&req.url, &req.provider) {
        return Err(mismatch.into());
    }
    let repo_ref = parse_repo(&req.url, &req.provider).ok_or_else(|| {
        if req.provider == "gitlab" {
            "enter group/project (nested groups allowed) or an https gitlab.com repository URL".to_string()
        } else {
            "enter owner/repo or an https github.com repository URL".to_string()
        }
    })?;
    let name = target_name(req, &repo_ref)?;
    let dest = destination(root, &name)?;
    Ok(ClonePlan { remote: remote_url(&req.provider, &repo_ref.path), dest, provider: req.provider.clone(), name })
}

/// The folder a request clones into under `code/`: the typed folder, else the repository name.
pub(crate) fn target_name(req: &CloneRequest, repo_ref: &RepoRef) -> Result<String, String> {
    match req.folder.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(f) => folder_name("", f).ok_or_else(|| "invalid folder name".to_string()),
        None => folder_name("", &repo_ref.name).ok_or_else(|| "invalid repository name".to_string()),
    }
}

/// Runs the planned clone with `git`. On a rejected token it retries once anonymously. Setting `cancel` kills git,
/// removes the partial destination and returns `CANCELLED`. Nothing in the error text includes the token.
pub fn run(plan: &ClonePlan, token: Option<&Token>, cancel: &AtomicBool, git: &Path) -> Result<CloneResult, String> {
    let token = token.filter(|t| t.is_usable()).map(Token::expose);
    clone_and_pin(git, &plan.remote, &plan.dest, &plan.provider, token, cancel, &process_env())?;
    Ok(CloneResult { path: plan.dest.to_string_lossy().into_owned(), name: plan.name.clone() })
}

/// Clones, then keeps the new clone's https origin on https in its own config (see `pin_https_origin`). A failed pin
/// does not fail the clone: the clone works, and only later network commands in it could meet a global SSH rewrite.
fn clone_and_pin(
    git: &Path,
    remote: &str,
    dest: &Path,
    provider: &str,
    token: Option<&str>,
    cancel: &AtomicBool,
    parent: &[(OsString, OsString)],
) -> Result<(), String> {
    clone_with_fallback(git, remote, dest, provider, token, cancel, parent)?;
    if let Err(reason) = pin_https_origin(&dest.join(".git"), git) {
        eprintln!("project: could not keep the clone's remote on https: {reason}");
    }
    Ok(())
}

/// `owner/repo` shorthand or an https github.com / gitlab.com URL, stripped to its path. GitHub is exactly
/// `owner/repo`; GitLab allows nested groups (2 to 20 segments). Rejects any other path shape.
pub(crate) fn parse_repo(raw: &str, provider: &str) -> Option<RepoRef> {
    let t = raw.trim();
    if t.is_empty() || t.len() > 500 || t.chars().any(|c| c.is_control()) {
        return None;
    }
    // NOTE: only the provider's own host is accepted. Stripping the other host would clone the repository from a host
    // the user did not pick (a gitlab.com URL saved under GitHub becomes github.com/group/repo), so it is refused.
    let rest = if let Some((host, path)) = split_http_url(t) {
        if host != provider_host(provider) {
            return None;
        }
        path
    } else if t.contains("://") || t.contains(' ') {
        return None;
    } else {
        t
    };
    let rest = rest.trim_end_matches('/');
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let segments: Vec<&str> = rest.split('/').collect();
    let max = if provider == "gitlab" { 20 } else { 2 };
    if segments.len() < 2 || segments.len() > max {
        return None;
    }
    let ok = |s: &str| {
        !s.is_empty()
            && s.len() <= 100
            && s != "."
            && s != ".."
            && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    };
    if !segments.iter().all(|s| ok(s)) {
        return None;
    }
    Some(RepoRef { path: segments.join("/"), name: segments[segments.len() - 1].to_string() })
}

/// The clone URL for a provider (always https, `.git` suffix).
pub(crate) fn remote_url(provider: &str, path: &str) -> String {
    format!("{}{path}.git", provider_host_prefix(provider))
}

/// The https prefix every full URL for a provider starts with (`https://gitlab.com/`, else GitHub).
fn provider_host_prefix(provider: &str) -> &'static str {
    if provider == "gitlab" { "https://gitlab.com/" } else { "https://github.com/" }
}

/// The bare host a provider's full URLs must name (`gitlab.com`, else `github.com`).
fn provider_host(provider: &str) -> &'static str {
    if provider == "gitlab" { "gitlab.com" } else { "github.com" }
}

/// Splits an http(s) URL into its host and path. The scheme and host are case-insensitive and a leading `www.` is
/// dropped from the host; the path keeps its case and loses its leading slash. None when the text is not http(s).
fn split_http_url(raw: &str) -> Option<(String, &str)> {
    let scheme_len = if starts_with_ignore_case(raw, "https://") {
        8
    } else if starts_with_ignore_case(raw, "http://") {
        7
    } else {
        return None;
    };
    let after = &raw[scheme_len..];
    let (authority, path) = after.find('/').map_or((after, ""), |i| after.split_at(i));
    let lower = authority.to_ascii_lowercase();
    let host = lower.strip_prefix("www.").unwrap_or(&lower).to_string();
    // One slash only: `github.com//o/r` keeps its empty segment, so parse_repo still refuses it as before.
    Some((host, path.strip_prefix('/').unwrap_or(path)))
}

fn starts_with_ignore_case(raw: &str, prefix: &str) -> bool {
    raw.get(..prefix.len()).is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

/// The refusal for a full URL that names the other provider's host, so the user is sent to the right tab. None when the
/// URL is shorthand or names this provider's own host (those go on to `parse_repo`).
pub(crate) fn provider_mismatch(raw: &str, provider: &str) -> Option<&'static str> {
    let (host, _) = split_http_url(raw.trim())?;
    if provider == "gitlab" && host == "github.com" {
        Some("This is a GitHub URL. Add it on the GitHub tab.")
    } else if provider == "github" && host == "gitlab.com" {
        Some("This is a GitLab URL. Add it on the GitLab tab.")
    } else {
        None
    }
}

/// The folder name inside `code/`: the repository name, never a path.
pub(crate) fn folder_name(_owner: &str, repo: &str) -> Option<String> {
    let name = repo.trim();
    (!name.is_empty() && name.len() <= 100 && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')) && name != "." && name != "..")
        .then(|| name.to_string())
}

/// Minimal base64 for the GitHub Basic header (`x-access-token:<token>`); no external dependency.
pub fn base64(input: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        out.push(T[(b[0] >> 2) as usize] as char);
        out.push(T[(((b[0] & 0x03) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 { T[(((b[1] & 0x0f) << 2) | (b[2] >> 6)) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[(b[2] & 0x3f) as usize] as char } else { '=' });
    }
    out
}

const GITHUB_USERNAME: &str = "x-access-token";

/// The HTTP username a provider's token is used with: GitHub takes any user with a token as the password, and
/// GitLab's git endpoint wants the literal `oauth2`. `None` for a provider this app does not know. The desktop's
/// credential store and the clone's header both read it here, so they cannot disagree.
pub fn provider_username(provider: &str) -> Option<&'static str> {
    match provider {
        "github" => Some(GITHUB_USERNAME),
        "gitlab" => Some("oauth2"),
        _ => None,
    }
}

/// `http.<scope>.extraHeader` + value for one provider/token; empty when no token.
pub fn auth_config(provider: &str, token: Option<&str>) -> (String, String) {
    let Some(token) = token.map(str::trim).filter(|t| !t.is_empty()) else { return (String::new(), String::new()) };
    // Git's key is `http.<url>.<variable>`: `http.https://github.com.extraHeader`.
    let scope = if provider == "gitlab" { "https://gitlab.com" } else { "https://github.com" };
    let username = provider_username(provider).unwrap_or(GITHUB_USERNAME);
    let key = format!("http.{scope}.extraHeader");
    let value = if provider == "gitlab" {
        // GitLab's git endpoint ignores `PRIVATE-TOKEN` (that header is for its REST API): a private repository then
        // fails with "could not read Username". It honours HTTP Basic with the literal user `oauth2` and the token.
        format!("Authorization: Basic {}", base64(format!("{username}:{token}").as_bytes()))
    } else {
        format!("Authorization: Basic {}", base64(format!("{username}:{token}").as_bytes()))
    };
    (key, value)
}

fn code_dir(root: &Path) -> PathBuf {
    root.join("code")
}

/// The destination `code/<repo>`; refuses an existing path and any name that is not one plain component.
pub fn destination(root: &Path, name: &str) -> Result<PathBuf, String> {
    let name = folder_name("", name).ok_or_else(|| "invalid repository name".to_string())?;
    // `code/` may be a link to somewhere else; `create_dir_all` and git would follow it out of the project.
    crate::fs::ensure_writable_inside(root, "code")?;
    let dest = code_dir(root).join(&name);
    if dest.exists() {
        return Err(format!("code/{name} already exists"));
    }
    Ok(dest)
}

/// True for git errors that mean the supplied credential was rejected (a stale token on a public repository,
/// or a token without access to a private one). The clone then retries anonymously once.
pub fn is_auth_failure(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    ["http basic: access denied", "authentication failed", "could not read username", "invalid username or password", "permission denied (publickey)", "host key verification failed"]
        .iter()
        .any(|needle| m.contains(needle))
}

/// This process's environment, the one git inherits. Passed down so a test can supply its own.
fn process_env() -> Vec<(OsString, OsString)> {
    std::env::vars_os().collect()
}

/// Appends the Homebrew dirs missing from `parent`'s PATH on macOS, so git finds `git-lfs` when the app was launched
/// from Finder. Never reorders the existing entries; `mac` is a parameter for the test.
fn with_git_lfs_dirs(mut env: Vec<(OsString, OsString)>, mac: bool) -> Vec<(OsString, OsString)> {
    if !mac {
        return env;
    }
    let current = env.iter().position(|(name, _)| name == "PATH");
    let mut dirs: Vec<PathBuf> = current.map(|i| std::env::split_paths(&env[i].1).collect()).unwrap_or_default();
    for extra in ["/opt/homebrew/bin", "/usr/local/bin"] {
        if !dirs.iter().any(|d| d == Path::new(extra)) {
            dirs.push(PathBuf::from(extra));
        }
    }
    if let Ok(joined) = std::env::join_paths(dirs) {
        match current {
            Some(i) => env[i].1 = joined,
            None => env.push(("PATH".into(), joined)),
        }
    }
    env
}

fn clone_with_fallback(
    git: &Path,
    remote: &str,
    dest: &Path,
    provider: &str,
    token: Option<&str>,
    cancel: &AtomicBool,
    parent: &[(OsString, OsString)],
) -> Result<(), String> {
    let first = clone_into(git, remote, dest, provider, token, cancel, CLONE_CAP, parent);
    let Err(err) = first else { return first };
    // A cancel that lands while the first attempt is failing is reported as the cancel, not as git's error.
    if cancel.load(Ordering::SeqCst) {
        return Err(CANCELLED.into());
    }
    if token.is_none() || !is_auth_failure(&err) {
        return Err(err);
    }
    // A stale/expired token must not make a public repository unclonable. Retry with the same URL and no
    // credential; if the repository is private this fails too and we return the original (clearer) error.
    // NOTE: no delete here. The failed attempt already removed the folder it created; deleting `dest` again
    // could remove a concurrent clone that took the path in between.
    match clone_into(git, remote, dest, provider, None, cancel, CLONE_CAP, parent) {
        Ok(()) => Ok(()),
        Err(_) if cancel.load(Ordering::SeqCst) => Err(CANCELLED.into()),
        Err(_) => Err(err),
    }
}

/// A stalled transfer (below 1000 B/s for 60 s) ends by itself; the wall-clock cap below bounds everything else.
const LOW_SPEED_ARGS: [&str; 4] = ["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=60"];
/// Overall cap for one clone attempt. Generous (large repositories), but finite.
pub const CLONE_CAP: Duration = Duration::from_secs(30 * 60);

/// The git config text that carries the clone credential: git's `[http "<scope>"]` section with the one header.
/// `key` is `http.<scope>.extraHeader` and `value` the header, both from `auth_config`.
fn credential_config_text(key: &str, value: &str) -> Result<String, String> {
    let scope = key
        .strip_prefix("http.")
        .and_then(|rest| rest.strip_suffix(".extraHeader"))
        .ok_or_else(|| "internal error: unexpected credential key".to_string())?;
    // The value is `Authorization: Basic <base64>` and base64 holds none of these, so git reads it verbatim. The
    // check guards a future change to `auth_config` that would put a config-significant character into the file.
    if value.contains(|c: char| matches!(c, '"' | '\\' | '\n' | '\r' | '#' | ';')) {
        return Err("internal error: the credential header cannot be written to a git config file".into());
    }
    Ok(format!("[http \"{scope}\"]\n\textraHeader = {value}\n"))
}

/// Makes the base folder for the credential absolute. Git refuses a relative `include.path` ("relative config
/// include ... must come from files"), so an empty or relative `$TMPDIR` must not reach argv. A base that cannot be
/// made absolute falls back to `/tmp` on unix; elsewhere the given base is kept.
fn credential_base(raw: PathBuf) -> PathBuf {
    if let Ok(canonical) = raw.canonicalize() {
        // Windows: canonicalize gives `\\?\C:\...`, which git cannot open as an include.path.
        let canonical = crate::paths::plain_path(&canonical);
        if canonical.is_absolute() {
            return canonical;
        }
    }
    if cfg!(unix) {
        PathBuf::from("/tmp")
    } else {
        // A relative base made absolute against the working folder (git refuses a relative include.path).
        std::env::current_dir().map(|d| d.join(&raw)).unwrap_or(raw)
    }
}

/// Name of the folder a clone credential lives in; `PrivateDir` appends 32 hex digits to it.
const CREDENTIAL_FOLDER_PREFIX: &str = "llmide-clone-cred-";
/// A credential folder this old belongs to a clone that was killed before its guard could remove it. It must stay
/// above [`CLONE_CAP`]: the folder's mtime is set once before git starts, so a shorter age would let a second clone
/// delete the credential of a long first clone that is still running.
const STALE_CREDENTIAL_AGE: Duration = Duration::from_secs(CLONE_CAP.as_secs() + 30 * 60);

/// Removes credential folders that a hard kill (SIGKILL, power loss) left in `base`, because the guard never ran.
/// Only a real directory named exactly like ours (prefix plus 32 lowercase hex digits), owned by this user and older
/// than [`STALE_CREDENTIAL_AGE`] at `now`, is removed. A symlink is never followed and never removed, so a planted
/// link cannot aim this at another folder. Failures are ignored: a leftover is only a cleanup miss, not a clone error.
fn sweep_stale_credentials(base: &Path, now: SystemTime) {
    let Ok(entries) = std::fs::read_dir(base) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !is_credential_folder_name(name) {
            continue;
        }
        let path = entry.path();
        // symlink_metadata does not follow a link: a symlink reports is_dir() == false and is skipped.
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        if !meta.is_dir() || !owned_by_current_user(&meta) {
            continue;
        }
        let is_stale = meta.modified().ok().and_then(|at| now.duration_since(at).ok()).is_some_and(|age| age > STALE_CREDENTIAL_AGE);
        if is_stale {
            let _ = std::fs::remove_dir_all(&path);
        }
    }
}

/// Whether `name` is exactly a credential folder name `PrivateDir::create` makes: the prefix and 32 lowercase hex digits.
fn is_credential_folder_name(name: &str) -> bool {
    name.strip_prefix(CREDENTIAL_FOLDER_PREFIX)
        .is_some_and(|hex| hex.len() == 32 && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

/// Unix: the folder's owner is this process's effective user. Elsewhere the temp dir is already per-user, so the
/// owner check has nothing to add there.
#[cfg(unix)]
fn owned_by_current_user(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    // SAFETY: geteuid has no preconditions and cannot fail.
    meta.uid() == unsafe { libc::geteuid() }
}

#[cfg(not(unix))]
fn owned_by_current_user(_meta: &std::fs::Metadata) -> bool {
    true
}

/// Writes the clone credential to a config file in a new private folder. The caller holds the folder's guard, so
/// the file is removed on every exit path. Errors name the file, never its text.
fn write_credential(base: &Path, key: &str, value: &str) -> Result<(PrivateDir, PathBuf), String> {
    let text = credential_config_text(key, value)?;
    let folder = PrivateDir::create(base, "llmide-clone-cred-")?;
    let path = folder.write_new("credential.gitconfig", text.as_bytes())?;
    Ok((folder, path))
}

/// argv (after the program) and environment of one `git clone`. Pure, so it is testable. argv names the credential
/// file only by its path (`include.path`); the environment carries no config pair, which old Git ignores (it reads
/// them only from 2.31). `windows` is a parameter for the test.
pub(crate) fn clone_invocation(remote: &str, dest: &Path, credential_file: Option<&Path>, windows: bool) -> (Vec<String>, Vec<(String, String)>) {
    let mut args: Vec<String> = LOW_SPEED_ARGS.iter().map(|s| s.to_string()).collect();
    // A user's `url.<prefix>.insteadOf` (for example https://github.com/ to git@github.com:) rewrites the clone URL to
    // SSH, and the token header then never leaves. Git applies the LONGEST matching rule, and this one is the whole
    // URL, so it is longer than any prefix rule and the URL maps to itself. The user's config is not touched. The
    // pushInsteadOf entry does the same for pushes (see self_pin_entries).
    args.extend(self_pin_args(remote));
    // `include.path` exists since Git 1.7.10, so every Git that clones over https reads the file.
    if let Some(file) = credential_file {
        args.extend(["-c".into(), format!("include.path={}", file.to_string_lossy())]);
    }
    args.extend(["clone".into(), "--".into(), remote.to_string(), dest.to_string_lossy().into_owned()]);
    let mut env = vec![("GIT_TERMINAL_PROMPT".to_string(), "0".to_string())];
    // No /usr/bin/true on Windows: there GIT_TERMINAL_PROMPT=0 alone stops the prompt.
    if !windows {
        env.push(("GIT_ASKPASS".into(), "/usr/bin/true".into()));
    }
    (args, env)
}

/// The two config entries that pin `url` to itself: `insteadOf` (fetch and clone) and `pushInsteadOf` (push). Both
/// are needed, because a user rule can rewrite pushes alone. The base may hold dots and slashes, so the whole URL is
/// the subsection. `None` unless `url` passes `git_config::is_https_self_pin_url`, the same predicate the safe list
/// uses: the app never writes or passes a pin that the safe list would refuse. The clone's URL comes from `parse_repo`
/// (github.com or gitlab.com, a plain path), so it always passes.
pub(crate) fn self_pin_entries(url: &str) -> Option<[(String, String); 2]> {
    if !crate::git_config::is_https_self_pin_url(url) {
        return None;
    }
    Some([(format!("url.{url}.insteadOf"), url.to_string()), (format!("url.{url}.pushInsteadOf"), url.to_string())])
}

/// `-c key=value` argv pairs for `self_pin_entries`; empty when `url` is refused.
pub(crate) fn self_pin_args(url: &str) -> Vec<String> {
    self_pin_entries(url).map_or_else(Vec::new, |entries| entries.iter().flat_map(|(key, value)| ["-c".to_string(), format!("{key}={value}")]).collect())
}

/// Waits for `child` for at most `cap`, or until `cancel` is set; the whole process tree is killed on either.
/// Returns the status and stderr, or the cap / cancel error.
fn wait_capped(mut child: Child, cap: Duration, cancel: &AtomicBool) -> Result<(ExitStatus, String), String> {
    let limits = Limits { timeout: cap, cancel: Some(cancel), stdout_cap: None, stderr_keep: 64 * 1024, stop_on_stdout_end: false };
    let ran = run_capped(&mut child, &limits, |_| Ok(()));
    match ran.ending {
        Ending::Exited(status) => Ok((status, String::from_utf8_lossy(&ran.stderr).into_owned())),
        Ending::Cancelled => Err(CANCELLED.into()),
        Ending::TimedOut | Ending::PipesHeld | Ending::FeedFailed(_) => Err(format!("git clone timed out after {} minutes", cap.as_secs() / 60)),
    }
}

#[allow(clippy::too_many_arguments)]
fn clone_into(
    git: &Path,
    remote: &str,
    dest: &Path,
    provider: &str,
    token: Option<&str>,
    cancel: &AtomicBool,
    cap: Duration,
    parent: &[(OsString, OsString)],
) -> Result<(), String> {
    if cancel.load(Ordering::SeqCst) {
        return Err(CANCELLED.into());
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("cannot create code/: {e}"))?;
    }
    // The credential file is made before `dest`, so a failure here leaves nothing to clean up. Its folder guard
    // lives until this function returns, after git has exited or been killed.
    let base = credential_base(std::env::temp_dir());
    sweep_stale_credentials(&base, SystemTime::now());
    let (key, value) = auth_config(provider, token);
    let credential = if key.is_empty() { None } else { Some(write_credential(&base, &key, &value)?) };
    // Claim the destination atomically. `destination()` checked `exists()` earlier, but another clone of the same
    // repo can win the gap; `create_dir` fails if the path exists, so we never delete a folder we did not create.
    // git clones into an existing EMPTY directory, so the claim does not change what git sees.
    std::fs::create_dir(dest).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            format!("code/{} already exists", dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
        } else {
            format!("cannot create {}: {e}", dest.display())
        }
    })?;
    let (args, env) = clone_invocation(remote, dest, credential.as_ref().map(|(_, file)| file.as_path()), cfg!(windows));
    // The child's environment is the inherited one minus config pairs. The credential reaches git through argv as a
    // file path, never through this environment. Set on this child only, never on the process.
    let mut cmd = Command::new(git);
    cmd.args(&args).env_clear().envs(with_git_lfs_dirs(scrub_env(parent.iter().cloned()), cfg!(target_os = "macos"))).envs(env).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        // Own process group, so the cap and the cancel flag can kill git together with its helpers (kill_tree).
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            // We created `dest` above, so removing it is safe.
            let _ = std::fs::remove_dir_all(dest);
            return Err(format!("cannot run git: {e}"));
        }
    };
    let (status, err) = match wait_capped(child, cap, cancel) {
        Ok(v) => v,
        Err(e) => {
            // A killed clone leaves a partial folder; this call created `dest` (create_dir above), so it is ours to remove.
            let _ = std::fs::remove_dir_all(dest);
            return Err(e);
        }
    };
    if status.success() {
        return Ok(());
    }
    // A failed checkout (e.g. a missing LFS filter) leaves files but no index; this call created `dest`, so removing it cannot touch anyone else's folder.
    let _ = std::fs::remove_dir_all(dest);
    let msg: String = err.chars().filter(|c| !c.is_control()).take(400).collect();
    Err(if msg.trim().is_empty() { "git clone failed".into() } else { format!("git clone failed: {msg}") })
}

/// Test helpers that read the user's git config the way git does: from HOME. Shared with `existing_clone`'s tests.
#[cfg(test)]
pub(crate) mod test_home {
    use std::ffi::OsString;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    /// A HOME whose `.gitconfig` holds `config`. `clone` strips the `GIT_CONFIG*` names, so HOME is the route a test
    /// has to the user's rules.
    pub(crate) fn home_with_gitconfig(tag: &str, config: &str) -> PathBuf {
        let home = std::env::temp_dir().join(format!("llmide-clone-home-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".config")).unwrap();
        std::fs::write(home.join(".gitconfig"), config).unwrap();
        home
    }

    /// This process's environment with HOME and XDG_CONFIG_HOME pointed at `home`.
    pub(crate) fn env_with_home(home: &Path) -> Vec<(OsString, OsString)> {
        let mut env: Vec<(OsString, OsString)> = std::env::vars_os().filter(|(n, _)| n != "HOME" && n != "XDG_CONFIG_HOME" && n != "GIT_CONFIG_GLOBAL").collect();
        env.push(("HOME".into(), home.into()));
        env.push(("XDG_CONFIG_HOME".into(), home.join(".config").into()));
        env
    }

    /// The URL git would really contact for `remote` under `home`'s config, read with `ls-remote --get-url`, which
    /// rewrites the URL and never touches the network.
    pub(crate) fn rewritten_url(remote: &str, home: &Path) -> String {
        let out = Command::new(crate::git::git_binary().expect("git on PATH"))
            .args(["ls-remote", "--get-url", remote])
            .env_clear()
            .envs(env_with_home(home))
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::test_home;
    use std::time::Instant;

    /// Owns a scratch folder and removes it on drop, so a failing test leaves nothing behind.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("llmide-clone-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// `ETXTBSY` ("Text file busy") on macOS and Linux. A script written while another test thread forks can still
    /// be open for writing in that child, so its exec fails until the child execs.
    #[cfg(unix)]
    const ETXTBSY: i32 = 26;

    /// Writes an executable `sh` script that stands in for git. `body` runs with git's arguments in `$@`. The file is
    /// synced and closed before any spawn, and a probe run (`--llmide-probe`, which exits at once) is retried on
    /// `ETXTBSY` a bounded number of times, so the first real spawn cannot race another thread's fork.
    #[cfg(unix)]
    fn fake_git(dir: &Path, body: &str) -> PathBuf {
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("fake-git");
        {
            let mut file = std::fs::File::create(&path).unwrap();
            file.write_all(format!("#!/bin/sh\n[ \"$1\" = --llmide-probe ] && exit 0\n{body}\n").as_bytes()).unwrap();
            file.sync_all().unwrap();
        }
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        for attempt in 1..=50 {
            match Command::new(&path).arg("--llmide-probe").status() {
                Ok(status) => {
                    assert!(status.success(), "the fake git probe exits 0");
                    return path;
                }
                Err(e) if e.raw_os_error() == Some(ETXTBSY) && attempt < 50 => std::thread::sleep(Duration::from_millis(20)),
                Err(e) => panic!("the fake git cannot run: {e}"),
            }
        }
        unreachable!("the last attempt returns or panics")
    }

    /// Shell prefix for a stand-in git that reads the credential the way Git 2.25 does: only from
    /// `-c include.path=<file>`, never from `GIT_CONFIG_*`. It appends the header it found (or `none`) to `calls`,
    /// and its whole argv to `argv.txt` beside it, so a test can see what the header was and what argv carried.
    #[cfg(unix)]
    fn read_header_git(calls: &Path) -> String {
        let argv = calls.with_file_name("argv.txt");
        format!(
            "cfg=\"\"; for a in \"$@\"; do case \"$a\" in include.path=*) cfg=\"${{a#include.path=}}\" ;; esac; done; \
             hdr=\"\"; if [ -n \"$cfg\" ]; then hdr=$(sed -n 's/^[[:space:]]*extraHeader = //p' \"$cfg\"); fi; \
             if [ -n \"$hdr\" ]; then echo \"$hdr\" >> '{0}'; else echo none >> '{0}'; fi; \
             printf '%s\\n' \"$@\" >> '{1}';",
            calls.display(),
            argv.display()
        )
    }

    /// A stand-in git that records the credential folder's and file's modes, the file's text and its path to `record`,
    /// then runs `tail`. The record is written before `tail`, so a test can see the file while git would be running.
    #[cfg(unix)]
    fn recording_git(dir: &Path, record: &Path, tail: &str) -> PathBuf {
        let body = format!(
            "cfg=\"\"; for a in \"$@\"; do case \"$a\" in include.path=*) cfg=\"${{a#include.path=}}\" ;; esac; done; \
             {{ ls -ld \"$(dirname \"$cfg\")\" | cut -c1-10; ls -l \"$cfg\" | cut -c1-10; cat \"$cfg\"; echo \"PATH=$cfg\"; }} > '{}'; {tail}",
            record.display()
        );
        fake_git(dir, &body)
    }

    fn request(provider: &str, url: &str, token: Option<&str>) -> CloneRequest {
        CloneRequest { provider: provider.into(), url: url.into(), token: token.map(Token::from), folder: None, grant: None }
    }

    #[test]
    fn token_debug_is_redacted() {
        let t = Token::from("ghp_SECRET");
        assert!(!format!("{t:?}").contains("SECRET"));
        assert!(!format!("{t}").contains("SECRET"));
        assert_eq!(t.expose(), "ghp_SECRET");
    }

    #[test]
    fn token_is_read_from_a_json_string() {
        let req: CloneRequest = serde_json::from_str(r#"{"provider":"github","url":"o/r","token":"tok","folder":null}"#).unwrap();
        assert_eq!(req.token.as_ref().map(Token::expose), Some("tok"));
        assert!(serde_json::from_str::<CloneRequest>(r#"{"provider":"github","url":"o/r","token":5}"#).is_err());
    }

    #[test]
    fn a_grant_is_optional_redacted_and_read_from_json() {
        let with: CloneRequest = serde_json::from_str(r#"{"provider":"github","url":"o/r","grant":"g_GRANT_9"}"#).unwrap();
        let grant = with.grant.as_ref().expect("the grant is read");
        assert_eq!(grant.expose(), "g_GRANT_9");
        assert!(!format!("{grant:?}").contains("GRANT_9"), "a grant never shows in Debug");
        let without: CloneRequest = serde_json::from_str(r#"{"provider":"github","url":"o/r"}"#).unwrap();
        assert!(without.grant.is_none(), "an older desktop sends no grant");
    }

    #[test]
    fn a_url_from_the_other_provider_is_refused_and_names_its_tab() {
        let s = Scratch::new("other-provider");
        let gitlab_on_github = plan(&s.0, &request("github", "https://gitlab.com/group/repo", None)).unwrap_err();
        assert_eq!(gitlab_on_github, "This is a GitLab URL. Add it on the GitLab tab.");
        let github_on_gitlab = plan(&s.0, &request("gitlab", "https://github.com/owner/repo", None)).unwrap_err();
        assert_eq!(github_on_gitlab, "This is a GitHub URL. Add it on the GitHub tab.");
        // Shorthand has no host, so it is never a mismatch; a matching URL still plans against its own host.
        assert!(plan(&s.0, &request("github", "owner/repo", None)).is_ok());
        let own = plan(&s.0, &request("gitlab", "https://gitlab.com/group/sub/repo.git", None)).unwrap();
        assert_eq!(own.remote, "https://gitlab.com/group/sub/repo.git");
    }

    #[test]
    fn errors_never_contain_the_token() {
        let s = Scratch::new("errors");
        let marker = "ghp_SECRET";
        // A bad URL with the token set.
        let bad_url = plan(&s.0, &request("github", "https://evil.com/o/r", Some(marker))).unwrap_err();
        assert!(!bad_url.contains("SECRET"), "{bad_url}");
        // A bad provider with the token set.
        let bad_provider = plan(&s.0, &request("bitbucket", "o/r", Some(marker))).unwrap_err();
        assert!(!bad_provider.contains("SECRET"), "{bad_provider}");
        // A refused clone: the fake git rejects the credential, retries anonymously and fails again. Each run appends
        // the credential header it was given (or "none") to a calls file, so the test can see both attempts.
        #[cfg(unix)]
        {
            let calls = s.0.join("calls.txt");
            let body = format!("{} echo \"fatal: Authentication failed for 'https://github.com/o/r.git/'\" >&2; exit 128", read_header_git(&calls));
            let git = fake_git(&s.0, &body);
            let p = plan(&s.0, &request("github", "o/r", Some(marker))).unwrap();
            let refused = run(&p, Some(&Token::from(marker)), &AtomicBool::new(false), &git).unwrap_err();
            let recorded = std::fs::read_to_string(&calls).unwrap();
            let lines: Vec<&str> = recorded.lines().collect();
            assert_eq!(lines.len(), 2, "one tokened attempt and one anonymous retry: {recorded:?}");
            assert_eq!(lines[0], auth_config("github", Some(marker)).1, "the first attempt carries the header");
            assert_eq!(lines[1], "none", "the anonymous retry carries no header");
            let b64 = base64(format!("x-access-token:{marker}").as_bytes());
            assert!(!refused.contains(marker), "{refused}");
            assert!(!refused.contains(&b64), "the encoded token is not in the error: {refused}");
            assert!(refused.contains("Authentication failed"), "the clearer original error is kept: {refused}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn cancel_stops_and_removes_destination() {
        let s = Scratch::new("cancel");
        // The stand-in git creates the destination, as a real clone does, then hangs.
        let git = fake_git(&s.0, "last=\"\"; for a in \"$@\"; do last=\"$a\"; done; mkdir -p \"$last\"; sleep 30");
        let p = plan(&s.0, &request("github", "o/r", None)).unwrap();
        let cancel = AtomicBool::new(false);
        let seen_dest = AtomicBool::new(false);
        let start = Instant::now();
        let result = std::thread::scope(|scope| {
            scope.spawn(|| {
                // Cancel only once git has created the destination, so the stop lands during the clone.
                let deadline = Instant::now() + Duration::from_secs(10);
                while !p.dest.exists() && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(10));
                }
                seen_dest.store(p.dest.exists(), Ordering::SeqCst);
                cancel.store(true, Ordering::SeqCst);
            });
            run(&p, None, &cancel, &git)
        });
        assert!(seen_dest.load(Ordering::SeqCst), "git created the destination before the cancel");
        assert_eq!(result.unwrap_err(), "clone cancelled");
        assert!(!p.dest.exists(), "the partial destination is removed");
        assert!(start.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn repository_shapes_are_parsed_strictly() {
        let r = |path: &str, name: &str| Some(RepoRef { path: path.into(), name: name.into() });
        assert_eq!(parse_repo("owner/repo", "github"), r("owner/repo", "repo"));
        assert_eq!(parse_repo("https://github.com/owner/repo.git", "github"), r("owner/repo", "repo"));
        assert_eq!(parse_repo("https://gitlab.com/group/repo/", "gitlab"), r("group/repo", "repo"));
        // GitLab projects live in nested groups; GitHub stays exactly owner/repo.
        assert_eq!(parse_repo("https://gitlab.com/gitlab-org/security-products/analyzers/semgrep.git", "gitlab"), r("gitlab-org/security-products/analyzers/semgrep", "semgrep"));
        assert_eq!(parse_repo("group/sub/project", "gitlab"), r("group/sub/project", "project"));
        assert_eq!(parse_repo("a/b/c", "github"), None);
        // A full URL must name the provider's own host: a gitlab.com URL is never cloned from github.com, and back.
        assert_eq!(parse_repo("https://gitlab.com/group/repo", "github"), None, "gitlab URL on the github tab");
        assert_eq!(parse_repo("https://github.com/owner/repo", "gitlab"), None, "github URL on the gitlab tab");
        for provider in ["github", "gitlab"] {
            for bad in ["", "https://evil.com/o/r", "../r", "a b/c", "https://github.com/o", "o/..", "o//r"] {
                assert_eq!(parse_repo(bad, provider), None, "{provider}: {bad}");
            }
        }
        assert_eq!(parse_repo(&format!("g/{}", vec!["s"; 20].join("/")), "gitlab"), None, "more than 20 segments");
        assert_eq!(remote_url("gitlab", "group/sub/project"), "https://gitlab.com/group/sub/project.git");
        assert_eq!(remote_url("github", "o/r"), "https://github.com/o/r.git");
    }

    #[test]
    fn url_variants_parse_like_the_plain_url() {
        let r = |path: &str, name: &str| Some(RepoRef { path: path.into(), name: name.into() });
        for variant in ["https://www.github.com/o/r", "HTTPS://GitHub.com/o/r", "http://github.com/o/r", "https://WWW.GITHUB.COM/o/r"] {
            assert_eq!(parse_repo(variant, "github"), r("o/r", "r"), "{variant}");
        }
        // Path segments keep their case; only scheme and host are folded.
        assert_eq!(parse_repo("HTTPS://www.GitLab.com/Group/Sub/Repo.git", "gitlab"), r("Group/Sub/Repo", "Repo"));
        // Other hosts stay refused, even with the variants above.
        assert_eq!(parse_repo("HTTPS://www.GitLab.com/g/p", "github"), None);
        assert_eq!(parse_repo("https://www.gitlab.com/..", "gitlab"), None);
        assert_eq!(parse_repo("ftp://github.com/o/r", "github"), None);
        assert_eq!(provider_mismatch("HTTPS://www.GitLab.com/g/p", "github"), Some("This is a GitLab URL. Add it on the GitLab tab."));
        assert_eq!(provider_mismatch("https://www.github.com/o/r", "gitlab"), Some("This is a GitHub URL. Add it on the GitHub tab."));
        assert_eq!(provider_mismatch("https://www.github.com/o/r", "github"), None);
        assert_eq!(provider_mismatch("owner/repo", "gitlab"), None);
    }

    #[test]
    fn the_folder_is_one_plain_component_and_destinations_never_exist_twice() {
        assert_eq!(folder_name("o", "repo"), Some("repo".into()));
        assert_eq!(folder_name("o", ".."), None);
        assert_eq!(folder_name("o", "a/b"), None);
        let root = std::env::temp_dir().join(format!("llmide-clone-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("code/repo")).unwrap();
        assert!(destination(&root, "repo").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn clone_plan_refuses_a_code_link_that_leaves_the_root() {
        let base = std::env::temp_dir().join(format!("llmide-clone-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (root, outside) = (base.join("root"), base.join("outside"));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let root = std::fs::canonicalize(&root).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("code")).unwrap();
        let req = CloneRequest { provider: "github".into(), url: "o/r".into(), token: None, folder: None, grant: None };
        let error = plan(&root, &req).unwrap_err();
        assert!(error.contains("code resolves outside the project root"), "{error}");
        assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0, "nothing was created outside");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn clone_into_a_local_repository_copies_the_worktree() {
        let base = std::env::temp_dir().join(format!("llmide-clone-src-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let run_git = |args: &[&str]| {
            let out = Command::new("git").args(["-c", "user.name=Test", "-c", "user.email=t@example.com"]).args(args).current_dir(&base).output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        };
        run_git(&["init", "-q"]);
        std::fs::write(base.join("README.md"), "hello").unwrap();
        run_git(&["add", "README.md"]);
        run_git(&["commit", "-qm", "first"]);
        let git = crate::git::git_binary().expect("git on PATH");
        let cancel = AtomicBool::new(false);
        let dest = base.join("dest");
        clone_into(&git, base.to_str().unwrap(), &dest, "github", None, &cancel, CLONE_CAP, &process_env()).unwrap();
        assert_eq!(std::fs::read_to_string(dest.join("README.md")).unwrap(), "hello");
        // A token must produce a valid credential file even when the local remote needs no auth.
        let dest2 = base.join("dest2");
        clone_into(&git, base.to_str().unwrap(), &dest2, "github", Some("tok"), &cancel, CLONE_CAP, &process_env()).unwrap();
        assert_eq!(std::fs::read_to_string(dest2.join("README.md")).unwrap(), "hello");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_clone_invocation_ends_stalls_names_only_the_credential_path_and_is_os_aware() {
        let dest = Path::new("/p/code/r");
        let file = Path::new("/tmp/llmide-clone-cred-x/credential.gitconfig");
        let (args, env) = clone_invocation("https://github.com/o/r.git", dest, Some(file), false);
        assert_eq!(&args[..4], ["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=60"]);
        // The self-pin sits before the credential include, so both are read before the subcommand.
        assert_eq!(
            &args[4..],
            [
                "-c",
                "url.https://github.com/o/r.git.insteadOf=https://github.com/o/r.git",
                "-c",
                "url.https://github.com/o/r.git.pushInsteadOf=https://github.com/o/r.git",
                "-c",
                "include.path=/tmp/llmide-clone-cred-x/credential.gitconfig",
                "clone",
                "--",
                "https://github.com/o/r.git",
                "/p/code/r"
            ]
        );
        let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("GIT_TERMINAL_PROMPT"), Some("0"));
        assert_eq!(get("GIT_ASKPASS"), Some("/usr/bin/true"));
        assert!(env.iter().all(|(n, _)| !n.starts_with("GIT_CONFIG")), "no config pair in the environment, which old Git ignores: {env:?}");
        let (anon_args, anon_env) = clone_invocation("u", dest, None, true);
        assert!(anon_args.iter().all(|a| !a.starts_with("include.path")), "no token, no include");
        assert!(anon_env.iter().all(|(n, _)| n != "GIT_ASKPASS"), "no /usr/bin/true on Windows");
        assert!(anon_env.iter().any(|(n, v)| n == "GIT_TERMINAL_PROMPT" && v == "0"));
    }

    /// A cancel that lands while the first attempt runs wins over the auth error git then reports. The fake git
    /// announces itself, waits for `go`, then fails with an auth error, so the cancel is set before git can fail.
    #[cfg(unix)]
    #[test]
    fn a_cancel_during_the_first_attempt_reports_cancelled_not_the_auth_error() {
        let s = Scratch::new("cancel-first");
        let started = s.0.join("started");
        let go = s.0.join("go");
        let body = format!(
            "touch '{}'; while [ ! -f '{}' ]; do sleep 1; done; echo 'fatal: Authentication failed for x' >&2; exit 128",
            started.display(),
            go.display()
        );
        let git = fake_git(&s.0, &body);
        let p = plan(&s.0, &request("github", "o/r", Some("ghp_X"))).unwrap();
        let cancel = AtomicBool::new(false);
        let result = std::thread::scope(|scope| {
            let worker = scope.spawn(|| clone_with_fallback(&git, &p.remote, &p.dest, &p.provider, Some("ghp_X"), &cancel, &process_env()));
            let deadline = Instant::now() + Duration::from_secs(10);
            while !started.exists() {
                assert!(Instant::now() < deadline, "the fake git never started");
                std::thread::sleep(Duration::from_millis(10));
            }
            cancel.store(true, Ordering::SeqCst);
            std::fs::write(&go, "").unwrap();
            worker.join().unwrap()
        });
        assert_eq!(result.unwrap_err(), CANCELLED);
    }

    /// The anonymous retry must be anonymous even when the caller's environment holds a config pair. The parent
    /// environment here carries `GIT_CONFIG_COUNT`, `KEY_0` and `VALUE_0` (an extraHeader that would be rejected). The
    /// fake git fails whenever a key is set, so the retry only succeeds if the inherited pair was removed. The first
    /// attempt fails because it carries `include.path`. The pair is set on the child command only, never with a
    /// process-wide `set_var`.
    #[cfg(unix)]
    #[test]
    fn the_anonymous_retry_ignores_an_inherited_config_pair() {
        let s = Scratch::new("inherited-pair");
        let git = fake_git(
            &s.0,
            "for a in \"$@\"; do case \"$a\" in include.path=*) echo 'fatal: Authentication failed for x' >&2; exit 128;; esac; done; if [ -n \"$GIT_CONFIG_KEY_0\" ]; then echo 'fatal: Authentication failed for x' >&2; exit 128; fi; last=\"\"; for a in \"$@\"; do last=\"$a\"; done; mkdir -p \"$last\"",
        );
        let p = plan(&s.0, &request("github", "o/r", Some("ghp_X"))).unwrap();
        let mut parent = process_env();
        parent.extend([
            (OsString::from("GIT_CONFIG_COUNT"), OsString::from("1")),
            (OsString::from("GIT_CONFIG_KEY_0"), OsString::from("http.https://github.com.extraHeader")),
            (OsString::from("GIT_CONFIG_VALUE_0"), OsString::from("Authorization: Basic bm9wZQ==")),
        ]);
        let cancel = AtomicBool::new(false);
        // The first attempt sends the token and fails; the retry must succeed without any header.
        clone_with_fallback(&git, &p.remote, &p.dest, &p.provider, Some("ghp_X"), &cancel, &parent).unwrap();
        assert!(p.dest.is_dir(), "the anonymous retry cloned the repository");
    }

    // Unix only: the PATH strings here use ':' and the dirs are macOS ones (with_git_lfs_dirs joins with the platform separator).
    #[cfg(unix)]
    #[test]
    fn git_lfs_dirs_are_appended_on_macos_only() {
        let env = |path: &str| vec![(OsString::from("PATH"), OsString::from(path))];
        let path_of = |e: Vec<(OsString, OsString)>| e[0].1.to_string_lossy().into_owned();
        assert_eq!(path_of(with_git_lfs_dirs(env("/usr/bin:/bin"), true)), "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin");
        assert_eq!(path_of(with_git_lfs_dirs(env("/usr/local/bin:/usr/bin"), true)), "/usr/local/bin:/usr/bin:/opt/homebrew/bin");
        assert_eq!(path_of(with_git_lfs_dirs(env("/usr/bin"), false)), "/usr/bin");
        let none = with_git_lfs_dirs(Vec::new(), true);
        assert_eq!(none[0].1.to_string_lossy(), "/opt/homebrew/bin:/usr/local/bin");
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_clone_removes_the_partial_destination() {
        let s = Scratch::new("failed");
        let git = fake_git(&s.0, "last=\"\"; for a in \"$@\"; do last=\"$a\"; done; mkdir -p \"$last\"; echo 'checkout failed' >&2; exit 128");
        let p = plan(&s.0, &request("github", "o/r", None)).unwrap();
        let err = run(&p, None, &AtomicBool::new(false), &git).unwrap_err();
        assert!(err.contains("checkout failed"), "{err}");
        assert!(!p.dest.exists(), "the half-checked-out folder is removed");
    }

    #[cfg(unix)]
    #[test]
    fn a_destination_created_after_plan_is_refused_and_left_untouched() {
        let s = Scratch::new("toctou");
        // Records whether git ran at all: it must not.
        let marker = s.0.join("git-ran");
        let git = fake_git(&s.0, &format!("touch '{}'; exit 128", marker.display()));
        let p = plan(&s.0, &request("github", "o/r", None)).unwrap();
        // A concurrent clone of the same repo wins the gap between plan() and spawn.
        std::fs::create_dir_all(&p.dest).unwrap();
        std::fs::write(p.dest.join("precious.txt"), "keep").unwrap();
        let err = run(&p, None, &AtomicBool::new(false), &git).unwrap_err();
        assert!(err.contains("already exists"), "{err}");
        assert_eq!(std::fs::read_to_string(p.dest.join("precious.txt")).unwrap(), "keep", "someone else's folder survives");
        assert!(!marker.exists(), "git is never spawned against a folder we did not create");
    }

    #[cfg(unix)]
    #[test]
    fn a_failure_after_this_call_created_the_destination_removes_it() {
        let s = Scratch::new("own-failure");
        let git = fake_git(&s.0, "echo 'boom' >&2; exit 1");
        let p = plan(&s.0, &request("github", "o/r", None)).unwrap();
        let err = run(&p, None, &AtomicBool::new(false), &git).unwrap_err();
        assert!(err.contains("boom"), "{err}");
        assert!(!p.dest.exists(), "the empty folder we created is removed");
    }

    #[cfg(unix)]
    #[test]
    fn a_clone_that_outlives_the_cap_is_killed() {
        let child = Command::new("sleep").arg("30").stderr(Stdio::piped()).spawn().unwrap();
        let start = Instant::now();
        let r = wait_capped(child, Duration::from_millis(300), &AtomicBool::new(false));
        assert!(r.unwrap_err().contains("timed out"));
        assert!(start.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn a_url_with_equals_or_whitespace_is_never_pinned() {
        assert!(self_pin_args("https://github.com/o/r.git?a=b").is_empty(), "a '=' would split the config entry");
        assert!(self_pin_args("https://github.com/o/my repo").is_empty());
        assert!(self_pin_args("https://github.com/o/r.git\n").is_empty());
        assert!(self_pin_args("https://gitlab.com:443/g/p.git").is_empty(), "a port is not the self-pin host");
        assert!(self_pin_args("https://gitlab.example/g/p.git").is_empty(), "another host is never pinned");
        assert_eq!(self_pin_args("https://github.com/o/r.git").len(), 4, "two -c pairs");
        assert_eq!(self_pin_args("https://gitlab.com/g/p.git").len(), 4, "two -c pairs");
        assert!(self_pin_args("https://github.com/o").is_empty(), "one segment is not a repository");
        assert!(self_pin_args("https://github.com/o/").is_empty(), "a trailing slash is not pinned");
        assert!(self_pin_args("https://github.com//x").is_empty(), "an empty segment is not pinned");
    }

    /// The pin args are the self-pin the owner's SSH rewrite must not beat. Real git, hermetic: the rewrite lives in a
    /// temporary HOME, `ls-remote --get-url` only rewrites and never connects.
    #[cfg(unix)]
    #[test]
    fn the_pin_args_keep_the_https_url_under_the_owners_ssh_rewrite() {
        let url = "https://github.com/o/r.git";
        let home = test_home::home_with_gitconfig("pin-args", "[url \"git@github.com:\"]\n\tinsteadOf = https://github.com/\n");
        assert_eq!(test_home::rewritten_url(url, &home), "git@github.com:o/r.git", "the owner's rule rewrites without a pin");
        let args = self_pin_args(url);
        assert_eq!(args.len(), 4, "the pin args are non-empty");
        let git = crate::git::git_binary().expect("git on PATH");
        let out = Command::new(&git)
            .args(&args)
            .args(["ls-remote", "--get-url", url])
            .current_dir(&home)
            .env_clear()
            .envs(test_home::env_with_home(&home))
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), url, "with the pin args the URL stays https");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn auth_failures_are_recognised_for_anonymous_retry() {
        assert!(is_auth_failure("git clone failed: remote: HTTP Basic: Access denied."));
        assert!(is_auth_failure("fatal: Authentication failed for 'https://github.com/x/y.git/'"));
        assert!(!is_auth_failure("repository not found"));
        assert!(!is_auth_failure("could not resolve host: github.com"));
        // An SSH key the app cannot use (a global insteadOf sent the clone to SSH) is an auth failure too.
        assert!(is_auth_failure("git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository."));
        assert!(is_auth_failure("Host key verification failed.\nfatal: Could not read from remote repository."));
    }

    /// The push side of the same bug: a user's `pushInsteadOf` rewrites `git push` alone. The clone's own pin sets
    /// `pushInsteadOf` too, so its push URL stays https. Checked with `remote get-url --push` against the clone.
    #[cfg(unix)]
    #[test]
    fn the_clone_pins_its_push_url_too() {
        let s = Scratch::new("push-pin");
        let home = test_home::home_with_gitconfig("push-pin", "[url \"git@github.com:\"]\n\tpushInsteadOf = https://github.com/\n");
        let env = test_home::env_with_home(&home);
        let git = crate::git::git_binary().expect("git on PATH");
        // The https origin is set on a local repository: `remote get-url --push` only rewrites, it never connects.
        let repo = s.0.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let run = |args: &[&str]| {
            let out = Command::new(&git).args(args).current_dir(&repo).env_clear().envs(env.clone()).output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        run(&["init", "-q"]);
        run(&["remote", "add", "origin", "https://github.com/o/r.git"]);
        assert_eq!(run(&["remote", "get-url", "--push", "origin"]), "git@github.com:o/r.git", "unpinned: the push rule rewrites");
        assert_eq!(pin_https_origin(&repo.join(".git"), &git), Ok(true));
        assert_eq!(run(&["remote", "get-url", "--push", "origin"]), "https://github.com/o/r.git", "pinned: the push stays https");
    }

    /// A remote the safe list would refuse as a self-pin (here a local path, not https) gets NO pin, so the clone follows
    /// the user's global rule like any other. The app never passes a pin that `git_config` would refuse. The https
    /// self-pin beating a global prefix rule is covered by `pinning_keeps_an_https_origin_on_https_and_is_idempotent`
    /// (existing_clone.rs) and `the_clone_pins_its_push_url_too`; a real https clone cannot run offline here.
    #[cfg(unix)]
    #[test]
    fn a_remote_outside_the_self_pin_predicate_is_not_pinned_and_follows_the_user_rule() {
        let s = Scratch::new("no-pin-local");
        let src = s.0.join("src");
        std::fs::create_dir_all(&src).unwrap();
        let commit = |args: &[&str]| {
            let out = Command::new("git").args(["-c", "user.name=T", "-c", "user.email=t@example.com"]).args(args).current_dir(&src).output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        };
        commit(&["init", "-q"]);
        std::fs::write(src.join("README.md"), "hello").unwrap();
        commit(&["add", "README.md"]);
        commit(&["commit", "-qm", "first"]);
        let remote = src.to_string_lossy().into_owned();
        assert!(self_pin_args(&remote).is_empty(), "a local path is never a self-pin");
        let base = s.0.display();
        let home = test_home::home_with_gitconfig("no-pin-local", &format!("[url \"{base}/nowhere/\"]\n\tinsteadOf = {base}/\n"));
        assert_eq!(test_home::rewritten_url(&remote, &home), format!("{base}/nowhere/src"), "the user's rule rewrites the URL");

        let git = crate::git::git_binary().expect("git on PATH");
        let dest = s.0.join("dest");
        // Unpinned, so the user's rule sends the clone to the folder with no repository: the clone fails there.
        let err = clone_into(&git, &remote, &dest, "github", None, &AtomicBool::new(false), CLONE_CAP, &test_home::env_with_home(&home)).unwrap_err();
        assert!(err.contains(&format!("{base}/nowhere/src")), "the clone followed the user's rule: {err}");
        let _ = std::fs::remove_dir_all(&home);
    }

    /// The check that would have caught the Git 2.25 failure. The stand-in git ignores `GIT_CONFIG_*` as an old Git
    /// does, so the header reaches it only through `-c include.path=<file>`. It refuses the clone without a header, as a
    /// private GitLab repository does. The clone must succeed on its first attempt, and the token must not be in argv.
    #[cfg(unix)]
    #[test]
    fn an_old_git_receives_the_credential_through_include_path() {
        let s = Scratch::new("old-git");
        let calls = s.0.join("calls.txt");
        let body = format!(
            "{} if [ \"$(tail -n 1 '{}')\" = none ]; then echo \"fatal: could not read Username for 'https://gitlab.com'\" >&2; exit 128; fi; \
             last=\"\"; for a in \"$@\"; do last=\"$a\"; done; mkdir -p \"$last\"",
            read_header_git(&calls),
            calls.display()
        );
        let git = fake_git(&s.0, &body);
        let token = "glpat_OLDGIT_42";
        let p = plan(&s.0, &request("gitlab", "g/p", Some(token))).unwrap();
        run(&p, Some(&Token::from(token)), &AtomicBool::new(false), &git).expect("the old git authenticates on the first attempt");
        let recorded = std::fs::read_to_string(&calls).unwrap();
        assert_eq!(recorded.lines().collect::<Vec<_>>(), [auth_config("gitlab", Some(token)).1.as_str()], "one attempt, carrying the header: {recorded:?}");
        let argv = std::fs::read_to_string(s.0.join("argv.txt")).unwrap();
        assert!(argv.lines().any(|a| a.starts_with("include.path=")), "the credential file is named in argv: {argv}");
        assert!(!argv.contains(token), "the token is never in argv: {argv}");
        assert!(!argv.contains(&base64(format!("oauth2:{token}").as_bytes())), "nor its encoding: {argv}");
    }

    /// The credential file is private while git runs (folder 0700, file 0600, the exact header text) and is removed
    /// after a success, a failure and a cancel.
    #[cfg(unix)]
    #[test]
    fn the_credential_file_is_private_and_removed_on_every_exit() {
        let s = Scratch::new("credfile");
        let token = "glpat_FILE_7";
        let expected = format!("[http \"https://gitlab.com\"]\n\textraHeader = {}\n", auth_config("gitlab", Some(token)).1);
        let p = plan(&s.0, &request("gitlab", "g/p", Some(token))).unwrap();
        let record = s.0.join("record.txt");
        let token_value = Token::from(token);
        // Checks what the stand-in recorded, and returns the credential file's path.
        let check_record = || -> PathBuf {
            let text = std::fs::read_to_string(&record).expect("the stand-in git ran");
            let mut lines = text.lines();
            assert_eq!(lines.next(), Some("drwx------"), "the credential folder is 0700: {text}");
            assert_eq!(lines.next(), Some("-rw-------"), "the credential file is 0600: {text}");
            let rest: Vec<&str> = lines.collect();
            let (path_line, body) = rest.split_last().expect("a path line");
            assert_eq!(format!("{}\n", body.join("\n")), expected, "the file holds the header and nothing else");
            PathBuf::from(path_line.strip_prefix("PATH=").expect("a PATH= line"))
        };
        let complete = |p: &Path| std::fs::read_to_string(p).map_or(false, |t| t.contains("PATH="));
        let ok_tail = "last=\"\"; for a in \"$@\"; do last=\"$a\"; done; mkdir -p \"$last\"";

        // Success.
        let git = recording_git(&s.0, &record, ok_tail);
        run(&p, Some(&token_value), &AtomicBool::new(false), &git).unwrap();
        let cfg = check_record();
        assert!(!cfg.exists() && !cfg.parent().unwrap().exists(), "the credential folder is removed after a success");
        std::fs::remove_dir_all(&p.dest).unwrap();

        // Failure that is not an auth error, so there is no retry.
        let git = recording_git(&s.0, &record, "echo 'boom' >&2; exit 1");
        let _ = std::fs::remove_file(&record);
        assert!(run(&p, Some(&token_value), &AtomicBool::new(false), &git).is_err());
        let cfg = check_record();
        assert!(!cfg.exists() && !cfg.parent().unwrap().exists(), "the credential folder is removed after a failure");

        // Cancel while git is running: the record is complete before the cancel lands.
        let git = recording_git(&s.0, &record, "last=\"\"; for a in \"$@\"; do last=\"$a\"; done; mkdir -p \"$last\"; sleep 30");
        let _ = std::fs::remove_file(&record);
        let cancel = AtomicBool::new(false);
        let result = std::thread::scope(|scope| {
            scope.spawn(|| {
                let deadline = Instant::now() + Duration::from_secs(10);
                while !complete(&record) && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(10));
                }
                cancel.store(true, Ordering::SeqCst);
            });
            run(&p, Some(&token_value), &cancel, &git)
        });
        assert_eq!(result.unwrap_err(), CANCELLED);
        let cfg = check_record();
        assert!(!cfg.exists() && !cfg.parent().unwrap().exists(), "the credential folder is removed after a cancel");
    }

    /// Git refuses a relative `include.path`, so the credential folder must be absolute whatever `$TMPDIR` holds.
    #[test]
    fn the_credential_base_is_always_absolute() {
        let missing = Path::new("llmide-no-such-relative-tmp-dir");
        assert!(credential_base(missing.to_path_buf()).is_absolute(), "a missing relative base falls back");
        let existing = credential_base(PathBuf::from("."));
        assert!(existing.is_absolute(), "an existing relative base is canonicalised: {existing:?}");
        let absolute = std::env::temp_dir();
        if absolute.is_absolute() {
            assert!(credential_base(absolute).is_absolute());
        }
    }

    /// A hard kill skips the guard, so the next clone sweeps the leftover credential folder. Only that exact shape,
    /// old enough, a real directory: a fresh folder, another prefix, a non-hex name, a file and a symlink all stay.
    #[cfg(unix)]
    #[test]
    fn a_hard_kill_leftover_credential_folder_is_swept_and_nothing_else_is() {
        let base = std::env::temp_dir().join(format!("llmide-sweep-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let stale = format!("{CREDENTIAL_FOLDER_PREFIX}{}", "ab".repeat(16));
        std::fs::create_dir(base.join(&stale)).unwrap();
        std::fs::write(base.join(&stale).join("credential.gitconfig"), b"token").unwrap();
        // 31 hex digits: one short of the name PrivateDir makes, so it is not ours.
        let short = format!("{CREDENTIAL_FOLDER_PREFIX}{}a", "cd".repeat(15));
        std::fs::create_dir(base.join(&short)).unwrap();
        std::fs::create_dir(base.join("llmide-clone-other-x")).unwrap();
        std::fs::create_dir(base.join(format!("{CREDENTIAL_FOLDER_PREFIX}NOT-HEX-NAME-NOT-HEX-NAME-XX"))).unwrap();
        std::fs::write(base.join(format!("{CREDENTIAL_FOLDER_PREFIX}{}", "ef".repeat(16))), b"file").unwrap();
        let victim = base.join("victim-dir");
        std::fs::create_dir(&victim).unwrap();
        std::fs::write(victim.join("keep.txt"), b"keep").unwrap();
        let planted = base.join(format!("{CREDENTIAL_FOLDER_PREFIX}{}", "12".repeat(16)));
        std::os::unix::fs::symlink(&victim, &planted).unwrap();

        // Right after creation nothing is old enough to sweep.
        sweep_stale_credentials(&base, SystemTime::now());
        assert!(base.join(&stale).exists(), "a fresh folder is left for the live clone that owns it");

        // Inside the clone cap a live clone may still be using it.
        sweep_stale_credentials(&base, SystemTime::now() + CLONE_CAP);
        assert!(base.join(&stale).exists(), "a clone still inside its time cap keeps its credential");

        // Two hours later the folder is stale; the lookalikes and the symlink are still left alone.
        sweep_stale_credentials(&base, SystemTime::now() + Duration::from_secs(2 * 3600));
        assert!(!base.join(&stale).exists(), "the stale credential folder is removed");
        assert!(base.join(&short).is_dir(), "a name of the wrong length is kept");
        assert!(base.join("llmide-clone-other-x").is_dir(), "another prefix is never touched");
        assert!(base.join(format!("{CREDENTIAL_FOLDER_PREFIX}NOT-HEX-NAME-NOT-HEX-NAME-XX")).is_dir(), "a non-hex name is kept");
        assert!(base.join(format!("{CREDENTIAL_FOLDER_PREFIX}{}", "ef".repeat(16))).is_file(), "a plain file is kept");
        assert!(planted.symlink_metadata().unwrap().file_type().is_symlink(), "a symlink is never removed");
        assert_eq!(std::fs::read(victim.join("keep.txt")).unwrap(), b"keep", "a symlink's target is never followed");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn auth_headers_are_provider_specific_and_never_in_argv() {
        let (k, v) = auth_config("github", Some("tok"));
        assert_eq!(k, "http.https://github.com.extraHeader");
        assert_eq!(v, "Authorization: Basic eC1hY2Nlc3MtdG9rZW46dG9r");
        let (k2, v2) = auth_config("gitlab", Some("glpat"));
        assert_eq!(k2, "http.https://gitlab.com.extraHeader");
        assert_eq!(v2, format!("Authorization: Basic {}", base64(b"oauth2:glpat")));
        assert_eq!(base64(b"oauth2:glpat"), "b2F1dGgyOmdscGF0");
        assert_eq!(auth_config("github", None), (String::new(), String::new()));
        assert_eq!(base64(b"x-access-token:tok"), "eC1hY2Nlc3MtdG9rZW46dG9r");
    }
}

#[cfg(test)]
mod request_wire_tests {
    use super::*;

    fn request(token: Option<&str>, grant: Option<&str>, folder: Option<&str>) -> CloneRequest {
        CloneRequest {
            provider: "github".into(),
            url: "o/r".into(),
            token: token.map(|t| Token(t.into())),
            folder: folder.map(Into::into),
            grant: grant.map(|g| Token(g.into())),
        }
    }

    #[test]
    fn the_request_bytes_match_the_historic_wire() {
        let wire = |req: &CloneRequest| req.to_wire().to_string();
        assert_eq!(wire(&request(None, None, None)), r#"{"folder":null,"provider":"github","url":"o/r"}"#);
        assert_eq!(wire(&request(Some("ghp_x"), None, Some("sub"))), r#"{"folder":"sub","provider":"github","token":"ghp_x","url":"o/r"}"#);
        assert_eq!(wire(&request(None, Some("ab12"), None)), r#"{"folder":null,"grant":"ab12","provider":"github","url":"o/r"}"#);
    }

    #[test]
    fn a_usable_typed_token_beats_the_grant_and_a_blank_one_does_not() {
        assert!(matches!(request(Some("ghp_x"), Some("ab12"), None).credential(), Credential::Token(_)));
        assert!(matches!(request(Some("   "), Some("ab12"), None).credential(), Credential::Grant(_)));
        assert!(matches!(request(Some("   "), None, None).credential(), Credential::Anonymous));
        let both = request(Some("ghp_x"), Some("ab12"), None).to_wire().to_string();
        assert!(!both.contains("grant"), "the helper never sees both: {both}");
    }

    #[test]
    fn providers_map_to_their_http_username() {
        assert_eq!(provider_username("github"), Some("x-access-token"));
        assert_eq!(provider_username("gitlab"), Some("oauth2"));
        assert_eq!(provider_username("bitbucket"), None);
    }
}
