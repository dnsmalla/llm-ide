//! Phone pairing on an SSH server core: the owner's three Host API calls (mint a PIN, list paired devices, revoke one),
//! sent to the server core with its redeem key.
//!
//! TRUST RULE (MUST): the redeem key is read over the verified SSH link (`local_login::verified_core_with_key`) and is
//! used only here, inside the host. It never reaches the webview, and nothing here logs the token, the key or a body.
//! The webview may name only the three routes below; every other method or path is refused before any SSH work.
//! Only SSH mode qualifies: a local core has no redeem key.

use std::io::Read;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::State;

use crate::chat_cmds::ChatService;
use crate::confirm::herr;
use crate::core_host::CoreHost;
use crate::fs_ops::FsError;
use crate::local_login::verified_core_with_key;
use crate::login_scope::{LoginScope, Verified};

/// Long enough for a busy server core to answer, short enough that a wedged core cannot hang the pairing screen.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_TOKEN: usize = 4096;
const MAX_ID: usize = 64;
const MAX_BODY: usize = 64 * 1024;

/// The core's answer, passed through for every HTTP status. The webview reads the status and the body.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HostApiAnswer {
    pub status: u16,
    pub body: String,
}

/// One request to the verified core, as the injected sender receives it.
pub(crate) struct Call<'a> {
    pub method: &'a str,
    pub url: &'a str,
    pub bearer: &'a str,
    pub key: &'a str,
    pub body: Option<&'a str>,
}

/// Only the three calls the pairing screen makes. Anything else is refused.
fn check_request(method: &str, path: &str) -> Result<(), FsError> {
    let allowed = match (method, path) {
        ("POST", "/host-api/pin") | ("GET", "/host-api/devices") => true,
        ("DELETE", p) => p.strip_prefix("/host-api/devices/").is_some_and(valid_id),
        _ => false,
    };
    if !allowed {
        return Err(herr("bad_request", "The pairing screen cannot make this request."));
    }
    Ok(())
}

/// A sane access token: printable ASCII only, so no whitespace, control characters or non-ASCII bytes reach a header.
fn check_token(token: &str) -> Result<(), FsError> {
    if token.is_empty() || token.len() > MAX_TOKEN || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(herr("bad_request", "The sign-in token is not valid."));
    }
    Ok(())
}

fn valid_id(id: &str) -> bool {
    (1..=MAX_ID).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Checks the request, then sends it to the verified SSH core with the Bearer token and the redeem key. Local scope
/// and a missing key are refused before anything is sent.
fn owner_request_with(
    verified: &Verified,
    key: Option<String>,
    method: &str,
    path: &str,
    token: &str,
    send: impl FnOnce(&Call<'_>) -> Result<(u16, String), FsError>,
) -> Result<HostApiAnswer, FsError> {
    check_request(method, path)?;
    check_token(token)?;
    if !matches!(verified.scope, LoginScope::Ssh { .. }) {
        return Err(herr("not_ssh", "Phone pairing is managed on an SSH server core only."));
    }
    let key = key.ok_or_else(|| herr("owner_session_unavailable", "The server's sign-in key could not be read."))?;
    let payload = (method == "POST").then_some("{}");
    let url = format!("{}{path}", verified.url);
    let (status, body) = send(&Call { method, url: &url, bearer: token, key: &key, body: payload })?;
    Ok(HostApiAnswer { status, body })
}

/// The real request. Redirects are refused, so the headers never follow a redirect elsewhere.
fn send_http(call: &Call<'_>) -> Result<(u16, String), FsError> {
    let agent = ureq::AgentBuilder::new().redirects(0).timeout(REQUEST_TIMEOUT).build();
    let req = agent
        .request(call.method, call.url)
        .set("Authorization", &format!("Bearer {}", call.bearer))
        .set("x-llmide-redeem-key", call.key)
        .set("Content-Type", "application/json");
    let sent = match call.body {
        Some(body) => req.send_string(body),
        None => req.call(),
    };
    match sent {
        Ok(resp) => read_capped(resp.status(), resp.into_reader()),
        Err(ureq::Error::Status(code, resp)) => read_capped(code, resp.into_reader()),
        Err(ureq::Error::Transport(_)) => Err(herr("unreachable", "The server core did not answer.")),
    }
}

/// Reads at most `MAX_BODY` bytes of UTF-8. A longer or unreadable answer is an error, never a truncated body.
fn read_capped(status: u16, reader: impl Read) -> Result<(u16, String), FsError> {
    let malformed = || herr("bad_core_response", "The server core's answer was not understood.");
    let mut buf = Vec::new();
    reader.take(MAX_BODY as u64 + 1).read_to_end(&mut buf).map_err(|_| malformed())?;
    if buf.len() > MAX_BODY {
        return Err(malformed());
    }
    let text = String::from_utf8(buf).map_err(|_| malformed())?;
    Ok((status, text))
}

/// The owner access token this host minted for an SSH server core, with that core's scope id. SSH mode never binds a
/// desktop session (the chat binding is local only), so pairing signs the owner in with the redeem key instead, as
/// `local_login_owner_session` does. Host memory only, reused so each click does not open a new server session.
/// Pairing therefore acts as the server core's owner, whoever is signed in. That grants nothing new: the core runs
/// under one Linux account (`~/.llmide-server`), and only someone who can SSH into it, as this host has just done
/// over its verified link, can read the redeem key that already signs the owner in.
static OWNER_ACCESS: Mutex<Option<(String, String)>> = Mutex::new(None);

/// Signs the owner in on the verified SSH core (`/auth/host-session` with the redeem key) and returns the access token.
fn mint_owner_access(url: &str, key: &str) -> Result<String, FsError> {
    let agent = ureq::AgentBuilder::new().redirects(0).timeout(REQUEST_TIMEOUT).build();
    let sent = agent.post(&format!("{url}/auth/host-session")).set("Content-Type", "application/json").set("x-llmide-redeem-key", key).send_string("{}");
    let (status, body) = match sent {
        Ok(resp) => read_capped(resp.status(), resp.into_reader())?,
        Err(ureq::Error::Status(code, _)) => (code, String::new()),
        Err(ureq::Error::Transport(_)) => return Err(herr("unreachable", "The server core did not answer.")),
    };
    parse_owner_access(status, &body)
}

/// Only HTTP 200 with a well-formed access token counts; the rest map to the codes the pairing card explains.
fn parse_owner_access(status: u16, body: &str) -> Result<String, FsError> {
    match status {
        200 => serde_json::from_str::<serde_json::Value>(body)
            .ok()
            .and_then(|v| v.get("accessToken").and_then(|t| t.as_str()).map(str::to_string))
            .filter(|t| check_token(t).is_ok())
            .ok_or_else(|| herr("bad_core_response", "The server core did not issue a session.")),
        404 | 401 | 403 | 409 => Err(herr("owner_session_unavailable", "The server core did not sign the owner in.")),
        code => Err(herr("bad_core_response", format!("The server core refused the sign-in (HTTP {code})."))),
    }
}

/// One pairing call with the bound session when there is one, else with the cached or a freshly minted owner token.
/// A cached token the core refuses (401: expired, or the core restarted) is dropped and minted again once.
#[allow(clippy::too_many_arguments)]
fn pairing_request_with(
    verified: &Verified,
    key: Option<String>,
    bound: Option<String>,
    method: &str,
    path: &str,
    cache: &Mutex<Option<(String, String)>>,
    mint: impl Fn(&str, &str) -> Result<String, FsError>,
    send: impl Fn(&Call<'_>) -> Result<(u16, String), FsError>,
) -> Result<HostApiAnswer, FsError> {
    check_request(method, path)?;
    if let Some(token) = bound {
        return owner_request_with(verified, key, method, path, &token, send);
    }
    if !matches!(verified.scope, LoginScope::Ssh { .. }) {
        return Err(herr("not_ssh", "Phone pairing is managed on an SSH server core only."));
    }
    let key = key.ok_or_else(|| herr("owner_session_unavailable", "The server's sign-in key could not be read."))?;
    let scope = verified.scope.id();
    let lock = || cache.lock().unwrap_or_else(|e| e.into_inner());
    let cached = lock().as_ref().filter(|(id, _)| *id == scope).map(|(_, t)| t.clone());
    let token = match &cached {
        Some(t) => t.clone(),
        None => mint(&verified.url, &key)?,
    };
    let mut answer = owner_request_with(verified, Some(key.clone()), method, path, &token, &send)?;
    let mut token = token;
    if answer.status == 401 && cached.is_some() {
        token = mint(&verified.url, &key)?;
        answer = owner_request_with(verified, Some(key), method, path, &token, &send)?;
    }
    *lock() = (answer.status != 401).then_some((scope, token));
    Ok(answer)
}

/// Mints a pairing PIN, lists paired devices or revokes one on the SSH server core. `method` and `path` must be one of
/// the three allowed calls. The access token is the session bound on this host (`chat_bind_session`, local only) or an
/// owner session this host mints with the redeem key; the webview never supplies it.
#[tauri::command]
pub async fn ssh_host_api_request(
    host: State<'_, CoreHost>,
    chat: State<'_, ChatService>,
    method: String,
    path: String,
) -> Result<HostApiAnswer, FsError> {
    check_request(&method, &path)?;
    let bound = chat.bound_token();
    let host = host.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (verified, key) = verified_core_with_key(&host)?;
        pairing_request_with(&verified, key, bound, &method, &path, &OWNER_ACCESS, mint_owner_access, send_http)
    })
    .await
    .map_err(|_| herr("io", "The server request did not finish."))?
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "eyJhbGciOiJIUzI1NiJ9.payload.signature";
    const KEY: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

    fn ssh() -> Verified {
        Verified {
            url: "http://127.0.0.1:3460".into(),
            scope: LoginScope::Ssh { server_key: "srv".into(), host_key_fp: "fp".into() },
        }
    }

    fn local() -> Verified {
        Verified { url: "http://127.0.0.1:3456".into(), scope: LoginScope::Local { data_dir: "/data".into() } }
    }

    fn code_of(r: Result<HostApiAnswer, FsError>) -> &'static str {
        r.err().expect("refused").code
    }

    use std::cell::{Cell, RefCell};

    #[test]
    fn without_a_bound_session_the_owner_is_signed_in_once_and_the_token_reused() {
        let cache = Mutex::new(None);
        let mints = Cell::new(0);
        let sent = RefCell::new(Vec::new());
        let mint = |url: &str, key: &str| {
            assert_eq!((url, key), ("http://127.0.0.1:3460", KEY));
            mints.set(mints.get() + 1);
            Ok(format!("{TOKEN}{}", mints.get()))
        };
        let send = |c: &Call<'_>| {
            sent.borrow_mut().push(c.bearer.to_string());
            Ok((200, "{}".to_string()))
        };
        for _ in 0..2 {
            let a = pairing_request_with(&ssh(), Some(KEY.into()), None, "GET", "/host-api/devices", &cache, mint, send).unwrap();
            assert_eq!(a.status, 200);
        }
        assert_eq!(mints.get(), 1, "the second call reuses the cached token");
        assert_eq!(*sent.borrow(), vec![format!("{TOKEN}1"), format!("{TOKEN}1")]);
    }

    #[test]
    fn a_refused_cached_token_is_minted_again_once() {
        let cache = Mutex::new(Some((ssh().scope.id(), "old".to_string())));
        let mints = Cell::new(0);
        let send = |c: &Call<'_>| Ok((if c.bearer == "old" { 401 } else { 200 }, "{}".to_string()));
        let mint = |_: &str, _: &str| {
            mints.set(mints.get() + 1);
            Ok(TOKEN.to_string())
        };
        let a = pairing_request_with(&ssh(), Some(KEY.into()), None, "POST", "/host-api/pin", &cache, mint, send).unwrap();
        assert_eq!((a.status, mints.get()), (200, 1));
        assert_eq!(cache.lock().unwrap().as_ref().map(|(_, t)| t.as_str()), Some(TOKEN));
    }

    #[test]
    fn a_second_refusal_is_returned_and_clears_the_cache_while_other_errors_keep_it() {
        let cache = Mutex::new(Some((ssh().scope.id(), "old".to_string())));
        let refuse = |_: &Call<'_>| Ok((401, "{}".to_string()));
        let a = pairing_request_with(&ssh(), Some(KEY.into()), None, "GET", "/host-api/devices", &cache, |_, _| Ok(TOKEN.to_string()), refuse).unwrap();
        assert_eq!(a.status, 401);
        assert!(cache.lock().unwrap().is_none(), "a token the core refuses is not kept");
        let busy = |_: &Call<'_>| Ok((503, "{}".to_string()));
        let a = pairing_request_with(&ssh(), Some(KEY.into()), None, "GET", "/host-api/devices", &cache, |_, _| Ok(TOKEN.to_string()), busy).unwrap();
        assert_eq!(a.status, 503);
        assert_eq!(cache.lock().unwrap().as_ref().map(|(_, t)| t.as_str()), Some(TOKEN), "the token is still valid");
    }

    #[test]
    fn a_token_for_another_server_is_not_reused() {
        let cache = Mutex::new(Some(("another-server".to_string(), "theirs".to_string())));
        let send = |c: &Call<'_>| {
            assert_eq!(c.bearer, TOKEN);
            Ok((200, "{}".to_string()))
        };
        pairing_request_with(&ssh(), Some(KEY.into()), None, "GET", "/host-api/devices", &cache, |_, _| Ok(TOKEN.to_string()), send).unwrap();
    }

    #[test]
    fn no_owner_sign_in_without_ssh_or_without_the_key() {
        let cache = Mutex::new(None);
        let never_mint = |_: &str, _: &str| -> Result<String, FsError> { panic!("must not sign in") };
        let never_send = |_: &Call<'_>| -> Result<(u16, String), FsError> { panic!("must not send") };
        let local_err = pairing_request_with(&local(), Some(KEY.into()), None, "GET", "/host-api/devices", &cache, never_mint, never_send);
        assert_eq!(code_of(local_err), "not_ssh");
        let no_key = pairing_request_with(&ssh(), None, None, "GET", "/host-api/devices", &cache, never_mint, never_send);
        assert_eq!(code_of(no_key), "owner_session_unavailable");
        let bad = pairing_request_with(&ssh(), Some(KEY.into()), None, "GET", "/auth/me", &cache, never_mint, never_send);
        assert_eq!(code_of(bad), "bad_request");
    }

    #[test]
    fn the_owner_sign_in_answer_is_read_strictly() {
        assert_eq!(parse_owner_access(200, &format!(r#"{{"accessToken":"{TOKEN}"}}"#)).unwrap(), TOKEN);
        assert_eq!(parse_owner_access(200, "{}").err().unwrap().code, "bad_core_response");
        assert_eq!(parse_owner_access(200, r#"{"accessToken":"a b"}"#).err().unwrap().code, "bad_core_response");
        for code in [401, 403, 404, 409] {
            assert_eq!(parse_owner_access(code, "").err().unwrap().code, "owner_session_unavailable");
        }
        assert_eq!(parse_owner_access(500, "").err().unwrap().code, "bad_core_response");
    }

    #[test]
    fn only_the_three_pairing_calls_are_allowed() {
        for (method, path) in [
            ("POST", "/host-api/pin"),
            ("GET", "/host-api/devices"),
            ("DELETE", "/host-api/devices/dev-1_A"),
        ] {
            assert!(check_request(method, path).is_ok(), "{method} {path}");
        }
        let refused = [
            ("POST", "/host-api/pin/"),
            ("POST", "/host-api/pin?x=1"),
            ("GET", "/host-api/pin"),
            ("POST", "/host-api/devices"),
            ("GET", "/host-api/devices/"),
            ("GET", "/host-api/devices?x=1"),
            ("DELETE", "/host-api/devices/"),
            ("DELETE", "/host-api/devices/../push"),
            ("DELETE", "/host-api/devices/a%2Fb"),
            ("DELETE", "/host-api/devices/a/"),
            ("DELETE", "/host-api/devices/a?x=1"),
            ("GET", "/host-api/push/status"),
            ("PUT", "/host-api/devices/a"),
            ("GET", "/host-api/pin/../../x"),
        ];
        for (method, path) in refused {
            assert_eq!(check_request(method, path).err().expect("refused").code, "bad_request", "{method} {path}");
        }
    }

    #[test]
    fn a_device_id_is_one_to_sixty_four_safe_characters() {
        let max = format!("/host-api/devices/{}", "a".repeat(64));
        let over = format!("/host-api/devices/{}", "a".repeat(65));
        assert!(check_request("DELETE", &max).is_ok());
        assert_eq!(check_request("DELETE", &over).err().expect("refused").code, "bad_request");
    }

    #[test]
    fn the_token_is_one_printable_run_of_at_most_4096_bytes() {
        assert!(check_token(&"a".repeat(4096)).is_ok());
        let over = "a".repeat(4097);
        for bad in ["", over.as_str(), "a b", "a\n", "a\tb", "a\u{0}", "\u{e9}"] {
            assert_eq!(check_token(bad).err().expect("refused").code, "bad_request", "{bad:?}");
        }
    }

    #[test]
    fn a_local_core_is_refused_and_nothing_is_sent() {
        let no_send = |_: &Call<'_>| panic!("a local core must not receive the request");
        assert_eq!(code_of(owner_request_with(&local(), None, "GET", "/host-api/devices", TOKEN, no_send)), "not_ssh");
        assert_eq!(code_of(owner_request_with(&local(), Some(KEY.into()), "GET", "/host-api/devices", TOKEN, no_send)), "not_ssh");
    }

    #[test]
    fn an_ssh_core_without_a_key_is_refused_and_nothing_is_sent() {
        let no_send = |_: &Call<'_>| panic!("no key, so no request");
        assert_eq!(
            code_of(owner_request_with(&ssh(), None, "POST", "/host-api/pin", TOKEN, no_send)),
            "owner_session_unavailable"
        );
    }

    #[test]
    fn a_refused_route_is_never_sent_even_with_a_key() {
        let no_send = |_: &Call<'_>| panic!("a refused route must not be sent");
        assert_eq!(
            code_of(owner_request_with(&ssh(), Some(KEY.into()), "GET", "/host-api/push/status", TOKEN, no_send)),
            "bad_request"
        );
    }

    #[test]
    fn the_verified_ssh_core_gets_the_bearer_and_redeem_key_and_the_answer_passes_through() {
        let delete = owner_request_with(&ssh(), Some(KEY.into()), "DELETE", "/host-api/devices/dev-1", TOKEN, |c| {
            assert_eq!(c.method, "DELETE");
            assert_eq!(c.url, "http://127.0.0.1:3460/host-api/devices/dev-1");
            assert_eq!(c.bearer, TOKEN);
            assert_eq!(c.key, KEY);
            assert!(c.body.is_none(), "DELETE sends no body");
            Ok((200, "{\"ok\":true}".into()))
        })
        .ok()
        .expect("answer");
        assert_eq!((delete.status, delete.body.as_str()), (200, "{\"ok\":true}"));

        let forbidden = owner_request_with(&ssh(), Some(KEY.into()), "GET", "/host-api/devices", TOKEN, |c| {
            assert_eq!(c.method, "GET");
            assert!(c.body.is_none());
            Ok((403, "{\"error\":\"forbidden\"}".into()))
        })
        .ok()
        .expect("answer");
        assert_eq!((forbidden.status, forbidden.body.as_str()), (403, "{\"error\":\"forbidden\"}"));
    }

    #[test]
    fn a_pin_mint_posts_an_empty_object() {
        let answer = owner_request_with(&ssh(), Some(KEY.into()), "POST", "/host-api/pin", TOKEN, |c| {
            assert_eq!(c.method, "POST");
            assert_eq!(c.body, Some("{}"));
            Ok((200, "{\"pin\":\"123456\"}".into()))
        })
        .ok()
        .expect("answer");
        assert_eq!(answer.status, 200);
    }

    #[test]
    fn a_transport_failure_is_reported_as_unreachable() {
        let err = owner_request_with(&ssh(), Some(KEY.into()), "GET", "/host-api/devices", TOKEN, |_| {
            Err(herr("unreachable", "The server core did not answer."))
        });
        assert_eq!(code_of(err), "unreachable");
    }

    #[test]
    fn a_body_over_the_cap_is_an_error_and_one_at_the_cap_is_kept() {
        let at_cap = vec![b'a'; MAX_BODY];
        assert_eq!(read_capped(200, at_cap.as_slice()).ok().expect("kept").1.len(), MAX_BODY);
        let over = vec![b'a'; MAX_BODY + 1];
        assert_eq!(read_capped(200, over.as_slice()).err().expect("refused").code, "bad_core_response");
    }
}
