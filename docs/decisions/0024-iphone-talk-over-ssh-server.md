---
title: "0024. iPhone Talk runs on the SSH server core, reached over Tailscale"
status: accepted
date: 2026-12-05
amends: "0020 (with the desktop off there is AI for Talk when an SSH server core runs); 0023 (the SSH redeem key also authorises phone pairing on that core)"
---

# ADR 0024: iPhone Talk runs on the SSH server core, reached over Tailscale

**Status:** Accepted (user decision 2026-12-05). Plan: `docs/superpowers/plans/2026-12-05-iphone-voice-talk.md`.
**Builds on:** [ADR 0020](0020-box-encrypted-sync.md) (desktop off: snapshots and queued prompts only),
[ADR 0023](0023-local-owner-auto-signin.md) (the SSH server core's redeem key).

## Context

The user wants to talk to the claude CLI from the iPhone by voice only, for general research, also while the
desktop is shut down. They do not want an API key (cost) and do not want a VPS. Their phone uses Tailscale.

The CLI must run on a computer that is on. An SSH server core (`LLMIDE_SSH_SERVER=1`) keeps running after the
desktop app quits and runs turns through the server's `claude login`. But on 2026-12-04 we found that a phone
cannot use an SSH core: pairing needs the bus host proof, which only a core the desktop spawned locally can check,
and the SSH start script never turns on the Host API v1 listener.

## Decision

1. **Talk uses the SSH server core**, always, even when the desktop is on. Talk is research, not project work, and
   runs in the phone's global chat (`project_id ''`, mode `auto_read_only`).
2. **On an SSH server core only, `/host-api/pin` and `/host-api/devices*` accept the redeem key**
   (`x-llmide-redeem-key`, ADR 0023) in place of the bus host proof. The Rust host sends it through its verified
   SSH forward; the webview never holds it. No other host-proof route changes.
3. **The SSH core's v1 listener binds to its Tailscale addresses only** (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`)
   and refuses other peers. Without a Tailscale address it does not start.
4. **Off by default.** The desktop passes `LLMIDE_HOST_API_TLS=1` (with `READ`, `COMPOSE`, `CHAT_CLEAR`, never
   `WORKSPACE_WRITE`, `SHELL` or `TOOL_APPROVALS`) to the SSH core only when the user turns on
   **Phone Talk over Tailscale**; it applies at the next server-core start.

## Consequences

- **Positive:** voice research with the desktop off, on the user's subscription, with no public port and no new
  server. Host API v1 (pinned TLS, one-use PIN, device tokens, rate limits, audit) is reused as built.
- **Negative:** a listener now runs on the user's server while the switch is on. It is reachable from every device
  on the user's tailnet; the PIN and the certificate pin remain the gate.
- **Negative:** after a server reboot the core is down until the desktop connects again.
- **Neutral:** the other SSH-mode host-proof limits (Ship, Self-Heal, sync, bus approvals) stay as they are.
