# iPhone Voice Talk Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A **Talk** tab on the iPhone for general research by voice only: no typing. The user taps once, speaks, and hears the answer; the phone then listens again. It works while the desktop is shut down, because the answer comes from the claude CLI on the user's own SSH server, reached over Tailscale. No API key, no VPS.

**Architecture:** The SSH server core (`LLMIDE_SSH_SERVER=1`) already keeps running after the desktop quits, and runs turns through the Claude CLI signed in with `claude login` on the server. The phone already speaks Host API v1 (`chat.send`, `chat.resume`, …) to a paired core over pinned TLS. Three gaps close: (1) the SSH core may pair a phone, with the SSH redeem key as the desktop's proof (today pairing needs the bus host proof, which an SSH core never gets); (2) the SSH core's v1 listener binds to its Tailscale address only, never `0.0.0.0`; (3) the iPhone gets a Talk tab with its own pairing to that server and a hands-free voice loop.

**Tech Stack:** Node 22 ESM (`extension/`), `node:test`; Rust/Tauri (`desktop/src-tauri/`), `cargo test`; React/TypeScript (`ui/screens/settings/`); Swift/SwiftUI (`ios_app/`), Apple `Speech` + `AVFoundation` (no new dependency).

**Spec:** user requests of 2026-12-05: "a talk feature in ios app which use the cli … all are in mic only … can be done at desktop is shutdown time also"; "this talk function is user research only not related project"; "i want to use cli, because to add new apikey generate cost"; "when we use ssh server … i do not want to vps"; "phone uses tailscale"; turn-taking: hands-free. Decision record: [ADR 0024](../../decisions/0024-iphone-talk-over-ssh-server.md) (Proposed).

## Design decisions

| Decision | Choice | Why |
|---|---|---|
| Who runs the CLI with the desktop off | The SSH server core, already running on the user's own server | User: CLI, not an API key (cost); no VPS. The SSH core outlives the desktop app (`connect-over-ssh.md` "Disconnect, stop and uninstall") |
| How the phone reaches it | Tailscale: the v1 listener binds to the server's Tailscale address(es) only | User uses Tailscale. Nothing listens on the server's public or LAN interface; TLS pin + PIN + device token still apply on top |
| Proof that pairing was asked for by the desktop | `x-llmide-redeem-key` (ADR 0023's SSH-core secret, 0600, rewritten every start) accepted on `/host-api/pin` and `/host-api/devices*` only, only on an SSH server core | Answers the open 2026-12-04 decision narrowly: it unlocks pairing, nothing else. The other `HOST_PROOF_REQUIRED` routes (Ship, Self-Heal, sync, bus approvals, Bypass) stay refused on an SSH core |
| Who sends the redeem key | The Rust host, over its verified SSH forward; never the webview | Same rule as ADR 0023: the webview never holds the key |
| Which core Talk uses | Always the SSH server, even when the desktop is on | Talk is research, not project work; one place keeps one continuous chat history. Project chat stays desktop-first, as today |
| Which chat | The phone's global chat slot (`project_id ''`), surface `ask`, mode `auto_read_only` | Not tied to a project; the existing read-only ceiling; no new chat kind |
| Device capabilities | `chat`, `read`, `compose` only | Talk needs to send, resume and read history. Never `workspace_write`, `shell`, `tool_approvals` |
| Turn-taking | Hands-free: speech ends after 1.5 s without a new partial transcript → send → speak reply → listen again, until Stop | User choice. Apple's on-device recognizer has no end-of-speech event, so a silence timer decides |
| Echo | The mic is off while the reply is spoken; a tap during speech stops the voice and listens | Simplest way to never transcribe the phone's own voice |
| Off by default | Settings → Server → SSH: switch **Phone Talk over Tailscale** (default off), applied at the next server-core start | A listener on a server is a product decision the user turns on; matches the `LLMIDE_FEATURES` "next start" rule |

Not in this plan: Talk in the background or on the lock screen (needs the `audio` background mode and App Review notes), streaming speech sentence-by-sentence while the reply is still arriving, starting the server core after a server reboot (it starts when the desktop next connects; a user systemd unit is a later option), Talk through the desktop core, a language choice beyond the phone's own recognizer locale, Android.

## Open checks (before Task 1, the orchestrating session)

- [x] **Web search in `auto_read_only`.** Research needs it. Read `extension/llm_agent/` mode tool lists: if `auto_read_only` excludes the web-search/fetch tools, stop and ask the user (changing a mode's tool set is a security decision).
- [x] **The CLI on the server.** `connect-over-ssh.md` says turns use the server's Claude CLI when signed in with `claude login`. Confirm that a phone `chat.send` turn on an SSH core runs on that login (no `claude.apiKey` in the vault), by reading `providers/` dispatch for SSH cores.
- [x] **API version.** Task 1 changes who may call `/host-api/pin`; if the answer shape stays the same, no wire change. Task 2 adds no field. If either adds one: bump `SERVER_API_VERSION` and the three docs (memory `ci-state`).

## Global Constraints

- Work on `main` in the main working tree. Implementers and reviewers never commit, push, stash, reset or check out; the orchestrating session gates and commits (one concern per commit, Conventional Commits).
- Do not spawn sub-agents.
- Read `docs/explanation/invariants.md` (Server, Host API, SSH sections) before editing.
- Never log a PIN, token, redeem key or frame content.
- `ui/kit` building blocks and `invokeHost` only, per CLAUDE.md "One copy of shared code".

---

### Task 1: An SSH server core may pair a phone, with the redeem key as proof

**Files:** `extension/routes/host-api/http-routes.mjs` (the gate at the top of the handler), `extension/server/clone-redeem-key.mjs` (read only: `isCloneRedeemServerMode`, `currentCloneRedeemKey`, `redeemKeyMatches`), test `extension/tests/host-api-ssh-pairing.test.mjs` (new).

- [x] Write the failing tests first:
  - SSH server mode (`LLMIDE_SSH_SERVER=1`, redeem key set), JWT + correct `x-llmide-redeem-key` → `POST /host-api/pin` 200 with `{ pin, expiresAt, port, fingerprint, addresses }`.
  - Same, wrong key / missing key / key of the wrong shape → 403 `HOST_PROOF_REQUIRED`, constant-time compare (reuse `redeemKeyMatches`).
  - Not SSH server mode, correct-looking redeem key → 403 (the key is no proof on a local core).
  - `GET /host-api/devices` and `DELETE /host-api/devices/:id` follow the same rule.
  - A different `HOST_PROOF_REQUIRED` route (e.g. `/kb/issues/detail`) with the redeem key on an SSH core → still 403.
- [x] Gate: `hub` → role (unchanged); else `isCloneRedeemServerMode() && redeemKeyMatches(header, currentCloneRedeemKey())` → allowed; else `verifyBusHostProof` (unchanged). Audit a refused attempt as today.
- [x] `cd extension && node --test tests/host-api-ssh-pairing.test.mjs tests/host-api-*.test.mjs` green.
- [x] Review (Sonnet 5.5): no High/Medium. Adopted: the key counts only on a loopback, unproxied request (`isLocalCoreRequest`, moved from `server/auth-routes.mjs` into `server/clone-redeem-key.mjs` so both gates share it) and tests for hub, a proxied request and path tricks. Not adopted: a bucket on a wrong key (256-bit key, constant-time) and a pin-mint audit row (the proof path has none either).
- [x] Open checks result (2026-12-05): `WebSearch`/`WebFetch` are in the read-only built-ins (`llm_agent/sdk/engine.mjs` `V2_BUILTIN_ALLOWED_TOOLS`); phone turns run with `allowAmbientAuth: true` (`routes/agent-v2.mjs`), so with no vault key they use the server's `claude login`; no wire change in Task 1, no API bump.

### Task 2: The SSH core's v1 listener binds to Tailscale only

**Files:** `extension/server/host-api-listener.mjs`, `extension/routes/host-api/http-routes.mjs` (`pairingAddresses`), `extension/core/config.mjs`, test `extension/tests/host-api-listener-tailscale.test.mjs` (new).

- [x] Failing tests first (inject the interface list; no real network):
  - SSH server mode + TLS: binds each Tailscale address (IPv4 `100.64.0.0/10`, IPv6 `fd7a:115c:a1e0::/48`), never `0.0.0.0`/`::`.
  - SSH server mode, no Tailscale address → the listener does not start; `/host-api/pin` answers 409 `HOST_API_NO_TAILSCALE` with a sentence ("Tailscale is not running on the server").
  - A peer outside the Tailscale ranges is refused at accept (defence in depth, audit `peer_refused`).
  - `pairingAddresses` in SSH server mode lists Tailscale addresses only.
  - Local desktop and hub behaviour unchanged (`0.0.0.0:3016+`).
- [x] Implement with `os.networkInterfaces()` behind an injectable function; one helper `isTailscaleAddress(ip)` with its own unit test.
- [x] If a new error code reaches the wire: add it to `schema/http` fixtures and bump the API version (Open checks).

- [x] As built (2026-12-06): IPv4 only (one Tailscale IPv4; the phone's QR dials IPv4), so the IPv6 range is not bound. No Tailscale address → no listener, and `/host-api/pin` keeps `503 HOST_API_UNAVAILABLE` (no new code, no API bump) with a Tailscale sentence on an SSH core. The pin answer lists the one bound address. The address is read once at start: Tailscale started later needs a server-core restart. Tailscale in userspace-networking mode has no interface, so the listener does not start there (document in Task 6).
- [x] Review (Sonnet 5.5): no High. Adopted: leading-zero octets rejected (octal false positive), `tailscaleOnly` throws without a Tailscale bind address, the address is picked before the TLS identity is created, the Tailscale 503 sentence, `peer_refused` in `extension/CLAUDE.md`. Accepted gap: no real-socket test of a non-Tailscale peer (no Tailscale address on a test machine); the pure `upgradeRefusal` rule is tested and the user's real check covers it.

### Task 3: The desktop turns it on and shows the pairing QR in SSH mode

**Files:** `desktop/src-tauri/src/ssh_server_scripts.rs` (START env), `desktop/src-tauri/src/prefs.rs` (switch `sshPhoneTalk`, default false), a new host command `ssh_host_api_pin` / `ssh_host_api_devices` next to `local_login.rs` (Rust calls the server core through the forward with the session JWT + redeem key; registered in `lib.rs`, listed in `build.rs` COMMANDS, granted in `capabilities/default.json`), `ui/screens/settings/` (the switch under Server → SSH; Phone and browser card in SSH mode).

- [x] START passes `LLMIDE_HOST_API_TLS=1 LLMIDE_HOST_API_READ=1 LLMIDE_HOST_API_COMPOSE=1 LLMIDE_HOST_API_CHAT_CLEAR=1` only when `sshPhoneTalk` is on; never `WORKSPACE_WRITE`, `SHELL`, `TOOL_APPROVALS`. Rust test on the generated env both ways (extend the existing `START.contains` tests).
- [x] `ssh_host_api_pin`: refuses unless the link is SSH and verified; reads the redeem key the way `local_login.rs` does; `redirects(0)`; returns the pin answer. `cargo test --lib` for the refusal paths.
- [x] Settings: in SSH mode with the switch on, the Phone and browser card (made "unavailable" in `b5eb532f5`) shows the pairing QR from `ssh_host_api_pin` and the device list; with it off, the existing sentence plus "Turn on Phone Talk over Tailscale in Server settings". A toggle says it applies at the next server start (never restart the core by itself). Node tests in `ui/screens/settings/tests/`.
- [x] `make test-desktop` green.

- [x] As built (2026-12-06): the switch lives in Settings → Phone and browser (SSH mode), not Server. START's stdin header gains an optional third token (`VERSION NONCE 1|0`); only `1` adds TLS/READ/COMPOSE/CHAT_CLEAR. One host command `ssh_host_api_request {method, path}` (pin, devices, revoke only) takes the access token from the host's own chat binding (`ChatService::bound_token`), so the JWT never passes through Settings, and adds the redeem key itself. The pairing card in SSH mode hides the local-core capability switches and has no Offline/Chrome-extension parts.
- [x] Reviews (Sonnet 5.5, Rust and UI): no High. Adopted: token from the host instead of a new public `accessToken()` on the shell client; the switch waits for its saved value and a late load never overwrites a toggle; SSH mode skips the revoke dialog's sync lookup. Accepted: the token and key cross the loopback end of the SSH forward as owner sign-in already does.

### Task 4: The iPhone holds a second pairing, for Talk

**Files:** `ios_app/MyApp/Core/ConnectionStore.swift` (a key prefix; `""` keeps every existing key), `ConnectionService.swift` (one more instance), `AppModel.swift`, `MyAppTests/` (new test file).

- [x] Failing tests first: a store with prefix `"talk_"` reads and writes only its own UserDefaults keys and Keychain items; the default store's keys are byte-for-byte unchanged (migration safety); clearing one leaves the other.
- [x] Talk pairing uses the existing QR scanner (`QRScannerView`) and `host.auth.pair`; the device name from `host.hello` is shown ("Talk server: <name>").
- [x] The Talk connection never sends a `projectId`.

### Task 5: The Talk tab: hands-free voice loop

**Files:** `ios_app/MyApp/Features/Talk/TalkView.swift`, `TalkController.swift`, `SpokenText.swift` (new), `RootTabView.swift` (one tab), reuse `Features/Chat/SpeechRecognizer.swift` (add only what the loop needs: a partial-transcript callback), `MyAppTests/TalkControllerTests.swift`, `SpokenTextTests.swift`.

- [x] `TalkController` is a state machine with injected recognizer, sender and voice: `idle → listening → sending → speaking → listening … → idle`. Tests (fakes, no audio):
  - 1.5 s with no new partial ends the turn; an empty transcript does not send and keeps listening.
  - Stop from any state ends the turn: cancels the recognizer, `chat.cancel` on a turn in flight, stops the voice.
  - A tap while speaking stops the voice and listens.
  - A dropped connection during `sending` calls `chat.resume` with the same `requestId` once, then reports a spoken error ("The server did not answer").
  - The mic is never on while `speaking`.
- [x] `SpokenText`: Markdown to speech text: drop code blocks ("code omitted"), links to their text, headings and list marks removed, tables skipped. Tests on fixed inputs.
- [x] Audio session `.playAndRecord`, mode `.voiceChat`, `.defaultToSpeaker`; released on Stop and when the tab disappears.
- [x] UI: one large mic button with the state as its label (Listening… / Thinking… / Speaking… / Tap to talk), the live transcript and the last answer as captions, Stop. No text field. Server unreachable → one sentence: "Can't reach the Talk server. Is Tailscale on?"
- [x] `Info.plist` microphone and speech descriptions already exist; reword them to mention Talk if needed.
- [x] `xcodebuild test` (scheme MyApp) green; `make test-shared-protocol` green.

### Task 6: Docs and records

- [x] `docs/how-to/connect-over-ssh.md`: section "Phone Talk over Tailscale" (Tailscale on the server and phone, the switch, pair from Settings, the server core must be running: connect once after a server reboot).
- [x] `extension/CLAUDE.md` Host API bullet: the SSH pairing authority and the Tailscale-only bind.
- [x] `CHANGELOG.md`, `docs/superpowers/ROADMAP.md` (Now), ADR 0024 status: Accepted 2026-12-05 (done).
- [x] Memory `ssh-mode-no-host-proof`: the decision taken (pairing only, by redeem key).

- [x] As built (2026-12-06), Tasks 4–5: one iOS commit (AppModel joins the pairing and the tab). `TalkService` (TalkSender.swift) owns the Talk store, connection, `HostTalkSender` and the controller and is injected by AppModel. `chat.send` carries no mode (the core's default `auto_read_only`; only the `chat` capability needed) and no projectId; a turn ends after 90 s without a delta or done (and is cancelled on the host); `busy` gets its own sentence. Sending needs a device token; a failed pairing clears the Talk store. The silence timer arms on the first spoken words; two silent turns in a row go idle. Spoken text: tables only when a line starts with `|`, URLs read as "link", 1500-character cap. The Keychain round-trip test skips in an unsigned Simulator host (writes are refused there).
- [x] Reviews (Sonnet 5.5, three rounds on iOS): no High. Accepted: a desktop pairing QR is not rejected by the Talk scanner (harmless); approval prompts mid-turn are not answered (the 90 s timeout ends the turn); the watchdog and the pairing clear have no unit test (need an injected clock / a UI test).

## Gate (the orchestrating session)

- [ ] `make test`, `make test-desktop`, `make lint-ui`, `make regression`, `xcodebuild test`.
- [ ] A security review of Tasks 1–3 by a reviewer who is given the code, not this plan's conclusions.
- [ ] **Real check (the user):** Tailscale on the server and the iPhone; switch on; connect once, pair Talk from Settings; quit and shut down the desktop; ask a research question by voice and hear the answer; Stop; ask again after a 10-minute idle.

## Self-review

- Every user statement maps to a decision: CLI (server's `claude login`), mic only (no text field, hands-free), desktop off (SSH core outlives it), research not project (global chat, always the server), no VPS (own SSH server), Tailscale (bind + pairing addresses).
- The only new trust is the redeem key on two pairing routes of an SSH core; everything else reuses Host API v1 as built.
- Known limit stated: after a server reboot Talk is down until the desktop connects again.
