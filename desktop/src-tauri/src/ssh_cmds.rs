//! Tauri commands for SSH server mode. Each one moves its arguments into a blocking task and returns what
//! `ssh_service` returns; this module adds no decisions of its own.
//!
//! The production [`Deps`] also live here. Their only outside input to `ssh` and `ssh-keyscan` is the validated
//! endpoint, passed as separate argv items. Nothing from the webview becomes part of a shell command.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use crate::confirm::{herr, DialogGuard};
use crate::core_host::{self, CoreHost, SshConnector};
use crate::fs_ops::FsError;
use crate::fsutil;
use crate::host_approval;
use crate::prefs::{self, RemoteServerPrefs, SshRecentServer};
use crate::secrets::{self, SecretBackend};
use crate::ssh_key_install::{self, KEYGEN_FAILED, KEYGEN_MESSAGE};
use crate::ssh_service::{self, Deps, SshServerStatus, SshServerTarget, SshServerTest};
use crate::ssh_saved_password;
use crate::ssh_session;
use crate::ssh_transport::{SshEndpoint, SystemSshExec};

/// The native dialog that asks before a new host key is pinned. The text is fixed; only the key facts vary.
const ASK_TITLE: &str = "Trust this SSH host key?";
const ASK_ACCEPT: &str = "Trust host key";
const UNINSTALL_TITLE: &str = "Uninstall the LLM-IDE server?";
const UNINSTALL_ACCEPT: &str = "Uninstall";

/// Shared by every SSH trust and uninstall dialog (here and in `remote.rs`), so a page cannot reopen one after a Cancel.
pub(crate) static SSH_DIALOG: DialogGuard = DialogGuard::new(1_000, 6);
/// The `/health` nonce check on the forwarded port, matching the local core's probe budget.
const HEALTH_TIMEOUT: Duration = Duration::from_millis(800);
const SESSION_FILE: &str = "ssh-session.json";
/// The folder under the desktop data dir that holds the keys this app creates.
const SSH_KEY_DIR: &str = "ssh";
pub(crate) const VERSION: &str = env!("CARGO_PKG_VERSION");

/// The password flags the dialog sends instead of a stored password: the webview never receives one back.
/// `use_saved_password` reads the stored password on the host; `remember_password` is the checkbox (absent for a key
/// login or an older UI, which leaves the keychain alone).
#[derive(Clone, Copy, Default)]
struct PasswordFlags {
    use_saved: bool,
    remember: Option<bool>,
}

fn password_request<'a>(target: &'a SshServerTarget, typed: Option<&'a str>, flags: PasswordFlags) -> ssh_saved_password::Request<'a> {
    let password_login = target.auth == prefs::SshAuthKind::Password;
    ssh_saved_password::Request {
        host: &target.host,
        port: target.port,
        user: &target.user,
        typed,
        use_saved: password_login && flags.use_saved,
        remember: if password_login { flags.remember } else { None },
    }
}

/// Whether this call asks for the stored password (nothing typed, and the flag is set).
fn wants_saved_password(target: &SshServerTarget, typed: Option<&str>, flags: PasswordFlags) -> bool {
    let typed = typed.filter(|p| !p.is_empty());
    typed.is_none() && password_request(target, None, flags).use_saved
}

/// Opens the secret store on demand, so a call that needs no Keychain access never opens it.
type BackendFactory<'a> = &'a dyn Fn() -> Result<Box<dyn SecretBackend>, FsError>;

fn os_backend() -> Result<Box<dyn SecretBackend>, FsError> {
    secrets::default_backend().map_err(|_| herr("keychain_unavailable", "The Keychain is not available."))
}

/// Reads the stored password. The keychain is not touched unless the recent list says a password is stored there; a
/// login with none stored (never saved, or cleared when its host key was replaced) must be typed.
fn read_saved_password(target: &SshServerTarget, open_backend: BackendFactory<'_>) -> Result<Option<String>, FsError> {
    if !prefs::ssh_password_saved(&target.host, target.port, &target.user) {
        return Err(herr("SSH_PASSWORD_REQUIRED", "Enter the password for this server."));
    }
    let backend = open_backend()?;
    ssh_saved_password::resolve(backend.as_ref(), &password_request(target, None, PasswordFlags { use_saved: true, remember: None }))
}

/// The password to connect with: typed, or read from the keychain on request. A stored password is read only after
/// the server offered the pinned host key, so an untrusted server cannot cause a keychain access (or get the password).
fn resolve_password(
    deps: &Deps,
    target: &SshServerTarget,
    typed: Option<&str>,
    flags: PasswordFlags,
    open_backend: BackendFactory<'_>,
) -> Result<Option<String>, FsError> {
    let typed = typed.filter(|p| !p.is_empty());
    if !wants_saved_password(target, typed, flags) {
        return Ok(typed.map(str::to_string));
    }
    if !prefs::ssh_password_saved(&target.host, target.port, &target.user) {
        return Err(herr("SSH_PASSWORD_REQUIRED", "Enter the password for this server."));
    }
    ssh_service::require_pinned_key_offered(deps, target)?;
    read_saved_password(target, open_backend)
}

/// After a login that worked: stores the typed password (checkbox on) or removes the stored one (checkbox off), and
/// keeps the recent list's flag in step. Never reads or returns a password. Only Connect calls it: a Test never
/// changes the keychain, so an unticked box does not delete the password before Connect has used it.
fn apply_remember(target: &SshServerTarget, typed: Option<&str>, flags: PasswordFlags, open_backend: BackendFactory<'_>) -> Result<(), FsError> {
    let req = password_request(target, typed, flags);
    let flagged = prefs::ssh_password_saved(&target.host, target.port, &target.user);
    // No keychain access at all unless something is to be written or removed.
    let needs_keychain = matches!(req.remember, Some(true)) && req.typed.is_some_and(|p| !p.is_empty()) || matches!(req.remember, Some(false)) && flagged;
    if !needs_keychain {
        return Ok(());
    }
    let backend = open_backend()?;
    let set_flag = |saved: bool| prefs::set_ssh_password_saved(&target.host, target.port, &target.user, saved);
    ssh_saved_password::apply_remember_flagged(backend.as_ref(), &req, flagged, &set_flag)
}

/// The sentence shown with a good connect when the Keychain choice could not be applied. The connect itself stands.
const KEYCHAIN_WARNING: &str = "Connected, but the password could not be saved in Keychain.";

/// The non-fatal outcome of [`apply_remember`] after a connect that worked.
fn remember_warning(outcome: Result<(), FsError>) -> Option<String> {
    outcome.err().map(|_| KEYCHAIN_WARNING.to_string())
}

/// A good connect, with a warning when the Keychain choice failed (`warning` is absent when all went well).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConnectResult {
    #[serde(flatten)]
    status: SshServerStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
}

/// The test: the key is checked first and the stored password is read only for a trusted server. It never writes or
/// removes the tested login's password or flag, but adding the login to the recent list can evict an older login, and
/// that login's Keychain password is forgotten with it (`remember_login`).
fn run_test(deps: &Deps, target: &SshServerTarget, typed: Option<&str>, flags: PasswordFlags) -> Result<SshServerTest, FsError> {
    let typed = typed.filter(|p| !p.is_empty());
    if wants_saved_password(target, typed, flags) {
        return ssh_service::test_lazy(deps, target, &|| read_saved_password(target, &os_backend));
    }
    ssh_service::test(deps, target, typed)
}

/// Connect as one unit under the operation lock: password lookup, connect, then the Keychain choice. A host-key Trust
/// (`ssh_service::confirm`) takes the same lock, so it cannot land between the pin check and the connect, nor between
/// the connect and the flag write; either would send a saved password to the server behind a newly trusted key.
fn run_connect(
    deps: &Deps,
    host: &CoreHost,
    target: &SshServerTarget,
    password: Option<&str>,
    flags: PasswordFlags,
    take_over: bool,
    open_backend: BackendFactory<'_>,
) -> Result<SshConnectResult, FsError> {
    let _operation = ssh_service::operation_bounded()?;
    let resolved = resolve_password(deps, target, password, flags, open_backend)?;
    let status = ssh_service::connect_with_options_locked(deps, host, target, resolved.as_deref(), take_over)?;
    // The link is attached: a keychain that refuses now must not turn this good connect into a failure.
    let warning = remember_warning(apply_remember(target, password, flags, open_backend));
    Ok(SshConnectResult { status, warning })
}

#[tauri::command]
pub async fn remote_ssh_server_test(
    target: SshServerTarget,
    password: Option<String>,
    use_saved_password: Option<bool>,
    remember_password: Option<bool>,
) -> Result<SshServerTest, FsError> {
    let flags = PasswordFlags { use_saved: use_saved_password.unwrap_or(false), remember: remember_password };
    tauri::async_runtime::spawn_blocking(move || {
        let deps = production_deps()?;
        run_test(&deps, &target, password.as_deref(), flags)
    })
    .await
    .map_err(|_| herr("internal", "the SSH server test did not finish."))?
}

#[tauri::command]
pub async fn remote_ssh_server_confirm(target: SshServerTarget, host_key_type: String, fingerprint: String) -> Result<SshServerTest, FsError> {
    tauri::async_runtime::spawn_blocking(move || {
        let deps = production_deps()?;
        ssh_service::confirm(&deps, &target, &host_key_type, &fingerprint)
    })
    .await
    .map_err(|_| herr("internal", "the host-key confirmation did not finish."))?
}

/// Connects (and installs and starts the server part). `take_over` is the user's explicit "Take over" click after
/// `SSH_CORE_FOREIGN`: it stops the core running on the account first (see `ssh_service::connect_with_options`).
#[tauri::command]
pub async fn remote_ssh_server_connect(
    host: tauri::State<'_, CoreHost>,
    target: SshServerTarget,
    password: Option<String>,
    use_saved_password: Option<bool>,
    remember_password: Option<bool>,
    take_over: Option<bool>,
) -> Result<SshConnectResult, FsError> {
    let host = host.inner().clone();
    let flags = PasswordFlags { use_saved: use_saved_password.unwrap_or(false), remember: remember_password };
    tauri::async_runtime::spawn_blocking(move || {
        let deps = production_deps()?;
        run_connect(&deps, &host, &target, password.as_deref(), flags, take_over.unwrap_or(false), &os_backend)
    })
    .await
    .map_err(|_| herr("internal", "the SSH server connect did not finish."))?
}

/// Makes the saved server the one the app serves at its next start. The UI restarts the app after this call. Cancel
/// never calls it, so the next start stays local.
#[tauri::command]
pub async fn remote_ssh_switch_mode() -> Result<(), FsError> {
    tauri::async_runtime::spawn_blocking(ssh_service::switch_mode)
        .await
        .map_err(|_| herr("internal", "the switch to the SSH server did not finish."))?
}

#[tauri::command]
pub async fn remote_ssh_server_disconnect(host: tauri::State<'_, CoreHost>) -> Result<SshServerStatus, FsError> {
    let host = host.inner().clone();
    tauri::async_runtime::spawn_blocking(move || ssh_service::disconnect(&host))
        .await
        .map_err(|_| herr("internal", "the SSH server disconnect did not finish."))
}

#[tauri::command]
pub async fn remote_ssh_server_status(host: tauri::State<'_, CoreHost>) -> Result<SshServerStatus, FsError> {
    let host = host.inner().clone();
    tauri::async_runtime::spawn_blocking(move || ssh_service::status(&host))
        .await
        .map_err(|_| herr("internal", "the SSH server status did not finish."))
}

/// Stops the saved server's core. `target` must be the saved server; `force` stops a core another desktop started.
#[tauri::command]
pub async fn remote_ssh_server_stop(
    host: tauri::State<'_, CoreHost>,
    target: SshServerTarget,
    password: Option<String>,
    force: Option<bool>,
) -> Result<SshServerStatus, FsError> {
    let host = host.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let deps = production_deps()?;
        ssh_service::stop_server(&deps, &host, &target, password.as_deref(), force.unwrap_or(false))
    })
    .await
    .map_err(|_| herr("internal", "the SSH server stop did not finish."))?
}

#[tauri::command]
pub async fn remote_ssh_server_install_key(host: tauri::State<'_, CoreHost>, password: String) -> Result<SshServerStatus, FsError> {
    let host = host.inner().clone();
    // The password moves into the blocking task and is dropped when the task ends.
    tauri::async_runtime::spawn_blocking(move || {
        let deps = production_deps()?;
        let key_dir = key_dir()?;
        ssh_key_install::install_key(&deps, &host, &key_dir, &password)
    })
    .await
    .map_err(|_| herr("internal", "the SSH key install did not finish."))?
}

/// The servers SSH mode connected to, most recent first. Holds no password and no secret.
#[tauri::command]
pub fn remote_ssh_server_recent() -> Vec<SshRecentServer> {
    prefs::stored().remote_server.ssh_recent_servers
}

/// Removes a saved server from the recent list, with its folders and, when nothing else needs it, its host key.
#[tauri::command]
pub async fn remote_ssh_server_forget(host: String, port: u16, user: String) -> Result<(), FsError> {
    tauri::async_runtime::spawn_blocking(move || forget_server(&host, port, &user))
        .await
        .map_err(|_| herr("internal", "the saved SSH server could not be removed."))?
}

/// Forget: the stored password goes first, and only when the list says one is stored (no keychain access otherwise).
/// If the keychain refuses, the entry stays, so the user can try again and no password is left behind unseen.
fn forget_server(host: &str, port: u16, user: &str) -> Result<(), FsError> {
    // One lock for the Keychain delete and the list removal: a Connect that remembers a password in between would leave
    // a secret with no list entry pointing at it.
    let _operation = ssh_service::operation_bounded()?;
    if prefs::ssh_password_saved(host, port, user) {
        let backend = secrets::default_backend().map_err(|_| herr("keychain_unavailable", "The Keychain is not available."))?;
        ssh_saved_password::forget(backend.as_ref(), host, port, user)?;
        // The keychain is open anyway: the saved core login of this server goes too. A login with no saved password
        // does not open it here (no keychain access without a reason); its saved core login stays bound to the pinned
        // host key, so it is only ever read for the same server behind the same key.
        crate::login_scope::forget_server_login(backend.as_ref(), &crate::login_scope::server_key(user, host, port));
    }
    prefs::forget_ssh_server(host, port, user)
}

/// Stops the core and removes the server's releases. `force` uninstalls even when another desktop started the core.
#[tauri::command]
pub async fn remote_ssh_server_uninstall(
    host: tauri::State<'_, CoreHost>,
    password: Option<String>,
    confirm_host: String,
    force: Option<bool>,
) -> Result<SshServerStatus, FsError> {
    let host = host.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        // The server the uninstall acts on is the saved one; its account database is deleted, so the login saved
        // for it names an account that no longer exists.
        let saved = prefs::stored().remote_server;
        // Asked before production_deps and the service, so a declined or refused uninstall touches nothing.
        confirm_uninstall(&saved.host, |shown| {
            crate::confirm::ask(UNINSTALL_TITLE, &uninstall_dialog_text(shown), UNINSTALL_ACCEPT, true)
        })?;
        let deps = production_deps()?;
        let status = ssh_service::uninstall(&deps, &host, password.as_deref(), &confirm_host, force.unwrap_or(false))?;
        forget_saved_login(&saved.host, saved.port, &saved.user);
        Ok(status)
    })
    .await
    .map_err(|_| herr("internal", "the SSH server uninstall did not finish."))?
}

/// The production [`Deps`]: the system ssh, ssh-keyscan, the native dialog, the loopback health probe, the bundle
/// lookup, the secret store and the session file under the desktop data dir.
pub(crate) fn production_deps() -> Result<Deps, FsError> {
    let session_file = session_file()?;
    Ok(Deps {
        exec: Arc::new(SystemSshExec { session_file: session_file.clone() }),
        scan: Arc::new(|endpoint: &SshEndpoint| keyscan(endpoint)),
        ask: Arc::new(|shown: &str, key_type: &str, fingerprint: &str| ask_host_key(shown, key_type, fingerprint)),
        health: Arc::new(|port: u16| core_host::health_nonce(port, HEALTH_TIMEOUT)),
        bundle: Arc::new(|| bundle_in(core_host::resource_dir().as_deref(), VERSION)),
        keygen: Arc::new(|path: &Path| keygen(path)),
        version: VERSION.to_string(),
        secrets_payload: Arc::new(secrets_payload),
        forget_password: Arc::new(forget_saved_password),
        session_file,
    })
}

/// Removes one login's stored password. Best effort: called for a login that just lost its recent entry, switched to a
/// key, or got a new host key, where a keychain that refuses must not fail that action.
fn forget_saved_password(host: &str, port: u16, user: &str) {
    if let Ok(backend) = secrets::default_backend() {
        forget_password_and_login(backend.as_ref(), host, port, user);
    }
}

/// A server whose trust ended loses both secrets kept for it: the SSH password and the saved core login. The
/// login's password was meant for the server behind the old host key, so it must not reach the one behind a new key.
fn forget_password_and_login(b: &dyn secrets::SecretBackend, host: &str, port: u16, user: &str) {
    ssh_saved_password::forget_logins(b, &[(host.to_string(), port, user.to_string())]);
    crate::login_scope::forget_server_login(b, &crate::login_scope::server_key(user, host, port));
}

/// Clears the saved core login of one server (best effort, silent).
fn forget_saved_login(host: &str, port: u16, user: &str) {
    if let Ok(backend) = secrets::default_backend() {
        crate::login_scope::forget_server_login(backend.as_ref(), &crate::login_scope::server_key(user, host, port));
    }
}

/// The connector the core host calls at startup in SSH mode with key auth. It opens the saved link; attaching
/// and the "Start failed" state stay with the core host.
pub(crate) fn startup_connector() -> SshConnector {
    Arc::new(|saved: &RemoteServerPrefs| {
        let deps = production_deps()?;
        ssh_service::open_saved_link(&deps, &target_from_prefs(saved))
    })
}

/// The saved preferences as the service's target. Every field is copied as stored; the service validates it.
pub(crate) fn target_from_prefs(saved: &RemoteServerPrefs) -> SshServerTarget {
    SshServerTarget {
        host: saved.host.clone(),
        port: saved.port,
        user: saved.user.clone(),
        key_path: saved.key_path.clone(),
        auth: saved.ssh_auth,
    }
}

/// Scans the endpoint's host keys under a deadline. A silent host that never answers ends in an error rather than
/// a hung connect; the service picks the key from the scan text.
fn keyscan(endpoint: &SshEndpoint) -> Result<String, FsError> {
    let output = crate::host_keys::keyscan(&endpoint.host, endpoint.port, None).map_err(|e| {
        if e.kind() == std::io::ErrorKind::TimedOut {
            herr("SSH_TIMEOUT", "ssh-keyscan did not finish in time.")
        } else {
            herr("host_key_unavailable", "Could not run ssh-keyscan.")
        }
    })?;
    Ok(output.stdout)
}

/// The argv for the local `ssh-keygen`: an ed25519 key with no passphrase, a fixed comment, and the private key
/// at `path`. The arguments are separate items and nothing is read from the webview.
pub(crate) fn keygen_args(path: &Path) -> Vec<String> {
    vec![
        "-q".to_string(),
        "-t".to_string(),
        "ed25519".to_string(),
        "-N".to_string(),
        String::new(),
        "-C".to_string(),
        "llmide-desktop".to_string(),
        "-f".to_string(),
        path.to_string_lossy().into_owned(),
    ]
}

/// Creates the key pair with the system `ssh-keygen` and returns its public line. Output is discarded, so
/// nothing from the tool reaches an error or a log.
fn keygen(path: &Path) -> Result<String, FsError> {
    let status = Command::new("ssh-keygen")
        .args(keygen_args(path))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    match status {
        Ok(done) if done.success() => {}
        _ => return Err(herr(KEYGEN_FAILED, KEYGEN_MESSAGE)),
    }
    let line = std::fs::read_to_string(ssh_key_install::public_key_path(path))
        .map_err(|_| herr(KEYGEN_FAILED, KEYGEN_MESSAGE))?;
    Ok(line.trim().to_string())
}

/// The folder for the keys this app creates: `ssh` under the desktop data dir, private to the user.
fn key_dir() -> Result<PathBuf, FsError> {
    fsutil::desktop_data_dir()
        .and_then(|d| fsutil::private_dir(&d))
        .map(|d| d.join(SSH_KEY_DIR))
        .map_err(|_| herr("data_dir_unavailable", "This computer's app data folder is not available."))
}

/// The dialog body. It names the key and the endpoint the user is trusting, and says what happens to any other key.
pub(crate) fn host_key_dialog_text(shown: &str, key_type: &str, fingerprint: &str) -> String {
    format!("Trust {key_type} key {fingerprint} for {shown}? LLM-IDE will refuse any other key for this server.")
}

fn ask_host_key(shown: &str, key_type: &str, fingerprint: &str) -> bool {
    // A refused slot counts as not trusted, so a page cannot keep reopening the dialog after a Cancel.
    SSH_DIALOG
        .run(|| Ok(crate::confirm::ask(ASK_TITLE, &host_key_dialog_text(shown, key_type, fingerprint), ASK_ACCEPT, true)))
        .unwrap_or(false)
}

/// The uninstall dialog text. It names the saved server, the one the uninstall stops.
fn uninstall_dialog_text(host: &str) -> String {
    format!(
        "Uninstall the LLM-IDE server part on {host}? The server core stops and its installed releases are removed. Your data on the server is kept."
    )
}

/// Asks before an uninstall stops anything. A refused guard slot and a Cancel both mean declined, and nothing runs.
fn confirm_uninstall(saved_host: &str, ask: impl FnOnce(&str) -> bool) -> Result<(), FsError> {
    let accepted = SSH_DIALOG.run(|| Ok(ask(saved_host))).unwrap_or(false);
    if accepted {
        Ok(())
    } else {
        Err(herr("declined", "The SSH server was not uninstalled."))
    }
}

/// The Linux server bundle: the compat build first (older servers), then the plain one, both from the app's
/// resource dir. Without either, the same lookup a build without resources uses.
pub(crate) fn bundle_in(resources: Option<&Path>, version: &str) -> Option<PathBuf> {
    if let Some(res) = resources {
        let names = [
            format!("llmide-core-{version}-linux-x64-compat.tar.gz"),
            format!("llmide-core-{version}-linux-x64.tar.gz"),
        ];
        for name in names {
            let candidate = res.join("hub").join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    ssh_session::bundle_for(version).map(PathBuf::from)
}

/// The same two secrets a local core gets plus the stable SSH approval key, in the stdin payload the core reads. The error text is
/// fixed: the store's own messages can name keychain internals, so they are dropped here.
fn secrets_payload() -> Result<String, FsError> {
    let unavailable = || herr("secrets_unavailable", "This computer's secret store is not available.");
    let backend = secrets::default_backend().map_err(|_| unavailable())?;
    let stored = secrets::load_or_create(backend.as_ref()).map_err(|_| unavailable())?;
    // The stable SSH key, not this launch's key: the server core outlives the app (see host_approval::ssh_key).
    let approval = host_approval::ssh_key_hex(&stored.vault_key);
    Ok(core_host::secrets_stdin_payload(&stored.jwt_secret, &stored.vault_key, &approval))
}

fn session_file() -> Result<PathBuf, FsError> {
    let dir = fsutil::desktop_data_dir()
        .and_then(|d| fsutil::private_dir(&d))
        .map_err(|_| herr("data_dir_unavailable", "This computer's app data folder is not available."))?;
    Ok(dir.join(SESSION_FILE))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::prefs::{RemoteServerPrefs, SshAuthKind};
    use crate::ssh_session::bundle_for;
    use std::path::{Path, PathBuf};

    const VERSION: &str = "9.8.7";

    #[test]
    fn a_declined_uninstall_is_refused_and_names_the_saved_server() {
        let asked = std::cell::Cell::new(false);
        let err = confirm_uninstall("example.com", |shown| {
            asked.set(shown == "example.com");
            false
        })
        .unwrap_err();
        assert_eq!(err.code, "declined");
        assert!(asked.get(), "the dialog names the saved server");
    }

    #[test]
    fn a_changed_host_key_forgets_the_saved_login() {
        let b = secrets::MemoryBackend::default();
        ssh_saved_password::save(&b, "Example.com", 22, "alice", "ssh-pw").unwrap();
        b.set("ssh-login:alice@example.com:22", "{\"v\":1}").unwrap();
        b.set("ssh-login:alice@other.example.com:22", "{\"v\":1}").unwrap();
        b.set("local-login", "{\"v\":1}").unwrap();
        // The dependency the service calls when a pin changes or is evicted, or a login leaves the recent list.
        forget_password_and_login(&b, "Example.com", 22, "alice");
        assert_eq!(ssh_saved_password::load(&b, "example.com", 22, "alice").unwrap(), None);
        assert_eq!(b.get("ssh-login:alice@example.com:22").unwrap().as_deref(), Some(""), "that server's login is cleared");
        assert_eq!(b.get("ssh-login:alice@other.example.com:22").unwrap().as_deref(), Some("{\"v\":1}"), "another server's is kept");
        assert_eq!(b.get("local-login").unwrap().as_deref(), Some("{\"v\":1}"), "the local slot is kept");
    }

    /// A scratch folder with a `hub/` subfolder, removed on drop.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!("llmide-ssh-cmds-{label}-{nanos}"));
            std::fs::create_dir_all(dir.join("hub")).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn touch(path: &Path) {
        std::fs::write(path, b"tarball").unwrap();
    }

    #[test]
    fn ask_text_names_host_type_and_fingerprint() {
        let text = host_key_dialog_text("example.com:2222", "ssh-ed25519", "SHA256:abc123");
        assert_eq!(
            text,
            "Trust ssh-ed25519 key SHA256:abc123 for example.com:2222? LLM-IDE will refuse any other key for this server."
        );
    }

    #[test]
    fn connector_target_comes_from_saved_prefs() {
        let saved = RemoteServerPrefs {
            host: "example.com".into(),
            port: 2222,
            user: "alice".into(),
            key_path: "/home/alice/.ssh/id_ed25519".into(),
            ssh_auth: SshAuthKind::Password,
            ..RemoteServerPrefs::default()
        };
        let target = target_from_prefs(&saved);
        assert_eq!(
            (target.host.as_str(), target.port, target.user.as_str(), target.key_path.as_str(), target.auth),
            ("example.com", 2222, "alice", "/home/alice/.ssh/id_ed25519", SshAuthKind::Password)
        );
    }

    #[test]
    fn bundle_prefers_the_compat_name_in_resources() {
        // Takes the shared env lock: a concurrent LLMIDE_HUB_BUNDLE override would make bundle_for return a file here.
        let _serial = crate::ssh_session::tests::BUNDLE_ENV_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let res = TempDir::new("bundle");
        let compat = res.0.join("hub").join(format!("llmide-core-{VERSION}-linux-x64-compat.tar.gz"));
        let plain = res.0.join("hub").join(format!("llmide-core-{VERSION}-linux-x64.tar.gz"));
        touch(&compat);
        touch(&plain);
        assert_eq!(bundle_in(Some(&res.0), VERSION), Some(compat.clone()));
        std::fs::remove_file(&compat).unwrap();
        assert_eq!(bundle_in(Some(&res.0), VERSION), Some(plain.clone()));
        std::fs::remove_file(&plain).unwrap();
        assert_eq!(bundle_in(Some(&res.0), VERSION), bundle_for(VERSION).map(PathBuf::from));
    }

    #[test]
    fn keygen_argv_is_fixed() {
        let path = Path::new("/home/alice/.llmide/ssh/id_llmide_example.com_22");
        assert_eq!(
            keygen_args(path),
            vec![
                "-q",
                "-t",
                "ed25519",
                "-N",
                "",
                "-C",
                "llmide-desktop",
                "-f",
                "/home/alice/.llmide/ssh/id_llmide_example.com_22",
            ]
        );
    }

    #[test]
    fn a_keychain_failure_after_a_good_connect_is_only_a_warning() {
        assert_eq!(remember_warning(Ok(())), None);
        let warning = remember_warning(Err(herr("keychain_unavailable", "The Keychain is not available."))).unwrap();
        assert_eq!(warning, "Connected, but the password could not be saved in Keychain.");
        let status = SshServerStatus {
            link: "connected".into(), host: "h".into(), port: 22, user: "u".into(), local_url: String::new(), version: String::new(),
            claude: String::new(), error: None, bundle_available: true,
        };
        let json = serde_json::to_value(SshConnectResult { status: status.clone(), warning: Some(warning) }).unwrap();
        assert_eq!(json["link"], "connected", "the status fields stay at the top level");
        assert_eq!(json["warning"], "Connected, but the password could not be saved in Keychain.");
        let clean = serde_json::to_value(SshConnectResult { status, warning: None }).unwrap();
        assert!(clean.get("warning").is_none());
    }

    #[test]
    fn a_test_with_the_box_unticked_leaves_the_saved_password_flag_alone() {
        use crate::ssh_service::tests::{fake, pin_text, scan_of, Fixture, HOST};
        let fx = Fixture::new("cmds-test-keeps-flag");
        prefs::remember_ssh_server(HOST, 22, "alice", "", SshAuthKind::Password).unwrap();
        prefs::set_ssh_password_saved(HOST, 22, "alice", true).unwrap();
        let target = SshServerTarget { host: HOST.into(), port: 22, user: "alice".into(), key_path: String::new(), auth: SshAuthKind::Password };
        prefs::upsert_ssh_known_host(pin_text(22, "key-a")).unwrap();
        let deps = fx.deps(&fake(vec![crate::ssh_session::tests::probe_with_glibc("2.0.0", "2.31")]), &scan_of("key-a"), true, true);
        let flags = PasswordFlags { use_saved: false, remember: Some(false) };
        let result = run_test(&deps, &target, Some("typed"), flags).unwrap();
        assert!(result.trusted, "a trusted login: the point where Test used to apply the unticked box");
        assert!(prefs::ssh_password_saved(HOST, 22, "alice"), "only Connect applies the Keychain choice");
    }

    /// A shared in-memory store that counts how often the factory opened it.
    struct CountingStore {
        store: Arc<crate::secrets::MemoryBackend>,
        opened: std::sync::atomic::AtomicUsize,
    }

    struct SharedBackend(Arc<crate::secrets::MemoryBackend>);

    impl SecretBackend for SharedBackend {
        fn get(&self, account: &str) -> Result<Option<String>, crate::secrets::SecretError> {
            self.0.get(account)
        }
        fn set(&self, account: &str, value: &str) -> Result<(), crate::secrets::SecretError> {
            self.0.set(account, value)
        }
        fn name(&self) -> &'static str {
            "memory"
        }
    }

    impl CountingStore {
        fn new() -> Self {
            Self { store: Arc::default(), opened: std::sync::atomic::AtomicUsize::new(0) }
        }
        fn open(&self) -> Result<Box<dyn SecretBackend>, FsError> {
            self.opened.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(Box::new(SharedBackend(self.store.clone())))
        }
        fn opened(&self) -> usize {
            self.opened.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    fn password_target() -> SshServerTarget {
        use crate::ssh_service::tests::HOST;
        SshServerTarget { host: HOST.into(), port: 22, user: "alice".into(), key_path: String::new(), auth: SshAuthKind::Password }
    }

    const SAVED_FLAGS: PasswordFlags = PasswordFlags { use_saved: true, remember: None };

    #[test]
    fn use_saved_without_a_saved_flag_needs_a_typed_password_and_opens_nothing() {
        use crate::ssh_service::tests::{fake, pin_text, scan_of, Fixture, HOST};
        let fx = Fixture::new("cmds-no-flag");
        prefs::remember_ssh_server(HOST, 22, "alice", "", SshAuthKind::Password).unwrap();
        prefs::upsert_ssh_known_host(pin_text(22, "key-a")).unwrap();
        let deps = fx.deps(&fake(vec![]), &scan_of("key-a"), true, true);
        let store = CountingStore::new();
        let err = resolve_password(&deps, &password_target(), None, SAVED_FLAGS, &|| store.open()).unwrap_err();
        assert_eq!(err.code, "SSH_PASSWORD_REQUIRED");
        assert_eq!(store.opened(), 0, "no Keychain access without a saved flag");
        assert_eq!(fx.scans.load(std::sync::atomic::Ordering::SeqCst), 0, "the flag is checked before the network scan");
    }

    #[test]
    fn use_saved_against_a_different_host_key_never_opens_the_keychain() {
        use crate::ssh_service::tests::{fake, pin_text, scan_of, Fixture, HOST};
        let fx = Fixture::new("cmds-changed-key");
        prefs::remember_ssh_server(HOST, 22, "alice", "", SshAuthKind::Password).unwrap();
        prefs::set_ssh_password_saved(HOST, 22, "alice", true).unwrap();
        prefs::upsert_ssh_known_host(pin_text(22, "key-a")).unwrap();
        let deps = fx.deps(&fake(vec![]), &scan_of("key-b"), true, true);
        let store = CountingStore::new();
        let err = resolve_password(&deps, &password_target(), None, SAVED_FLAGS, &|| store.open()).unwrap_err();
        assert_eq!(err.code, "SSH_HOST_KEY_CHANGED");
        assert_eq!(store.opened(), 0, "an untrusted server causes no Keychain access");
    }

    #[test]
    fn use_saved_with_the_pinned_key_offered_reads_the_saved_password_last() {
        use crate::ssh_service::tests::{fake, pin_text, scan_of, Fixture, HOST};
        let fx = Fixture::new("cmds-pinned-key");
        prefs::remember_ssh_server(HOST, 22, "alice", "", SshAuthKind::Password).unwrap();
        prefs::set_ssh_password_saved(HOST, 22, "alice", true).unwrap();
        prefs::upsert_ssh_known_host(pin_text(22, "key-a")).unwrap();
        let deps = fx.deps(&fake(vec![]), &scan_of("key-a"), true, true);
        let store = CountingStore::new();
        ssh_saved_password::save(&SharedBackend(store.store.clone()), HOST, 22, "alice", "saved-pw").unwrap();
        let resolved = resolve_password(&deps, &password_target(), None, SAVED_FLAGS, &|| store.open()).unwrap();
        assert_eq!(resolved.as_deref(), Some("saved-pw"));
        assert_eq!((fx.scans.load(std::sync::atomic::Ordering::SeqCst), store.opened()), (1, 1));
    }

    #[test]
    fn a_connect_waits_for_the_operation_lock() {
        use crate::ssh_service::tests::{fake, pin_text, scan_of, Fixture, HOST};
        let fx = Fixture::new("cmds-connect-serialized");
        prefs::remember_ssh_server(HOST, 22, "alice", "", SshAuthKind::Password).unwrap();
        prefs::upsert_ssh_known_host(pin_text(22, "key-a")).unwrap();
        let deps = fx.deps(&fake(vec![]), &scan_of("key-a"), true, true);
        let host = fx.host.clone();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let held = ssh_service::operation();
        let worker = std::thread::spawn(move || {
            let store = CountingStore::new();
            let outcome = run_connect(&deps, &host, &password_target(), Some("typed"), PasswordFlags::default(), false, &|| store.open());
            let _ = done_tx.send(outcome.is_ok());
        });
        let waited = done_rx.recv_timeout(Duration::from_millis(100)).is_err();
        drop(held);
        // The fake server answers nothing, so the connect itself fails; only that it ran after the release matters.
        let finished = done_rx.recv_timeout(Duration::from_secs(10)).is_ok();
        // Joined before any assert, so a failure cannot leave the worker writing prefs after the Fixture is gone.
        worker.join().unwrap();
        assert!(waited, "the connect must wait for the lock");
        assert!(finished, "the connect runs once the lock is free");
    }

    #[test]
    fn a_forget_waits_for_the_operation_lock() {
        use crate::ssh_service::tests::{Fixture, HOST};
        let _fx = Fixture::new("cmds-forget-serialized");
        prefs::remember_ssh_server(HOST, 22, "alice", "", SshAuthKind::Password).unwrap();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let held = ssh_service::operation();
        let worker = std::thread::spawn(move || {
            let outcome = forget_server(HOST, 22, "alice");
            let _ = done_tx.send(outcome.is_ok());
        });
        let waited = done_rx.recv_timeout(Duration::from_millis(100)).is_err();
        let still_listed = prefs::stored().remote_server.ssh_recent_servers.iter().any(|s| s.user == "alice");
        drop(held);
        let finished = done_rx.recv_timeout(Duration::from_secs(10)).unwrap_or(false);
        worker.join().unwrap();
        assert!(waited, "the forget must wait for the lock");
        assert!(still_listed, "nothing is removed while the lock is held");
        assert!(finished, "the forget finishes once the lock is free");
        assert!(!prefs::stored().remote_server.ssh_recent_servers.iter().any(|s| s.user == "alice"));
    }

    const COMMANDS: [&str; 11] = [
        "remote_ssh_server_test",
        "remote_ssh_server_confirm",
        "remote_ssh_server_connect",
        "remote_ssh_switch_mode",
        "remote_ssh_server_disconnect",
        "remote_ssh_server_status",
        "remote_ssh_server_stop",
        "remote_ssh_server_uninstall",
        "remote_ssh_server_install_key",
        "remote_ssh_server_recent",
        "remote_ssh_server_forget",
    ];

    #[test]
    fn every_command_is_registered() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let build = std::fs::read_to_string(root.join("build.rs")).unwrap();
        let grants = std::fs::read_to_string(root.join("capabilities").join("default.json")).unwrap();
        let lib = std::fs::read_to_string(root.join("src").join("lib.rs")).unwrap();
        for name in COMMANDS {
            assert!(build.contains(&format!("\"{name}\"")), "build.rs COMMANDS misses {name}");
            let grant = format!("\"allow-{}\"", name.replace('_', "-"));
            assert!(grants.contains(&grant), "default.json misses {grant}");
            assert!(lib.contains(&format!("ssh_cmds::{name},")), "lib.rs handler list misses {name}");
        }
    }
}
