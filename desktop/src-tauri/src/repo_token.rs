//! Save once, reuse everywhere: the GitHub/GitLab token from Settings → Repositories is also kept in this Mac's
//! keychain (`repo_token_remember`), and `repo_token_restore` puts it into the vault of whichever core the app is
//! connected to (the local core or the SSH server core) when that core has none. An SSH server core has its own
//! vault, so without this a token saved in local mode never reached it.
//!
//! The token never comes back to the webview and never reaches a log, argv/env or an error text. It is sent only to
//! the core the login gate verified right now (`local_login::owner_session_at`), with redirects refused. A token the
//! core already has is never overwritten.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::confirm::herr;
use crate::core_host::CoreHost;
use crate::fs_ops::FsError;
use crate::secrets::SecretBackend;

const ACCOUNT_PREFIX: &str = "repo-token:";
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
// GitHub/GitLab tokens are well under this; the cap keeps a pasted blob out of the keychain.
const MAX_TOKEN_LEN: usize = 500;

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Remembered {
    token: String,
    base_url: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    /// True only when the token was written into the core's vault just now.
    pub copied: bool,
}

/// One HTTP answer: status and body text.
pub(crate) type Answer = (u16, String);

fn account(provider: &str) -> Result<String, FsError> {
    match provider {
        "github" | "gitlab" => Ok(format!("{ACCOUNT_PREFIX}{provider}")),
        _ => Err(herr("bad_provider", "The provider must be GitHub or GitLab.")),
    }
}

fn keychain(e: impl std::fmt::Display) -> FsError {
    herr("keychain_unavailable", e.to_string())
}

pub(crate) fn remember_with(b: &dyn SecretBackend, provider: &str, base_url: Option<&str>, token: &str) -> Result<(), FsError> {
    let account = account(provider)?;
    let token = token.trim();
    if token.is_empty() || token.len() > MAX_TOKEN_LEN || token.chars().any(char::is_control) {
        return Err(herr("bad_token", "The token is empty, too long or has control characters."));
    }
    let base_url = base_url.map(str::trim).filter(|u| !u.is_empty() && provider == "gitlab").map(str::to_string);
    let body = serde_json::to_string(&Remembered { token: token.to_string(), base_url }).map_err(keychain)?;
    b.set(&account, &body).map_err(keychain)
}

/// An empty value reads as absent, the same convention the saved login uses.
pub(crate) fn forget_with(b: &dyn SecretBackend, provider: &str) -> Result<(), FsError> {
    b.set(&account(provider)?, "").map_err(keychain)
}

/// The remembered token; an unreadable entry reads as absent (the next save overwrites it).
pub(crate) fn read_with(b: &dyn SecretBackend, provider: &str) -> Result<Option<Remembered>, FsError> {
    let raw = b.get(&account(provider)?).map_err(keychain)?;
    Ok(raw.filter(|r| !r.is_empty()).and_then(|r| serde_json::from_str::<Remembered>(&r).ok()).filter(|r| !r.token.is_empty()))
}

/// The restore with every outside step injected: `sign_in()` returns the verified core URL and a refresh token,
/// `send(method, url, bearer, body)` one JSON request. Nothing remembered is a quiet no-op. Every error text is fixed.
pub(crate) fn restore_with(
    remembered: Option<Remembered>,
    provider: &str,
    sign_in: impl FnOnce() -> Result<(String, String), FsError>,
    mut send: impl FnMut(&str, &str, Option<&str>, Option<&Value>) -> Result<Answer, FsError>,
) -> Result<RestoreResult, FsError> {
    let key = format!("{provider}.token");
    account(provider)?;
    let Some(r) = remembered else { return Ok(RestoreResult { copied: false }) };
    let (url, refresh) = sign_in()?;
    let (status, text) = send("POST", &format!("{url}/auth/refresh"), None, Some(&json!({ "refreshToken": refresh })))?;
    let access = (status == 200)
        .then(|| serde_json::from_str::<Value>(&text).ok())
        .flatten()
        .and_then(|v| v["accessToken"].as_str().map(str::to_string))
        .ok_or_else(|| herr("bad_core_response", "The core did not issue a session."))?;
    let (status, text) = send("GET", &format!("{url}/auth/me/secrets"), Some(&access), None)?;
    let names: Vec<String> = (status == 200)
        .then(|| serde_json::from_str::<Value>(&text).ok())
        .flatten()
        .and_then(|v| v["secrets"].as_array().map(|a| a.iter().filter_map(|s| s["key"].as_str().map(str::to_string)).collect()))
        .ok_or_else(|| herr("bad_core_response", "The core's saved-token list was not understood."))?;
    if names.contains(&key) {
        return Ok(RestoreResult { copied: false });
    }
    let mut body = json!({ "key": key, "value": r.token });
    if let Some(base) = r.base_url {
        body["gitlabBaseUrl"] = json!(base);
    }
    let (status, _) = send("POST", &format!("{url}/auth/me/secrets"), Some(&access), Some(&body))?;
    if status != 200 {
        return Err(herr("restore_failed", format!("The core refused the saved token (HTTP {status}).")));
    }
    Ok(RestoreResult { copied: true })
}

/// One JSON request to the verified core, redirects refused. Errors carry no URL or body.
fn http_send(method: &str, url: &str, bearer: Option<&str>, body: Option<&Value>) -> Result<Answer, FsError> {
    let agent = ureq::AgentBuilder::new().redirects(0).timeout(HTTP_TIMEOUT).build();
    let mut req = agent.request(method, url).set("Content-Type", "application/json");
    if let Some(b) = bearer {
        req = req.set("Authorization", &format!("Bearer {b}"));
    }
    let sent = match body {
        Some(b) => req.send_string(&b.to_string()),
        None => req.call(),
    };
    match sent {
        Ok(resp) => {
            let status = resp.status();
            Ok((status, resp.into_string().unwrap_or_default()))
        }
        Err(ureq::Error::Status(code, resp)) => Ok((code, resp.into_string().unwrap_or_default())),
        Err(ureq::Error::Transport(_)) => Err(herr("unreachable", "The core did not answer.")),
    }
}

/// Keychain and HTTP calls block, so they run off the command thread.
async fn blocking<T: Send + 'static>(f: impl FnOnce(&dyn SecretBackend) -> Result<T, FsError> + Send + 'static) -> Result<T, FsError> {
    tauri::async_runtime::spawn_blocking(move || {
        let b = crate::secrets::default_backend().map_err(keychain)?;
        f(b.as_ref())
    })
    .await
    .map_err(|e| herr("io", format!("token task failed: {e}")))?
}

#[tauri::command]
pub async fn repo_token_remember(provider: String, base_url: Option<String>, token: String) -> Result<(), FsError> {
    blocking(move |b| remember_with(b, &provider, base_url.as_deref(), &token)).await
}

#[tauri::command]
pub async fn repo_token_forget(provider: String) -> Result<(), FsError> {
    blocking(move |b| forget_with(b, &provider)).await
}

#[tauri::command]
pub async fn repo_token_restore(host: tauri::State<'_, CoreHost>, provider: String) -> Result<RestoreResult, FsError> {
    let host = host.inner().clone();
    blocking(move |b| {
        let remembered = read_with(b, &provider)?;
        restore_with(remembered, &provider, || crate::local_login::owner_session_at(&host), http_send)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::SecretError;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::sync::Mutex;

    const TOKEN: &str = "glpat-SECRET123";

    #[derive(Default)]
    struct Mem(Mutex<HashMap<String, String>>);
    impl SecretBackend for Mem {
        fn get(&self, account: &str) -> Result<Option<String>, SecretError> {
            Ok(self.0.lock().unwrap().get(account).cloned())
        }
        fn set(&self, account: &str, value: &str) -> Result<(), SecretError> {
            self.0.lock().unwrap().insert(account.to_string(), value.to_string());
            Ok(())
        }
        fn name(&self) -> &'static str {
            "test"
        }
    }

    fn remembered(base: Option<&str>) -> Option<Remembered> {
        Some(Remembered { token: TOKEN.into(), base_url: base.map(str::to_string) })
    }
    fn signed_in() -> Result<(String, String), FsError> {
        Ok(("http://127.0.0.1:4100".into(), "refresh-1".into()))
    }
    type Sent = RefCell<Vec<(String, String, Option<String>, Option<Value>)>>;
    /// A core whose vault holds `has`, answering refresh, the list and the save; `save` is the save's status.
    fn core<'a>(sent: &'a Sent, has: &'a [&'a str], save: u16) -> impl FnMut(&str, &str, Option<&str>, Option<&Value>) -> Result<Answer, FsError> + 'a {
        move |method, url, bearer, body| {
            sent.borrow_mut().push((method.into(), url.into(), bearer.map(str::to_string), body.cloned()));
            Ok(if url.ends_with("/auth/refresh") {
                (200, r#"{"accessToken":"acc-1"}"#.into())
            } else if method == "GET" {
                let list: Vec<Value> = has.iter().map(|k| json!({ "key": k })).collect();
                (200, json!({ "secrets": list }).to_string())
            } else {
                (save, format!("echo {TOKEN}"))
            })
        }
    }

    #[test]
    fn remember_read_forget_round_trip() {
        let b = Mem::default();
        remember_with(&b, "gitlab", Some(" https://gitlab.example.com "), &format!(" {TOKEN} ")).unwrap();
        assert_eq!(read_with(&b, "gitlab").unwrap(), remembered(Some("https://gitlab.example.com")));
        remember_with(&b, "github", Some("https://ignored"), TOKEN).unwrap();
        assert_eq!(read_with(&b, "github").unwrap(), remembered(None));
        forget_with(&b, "gitlab").unwrap();
        assert_eq!(read_with(&b, "gitlab").unwrap(), None);
        assert_eq!(read_with(&b, "github").unwrap(), remembered(None), "forgetting one provider keeps the other");
    }

    #[test]
    fn remember_refuses_bad_input() {
        let b = Mem::default();
        assert_eq!(remember_with(&b, "bitbucket", None, TOKEN).unwrap_err().code, "bad_provider");
        for t in ["", "  ", "a\nb", &"x".repeat(MAX_TOKEN_LEN + 1)] {
            assert_eq!(remember_with(&b, "github", None, t).unwrap_err().code, "bad_token");
        }
        assert!(b.0.lock().unwrap().is_empty(), "nothing is stored on a refusal");
    }

    #[test]
    fn unreadable_entry_reads_as_absent() {
        let b = Mem::default();
        b.set("repo-token:github", "not json").unwrap();
        assert_eq!(read_with(&b, "github").unwrap(), None);
    }

    #[test]
    fn nothing_remembered_is_a_quiet_no_op() {
        let out = restore_with(None, "github", || panic!("sign-in"), |_, _, _, _| panic!("request")).unwrap();
        assert_eq!(out, RestoreResult { copied: false });
    }

    #[test]
    fn copies_into_a_core_without_the_token() {
        let sent = Sent::default();
        let out = restore_with(remembered(Some("https://gitlab.example.com")), "gitlab", signed_in, core(&sent, &["github.token"], 200)).unwrap();
        assert_eq!(out, RestoreResult { copied: true });
        let sent = sent.into_inner();
        assert_eq!(sent.len(), 3);
        assert_eq!(sent[0].1, "http://127.0.0.1:4100/auth/refresh");
        assert_eq!((sent[1].0.as_str(), sent[1].2.as_deref()), ("GET", Some("acc-1")));
        assert_eq!(
            sent[2],
            (
                "POST".into(),
                "http://127.0.0.1:4100/auth/me/secrets".into(),
                Some("acc-1".into()),
                Some(json!({ "key": "gitlab.token", "value": TOKEN, "gitlabBaseUrl": "https://gitlab.example.com" }))
            )
        );
    }

    #[test]
    fn never_overwrites_a_token_the_core_has() {
        let sent = Sent::default();
        let out = restore_with(remembered(None), "github", signed_in, core(&sent, &["github.token"], 200)).unwrap();
        assert_eq!(out, RestoreResult { copied: false });
        assert!(sent.borrow().iter().all(|(m, u, _, _)| !(m == "POST" && u.ends_with("/auth/me/secrets"))));
    }

    #[test]
    fn refusals_name_the_status_only() {
        let sent = Sent::default();
        let e = restore_with(remembered(None), "github", signed_in, core(&sent, &[], 400)).unwrap_err();
        assert_eq!(e.code, "restore_failed");
        assert!(e.message.contains("400") && !e.message.contains(TOKEN));
        let e = restore_with(remembered(None), "github", signed_in, |_, _, _, _| Ok((200, "{}".into()))).unwrap_err();
        assert_eq!(e.code, "bad_core_response");
        assert!(!e.message.contains(TOKEN));
    }
}
