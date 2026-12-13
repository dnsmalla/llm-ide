//! Host-signed approval tokens (HOST HALF only).
//!
//! A confirmation dialog is advisory on its own: a compromised webview that never shows one can still ask the core for
//! `permission-mode=bypass`, because the core cannot tell that a human clicked. This module lets the host PROVE the
//! click: after the native Cancel-first dialog is accepted the host mints a short-lived, single-use token signed with a
//! per-launch random key that only the host and the core it spawned know (`LLMIDE_HOST_APPROVAL_KEY`, passed to the
//! spawned core only; never to an adopted core, never to a terminal shell, never logged).
//!
//! Token format v2 (ASCII): `v2.<expiry_ms>.<nonce_hex>.<mac_hex>` where
//! `mac = HMAC-SHA256(key_bytes, "llmide-host-approval/v2|<purpose>|<expiry_ms>|<nonce_hex>")`,
//! `key_bytes` = the hex-decoded `LLMIDE_HOST_APPROVAL_KEY` and `purpose` = `bypass:<chatId>`: the approval is BOUND TO
//! ONE CHAT (`chatId` must match `[A-Za-z0-9_.:-]{1,128}`, so the `|` separator cannot be smuggled in). Lifetime 60 s.
//! A folder trust approval (`trust_confirm`) signs `trust:<sha256 of the folder path>` (`trust_purpose`), bound the same way.
//! The verifier must also remember used nonces until expiry (single use). The legacy v1 format (purpose `bypass`, not
//! chat-bound) is no longer minted; the core accepts it only with `LLMIDE_HOST_APPROVAL_COMPAT=1`.
//!
//! Enforced by the core (extension/core/host-approval.mjs): with `LLMIDE_HOST_APPROVAL_KEY` set, a Bypass request needs a
//! valid token for ITS chat, `x-llmide-client: desktop-ui` and the bus host proof (`bus_proof`, below).

#[cfg(test)]
use std::collections::HashMap;
use std::sync::OnceLock;
#[cfg(test)]
use std::sync::Mutex;

use sha2::{Digest, Sha256};

pub const TOKEN_TTL_MS: u64 = 60_000;
pub const PURPOSE_BYPASS: &str = "bypass";
pub const FORMAT: &str = "v2";

/// A chat id a Bypass approval may be bound to.
pub fn valid_chat_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

/// The purpose a Bypass token for `chat_id` signs (`bypass:<chatId>`), or `None` for an id that cannot be bound.
pub fn bypass_purpose(chat_id: &str) -> Option<String> {
    valid_chat_id(chat_id).then(|| format!("{PURPOSE_BYPASS}:{chat_id}"))
}

/// The purpose a folder-trust token signs: `trust:<sha256 hex of the path>`. Hashed so no path character (`|`
/// included) can reach the signed text; the core computes the same from the path string it receives.
pub fn trust_purpose(path: &str) -> String {
    format!("trust:{}", crate::fsutil::sha256_hex(path.as_bytes()))
}

static KEY: OnceLock<[u8; 32]> = OnceLock::new();

/// The per-launch key (generated on first use, held only in host memory).
pub fn key() -> Result<&'static [u8; 32], String> {
    if let Some(k) = KEY.get() {
        return Ok(k);
    }
    let mut k = [0u8; 32];
    getrandom::fill(&mut k).map_err(|e| format!("cannot generate the approval key: {e}"))?;
    Ok(KEY.get_or_init(|| k))
}

/// Hex of the key, for the spawned core's environment.
pub fn key_hex() -> Result<String, String> {
    Ok(crate::fsutil::hex(key()?))
}

pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut k = [0u8; BLOCK];
    if key.len() > BLOCK {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(k.map(|b| b ^ 0x36));
    inner.update(msg);
    let ih = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(k.map(|b| b ^ 0x5c));
    outer.update(ih);
    outer.finalize().into()
}

/// Label of the command-bus host proof (see `bus_proof_with`).
pub const BUS_PROOF_LABEL: &str = "bus-host-proof/v1";

/// The command-bus host proof: `hex(HMAC-SHA256(key, "bus-host-proof/v1"))`. A bearer secret DERIVED from the
/// per-launch approval key. The webview sends it as `x-llmide-host-nonce` ONLY to the core this app spawned and
/// verified; the core accepts a client class above `extension` (the desktop UI, which alone approves commands) only
/// with it. It is NOT the `/health` identity nonce, which any local process can read. It is equal in power to the
/// Bypass key for bus approvals, so it is never logged, stored or shown; the webview keeps it in memory only.
pub fn bus_proof_with(key: &[u8]) -> String {
    crate::fsutil::hex(&hmac_sha256(key, BUS_PROOF_LABEL.as_bytes()))
}

pub fn bus_proof() -> Result<String, String> {
    Ok(bus_proof_with(key()?))
}

/// The approval key an SSH server core is started with: derived (one-way) from the stored vault key, so it is the same
/// on every launch. The per-launch `key()` cannot be used there: the server core outlives the app and a reconnect
/// reuses it, so after a restart it held an older launch's key and every proof failed ("This route is for the desktop
/// app only"). The server is given the vault key itself on every start, so this tells it nothing new.
pub fn ssh_key(vault_key: &str) -> [u8; 32] {
    hmac_sha256(vault_key.as_bytes(), SSH_KEY_LABEL.as_bytes())
}
const SSH_KEY_LABEL: &str = "llmide-ssh-approval-key/v1";

/// The hex form the SSH server core is started with (`ssh_cmds::secrets_payload`): the one place both sides derive from.
pub fn ssh_key_hex(vault_key: &str) -> String {
    crate::fsutil::hex(&ssh_key(vault_key))
}

/// The SSH server core's stable approval key, from the keychain (which can block).
fn ssh_approval_key() -> Result<[u8; 32], String> {
    let backend = crate::secrets::default_backend().map_err(|_| "This computer's secret store is not available.".to_string())?;
    let stored = crate::secrets::load_or_create(backend.as_ref()).map_err(|_| "This computer's secret store is not available.".to_string())?;
    Ok(ssh_key(&stored.vault_key))
}

/// The bus proof for the SSH server core (see `ssh_key`). Reads the keychain, which can block.
fn ssh_bus_proof() -> Result<String, String> {
    Ok(bus_proof_with(&ssh_approval_key()?))
}

/// A token for `purpose` that the core now connected will accept: signed with the SSH server core's stable key when
/// `ssh` (its forward is the active core), else with this launch's key. Reads the keychain when `ssh`, which can block.
pub fn mint_for(ssh: bool, purpose: &str) -> Result<String, String> {
    if !ssh {
        return mint(purpose);
    }
    let nonce = crate::fsutil::random_hex(16).map_err(|e| format!("cannot generate a nonce: {e}"))?;
    Ok(mint_with(&ssh_approval_key()?, purpose, crate::fsutil::now_ms(), &nonce))
}

/// Host command: the bus proof, to the main window only and only while the core is the one this app spawned and
/// verified (`trust == spawned`, `ready`). Otherwise `None`: an adopted or unverified core never receives it.
#[tauri::command]
pub async fn host_bus_proof(window: tauri::Window, host: tauri::State<'_, crate::core_host::CoreHost>) -> Result<Option<String>, crate::fs_ops::FsError> {
    if window.label() != "main" {
        return Err(crate::confirm::herr("forbidden", "only the main window may ask for the bus proof"));
    }
    let st = host.status();
    if !proof_allowed(st.trust, st.state, st.link, &st.url) {
        return Ok(None);
    }
    // The SSH server core holds the stable SSH key, the spawned core this launch's key. Both can block (keychain).
    let ssh = st.trust == "ssh_forward";
    tauri::async_runtime::spawn_blocking(move || if ssh { ssh_bus_proof() } else { bus_proof() })
        .await
        .map_err(|e| crate::confirm::herr("io", format!("bus proof task failed: {e}")))?
        .map(Some)
        .map_err(|e| crate::confirm::herr("io", e))
}

/// The cores that may receive the bus proof: the one this app spawned (ready), and the SSH server core this app
/// started with the same approval key (`ssh_cmds::secrets_payload`) while its forward is verified and connected (the
/// UI's `sshForwardReady`). The UI sends it to an SSH core only to run the agent meeting or an Auto Task (`ssh-proof-tasks.ts`). Never an
/// adopted core or a hub: neither was given this Mac's key.
fn proof_allowed(trust: &str, state: crate::core_host::Phase, link: Option<&str>, url: &str) -> bool {
    use crate::core_host::Phase;
    match (trust, state) {
        ("spawned", Phase::Ready) => true,
        ("ssh_forward", Phase::Ssh) => link == Some("connected") && !url.is_empty(),
        _ => false,
    }
}

fn signed_part(purpose: &str, expiry: u64, nonce: &str) -> String {
    format!("llmide-host-approval/{FORMAT}|{purpose}|{expiry}|{nonce}")
}

/// Mints a token for `purpose` valid for `TOKEN_TTL_MS` from `now`.
pub fn mint_with(key: &[u8], purpose: &str, now: u64, nonce_hex: &str) -> String {
    let expiry = now + TOKEN_TTL_MS;
    let mac = hmac_sha256(key, signed_part(purpose, expiry, nonce_hex).as_bytes());
    format!("{FORMAT}.{expiry}.{nonce_hex}.{}", crate::fsutil::hex(&mac))
}

pub fn mint(purpose: &str) -> Result<String, String> {
    let nonce = crate::fsutil::random_hex(16).map_err(|e| format!("cannot generate a nonce: {e}"))?;
    Ok(mint_with(key()?, purpose, crate::fsutil::now_ms(), &nonce))
}

/// Remembers used nonces until they expire (single use). Reference verifier: the core (Node) implements
/// the same rule; it exists only to pin the token format in tests, so it is not compiled into the app.
#[cfg(test)]
#[derive(Default)]
pub struct Verifier {
    used: Mutex<HashMap<String, u64>>,
}

#[cfg(test)]
impl Verifier {
    /// True once per valid, unexpired token for `purpose`. Mirrors what the core must do.
    pub fn verify_at(&self, key: &[u8], token: &str, purpose: &str, now: u64) -> bool {
        let parts: Vec<&str> = token.split('.').collect();
        let [ver, exp, nonce, mac] = parts[..] else { return false };
        if ver != FORMAT || nonce.len() != 32 || !nonce.bytes().all(|b| b.is_ascii_hexdigit()) {
            return false;
        }
        let Ok(expiry) = exp.parse::<u64>() else { return false };
        if now >= expiry || expiry > now + TOKEN_TTL_MS {
            return false;
        }
        let want = crate::fsutil::hex(&hmac_sha256(key, signed_part(purpose, expiry, nonce).as_bytes()));
        if !crate::fsutil::ct_eq(&want, mac) {
            return false;
        }
        let mut used = self.used.lock().unwrap_or_else(|p| p.into_inner());
        used.retain(|_, e| *e > now);
        used.insert(nonce.to_string(), expiry).is_none()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ssh_key_is_stable_per_install_and_is_not_the_vault_key_or_the_launch_key() {
        let a = ssh_key("v".repeat(64).as_str());
        assert_eq!(a, ssh_key("v".repeat(64).as_str()), "same vault key, same SSH key on every launch");
        assert_ne!(a, ssh_key("w".repeat(64).as_str()));
        assert_ne!(crate::fsutil::hex(&a), "v".repeat(64));
        assert_ne!(&a, key().unwrap(), "never the per-launch key");
        // What the server core is given (ssh_key_hex, the secrets payload) decodes to the bytes the app proves with,
        // so the proof the core computes (HMAC(hex-decoded key, BUS_PROOF_LABEL)) equals the app's.
        let given = ssh_key_hex("v".repeat(64).as_str());
        let decoded: Vec<u8> = (0..given.len()).step_by(2).map(|i| u8::from_str_radix(&given[i..i + 2], 16).unwrap()).collect();
        assert_eq!(decoded.as_slice(), &a);
        assert_eq!(bus_proof_with(&decoded), bus_proof_with(&a));
    }

    #[test]
    fn bus_proof_goes_only_to_the_spawned_core_or_the_connected_ssh_forward() {
        use crate::core_host::Phase;
        let url = "http://127.0.0.1:3500";
        assert!(proof_allowed("spawned", Phase::Ready, None, url));
        assert!(proof_allowed("ssh_forward", Phase::Ssh, Some("connected"), url), "a real SSH status: state ssh");
        assert!(!proof_allowed("ssh_forward", Phase::Ssh, Some("reconnecting"), url), "the local port may be someone else's");
        assert!(!proof_allowed("ssh_forward", Phase::Ssh, Some("connected"), ""), "no URL handed out");
        assert!(!proof_allowed("ssh_forward", Phase::Ready, Some("connected"), url));
        assert!(!proof_allowed("spawned", Phase::Starting, None, url));
        for trust in ["adopted_unverified", "pending", "remote_pinned", ""] {
            assert!(!proof_allowed(trust, Phase::Ready, None, url), "{trust}");
            assert!(!proof_allowed(trust, Phase::Ssh, Some("connected"), url), "{trust}");
        }
    }

    #[test]
    fn hmac_matches_the_rfc_4231_vectors() {
        // Test case 1
        let mac = hmac_sha256(&[0x0b; 20], b"Hi There");
        assert_eq!(crate::fsutil::hex(&mac), "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
        // Test case 2
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(crate::fsutil::hex(&mac), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
        // Test case 6: key longer than the block size
        let mac = hmac_sha256(&[0xaa; 131], b"Test Using Larger Than Block-Size Key - Hash Key First");
        assert_eq!(crate::fsutil::hex(&mac), "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54");
    }

    const NONCE: &str = "00112233445566778899aabbccddeeff";

    #[test]
    fn a_minted_token_verifies_once_and_expires() {
        let key = [7u8; 32];
        let v = Verifier::default();
        let t = mint_with(&key, PURPOSE_BYPASS, 1_000, NONCE);
        assert!(t.starts_with("v2."));
        assert!(v.verify_at(&key, &t, PURPOSE_BYPASS, 2_000));
        assert!(!v.verify_at(&key, &t, PURPOSE_BYPASS, 2_001), "single use");
        let t2 = mint_with(&key, PURPOSE_BYPASS, 1_000, "ffeeddccbbaa99887766554433221100");
        assert!(!v.verify_at(&key, &t2, PURPOSE_BYPASS, 1_000 + TOKEN_TTL_MS), "expired");
    }

    #[test]
    fn tampering_wrong_key_wrong_purpose_and_garbage_are_refused() {
        let key = [7u8; 32];
        let v = Verifier::default();
        let t = mint_with(&key, PURPOSE_BYPASS, 1_000, NONCE);
        assert!(!v.verify_at(&[8u8; 32], &t, PURPOSE_BYPASS, 1_500), "wrong key");
        assert!(!v.verify_at(&key, &t, "other", 1_500), "wrong purpose");
        let mut parts: Vec<String> = t.split('.').map(String::from).collect();
        parts[1] = (1_000 + TOKEN_TTL_MS + 5_000).to_string(); // extended lifetime
        assert!(!v.verify_at(&key, &parts.join("."), PURPOSE_BYPASS, 1_500), "forged expiry");
        for bad in ["", "v2", "v1.1.2.3", "v3.1.2.3", "v1.x.y.z", &format!("v1.99999.{NONCE}."), &format!("{t}.extra")] {
            assert!(!v.verify_at(&key, bad, PURPOSE_BYPASS, 1_500), "{bad:?}");
        }
        assert!(v.verify_at(&key, &t, PURPOSE_BYPASS, 1_500), "the genuine token still works");
    }

    #[test]
    fn a_bypass_token_is_bound_to_its_chat() {
        let key = [7u8; 32];
        let v = Verifier::default();
        let a = bypass_purpose("chat-A").unwrap();
        let b = bypass_purpose("chat-B").unwrap();
        let t = mint_with(&key, &a, 1_000, NONCE);
        assert!(!v.verify_at(&key, &t, &b, 1_500), "another chat");
        assert!(!v.verify_at(&key, &t, PURPOSE_BYPASS, 1_500), "the unbound purpose");
        assert!(v.verify_at(&key, &t, &a, 1_500));
        // The v1 format is gone: a v1-shaped token never verifies here.
        let v1 = format!("v1.{}.{NONCE}.{}", 1_000 + TOKEN_TTL_MS, "0".repeat(64));
        assert!(!v.verify_at(&key, &v1, &a, 1_500));
    }

    #[test]
    fn only_well_formed_chat_ids_can_be_bound() {
        for ok in ["a", "chat-1", "8f14e45f-ceea-467a-9575-0f1b8c6f1a2b", "a.b_c:d-e"] {
            assert!(bypass_purpose(ok).is_some(), "{ok}");
        }
        for bad in ["", "a|b", "a b", "a\n", "é", &"x".repeat(129), "a/b"] {
            assert!(bypass_purpose(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn a_trust_token_is_bound_to_its_folder() {
        let a = trust_purpose("/Users/me/proj");
        assert_eq!(a, trust_purpose("/Users/me/proj"), "stable");
        assert_ne!(a, trust_purpose("/Users/me/other"), "differs per path");
        assert!(!trust_purpose("/a|b").contains('|'), "no separator can be smuggled in");
        let key = [7u8; 32];
        let v = Verifier::default();
        let t = mint_with(&key, &a, 1_000, NONCE);
        assert!(!v.verify_at(&key, &t, &trust_purpose("/Users/me/other"), 1_500), "another folder");
        assert!(!v.verify_at(&key, &t, &bypass_purpose("x").unwrap(), 1_500), "not a bypass purpose");
        assert!(v.verify_at(&key, &t, &a, 1_500));
    }

    #[test]
    fn the_core_vector_for_a_chat_bound_v2_token() {
        // Same vector extension/tests/host-approval-bypass.test.mjs derives with node:crypto.
        let key = [7u8; 32];
        let t = mint_with(&key, "bypass:chat-1", 1_000, NONCE);
        assert_eq!(t, "v2.61000.00112233445566778899aabbccddeeff.0812187205bd5c594faa3dfc1b307c35ce8831e7de6742e4c851be971a546764");
    }

    #[test]
    fn the_bus_proof_is_a_derived_secret_matching_the_core_vector() {
        // Same vector the core's test derives with node:crypto (extension/tests/bus-host-proof.test.mjs).
        assert_eq!(bus_proof_with(&[7u8; 32]), "2c4681abf6209f234bb72de37c77e21d2be14d556be363ebb70411b7c80c6472");
        assert_ne!(bus_proof_with(&[7u8; 32]), bus_proof_with(&[8u8; 32]));
        let k = key_hex().unwrap();
        let p = bus_proof().unwrap();
        assert_eq!(p.len(), 64);
        assert_ne!(p, k, "the proof is not the key");
    }

    #[test]
    fn the_launch_key_is_stable_per_process_and_random_looking() {
        let a = key_hex().unwrap();
        assert_eq!(a, key_hex().unwrap());
        assert_eq!(a.len(), 64);
        assert_ne!(a, "0".repeat(64));
    }
}
