# Roadmap: Now, Next, Later

Last reviewed 2026-12-03, from three audits of that day: the self-improvement loop, production
readiness, and the repository root. This page is short on purpose. The full item list is
[MASTER-PLAN.md](MASTER-PLAN.md); everything only you can do is in [USER-NEEDS.md](USER-NEEDS.md) (ids `UN-nnn`).
Principle: professional quality over speed; no gate is shortened to hit a date.

## Where the system stands

- **Code health.** The core suite (6,100+ tests), the desktop suites and `make regression` pass. The repository root
  holds no build output, no database and no live secret; every script and Makefile target is referenced.
- **Self-improvement loop.** Capture, triage, the fix run, a sandboxed verify (macOS), your Apply click and the notes
  in `system/self-improvement/` all work. Since 2026-12-03 a fix that does not hold spends an attempt, Settings
  shows how many fixes held, came back or went to a person, and a Loop on the app's own checkout that ends on a
  failing check is recorded as an incident.
- **Extension release.** Version 2.3.0 everywhere (`package.json`, `manifest.json`, the `[2.3.0]` changelog section, the
  README badge), so a `v2.3.0` tag passes the release workflow's checks. No tag has been pushed.
- **Production.** No signed desktop release has ever been built. What blocks it is yours to supply (below), not code.

## Now

Waiting on you (nothing else can start the first signed release):

- **UN-115 / UN-073** Updater key pair: commit `desktop/release/updater.pubkey` and add the two updater secrets. The
  release workflow's preflight fails on every tag until the public key exists.
- **UN-071** Apple Developer ID certificate and notarisation credentials (the seven `MAC_*` secrets of the
  `desktop-release` environment).

Agent work that needs no decision:

- First signed macOS build once the secrets exist: run it, fix what the hardened runtime breaks (**UN-114** is the
  per-OS real-run checklist that follows).
- Make the tests that silently skip in CI fail there instead (`plan-pipeline` skips without `.skills`).

## Next

- **The LLM skeleton plan** ([plans/2026-12-03-llm-skeleton.md](plans/2026-12-03-llm-skeleton.md), proposed): model facts
  as data, budgets that follow the model, structured outputs, a prompt registry, a golden eval suite, and a loop that
  turns new models and SDK releases into measured proposals. It recommends keeping the Loop in this repo behind an
  enforced boundary until a second consumer exists. P0 (boundary) and P1 (model facts as data) are first.
- **Dependency audit follow-up.** `make dep-audit` and the weekly `dep-audit` workflow are blocking for npm and cargo.
  Open: one npm advisory with no fix (`cross-spawn` through the Claude Agent SDK, allowed in
  `scripts/dep-audit-allow.json` until 2027-01-15), and 11 cargo warnings in `desktop/src-tauri` (unmaintained
  `chrono`, `zbus`/`zvariant` family and `proc-macro-error`, unsound `glib` < 0.20, two yanked crates) that arrive
  through Tauri and the keyring and need upstream updates.
- **Third-party notices, second half.** `THIRD-PARTY-NOTICES.md` (`make notices`) lists every shipped npm and cargo
  package with its declared licence. Still to do before a public binary: ship the licence texts themselves, and
  confirm the three npm packages whose lockfile entry declares none (`ssh2`, `buildcheck`, `cpu-features`).
- **Self-improvement, closing the loop further:**
  - Run the Loop's Regression step on this repository in the app. Its `system/self-improvement/` folder (local: the
    repo ignores `system/`) holds three checks from the 2026-12-03 breakages.
  - Tune the meeting agent from its question thumbs (`/kb/agent/feedback`), which only a badge reads today.
  - Checked and not needed: retiring Self-Heal notes. A note is quoted only when its category comes back (newest five),
    and the file is capped at 256 KiB, so nothing stale is ever read.
- **Keep `THIRD-PARTY-NOTICES.md` current**: nothing runs `make notices-check` yet, so it goes stale when a lockfile
  changes.
- **Linux sandbox for Self-Heal verify** (macOS has one; Linux runs it unconfined and says so).
- **UN-070** Windows and Linux packaged runs. Neither packaged app has ever been started.

## Later

- **UN-080** App Store submission and **UN-081** Chrome Web Store listing.
- Hub: off-host backup set up by the installer (today it prints a reminder).
- Rolling generations for the core log (one previous run is kept today).
- Edited-migration refusal on desktop installs: today only production and hub cores refuse; a desktop core warns.
  Turning it on needs a decision, because installs that applied an early version of an edited migration would stop.

## Loose ends found on 2026-12-03 (yours to decide)

- `kb/.dev-secrets.json` in the ignored root `kb/` folder: keep it. The core still reads it as the fallback key file
  for a data folder that has none (`persistedDevSecrets` in `extension/core/config.mjs`), so deleting it could make an
  encrypted store unreadable.
- `deploy/vps/llmide-core.service`: its README already calls it the historical, disabled unit; nothing to do unless
  you want it gone.
- `marketing/` is deployed by hand, nothing checks it, and the repo does not record where it is deployed to or how.
