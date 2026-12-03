# Roadmap: Now, Next, Later

Last reviewed 2026-12-03 at `67b36a535`, from three audits of that day: the self-improvement loop, production
readiness, and the repository root. This page is short on purpose. The full item list is
[MASTER-PLAN.md](MASTER-PLAN.md); everything only you can do is in [USER-NEEDS.md](USER-NEEDS.md) (ids `UN-nnn`).
Principle: professional quality over speed; no gate is shortened to hit a date.

## Where the system stands

- **Code health.** The core suite (6,100+ tests), the desktop suites and `make regression` pass. The repository root
  holds no build output, no database and no live secret; every script and Makefile target is referenced.
- **Self-improvement loop.** Capture, triage, the fix run, a sandboxed verify (macOS), your Apply click and the notes
  in `system/self-improvement/` all work. Since 2026-12-03 a fix that does not hold spends an attempt, and Settings
  shows how many fixes held, came back or went to a person.
- **Production.** No signed desktop release has ever been built. What blocks it is yours to supply (below), not code.

## Now

Waiting on you (nothing else can start the first signed release):

- **UN-115 / UN-073** Updater key pair: commit `desktop/release/updater.pubkey` and add the two updater secrets. The
  release workflow's preflight fails on every tag until the public key exists.
- **UN-071** Apple Developer ID certificate and notarisation credentials (the seven `MAC_*` secrets of the
  `desktop-release` environment).
- **The extension's release number.** `extension/package.json` says 2.3.0, `CHANGELOG.md` has no `[2.3.0]` section and
  the README badge says 2.0.0, so `release.yml` fails on a `v2.3.0` tag. Confirm the number; the section and badge
  are then an agent's job.

Agent work that needs no decision:

- First signed macOS build once the secrets exist: run it, fix what the hardened runtime breaks (**UN-114** is the
  per-OS real-run checklist that follows).
- Make the tests that silently skip in CI fail there instead (`plan-pipeline` skips without `.skills`).

## Next

- **Dependency audit.** No Dependabot, `npm audit`, `cargo audit` or `cargo deny` runs anywhere; CodeQL does. Needs your
  yes because Dependabot opens pull requests.
- **Third-party notices** for npm, cargo and the bundled Node (the repo is MIT; the bundle ships other licences).
- **Self-improvement, closing the loop further:**
  - Count a failed Loop regression stage as a Self-Heal incident, so the fix loop sees test failures and not only
    crashes.
  - Retire a Self-Heal note once its category has not come back for a set time, and mark a note superseded when a
    later fix covers it.
  - Use the chat's useful / noise feedback, which is stored today and read by nothing but a badge.
  - Use the mechanism on this repository itself: it has no `system/` folder, so nothing is learned here.
- **Linux sandbox for Self-Heal verify** (macOS has one; Linux runs it unconfined and says so).
- **UN-070** Windows and Linux packaged runs. Neither packaged app has ever been started.

## Later

- **UN-080** App Store submission and **UN-081** Chrome Web Store listing.
- Hub: off-host backup set up by the installer (today it prints a reminder).
- Rolling generations for the core log (one previous run is kept today).
- Edited-migration refusal on desktop installs: today only production and hub cores refuse; a desktop core warns.
  Turning it on needs a decision, because installs that applied an early version of an edited migration would stop.

## Loose ends found on 2026-12-03 (yours to decide)

- `kb/.dev-secrets.json` in the ignored root `kb/` folder is an old copy of the server secret that moved to the app
  data folder. Delete it after checking the app-data copy is the one in use.
- `deploy/vps/llmide-core.service` differs from the unit the desktop ships and its README calls it historical.
  Delete it or keep it marked as such.
- `marketing/` is deployed by hand and nothing checks it.
