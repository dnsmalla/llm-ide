# Packaging the Node core (Phase 0 measurements, T6 production sidecar)

Measured 2026-10-26 on macOS arm64, Node 22.23.1, release build
(`npm run tauri build -- --bundles app,dmg`).

## Result

The core ships as Tauri resources: an official, stripped, ad-hoc-signed `node`
binary plus a pruned copy of `extension/` (`scripts/stage-core.mjs` →
`resources/core`, mapped to `Contents/Resources/core`). `core_host.rs`
(`resolve_runtime`) uses it when running from a `.app` or with
`LLMIDE_POC_BUNDLED=1`, otherwise the repo checkout.

Verified with the release `.app` launched through Launch Services and
`LLMIDE_POC_FORCE_SPAWN=1`: the bundled server answered `/health` on :3457 in
**604 ms** (`core_ms_to_healthy`, `adopted:false`) and was gone after the app
quit.

## Sizes

| Build | `.app` | `.dmg` (UDZO) |
|---|---|---|
| Self-contained (bundled node + server + the Agent SDK's `claude` binary) | 386 MB | **160 MB** |
| Same, without the SDK's bundled `claude` binary | 147 MB | **67 MB** |
| Retired Swift app (`LlmIdeMac.app`, no node/server inside; removed 2026-11-06) | 37 MB | — |

Breakdown of the self-contained `.app`: `@anthropic-ai/claude-agent-sdk-darwin-arm64`
(the bundled `claude` CLI) 239 MB, `node` 86 MB, rest of `node_modules`
~45 MB (better-sqlite3 27 MB with all-platform prebuilds, @anthropic-ai/sdk
10 MB, @modelcontextprotocol/sdk 8 MB, …), server code 2.7 MB, Rust binary
12 MB, frontend assets included in the binary.

Plan §6 target is ≤ 150 MB per installer: the self-contained build misses it
(160 MB); the build that uses the user's installed `claude` meets it (67 MB).

## Node single-executable (SEA) — works, small win

An earlier spike (script removed; see git history) bundled `server.mjs` to one
CommonJS file with esbuild, injected it into the official node binary with
`postject`, ad-hoc signed. The server answered `/health` and prewarmed the
engine. Blockers worked around:

- SEA accepts CommonJS only; ESM entry rejected.
- Top-level `await` (server.mjs:1118 and three handler self-test guards) must
  be rewritten in the build copy.
- `zod` must stay external (bundled copy fails: "Class2 is not a constructor").
- `better-sqlite3` (native addon), the Agent SDK and `zod` load from disk via
  `createRequire` on the runtime root.
- Homebrew `node` cannot be used (links `libnode.dylib`); use the official
  tarball.

The bundle is 6.4 MB, but node (86 MB) and the SDK's `claude` binary still
ship, so SEA saves little. Not recommended for Phase 1.

## Recommendation for Phase 1

1. Ship node + pruned server as resources (this PoC's approach).
2. Do not bundle the SDK's platform `claude` binary; point the Agent SDK at
   the user's installed CLI (`pathToClaudeCodeExecutable`), which users have
   anyway for `claude login`. Fall back to downloading it on first run if
   missing. Installer ≈ 67 MB.
3. Prune `better-sqlite3` prebuilds to the target platform at staging time.

## Risks

- Developer ID signing + notarization of every nested executable (node,
  `better_sqlite3.node`, and the `claude` binary if bundled); hardened runtime
  entitlements for node (JIT).
- Per-arch builds (arm64 / x64) and a universal build double the size.
- Windows/Linux: same layout with `node.exe` / ELF node (staging and the Job Object / process-group code exist, see below); no measurements and no real packaged run yet.
- The `.skills` submodule is not staged; skill files the server reads at
  runtime must be added to `stage-core.mjs`.
- Updating the core means shipping a new app (no separate core updater yet).
- The `node_modules` prune in `stage-core.mjs` deletes docs/tests/`.md`/`.ts`
  files by name; only `/health` was smoke-tested here. T7 runs a real chat
  stream against the bundled core; Phase 1 should prune by allowlist.

## Enforcement of "do not bundle the SDK `claude` binary"

`scripts/stage-core.mjs` removes `@anthropic-ai/claude-agent-sdk-<platform>` after
`npm ci` and fails if any such package or a `claude` executable remains;
`scripts/check-core-deps.mjs` re-verifies the staged tree. Builds that still
need the bundled binary opt out with `LLMIDE_STAGE_ALLOW_SDK_BINARY=1` (never for a
release). The server finds the user's `claude` itself: `extension/providers/claude-path.mjs`
resolves it (`LLMIDE_CLAUDE_PATH`, the SDK's bundled binary if present, then PATH and
well-known per-OS install dirs, each validated with a `--version` probe) and the SDK engine
passes it as `pathToClaudeCodeExecutable`. When nothing is found the turn fails with an
`ENGINE_ERROR` telling the user to install Claude Code and run `claude login`. Still open:
a real packaged-app run on Windows and Linux (see "Production sidecar" below).

## Production sidecar (T6)

What the host guarantees about the Node core. Code: `src-tauri/src/core_host.rs`
(lifecycle), `workspace-core/src/proc_group.rs` (tree stop), `core_env.rs` (environment), `fsutil.rs`
(data dir); staging: `scripts/stage-core.mjs`, `node-runtime.mjs`, `node-pin.json`.

**Lifecycle.** The core starts on launch (a healthy `:3456` is NOT adopted in a release build: it is reported as
`core_status.foreign_core` and the app spawns its own core; adoption needs a debug build or
`LLMIDE_ADOPT_CORE=1`, and an adopted core is never supervised or killed). A supervisor thread watches the spawned core: child exit, and `/health` every 5 s
that must echo the launch nonce (3 consecutive failures = hung: the tree is killed). A crash or
hang restarts the core with exponential backoff (1 s doubling, cap 30 s, fresh nonce, first
free port of 3456..3459). `RestartPolicy`: 5 crashes inside 5 minutes is a **fatal** state
(`state: "failed"`, `fatal: true`); there is no restart loop and old crashes age out. A first
start that fails is reported as is, with no retry. Quit (`ExitRequested`/`Exit`, Ctrl-C, panic
hook, `Drop`) calls `shutdown()`: it cancels a pending restart, and a spawn racing the quit is
killed as soon as it lands (`closing` flag). Double launch is refused by the data-dir lock
(`flock` on unix, an exclusive open on Windows).

**Whole-tree stop.** The core is spawned as the leader of its own process group (unix) and
stopping sends SIGTERM to the group, waits 3 s for the leader, then SIGKILLs the group (also when
the leader exited but a member survives, e.g. after a crash). On Windows the child is put in a
Job Object with `KILL_ON_JOB_CLOSE`, so terminating it, or the host dying, kills Node and every
`claude`/git/MCP child. Limits: a grandchild that calls `setsid` leaves the group; a Windows
grandchild spawned in the milliseconds before the job assignment (std cannot spawn suspended) is
not in the job. Both are out of reach of node's own startup in practice. Tested with a fake
server that spawns grandchildren (`cargo test --lib`: quit, crash, hang, stubborn SIGTERM
ignorer, leader-already-gone).

**`core_status` (additive, no existing field changed).** New `state` value `restarting`; new
fields `restarts` (count), `restart_in_ms` (while restarting), `fatal` (bool), `claude`
(`unknown` | `found` | `missing`), `claude_source` (`env` | `bundled` | `installed`, never a
path) and `claude_notice` (the server's own install message when `missing`), and
`core_log_path` (the absolute path of the redacted failure log `core.log`, never its contents; the
file exists only after a failure). A consumer that switches on `state` must handle `restarting`.

**Data dir.** `llm-ide-desktop` under `~/Library/Application Support` (macOS),
`%LOCALAPPDATA%` (Windows) or `$XDG_DATA_HOME`/`~/.local/share` (Linux); override with an
absolute `LLMIDE_DESKTOP_DATA_DIR`. It deliberately does not follow the bundle identifier
(`app_data_dir()` would move when the PoC identifier changes) and does not collide with the Mac
app's `llm-ide/system`. The core runs with `LLMIDE_DATA_DIR` and `LLMIDE_DB_PATH` both set to
`<data>/core` / `<data>/core/data.db`; the explicit DB path makes the server's repo-kb to
data-dir boot migration a no-op, so a run from a checkout can never MOVE the live `kb/data.db`.
See [docs/how-to/desktop-core-lifecycle.md](../docs/how-to/desktop-core-lifecycle.md) for the
import path from the Mac app.

**Environment.** The child gets `env_clear()` plus an allowlist (`core_env.rs`: HOME/USER,
locale, temp dirs, Windows profile vars, proxy and CA variables, `LLMIDE_CLAUDE_PATH`,
`LLMIDE_FEATURES`), the two secrets, and the `LLMIDE_*` the host sets. `ANTHROPIC_*`, provider keys,
`NODE_OPTIONS`, tokens never reach it. `PATH` is the host's own, plus the `claude` install dirs
that `extension/providers/claude-path.mjs` searches (`~/.claude/local`, `~/.local/bin`,
Homebrew, `~/.npm-global/bin`, nvm; Windows `%APPDATA%\npm`, `%LOCALAPPDATA%\Programs[\claude]`),
the OS system dirs, and the bundled node's dir last (so an npm-installed `claude` with an
`env node` shebang finds a node; the user's own wins). Keep `core_env::well_known_dirs` and
`claude-path.mjs` in step.

**Finding `claude`.** A GUI app has a minimal PATH, so after the core is ready the host runs the
server's own `claude-path.mjs` (`resolveClaudeExecutable`) under the core's node and environment
and reports the result in `core_status.claude*`; while missing it re-checks every 30 s, so
installing Claude Code is noticed without a restart. A probe that cannot run reports `unknown`,
never `missing`. `LLMIDE_CLAUDE_PATH` in the host's environment is passed through; there is no
host settings file for it yet.

**Packaged Node.** `stage-core.mjs` takes `--target darwin-arm64|darwin-x64|win32-x64|linux-x64`
(default: this machine; the release workflow stages each target on a native runner). It
downloads the version in `scripts/node-pin.json` (Node 22 LTS) from nodejs.org and requires the
archive's SHA-256 to equal both the repo pin and the line in nodejs.org's `SHASUMS256.txt`
(fail closed; the SHASUMS signature is not checked). Only the `node` executable and its LICENSE
are copied: npm, npx, corepack, headers and docs never ship. Homebrew/distro node is never used;
`LLMIDE_NODE_BIN` remains an offline dev override for the host target only and is refused when
`LLMIDE_STAGE_RELEASE=1`. better-sqlite3 13 ships N-API prebuilds for every target inside the
package (`prebuilds/<platform>-<arch>.node`), so nothing is built or `prebuild-install`ed and no
ABI match with the pinned node is needed; staging keeps only the target's file and fails if it is
missing. `scripts/check-core-deps.mjs` loads the staged `.node` under the STAGED node (in-memory
open) along with the other runtime modules; `scripts/smoke-core.mjs` starts the staged core as the
host does (cleared env, nonce, secrets, data dir), checks `/health`, the nonce echo, the DB
location, the claude probe, then stops the group and asserts nothing survives.
`desktop-release.yml` (unsigned on a manual dry run, signed on a tag) runs stage + check + smoke on macOS arm64,
macOS x64, Windows x64 and Linux x64 before building.

**Verified here (macOS arm64, 2026-10-31):** pinned node download and hash check, stage, 6/6
dependency check, `smoke-core` (health 518 ms, nonce, DB, probe, clean stop), the real launcher
end to end (`cargo test --lib real_staged_core -- --ignored`, 698 ms to healthy, claude found),
79 cargo tests. **Not run:** any Windows or Linux execution (the Job Object code, `node.exe`
staging, `taskkill` smoke path, the Windows exclusive-open lock and the workflow matrix were only
type-checked or read), a signed or Finder-launched macOS run of the new supervisor, macOS x64.

## Secrets

The JWT secret and vault key live in the OS credential store and reach the sidecar through its environment only; see [docs/how-to/desktop-secret-store.md](../docs/how-to/desktop-secret-store.md).

## Project open, tray and notifications

**Project open** (`src-tauri/src/project.rs`). The host opens the native folder dialog
with `rfd` 0.17.2 (pinned). `rfd` rather than `tauri-plugin-dialog` because the host
runs the dialog itself: the webview gets no `dialog:*` or fs permission and never
supplies a path (`project_open`, `project_open_recent <index>`, `project_active`,
`project_recent`). The pick is canonicalised (symlinks resolved), required to be a
folder, and refused if too broad: a Rust mirror of `isTooBroadRoot` +
`isTooBroadTrustRoot` in `extension/core/broad-root.mjs` (`/`, home, system trees,
volumes, other users' homes, temp dirs, Documents/Desktop/Downloads themselves,
Windows drive/Users/Windows/Program Files, UNC share roots). Keep the two lists in
step. The accepted root is the one `read_graph_file` uses (`graph_file::project_root`
prefers it over the `LLMIDE_POC_*` env fallbacks). The Node sidecar is spawned without a
workspace env today, so it does not yet follow the active root; `project::active_root()`
is the hook for that. Recent projects: at most 10 paths in
`<app data dir>/recent-projects.json` (no secrets), re-validated on every load.

**macOS.** `Info.plist` keeps the `NSDesktop/Documents/DownloadsFolderUsageDescription`
strings, so a Finder-launched app gets a TCC prompt for those folders. The app is not
sandboxed. A Mac App Store / sandboxed build would additionally need the
`com.apple.security.files.user-selected.read-write` entitlement and
`com.apple.security.files.bookmarks.app-scope`: the folder chosen in the dialog is only
reachable for the current launch, so the host must store a security-scoped bookmark
(`NSURL bookmarkData` with `.withSecurityScope`) next to each recent entry and call
`startAccessingSecurityScopedResource` when reopening it. Not implemented; recent
entries rely on normal filesystem access.

**Tray and notifications** (`src-tauri/src/tray.rs`, `src-tauri/src/notify.rs`). Tauri `tray-icon` feature plus
`tauri-plugin-notification` 2.8.1 (pinned), used from Rust only: no `notification:*` permission is granted and `check-capabilities` forbids it.
Tray menu: backend status (+ "Recording"), approvals waiting (opens Chat or the inbox), Show window, the active
project (label), Start/Stop live capture (macOS), Pause/Resume sync, Quit; left-click toggles the window. The count
also shows beside the menu-bar icon (macOS, Linux) and in the tooltip (Windows). Close-to-tray is off by default
(`tray-settings.json`) and refused without a tray icon. Notifications: the webview calls `notify_user(kind, key?,
count?)` with a kind from a fixed table (approvals, Loop / Auto Task / graph / Doc Gen done or failed, sync
attention); the host raises `update_ready` and `core_down` itself. The host writes every word (generic, ≤ 80
chars, no content, paths or names), skips a kind whose Settings switch is off (`prefs.json` `notifications`) or
whose place the focused window already shows, shows each de-dup key once and at most one per kind per 10 s. The
plugin reports no click on desktop, so the last notification's route is handed to the window when it next gains
focus or opens from the tray (2 min). A 2 s in-memory watcher keeps the tray in step and notices the backend going
down. There is no auto-start.

Per-OS caveats:

- **Linux**: the tray needs `libayatana-appindicator3-1` (a deb dependency; the `-dev` package is in every CI apt
  step). GNOME needs the AppIndicator extension, otherwise the tray is absent, the app runs without it (close-to-tray
  stays off), and Settings > General > Notifications says so. Tray menus do not receive left-click events on most
  Linux hosts. Notifications use D-Bus; without a notification daemon they are dropped silently.
- **Windows**: notifications from an unpackaged exe show under the exe's name; an installed (NSIS) build with an AppUserModelID is needed for correct attribution.
- **macOS**: the first notification triggers the system permission prompt; the lock screen shows the app name only
  unless the user allows previews. Clicking a notification activates the app; the Dock reopen handler shows a window
  hidden to the tray. The menu-bar icon is a color icon unless a template image is supplied (icon polish open).

## Host prefs, neutral folder pick and trust confirmation

**`prefs.json`** (`src-tauri/src/prefs.rs`, `get_prefs` / `set_prefs`). Bounded (16 KB), atomic, 0600, in the
data dir. Strict typed schema: unknown keys and bad values are refused at deserialisation; an unreadable,
oversized or hand-edited file means the defaults. Keys: `ltaMode` (`off` default | `shadow` | `on`), `router`,
`cap`, `compress`, `learn` (token-affecting, default OFF; `cap` and `compress` are stored only while `router`
is on), `terminal` (default on), `theme`. The file is read once at launch (`prefs::init`, before the core is
spawned); a change applies at the NEXT start and `restartNeeded` says so. What each does:

- router/cap/compress/learn become `LLMIDE_ROUTER`, `_CAP`, `_COMPRESS`, `_LEARN` for the SPAWNED core, only as
  the exact value `on` (`extension/core/router-flags.mjs`). The core's environment is scrubbed, so the host's own
  environment cannot turn them on; an adopted core keeps its own.
- `terminal` off removes `terminal` from the host's Terminal gate and from the `LLMIDE_FEATURES` the core gets
  (the explicit list of every other feature; `FEATURE_KEYS` in `prefs.rs` is pinned to `config.mjs` by a test).
- `ltaMode` is not read by the core (in the Mac app it is a UserDefaults key too): the host's chat archive uses it
  (`ArchivePolicy`): off = no quit archive and the start sweep only forwards pending deletes; shadow = verify and
  record receipts, never purge; on = the full verify, receipt, purge.
- `theme` is mirrored from the webview and used at boot only if the webview's own storage lost the choice.
There is no `tools` host switch: "tools on provider models" is a core setting (Settings > Model routing).

**`pick_folder`** (`source_pick.rs`) opens the native folder dialog and changes no state (not the project, not the
notes folder). It returns an opaque single-use token and the folder name; `pick_folder_redeem(token)` releases the
canonical path once, within two minutes (8 tokens at most). The choice is validated like a project root
(`project::validate_root`, too-broad refusal). One dialog at a time, rate limited.

**`trust_confirm(path)`** (`confirm.rs`) is the native, default-Cancel confirmation for trusting a folder. The text
is fixed and names the folder (control and bidi characters removed, capped); the page cannot change the text,
only name the path (absolute paths only). Used by the chat trust banner (`nativeConfirm`) and Settings > Extensions
trust. On accept it returns the shown path and a single-use token for it, which a host-started core needs before it
stores the trust. In SSH server mode the folder is resolved on the server (the helper's folder check) and the text
says the programs run there; in Remote server mode the page does not call it and uses its in-page confirmation, as a
browser does. `bypass_confirm` is unchanged.

**Shell exit.** `pty_spawn` takes a second channel, `on_exit`: after a shell's last output batch is delivered it
fires once, so a tab reads "(exited)" at once.

## macOS app build (`scripts/build-desktop-mac.sh`)

`scripts/build-desktop-mac.sh [--dmg] [--skip-checks] [--no-smoke] [--verbose] [--rebuild]` builds `LLM-IDE.app` for this Mac. Steps, each
idempotent: `npm ci` in `ui/kit`, `desktop` and `graph-kit/web` when their lockfile is newer; `stage-core.mjs --target <host>` with
`LLMIDE_STAGE_RELEASE=1` (pinned, hash-checked official Node, production deps, no SDK `claude` binary, staged-tree
verifier); `check:security`; `tauri build --bundles app` (runs `npm run build` itself); ad-hoc `codesign --force
--deep --sign -` then `codesign --verify --deep --strict`; `scripts/verify-bundle.mjs` (layout, node present and
executable, `server.mjs`, no `claude` executable or SDK package, no `.db` / `.pre-move` / secret files via the
staged-tree verifier run on the bundle's own copy, Info.plist: `CFBundleIdentifier` `com.llmide.desktop`
(distinct from the Swift app's `com.llmide.macapp`), `CFBundleName` `LLM-IDE`, the three folder usage
descriptions); `smoke-core.mjs` against the core inside the app (`LLMIDE_CORE_DIR`); optional `.dmg` with
`hdiutil` (no Finder scripting, so it works headless). Output:
`desktop/src-tauri/target/release/bundle/macos/LLM-IDE.app`. It never launches the app.

Output and log: each step prints one line (plus up to 5 `warning` lines the step logged); the full output goes to
`desktop/src-tauri/target/build-desktop.log`. `--verbose` (or `LLMIDE_BUILD_VERBOSE=1`) streams everything instead.
Lock: `desktop/resources/.build-desktop.lock` allows one build per checkout (every build restages
`desktop/resources/core`); a lock whose pid is gone is taken over, and Ctrl-C or SIGTERM stops the running step's
process tree and removes the lock.
Reuse: the ~2 min `tauri build` step is skipped ("unchanged, reused") when `desktop/scripts/app-build-key.mjs`
(tracked and untracked sources outside `docs/`, `extension/`, `web/`, ..., graph-kit, build env, toolchain) equals BOTH
the stamp `target/.app-build-key` and `Contents/Resources/build-key.txt` inside the bundle, so a bundle swapped in
by the in-app feature rebuild is never mistaken for the normal one. The core is not part of the key: it is
restaged and re-copied into the bundle on every build, then the bundle is re-signed and re-verified.
`--rebuild` (or `LLMIDE_FORCE_REBUILD=1`) always rebuilds.
Deps cache: `stage-core.mjs` keeps the pruned production `node_modules` in `desktop/resources/.deps-cache`, keyed by
the extension lockfile, the stage scripts, the SDK-binary setting and the node/npm versions; `LLMIDE_STAGE_NO_CACHE=1`
bypasses it.

Signing: ad hoc, no hardened runtime, no entitlements file. That is what a locally built app needs. A Developer ID
signature with the hardened runtime and notarization additionally needs `com.apple.security.cs.allow-jit` (the bundled node JITs;
`release/node-entitlements.plist`), and each nested executable, including `better_sqlite3.node`, signed with the
same identity, so `disable-library-validation` stays out ([desktop-signing-decisions](../docs/how-to/desktop-signing-decisions.md)).
Ad-hoc identity changes with every build, so macOS asks again for keychain and folder access after a rebuild.
Quarantine: a build made here has none; a copied or downloaded app needs
`xattr -dr com.apple.quarantine /Applications/LLM-IDE.app`. Run it with [RUN-ON-MAC.md](RUN-ON-MAC.md).

## Host commands for the screens (links, attachments, Bypass, reveal)

Five small host commands, each with its own `allow-*` grant (no opener, dialog, shell, fs or clipboard plugin permission). Shared pieces live in `src-tauri/src/confirm.rs`: a rate limiter, a one-line sanitiser (control and bidi characters dropped) and a native confirm whose DEFAULT button is Cancel (rfd custom buttons, Cancel listed first; only the exact accept label counts, any other result is a refusal). The webview cannot prove a user gesture, so these dialogs are the mitigation.

- **`open_external_url(url) -> bool`** (`os_open.rs`). http/https/mailto only, parsed with the `url` crate (2.5.9, already in the lock through tauri; MIT OR Apache-2.0). Refused: whitespace/control/backslash/bidi characters, over 2048 bytes, userinfo, no host, `localhost`, single-label and intranet names (`.local`, `.internal`, `.lan`, `.home.arpa`, ...), numeric TLDs, and IP literals in loopback/private/link-local/CGNAT/multicast/documentation/reserved ranges including IPv4 hidden in IPv6 (mapped, compatible, NAT64, 6to4, Teredo); decimal/hex/octal IPv4 forms are normalised by the parser first. mailto keeps only to/cc/bcc/subject/body (an `attach=` key can attach a local file). 500 ms gap and 30 per minute; the first open per host per app session asks in a native dialog showing the host and the full address, `false` = declined. Known gap: a public name that resolves to a private IP (DNS rebinding) is not detectable without a lookup; the dialog is the control. OS invocation, no shell, fixed program, args array, env scrubbed with `pty::shell_env`, stdio closed, child reaped on a thread: macOS `/usr/bin/open <url>`; Windows `%SystemRoot%\System32\rundll32.exe url.dll,FileProtocolHandler <url>`; Linux the first existing absolute `xdg-open` (`/usr/bin`, `/bin`, `/usr/local/bin`; no PATH search).
- **`reveal_in_os(relPath)`** (`os_open.rs`). Path relative to the active project root, validated by `fs_ops::resolve_existing` (no `..`, canonicalised, must stay inside the root, symlink escapes refused; `""` is the root). macOS `/usr/bin/open -R <path>`; Windows `explorer.exe /select,"<path>"` as one raw argument (verbatim `\\?\` prefix stripped); Linux opens the PARENT FOLDER only, never the file. 300 ms gap, 60 per minute.
- **`attach_pick_files()` / `attach_read(handle, offset, len)` / `attach_release(handle)`** (`attach.rs`). The host runs the multi-file dialog and returns `{ files: [{ handle, name, size, mime }], rejected: [{ name, reason }] }`: never a path. Each pick is canonicalised once, opened `O_NOFOLLOW | O_NONBLOCK` and `fstat`ed (regular files only; devices, FIFOs, sockets, directories refused unread); the handle owns the open descriptor, so a later path swap changes nothing. Reads are positional, at most 4 MiB, never past the size recorded at pick time. Limits: 25 MB per file, 100 MB total, 64 handles, 20 files per pick; handles expire after 30 minutes, on release, on page reload and at quit. Nothing logs file names. Mime comes from the extension only.
- **`bypass_confirm(summary?) -> bool`** (`confirm.rs`). Native modal, default Cancel, fixed template with the capped single-line summary shown as a quoted detail; rate limited, one at a time. The chat screen must fail closed without a `true`.
- **Source Control: branch delete, tag create, stash** (`git_scm.rs`, local only, through the same root-confined `git` runner; destructive ones share `git_discard`'s native dialog guard, one dialog at a time, rate limited, text built by the host):
  - `git_branch_delete(name, force)` (`allow-git-branch-delete`): validated plain branch name; refuses the current branch and one checked out in any worktree (read at execution time); `force:false` returns `{status:'not_merged', tip, unique_commits}` without asking or deleting, else native confirm then `git branch -d`; `force:true` native confirm naming the tip and the commits lost, refused (`changed`) if the tip moved during the dialog, then `-D`.
  - `git_tag_create(name, message?, target?)` (`allow-git-tag-create`): `check-ref-format` name, never `-f` (an existing tag is `exists`), target HEAD / branch / tag / commit id resolved to a commit; a message (2 KB, stdin) makes it annotated and needs the configured identity; signing forced off; no config write.
  - `git_stash_list()` (`allow-git-stash-list`): newest first, at most 100, each `{index, hash, message}`.
  - `git_stash_push(message, include_untracked)` (`allow-git-stash-push`): no paths; `-u` never `--all` (ignored files stay); the only call that turns off `GIT_LITERAL_PATHSPECS` (`Opts.glob_pathspecs`), because `-u` silently skips untracked files under it.
  - `git_stash_apply(index, hash)` / `git_stash_pop(index, hash)` / `git_stash_drop(index, hash)` (`allow-git-stash-apply` / `-pop` / `-drop`): the entry must still be at `index` with that commit, checked before and after the dialog (`changed` otherwise); pop and drop ask natively; conflicts are left in git's state and reported plainly.
- **Source Control: merge, amend, discard all** (`git_scm.rs`, local only, same runner and native dialog guard as above):
  - `git_merge(req: {name, mode?})` (`allow-git-merge`): merges a local branch into the current one. `mode` is `ff` (default: fast-forward when git can, as the Mac's plain merge) or `no_ff`. Refuses `dirty` (any uncommitted or untracked entry, with the count), an operation in progress (`in_progress`), a detached HEAD, the current branch, a branch already contained (`up_to_date`), a missing identity (`identity_missing`, before the dialog). The dialog names both branches and whether it fast-forwards or creates a merge commit; both tips are re-checked after it (`changed`). Returns `{status:'merged', hash, fast_forward}` or `{status:'conflicts', paths, truncated}` (200 paths); on conflicts git's merge state stays in place. Hooks never run, signing is off, the identity comes from the user's git config.
  - `git_merge_abort()` (`allow-git-merge-abort`): only when `MERGE_HEAD` exists (`not_in_progress` otherwise); native confirm, because the files go back to their pre-merge state.
  - `git_commit_amend(req: {message?, force})` (`allow-git-commit-amend`): amends HEAD with the staged changes and an optional message (64 KB, blank keeps the old one; `nothing_to_amend` when neither). `no_commits`, `in_progress`, unmerged files refused. A commit reachable from a remote-tracking ref returns `already_pushed` unless `force` is sent; that second call shows a native dialog that says the commit is on a remote and a later push needs a force push. The author is kept, the committer is the user, nothing is signed. The dialog names the commit (short hash and subject); the HEAD and staged list are re-checked after it (`changed`).
  - `git_discard_all(req: {include_untracked})` (`allow-git-discard-all`): resets tracked paths to HEAD, staged and unstaged, as two `git restore` calls (unstage first, so a staged new file is left on disk as untracked, never deleted by git). With `include_untracked` the untracked FILES (listed one by one with `ls-files --others --exclude-standard`, so an ignored file inside an untracked folder and a nested repository at any depth stay; folders themselves stay) and staged new, renamed or intent-to-add files, once unstaged, go to the Trash through `delete_with`/`OsTrash`, never `git clean`, never ignored files (a force-added ignored file stays, as on the Mac). Only the repository's own ignore rules apply: the runner does not read the user's global excludes file. Refuses `no_commits`, `in_progress`, `conflict`, `nothing_to_discard`, `too_many` (more than 2,000 items, checked before the dialog), and a submodule with changes. Symlinks, nested repositories and names with control characters are left in place and counted in `skipped`; a refusing Trash does the same. The dialog states the counts and the Trash choice; the plan and every affected file's fingerprint are checked again after it (`changed_since_confirm`).
- **No clipboard command.** `navigator.clipboard` works in the Tauri webview; adding `arboard` would add a native dependency for no gain.

Not verified: any of the dialogs in a real window (macOS, Windows or Linux), the Windows and Linux opener invocations (unit-tested as argument lists only), Windows `seek_read` and the `\\?\` stripping, and that Return/Esc pick Cancel on every rfd backend (macOS NSAlert default is the first button; GTK/portal and Windows not run).

## Security hardening of the host (post-review)

An independent review of the Tauri host drove these changes (all covered by tests; none of the GUI paths was run in a window here).

- **Terminal is gated in the host** (`pty.rs`). `pty_spawn`/`pty_write` need (1) the Terminal feature enabled in the host's own `LLMIDE_FEATURES` (unset/empty = all, same rule as the Mac app and server; the key is `terminal`), and (2) the user's approval in a native confirm dialog (`rfd`, run by the host, default deny) once per page load. A "No" is remembered until the page reloads; a reload or window close revokes consent and kills every shell. The shell runs with a scrubbed environment (no `LLMIDE_*`, `MEETNOTES_*`, `ANTHROPIC_*`, provider keys, or any variable named like a secret) and starts in the active project root (else `$HOME`; the repo root only in debug builds).
- **Core identity** (`core_host.rs`). A spawned server gets a per-launch random nonce (`LLMIDE_CORE_NONCE`, 32 bytes hex) and echoes it as the `x-llmide-nonce` header on `/health` (additive; the JSON body and schema are unchanged, no API version bump). The host never trusts a /health that lacks the nonce (a squatter on the port is rejected), tries ports 3456..3459, skips busy ones, and never follows HTTP redirects. A foreign `:3456` server is not adopted (the release CSP `connect-src` allows 3456-3459 and the trust gate refuses credentials to unverified cores, so adopting it made every request fail as "Cannot reach the core."); the host reports it additively as `core_status.foreign_core {port, detected, pid?, command?, notice}` (best-effort `/usr/sbin/lsof -nP -iTCP:3456 -sTCP:LISTEN -Fpc`, scrubbed env, 2 s budget, never any signal), and if all of 3456..3459 are busy the state is `failed` with `error_code: "ports_busy"` and `ports_tried`. The shell shows plain-language hints with a text-only command to copy and decorates NETWORK errors with the core status (`describeCoreError` in `ui/screens/shell/index.ts`). An **adopted** `:3456` server (opt-in) cannot be verified (nothing shares a secret with it): `core_status` reports `trust: "adopted_unverified"` plus a `notice`, the status bar shows "adopted (unverified)", and the host sends it nothing credential-bearing. A same-user proof (a nonce file written by a server the host did not spawn) would need a server-side writer and is not built.
- **Command-bus host proof** (`host_approval.rs`, `host_bus_proof`; review finding H1). The `/health` nonce above is identity only: it is served unauthenticated, so it is never a credential. The desktop class on the command bus is proven by a SEPARATE secret, `proof = hex(HMAC-SHA256(approval_key, "bus-host-proof/v1"))`, derived from the per-launch `LLMIDE_HOST_APPROVAL_KEY`. The host command `host_bus_proof()` returns it to the main window only (label check, one capability entry `allow-host-bus-proof`) and only while the core is `ready` and `spawned` (else `null`). The shell (`ui/screens/shell/bus-proof.ts`) keeps it in memory, and the core client (`core.ts`, option `hostProof`) adds `x-llmide-client: desktop-ui` and `x-llmide-host-nonce: <proof>` to authenticated requests of a trusted core only (never `auth: false` routes, never an adopted core). It is a bearer secret equal in power to the Bypass key for bus approvals (approve, deny, list approval nonces, enable kinds): treat like a password. With `LLMIDE_HOST_APPROVAL_KEY` unset the core lets nobody prove host. The Swift host must compute the same HMAC (spec: `docs/spec/command-bus.md` section 1.4).
- **Private state.** The spawned core's DB lives in `<app data dir>/core/poc.db` (dir created 0700, symlink and foreign-owner refused), not under the temp dir. `recent-projects.json`, `tray-settings.json` and `repo-config.json` (the saved repository list, no tokens) are bounded, written atomically with mode 0600. A lock file (`instance.lock`, `flock`) allows one app instance per data dir so two first-run instances cannot overwrite the keychain secrets.
- **Errors.** `core_status.error` is a fixed message; the last core output, with secrets and long opaque tokens redacted, goes to `<app data dir>/core.log` (0600) only.
- **Graph read.** `read_graph_file` opens the file once (`O_NOFOLLOW`), checks the real path from the descriptor (`F_GETPATH` / `/proc/self/fd`) is still `<root>/**/graph.json`, `fstat`s that descriptor and reads from it (32 MB cap); the root is re-checked against the too-broad list every call. Release builds have no env/default root fallback: nothing is readable until a project is opened.
- **Webview.** CSP adds `base-uri/form-action/object-src/frame-ancestors 'none'`, `freezePrototype` is on, and the dev server origins moved to `devCsp` (the release CSP's only `127.0.0.1` entries are the core's ports 3456-3459 in `connect-src`, which `scripts/check-csp.test.mjs` pins; it has no dev-server origin). A navigation guard plugin blocks any navigation off the app's own origin. `freezePrototype` can break a library that mutates built-in prototypes; if a GUI run shows that, fix the library, do not drop the flag. **Monaco does exactly that** (it assigns `toString` on plain namespace objects in `keyCodes.js`, `severity.js`, `markers.js`, `instantiation.js` and `InlineSuggestAlternativeAction.js`, which throws under a frozen `Object.prototype` and left the Explorer with "The editor could not load"). The fix is `desktop/scripts/monaco-freeze-patch.ts`, applied by a Vite/esbuild transform in `vite.config.ts`: those five assignments become `Object.defineProperty(...)`. `scripts/monaco-freeze-patch.test.mjs` reads the installed Monaco files and fails if an upgrade adds another assignment.
- **Build gates.** `check-capabilities` no longer fails open (it compared `import.meta.url` to `file://argv[1]`, false for paths with spaces or a symlinked prefix), allowlists `core:*` permissions, rejects unknown permissions and `#[cfg]`-gated handlers. `stage-core` copies only `.mjs/.json/.sql` under `kb/`, drops symlinks, and re-walks the finished stage failing on `*.db*`, `*.pre-move`, `*.bak`, `.dev-secrets*`, `server.log`, `backups/`, secrets, non-source files under `kb/` and any symlink leaving the tree (`scripts/stage-filter.mjs`).
- **Too-broad roots** now also refuse `~/.ssh`, `~/.aws`, `~/.gnupg` (and anything inside), `~/.config` itself, `/proc`, `/dev`, `/sys`, `/boot` (and inside), `/root` itself and the `/private/var/folders/xx/yyyy[/T]` temp roots; Rust (`project.rs`) and `extension/core/broad-root.mjs` stay in step.
- **Server side.** git/npm/skills helper children spawned by `llm-sources/registry.mjs`, `kb/install-project-skills.mjs` and `llm_agent/sdk/updater.mjs` use `core/child-env.mjs` (`scrubbedChildEnv`): no `LLMIDE_*`, `MEETNOTES_*`, `ANTHROPIC_*` or provider keys; PATH, HOME, proxy and locale pass through.
- Notifications carry no webview text at all (a kind, an opaque key and a count). The webview has no command that returns the JWT secret or the vault key (the old `secrets_status` was removed in the dead-code cleanup). Its keychain access is limited to the hub and local-login commands, which return a refresh token and never a password; the local login (`local_login.rs`) is used only with the local core this host spawned and verified. See `docs/how-to/desktop-secret-store.md`.

## Security hardening round 2 (compromised-webview review)

Threat model: a compromised webview (XSS through model output) that holds the `main` window's grants and a core JWT. A second independent review of the Rust host drove the changes below, one commit per finding; each has tests.

- **`.git` is never writable from the webview (F1).** Every `fs_ops` mutator (write, create, rename source AND target, delete, and so `notes_write`) refuses any path with a `.git` component (any case, NTFS trailing dots/spaces and `GIT~1`, HFS ignorable code points), also when it is reached through a symlink (`protected_path`). `.gitignore`/`.gitattributes` stay ordinary files.
- **Git config is an allowlist, not a denylist (F1).** `git_config.rs` refuses the repo config unless every byte is understood: no BOM, valid UTF-8, no NUL / bare CR, no line continuation, no dotted sections, only `core` (plain data keys), `extensions.objectformat`, `user.name/email`, `remote.*` (url/pushurl/fetch/push/tagopt/prune), `branch.*`, `submodule.*` (url/active only), and a few `pull`/`push`/`fetch`/`init`/`commit.gpgsign` keys. So `filter.*`, `diff.*`, `merge.*`, `credential.*`, `alias.*`, `include*`, `url.*`, `http.*`, `gpg.*`, `protocol.*`, `core.fsmonitor/hooksPath/sshCommand/pager/editor/gitProxy/worktree`, `extensions.worktreeConfig` all make the repo `untrusted_repo_config`. `config.worktree` is scanned too. A `.git` FILE must point inside the project, or be a real linked worktree (its `gitdir` back-pointer names this folder; the common dir config is scanned), or a submodule git dir whose `core.worktree` is exactly this folder. The runner adds `-c submodule.recurse=false -c protocol.allow=never -c status.submoduleSummary=false -c maintenance.auto=false -c gc.auto=0 -c core.attributesFile=/dev/null -c diff.ignoreSubmodules=dirty` and `--ignore-submodules=dirty` on status, so git never starts a `status` inside a submodule (which would read the submodule's own config). User-visible: a repo whose local config has an alias/credential/http/etc. section is now shown as untrusted until reviewed outside the app (previously only program-running keys).
- **Terminal consent (F2).** The native dialog is Cancel-first (`confirm::ask`, button order covered by a test) instead of rfd Yes/No (Return used to grant). The approval expires after 30 minutes (then the next spawn asks again, and typing into an already open terminal is refused until a new approval), and an answer to a dialog opened for an older page load is discarded.
- **Host-signed approvals for Bypass (F3), host half only.** `bypass_confirm` stays a bool and stays advisory. New `bypass_confirm_signed(chatId, summary?) -> string | null` (review finding M2: format v2, bound to the chat) runs the same Cancel-first dialog and, on accept, returns a 60 s single-use token `v2.<expiry_ms>.<nonce>.<mac>`, `mac = HMAC-SHA256(key, "llmide-host-approval/v2|bypass:<chatId>|<expiry_ms>|<nonce>")`; an invalid chat id (`[A-Za-z0-9_.:-]{1,128}`) is refused before the dialog. The core also requires `x-llmide-client: desktop-ui` plus the bus host proof on the Bypass path (an absent client header no longer passes), and accepts the old v1 token only with `LLMIDE_HOST_APPROVAL_COMPAT=1` (default off) (`host_approval.rs`; HMAC checked against the RFC 4231 vectors). `key` is a per-launch random 32 bytes held in host memory and passed ONLY to the core this app spawns as `LLMIDE_HOST_APPROVAL_KEY` (hex; never to an adopted core or a terminal, redacted from the core log). **Enforced by the core (API 101).** When `LLMIDE_HOST_APPROVAL_KEY` is set, `POST /agent/v2/stream` with `permissionMode: "bypass"` and no valid `x-llmide-host-approval` header is `403 HOST_APPROVAL_REQUIRED` (constant-time MAC, `now < expiry <= now + 60 s + 5 s` skew, nonce remembered until expiry so a token works once; phone/extension/remote origins are capped at Ask regardless; an approved turn is audited `approvedBy: host`; `docs/spec/api-server.md` section 7g). So Bypass is enforced end to end now that the chat screen (`ui/screens/chat/bypass.ts`) sends a FRESH token from `bypass_confirm_signed` with the first Bypass turn after the user enables Bypass for a chat (the header `x-llmide-host-approval`). A valid token opens a per-chat grant in the core (30 minutes, keyed by user and chat, ended early by any turn of that chat that asks for another mode), so later messages need no new token; after expiry or a switch away and back the UI must mint another. The shell core client forwards only that header (allowlist plus the host token shape) and only to a trusted core. Not verified: the dialog and the real-core round trip in a real window. The token itself has no user or core-nonce binding (the key is per launch and per core); the user binding is in the core's grant.
- **The Phase 0 spike/bench prototype is deleted (2026-12-08).** The `spike` cargo feature, `capabilities/spike.json`, the bench/override/replay/probe host commands, `LLMIDE_POC_AUTOBENCH` and `LLMIDE_INCLUDE_SPIKE` no longer exist; there is one handler list and one capability file, and `check-capabilities.mjs --product` runs the same checks (in `npm run build`, `npm run check:security:product` and `scripts/build-desktop-mac.sh`).
- **Chat store (F4, F11, F14).** Deleting a chat asks in a native Cancel-first dialog (per chat; rate limited) and moves the file to `<sessions>/.deleted/<UUID>.<ts>.json` (private folder, 30 days, at most 500 copies) instead of removing it; the UI sees the error code `declined` when the user says no. `chat_save` in replace mode refuses a drop of more than half the messages of a chat with more than 4 messages (`truncation_needs_confirm`) unless it carries the one-time, 60 s, chat-bound token returned by `chat_confirm_truncate` after a native dialog. The archive purge now compares the FILE's mtime with the server's `updatedAt` (no tolerance; the header's `lastUsedAt` is page-writable and ignored) and refuses a file with fewer messages than the store has seen (`fewerMessagesThanSeen`); the digest format is unchanged (shared with the server and the Mac; it already length-prefixes role and content of every message and the count is sent with it). In the Mac app's shared folder an unparseable file is reported (`unreadable`) and never moved; in the app's own folder quarantine is capped at 200 files. A corrupt or oversized `pending-deletes.json` is left in place, a copy is set aside once, and saves/deletes fail with `pending_corrupt` until it is fixed. Chat files are opened `O_NONBLOCK|O_NOFOLLOW` and must be regular (a FIFO cannot hang the reader); a lock whose owner has no readable start time is honoured for 10 minutes; tombstone attempts stop counting at 1000. User ids may not end in `.` or be Windows device names, per-user folders differing only by case are refused, and chat files with no `ownerUserId` are visible only to the first user who opened the store (`unowned-claim.json`; the Mac instead shows them to whoever is signed in until its explicit "Claim" action).
- **Chat token and core identity (F5).** `chat_bind_session` and the sweep/quit runs send the bearer token only to `CoreHost::verified_url()`: phase Ready, trust `spawned` (never `adopted_unverified`) and `/health` still echoing this launch's nonce, re-resolved at every use (a restarted core on another port is followed, a squatter is not).
- **Origins (F6).** Navigation guard and the spawned core's CORS list are per OS: macOS/Linux `tauri://localhost` only, Windows `http(s)://tauri.localhost` only, never a port; the dev server only in debug builds.
- **Removal (F9).** Every removal goes through `trash_guard::Trasher`: NSFileManager on macOS, a fixed-drive check on Windows (a drive without a Recycle Bin would make `FOF_ALLOWUNDO` delete permanently, so it is refused with `trash_unavailable`), and no permanent-delete fallback anywhere (tests inject a refusing trash). Not compiled or run on Windows here.
- **Smaller hardening (LOW).** New files use a no-replace rename (`link`+`unlink` where `RENAME_EXCL` is missing); notes folders are created through a verified parent descriptor (`mkdirat`); directory listings never report metadata of a link target outside the project; hard-linked notes are not read; the file watcher stops on project switch; `mailto:` with an encoded CR/LF is refused; `.svc .docker .k8s .consul .ts.net .cluster.local` are not public sites; the archive digest uses `sha2`; git branch validation is checked against `git check-ref-format`.
- **CSP.** `script-src 'self' 'wasm-unsafe-eval'` (WebAssembly compile only, for the Code Graph layout kernel; no `unsafe-eval`, no `unsafe-inline`) in the release and dev CSP; the graph worker is a same-origin file (`worker-src 'self' blob:` already existed for Monaco). Pinned by `scripts/check-csp.test.mjs`.

## Mermaid diagram renderer (optional, install on demand)

Doc Gen and Visual show a ` ```mermaid ` fence as source text. The renderer (mermaid.min.js, 3.4 MB, MIT) is NOT shipped;
the user can install it once from the fence itself. Same release and SHA-256 as the Mac app's pin.

Pin: `src-tauri/resources/mermaid.pin.json` (embedded with `include_str!`; the webview can not change it).
Version `11.17.2`, `https://cdn.jsdelivr.net/npm/mermaid@11.17.2/dist/mermaid.min.js`, 3,572,661 bytes, SHA-256
`581ed7d74bd9048d0e3a91363927d72ef22942d7722546b27f7cc29e35390eb8`, licence MIT, verified 2026-10-31 (HTTP 200, no redirect).

Host (`src-tauri/src/mermaid_runtime.rs`, three commands, main window only):

- `mermaid_runtime_status`: installed? version, size. Re-hashes the stored file.
- `mermaid_runtime_install`: native Cancel-first dialog (fixed text: host, version, size, "once", "app data folder"); only
  an exact accept downloads. One URL, validated to be exactly the pin's shape (host allowlist `cdn.jsdelivr.net`, no port,
  no userinfo, exact version). Transfer is the OS `curl` (`/usr/bin/curl`, `System32\curl.exe`) with `-q`, `--proto =https`,
  `--tlsv1.2`, `--max-redirs 0`, `--max-filesize`, 15 s connect and 120 s total timeouts, a scrubbed environment and no
  stdin (the crate set has no TLS stack; adding rustls needs a dependency decision, and crates.io was out of scope).
  A redirect, a non-200 status or an oversize body is refused. The body (8 MB cap) must hash to the pin BEFORE anything is
  stored (fail closed). Stored atomically (temp file, fsync, rename) with 0600 as `<data dir>/runtime/mermaid-<ver>.js`;
  a failed write removes its temp file and keeps the previous file; other versions are pruned. Rate limited, one install at a time.
- `mermaid_runtime_read`: the verified bytes, re-hashed on EVERY read, symlinks refused, size capped. The host never runs them.

Webview (`ui/screens/docgen/mermaid/`): `MermaidView` shows the source first and a button
"Install diagram renderer (about N KB, once)"; it never reads or renders on mount without an install. Installed: the
runtime text is inlined into a `srcdoc` and run in a throwaway `<iframe sandbox="allow-scripts">` (no same-origin, forms,
popups, top navigation or downloads). The frame has its own meta CSP (`default-src 'none'`, scripts only by SHA-256,
`connect-src 'none'`, `frame-src 'none'`, images and fonts `data:` only). The diagram text goes in by `postMessage` only
(never into HTML), after the pre-filter removes `%%{init|initialize|config}%%` directives, YAML front matter and `click`
lines (100 KB cap). The frame initialises mermaid with `securityLevel: 'strict'`, `htmlLabels: false`,
`startOnLoad: false`, a `secure` key list so no in-text directive can change those, and re-reads the level after each
render. The frame answers with SVG text; the PARENT sanitises it again with an allowlist (no script, foreignObject,
image, style with `url()` other than `#id`, `href` other than `#fragment`, `on*`), caps it at 2 MB, and shows it as an
`<img src=blob:>` (revoked on unmount). 10 s render timeout (frame removed), one frame at a time.

CSP (`tauri.conf.json`, release and dev): `script-src` gains exactly two hashes (the pinned runtime and the fixed boot
script, `BOOT_JS` in `mermaid/frame.ts`), plus `frame-src about:` for srcdoc frames. A srcdoc frame inherits the app's CSP,
so both policies must admit the scripts; neither allows `unsafe-inline`. `check-csp.test.mjs` pins both hashes (the boot hash
is recomputed from the source) and that the pin matches the Mac app's. Bumping Mermaid means changing the pin
(`url`, `sha256`, `sha256_base64`, `bytes`) and the runtime hash in both CSP strings together; the test fails otherwise.

Verified without a window: pre-filter, SVG sanitiser (many hostile fixtures), message protocol, srcdoc builder, the boot
script run in a `vm` against a fake mermaid (strict level pinned and re-checked, foreign sources and bad messages ignored),
queue and timeout, host decode, component markup, and in Rust the installer with an injected fetcher (tampered, oversize,
redirect, partial write, atomic replace, re-verify on read).

Only a real window can verify: that WebKit admits the inline scripts by hash in a `sandbox="allow-scripts"` srcdoc frame
under the inherited CSP and `frame-src about:`; that mermaid lays out text inside the off-screen frame; that diagrams look right
as `<img>` in both themes (htmlLabels are off, so any diagram type that insists on `foreignObject` loses its labels because
the sanitiser drops that element); the native confirm dialog; the real download through `curl` (offline, proxy-only
networks and certificate errors surface as "download failed", the app uses no proxy settings). Run the app, open a Visual
result with a mermaid fence, press Install, and check the diagram and an adversarial one (`click`, `%%{init` loose).

## Troubleshooting: "Cannot reach the core"

Meaning: the web view has no core it is allowed to use. Check, in order:

1. Status bar: starting/restarting/failed states, or a hint ("Other server on :3456", "Ports busy").
2. `lsof -nP -iTCP:3456 -sTCP:LISTEN` (foreign server, not used by the app; the app never stops it).
3. `lsof -nP -iTCP:3456-3459 -sTCP:LISTEN` (the app's own core, or what blocks it: `ports_busy`).
4. `~/Library/Application Support/llm-ide-desktop/core.log` (redacted tail of a failed core).

Behaviour: the own core starts on 3456 when it is free; a foreign :3456 server is ignored and the own core starts on
3457-3459 (the Chrome extension then cannot connect); adoption is a dev opt-in
(`LLMIDE_ADOPT_CORE=1` or a debug build). Not verified: the behaviour in a real window with an old server on 3456.

## Feature profile and reduced builds

`LLMIDE_BUILD_FEATURES=agent_chat,file_explorer,…` (unset or empty = every feature) is read by
`desktop/vite.config.ts`, which injects `__FEATURE_*__` booleans. `ui/screens/shell/screens.tsx` guards each screen's
dynamic import with them and a disabled screen's branch is dead code, so its chunk is not in the bundle at all (a
build without `code_graph_3d`/`doc_gen` contains neither screen; `terminal` off removes the xterm dock chunk). The profile itself is `prefs.json.features`
(`Prefs::features`, empty = all); the host passes it to the core as `LLMIDE_FEATURES` at the next start, and `/health`
reports the running set. The UI uses `launch` (not `stored`) for availability, so a change only shows after a restart.

Settings → Build → **Apply & Rebuild** runs `scripts/rebuild-desktop-features.sh <pid> <features> <source-root>`:
it builds with a separate `CARGO_TARGET_DIR` (so the running bundle is untouched), copies the finished app out with
`LLMIDE_BUILD_OUT`, waits for the app to exit, keeps one rollback slot as `<app>.bak`, swaps and reopens. A local
build writes `Contents/Resources/source-root.txt` so the in-app command knows where to rebuild from; a distributed
release sets `LLMIDE_OMIT_SOURCE_ROOT=1` and the command refuses. Log: `~/Library/Logs/LLM-IDE/rebuild.log`.

Honest scope: the frontend chunks and the core's route groups are reduced. The Rust host commands are shared
infrastructure and are not cargo-excluded yet, and the staged core still contains the route modules (they are never
loaded when disabled).

## SSH server mode

The SSH server mode runs the core on a Linux server reached by the system `ssh`. This section records how the server bundle is produced and found, the server layout, the password custody and the one-desktop-per-account limit. User steps are in `docs/how-to/connect-over-ssh.md`, and the rules are in `docs/explanation/invariants.md` ("SSH server mode").

Verification status: the connect path was run end to end against one Ubuntu 20.04 server (password login, install, start, forward, sign-up and sign-in, disconnect and reconnect, stop, uninstall). On 2026-12-14 the live check (`ssh_live::live_end_to_end`, 23 of its 26 steps; the terminal, Loop and key-install steps need a person or a password login) passed against an Ubuntu 24.04 x86_64 container with key login: install, start, forward, owner sign-in, reconnect to the same core, files, git, search, watch, new project, skills install, a public clone, stop and uninstall. Clicking through the app window, key install on a real account, and Windows desktops have not been verified.

### Where the Linux bundle comes from

- **Build:** `scripts/build-desktop-mac.sh` runs it as the step `Build the SSH server bundle` on every build (`--no-server-bundle` skips it). Run it alone with `node desktop/scripts/stage-hub-core.mjs [--out <absolute dir>] [--version <x.y.z>]` writes `llmide-core-<version>-linux-x64.tar.gz`, its `.sha256`, `VERSION` and `SHA256SUMS` to `desktop/hub-dist/` by default. It is not `desktop/dist/`, because that is Vite's output folder and every web build empties it. The bundle is the pinned Node 22 runtime plus the staged core, so the server needs neither Node nor a compiler.
- **Compat build:** PROBE reports the server's glibc version (`__LLMIDE_GLIBC__`, from `getconf GNU_LIBC_VERSION`). The app refuses to upload the standard bundle to a server with an older glibc. The standard bundle's `better-sqlite3` prebuild needs glibc 2.34. Ubuntu 20.04 has glibc 2.31, so such servers need `llmide-core-<version>-linux-x64-compat.tar.gz`. It is built by the manual workflow `.github/workflows/sqlite-linux-compat.yml` (a `manylinux_2_28` container, glibc 2.28), downloaded, and committed under `desktop/compat/` as `better-sqlite3-<locked version>-linux-x64-glibc2.28.node` with its `.sha256` (a developer can instead stage a download in the ignored `desktop/hub-dist/compat/`). The staging finds the release copy first, then the hub-dist copy, only when its version matches the lockfile. `--compat-sqlite <absolute file>` still names any other place. The module is accepted only when its SHA-256 matches the published `.sha256` (`desktop/scripts/sqlite-compat.mjs`).
- **Lookup:** `ssh_cmds::bundle_in` looks in the app's resource folder, `hub/`, for the compat name first and then the plain name. Then `ssh_session::bundle_for` honours `LLMIDE_HUB_BUNDLE` (an existing file wins over any search) and searches the repository root (`core_host::repo_root()`, env `LLMIDE_REPO_ROOT`), so the answer does not depend on the working directory. The folders are `desktop/resources/hub/`, `desktop/hub-dist/` and, for one release, the old `desktop/dist/hub/`. The compat name is tried first in every folder. The hub deploy (`remote_deploy::bundle_path`) uses the same folders with the plain name only.
- **In the app:** `desktop/src-tauri/tauri.conf.json` ships only `../resources/core` as a resource, but `scripts/build-desktop-mac.sh` copies this version's bundles from `desktop/hub-dist/` into `Contents/Resources/hub/` before signing (its summary line names the bundle, its size and whether it has the Ubuntu 20.04 module), so an app copied to `/Applications` can use SSH mode. A Tauri build without that script (Windows, Linux, `npm run tauri build`) has no bundle inside, and the app does not download one; it is then found only in a development checkout. Shipping it in the installer or downloading it is a later decision, to be made once the bundle size is measured. A build without the bundle refuses Connect with `This build has no Linux server bundle.`

### The workspace helper

Both bundles carry `core/bin/llmide-workspace` (mode 0755), the static Linux program that answers the Explorer's file, git, search and watch commands on the server. The server runs it as `~/.llmide-server/current/core/bin/llmide-workspace`. Its source is `desktop/workspace-helper/` (built on `desktop/workspace-core/`).

- **Default build:** `stage-hub-core.mjs` runs `cargo build --release --target x86_64-unknown-linux-musl` in `desktop/workspace-helper/`, so the crate's `.cargo/config.toml` (rust-lld, static CRT) applies. This needs cargo and the rustup target: run `rustup target add x86_64-unknown-linux-musl` once. Without the target the script stops before staging with `install the target: rustup target add x86_64-unknown-linux-musl`. The app build stops there too; `--no-server-bundle` builds the app without the bundle.
- **Prebuilt:** `--workspace-helper <absolute file>` uses a binary built elsewhere, for a machine without the target. The file must be a Linux (ELF) program; anything else is refused before staging with `--workspace-helper is not a Linux program: <path>`.
- **Runtime:** the helper reads one JSON request per line on stdin and writes replies and events on stdout. It has no network listener and ends when stdin closes. It refuses any folder outside the server user's home folder, and it checks that on every request (`desktop/workspace-helper/src/session.rs`, `Session::root`). Deletes go to the freedesktop Trash on Linux; without one the delete fails with `trash_unavailable` and nothing is removed (`desktop/workspace-core/src/trash.rs`).
- **git:** the helper reports whether `git` is on the server in its `hello` answer. Without `git` the git commands answer `git_missing` with `git is not installed on this server.`, and the rest of the Explorer still works. A server without `git` is not a packaging error.
- **Version check:** the desktop refuses a helper whose protocol number differs from its own (`workspace_version`, `The server part does not match this app's version. In Settings → Server & Backend → SSH server, press Disconnect and then Connect to update it, then try again.`). The version text is not compared, because the helper comes from the same bundle as the app and the bundle's SHA-256 is checked on the server (`ssh_workspace::check_hello`). The helper ships in each release, so Connect replaces it along with the core.

### Server layout

The core lives under `~/.llmide-server/` on the server: `releases/<version>/` (one folder per installed version, immutable once installed; INSTALL keeps only the new release and the one `current` pointed at before), `current` (a symbolic link to the running release), `data/` (kept by Uninstall), `state.json` (pid, port, version and the per-start health nonce, mode `0600`), `core.log`, `.upload.<pid>` (the bundle an INSTALL is receiving; removed when that script ends, and a leftover of a killed one is removed by the next INSTALL or UNINSTALL), and `.start.lock` (a directory that exists only while a START, ROLLBACK or UNINSTALL runs, or while an INSTALL unpacks and switches releases; it names its holder by pid and process start time). Folders are `0700`. The core binds `127.0.0.1` on the first free port in `3460`..`3479`. START runs the core under `env -i` with the allow-list that `core_env::core_env` uses on Linux, and it checks `/health` with the bundled node, so the server needs no curl (see the invariants for the rules and their tests). The scripts that create and change this layout are the constants in `desktop/src-tauri/src/ssh_server_scripts.rs` (`INSTALL`, `START`, `STOP`, `ROLLBACK`, `UNINSTALL`).

Secrets are not written to this layout. `START` hands the core its JWT secret, vault key and host approval key on stdin, using the same `LLMIDE_SECRETS_STDIN` path as the local core (`extension/core/secrets-stdin.mjs`).

### Password custody

The password is typed in the app and held in memory for that run only. `ssh_askpass::grant` starts a loopback listener that answers one token once, and `ssh` runs the desktop executable as its askpass helper (`SSH_ASKPASS_REQUIRE=force`). The environment handed to `ssh` carries the helper path, the address and the token, never the secret. The link keeps the password only for reconnects in the same run. Nothing in `prefs.json`, the keychain or the logs holds it, and after a restart a password login asks again. Tests: `ssh_askpass::tests::env_has_no_secret`, `ssh_session::tests::password_never_in_args_or_errors`.

### One desktop per server account

A core is recorded with the desktop that started it: `ssh-session.json` in the app data folder holds the host, port, user and nonce, mode `0600`. While a start is in flight, the record also holds that start's nonce as `pending`, so a start whose reply was lost still leaves a core that the same desktop recognises on the next Connect. Another desktop that finds a running core without a matching record gets `SSH_CORE_FOREIGN` (`ssh_session::require_ours`) from Connect and the core is left alone. Stop server and Uninstall refuse the same way unless the caller passes `force`, which the UI sends only after the user chooses Stop it anyway or Uninstall anyway. This is deliberate for this version: one server account, one desktop install. Test: `ssh_session::tests::foreign_core_is_refused`.

## Release

Tag-driven signed builds, the update channel and the real-run checklist: [docs/how-to/desktop-release.md](../docs/how-to/desktop-release.md).
No size or smoke timings from a real runner dry run are recorded yet; add them after the first dry run.
