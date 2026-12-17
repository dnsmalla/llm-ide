---
title: Cross-cutting concerns
status: stable
---

# Cross-cutting concerns

> Orientation only. The authority is [`../spec/cross-cutting.md`](../spec/cross-cutting.md) (exact security controls, config matrix, build and deploy, invariants). The threat model is in [`security-model.md`](security-model.md); the full invariant catalogue is [`invariants.md`](invariants.md).

## Local-first posture

Nothing leaves the user's machine unless the user triggers a delivery action. Three controls carry this: the server binds to `127.0.0.1` (a non-loopback bind needs `LLMIDE_ALLOW_REMOTE=1`, and non-loopback `Host` headers are refused), per-user secrets sit in an encrypted vault, and generated code passes a guardrail scan before dispatch.

## One core, one database

The Chrome extension, the Tauri desktop app and the other clients all talk to the same Node core (`extension/`) and the same SQLite database (`LLMIDE_DB_PATH`). A schema migration, rate-limit change or new endpoint is one server change visible to every client.

## Build and run

The server needs Node.js 22 or later (`engines` in `extension/package.json`). `better-sqlite3` is a native module built against the running Node ABI, so do not swap Node versions between install and run. Setup: [`../how-to/run-the-server-locally.md`](../how-to/run-the-server-locally.md); desktop builds: [`../how-to/desktop-release.md`](../how-to/desktop-release.md).

## Invariants that cross subsystems

- **Per-row tenancy.** Every owned row carries `user_id`.
- **Single-writer SQLite.** One process writes the database; a second one risks corrupting the WAL.
- **Append-only migrations.** Numbered, applied once, never edited.
- **Stale-server detection.** `GET /health` advertises the API version so clients can tell when the server needs restarting.
