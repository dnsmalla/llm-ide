# Local owner auto sign-in (desktop + SSH), extension pairing code

User decision 2026-12-04: a core the app started for you (local desktop, or an SSH server core) signs its owner in
automatically: no account screen, no password. Hub / remote mode keeps the full sign-in (bootstrap link, invites,
email + password, roles, `ROUTE_POLICY`, `hubClampedMode`) unchanged. The Chrome extension connects with a one-time
pairing code from desktop Settings instead of a password.

Why: the local password encrypts nothing (the vault key is a keychain HKDF, ADR 0007); it only kept other local
processes off the loopback core, and the per-launch secrets the host already holds do that. ADR 0020 says "the desktop
needs no login"; the shipped first-run account screen contradicted it.

## Security model (MUST hold)

- A session is issued only to a caller that proves it is the app (local) or the SSH user running the core (SSH):
  - **Local:** header `x-llmide-host-nonce` = the bus host proof (`core/host-approval.mjs` `verifyBusHostProof`). The
    proof is per launch, sent only to the core the host spawned and verified (`host_bus_proof`, `local_login.rs` gate).
  - **SSH:** header `x-llmide-redeem-key` = the SSH server core's `clone-redeem.key` (`server/clone-redeem-key.mjs`,
    regenerated 0600 at every core start, readable only by the SSH user). The host reads it over the verified SSH link
    (same gate as STATUS: pinned host key, nonce, port), never from `/health`.
- Refused (404 `NOT_FOUND`, indistinguishable from an unknown route) when: hub mode (`config.hub`), a non-loopback bind
  (`LLMIDE_ALLOW_REMOTE`), or a non-loopback peer. Refused 401 for a missing/wrong proof (constant-time compare; no
  hint which header was wrong). Rate limited with the `authPublic` profile per IP.
- The session is the **owner's**: the oldest active user whose `members.role = 'owner'` (never the synthetic `legacy`
  user). No such user and no real user at all: create one owner account (email `owner@llm-ide.local`, display name
  "Owner", a random unusable password, the same first-account grant: owner / execute / no cap) in one transaction.
  Real users exist but none is owner: 409 `NO_OWNER` (the UI falls back to the normal sign-in).
- Audit `auth.host_session` (success/failure, `detail.via`: `proof` | `redeem_key`; never the secret).
- Nothing new is ever logged, returned or put in `/health` beyond the normal session body (same shape as `/auth/login`).
- Existing local accounts keep working (email + password, saved login); they simply are not needed any more.

## Phase 1 — core (`extension/`)

1. `POST /auth/host-session` in `server/auth-routes.mjs` (public in `server/auth.mjs` allow-list, `ROUTE_POLICY`
   class `public`), helpers in `server/users.mjs` (`ownerForHostSession(db)`, `createLocalOwner(db)`, reuse the session
   issuing code `login` uses; do not duplicate it).
2. Extension pairing:
   - `POST /auth/pair-code` (JWT; caller must be the owner, `requireRole(db, req, 'owner')` or the members-row check
     the route table uses): returns `{ code, expiresAt }`. Code: 8 characters from an unambiguous alphabet, shown as
     `XXXX-XXXX`; 10 minutes; single use; at most one live code per user (a new one replaces the old); in memory only
     (like `clone-grants.mjs`), never logged. Refused 404 on a hub.
   - `POST /auth/pair` `{ code }` (public, `authPublic` rate limit per IP plus a per-code failure bucket): burns the code
     and returns the normal session body for that user. Wrong/expired/used → 401 `PAIR_CODE_INVALID`. Refused 404 on
     a hub. Audit `auth.pair` (success/failure, never the code).
3. Wire format: add the three paths to `ALL_ENDPOINTS`, bump `SERVER_API_VERSION` (and the 3 follow-on files:
   `ui/screens/shell/core-api-floor.ts` `APP_API_VERSION`, `docs/spec/cross-cutting.md`, `docs/spec/api-server.md`),
   HTTP contract schema + fixtures under `schema/http/` so `make contract-gates` coverage passes, rate-limit table in
   `docs/spec/api-server.md` §6, `docs/reference/api/` entry.
4. Tests (`extension/tests/`): proof accepted / wrong / missing; redeem key accepted only on an SSH server core;
   hub → 404; non-loopback peer → 404; owner chosen (oldest owner, never legacy); fresh DB creates exactly one owner
   (twice in a row still one); real users without owner → 409; pair-code owner-only, single use, expiry, replace,
   hub 404; audit rows carry no secret. Run with `make test` (never raw `node --test`).

## Phase 2 — desktop host (`desktop/src-tauri/`)

1. `local_login_owner_session` command in `local_login.rs`: runs the FULL gate (`verified_core`), then
   - Local: computes the bus proof (reuse `host_approval.rs`; one derivation, not a copy) and POSTs
     `{url}/auth/host-session` with `x-llmide-host-nonce`;
   - SSH: reads the redeem key through a new bounded script on the verified link (beside STATUS in
     `ssh_server_scripts.rs` / `ssh_link.rs` `ConfirmInput`: prints exactly one line of 64 hex from the core's data dir
     file, owner-only, nothing else), then POSTs with `x-llmide-redeem-key`;
   - Remote/hub: refused (`untrusted_core`), no request.
   Returns the refresh token (same `parse_login_answer` rules: 200 + valid refresh only, redirects refused). Never logs
   or returns the proof/key. Register in `lib.rs`, `build.rs` COMMANDS, `capabilities/default.json`, `ssh_parity.rs`.
2. Cargo tests: gate refusals (remote, unverified), parse rules, SSH key script output parsing (exactly 64 hex, else
   refused).

## Phase 3 — desktop UI (`ui/screens/shell/`, settings)

1. `local-session.ts`: `bindLocalSession` first calls `localOwnerSession()`; a refresh token → `restoreSession`. On any
   error (old core without the route = 404, untrusted, `NO_OWNER`) fall back to today's saved-login path unchanged.
2. Login panel in local/SSH mode: when the owner session is available, offer one primary button "Continue" (calls the
   owner session) instead of the account form; keep "Sign in with an email and password" as a secondary link (existing
   accounts, `NO_OWNER`). Hub/remote mode: unchanged.
3. Sign-out in local/SSH mode ends the session and shows that panel (no auto re-sign-in until "Continue").
4. Settings → Chrome extension (local mode only): "Connect Chrome extension" → shows the code from
   `/auth/pair-code` with its expiry and a copy button; one sentence on where to type it.
5. Tests: binder order (owner session first, fallback kept), panel modes per server mode, settings card hidden on hub.

## Phase 4 — Chrome extension (`extension/src/sidepanel/`)

1. `LoginView.tsx`: primary "Pair with the desktop app" (code field, `POST /auth/pair`, then the existing refresh-token
   storage); secondary "Sign in with a password" (today's form). Strict response validation, AbortController,
   `language` untouched.
2. Tests for the pairing call and code normalisation (case, spaces, dash).

## Phase 5 — docs

ADR 0023 "Local cores sign their owner in automatically" (amends ADR 0020's wording, records this security model);
README First run; `extension/CLAUDE.md` "Signing the extension in" → pairing code; `docs/how-to/connect-over-ssh.md`;
`docs/how-to/desktop-secret-store.md`; `ui/screens/welcome/help.ts`; CHANGELOG `[Unreleased]`. `make docs-check`.

## Gates

`make test`, `make typecheck-desktop`, `make lint-ui`, `cd desktop && npm test`, `cargo test --lib` (src-tauri +
workspace-core), `make contract-gates`, `make docs-check`; then a Sonnet review of the whole diff against this file's
security model before commit.
