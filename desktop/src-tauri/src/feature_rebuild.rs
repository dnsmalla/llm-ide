//! Apply & Rebuild: start a reduced build of this app from the source checkout it was built from.
//!
//! The app stays usable while the detached script builds; the script then waits for this process to exit, swaps the
//! installed `.app` (keeping one rollback slot) and reopens it. The webview supplies feature KEYS only; the source
//! root comes from the bundle's `Resources/source-root.txt`, written by `scripts/build-desktop-mac.sh` for a local
//! build and omitted (`LLMIDE_OMIT_SOURCE_ROOT=1`) for a distributed release, where this command refuses.

use std::path::PathBuf;
#[cfg(target_os = "macos")]
use std::process::{Command, Stdio};

use serde::Serialize;

const SCRIPT_REL: &str = "scripts/rebuild-desktop-features.sh";

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RebuildStarted {
    pub started: bool,
    pub message: String,
}

/// Known keys only, in the server's order, with `agent_chat` always present (same rule as the prefs profile).
pub fn normalized(features: &[String]) -> Vec<String> {
    let mut list: Vec<String> = crate::prefs::FEATURE_KEYS
        .iter()
        .filter(|k| features.iter().any(|f| f == *k))
        .map(|k| (*k).to_string())
        .collect();
    if !list.iter().any(|k| k == "agent_chat") {
        list.insert(0, "agent_chat".to_string());
    }
    list
}

/// The checkout this bundle was built from, if the marker is present and still looks like one.
pub fn source_root() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let contents = exe.parent()?.parent()?; // <app>/Contents/MacOS/<binary> -> <app>/Contents
    let text = std::fs::read_to_string(contents.join("Resources").join("source-root.txt")).ok()?;
    let root = PathBuf::from(text.trim());
    let ok = root.is_absolute() && root.join("desktop").is_dir() && root.join(SCRIPT_REL).is_file();
    ok.then_some(root)
}

/// The native dialog text for a rebuild. The script path is shown so the user sees what will run; it goes through the
/// same sanitiser as the other dialogs, so a control or bidi character in the path cannot disguise it.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn confirm_text(script: &std::path::Path, list: &[String]) -> String {
    let shown = crate::confirm::sanitize_line(&script.to_string_lossy(), 300);
    format!("This runs {shown} and then replaces and reopens the app. Features: {}.", list.join(", "))
}

/// True for an environment variable the rebuild script must not inherit: the app's secrets, API keys and tokens.
/// Build settings are checked first and always kept (`LLMIDE_BUILD_*`, `LLMIDE_REBUILD_*`, the signing identity), so a
/// name like `LLMIDE_BUILD_TOKEN` is not stripped. The child environment is trimmed rather than cleared, because the
/// build needs PATH, HOME, the toolchain and signing variables.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn is_rebuild_secret_env(name: &str) -> bool {
    const SUFFIXES: [&str; 7] = ["_TOKEN", "_SECRET", "_PASSWORD", "_KEY", "_APIKEY", "_PAT", "_CREDENTIALS"];
    const EXACT: [&str; 10] = [
        "SSH_AUTH_SOCK", "DATABASE_URL", "AWS_ACCESS_KEY_ID", "LLMIDE_SECRETS_STDIN", "LLMIDE_CORE_NONCE", "GITHUB_TOKEN",
        "GH_TOKEN", "GITLAB_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN",
    ];
    const PREFIXES: [&str; 15] = [
        "ANTHROPIC_", "OPENAI_", "GEMINI_", "GOOGLE_API", "CLAUDE_CODE_OAUTH", "AWS_SECRET", "AWS_SESSION", "DEEPSEEK_", "GLM_",
        "GROQ_", "MISTRAL_", "OPENROUTER_", "XAI_", "AZURE_", "LLMIDE_LIVE_SSH_",
    ];
    let upper = name.to_ascii_uppercase();
    if upper.starts_with("LLMIDE_BUILD_") || upper.starts_with("LLMIDE_REBUILD_") || upper == "LLMIDE_CODESIGN_IDENTITY" {
        return false;
    }
    SUFFIXES.iter().any(|s| upper.ends_with(s)) || EXACT.contains(&upper.as_str()) || PREFIXES.iter().any(|p| upper.starts_with(p))
}

/// Whether a child's `try_wait` result means it is still running. Only `Ok(None)` counts: an error is not "running",
/// so a broken child cannot block every later rebuild.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn still_running<T>(wait: &std::io::Result<Option<T>>) -> bool {
    matches!(wait, Ok(None))
}

/// The Loop refusal, shared by the first check and the re-check after the user approves.
#[cfg(target_os = "macos")]
const LOOP_BUSY: &str = "A Loop step is running; rebuild when it finishes.";

/// One rebuild confirmation at a time, and a few per minute, so a page cannot stack the dialog.
#[cfg(target_os = "macos")]
static REBUILD_CONFIRM: crate::confirm::DialogGuard = crate::confirm::DialogGuard::new(1_000, 6);
#[cfg(target_os = "macos")]
static REBUILD_DECLINES: crate::confirm::DeclinePause = crate::confirm::DeclinePause::new();

/// The rebuild this app started. Kept only so a second request can see it is still running; dropping a `Child` does not
/// kill the build, which is in its own process group.
#[cfg(target_os = "macos")]
static REBUILD_CHILD: std::sync::Mutex<Option<std::process::Child>> = std::sync::Mutex::new(None);

/// True while the stored rebuild is still running. An exited child is cleared, so the next request can start a rebuild.
#[cfg(target_os = "macos")]
fn rebuild_already_running() -> bool {
    let mut slot = REBUILD_CHILD.lock().unwrap_or_else(|p| p.into_inner());
    let running = slot.as_mut().is_some_and(|child| still_running(&child.try_wait()));
    if !running {
        *slot = None;
    }
    running
}

/// macOS only: the swap script uses `open`/`ditto`, and the desktop ships macOS first.
#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn feature_rebuild(features: Vec<String>) -> Result<RebuildStarted, String> {
    let root = source_root().ok_or_else(|| {
        "This app was not built from a source checkout, so it cannot rebuild itself. Use a distributed update instead."
            .to_string()
    })?;
    crate::loop_runner::refuse_if_stage_running().map_err(|_| LOOP_BUSY.to_string())?;
    let list = normalized(&features);
    let script = root.join(SCRIPT_REL);
    // The dialog and the spawn run together under the guard; a second request while one is open gets the busy answer.
    let guarded = tauri::async_runtime::spawn_blocking(move || REBUILD_CONFIRM.run(|| Ok(confirm_and_start(&root, &script, &list))))
        .await
        .map_err(|e| format!("task failed: {e}"))?;
    match guarded {
        Ok(result) => result,
        Err(e) if e.code == "busy" => {
            Ok(RebuildStarted { started: false, message: "A rebuild confirmation is already open.".into() })
        }
        Err(e) => Err(e.message),
    }
}

/// Blocking: one native dialog, then the spawn. Every refusal is a plain message for the user.
#[cfg(target_os = "macos")]
fn confirm_and_start(root: &std::path::Path, script: &std::path::Path, list: &[String]) -> Result<RebuildStarted, String> {
    if rebuild_already_running() {
        return Ok(RebuildStarted { started: false, message: "A rebuild is already running.".into() });
    }
    if let Err(e) = REBUILD_DECLINES.check() {
        return Err(e.message);
    }
    // The script runs with this app's environment, so the user approves it in a native dialog first. A webview cannot
    // draw this window or press its button.
    let text = confirm_text(script, list);
    let accepted = crate::confirm::ask("Rebuild and restart LLM-IDE?", &text, "Rebuild", true);
    REBUILD_DECLINES.record(accepted);
    if !accepted {
        return Ok(RebuildStarted { started: false, message: "The rebuild was cancelled.".into() });
    }
    // A Loop step can start while the dialog is open, so the check repeats after the user approves.
    crate::loop_runner::refuse_if_stage_running().map_err(|_| LOOP_BUSY.to_string())?;
    let child = spawn_rebuild(root, script, list)?;
    *REBUILD_CHILD.lock().unwrap_or_else(|p| p.into_inner()) = Some(child);
    Ok(RebuildStarted {
        started: true,
        message: format!(
            "Rebuilding with {} feature(s). This window stays usable; the app restarts on its own when the build is ready.",
            list.len()
        ),
    })
}

/// Starts the detached swap script. Credentials are removed from its environment; build settings are kept.
#[cfg(target_os = "macos")]
fn spawn_rebuild(root: &std::path::Path, script: &std::path::Path, list: &[String]) -> Result<std::process::Child, String> {
    let mut cmd = Command::new("bash");
    cmd.arg(script)
        .arg(std::process::id().to_string())
        .arg(list.join(","))
        .arg(root.to_string_lossy().into_owned())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Its own process group, so quitting this app (which stops its whole tree) does not kill the build.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    // The build reads its settings from the environment, so only the credentials are removed from it.
    for (key, _) in std::env::vars_os() {
        if key.to_str().is_some_and(is_rebuild_secret_env) {
            cmd.env_remove(&key);
        }
    }
    cmd.spawn().map_err(|e| format!("cannot start the rebuild: {e}"))
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub async fn feature_rebuild(_features: Vec<String>) -> Result<RebuildStarted, String> {
    Err("Rebuilding from inside the app is macOS-only for now.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_keys_survive_and_chat_is_forced() {
        let out = normalized(&["doc_gen".into(), "nope".into(), "file_explorer".into(), "doc_gen".into()]);
        assert_eq!(out, ["agent_chat", "file_explorer", "doc_gen"], "canonical order, chat added, unknown dropped");
        assert_eq!(normalized(&[]), ["agent_chat"], "never empty");
        assert_eq!(normalized(&["terminal".into()]), ["agent_chat", "terminal"]);
    }

    #[test]
    fn the_source_marker_must_point_at_a_real_checkout() {
        // The test process has no <app>/Contents/Resources/source-root.txt, so there is no checkout.
        assert_eq!(source_root(), None);
    }

    #[test]
    fn credentials_are_removed_from_the_rebuild_environment_and_build_settings_kept() {
        for secret in [
            "LLMIDE_JWT_SECRET", "LLMIDE_VAULT_KEY", "LLMIDE_HOST_APPROVAL_KEY", "CARGO_REGISTRY_TOKEN", "SSH_AUTH_SOCK",
            "DATABASE_URL", "OPENROUTER_API_KEY", "LLMIDE_LIVE_SSH_PASSWORD", "anthropic_api_key", "GITHUB_TOKEN", "GH_TOKEN",
            "GITLAB_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY",
            "GOOGLE_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_ACCESS_KEY_ID",
            "DEEPSEEK_API_KEY", "GLM_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "XAI_API_KEY", "AZURE_OPENAI_KEY",
            "LLMIDE_SECRETS_STDIN", "LLMIDE_CORE_NONCE", "MY_SERVICE_PAT", "SOMETHING_CREDENTIALS", "DB_PASSWORD",
        ] {
            assert!(is_rebuild_secret_env(secret), "{secret}");
        }
        for kept in [
            "PATH", "HOME", "CARGO_HOME", "CARGO_TARGET_DIR", "RUSTUP_TOOLCHAIN", "DEVELOPER_DIR", "LLMIDE_BUILD_FEATURES",
            "LLMIDE_BUILD_OUT", "LLMIDE_REBUILD_LOG_DIR", "LLMIDE_CODESIGN_IDENTITY", "LLMIDE_FEATURES",
        ] {
            assert!(!is_rebuild_secret_env(kept), "{kept}");
        }
        assert!(!is_rebuild_secret_env("LLMIDE_BUILD_TOKEN"), "a build name is kept even when it looks like a secret");
    }

    #[test]
    fn only_a_running_child_blocks_a_new_rebuild() {
        assert!(still_running::<()>(&Ok(None)), "no exit status yet: running");
        assert!(!still_running(&Ok(Some(()))), "exited: a new rebuild may start");
        assert!(!still_running::<()>(&Err(std::io::Error::other("wait failed"))), "an error is not running");
    }

    #[test]
    fn the_rebuild_dialog_names_the_script_and_the_features() {
        let text = confirm_text(std::path::Path::new("/src/llm-ide/scripts/rebuild-desktop-features.sh"), &["agent_chat".into(), "terminal".into()]);
        assert!(text.starts_with("This runs /src/llm-ide/scripts/rebuild-desktop-features.sh and then"), "{text}");
        assert!(text.ends_with("Features: agent_chat, terminal."), "{text}");
        let hidden = confirm_text(std::path::Path::new("/src/a\u{202E}b\n.sh"), &[]);
        assert!(!hidden.contains('\u{202E}') && !hidden.contains("a\u{202E}"), "bidi control removed: {hidden}");
    }
}
