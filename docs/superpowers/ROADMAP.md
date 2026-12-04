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
- **Production.** The first fully green signed release dry run passed on 2026-12-04 (desktop-release run 47259306564):
  macOS arm64 and x64 signed, notarised and stapled; Windows built, installed, smoke-tested and uninstalled; Linux deb
  and AppImage built and smoke-tested; latest.json with every updater signature verified, SHA256SUMS and both SBOMs.
  A real release needs only a version and a tag (below).

## Now

Waiting on you:

- **The first release:** choose its version (tauri.conf.json is still 0.0.0), add its `## [desktop-X.Y.Z]` section to
  CHANGELOG.md, then push the tag `desktop-vX.Y.Z`: the workflow builds, signs and creates a DRAFT GitHub Release that
  you publish by hand.
- **UN-115** Keep two offline copies of the updater key (`~/.llmide-desktop-updater.key`) and its password (keychain
  item `llmide-desktop-updater-key-password`). Losing them means installed apps can never update again.
- **`CENTRAL_SKILLS_TOKEN`** repo secret (read access to dnsmalla/agent-kit): with it, extension-ci checks the skills
  kit out at its pinned commit and the kit tests must run; without it they are skipped with a visible warning.

Done 2026-12-04: UN-071 (Developer ID certificate and notarisation through the team's App Store Connect API key; all
`desktop-release` secrets set), UN-073 (updater key pair, public key committed). Release fixes found on the way:
Windows core path (`\\?\`), node-gyp vs Visual Studio 2026, PowerShell archive paths, Git Bash rewriting a `/`
secret, the AppImage smoke stopping the runtime only, the arm64 build heap, a dev-secrets file in the stage, SBOMs.

Agent work that needs no decision:

- **UN-114** the per-OS real-run checklist on the signed build (a person clicking through each app).

## Next

- **The LLM skeleton plan** ([plans/2026-12-03-llm-skeleton.md](plans/2026-12-03-llm-skeleton.md)): P0-P6 are done. P7 (the
  Loop in its own repository) waits for its gate. Open measurements: the budgets switch
  (`LLMIDE_BUDGETS_FROM_MODEL=1`) changes only chat turns with very large inputs, so the golden set cannot judge it;
  it needs chat-engine eval cases first.
- **Dependency audit follow-up.** `make dep-audit` and the weekly `dep-audit` workflow are blocking for npm and cargo.
  Open: one npm advisory with no fix (`cross-spawn` through the Claude Agent SDK, allowed in
  `scripts/dep-audit-allow.json` until 2027-01-15), and 11 cargo warnings in `desktop/src-tauri` (unmaintained
  `chrono`, `zbus`/`zvariant` family and `proc-macro-error`, unsound `glib` < 0.20, two yanked crates) that arrive
  through Tauri and the keyring and need upstream updates.
- **Third-party licences.** `THIRD-PARTY-NOTICES.md` (`make notices`) and the licence texts in
  `THIRD-PARTY-LICENSES.md` (`make licenses`) ship inside the app's core folder, and the `notices` workflow checks
  both on every lockfile change. Open: 61 packages ship no licence file (listed with their declared licence) and the
  optional packages are listed without their text; review the list before a public binary.
- **Self-improvement, closing the loop further:**
  - Run the Loop's Regression step on this repository in the app. Its `system/self-improvement/` folder (local: the
    repo ignores `system/`) holds three checks from the 2026-12-03 breakages.
  - Tune the meeting agent from its question thumbs (`/kb/agent/feedback`), which only a badge reads today.
  - Checked and not needed: retiring Self-Heal notes. A note is quoted only when its category comes back (newest five),
    and the file is capped at 256 KiB, so nothing stale is ever read.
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
