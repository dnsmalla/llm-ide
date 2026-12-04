---
title: "0023. Local cores sign their owner in automatically; the extension pairs with a code"
status: accepted
date: 2026-12-04
amends: "0020 (the desktop needs no login: the wording now means no account screen for a core the app started); supersedes the first-run local account"
---

# ADR 0023: Local cores sign their owner in automatically; the extension pairs with a code

**Status:** Accepted (user decision 2026-12-04). Plan: `docs/superpowers/plans/2026-12-04-local-owner-auto-signin.md`.
**Builds on:** [ADR 0007](0007-per-user-vault-key-hkdf.md) (the vault key comes from the OS keychain), [ADR 0020](0020-box-encrypted-sync.md)
(the desktop needs no login), [ADR 0021](0021-team-hub.md) (hub mode keeps the full sign-in).

## Context

The desktop app started a local core and then asked the user to create an account with an email and a
password, and to type the same password again into the Chrome extension. ADR 0020 already said "the desktop
needs no login", so the first-run account screen contradicted it.

The password did not protect anything. The vault key is derived from the OS keychain (ADR 0007), so a
password on the local account encrypted nothing. It only kept other local processes off the loopback core.
The host already holds per-launch secrets that do that job: the bus host proof for a local core, and the
SSH server core's key file for an SSH server core.

## Decision

1. **A core the app started signs its owner in by itself.** `POST /auth/host-session` issues the normal
   session body (the same shape as `/auth/login`) to a caller that proves it is the app:
   - **Local desktop:** the header `x-llmide-host-nonce` carries the bus host proof (`verifyBusHostProof`). The
     proof is per launch and sent only to the core the host spawned and verified.
   - **SSH server core:** the header `x-llmide-redeem-key` carries the server core's `clone-redeem.key`. The core
     writes it 0600 at every start, so only the SSH user can read it. The desktop reads it over the verified SSH
     link, never from `/health`.
   The desktop app calls it at launch (`local_login_owner_session`), so the owner is signed in when the app starts.
   If that fails, the Login panel offers **Continue**, which calls the same command. A password is needed only for an
   existing account (see "Password sign-in" below).
2. **The session is the owner's.** It goes to the oldest active user whose `members.role` is `owner`, never the
   synthetic `legacy` user. On a fresh install with no real user at all, the core creates one owner account
   (`owner@llm-ide.local`, display name "Owner", a random unusable password, the same first-account grant as
   before) in one transaction. If real users exist but none is owner, the core answers 409 `NO_OWNER` and the
   app falls back to the normal sign-in.
3. **The extension pairs with a code, not a password.** The owner asks the desktop for a pairing code
   (`POST /auth/pair-code`, owner only). The code is `XXXX-XXXX`, lasts 10 minutes, works once, and a new code
   replaces the live one. It is kept in memory only and never logged. The extension sends it to
   `POST /auth/pair` and receives the normal session body. The extension then keeps its refresh token as before.
4. **The feature is local only.** `POST /auth/host-session` and `POST /auth/pair-code` answer 404
   `NOT_FOUND` on a hub, on a non-loopback bind (`LLMIDE_ALLOW_REMOTE`) and for a non-loopback peer. The 404 is
   the same as an unknown route, so a caller cannot tell the feature exists. `POST /auth/pair` is refused the
   same way on a hub. Hub and remote mode keep the full sign-in: bootstrap link, invites, email and password,
   roles and `ROUTE_POLICY`. Nothing changes there.
5. **Failures are plain.** A missing or wrong proof or key is 401 with no hint about which header was wrong. The
   comparison is constant time. The routes use the `authPublic` rate limit per IP. A wrong, expired or used code
   is 401 `PAIR_CODE_INVALID`, with a per-code failure bucket on top of the per-IP limit.
6. **Audit without secrets.** `auth.host_session` records success or failure and `detail.via` (`proof` or
   `redeem_key`). `auth.pair` records success or failure. Neither ever records the proof, the key or the code.
   Nothing new is logged, returned or put in `/health` beyond the normal session body.

### Password sign-in

Existing local accounts keep working, with email and password, and the saved login is kept as a fallback
(`docs/how-to/desktop-secret-store.md`). The Login panel keeps "Sign in with an email and password" as a
secondary link for those accounts and for the `NO_OWNER` case. Sign-out in local and SSH mode ends the session
and shows the Login panel again. The app does not sign in again on its own until the user presses **Continue**.

## Security model

- A session is issued only to the app that started the core (local) or to the SSH user who runs it (SSH server
  core). Nothing else can get one, because the proof and the key are never shown to the webview or to the network.
- The owner is the only account that a pairing code or a host session can reach. A code is the owner's, so an
  extension paired with it is the owner's extension. The code is single use and short lived, so a shoulder
  surfer or a log reader gets little.
- The desktop refuses the host session unless its own gate passes first (`verified_core`): a verified spawned
  local core or a verified SSH server core on the pinned host key. Remote and hub cores are refused with
  `untrusted_core` and no request is sent.
- The accepted residual risk is the same as for any local process: a process that runs as the user and can read
  the desktop's per-launch proof can reach the loopback core. The change removes the password from this path. It
  does not add a new way in.

## Consequences

- A fresh install has no account screen. The first run opens with the owner already signed in. The owner
  account is created by the core, not by the user, and has no usable password.
- The Chrome extension needs a code from the desktop, once. It no longer needs the desktop password.
- Settings → Chrome extension → **Connect Chrome extension** shows the code, its expiry and a copy button in local
  mode only.
- On an SSH server core, the first account is still the owner. The owner is signed in automatically over the
  verified SSH link.
- Older desktop builds and older cores keep the password path. The desktop falls back to it on any error from the
  new route (an old core answers 404 there).
- The wire format changes: `SERVER_API_VERSION` is 175 and the three routes are in `ALL_ENDPOINTS`.
- Web and iPhone pairing (Host API v1, PIN and QR) is unchanged. ADR 0020's statement that the phone gets live AI
  only through Host API v1 still holds.
