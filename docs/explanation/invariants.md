---
title: Engineering invariants
status: stable
---

# Engineering invariants

> Hard-won fixes and architectural rules that must not regress. Read this before modifying any file listed below. When in doubt, add new behaviour alongside — never delete an invariant here without a migration note in the PR.

## Why this exists

Each invariant maps to a previous regression. The *decision* behind it (why the system is this shape at all) lives as an [ADR](../decisions/). This page is the operational checklist; the ADRs are the rationale.

## Caption scraper (`extension/src/content/caption-scraper.ts`)

### ✅ MUST preserve

- **Per-speaker state map** — `speakerState: Map<speaker, { sessionId, text, lastSeen }>`.
- **New session when:** first sighting OR silent >5s (`SESSION_GAP_MS`). That's it.
- **`SCRAPE_INTERVAL_MS = 800`** — one snapshot every 800 ms.
- **A UI-word speaker is kept only when it names a room or desk** — `looksLikeRoomName` (`caption-validation.ts`) is an ALLOWLIST: two or more plain words, at least one place noun (`PLACE_WORDS`: room, desk, lab, …) after the first word, the rest identifiers (`4`, `B2`), and the text must be real speech (not label-shaped). "Meeting Room 4" passes; "Share Screen", "Send Feedback", "Camera 2" and "Host Dennis" stay rejected. Do not turn it into a blocklist of toolbar words: Title-Case labels always outrun one.
- **Icon words count as whole tokens, by position and number** — in label-shaped text `hasIconWordToken` rejects when the first token is an icon word, when the text has at most three tokens and any is one, or when two or more are; an icon word fused to Katakana/Kanji (`micオン`, `マイクmic`) is an icon token, one between Hiragana (`このchatは便利です`) is speech. A plain substring match dropped "give me the info" and Japanese lines with a Latin word. A Latin UI word followed by Hiragana (`chatの件です`) is a sentence, not a label. Pinned by `tests/caption-validation.test.ts`.
- **Only send when text changes** — if `prev.text === text`, just update `lastSeen`, do NOT emit.
- **`seenSpeakers` in readers** — each platform's reader must return AT MOST ONE block per speaker (the outermost/latest). If nested DOM wrappers contain the same speaker, skip duplicates.
- **Content-based validation, NOT position-based** — `isValidCaption()` checks text against UI patterns. Positions are used only to skip the top toolbar.
- **UI words must not eat real speech.** Every `UI_PATTERNS` alternative ends at a word boundary (an unbounded `^(call|more|…)` dropped the speaker "Callum" and "Moreover, …"). In caption *text*, generic UI words (`UI_PATTERNS`, bare icon words like `chat`/`mic`, `turn on/off`) only reject when the text is label-shaped — ≤ 5 words, no sentence-final punctuation — so "Share your screen, please." survives while "Share screen" does not. Only snake_case icon tokens and the Meet landing banner reject unconditionally.
- **Strict line count for Meet — but strip the `groups` Material icon first.** Meet renders a `groups` avatar icon on any caption block that combines 3+ active speakers. `innerText` folds the DOM so `groups` shows up either as a leading line OR inline-prefixed on the speaker label. `GROUP_ICON_RE` normalises both shapes before counting lines, then we require exactly 2 cleaned lines (speaker + text). **Do NOT add `groups` to `ICON_PATTERN`** — `\bgroups\b` matches inside real speaker strings and would reject every combined caption.
- **Combined-speaker suffix stripping** — `COMBINED_SPEAKER_RE` (`& N others`) and `COMBINED_SPEAKER_JA` (`他N名`) remove the trailing count in `sanitizeSpeaker()` so the speaker is stored as a single name, not `"真鍋勇介 & 6 others"`.
- **`MAX_BLOCK_AGE_MS = 15_000`** — drop stale speaker state after 15 s of no updates.
- **STOP handler broadcasts `CAPTION_STATUS { active: false, platform }`** — so a freshly mounted popup doesn't think recording is still running.
- **`GET_CAPTION_STATUS` reply** — on demand, reply with the current status so late-mounting contexts (popup opened after recording started) sync up.
- **Prompt-injection-safe text** — `sanitizeSpeaker()` strips control chars (U+0000–U+001F, U+007F) and combined-speaker suffixes from speaker names. The `<<<BEGIN>>>` / `<<<END>>>` prompt-fence delimiters are stripped server-side in `sanitizeForPrompt()` (`extension/core/utils.mjs`), not in the scraper.

### ❌ MUST filter out (historical bug reports)

| Category | Examples | Filter |
|----------|----------|--------|
| Material icon names | `frame_person`, `visual_effects`, `closed_caption` | `ICON_PATTERN` + underscored_lowercase check in `isValidCaption()` |
| Clock/timestamps | `8:41`, `AM`, `09:15 PM` | inline `/^\d{1,2}:\d{2}/` regex in `isValidCaption()` (no named const) |
| Meeting ID | `ume-xkgs-oqf` | inline `/^[a-z]{3}-[a-z]{4}-[a-z]{3}/i` regex in `isValidCaption()` |
| Keyboard shortcuts | `⌘ + d`, `ctrl + h` | `[⌘⌥⇧⌃ctrl]\s*\+\s*[a-z]` regex |
| Meeting info popup | `Dial-in`, `PIN:`, `Your meeting's ready`, `close Close` | `UI_PATTERNS` |
| Phone numbers | `+81 3-4545-0450` | inline `/\+\d{1,3}[\s-]?\d/` regex in `isValidCaption()` |
| Long digit sequences | `669 889 208 1049` | `\d{6,}` without surrounding text |
| Toolbar buttons | `Turn off microphone`, `Open caption settings`, `Live captions`, `Font size` | `UI_PATTERNS` |
| Effects panel | `Reframe`, `Backgrounds and effects`, `Portrait`, `Blur` | `UI_PATTERNS` |

### ❌ DO NOT do these (caused regressions)

- **Do NOT reintroduce `dedupeRepeatedPhrases` or similar text-munging.**
- **Do NOT reintroduce "longest text per tick" or "prefix sentence dropping".**
- **Do NOT restrict scanning to a viewport band** (e.g., `bottom 40%`). Captions move during screen share. Use content filters + generous top-toolbar exclusion.
- **Do NOT rename variables without finding all references.** Historical silent `ReferenceError` from `sentTexts` → `captionBuffers` rename that missed one reference.
- **Do NOT raise minimum caption length above 1.** Short Japanese captions like `はい。` (3 chars) are real.
- **Do NOT tie the scraper to one platform.** Readers dispatch via `detectPlatform()`.
- **Do NOT re-introduce tight coupling to a single `.nMcdL.bj4p3b` selector** — Meet rotates class hashes; we have a cascade of fallbacks.

---

## Speaker detector (`extension/src/content/speaker-detector.ts`)

### ✅ MUST preserve

- **`cleanup()` resets `lastSpeaker = ''`** — otherwise BFCache restores a stale value and the first post-restore turn gets suppressed.
- Still used by mic mode to enrich utterances with active-speaker metadata.

---

## Message protocol (`extension/src/lib/messages.ts`)

### ✅ MUST preserve

- **`MsgType` enum covers ALL message types** — `START_CAPTION_SCRAPING`, `STOP_CAPTION_SCRAPING`, `PING`, `CAPTION_FINAL`, `CAPTION_STATUS`, `GET_CAPTION_STATUS`, `CAPTION_SCRAPER_READY`, `ACTIVE_SPEAKER`, `PARTICIPANTS_LIST`, `ERROR`.
- **`Message` union type is strongly typed** — every variant declares its payload fields.
- **`isMessage()` guard validates `type` is a known `MsgType` enum member** — not just any string.
- **Caption messages must include `sessionId`** — the side panel groups updates into one transcript line by sessionId.

### ❌ DO NOT do these

- **Do NOT use string literals** like `{ type: 'START_CAPTION_SCRAPING' }`. Always use `MsgType.*`.
- **Do NOT accept `message: any` in listeners.** Use `unknown` + `isMessage()` guard so an injected message doesn't crash the app.

---

## Transcript persistence (`extension/src/lib/capture-store.ts` + useTranscript)

### ✅ MUST preserve

- **`SavedTranscript` shape includes `segments` (raw), not just the rendered string.** Loading a past session must rebuild the live UI exactly — speaker renames, sessionIds, timestamps — so future LLM calls (Generate Notes, Chat, Questions) work on the real data.
- **`saveTranscript()` is called in `stopRecording()`** — auto-persists when `segments.length > 0`. Reads snapshot values from refs (`segmentsRef`, `speakerNamesRef`, `meetingTitleRef`, `elapsedRef`, `primaryLangRef`) so the callback's deps stay minimal.
- **`MAX_TRANSCRIPTS = 50`** — oldest pruned first to stay under chrome.storage.local's 5 MB quota.
- **`serverSanitize()` mirrors the core's `sanitize()` step for step** (`agents/live-sessions.mjs`): control characters to spaces, truncate to four times the field cap, delete `<<<BEGIN>>>`/`<<<END>>>` REPEATEDLY until the text is stable, collapse whitespace, cut to the cap, trim. One pass rebuilt `<<<E<<<END>>>ND>>>` into `<<<END>>>`; the loop without the early truncation stalled the core for seconds on a deeply nested caption. Change both sides together or the capture hash never matches and drafts are never released. Pinned by `tests/live-capture-verify.test.mjs` and `tests/capture-store.test.ts`.
- **`loadTranscript()` refuses while recording** — returns `false`; `HistoryView` surfaces that as a flash message.
- **Storage errors are non-fatal** — `.catch(() => {})` on persist; the live UI is the user's source of truth during a session.
- **Type-only import in capture-store.ts** — `import type { TranscriptSegment }` avoids a runtime cycle with `useTranscript.ts`.

### ❌ DO NOT do these

- **Do NOT store only the rendered transcript string.** Loading a session needs segments to rebuild speaker grouping, subtitle export, etc.
- **Do NOT put segments/elapsed/etc. into `stopRecording`'s useCallback deps.** That re-registers the message listener on every caption, leaking handlers.
- **Do NOT raise `MAX_TRANSCRIPTS` without measuring quota usage on long meetings.**

---

## Side panel hook: useTranscript (`extension/src/sidepanel/hooks/useTranscript.ts`)

### ✅ MUST preserve

- **Session-based segment updates** — when a `CAPTION_FINAL` arrives with the same `sessionId` as the last segment, update in place instead of appending.
- **Speaker name sanitization** — trim, clamp to 50 chars before storing.
- **`MAX_SEGMENTS = 5000` cap** — unbounded growth would crash the panel on multi-hour meetings.
- **Mode ref (`captureModeRef`)** — CC messages only process in `'captions'` mode, mic speech recognition only in `'mic'` mode.
- **`setRecordingSync(bool)` eager sync** — updates both `isRecordingRef.current` and state in the SAME tick. Without this, `captureModeRef` / `isRecordingRef` lag one render and the first caption after Start is dropped.
- **Hybrid mode:** Meet/Teams/Zoom → CC scraper; other pages → Web Speech API on mic.
- **Bilingual mode OPT-IN** (off by default), single language is default.
- **CAPTION_STATUS listener + mount-time `GET_CAPTION_STATUS`** — when the floating popup mounts, it asks the content script whether capture is active and syncs state.
- **`Diagnostics` export** — captionsReceived count + lastCaption timestamp + platform, consumed by Settings tab's Diagnostics grid.

### ❌ DO NOT do these

- **Do NOT recreate the speech recognition callback chain on every render.** Use refs.
- **Do NOT register `chrome.runtime.onMessage` listeners outside `useEffect` with cleanup.** Memory leaks + double handlers.
- **Do NOT forget the `captureModeRef.current === 'captions'` guard** on `CAPTION_FINAL` — otherwise captions leak into mic-mode transcripts.

---

## Side panel hooks: useNotes / useChat / useQuestions (`extension/src/sidepanel/hooks/*.ts`)

### ✅ MUST preserve

- **Every LLM hook accepts a `language?: string` parameter** and forwards it in the request body. `App.tsx` threads `transcript.primaryLang` in.
- **AbortController on every request** — cancel-on-unmount via `useEffect` cleanup; cancel-on-clear for `useNotes`.
- **Distinguish timeout (`AbortError` from setTimeout) vs. user-cancel (`AbortError` from cleanup).** Timeout shows "Request timed out"; user-cancel is silent.
- **Strict validation of response shape** — `typeof data?.notes !== 'string' || !data.notes.trim()` → throw. Never render undefined.
- **Stale-server detection in `useQuestions`** — a `404` on `/generate-questions` surfaces: *"The running server is out of date. Restart `node server.mjs` and try again."* rather than a raw upstream error.
- **`useChat` persists messages to `chrome.storage.local`** and restores on mount so side panel ↔ popup share the conversation.
- **Chat history has NO retention cap.** The user owns their conversation; we persist the full array to `chatMessages`. On `QUOTA_BYTES` errors we surface `quotaWarning` through the hook and render a yellow banner in ChatView — we never silently drop old messages.
- **`MAX_HISTORY = 10` is a PROMPT-SIZE bound, not a storage bound.** It caps how many prior messages travel to the chat route as context. Do not conflate the two.

### ❌ DO NOT do these

- **Do NOT hardcode `REQUEST_TIMEOUT_MS`.** Import from `extension/src/lib/config.ts`.
- **Do NOT silently swallow the `language` param** in any future LLM hook — add it to the body, or LLM output will regress to English for all non-English users.
- **Do NOT retry on abort** — the user explicitly cancelled.

---

## Side panel App (`extension/src/sidepanel/App.tsx`)

### ✅ MUST preserve

- **`REQUIRED_ENDPOINTS` array + `serverStale` banner** — `checkServer()` parses the health response's `endpoints` array; if any required endpoint is missing OR the field is absent entirely, show a yellow "restart server" banner.
- **Health check every `TIMING.SERVER_HEALTH_CHECK_INTERVAL_MS`** — user sees server state go offline/online without manual refresh.
- **`HINT_DISMISSED_KEY` first-run hint** — dismissible, remembered in `chrome.storage.local`. Only shown when `!isRecording` and not previously dismissed.
- **`handleStart()` clears notes/chat/questions before starting** — a fresh recording should not show stale AI output from the previous meeting.
- **Pop-out sends `OPEN_POPUP`**, which the service worker handles by calling `openDesktopDeepLink()`: it opens a tab to `${serverUrl}/launch-app?to=transcript`, which 302s into the `llmide://` scheme so the native Mac app comes to the front. There is no Chrome `type: 'popup'` window.
- **`language` threaded to every AI consumer** — `notes.generate(..., primaryLang)`, `ExportMenu language={primaryLang}`, `questions.generate(..., primaryLang)`, `chat.sendMessage(..., primaryLang)`.
- **Copy-cmd button** on the offline banner copies `node server.mjs` to clipboard.

### ❌ DO NOT do these

- **Do NOT hardcode the server URL.** Always `await getServerUrl()`.
- **Do NOT pop out without passing `chrome.runtime.getURL(...)`** — hard-coded URLs break on reload.

---

## Service worker (`extension/src/background/service-worker.ts`)

### ✅ MUST preserve

- **Auto-inject content scripts on existing tabs** — `chrome.scripting.executeScript` with file paths read from manifest. Handles the case where the extension is loaded AFTER a meeting tab is open.
- **`PING` health check** before injecting — avoid double-injection.
- **Read script paths from `chrome.runtime.getManifest().content_scripts[].js`** — hashed filenames change every build; never hardcode.
- **200 ms delay after injection** before the first `START_CAPTION_SCRAPING` — gives the script time to register its listener.

### ❌ DO NOT do these

- **Do NOT re-broadcast messages** from the service worker. Content scripts' `sendMessage` reaches the side panel directly. Historical bug: double-sent messages.
- **Do NOT add multiple `onMessage.addListener` calls.** One listener routes all messages; multiples cause `sendResponse` conflicts.

---

## Local server (`extension/server.mjs`)

### ✅ MUST preserve

- **CORS is a strict allowlist** — `chrome-extension://<id>` + `localhost` / `127.0.0.1`. The `Access-Control-Allow-Origin` header echoes the request's `Origin` (never `*`), and is only set when the origin is in the allowlist. The allowlist can be extended only by `LLMIDE_CORS_ORIGINS` (exact origins, comma separated; a `*` entry matches nothing). The desktop host sets it, on the core it SPAWNS only (after which the nonce handshake verifies it), to exactly `tauri://localhost,http://tauri.localhost,https://tauri.localhost`; an adopted or externally started core, the Mac app's server and the extension never get it, and `scrub` in `desktop/src-tauri/src/core_env.rs` never copies it from the host environment. Pinned by `extension/tests/server-cors-webview-origins.test.mjs`. Which `chrome-extension://` origins count is set by `<dataDir>/extension-ids.json` (`{"ids": ["<32 chars a-p>"]}`, read once at boot, `extension/core/extension-origins.mjs`): no file means any extension (the old behaviour), a listed set means only those IDs, and a file that cannot be read or parsed means no extension at all (fail closed, never back to any). Pinned by `extension/tests/extension-origins.test.mjs`.
- **Server binds to `127.0.0.1` by default** — a non-loopback `LLMIDE_HOST` is REFUSED at startup unless `LLMIDE_ALLOW_REMOTE=1` is also set (the operator opting into a TLS-terminating proxy). The server itself terminates no TLS. With `LLMIDE_ALLOW_REMOTE=1`, self-registration is also CLOSED unless `LLMIDE_ALLOW_REMOTE_REGISTRATION=1` (every member runs within the grants in `members`; open registration on a reachable server still lets any peer become a member); startup logs `server_remote_registration_open` when both are on.
- **The core refuses a request whose `Host` is not a loopback name** — `isHostAllowed` (`server/host-allowlist.mjs`) runs first in the main request handler, before CORS and auth, for every method: `localhost`, `127.0.0.0/8`, `[::1]` and the names in `LLMIDE_ALLOWED_HOSTS` pass (hostname only; port ignored, case-insensitive, one trailing dot stripped); anything else is `403 HOST_NOT_ALLOWED` with no CORS headers and no echo of the value. A missing Host passes. Off when `config.hub` or `config.allowRemote` is set (a proxy or LAN name is legitimate there). The Host API v1 listener is a separate server and does not use it. Regression: DNS rebinding (attacker.example resolving to 127.0.0.1) made same-origin requests that CORS never judged. Pinned by `tests/host-allowlist.test.mjs`.
- **An email must survive a team.yaml round trip before an account gets it** — the file writes emails as unquoted keys, so `registerUser` refuses an address for which `isTeamYamlSafeEmail` (`kb/team-yaml.mjs`, a serialize → parse round trip tied to the real parser) is false, and both writers parse the generated text first: `persistTeamYaml` throws (callers roll back) and boot generation is skipped, each logging `team_yaml_unsafe_email` with the address. One account named `'x@y.zz` used to make every grant change fail and the next boot exit. `validateEmail` itself stays loose, so an existing account can still reset its password. Pinned by `tests/team-yaml.test.mjs`, `tests/register-grant.test.mjs`.
- **Team authority is enforced in `requireRole`, the turn clamp and the gateway filter; never per route** — `requireRole(db, req, minRole)` (`server/auth.mjs`, ADR 0021) reads the caller's `members` row on every call, so a grant change applies on the next request; the JWT `role` claim is the legacy flag and must never be read again at a route. The 20 admin-gated call sites (`/admin/backup`, `/admin/users`, `/metrics`, the plugin/LLM-source/MCP routes) call it with `'admin'`; a refusal is `403 ROLE_DENIED`. A turn is clamped in ONE place after `mode` is resolved (`runV2Turn`, shared by the HTTP stream and `startHostTurn`): `max_mode` `none` → `403 ROLE_DENIED` (audited `team.deny` with `{ reason }` only), `read_only` → `clampToReadOnly` + `permissionMode` cleared + the chat's Bypass grant revoked, `execute` unchanged. Host API pairing filters served capabilities: a viewer gets `host` + `read` + `push` + `chat` + `approvals` (Ask only — `runV2Turn` forces the turn to `ask`), a `max_mode` none member or no authority row gets `host` + `read` + `push`, and re-auth applies the same filter to the stored scopes. `usdCapForModel` folds in `members.usd_cap_month` (the smaller of the two non-zero caps). Team assignments come from `<data dir>/team.yaml` (H1.1): `kb/team-yaml.mjs` applies the file exactly ONCE per boot, after migrations and before requests; generation is DEFERRED while the install has no real accounts (an empty file would demote the first registered owner at the next boot), an undefined account is `viewer`/`read_only`/20, a user without a `members` row is created as one, and an invalid file exits the boot (`team_yaml_invalid`) instead of serving stale or wider grants; a file that would leave ZERO owners while real accounts exist also exits (`reason: 'no_owner'`, rolled back) rather than boot a core nobody can administer. Because the file is authoritative, `PATCH /admin/members` and an invited registration WRITE IT THROUGH after their DB transaction (atomic 0600, same generation path, DB wins for a listed account, unknown-email entries and full-line comments preserved); a failed write answers 500 and rolls the grant / registration back so a completed request never leaves DB and file disagreeing (`team.yaml.write`, plus `team.yaml.apply` at boot). Every actual boot change is audited as `team.yaml.apply` with the file actor and from/to only; unknown emails never create users. Pinned by `tests/members.test.mjs`, `tests/auth.test.mjs`, `tests/auth-routes.test.mjs`, `tests/team-routes.test.mjs`, `tests/agent-v2-team-clamp.test.mjs`, `tests/host-api-gateway.test.mjs`, `tests/usage-member-cap.test.mjs`, `tests/invites-registration.test.mjs`, `tests/team-yaml.test.mjs`, `tests/team-yaml-boot.test.mjs`.
- **Every HTTP route has exactly one action class (plan H1.2)** — `extension/server/route-authority.mjs` `ROUTE_POLICY` gives each method + path one class from `kb/members.mjs` `CLASS_GRANTS`; an authenticated request no rule declares answers `404 NOT_FOUND` (logged `route_policy_unlisted`). Host API commands (`COMMAND_CLASS`) and background jobs (bus executor, meeting agent, outcome poller) re-check the class when they act. A refusal is `403 ROLE_DENIED` / `429 USD_CAP` and writes one `team.deny` audit row with `{ reason }` only. A disabled feature keeps its own 404 `feature_disabled`. Regression: R-014#1 (a viewer could run the Loop agent on the operator's login). Pinned by `tests/route-policy-coverage.test.mjs`, `tests/route-policy-e2e.test.mjs`, `tests/route-authority.test.mjs`, `tests/action-classes.test.mjs`.
- **Project roles are per project and never lift a team viewer (ADR 0022)** — `project_members` (migration 0070) is the only per-project grant; NO ROW IS A VIEWER on that project. `kb/projects.mjs` `computeProjectGrant` is the one effective-authority function: a global team owner/admin overrides every project, a global viewer stays a viewer, a global member/engineer gets the project row (or the implicit viewer), `max_mode` is the tighter of the two, and the USD cap is the tighter positive cap. `POST /kb/projects/register` also creates/updates the canonical `projects` row (a NEW project's creator becomes its project owner) and a non-manager may register their own folder mapping but never rewrite the project's name/root. `ROUTE_POLICY` resolves `?project=`/`?projectId=` or `/projects/:id` and checks the project grant; `project.admin` manages project members and is NOT the team `admin` class. A chat turn resolves `body.projectId` / `agentContext.projectId` / its registered `workspaceRoot`, uses the project role/mode and the project cap (`usage_ledger.project_id`, `usedUsdMonthForProject`), and a project viewer is still forced to `ask`. `team.yaml` gains an optional `projects:` section (project id → email → role/max_mode/usd_cap_month): a legacy file without it leaves project rows alone, once present it is authoritative, every API membership write is written through atomically, invalid YAML/role/cap/project id fails the boot closed, and unknown project ids/emails are ignored and audited. Host API `projects.list` reports the device's projects; a frame carrying `projectId` is re-checked on EVERY frame (unassigned = viewer; `projects.list`/frame fields are additive, a frame without `projectId` keeps the v1 team behavior so old pairings work). Pinned by `tests/project-roles.test.mjs`, `tests/project-routes.test.mjs`, `tests/team-yaml-projects.test.mjs`, `tests/agent-v2-project-clamp.test.mjs`, `tests/host-api-project-authority.test.mjs`, `tests/host-api-gateway.test.mjs`, `tests/project-e2e.test.mjs`. **Per-project chat history (API 128, migration 0074):** `chat_sessions.project_id` scopes a Host API chat to ONE project (`host_api_project_chat` holds the current chat per user+project; `''` is the legacy/global chat). `chat.sessions`/`chat.history` carry `projectId`; a list with one shows only that project and a list without one shows only the NULL legacy/global sessions; `chat.history` refuses another project's session (`denied` + `PROJECT_MISMATCH`, the 403 class); on a hub a project-scoped frame without a project is `PROJECT_REQUIRED`. The desktop local chat store is separate and unchanged. Pinned by `tests/host-api-project-chat.test.mjs`, `tests/migration-0074-chat-project.test.mjs`, `web/tests/read-controller.test.mjs`, iOS `HostApiReadsTests.swift`.

- **Plan-task assignment is a project grant, never `plan_tasks.owner`** — `owner` is planner-authored TEXT, so migration 0075 stores the real assignment in `plan_task_assignments` (FK to `users`, `plans` and `projects`; one row per task) and keeps reassignment history in `plan_task_assignment_log`. A task's project is `plans.meta.projectId`; a plan without one is `400 PROJECT_REQUIRED`. The assignee must have effective project role `member` or higher (an implicit viewer, a project `viewer` row or a team viewer is refused; H1.2 is not weakened), and cross-project ids are refused. Assigning someone else needs project admin/owner; a member may self-claim an unassigned task or release their own. Every change is audited (`plan.task.assign` / `plan.task.unassign`) and an assignment to someone else writes one in-app `task_assigned` activity row. `GET /kb/plan-task/assignments` lists only the caller's rows for projects they still belong to. A re-plan keeps an assignment only when the task id survives and the project is unchanged. Pinned by `tests/plan-task-assignments.test.mjs` and `ui/screens/settings/tests/team-projects.test.mjs`.
- **`runClaude()` prefers the user's stored `claude.apiKey`** (per-user, from the encrypted vault) so multi-user deployments bill each user's own Anthropic account; it falls back to the operator's Claude CLI login (`execFile('claude', ['--strict-mcp-config', '--setting-sources', '', '--tools', '', '-p', prompt])` — via `spawnCli` / `CLI_ARG_BUILDERS.anthropic` in `providers.mjs`) when no user key is present. `--setting-sources ''` prevents user/project hooks from injecting into the agent context; `--tools ''` makes the invocation a pure completion. A user-scoped key NEVER silently falls back to the operator CLI on failure — that would misattribute spend.
- **A non-Anthropic CLI call with no caller workspace runs isolated** — `runViaCli` (`providers/providers.mjs`) given no `cwd` roots `codex`/`gemini` in a fresh empty private (0700) temp dir that it removes afterwards (success or failure), never the server's cwd (which holds `kb/` — the DB and dev secrets) — the prompt may carry untrusted email/connector text and these CLIs are agents. Codex stays `-s read-only` (plus `--skip-git-repo-check`, since the temp dir is not a repo); `--yolo` / `--dangerously-*` are never passed; env is `minimalCliEnv` (HOME for the CLI's login, no server secrets). A caller-supplied `cwd` (Code Assistant turn with a project root) is used exactly as given. The routed model rides the argv as `-m` only when `cliModelId` accepts it (no leading `-`, strict charset), and usage is metered under that id — or `cli-default` when the flag was omitted, never a model the CLI was not told to run.
- **Keyless codex/gemini routes never serve untrusted-input roles** — `providers/tier-routing.mjs` `resolveFeatureRoute` returns null (reason `cli_untrusted_input`) when the tier would run the OpenAI/Google agent CLI (no API key) and the feature is `internal` (email/connector/transcript text), `pipeline` (output dispatched to issue trackers) or `decisions` (the `decide` tool's `state` is ticket text / test output): codex's read-only sandbox can still read absolute paths. Such a tier is also usable only after its CLI passes a cached `--version` probe (`providers/route-health.mjs`; never awaited on a model-call path), and a routed call that fails for a non-content reason is retried ONCE on the caller's default (`routeFallback`) with the route marked failed for (provider, model) — ~10 min when broken, ~60 s when transient. Content failures (400/413/422 on the prompt), aborts and hang-breaker kills are never retried; a usage pause on the routed provider falls back without being remembered. Every runClaude wrapper MUST forward `routeFallback`, and the SSE `error` event keeps `code: PROVIDER_UNAVAILABLE` only before any tool step or streamed text (status-only thinking/writing lines don't count; a later retry would replay side effects). A missing, disabled or keyless custom provider is tagged PROVIDER_UNAVAILABLE in `llm_agent/sdk/engine.mjs` (`resolveAgentEngineAuth`) too.
- **8 MB request body limit** — DoS guard.
- **500 k-char prompt cap** — keeps requests within Claude CLI's comfort zone.
- **`SERVER_API_VERSION` + full `ENDPOINTS` array exposed on `GET /` and `GET /health`** — the client uses this for stale-server detection. Bump `SERVER_API_VERSION` whenever wire format or endpoint list changes.
- **Per-request access log** — `res.on('finish', () => console.log(...))` so user sees method, path, status, duration in the terminal.
- **`LANGUAGE_NAMES` + `resolveLanguage()`** — maps UI codes (`ja`, `en-US`, `zh-CN`, `ko-KR`, `es-ES`, `fr-FR`, `de-DE`, etc.) to a human name and a directive string. Falls back via `code.split('-')[0]`.
- **Every LLM prompt carries a language directive** at the top: *"Always respond in ${name}, even if the user writes in a different language."* Covers `/generate-notes`, `/generate-questions`, `/generate-docx`.
- **`/generate-questions` localized H2 headings** — `HEADING_LABELS` for 日本語 (対立 / 要確認 / 要説明), 中文, 한국어, Español, Français, Deutsch. English is the fallback.
- **Prompt injection fences** — all user content is wrapped between `<<<BEGIN>>>` and `<<<END>>>` delimiters; user content is sanitized to strip those delimiters before injection.
- **Empty-after-sanitize guard** on every POST — reject with 400 rather than call Claude with empty input.
- **RFC 5987 Content-Disposition** — `filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}` for non-ASCII meeting titles (Japanese 議事録.docx etc.).
- **Bypass needs the host's proof when the host started the core** — with `LLMIDE_HOST_APPROVAL_KEY` set, `POST /agent/v2/stream` `permissionMode: "bypass"` without a valid, single-use, CHAT-BOUND (v2, purpose `bypass:<chatId>`) `x-llmide-host-approval` token is `403 HOST_APPROVAL_REQUIRED`, and phone/extension/remote origins and any request lacking `x-llmide-client: desktop-ui` plus the bus host proof are capped at Ask (`core/host-approval.mjs`, `tests/host-approval-bypass.test.mjs`). A valid token opens a 30-minute per-user per-chat grant; switching the chat to another mode ends it. Unset, the legacy behaviour is byte-identical. The host signs without its dialog only while the host-owned `bypassSkipConfirm` pref is on, and only a host-shown native dialog (`bypass_skip_confirm_set`) can turn it on; `set_prefs` refuses the key. Turning the pref off does not end grants that are already live. Three declined dialogs stop further asks until the app restarts. Never log the key or a token. A new file that names the bypass mode is a new entry point and must go through the same gate.
- **Trusting a folder needs the host's dialog when the host started the core** — with `LLMIDE_HOST_APPROVAL_KEY` set, `PUT /auth/me/workspace-trust` with `trusted: true` needs a single-use `x-llmide-host-approval` token for purpose `trust:<sha256 of the path as sent>`, minted by `trust_confirm` only after its native dialog showed that exact path; without it the answer is `403 HOST_APPROVAL_REQUIRED` and nothing is stored. Removing trust needs no token, and a core without the key (hub, dev server) is unchanged (`routes/workspace-trust.mjs`, `tests/workspace-trust-routes.test.mjs`).
- **404 catch-all** that lists real endpoints + a "restart node server.mjs" hint.
- **`server.requestTimeout = 0` (no per-request wall clock).** It was 600 s, sized against the agent loop's old 360 s deadline. Both are gone: an agent turn runs until it finishes or the client cancels, and a socket cut out from under work that is still running gives the user a dead connection instead of an answer — strictly worse than the deadline message it replaced. `headersTimeout` (65 s, slowloris) and `keepAliveTimeout` (60 s, idle sockets between requests) stay: neither can interrupt an in-flight request.

### ❌ DO NOT do these

- **Do NOT add wildcard `Access-Control-Allow-Origin: *`.** Any site on the user's network could call the local server and steal transcripts.
- **Do NOT reintroduce a wall-clock deadline on agent work** — not `requestTimeout`, not a **per-route budget in `server/route-timeout.mjs`** (its map is for short externally-bounded routes only; an LLM or data-scaling route must have no entry), not `deadlineMs` at a call site, not `timeoutIntervalForResource` on the Mac's `llmSession`, not a watchdog on a spawned CLI/build. Every one of those existed, every value was wrong for somebody, and the symptom was a user losing a complete multi-step turn or a long build to `_(reached the Ns deadline — try again)_` — where retrying costs more time and tokens than finishing would have. Bound work by **progress** (`maxIterations`, `MAX_LOOP_DEPTH`, `consecutiveFailureStop`), by **user cancellation**, and by **resource pressure** (`ResourceGuardService` on the Mac side).

  **Hang breakers are not deadlines, and must stay.** A stalled socket or a wedged child produces no bytes and no error, so with no ceiling at all the app hangs with nothing to report — the failure this whole change set exists to prevent. Each is set far above any real workload and named as such: `SOCKET_HANG_BREAKER_MS` (30 min, Anthropic fetch + stream), `CLI_TIMEOUT_MS` (30 min — a CLI child also holds one of six `cliSemaphore` slots, so a wedged one must not retire it forever), `llmCfg.timeoutIntervalForRequest` (2 h of total silence; it is an IDLE timer, reset by every streamed chunk), and git's `http.lowSpeedLimit`/`lowSpeedTime` (~1 KB/s for 5 min — a throughput stall detector, so a slow but progressing clone is never aborted). Raising one is fine; deleting one is not.

  **A resource stop is not a failure.** `VerifyError.stoppedForResources` exists because a guard SIGTERM makes a process exit non-zero, and non-zero is how verification reports "the test failed" — which makes callers dispatch an LLM repair at the exact moment the machine is out of memory. Any new guard integration must distinguish "we killed it" from "it failed". `deadlineMs` remains supported for a caller that opts in deliberately — a probe whose answer is worthless if slow — and short liveness probes (`/auth/*` at 10 s, the backend health ping at 2 s, `headersTimeout`) are not work deadlines and must stay.
- **Do NOT accept an API key as a request parameter or store it unencrypted.** A per-user `claude.apiKey` is allowed ONLY via the encrypted vault (`server/vault.mjs`, AES-256-GCM) and is injected into the agent as `ANTHROPIC_API_KEY` per call — never logged, never echoed in errors (it is redacted), never persisted in plaintext.
- **Keep the Claude CLI fallback working.** When a user has no stored key, `runClaude()` must still work via the operator's `claude -p` login. Direct Anthropic HTTP calls are the per-user-key path, not a replacement for CLI auth.
- **Do NOT remove the language directive** from any prompt. Do not assume English.
- **Do NOT drop the prompt-injection fences.** A hostile participant caption otherwise lets the meeting content rewrite the prompt.
- **Do NOT bump `SERVER_API_VERSION` without also updating `REQUIRED_ENDPOINTS` in `App.tsx`** if endpoints changed.

---

## DOCX export (`extension/server/export-routes.mjs`)

### ✅ MUST preserve

- **Japanese font `MS Gothic`** for CJK support.
- **Claude generates structured JSON first**, then the server fills the DOCX template. Do not merge these steps — merging leaks Claude's reasoning into the file.
- **Input caps** — `MAX_CELL_CHARS = 5_000`, `MAX_CELL_LINES = 200`, `MAX_TITLE_CHARS = 200`. Caps are applied via `capText()` / `capLines()` BEFORE fields reach the docx builder so an oversized response can't blow up Word.
- **Array fields (`decisions`, `todos`, `agenda`, `minutes`, `qa`) defaulted to `['']`** when empty — `docx` crashes on empty cell arrays.
- **Language directive in the JSON-generation prompt** so decisions/todos/minutes come back in the meeting's language.

### ❌ DO NOT do these

- **Do NOT re-import `fs`** — dead import removed; file is streamed in memory.
- **Do NOT bypass `capText` / `capLines`.** Word opens but looks broken if a cell has 50 k chars.

---

## Client library (`extension/src/lib/config.ts`, `extension/src/lib/anthropic.ts`, `extension/src/lib/messages.ts`)

### ✅ MUST preserve

- **`isSafeServerUrl()` accepts ONLY** `http(s)://localhost:3456`, `http(s)://127.0.0.1:3456`, `http(s)://[::1]:3456`. Port must be explicitly present and must be `3456` — URLs without a port (e.g. `http://localhost`) are rejected. The server URL is written to `chrome.storage.local` directly; there is no `setServerUrl()` function. Validation happens on read in `getServerUrl()`, which silently falls back to `http://localhost:3456` for any unsafe or missing value.
- **`getServerUrl()` strips trailing slashes** — request URLs concatenate `${url}/endpoint`, a trailing slash produces `//endpoint` and a 404.
- **`generateMeetingNotesStream()` signature**: `(transcript, onChunk, meetingTitle?, participants?, externalSignal?, language?)` — AbortSignal is threaded through so the UI can cancel.
- **`HEALTH_CHECK_TIMEOUT_MS` is short (few seconds)** and `REQUEST_TIMEOUT_MS` is long — don't unify them.

### ❌ DO NOT do these

- **Do NOT accept arbitrary URLs as `serverUrl` in `chrome.storage.local`.** `getServerUrl()` validates on read via `isSafeServerUrl()` and falls back to the default; any unsafe stored value is silently ignored. An attacker-controlled remote URL would be rejected at read time, but never write one deliberately.
- **Do NOT add `http://0.0.0.0`** to the safe list — it's not local on all platforms.

---

## UI / UX / CSS

- **Popups float above every pane (`ui/screens/shell/Floating.tsx`).** A menu, popover or picker opened from a
  button (or a right-click point) renders through `Floating`, in the page body, fixed next to its anchor: below or
  above (the side with room), slid inside the window, closed on Esc or an outside click. A popup rendered in place
  inside a pane is cut off by the pane's scrolling edge or drawn under the next pane (the Code Assistant's Route
  history under the Explorer). Pass the popup's own className, role and handlers to `Floating` (it is the popup
  element); do not wrap an absolutely positioned popup in it. Full-window dialogs stay `position: fixed` scrims.

### ✅ MUST preserve

- **Responsive layout down to 280 px width.**
  - `.app { height: 100vh; display: flex; flex-direction: column }` adapts vertically.
  - `.content { flex: 1; overflow-y: auto }` scrolls independently.
  - `.controls-row { flex-wrap: wrap }` — Start button + language selector stack when narrow.
  - `.tabs { overflow-x: auto; white-space: nowrap }` — 5 tabs horizontally scroll below ~380 px.
  - `.server-offline { flex-wrap: wrap }` — banner buttons drop below message.
  - `@media (max-width: 380px)` and `@media (max-width: 320px)` tighten padding, font size, tab padding, language-select width.
- **Bilingual toggle OFF by default.** Japanese is the default primary language.
- **Capture-mode subtitle** correctly reflects active mode: "Using platform captions (CC)" vs "Microphone mode [· bilingual]".
- **Speaker renaming persists** via `chrome.storage.local`.
- **Settings tab sections:** Microphone selector, Volume boost (50–300 %), Diagnostics grid (recording/platform/captions received/last caption), About/version.
- **First-run hint banner** on the Transcript tab, dismissible, remembered across sessions.
- **`diagnostics-grid`** uses `grid-template-columns: auto 1fr` — key column sizes to content, value column stretches.
- **ExportMenu** accepts `language` prop and forwards to `/generate-docx`.
- **Focus rings** via `:focus-visible` with `outline: 2px solid var(--color-primary)`.

### ❌ DO NOT do these

- **Do NOT ask for microphone permission on side panel load.** Only request on Start Recording AND only when in mic mode.
- **Do NOT show a raw API key input in the side panel Settings.** The optional per-user `claude.apiKey` is managed only through the authenticated credential-vault flow (`/auth` vault endpoints), which encrypts it at rest — it is never entered or held in the side panel UI.
- **Do NOT set fixed pixel widths on any root container.** Must reflow to any width.
- **Do NOT remove `flex-wrap` from `.controls-row`, `.export-menu`, `.export-actions`, `.questions-chip-row`, `.server-offline`.**
- **Do NOT add a horizontal-scroll trap** via `overflow-x: hidden` on `.app`; that breaks the `.tabs` horizontal scroll fallback.

---

## Pop-out → native app

The floating `chrome.windows.create` popup was removed. The pop-out button now sends `MsgType.OPEN_POPUP`; the service worker handles it by opening a tab to `${serverUrl}/launch-app?to=transcript`, which 302s the browser into the `llmide://` custom scheme so the native macOS app comes to the front. Chrome MV3 blocks direct `llmide://` navigation from an extension origin; the server redirect bypasses that restriction.

### ✅ MUST preserve

- **`OPEN_POPUP` handler in service-worker.ts** calls `openDesktopDeepLink()` — do not remove or bypass it.
- **`chrome.sidePanel.open()`** is still called alongside the deep-link so the side panel opens in the same window if it was closed.

### ❌ DO NOT do these

- **Do NOT reintroduce `chrome.windows.create` with `type: 'popup'`.** The floating popup was removed because it created a confusing "second screen" alongside the side panel and the Mac app.
- **Do NOT navigate directly to `llmide://` from extension code** — Chrome MV3 silently blocks custom-scheme navigation from `chrome-extension://` origins.

---

## Build & runtime invariants

- **Vite + `@crxjs/vite-plugin`** — content script paths get hashed; the service worker reads them from the manifest at runtime.
- **`npm run build`** must finish with zero TS errors. Keep `tsc --noEmit` clean.
- **Manifest V3**: service worker, not background page. Do not reintroduce persistent background.
- **Chrome min version**: modern stable (side panel API requires Chrome 114+).
- **Node min version**: 20+ for the local server (uses top-level await, native fetch).

---

## Generated artifacts (HTTP inventory)

`schema/http/INVENTORY.md` is a generated snapshot, not a reviewed artifact. The 133 commits that touched it were churn: a changed route or caller shifted a line and the committed copy had to be regenerated by hand before a push.

- **Never hand-edit the snapshot and never commit it just to make a push pass.** `make inventory` regenerates it when you want a current copy; `make inventory-check` is the full drift check, for a deliberate freshness audit only. Neither is part of a push gate.
- **The contract gate enforces coverage, not the committed diff.** `make contract-gates` runs `node scripts/http-inventory.mjs --coverage`, which builds the roster + handler + client model and fails on real inconsistencies: a roster path with no handler (and no reasoned `ALLOWLIST.noHandler` entry), a client path outside the roster (and no reasoned `ALLOWLIST.clientNotInRoster` entry), a duplicate, or a stale allowlist entry. It never reads or compares `INVENTORY.md`.
- **Drift cannot block a push.** `.githooks/pre-push` runs the same coverage gate; it only prints a note when the snapshot is older than the code. `.github/workflows/contract-ci.yml` regenerates `INVENTORY.md` and uploads it as the `http-inventory` artifact — it never commits it back to `main`, so there is no bot commit and no branch-protection fight.
- **Tests read the generator output, not the snapshot.** `extension/tests/extension-routes-table.test.mjs` imports `buildInventoryModel()` from the script; `scripts/http-inventory.test.mjs` is part of `make contract-gates` and proves the rule end to end: a stale snapshot passes, while a client path outside the roster or a roster route with no handler fails.
- **Full check semantics are preserved.** `node scripts/http-inventory.mjs --check` still exits 1 on a stale or missing file and on any coverage inconsistency; it is just no longer the gate. Do not turn the coverage gate back into a drift gate to "keep the file fresh" — CI does that.
- **Cite routes by path, not by snapshot line number.** Docs that mention `schema/http/INVENTORY.md:<line>` describe the route fact; line numbers in a regenerated file are not stable.

---

## Testing checklist before merging caption / transcript / LLM changes

Run through this against a real meeting before merging:

### Caption fidelity

- [ ] Short Japanese captions (`はい。`, `ハロー！`) appear in transcript
- [ ] Long multi-sentence captions appear as ONE transcript line (not many)
- [ ] Same speaker talking continuously stays on one line (sub-5 s pauses don't split)
- [ ] Different speakers produce different lines with their real Meet names
- [ ] Combined-speaker labels (`& N others`, `他N名`) are stripped to just the speaker
- [ ] UI text does NOT appear: toolbar, clocks, meeting ID, dial-in, effects, CC settings
- [ ] Repeated phrases within a caption are deduplicated
- [ ] CC self-corrections show only the final text, not both versions
- [ ] Works when sharing screen (layout shifts don't break capture)
- [ ] Works when extension is loaded AFTER Meet tab was opened (auto-injection)
- [ ] Works on Teams (`data-tid="closed-caption-*"`) and Zoom web
- [ ] Falls back to mic-based Web Speech API on unsupported platforms

### LLM output

- [ ] Change primary language → Notes heading + bullets come back in that language
- [ ] Change primary language → Chat reply comes back in that language (even if user typed English)
- [ ] Change primary language → Questions H2 headings are localized (対立/要確認/要説明 etc.)
- [ ] DOCX export produces correct font (MS Gothic for JA) and language
- [ ] Stale server (pre–`/generate-questions`) shows the yellow "restart" banner, not a raw 404

### Cross-context sync

- [ ] Start recording in side panel → pop out → popup shows `isRecording: true` and live captions
- [ ] Rename speaker in popup → side panel reflects the rename
- [ ] Chat in side panel → popup shows the same history

### Responsive

- [ ] Side panel at 280 px: tabs horizontally scroll, controls wrap, no clipping
- [ ] Side panel at 420 px: everything fits, no horizontal scroll
- [ ] Side panel maximized: content fills vertically, export buttons wrap cleanly
- [ ] Side panel resized to 300 px: chat input stays pinned to bottom

### Security

- [ ] `GET http://evil.example/` with the extension running does NOT reach the server (CORS)
- [ ] Setting `chrome.storage.local` `serverUrl` to `'http://evil.example'` is rejected by `isSafeServerUrl()` on read; `getServerUrl()` falls back to the default
- [ ] Server terminal shows access log lines for each browser request
- [ ] Meeting with `<<<END>>>` spoken aloud does not break AI output (sanitizer strips it)

---

## SQLite concurrency model (`extension/kb/db.mjs`)

### ✅ MUST understand

- **better-sqlite3 is a single-writer library.** All writes are serialized by the V8 event loop — there is no connection pool and no write concurrency within a single Node process. This is by design and is safe for a localhost server serving one user.
- **WAL mode is enabled.** Readers never block writers and writers never block readers in WAL mode; concurrent read + write is safe as long as there is only one writer process (which is always true here).
- **DO NOT open a second Node process** (e.g. a migration CLI running while the server is up) and write to the same database file at the same time. better-sqlite3 uses synchronous I/O; two writers on the same WAL file will corrupt it.
- **All multi-step mutations must use `db.transaction()`** — for example `mergeTaskMeta()` and `registerUser()`. better-sqlite3 transactions are the only mechanism that provides atomicity + isolation against interleaved event-loop ticks.
- **`model_facts` (`extension/kb/model-facts.mjs`) is deliberately install-wide, with no `userId`.** It holds public model facts (context window and output limit as the SDK reports them), not user data, so every user shares one row per model. Do not add per-user scoping to it, and do not store anything user-specific in it.
- **`getDb()` returns a module-singleton** — the same `Database` instance is reused for the server's lifetime. Do not close and re-open it within a request handler.

### ❌ DO NOT do these

- **Do NOT run `node scripts/backup.mjs` while the server is up without quiescing writes.** The backup script is WAL-aware (`VACUUM INTO`) and safe to run concurrently for reads, but verify before adding writes to the backup path.
- **Do NOT fork child processes that open the DB.** Use the in-process `extension/kb/db.mjs` API from the same event loop instead.
- **Do NOT set `PRAGMA journal_mode = DELETE`** (disables WAL). The WAL pragma is applied by the migration runner on first boot and must not be reverted.
- **Do NOT write a migration that rebuilds a large table or index.** Migrations run synchronously on the server's first `getDb()` (the `/health` request), and the Mac app kills a server that has not answered `/health` within 20 s (`BackendManager.waitForReadyThenRun`) — then restarts it mid-migration, which rolls back and repeats. Rebuilding the trigram `search` index took 10–20 s on a real database. Swap triggers and add side tables instead, and let later writes migrate rows lazily (0037 is the pattern).
- **Do NOT pass a scalar `(SELECT …)` as a VALUE argument of a JSON constructor in a migration; wrap it in `json(...)`.** SQLite >= 3.54 no longer carries the JSON subtype across a scalar-subquery boundary, so a bare subquery that returns JSON is stored as a JSON *string* of the object's text (0043 did this; 0080 repairs it). `json((SELECT …))` yields an object on every version; `(SELECT …)->'$'` also keeps the subtype. Pinned by the static guard in `tests/migration-0080-review-payload-subtype.test.mjs`. It scans only `.sql` migrations numbered 0080 or higher (0043 is excluded as applied history) and checks value positions only: arguments 2, 4, 6… of `json_set` / `json_insert` / `json_replace`, the values (odd positions) of `json_object` / `json_group_object`, and every argument of `json_array` / `json_group_array` (and the `jsonb_` twins). The target document, paths and keys are not checked, and `json_patch` is exempt (it parses text arguments). A value argument is a violation when it is a subquery in parentheses (redundant outer parentheses and `WITH …` included) or a `COALESCE` / `IFNULL` / `CASE` expression containing one (deliberately conservative). A subquery returning a plain number or text cannot be told apart statically, so it is flagged too: make it explicit with `CAST((SELECT …) AS INTEGER|REAL|TEXT)`. JS data steps and runtime SQL are not scanned.
- **Do NOT rebuild `search` without carrying `search_source_rowid` along.** The `sources` triggers find their FTS row through that map (0037); a copy-and-recreate like 0033 renumbers the rows, so a mapped rowid would then point at some OTHER row — a source update would silently delete an unrelated meeting's or plan's FTS row and leave its own stale copy behind. Either copy `rowid` explicitly or `DELETE FROM search_source_rowid` in the same migration (the legacy `*_legacy` triggers then handle every source the slow way, once).
- **Do NOT gate a slow trigger statement with a WHERE term.** Measured: `NOT EXISTS (…)` as a WHERE term inside a trigger body still scans the FTS table on every row; only a trigger's own `WHEN` clause skips the body.

---

### agent.db (`extension/kb/agent-db.mjs`, `extension/kb/agent-store.mjs`)

- **MUST understand:** agent-run history lives in a separate SQLite file, `agent.db`, beside the main DB: in `LLMIDE_DATA_DIR` when that is set (the Mac app sets it), or beside an explicit `LLMIDE_DB_PATH` (`LLMIDE_AGENT_DB_PATH` overrides it). It is in the same process, so the single-writer rule above still applies.
- **MUST preserve:** every write to `agent.db` is best-effort. Enqueueing never throws and never blocks a model turn; a failed batch is dropped and counted in `store_meta.dropped_rows`. A corrupt file is quarantined under a unique `agent.db.corrupt-<ts>[-n]` name and recreated; a boot never fails because of it.
- **MUST preserve:** live state (sessions, memory, permissions, approvals, personas, feedback, `model_limits`, `quota_state`, `usage_ledger`) stays in the main DB. Cleaning never touches it. Tests use a temp `agent.db` derived from the test DB path, never `kb/agent.db`.
- **DO NOT** store prompts, responses, tool arguments or error messages in `agent.db`. Codes, counts, sizes and ids only.
- **MUST preserve (rollup vs open runs):** the rollup never folds a run still `running`, nor that run's tool events and composition rows; they stay raw and fold after the run closes. Run recording (chat, Loop, meeting, auto-task, dispatch, review) is best-effort and never changes a run's result.
- **MUST preserve (shadow metrics):** the `shadow` block of `GET /kb/storage` carries counts only (state, windows, pairs, scored queries, mean overlap, timestamps). No query text, sample rows, provider or model names.
- **MUST preserve (usage shadow):** `usage_ledger` in the main DB is authoritative. `agent.db` `usage_calls` is a shadow only: it mirrors each ledger row after the boot step has set its id floor, and no budget or limit read uses it yet. Budget reads must fail closed to the ledger whenever `agent.db` is down, quarantined or mismatched (a lost shadow row would otherwise loosen a cap). `Clear` never deletes `usage_calls`.

## GitHub PR / codegen-apply (`extension/agents/github-pr.mjs`)

### Data move: repo kb → data dir (`extension/kb/data-dir-migration.mjs`)

- **MUST preserve:** every move runs under the `.migrating-lock` directory in the data dir. Nothing is wiped while another live pid holds it, and the `data.db` check is repeated under the lock. A dead pid's lock is stale.
- **MUST preserve:** the legacy DB is held with an EXCLUSIVE lock for the whole move. If that lock cannot be taken, nothing moves. An idle server connection counts.
- **MUST preserve:** nothing is deleted before the committed copy is fsynced and verified again (integrity_check, counts, `sqlite_sequence`, secrets bytes, agent-sdk manifest). Originals become `<name>.pre-move`, kept for one boot, and are deleted only by a later boot that opened the DB healthily.
- **DO NOT** remove a `data.db` from the retry path, and treat a zero-byte or table-less `data.db` with no marker as not migrated (move it aside as `data.db.empty-<stamp>`).
- **DO NOT** start the repo-kb layout on a moved kb (`MOVED-TO-APP-SUPPORT.txt` present, `kb/data.db` absent): the tripwire refuses unless `LLMIDE_ALLOW_EMPTY_LEGACY=1`.
- **DO NOT** resolve dev secrets (or create any file) in the repo kb on a moved kb: `core/config.mjs` applies the tripwire before `loadDevSecrets`, and test runs use ephemeral in-memory secrets.
- **DO NOT** prune backups outside the data dir's `backups/`, and never in the repo-kb layout (`config.backupPrune`).
- **Known limit:** Node has no `F_FULLFSYNC`; on macOS the fsync is a plain fsync, so the `.pre-move` copies are the protection against power loss.

## Database backups, maintenance and restore (`extension/kb/backup-databases.mjs`, `extension/kb/maintenance.mjs`, `extension/kb/restore-backup.mjs`)

The server's backup is a PAIR — `data.db` plus `agent.db` — and maintenance /
restore are explicit, bounded operations. Guide:
[maintain-and-restore-database.md](../how-to/maintain-and-restore-database.md).

### ✅ MUST preserve

- **Every backup path writes both files.** `/admin/backup`, the 24-hour auto backup and `npm run backup` all snapshot `data.db` and, when it exists, `agent.db` beside it (`data-<stamp>.db` + `data-<stamp>.agent.db`). The reports carry both paths and byte counts.
- **Retention counts pairs.** `kb/backup-retention.mjs` matches `data-<unix>(.agent)?.db`, groups by the unix stamp, keeps the newest `LLMIDE_BACKUP_KEEP` groups and deletes both files of an older group together. A directory with any other file is still not pruned.
- **Maintenance is an explicit point, never a request/startup hook.** `POST /admin/maintenance` (admin, in-process) or `npm run maintain` (offline CLI) only. Each pass is bounded by pages and wall-clock time, yields between batches, and stops between batches while a chat/Loop/meeting run is in flight.
- **FTS work is bounded.** `'merge'` in page slices; a full FTS5 `'optimize'` only when the database is small (`optimizeMaxPages`), never on a large index. The pass never runs a full `VACUUM`.
- **Incremental vacuum only in INCREMENTAL mode.** `PRAGMA incremental_vacuum(N)` is sliced and only when `PRAGMA auto_vacuum = 2`; otherwise the report says `vacuum.skipped: "not-incremental"` and the docs give the one-time offline step. New databases are created with `auto_vacuum = INCREMENTAL`.
- **Restore verifies before it replaces.** Both backups pass `integrity_check` + `quick_check`, have tables and (data.db) an applied `schema_migrations` version before any live file moves. The live DBs must be quiescent (`BEGIN IMMEDIATE`; a running core is `live-in-use`).
- **Restore is pair-wide and reversible.** Live files are snapshotted to `*.pre-restore-<stamp>.db`, both backups are staged and verified again, old files move to `*.restore-replaced-<stamp>` (not deleted), the staged files are renamed in and verified. Any failure removes the new files and moves both old halves back; a failed restore keeps the replaced copies rather than deleting the only remaining copy.

### ❌ DO NOT do these

- **Do NOT back up only `data.db`** — a restore that brings back the main DB with a newer `agent.db` (or none) is inconsistent.
- **Do NOT prune one half of a backup pair**, or count a pair as two retention slots.
- **Do NOT run maintenance from a request path, a boot hook or a timer**, and do not replace the bounded FTS merge with an unbounded `'optimize'` or a full `VACUUM`.
- **Do NOT run `PRAGMA incremental_vacuum` on a non-INCREMENTAL database and call it freed space**; report the truth and leave the one-time VACUUM to the operator.
- **Do NOT restore without verifying both backups first, without a pre-restore snapshot, or while the server/core holds the file open.**
- **DO NOT** open a second Node process that writes a live DB; the offline CLI probes the write lock and refuses.

## Legacy Mac app data import (`extension/kb/legacy-import.mjs`)

The retired Mac app's `~/Library/Application Support/llm-ide/system` is imported into the desktop's
`~/Library/Application Support/llm-ide-desktop/core` by an explicit, one-time, verified COPY. It is
not the repo-kb MOVE above and it never writes to the old folder. It runs only as the CLI
(`npm run import:legacy-data`); the desktop Settings card and host commands were removed. Guide:
[import-old-mac-data.md](../how-to/import-old-mac-data.md).

### ✅ MUST preserve (legacy Mac import)

- **Detection only; no silent import.** The old folder counts only with a real `data.db` that passes `quick_check`, has tables and an applied `schema_migrations` version. The desktop target counts as empty/initial only when it has no `data.db`, a zero-byte one, or one with no tables.
- **A non-empty desktop DB is replaced only with `--force` and a verified backup.** The helper writes `backups/pre-import-<stamp>.db`, `.agent.db` and `.dev-secrets.json` and verifies the backup BEFORE moving the live files.
- **The old folder is never changed.** No rename, delete, checkpoint or write. Source snapshots run under a `BEGIN IMMEDIATE` write lock with a read-only `VACUUM INTO` connection; the writer is closed while the reader is still open so SQLite does not checkpoint on close, and only the empty `-wal`/`-shm` sidecars this run created are removed.
- **Verify before switching, and again after.** `quick_check` on the locked source, `integrity_check` on every copy, per-table counts + `sqlite_sequence` against the source, `schema_migrations` (and `agent_schema_migrations`) versions, then the same checks plus the secrets bytes on the committed files. `data.db` is renamed last.
- **Rollback restores the previous files; it never deletes the last copy.** Old target files move to `core/.legacy-import-replaced/` (not deleted), are restored on any failure, and only removed after the post-commit verification. A failed import leaves the live DB byte-identical (plus the verified backups).
- **The vault key must follow the data.** The desktop core receives `LLMIDE_JWT_SECRET`/`LLMIDE_VAULT_KEY` from the OS keychain, which wins over `.dev-secrets.json`. The CLI does not touch the keychain, so the guide has the user set both items from the old `.dev-secrets.json`. Secrets are never logged or put in an error.
- **Once, idempotently.** `core/legacy-import.json` is written only after the committed files verify. A completed marker plus a healthy `data.db` makes every later run a no-op. A marker without a healthy DB, or a leftover `legacy-import.journal.json`, refuses instead of importing again.
- **Never import under a live core.** If a writer holds the target DB the import refuses `target-in-use`.

### ❌ DO NOT do these (legacy Mac import)

- **Do NOT import at boot or on a timer.** No detection may change data; the explicit CLI run is the only entry point.
- **Do NOT overwrite a non-empty desktop DB without `--force` and a verified backup first.**
- **Do NOT checkpoint, rename, move or delete anything in the old folder** — including a WAL that is only cleaned up by a read.
- **Do NOT trust the marker without a healthy target DB**, or hand-edit it to force a re-import.
- **Do NOT document or ship a file-only copy as complete** when `.dev-secrets.json` exists: the core would use the keychain key and the imported vault would not open.
- **Do NOT log, return or error with a JWT secret, vault key or decrypted value.**

### ✅ MUST understand

- **`git push` uses the user's ambient credentials.** The PR flow calls `git push -u origin <branch>` using whatever git config / credential helper the user has set up on their machine (SSH key, HTTPS keychain, etc.). No token is passed to the server; the server never stores one.
- **Save token also writes the token to the OS git credential helper** for that host (Settings → Repositories, local mode only; `git_credential.rs`, verified by a `git credential fill` read-back). The webview chooses the host; accepted because the webview supplies the token itself.
- **The working tree must be clean before `openPullRequest()`** — the function now checks `git status --porcelain` and throws if there are uncommitted changes outside `.llmide-auto/`. This prevents codegen-generated files from accidentally staging the user's WIP alongside the auto-generated artifacts.
- **Branch names are prefixed `llmide/auto/<slug>`** — the slug is derived from `taskId` (lowercase alphanumeric + `-_`) so the branch name is deterministic and safe. A branch with the same name existing locally causes an explicit error; the user must delete or rename it before retrying.
- **The function stages ONLY `.llmide-auto/<taskId>/`** — it never stages the rest of the repo.

### ❌ DO NOT do these

- **Do NOT pass a `ghToken` to `execGit` as an env var or argument.** Token handling is GitHub API only (PR creation); git transport uses the system credential helper.
- **Do NOT call `git stash` inside `openPullRequest()`.** Stashing is destructive and non-obvious to the user. Instead, fail fast with the `status --porcelain` check and let the user resolve it.
- **Do NOT remove the branch-exists guard.** Silently force-pushing would clobber work the user may have done on a branch with the same name.

---

## Tool-call fences must never reach the user (`extension/llm_agent/runtime/{loop,fence}.mjs`)

### ✅ MUST preserve

- **The streaming filter detects `<<<TOOL_CALL>>>` ANYWHERE in the output, not just at position 0.** It originally sniffed the first 15 characters and then forwarded the rest of the call unconditionally, so the commonest shape — a sentence of narration followed by a fence — streamed raw JSON straight into the chat bubble. It also holds back any tail that could still become the marker, so a fence split across deltas (`…<<<TOOL_` + `CALL>>>`) can't slip through in pieces.
- **`stripFenceRemnants` runs on every user-visible reply path** (final answer, deadline reply, iteration-cap reply, pendingTool replies, and both native-loop returns). `parseFence` only removes a *well-formed* fence, so a near-miss spelling or a **ZWJ-redacted** fence is handed to the user as prose. The redacted case is self-sustaining: `redactFence` neutralises sentinels in replayed history, the model imitates the redacted spelling it sees, and the parser can't match it — so it recurs until something strips it.
- **`stripFenceRemnants` only strips a marker when a JSON object follows it.** This repo documents the fence protocol, and the agent must still be able to *explain* it; prose that merely mentions `<<<TOOL_CALL>>>` is preserved.
- **Group the alternation in the loose marker regex** (`(?:END_?TOOL_?CALL|TOOL_?CALL)`). Without `(?:…)` the `|` splits the whole pattern and the match starts at the word instead of the brackets, leaving a stray `<<<` in the reply while still passing a naive "no TOOL_CALL" assertion.
- **Progress events carry a `detail`** (the file / query / command) and the client renders a verb + target ("Reading Foo.swift"), never the tool's wire name. Keep `detail` short — it crosses SSE on every tool call and renders on one line.

### ❌ DO NOT do these

- **Do NOT put tool steps into `CodeAssistTurn`.** `turnActivity` is display-only, like `turnModes`: `CodeAssistTurn` is persisted *and* replayed to the model, which does not need its own tool log fed back to it.
- **Do NOT make `stripFenceRemnants` greedy** (e.g. strip any `<<<`…`>>>` pair). That silently mangles legitimate answers about the protocol and about this repo's own source.

---

## Tool permissions — "always allow" rules (`extension/kb/tool-permissions.mjs`, `llm_agent/sdk/engine.mjs` canUseTool, `llm_agent/tools/registry.mjs` run-bash)

### ✅ MUST preserve

- **The safety gate runs FIRST, a rule only skips the prompt tier.** `blocked` and write containment are decided before any rule, session grant or mode is consulted — in every mode, `bypass` included.
- **Rules are per user × project × tool, and shell rules are command PREFIXES** (`npm test`, `git status`), matched at a word boundary. A compound command (`;`, `&&`, `|`, redirects, `$(…)`, backticks, `${…}`, newlines) never matches a rule and is never offered one.
- **Every mode honours saved rules.** `manual` (the pre-v55 spelling of `ask`) used to ignore them — which is why "Always Allow" was saved and then never took effect.
- **"Allow all edits in this chat" is in memory only** (per user + chat session), never persisted.
- **The sandbox's network ask (`SandboxNetworkAccess {host, port}`) is a real approval, and its rules are per HOST.** An org's managed Claude Code settings can force the sandbox on (`settingSources: []` does not drop the policy tier); a command reaching a non-allow-listed host then calls `canUseTool` with this pseudo-tool. It used to hit the unknown-tool deny — npm got a 403 "(user denied)" and plan execution stopped with the user never asked. Bypass or a saved host rule allows, restricted modes deny, anything else shows the card. Whether the sandbox is on is stated by `LLMIDE_V2_SANDBOX` (`inherit` default = pass no `options.sandbox`, so managed settings decide as before; `off` / `on` pass an explicit value, `on` keeping `bashNeedsPerCallApproval` authoritative).

### ❌ DO NOT do these

- **Do NOT reintroduce a tool-wide grant for shell tools** — one "Always Allow Bash" letting every command in every repo run unasked is the defect the prefix rules replaced.
- **Do NOT offer or honour a tool-wide `SandboxNetworkAccess` rule** — it would open every host to every sandboxed command.
- **Do NOT honour the pre-0034 `tool_approvals` rows** — they are global and listed only so they can be removed.

## Desktop Loop shell execution (`desktop/src-tauri/src/{loop_runner,loop_approval}.rs`)

### ✅ MUST preserve

- **A Loop shell command runs only under a host-minted token pinned to its exact SHA-256 (R-014#2).** Since 2026-12-14 (owner decision) the host mints the grant WITHOUT a dialog (`loop_approval.rs` `auto_approve`); `loop_approval_status` mints one too, so a scheduled run never skips for want of approval. The host still derives the stage list and every fault `verify:` command itself and binds the token to the command hashes, loop/stage (or fault path) and folder; `loop_run_stage` and `loop_run_fault_verify` refuse before spawning when the token is missing, expired, scoped elsewhere, or the command changed.
- **Editing a command AFTER approval invalidates the approval.** Approval is checked against the CURRENT bytes the host re-reads; a changed hash returns `the command changed since it was approved; nothing ran`. There is no fallback that runs the unapproved command.
- **`system/loop.json` is untrusted input, not a command source the page can bypass.** The webview supplies only a loop/stage id or a project-relative fault path. `loop_approve_loop` pins every shell stage's command hash BEFORE the first process starts, so a changed later stage is refused by its `loop_run_stage` token check instead of running under an old approval.
- **A loop may keep an installed environment between Factory runs (`config.envCache`).** Every Factory run gets a fresh worktree, so a project whose tests need a venv or `node_modules` would reinstall it each time. `envCache = { keyFiles, setup, paths }` in `system/loop.json` makes `loop_env_prepare` (`loop_env_cache.rs`) copy `paths` from `<project>/system/loop-env-cache/<sha256 of setup + paths + keyFiles + OS/CPU>/` into the worktree, or on a miss run `setup` once and store the result. The setup command is approved with the loop's other commands under the reserved stage id `__env_cache_setup__` (`loop_request`), so a miss never opens a second dialog and an edited `setup` needs a new approval; a hit runs no command at all. Each run gets its OWN copy (never a link to a shared folder), text files that name the old worktree (venv shebangs, `pyvenv.cfg`, `.pth`) are rewritten to the new one, at most 4 keys are kept (least recently used go first), and the cache folder is excluded from git like `system/loop-worktrees/`. Paths are plain relative paths (no `..`, `.git` or `.factory`); an invalid `envCache` is an error, never a silent skip. `setup` must create every `paths` entry; list `.python-version` or similar in `keyFiles` when the interpreter should invalidate the cache. Pinned by `loop_env_cache_tests.rs` and `ui/screens/loop/tests/native-run-manager.test.mjs`.
- **A scheduled run never prompts.** `loop_approval_status` mints or reuses a grant for the exact same command set. The grant lasts up to `GRANT_TTL_MS` (7 days) and survives app restarts (persisted, data only and never tokens, in `loop-approvals.json` in the desktop data dir, mode 0600); past that, the next status check mints a fresh one. `loop_revoke_approvals` clears every grant on demand.
- **Non-shell stages stay functional.** `regressionSweep` (the deterministic no-op/refusal slice), `skill`, `testMap`, `artifactCheck`, `codeGraph` and `testPrune` do not require a shell approval; only commands the host will execute do.

### ❌ DO NOT do these

- **Do NOT let the page mint or forge a Loop token** (`window.confirm`, a localStorage approval, a query param). The token the host mints from the commands it re-read is the proof.
- **Do NOT accept a command string from the webview** or expose `run_command_at`/`run_command_cancellable` as a Loop entry point. `run_command_cancellable` is Self-Heal's fixed-script helper only.
- **Do NOT mint a Loop token for a command the host did not read itself.** There is no dialog (2026-12-14); the token still covers exactly the commands the host re-read from `system/loop.json`.
- **Do NOT blanket-approve every shell command in every project.** A grant is scoped to the shown hashes, loop/stage, canonical folder and expiry; a changed command or another loop/folder is refused.
- **`extensions.worktreeConfig` is accepted only because every `config.worktree` is scanned.** `git::check_git_dir` runs `config` and `config.worktree` of each validated git dir (the guarded one and the common one, so the main and the linked worktree's file) through the same `git_config.rs` allowlist, whether or not the key is set. Do not accept the key on any path that skips that scan; a refused key inside a `config.worktree` is `untrusted_repo_config`. Pinned by `git::tests::worktree_config_*`, `a_linked_worktrees_config_worktree_is_scanned`.

## Loop self-improvement (`extension/kb/loop-improve.mjs`, `ui/screens/loop/native/improve/`)

A review proposes changes to a loop; a person accepts them. Design: [Loop Engineering](loop-engineering.md#self-improvement).

### ✅ MUST preserve

- **Changes pass `validateChange` only.** It is deny-by-default and runs on parse and again on apply; nothing else edits a loop on the AI's behalf.
- **A loop never weakens its own checks.** Only advisory steps can be turned off, `reviewAfter` only on, `runOnce` only on regular skill steps, no addendum on gate skills or in step-review messages, `maxCostUsd` never raised, gate skills never moved. Factory loops accept only the addendum, `maxRepairsPerStage` and `stageDelaySeconds`.
- **The review is read-only and fenced.** It runs with `readOnly: true` and all loop, history and signal text is data inside fences. Improvement data and `system/loop.json` stay out of the agent's write scope.
- **Signals are fail-open.** A failed post never blocks a run or an edit.
- **Apply is refused while any run is starting or running**, and re-checks against the current loop.

### ❌ DO NOT do these

- **Do NOT add an auto-apply path**, including an automatic revert on a "worse" outcome.
- **Do NOT propose without evidence**: at least 2 runs, or at least 1 user signal; an `improvement_outcome` never counts on its own. A "worse" outcome is only highlighted in the panel with Undo.

## Factory runs and worktrees (`desktop/src-tauri/src/loop_worktree.rs`, `ui/screens/loop/native/{runner,artifact,factory}.ts`, `extension/agents/factory-ship.mjs`)

A Factory run takes one work item through intake → plan → implement → verify → review in its own git worktree; after a pass the user may ship it as a draft PR/MR.

### ✅ MUST preserve

- **The agent never pushes, merges or holds a token.** Only `POST /kb/loop/ship`, triggered by a user click, commits, pushes and opens the PR/MR — in the core, with the user's credentials, after `scanForSecrets`.
- **Draft only.** Ship opens draft GitHub PRs and draft gitlab.com MRs only. Nothing auto-merges.
- **The agent never edits the main working tree.** A worktree run's agent edits stay inside its worktree. The app itself writes in the main tree only its own reports and state: each run's report (`run.md` plus plan copies) under `llm-doc/loop/runs/<yyyy>/<MM>/<stamp>-<loop slug>/` (a Regression run reports under `llm-doc/regression/<yyyy>/<MM>/<stamp>-<loop slug>/`) (shown in the Library under LLM DOC; excluded from the ship diff and the state copy), the state under `llm-doc/loop/test/` and `system/`, and the readiness copy under `llm-doc/factory/<yyyy>/<MM>/<run_id>-readiness.md`. The Library classifies by the host's `notes_root_get.project` flag: with a project open every path outside `source/` is a generated note (LLM DOC section by first folder).
- **Worktrees are never deleted without a user action, with one exception.** Only Discard removes a worktree and its branch, except that a run which PASSED with an empty diff (read successfully) removes its loop's worktree and branch at its end, and only when the branch has no commit beyond its base and nothing is uncommitted (`run-end.ts`, host `remove_if_empty_in`). The Loop's saved state (`system/loop/`, `llm-doc/loop/test/`) is copied back to the main tree before any removal. Board Clean up never removes a `loop/` worktree. **Every push is fast-forward only**, except the first push of a branch restarted after the provider confirmed its previous MR merged: the core retries a rejected push with `--force-with-lease` pinned to that MR's head sha, which it read from the provider itself (`mergedHeadOf`); any other remote commit makes the lease fail. The base of a loop branch is stored in `refs/llmide/base/<slug>`; an unknown base keeps the branch. A failed, cancelled, still-running or unreadable run is never removed; orphaned worktrees are listed, never auto-deleted.
- **Fixed layout.** Worktree `<project>/system/loop-worktrees/<run_id>`, branch `factory/<run_id>` (Factory) or `loop/<loop slug>` (every other loop: one branch, one worktree `system/loop-worktrees/<slug>` and one draft MR per loop; the slug is the run id and is `<name, max 23>-<8 hex of the loop id>`, so two loops never share a branch; `valid_run_branch` in the host and `FACTORY_BRANCH_RE` in the core accept these two shapes only and the core ties the branch to the worktree folder), work item `.factory/TASK.md`, reports `.factory/READINESS.md`, `.factory/PLAN.md`, `.factory/REVIEW.md`. When the project root is itself the repo, `system/loop-worktrees/` is listed in `.git/info/exclude`.
- **Run ids are validated before any git call.** `^[A-Za-z0-9_-]{1,64}$` through `loop_worktree::valid_run_id`. The webview passes only a `run_id`, never a path, and the host re-checks that the worktree belongs to the run's repo.
- **A run stays bound to its own project.** A Loop host command called with a `run_id` uses that run's `RunInfo.project` and worktree, never `active_root()`; `loop_cancel` with a `run_id` cancels only that run.
- **`.factory/` is excluded** from the worktree diff, from Ship's commit and from the protected-path revert.
- **Every loop runs on its own branch by default and ends in a draft MR through the Factory's `autoShipRun`** (`run-end.ts`, `worktree-run.ts` `runEndAction`; no second shipper, same blocks, human review still holds). A Regression step is not an exception: a worktree run runs each fault's `verify` command in its worktree (`loop_run_fault_verify` with `runId`, local and SSH), while the fault reports and regression checks are read from the project. The approval stays bound to the project's folders. `loop_run_stage` still refuses a `regressionSweep` stage called with a `run_id` (`Regression stages cannot run in a factory worktree`, `loop_runner.rs`), because the deterministic slice reads the main tree's faults; the UI never sends that call.
- **A repo that ships its own `.factory` entry is refused.** `loop_worktree::prepare_in` refuses when the checked-out `.factory` is a symlink or not a directory, or `.factory/TASK.md` already exists, and removes the new worktree; `TASK.md` is created with `create_new`, so it is never written through a link.
- **Intake and Review write only under `.factory/`.** Their agent runs send `writeScope: ".factory"` to `/kb/loop/agent-run`; any other `writeScope` value is a 400 `invalid_write_scope`.
- **Claude only.** Agent stages go through `POST /kb/loop/agent-run`; there is no Codex or Gemini write mode.
- **Gates read an explicit verdict line.** The `verdict` artifact rule reads one named file (dot-folders allowed) and fails when the file or the exact line is missing. The `factory-intake` and `factory-review` skills end their reports with exactly one `Verdict: …` line.
- **A `runOnce` stage runs once per run.** After it passes, later iterations of the same run skip it (logged `↷ <name>: passed earlier in this run`); a failed `runOnce` stage runs again.
- **New `loop.json` fields decode tolerantly.** `runOnce` defaults to `false` and is written only when `true`; `check.verdict` round-trips verbatim.
- **A failed Loop agent call still books the spend the core reports.** The loop core's `/kb/loop/agent-run` 504 carries `details.usage`; `guardedAgentCall` keeps it on the thrown outcome, and stage, repair (including an undone repair) and step-review results merge it. The run's cost, ceiling and issue summary count the failed call too. The core metered the work before it was cut off; dropping its cost made later calls look cheaper than they were. A user Stop or client disconnect has no HTTP answer to read: the core's usage ledger records that spend, but the aborted run total cannot read it.
- **A Loop stage is named in the run log before it runs.** `createStageDeps.runStage` writes `$ <stage>` first; the stage's output follows when it returns. A long agent step must be visible while it hangs, not only after it fails.
- **When no run is live, the Loop page's run log follows the selected loop.** The first load and selecting a loop while idle clear the previous log, then open that loop's latest run in the recent index (up to the 50-entry retention) or the empty log. While a run is starting or running, its live log and final notice stay visible even if another loop is selected; select the loop again after the run ends to show that loop's latest run. A past run shows its own details; the live-log Copy/Clear controls are hidden there. A stale "The loop passed" banner from the previous idle loop was the bug.

Pinned by the tests in `desktop/src-tauri/src/loop_worktree.rs` and `loop_runner.rs`, `extension/tests/loop-agent.test.mjs`, `extension/tests/factory-ship.test.mjs`, `ui/screens/loop/tests/{loop-selection-log,native-model,native-runner,native-artifact,native-factory}.test.mjs` and `loop-kit/packages/core/test/native-{stage-exec,write-guard}.test.mjs`.

### ❌ DO NOT do these

- **Do NOT give a Loop agent stage a push, merge, shell or network path, or a token.**
- **Do NOT reuse `openPullRequest` for Ship.** It checks out a branch in the given repo, refuses a dirty tree and stages only `.llmide-auto/`.
- **Do NOT accept a worktree path from the webview**, and do not resolve a call that carries a `run_id` against `active_root()`.
- **Do NOT delete a worktree** when a run ends, fails or is stopped, or when the app starts.
- **Do NOT implement a verdict gate with `expand()`** (it skips dot-folders) **or a section rule** (it passes when the header is missing).

### Phase B: the Factory board (`ui/screens/factory/`, `ui/screens/loop/native/run-manager.ts`, `extension/agents/factory-status.mjs`)

- **A Factory run has its own two-hour ceiling.** `FACTORY_TEMPLATE.config.wallClockBudgetSeconds = 7200`; the runner stops at the wall clock even when stages keep repairing.
- **The parallel-run cap is per window.** `run-manager.ts` keeps it in `localStorage` (default 2); two desktop windows can therefore run two each. Accepted for a single-window desktop; there is no core semaphore. Every parallel run also reads the same remaining month budget, exactly as chat does (`extension/CLAUDE.md` "Turn concurrency").
- **Factory runs live in the module-level run manager, never in a screen.** `ui/screens/loop/native/run-manager.ts` (`startRun`, `cancelRun`, `liveRuns`, `subscribe`) owns every live run, so switching section or project never stops or orphans one. A run stays bound to the project and `run_id` it started with; every host call carries the `run_id`, never `active_root()`.
- **Concurrency cap: default 2, clamped to 1–4** (`setConcurrency`), stored per viewer in localStorage key `llmide.factory.concurrency` with every read and write in try/catch. Runs over the cap wait in a FIFO queue.
- **Board lanes and statuses are derived, never stored.** `columnFor` (`ui/screens/factory/columns.ts`) computes the status (Inbox, Needs decision, Working, Needs you, Ready to ship, Shipped, Done; shown as a card badge) and `laneFor` / `buildLanes` (`board-model.ts`) place the card in Backlog (stored items, then open issues not on the board yet), the process step it is on or stopped at (steps from `processSteps`, the Process template), or Done (finished, not merged; merged cards leave the board), from facts each time the board is read. `<project>/system/factory/items.json` (`schemaVersion: 1`, tolerant decode) holds work items and their run ids only, never a status. Items are de-duplicated by `(source, id)`.
- **A failed status refresh keeps the last known column** with the note `status unavailable`; it never falls back to Inbox or Ready to ship. A worktree with no live run and no finished record is shown as `Interrupted` (Resume, Discard) and is never deleted without a click.
- **PR/MR comments, check names and CI text are untrusted data.** `prepareSendBack` (`ui/screens/factory/send-back.ts`) writes them to `.factory/FEEDBACK.md` through `feedbackMarkdown`, fenced with the same sanitizer as `taskMarkdown`: one open and one close fence per item, even when the text contains fence markers. Only the user's own note is unfenced. Send back is a button; there is no automatic send-back.
- **`POST /kb/loop/ship-status` reads fixed hosts only.** `extension/agents/factory-status.mjs` accepts github.com pull request and gitlab.com merge request URLs (anything else is `unsupported_url`), calls only `api.github.com` and `gitlab.com/api/v4` with redirects refused, and answers per request with a code only (`provider_error`, `unauthorized`, `unsupported_url`), never provider text or a token. The board polls it when shown and every 5 minutes while visible; the core runs no timer.
- **Factory stages are identified by role, never by key.** `factoryRole` (`ui/screens/loop/native/factory.ts`) derives the role from the skill id, the verdict file or the shell kind, because `applyTemplate` resets stage ids and keys; `configFor` narrows a run to the stages of its mode by role.
- **Do NOT** store a column on a work item, auto-delete an interrupted worktree, auto-send CI failures back, pass PR/MR text to the agent unfenced, or let a run follow the active project after a switch.

## Step review and human review (`ui/screens/loop/native/{review,review-ui}.ts`, `ui/screens/factory/review-mode.ts`)

### ✅ MUST preserve

- **`reviewAfter` and `reviewMode` are written only when they differ from the default.** `setReviewAfter` deletes the key when the value equals `effectiveReviewAfter` for an unset key; `setReviewMode("auto")` deletes `reviewMode`. This keeps `loop.json` and `system/factory-template.json` minimal.
- **`system/factory-template.json` is the single source of the Factory's review settings.** The Board's "Final review" toggle goes through `readTemplateFile` / `parseFactoryTemplate` / `formatFactoryTemplate` with an `expected_hash`, and refuses to write when the file is missing or invalid.
- **A verdict is the last non-empty line** (`parseStepVerdict`): `Verdict: approve` or `Verdict: changes`. Anything else is no verdict.
- **A run awaiting human review survives a quit and is never auto-resumed.** Auto-resume needs ALL of: the run was interrupted by an app quit, Local mode with the app-spawned core, not a manual-only loop, not a discarded card, at most once per run id, not awaiting review. If it cannot be sure (unreadable state) it starts nothing.
- **These gates stay human in every review mode:** the native shell-command approval before a run starts, the Ship secret-scan override, the CI/hook-file auto-ship block, and Intake "needs decision".
- **Request changes writes `.factory/HUMAN-REVIEW.md` and re-runs from Implement** (run mode `humanReview`).
- **Only the Factory's Implement step may delete or move files** (`extension/llm_agent/turn/loop-file-ops.mjs`, both engines): `skills/test-driven-development` with `denyWrite: .factory`, in a linked worktree under `system/loop-worktrees/`. One plain file per call that is in `HEAD` or was written in the same step, through no link, under the same rules as Write plus no CI or hook file; a move never overwrites. Never mount it for a loop that runs in the project folder. Pinned by `tests/loop-file-ops.test.mjs`.
- **Verify is tests, then the AI review of the code step's changes.** A failed Verify adds its findings to `.factory/FINDINGS.md` and re-runs the code step; a Factory review that asks for changes also writes the plan's one "Fixes from the review" section (`plan-review.ts`), which is taken out before every review, so an approval leaves no open tasks. Rounds are `maxIterations`, 1 to 3 for every loop (default 3; a stored value outside that range is clamped when loop.json is read). The same failure twice in a row stops early, and a cost or time limit stops the run too.
- **A failed run (`stopped.limit`) is never auto-shipped or held for human review; only a passed run ships or is held.** It ends with a warning and no MR (a loop gets up to 3 rounds, a lower iteration setting lowers it, and the same failure twice in a row stops it early), so a failed run no longer opens a labelled draft (tests, Review gate, `check` mode, cost/time). In auto mode no click is needed until that final warning.
- **A Factory run whose Verify fails after a code step that left the run with no project code changed stops in that round as `nochange`, with no further round.** "Changed" means the run's change in total: uncommitted and untracked paths PLUS paths committed since the run's base (Ship commits inside the worktree and a send-back reuses it, so `git status` alone would read a committed run as clean). `RunnerDeps.codeChanged` (Factory loops only, from `loop_changed_paths` with `sinceBase`; the revert snapshot keeps the uncommitted-only answer) is an unknown, never "unchanged", when the base is gone and nothing is uncommitted. It is read right after a code step passes and BEFORE Verify runs, so files the checks leave behind (a fixture, a coverage file) never count. The loop's own files are excluded by the host's own rule (`is_excluded_rel`: any `.factory` segment, `system/loop`, `llm-doc/loop/test`, `llm-doc/loop/runs`, `llm-doc/regression`); a project's own `system/` code is a change. A work item that is not a code task (closing issues in the tracker) and a project whose tests are already red no longer burn 3 rounds or get unrelated test files rewritten. An unknown answer (a failed or throwing git call) or "changed" keeps the normal loopback. The card reads "No code was changed and the tests fail". Pinned by `native-runner.test.mjs`, `native-loopback.test.mjs`, `native-stage-exec.test.mjs` and `board-model.test.mjs`.

### ❌ DO NOT

- Store `"reviewMode": "auto"` or a `reviewAfter` equal to the default.
- Ship or `holdsForHuman` a `stopped.limit` run.
- Resume a run that is awaiting review automatically.
- Write the Board toggle's change anywhere but `system/factory-template.json`.

## Agent-engine prompt cache + metering (`extension/llm_agent/sdk/{engine,turn-context}.mjs`, `routes/agent-v2.mjs`)

### ✅ MUST preserve

- **The system prompt is stable for a chat's mode.** The cache is a prefix cache in the order tools → system → messages, and a v2 chat resumes one SDK session, so a change anywhere in the system prompt invalidates the whole cached transcript behind it. Only language, system context (without recent issues/meetings), personas, guidance and the pipeline skill live there.
- **Per-turn context rides in the user message, fenced as `<<<LLMIDE_CONTEXT>>>`**: invoked skills, recent issues/meetings, session-memory facts, the task list, attachments. Each is sent only when the SDK session has not seen it (`turn-context.mjs`); the record is written only after the model received the turn, and forgotten on a compaction.
- **Session memory is for a session WITHOUT a transcript.** It is injected only when `turn-context.mjs` has no record for the SDK session (new chat, unresumable, server restart, after a compaction), chosen by recency plus relevance (`session-memory-select.mjs`). A resumed session already holds the turns the facts came from.
- **Session facts are revisable.** The extractor is shown the chat's newest session facts (`MAX_SESSION_LISTED`); a changed decision reuses its key (`[state|session-<key>]`, upserted in place) and a no-longer-true one is listed in `session_superseded`, validated against what was shown. The `session-` prefix keeps session keys from overwriting project facts copied into the same table.
- **Token totals come from `result.modelUsage`.** Streamed, each content block is its own `assistant` message carrying the same usage snapshot; summing them counted cache reads ~3× over and output only partially (a real turn: 126 metered vs 21,029 actual output tokens). One ledger row per model; non-main models are `/agent/v2/stream:internal`.
- **`result.modelUsage` is a RUNNING total per SDK session (SDK ≥ 0.3.277)** — a resumed session's first result already carries earlier turns. A turn meters the difference from its session's baseline (`usage-baseline.mjs`); a resumed turn with no baseline (server restarted) falls back to streamed usage, one entry per API response. Never meter `modelUsage` or `total_cost_usd` as-is on a resumed turn.
- **The `claude -p` fallback asks for `--output-format json`** so its calls (mode classifier, memory extraction, nested hops) are metered with tokens, not as bare runs.

- **The mode classifier sees at most ~2k chars** (head + tail, fence-neutralised — `clipForClassifier`), and an auto-continue round (`AUTO_CONTINUE_MESSAGE` + pending tasks) skips it and runs execute, in both engines.
- **v2 does not mount `ask-internal`** — its nested loop only had `search-kb` + project memory, which a v2 turn has itself; mounted descriptions naming it are rewritten (`v2Description`).
- **Reasoning effort follows the mode, never the model** (`effortForTurn`): `high` for plan/assist_plan/execute, `medium` otherwise and for bare greetings (not acknowledgements — "ok" can mean "go ahead"); none on a gateway turn.
- **`project_memory` results are tool-sized** (`PROJECT_MEMORY_TOOL_CHARS`, 10k) and a `{ text }`-only tool result goes out as plain text — it stays in the transcript for the rest of the chat.
- **v2 gets a project-memory SUMMARY in the turn's context block, not in the system prompt** (`PROJECT_MEMORY_SUMMARY_CHARS`, 2.5k): rendered `stableOnly` (repo.md, the environment note and the graph overview only — no chat facts, which are written after most turns, and no `(updated N min ago)` age, which ticks every minute) so it only changes when one of those files does, sent once per SDK session and again only when its hash changes (`memoryHash`), and skipped when no memory file made it in (the "nothing generated yet" placeholder). The model never called `project_memory` on its own, so without this the curated facts and the environment note never reached v2.

### ❌ DO NOT do these

- **Do NOT append anything that changes between turns to `systemPrompt.append`** — not session memory, tasks, issues, attachments or timestamps. Put it in the turn's context block.
- **Do NOT re-send an already-delivered attachment or fact in the message** — unlike the system prompt, the message stays in the transcript, so repeats stack up (auto-continue re-sends attachments up to 8 times).

## Code Assistant modes (`extension/llm_agent/modes/mode-personas.mjs`, `plan-pipeline.mjs`; the classic `route.mjs` was deleted in API 92)

### ✅ MUST preserve

- **The plan-like modes' persona is BINDINGS ONLY; the process is a skill file.** `plan` injects `skills/brainstorming`, `assist_plan` injects `skills/grilling`, and an Execute turn carrying `planExecute` injects `skills/executing-plans` or `skills/subagent-driven-development` — all mirrored VERBATIM from their upstreams (obra/superpowers, mattpocock/skills) into the central kit. `mode-personas.mjs` supplies only what those files cannot know: that the write action is `save-plan` into `llm-doc/plans/`, that there is no git, that facts come from `find-code`/`search-kb`/`project-memory`, and that stage 2 is reached with `load-skill`. The two long hand-written personas this replaced were a paraphrase of `.skills/skills/assist-plan/SKILL.md` that had already drifted from it — re-adding process prose here recreates that drift. `tests/mode-personas.test.mjs` pins the bindings' size and the absence of the old phase list.
- **`.skills` is the ONLY skill source — there is no fallback copy.** `default_sources`/`llm_default_sources/` (a committed, curated snapshot copied from enabled sources) was removed: `llm-sources/registry.mjs`'s `BUILTIN_ID` (`.skills`) is now the sole seeded, non-removable source, read in place, unfiltered — no `core-builtin-skills.json` allowlist any more. A brand-new user (no persisted enable state) implicitly has `BUILTIN_ID` enabled (`llm-sources/state.mjs`'s `listEnabled()` fallback) so a fresh install isn't skill-less. A registry / state file persisted *before* v44 still names `default-sources`: `seedBuiltinOnce()` drops that registry entry and `state.mjs`'s `migrateLegacyDefaultSources()` maps it onto `BUILTIN_ID` in every affected user's enabled set (`seedBuiltinOnce()` calls it itself, *before* dropping the registry row so a concurrent `pruneOrphans()` can't strip the id unmapped — which covers every seed site: boot, `GET /auth/me/llm-sources`, and the skill-library builder) — without that, such a user's only enabled source points at a deleted directory and they silently have no skills at all (the `listEnabled()` fallback doesn't apply because they *do* have an entry). Consequence: if `.skills` isn't initialized (`git submodule update --init .skills` never ran, or the checkout predates it), **every skill is unavailable**, including the planning pipeline's hardcoded ids (`plan-pipeline.mjs`'s `DISCOVER_SKILL_IDS`/`WRITE_SKILL_ID`/`EXECUTE_SKILL_IDS`) — Plan/Assist Plan/Execute modes lose their process entirely, not just one skill. This is surfaced LOUDLY, not silently: `server.mjs` logs `skills_repo_missing` at boot when `resolveCentralSkillsRepo()` resolves to nothing, and `GET /health`'s `checks.skills`/`checks.skillsError` reflect the same check on every call. `scripts/install-skills.sh` and `setup.sh` already treat a missing `.skills` submodule as a hard, fatal setup error (`set -e`) — the boot/health check exists for the separate case of starting the server directly without having run setup first. Pinned by `tests/plan-pipeline.test.mjs` (skipped, not failed, when `.skills` isn't checked out locally — see its own note on why).
- **LLM-source item selection stores the UNCHECKED set, and every writer keeps it.** `llm-sources/state.mjs` user entries are `{ enabled, disabledItems: { [sourceId]: ["<kind>:<name>"] } }` (kinds `skill|agent|command|template`; hooks/MCP stay whole-source). Absent = checked, so an item an update adds is on and an uncheck survives updates. `setEnabled`, `setItemsEnabled`, `migrateLegacyDefaultSources`, `pruneOrphans` and `pruneMissingItems` all spread the existing entry — rewriting it as `{ enabled }` silently re-checks everything. Every consumer filters: `listSkillLibrary` (chat "/", phone, Loop), `listGenerationLibrary` (Doc Gen/Visual), and `POST /kb/project/install-skills`, which passes the user's unchecked Central Skills skills/commands/agents to the kit's `install.sh --exclude` as kind-qualified `skill:`/`command:`/`agent:` entries (a skill and a command can share a name — `app-forge` — and a bare name would drop both) so they leave the project's `.claude/skills` etc. too; keys the installer can't name are dropped, not fatal. Display names are stored as-is (any non-empty, control-free name ≤ 120 chars), so a third-party "Code Reviewer" still gets a working checkbox. Library commands/agents are the kit's `commands/` + `agents/` families; the project's `config/tool/<tool>/{commands,agents}` files that aren't also in those families aren't listed and can't be unchecked. Pinned by `tests/llm-sources-state.test.mjs`, `tests/llm-sources-items.test.mjs`, the kit's `test-install.sh` (cases 7–9).
- **An LLM-source Update never discards local work.** `updateSource` refuses (409) on uncommitted changes, except in Central Skills, where they go to a `git stash` (tracked edits only, untracked files stay in place; popped again if the merge fails) and the answer's `warnings` says how to restore them; Central Skills only fast-forwards (`fetch origin main` + `merge --ff-only`, refusing a clone with local-only commits); a managed git clone moves with `reset --hard FETCH_HEAD` (the old shallow `fetch` + `checkout <ref>` left it on its previous commit). When the kit is this checkout's `.skills` submodule, the update re-runs `scripts/sync-skills.sh` (`.skills-lock` + synced tool defs). `checkSourceUpdate` never throws — failures are `status: 'unknown'`; checks run in parallel, and even `?force=1` reuses a result younger than a minute. Sync-script failures come back in `warnings`, never in `corrected`. Pinned by `tests/llm-sources-update.test.mjs` (real git against a local bare repo).
- **The server may GET fixed package-registry hosts only for MCP version checks.** `mcp/registry-versions.mjs` fetches npm dist-tags (`registry.npmjs.org`) and PyPI JSON (`pypi.org`) with a package name validated by `mcp/package-spec.mjs` BEFORE it is placed in the URL, `redirect: 'error'`, a 5 s timeout, a 1 h cache for successes and 5 min for errors. MCP version checks and the Agent SDK updater (`llm_agent/sdk/updater.mjs`) are the only exceptions to "the server fetches no URLs" (a rule that exists against SSRF on plugin installs): the host is never derived from input, so there is no SSRF surface. Update/pin/re-sync of an MCP server revokes consent and enable for EVERY user for that id.
- **A remote MCP server's OAuth sign-in is bound to its URL, and every sign-in redirect uses the port the app reached the core on.** Chat MCP servers sign in through the same client as the Library's MCP connectors (`connectors/mcp-client.mjs`; `POST /auth/mcp-connector/start|disconnect {server}`, `GET …/status?server=`). Their vault namespace is `serverOAuthId(registryId, url)` (`core/mcp-oauth-keys.mjs`), never the registry id: an id comes from a name the user types, so keying by it would hand the Miro connector's token, or a removed server's token, to whatever URL now owns that id. `mcp/mcp-config.mjs` adds `Authorization: Bearer` only from that namespace and never over a header the row already sets; `runEngineTurn` refreshes tokens within 5 minutes of `expires_at` first (capped at 10 s, never throws): one refresh per sign-in at a time (a rotated refresh token posted twice signs the user out), a failure is not retried for a minute, the refresh provider is `refreshOnly` (it never registers a client or writes a PKCE verifier, so it cannot break a sign-in open in the browser), and Sign out awaits a running refresh before clearing. Over an SSH forward the core listens on 3460+ while the laptop's browser can only reach the forward (3456-3459), so Google (auth + Library), Slack, Box and MCP redirects take the port from the request's loopback `Host` (`server/host-allowlist.mjs` `loopbackPortOf`), carry it in the flow state to the code exchange, and the Library Google flow uses the core's `/auth/google/callback` instead of a private listener there. A dynamically registered MCP client lists 3456-3459 and the core's own port. Pinned by `tests/mcp-client.test.mjs`, `tests/mcp-config.test.mjs`, `tests/mcp-connector-oauth-routes.test.mjs`, `tests/google-auth.test.mjs`, `tests/host-allowlist.test.mjs`.
- **Issue writes to GitHub/GitLab go only through `routes/issue-writes.mjs`, to fixed hosts, for the board's own issues.** `POST /kb/issues/{create,comment,close}` need the bus host proof, read the token from the vault only, call `api.github.com` or `gitlab.com/api/v4` (never a host or base URL from the request), and write only to an issue or repo already on the caller's board whose stored URL is on `github.com` / `gitlab.com` (`kb.findTicket`). A self-hosted GitLab token must never be sent to gitlab.com. A value over a limit is refused, never cut short. Audit rows never hold the text or token. The native `issues.generate` task may add a parent/child relation through the same fixed-host writer (GitHub sub-issues / GitLab work-item hierarchy); it calls the writer directly, not a public issue route, checks the board and token first, and is a pre-record Loop gate so a refusal cannot leave a passing record. Preview mode only writes `llm-doc/loop/issues/ISSUE-PLAN.*`; a missing GitLab hierarchy API falls back to the durable Issues-board mapping, never to a passing claim of a provider link. No other operation (edit, reopen, labels, PRs, a passthrough path) is added without a plan. Pinned by `extension/tests/issue-writes.test.mjs` and `extension/tests/issue-hierarchy.test.mjs`.
- **A plan-like turn first decides whether there is anything to execute** (`plan-pipeline.mjs` `TRIAGE_CLAUSE`). A question, an investigation whose output is findings, or a change already in place is answered, opening with **Nothing to execute.** — and the Mac never offers Save/Execute on a reply that opens with that line (`PlanEditPolicy.looksLikePlan`, pinned in `chat-contract-lab`). Any change, however small, still gets a plan. On the Execute side, a step with nothing to do is `skipped`, never `failed`: `failed` ends the run as "Plan execution stopped". Before this, every request was planned and the no-op plans failed at Execute.
- **Exactly ONE pipeline skill is injected per turn.** The four skills total ~58 KB; the stage split (`pipelineSkillIdFor`) is what keeps that affordable. Stage 2 (`writing-plans`) is deliberately PULLED by the model via `load-skill` rather than injected, because nothing the server can see marks the design-approval turn.
- **`load-skill` must stay `kind: 'read'`.** That is what puts it in `allowedToolNames()` for every restricted mode, which is where a skill's "now invoke <other skill>" hand-off matters most — those modes have no shell or filesystem to find it any other way.
- **Plan/Review/Document mode's tool restriction is an explicit tool-*name* allowlist (`mode-personas.mjs`'s `allowedToolNames()`), never `skill.kind`.** `run-bash` and `task-create`/`task-update` are all `kind: read` yet mutate real state (`run-bash` shells out unconfirmed; the task tools write the session's task store) — filtering by `kind` alone would leave them reachable from a "no write tools" mode.
- **Restricted modes are guarded by a tool-name allowlist, applied in two places.** `allowedToolNames(mode)` in `extension/llm_agent/modes/mode-personas.mjs` decides which tools a restricted mode gets (`extension/llm_agent/adapter/tool-bridge.mjs`, `extension/llm_agent/sdk/engine.mjs`), and `sdk/engine.mjs` denies any call to a tool outside it. `extension/llm_agent/tools/handlers/ask-internal.mjs` must stay a stub that returns `{ error, pendingTool: null }`: there is no nested loop behind it, so a write tool cannot surface through it.
- **`continueNeeded`/`tasks` in `handleCodeAssist`'s response must stay gated on `!restrictsTools(resolvedMode)`, mirroring the task-list prompt-injection gate.** Session tasks are keyed only by `userId:sessionId`, with no mode dimension, and are never cleared on a mode switch. A restricted mode can never resolve a pending task itself (task-create/task-update are excluded from its allowlist, and its persona forbids acting) — reporting a real `continueNeeded: true` from a stale Execute-mode task left in the same session made the Mac client's auto-continue reflex reschedule forever (no `!busy` guard stops it) and rendered Phase 1's `PlanTimelineCard` on top of a Plan-mode reply.

### ❌ DO NOT do these

- **Do NOT filter a restricted mode's skills map by `skill.kind === 'read'`** — see `run-bash`/task-tools above.
- **Do NOT compute `continueNeeded`/`currentTasks` unconditionally at the end of `handleCodeAssist`** — always gate them on `restrictsTools(resolvedMode)` the same way the prompt injection is gated.
- **Do NOT edit the mirrored skill files in place to fit LLM-IDE** (`brainstorming`, `grilling`, `writing-plans`, `executing-plans`, `subagent-driven-development`). They are verbatim upstream copies so a refresh is a clean re-pull; adapt through the bindings instead.
- **Do NOT re-describe an injected skill's steps in a persona, a tool `.md`, or the Mac's Execute-plan message.** Each restatement is a copy that drifts. `CodeAssistantPanel.executePlanMessage` sends the parsed step list and nothing about method for exactly this reason.

---

## Code Graph layout (`graph-kit/Sources/GraphCore/Layout/`)

The Graph view showed "sometimes a circle, sometimes a round blob" for a long
time. Three independent causes, each of which is now an invariant.

### ✅ MUST preserve

- **One layout entry point, publishing only a finished result.** `UAGraphView.applyLayout`
  is the single path. The old pipeline published a pie-slice circle immediately
  and cached it through `cacheGraph`, whose `laidOut` flag defaults to `true` —
  so the circle was recorded as a finished layout, and the force-directed result
  that followed was dropped by a node-count guard, a mode switch, or the
  background auto-updater re-storing a raw graph mid-settle. Which one the user
  saw came down to timing.
- **Layout is deterministic.** Same graph in, same picture out — no RNG, no
  wall-clock dependence, sorted iteration. Otherwise the user's mental map of
  their codebase changes on every launch.
- **Layout lives in the `GraphCore` product, never in the `GraphKit` product.**
  Both live in the `graph-kit` folder, but `GraphCore` is always linked while
  `GraphKit` is pluggable. With layout in the engine, uninstalling the
  engine would black out the Graph view instead of merely stopping generation.
- **Anything drawn inside the zoomed `Canvas` is scale-corrected.** Node radius
  was the one thing that was not, while every line width and glow divided by
  `scale`. At a fitted scale of 0.05–0.2 a radius-6 node rendered sub-pixel: the
  graph *was* a fuzzy round cloud of dots. `nodeR` now floors apparent size.

### ❌ DO NOT do these (caused regressions)

- **Do NOT prune edges to make a dense graph legible.** `GraphPrune.capDegree(6)`
  kept edges in *emission order* while both endpoints were under the cap, and
  `StructureGraphBuilder` emits every `contains` edge before the first `imports`
  edge — so any file with more than six symbols spent its whole budget on
  containment and lost all of its dependencies. Measured: **import edges 529 → 94
  on a real repo, 0 of 684 on a synthetic one, graph shattered into 867
  components.** Its doc comment claimed it was "a no-op for the sparse code
  graph"; it was the opposite. Weight edges (`EdgeWeight`) and filter at render.
- **Do NOT emit containment as `relatedTo`.** `MemoryGenerator` (both the Swift
  and TypeScript implementations) emitted `chunk → doc` as `.relatedTo`, which
  made a document's backbone indistinguishable from its title-match noise — so
  any consumer ranking edges by strength left every chunk isolated. It is
  `doc → chunk` with kind `.contains`, parent→child, matching the code track.
- **Do NOT give the force simulation a single global attractor.** A lone
  hardcoded `(600, 400)` pulled every disconnected component into one pile — and
  the pile *is* the round blob. Each node is drawn toward its own community's
  anchor.
- **Do NOT seed a force layout from a symmetric ring.** The pie-slice seed used
  exactly three concentric radii regardless of node count, which both guaranteed
  overlap and left the disc's centre empty; the simulation could not escape it.
  Seed with phyllotaxis around cluster anchors.
- **Do NOT trust `#if canImport(GraphKit)` to gate the compiled-in engine.**
  `canImport` still answers yes for a module left behind in `.build`, so the
  builtin engine compiled in and then failed at *link* time instead of degrading.
  Use the explicit `GRAPHKIT_BUILTIN` define.

### How to verify

`swift test` cannot run in a Command-Line-Tools-only toolchain, so the gate is an
executable:

```bash
cd graph-kit
swift run -c release graph-layout-lab --compare       # exits non-zero on regression
swift run -c release graph-layout-lab --svg <dir>     # SVG previews for visual check
```

`ring` above 0.20 means concentric rings are back. `overlap` must stay ~0.
Connectivity (`comps`/`largest`) is the *producer's* responsibility, not the
layout's — a real repo graph genuinely arrives fragmented.

---

## Host API v1 transport security (`extension/server/host-api-listener.mjs`, `extension/routes/host-api/`)

Test names `HostApiV1*Tests` below were the retired Swift app's; the Node and SharedProtocol tests remain.

1. **The v1 listener binds a non-loopback interface only in TLS mode.** Plaintext stays on loopback behind the dev flag, and a plaintext upgrade to the TLS port is refused. Tests: `HostApiV1TLSListenerTests` ("the dev plaintext listener still binds loopback only", "plaintext to the TLS port is refused"), `host-api-tls.test.mjs` ("TLS binds every interface; plaintext binds loopback").
2. **An identity read failure never regenerates the identity** (a new certificate would silently unpin every phone). A desktop vault change resets the identity and wipes v1 devices. Tests: `HostApiV1IdentityTests` ("load-or-create persists one identity; reset makes a new one; a read failure never regenerates"), `host-api-identity.test.mjs` ("load-or-create persists one identity, encrypted; a vault change resets and wipes v1 devices", "an unexpected error propagates and leaves identity and devices intact").
3. **The fingerprint is `sha256:` plus base64url(SHA-256(SPKI))**, pinned by `schema/host-api/v1/fixtures/security/identity-vector.json`. Tests: `host-api-security-fixtures.test.mjs` ("vector fingerprint is sha256: + base64url(SHA-256(SPKI DER))"), `HostApiV1IdentityTests` ("the fingerprint matches the shared Node/openssl vector").
4. **The `Origin` rule is exact and shared**, with no wildcard (`fixtures/security/origins.json`); https origins are honoured only in TLS mode. Tests: `host-api-origins.test.mjs`, `HostApiV1OriginsTests`, `host-api-tls.test.mjs` ("the web Origin allowlist: a listed https origin upgrades, another is 403 origin_refused").
5. **Effective capabilities are served ∩ granted, and a legacy token never gets `tool_approvals`.** Widening needs a re-pair. Tests: `host-api-scopes.test.mjs` and `HostApiV1ScopesTests` ("a legacy token (no stored scopes) gets host, chat and approvals, never tool_approvals").
6. **Audit rows and logs never hold a PIN, a token, key bytes or frame content.** Detail and peer are clamped to 200 characters. Tests: `host-api-audit-rate.test.mjs` ("audit rows: pair_failed, pair_ok, token_failed, revoke_self, scope_denied…"), `HostApiV1AuditRateTests` (`auditRows`, `file`).
7. **A phone pin is set or replaced only by a QR scan** (QR-only pinning: a typed PIN works only for a desktop this phone already pinned from a QR, and keeps that pin). A `wss` endpoint needs a pin before any socket opens; `ws` is allowed only to loopback. A `pin_mismatch` is a hard refusal and never clears credentials. Covered by `HostApiPinningTests` ("pinning is QR-only", "wss needs a pin before any socket opens", "a pin mismatch is a hard refusal"; `make test-shared-protocol`) and the device rows in `docs/mobile/verification.md`.

## Quick reference: where to add X

| I want to… | Touch these files |
|---|---|
| Support a new meeting platform | `extension/src/content/caption-scraper.ts` (add reader), `detectPlatform()` |
| Add a new AI feature | New server endpoint in `extension/server.mjs` + add to `ENDPOINTS` + bump `SERVER_API_VERSION` + add to `REQUIRED_ENDPOINTS` in `extension/src/sidepanel/App.tsx` + new hook under `extension/src/sidepanel/hooks/` (with `language` param + AbortController) + wire into App |
| Add a new UI language | `LANGUAGE_NAMES` in `extension/server.mjs` + `HEADING_LABELS` for questions + LanguageSelector option |
| Change the server port | `extension/src/lib/config.ts` default + `extension/server.mjs` `PORT` + CORS origin list (still `127.0.0.1`) |
| Persist a new piece of UI state | `chrome.storage.local` via the hook that owns it; do NOT add a new store |
| Add a new tab | `TABS` array in `extension/src/sidepanel/App.tsx` + a new panel block + ensure `.tabs` still scrolls at narrow width |
| Persist new meeting data alongside the transcript | Extend `SavedTranscript` in `extension/src/lib/capture-store.ts`; write in `stopRecording()`; read in `HistoryView` |
| Change how the graph is laid out | `graph-kit/Sources/GraphCore/Layout/` only — then re-run `graph-layout-lab --compare`. Never touch the renderer to compensate for a layout problem |

## Derived note index (`extension/kb/note-index.mjs`, migration 0050)

### ✅ MUST preserve

- Note FTS rows carry `kind = 'note'` and `meeting_id = char(1) || 'note:' || id`. Client meeting ids may not contain control characters or that prefix (`checkMeetingId`), so a meeting delete can never remove a note's FTS row.
- Every query that does not ask for `kind 'note'` excludes it (`search()` adds `kind <> 'note'`).
- A migration that rebuilds the `search` table MUST call `rebuildNoteIndexSearch(db)` afterwards. The `note_index_search` map stores rowids, which a rebuild renumbers; `indexStatus()` reports `consistent: false` until the map is rebuilt.
- A hidden note is removed from the index, not only skipped (upsert deletes the existing row).

### ❌ DO NOT do these

- Do not rely on the map's rowids after any change to `search`; rebuild from `note_index` instead.
- Do not add a per-note kind other than `note` to `search` without updating the `kind <> 'note'` guard.

### Live-then-archive Phase 2 (the Mac feed, `lta.mode`)

The client side below was the retired Swift app's feed; the server-side refusals (409 codes, `allowEmpty`) still hold for any client.

- The Mac feeds the index only when `lta.mode` is `shadow` or `on` (default `off`, read at environment start). Nothing is written to the index or to agent.db's compare keys while it is off.
- **Prune only what a complete scan proves absent, per key.** A pass prunes a row only when the scan read the whole folder and no chunk or entry is missing. A key the Mac cannot index (unparseable frontmatter, an iCloud or Dropbox placeholder, a note too large to upload, an oversize body) is sent as `keep` and is never pruned; the other rows the folder no longer names are pruned. The Library shows one count line for the kept keys.
- **An empty folder is a special case.** An empty manifest prunes only when two complete empty passes, at least one reconcile interval apart, see the same volume that last held notes (`allowEmpty` is then sent). The server refuses an empty prune without `allowEmpty` (409 `EMPTY_SCAN_REFUSED`). A missing or unmounted folder is a scan failure, never an empty scan.
- **Chunked scans.** Each chunk carries its entries; the final chunk (`complete: true`) declares `totalEntries` and may carry `keep` and `allowEmpty`. The server compares the received entry count with `totalEntries` (409 `SCAN_TOTAL_MISMATCH`) and prunes nothing when a chunk never arrived (409 `SCAN_INCOMPLETE`). A new scan for a project abandons its unfinished scans. An older server (no chunk route) never gets a prune.
- **Placeholders and links.** An iCloud placeholder (`.name.md.icloud`) is recognised by name and maps to `name.md`; it is never read. A file is also treated as a placeholder when its download status says so, or when it reports a size but no allocated blocks. A symlink to a folder is skipped; a dangling link is skipped.
- **Flaps are counted, not prevented.** The index is not scoped by device. A pruned note that the folder names again within an hour (for example, another Mac on the same account) is counted as a flap and shown in the pass stats. Device scoping is not implemented.
- **The feed is bound to one account.** It stops on project close, on quit and on sign-out (`NoteIndexHost` is `SessionScoped`), restarts on the next sign-in for the same project, and every request re-checks the signed-in user, so a switch sends nothing under the new token.
- **The shadow compare fails when it compared nothing.** `ok` is true only for state `ok`. A non-empty index with zero scored queries is `not-evaluated`; a project with no complete pass in seven days is `stale`. Staleness comes from the last complete pass (`note_index_pass`), not from row changes. A project whose orphan notes (no legacy meeting) exceed 2 % fails the run. The compare scores only meetings that have a note in the index, and it never stores or logs query text.
- **A failed compare retries.** A slice that throws, or a run with per-pair errors, writes no day key; the next tick retries with backoff (1 minute, doubling to 1 hour).

**To clear the index** (after `lta.mode` is turned off, or to reset a project): the index is derived, so deleting it loses nothing. Send `POST /kb/index/scan` as one complete chunk (`scanId`, `index` 0, `total` 1, `complete`, `totalEntries` 0, no entries) with `"prune": true` and `"allowEmpty": true` as the signed-in user; every row of that project is removed. Without `allowEmpty` the server refuses the request. Re-enabling the mode rebuilds it from the Mac files.

### ❌ DO NOT do these (Phase 2)

- Do not prune a key the scan did not prove absent: a kept key, a key from a pass with a dropped or unreadable item, or a key from a scan that is not the complete final chunk.
- Do not send an empty prune without `allowEmpty`, and do not treat a missing folder as an empty folder.
- Do not send a feed under an account other than the one it started for.
- Do not add a query that has no FTS term to the compare: it would scan the whole `search` table.

### Live-then-archive Phase 4 (chat quit archive, `lta.mode`)

The client side below was the retired Swift app's; the server-side purge rules still hold.

#### ✅ MUST preserve

- **`lta.mode = off` is today's behaviour**: no async quit hook, `deleteSession` keeps its best-effort server calls, sign-out wipes ordinary chats. The one exception is a chat that exists nowhere else (`origin == "extension"` or an archive digest): it is never wiped, in any mode.
- **Never delete before verify.** A Mac chat's working state is purged only after the file is verified and a receipt recorded; an extension chat's rows are deleted only against the hash the Mac recomputed from the file it wrote, after the file was flushed to disk.
- **The server refuses to purge under a turn.** `POST /agent/v2/sessions/purge`, the tombstone routes and `purgeChat` skip a chat with a turn in flight (`busy`) or a receipt older than the chat's last use (`staleReceipt`); the client treats both as retry later.
- **An orphan is purged by the working-state route only**, 7 days after the Mac first saw it missing, never when the store directory is unresolved or empty or the server chat list was not read completely, and never if the chat still has server rows.
- **A quit reply is always sent** after the async hooks (the 6 s cap); anything cut is finished by the next start's sweep (retried with backoff). The backend is killed at `willTerminate`, after the reply.
- **The user's delete intent is written (`pending-deletes.json`, with the user and the time) before the file is removed**, kept until the server says `done`, and sent only by that user.
- **Ownership is never claimed silently.** New files are stamped at creation; older chats stay visible until the explicit "Claim" action, which patches the raw JSON (one key, every other byte preserved). Another user's file is not loadable and cannot be overwritten.
- **Sign-out never wipes in `shadow` or `on`.**

#### ❌ DO NOT

- Call `ChatSessionStore.delete` for cleanup the user did not ask for (use `deleteQuietly`); it records a tombstone.
- Put a non-chat JSON file in `sessions/` (every `*.json` there is read as a chat).
- Treat a failed or partial server chat list as complete (a chat with rows would look like an orphan).
- Round-trip a chat file through the model just to add a tag (it drops what this build cannot read).

## Desktop capture archivist (`desktop/src-tauri/src/capture_archivist.rs`)

The host adopts finished extension captures from the core it spawned (`GET /kb/live/unacked`, `GET /kb/live/:id/capture`), writes each one as a meeting note and acks `POST /kb/live/:id/ack`.

### ✅ MUST preserve

- **Ack only a note that read back.** The ack is sent only after `capture_store::finalize` (create without overwrite, read back, frontmatter id and transcript line count verified) or `find_archived` (the same bytes already on disk) returned a note, and only when the held rows equal the `lines` the ack echoes. Tests: `capture_archivist::tests` (`a_failed_write_is_never_acked…`, `rows_that_do_not_match…`).
- **Idempotent by content.** A crash between the write and the ack is repaired by the next pass finding the same note under the same name family (`final_rel` plus `-2` to `-9`), so no second note is written. Test: `a_crash_between_write_and_ack_never_makes_a_second_note`.
- **Credentials only to the verified spawned core,** through the session `ChatService::bind` verified. Every bind and unbind moves the generation, and before each capture of a pass `Slot::still_serves` re-resolves the verified core: a changed generation, a core that is no longer verified (crashed, or a squatter on its port) or a core now on another port ends the pass, so the token never reaches a new owner of `:3456`. Tests: `the_slot_binds_rebinds_and_forgets`, `a_pass_stops_when_the_verified_core_moves_or_goes`.
- **Bounded:** 5 captures per 20 s pass, 3 attempts per capture per launch, 16 MB per capture response.
- **No capture text in any log** (`desktop/scripts/check-capture-privacy.test.mjs` covers every `capture_*.rs`).
- **The spawned core runs with `LLMIDE_LIVE_ACK=1`** (`core_host::SPAWNED_CORE_FLAGS`), and it is never taken from the host env.
- **The spawned core runs with `LLMIDE_REGISTRATION_SINGLE_OWNER=1`** (`core_host::SPAWNED_CORE_FLAGS`), and it is never taken from the host env. Without it, anything that reaches the core's localhost port can register a second account that may run Execute turns. Test: `the_spawned_core_is_single_owner_and_ignores_the_host_env`.
- **The desktop core is spawned on `:3456` when that port is free** (`core_host::SPAWN_PORTS` = 3456, then 3457-3459), because the Chrome extension talks only to `:3456`. A server already answering there is probed first: never adopted in a release build, never launched over or sent a credential (`note_foreign`), and the spawn moves to the next port with `extensionReachable: false`. `extensionReachable` is true only when the bound port equals the live port. A supervised restart waits up to 3 s (`RESTART_PORT_WAIT`) for the port its own just-exited core held before skipping it. Before every spawn the host pins the core's CORS to the extension ID (`core_env::pin_extension_ids`, `extension-ids.json`). Tests: `a_nonce_less_listener_on_the_live_port_is_never_used_and_the_core_spawns_on_the_next`, `a_free_live_port_gets_our_core_and_the_extension_can_reach_it`, `a_supervised_restart_waits_for_the_live_port_instead_of_moving_off_it`, `the_extension_pin_names_only_our_extension_and_is_private`, `extension/tests/extension-origins-core.test.mjs`.

### ❌ DO NOT

- Ack before a verified note exists, or ack with values other than the server's own `lines` and `hash`.
- Let the core write the notes folder: the notes root is the host's (`notes_fs.rs`, chosen by a native dialog and re-validated per call).
- Summarise an archived capture in the background: meeting text goes to a model only from Library's Re-summarise.

## R-034 hub hardening (2026-11-09)

Five do-not-regress rules from the system re-review (D1: hubs are owner/admin-execute only):

- **Hub execute is owner/admin only.** `kb/members.mjs` `hubClampedMode` clamps every non-owner/admin to `read_only`; `authorizeAction` uses it for the team row and `computeProjectGrant` for the effective project grant, so `model.exec`, `fs.write`, `external.write` and `install` are refused to a hub member regardless of their `max_mode` or project row. `runV2Turn` clamps the turn the same way (HTTP and `startHostTurn`). A project owner/admin who is a team member is clamped too (project admin ≠ team admin). Local/solo mode is unchanged. Pinned by `tests/hub-member-clamp.test.mjs` and `tests/project-roles.test.mjs`.
- **The repo allow-list never widens a hub caller past project grants.** `kb/projects.mjs` `repoRootRefusal`/`filteredRepoAllowlist` drop a root equal to, inside, or enclosing a registered project the caller has no `project_members` row on (team owner/admin exempt; no row = no filesystem grant even though it is an implicit viewer for turns). Every read/write consumer uses the filtered list: `buildReadableRoots`/`buildTrustedRoots`, graph/plan context, `connect-git`, `ingest-scip`, `ingest-code-graph`, review submit/approve, codegen. `POST /auth/me/repos` refuses such a path. Pinned by `tests/repo-project-scope.test.mjs`.
- **Codegen reads only the allow-list ∩ the plan project root.** `agents/codegen.mjs` `codegenContextRoots`/`containedCodegenRef` reject absolute refs outside the roots, `..`, symlink escapes, and refs outside `projectRoot`; `/etc/hosts`, the hub's `data.db`, another repo and `~/.ssh` never reach the model prompt. The route passes the plan project's canonical root. Pinned by `tests/codegen-ref-containment.test.mjs`.
- **Host API and extension chat surfaces are exempt from the HUB FOLDER rule, never the project grant.** `runV2Turn` allows `agentContext.surface` `host-api`/`extension` to use their server-owned scratch folder even though it is in no project. A Host API turn still needs a real project on a hub (the gateway and `startHostTurn` refuse a projectless one); the extension side panel has no project picker, so its projectless turn runs under the team clamp (read-only on a hub, no tools). The scratch folder is per user (`core/extension-chat-workspace.mjs` `<data>/extension-chat/<user>`; hostile ids are hashed). Pinned by `tests/agent-v2-project-hub.test.mjs` and `tests/extension-chat-workspace.test.mjs`.
- **The hub edge passes only `/admin/members`, `/admin/members/*` and `/admin/invites*`.** `desktop/src-tauri/resources/hub/llm-ide-hub.nginx.template` proxies exactly those to the core (JWT + team role are checked there); the bare `/admin`, `/admin/`, `/admin/backup`, `/admin/users/*`, `/admin/membersX` and `/admin/invitesX` stay 404 at the edge. The desktop proxy forwards to this same edge. The desktop and hub web register forms carry the single-use invite token. Pinned by `desktop/scripts/hub-nginx.test.mjs`, `ui/screens/shell/tests/core.test.mjs`, `ui/screens/shell/tests/components.test.mjs`.

## R-034 should-fix hardening (2026-11-09)

- **Cost is never silently NULL for token-bearing rows.** `recordUsage` estimates with `estimateTurnCostUsd` when the caller reports no cost; Loop/provider/CLI/one-shot rows therefore count against the member and project caps. `resolveMaxBudgetUsd(userId, model, {projectId})` takes the minimum of the per-model cap, the member's remaining month and the project's remaining month. Pinned by `tests/usage-member-cap.test.mjs`, `tests/agent-v2-engine.test.mjs`, `tests/loop-agent.test.mjs`.
- **SSH host keys are confirmed, not blindly learned.** `remote_ssh_test` reports the fingerprint and writes only a throwaway known_hosts; `remote_ssh_confirm` stores it for `host:port` for the app session; deploy/update/uninstall/lock/rollback/backup/logs/diagnostics refuse `host_key_unconfirmed`. The real transport keyscans, accepts only the confirmed SHA256, and runs `StrictHostKeyChecking=yes` with a one-line temporary known_hosts. Pinned by `remote.rs` and `remote_deploy.rs` tests.
- **Rollback restores the pre-deploy database when a migration raised the head.** `predeploy-backup` records the head and the `data.db.bak-*.db` + `.agent.db` pair; `restore-db` restores both and removes WAL/SHM; `rollback` calls it only when the live head is higher. `applyMigrations` refuses a database ahead of the build. Pinned by `tests/migrations.test.mjs`, `desktop/scripts/helper-temp-root.test.mjs`.
- **Every Loop extra root is authorized.** `projectIdForFolder` + `authorizeAction('model.exec', {projectId})` per extra root; a nested project's admin cannot write the enclosing project's `llm-doc`. Pinned by `tests/loop-agent.test.mjs`.
- **The hub session survives launches.** `remote_session_*` is loaded in remote mode, exchanged at `/auth/refresh`, the rotated token stored after every refresh, and cleared on sign-out/401; a network failure keeps it. Pinned by `tests/remote-session.test.mjs`, `tests/core.test.mjs`.
- **A TLS pin mismatch is its own error.** The verifier records the presented fingerprint; the proxy answers `502 HUB_PIN_MISMATCH` (not `HUB_UNREACHABLE`), the UI tells the user to re-probe/trust, and `remote_tls_pin` asks a native confirmation. rcgen tests cover match / other pin / WebPKI-invalid. Pinned by `remote_tls.rs`, `remote_proxy.rs`, `tests/remote-status.test.mjs`.
- **Remote-mode host commands are allow-listed in one wrapper.** `invokeHost` refuses everything except core status/start/stop, prefs, restart, platform, external URL, trust confirm and `remote_/update_/notify_/tray_` commands with `remote_mode`. Pinned by `tests/host-guard.test.mjs`.
- **Grants and caps are re-read before every tool call.** Both engines call `authorityCheck` at the top of `canUseTool` and abort the turn/step on refusal. Pinned by `tests/agent-v2-engine.test.mjs`, `tests/loop-agent.test.mjs`.
- **A project keeps an owner and a team.yaml edit cannot wipe other projects.** `removeProjectMember` refuses self-removal and the last owner; `setProjectMember` refuses demoting the last owner; a registered project with no block is left untouched; file-only project emails are merged on write-through; project downgrades log `team_yaml_project_downgrade`. Pinned by `tests/project-roles.test.mjs`, `tests/team-yaml-projects.test.mjs`.
- **Certificates and sudoers are checked before they can break the hub.** `check-cert` runs before the bundle switch; `bootstrap_with` runs `visudo -cf` on the staged drop-in and refuses `sudoers_invalid`; `base` refuses a bad existing drop-in. Pinned by `desktop/scripts/helper-temp-root.test.mjs`, `remote_deploy.rs`.
- **Backups are daily, observable and have one rotator.** `llmide-backup.timer` is installed/enabled; `LLMIDE_BACKUP_REMOTE` is an optional rsync target whose failure never loses the local copy; diagnostics report `BACKUP_AGE_SEC`; the hub sets `LLMIDE_LOG_ROTATE=external` so logrotate is the only rotator. Pinned by `helper-temp-root.test.mjs`, `tests/scripts-backup.test.mjs`.
- **Update/rollback refuse while work is live, and versions are x.y.z.** `/health` carries `busy {chatTurns, loopRuns}`; `remote_update`/rollback refuse `hub_busy` without `force`; the UI checks `/kb/agent-sdk` and offers the explicit force box; `valid_version` rejects anything but three digit groups before a version becomes a path. Pinned by `remote_deploy.rs`.
- **Limits are checked before the classifier, the queue is bounded, and no member row means no turn.** `runV2Turn` checks max mode and both caps before `classifyMode`; `Semaphore.acquire(timeoutMs)` removes timed-out waiters and `turnSlots` has a finite queue; `usd_cap_month: 0` needs `unlimited: true` on `/admin/members`/`/admin/invites`; a caller with no `members` row is `ROLE_DENIED`. Pinned by `tests/agent-v2-team-clamp.test.mjs`, `tests/semaphore.test.mjs`, `tests/team-routes.test.mjs`.
- **generate-code is `model.read`; hub rate limits use the trusted XFF hop.** The project-level check matches the route table; the global bucket and audit IP use `clientIp()` (rightmost X-Forwarded-For when `LLMIDE_TRUST_PROXY=1`); NAT limits are documented in `docs/how-to/run-a-hub.md`.
- **D2/B6 and D3 are recorded in ADR 0021:** per-call metering is accepted (no batch wire), and the hub operator (root) is inside the trust boundary of every account.

## Desktop privilege switches and Apply & Rebuild (`desktop/src-tauri/src/{prefs,feature_rebuild}.rs`)

- **Every phone-access privilege asks in a native dialog when it is turned on.** `set_prefs_now` gates the off-to-on change of `host_api_tls`, `host_api_workspace_write`, `host_api_shell` and `ssh_phone_talk`, and any ADDED `host_api_web_origins` entry, before `apply`; a decline applies nothing from that patch. The dialogs sit behind one `DialogGuard` (`PREFS_CONFIRM`), taken only when a gate will ask, so a page can neither stack them nor rate-limit ordinary saves. A new pref that widens what a paired device may do needs its own gate here. Pinned by `prefs_gate_tests.rs`.
- **Apply & Rebuild confirms, runs one at a time, and does not hand credentials to the script.** `feature_rebuild` asks in a native dialog naming the script and the features, refuses while a rebuild child is still running or a Loop step is running (checked before AND after the dialog), and removes credential variables (`is_rebuild_secret_env`) from the script's environment without clearing it: the build needs `PATH`, `HOME`, `CARGO_*`, `LLMIDE_BUILD_*`, `LLMIDE_REBUILD_*` and `LLMIDE_CODESIGN_IDENTITY`.

## Desktop saved login (local and SSH) and saved repository list (`desktop/src-tauri/src/{local_login,login_scope,repo_config_store}.rs`)

### ✅ MUST preserve

- **Credentials are used only after a live verification of the core they were saved for.** Every command that sends the password or the refresh token (`local_login_save`, `_session`, `_relogin`, `_store_refresh`) calls `CoreHost::verified_url()` (local) or `CoreHost::ssh_forward()` (SSH) inside its blocking task, immediately before the use. The local probe requires mode local, phase Ready, trust `spawned` and this launch's nonce on `/health`. A probe may be retried (3 tries, about 2 s) for a busy core. Stopped, restarting, failed, adopted or remote cores get `untrusted_core`. The URL must be `http://127.0.0.1:<port>`; `localhost` and `[::1]` are refused. Gate: `local_login::credential_core`. Pinned by `local_login::tests::only_a_spawned_verified_local_core_gets_credentials`.
- **A saved login belongs to one scope, and a server's login never reaches another server or another host key.** The scope is local (keychain account `local-login`) or one SSH server seen through its pinned host key (`login_scope::LoginScope::Ssh { server_key, host_key_fp }`). The keychain account stays `ssh-login:<user>@<host>:<port>` (the same server key the saved SSH password uses), one slot per server, but the stored id is `<user>@<host>:<port>#<fp>`, where `fp` is the hex SHA-256 over the key type and key of the pin the live link enforces (`login_scope::host_key_fp`). The link takes it from its own known_hosts file, never from preferences. A login saved for one server is never read, overwritten or sent while another server is connected. After a host-key change the old entry cannot be read at all, whatever the forget hooks or the keychain did, and a link with no pin has no scope, so it is untrusted. Pinned by `local_login::tests::ssh_login_is_kept_per_server`, `local_login::tests::a_login_is_sent_only_to_the_server_it_was_saved_for`, `local_login::tests::a_login_saved_under_another_host_key_is_never_read` and `login_scope::tests::an_unpinned_scope_is_never_trusted_but_can_be_named`.
- **In SSH mode a credential goes only to the server core behind this app's verified forward, and the server confirms that core.** `CoreHost::ssh_forward()` yields a forward only in SSH mode, with a link attached whose state is connected, and with a pinned host key; the gate in `local_login.rs` (`gate_with`) then confirms it before a credential is released. Two more checks are involved, in this order. First, a fresh `/health` on the forward's local port echoes the nonce of the core the link was opened for. Second, STATUS is run over SSH with the link's own login (`ssh_link::ConfirmInput::confirms`, `status_confirms`) and must report a running core with that nonce on the port the forward targets. The second check exists because `/health` gives the nonce to any caller, including other accounts on a shared server, so the nonce alone does not prove the core. STATUS runs as the SSH user, reads that user's own state file, and accepts only a process owned by that user (`is_core`), so a process of another account that reuses the pid is not the core. STATUS has its own 10 s deadline and is not retried: a "no" or a timeout means untrusted. `local_login_store_refresh` sends no secret to the core, so it uses the forward without the STATUS step (`verified_core_for_rotation`); the three commands that release a credential use the confirmed forward. This is not a secret-based proof, and the password typed into the login panel is not covered by this gate. The server key and fingerprint come from the live link's endpoint and pin, never from preferences. Pinned by `login_scope::tests::ssh_login_needs_a_verified_forward`, `login_scope::tests::ssh_gate_needs_status_to_confirm_the_core`, `login_scope::tests::verified_ssh_core_needs_a_connected_link_and_its_nonce`, `local_login::tests::store_refresh_does_not_run_status` and `ssh_server_scripts::tests::is_core_requires_the_process_owner`.
- **A credential is used only for the scope that was just verified.** After the live check, `login_scope::ensure_same` compares the scope of the entry read with the scope verified, and a mismatch is `untrusted_core`; save writes under the verified scope. `local_login_status` and `_forget` need no trust, because they send no credential. Pinned by `login_scope::tests::a_credential_is_used_only_for_the_scope_it_was_read_for` and `local_login::tests::a_login_is_saved_under_the_scope_that_was_verified`.
- **Hub (remote) mode never keeps a login.** `login_scope::credential_core` refuses it. Pinned by `login_scope::tests::hub_mode_never_keeps_a_login`.
- **Save verifies with the core first.** `local_login_save` signs in to the verified core and stores the entry only when that answers HTTP 200 with a refresh token. A 401/403 is `login_rejected` and writes nothing. Any other status, including a 3xx redirect, is an error.
- **One keychain slot per scope.** Save replaces that scope's entry and forget clears it, whatever data dir saved it. A different data dir is ignored on READ only (never deleted by a read).
- **Refresh rotations update only the saved account.** `local_login_store_refresh` takes the signed-in user's email and writes only when it matches the saved email, case-insensitively.
- **Unticking "Keep me signed in" forgets the saved login** before that sign-in.
- **A session problem never clears a saved login.** A null refresh token, a 401 or an expired session never clears it. If the keychain refuses the forget during sign-out, the sign-out completes and the Settings row shows the saved login with a warning. The server events that do clear an SSH login are listed in the bullet on forgetting a saved SSH login.
- **A saved SSH login is forgotten in these cases, and in no others.** Explicit sign-out and Settings > Account > Forget clear the connected server's saved login. A CHANGED host key (the user confirms a different fingerprint for a server that had a pin) clears the saved login of every user of that endpoint, key logins included (`ssh_service::confirm`, `prefs::ssh_users_for_endpoint`). Uninstall clears the saved server's login after it succeeds. Removing a server from the recent list, or a server pushed out of the list, clears its saved login ONLY when a saved SSH password is cleared at the same time: the keychain is opened only when the non-secret `password_saved` flag says so (`ssh_cmds::forget_server`). Otherwise the entry stays in the keychain, readable only for the same server behind the same host key. Other servers' logins are kept. Pinned by `ssh_cmds::tests::a_changed_host_key_forgets_the_saved_login`, `ssh_service::tests::a_key_auth_login_is_forgotten_when_the_host_key_changes` and `login_scope::tests::forgetting_a_server_login_touches_only_that_server`.
- **The password never leaves the host.** The webview sends it in only through `local_login_save`, and gets back the refresh token and an email, never the password. `StoredLogin` has a redacted `Debug`; the login request sends the password in the body only, refuses redirects and accepts only HTTP 200.
- **Repository config holds no tokens.** `repo-config.json` is app configuration only; git and provider tokens stay in the core vault (`github.token`, `gitlab.token`).

### ❌ DO NOT do these

- **Do NOT send the saved password or refresh token to a core that is not verified right now** (`verified_url()`, or `ssh_forward()` confirmed by STATUS in `local_login::gate`, for the scope the entry belongs to), including an adopted core, a stopped or restarting core, an SSH core whose link is not connected, has no pin, whose nonce does not match or whose STATUS does not confirm it, a different SSH server, or a remote hub. Do NOT trust cached status fields or saved preferences for this decision.
- **Do NOT return the password to the webview**, log it, or put it in an error text.
- **Do NOT create a login entry from a rotated refresh token**, or attach a rotated token to an account other than the saved one.
- **Do NOT clear the saved login on a session expiry**, only on an explicit sign-out (`signOutExplicitly`), Settings > Forget, or the SSH server events listed above.
- **Do NOT key or trust an SSH saved login by server address alone.** The pinned host key is part of its identity: the stored id carries its fingerprint, and a link with no pin never trusts a login.
- **Do NOT claim that removing a server from the recent list forgets its saved login.** It does only when a saved SSH password is cleared with it; otherwise the host-key binding is what keeps the entry from other servers.
- **Do NOT treat the local login as protection against a compromised webview.** A compromised webview can still plant credentials of an account it can log into (residual risk, accepted): it can save a login for any account whose password it knows, and the saved login is then used at the next start.

## SSH server mode (`desktop/src-tauri/src/ssh_*.rs`, `desktop/scripts/stage-hub-core.mjs`)

The desktop installs, starts and forwards to the core on a Linux server reached by the system `ssh`. User steps are in [Connect over SSH](../how-to/connect-over-ssh.md); packaging is in `desktop/PACKAGING.md` ("SSH server mode").

### ✅ MUST preserve

- **Remote commands are compile-time constants.** Every script that `ssh` runs is a `pub const` in `ssh_server_scripts.rs` (`PROBE`, `INSTALL`, `START`, `STATUS`, `STOP`, `ROLLBACK`, `UNINSTALL`, `ADD_KEY`). `ssh_session::Link::run` takes a `&'static str` and is the only path that runs a remote command; webview text reaches `ssh` and `ssh-keyscan` only as separate argv items validated by `ssh_transport::prepare_endpoint` (and `ssh_cmds::keyscan_args`). Data travels on stdin (`ssh_server_scripts::start_stdin`, `install_stdin`). Pinned by `ssh_server_scripts::tests::scripts_are_constant_and_safe`, `ssh_transport::tests::rejects_option_like_values`, `ssh_cmds::tests::production_scan_argv_is_fixed`.
- **The password is never stored, logged, or placed in an argv or a remote environment.** It reaches `ssh` only through the one-time `ssh_askpass::grant`, a loopback listener that answers one token once. `AskpassGrant::env` carries the helper path, the address and the token, never the secret. `prefs::set_remote_ssh` takes no password and `RemoteServerPrefs` has no field for one. Pinned by `ssh_session::tests::password_never_in_args_or_errors`, `ssh_askpass::tests::env_has_no_secret`, `ssh_link::tests::password_never_in_args_or_state`.
- **The server core is started detached and without `LLMIDE_PARENT_PID`.** `START` runs the core with `setsid nohup`, so it survives the SSH session and the desktop. The core is stopped only by `ssh_service::stop_server`, `ssh_service::uninstall`, a connect that replaces it with another version (`ssh_session::replace_core`) and the undo of a failed update (`ssh_session::fail_update`). `ssh_service::disconnect` makes no ssh call, and the link supervisor never stops the core. Pinned by `ssh_server_scripts::tests::scripts_are_constant_and_safe` (no `LLMIDE_PARENT_PID` in any script) and `ssh_link::tests::stop_never_stops_core`.
- **The server core gets the local core's allow-listed environment, and registration closes after the first owner.** `START` runs the core under `env -i`, with only the names that `core_env::core_env` allows on Linux (home, user, shell, locale, time zone, temporary folder, proxy and certificate variables) plus `PATH`. `PATH` starts with `LLMIDE_PATH_PREFIX`, the same line `PROBE` uses, so both find the same `claude`. Other variables of the server login, such as a provider key, never reach the core. `START` exports `LLMIDE_CORS_ORIGINS` with every webview origin from `core_env::webview_origins` (the desktop may connect from any OS). It writes `data/extension-ids.json` (the bytes `core_env::pin_extension_ids` writes, 0600, renamed into place) before launch, so the core echoes CORS only for this extension. It sets `LLMIDE_REGISTRATION_SINGLE_OWNER=1`. The core enforces that in `server/users.mjs` `selfRegistrationOpen`, which `registerUser` and the `/auth/well-known` answer in `server/auth-routes.mjs` both call. Pinned by `ssh_server_scripts::tests::start_launches_the_core_with_the_local_environment` (which also plants a provider key and an unrelated secret in the login environment), `start_passes_the_core_only_names_that_core_env_allows`, `start_cors_value_covers_every_webview_origin`, `start_pins_the_extension_origin_like_the_local_spawn`, and `tests/single-owner-registration.test.mjs`.
- **One start at a time, and one core per data folder.** `START` takes the lock directory `.start.lock` under the server's data root before it reads `state.json`, and releases it on every exit. A stale lock is reclaimed by renaming it to a per-process name (`mv`) and then removing the renamed folder, so one START wins a reclaim and the other answers busy. A lock whose recorded pid is gone is stale, and a lock with no readable pid is stale only after 120 seconds. The holder file has two lines, the pid and that process's start time (`/proc/<pid>/stat` field 22): a live pid whose start time differs was reused by another program, so that lock is stale too. `INSTALL`, `ROLLBACK` and `UNINSTALL` take the same lock (one shared script fragment, `sh_start_lock!`) and answer busy while a live script holds it; a script removes the lock folder only while it still names that script or names nobody. `INSTALL` receives and checks its upload (`.upload.<pid>` under the root) before it takes the lock, and holds the lock only for the unpack and the switch. Because a core can be started from a release while its replacement uploads, `INSTALL` checks under the lock, before it moves a release folder, that no core runs from that release (by the `current` link, or by the version the core's own `state.json` names, which still holds after `current` was repointed), and answers busy if one does (`install_checks_for_a_running_core_before_it_moves_a_release`, `install_leaves_a_release_alone_while_a_core_runs_from_it`). `UNINSTALL` and the next `INSTALL` remove the upload file of an install that was killed (`uninstall_removes_upload_leftovers_of_dead_installs_and_keeps_a_live_one`). `START` writes `state.json` right after it spawns the core, before the health wait. A start that fails stops its core and removes the state. A start cut off by a signal keeps the core and its state, so STATUS and STOP can see it. A `.start.lock.stale.*` folder left by an interrupted reclaim does not block a start. Pinned by `ssh_server_scripts::tests::start_reports_busy_while_a_live_start_holds_the_lock`, `start_reclaims_a_lock_whose_holder_is_dead_or_very_old_and_releases_it`, `a_leftover_stale_folder_does_not_block_a_later_start`, `start_takes_the_lock_before_it_reads_state`, `a_start_cut_off_during_the_health_wait_keeps_its_core_and_its_state`, `install_receives_its_upload_without_holding_the_lock`, `install_receives_the_upload_before_it_takes_the_lock`, `install_waits_for_a_lock_that_is_released_after_its_upload`, `install_removes_upload_leftovers_of_dead_scripts_and_keeps_the_rest`, and `a_signal_during_the_upload_removes_the_upload_and_leaves_no_lock`.
- **The desktop records a start's nonce before it sends the start.** `ssh_session::start_core` writes the nonce as `pending` in `ssh-session.json` before START runs. A START that answers with a failure marker, or with another desktop's core, puts the earlier record back. A START whose reply never arrives keeps the pending nonce, because the core may be running with it. `require_ours` accepts the current nonce or the pending one, and a STATUS nonce that matches neither is foreign. Pinned by `ssh_session::tests::a_start_cut_off_by_a_dropped_connection_is_reused_by_the_next_connect`, `a_start_that_reports_a_clean_failure_puts_the_record_back`, `a_pending_nonce_is_ours_and_another_nonce_is_still_foreign`, and `a_foreign_core_is_still_refused_while_a_start_is_pending`.
- **The health check needs only the bundled node, and it proves identity.** `START` GETs `/health` on `127.0.0.1` with the bundled node, with a 2 second timeout, and passes only when the `x-llmide-nonce` header equals the nonce it sent. The probe runs with the same empty environment as the core, so a login variable such as `NODE_OPTIONS` cannot change it. Pinned by `ssh_server_scripts::tests::start_health_probe_refuses_a_core_that_answers_another_nonce` and `start_health_probe_uses_node_and_the_nonce_header`.
- **INSTALL keeps only the new release and the one `current` pointed at before.** After the switch, every other directory under `releases/` whose name passes `valid_version` is removed. Nothing outside `releases/` is touched. Pinned by `ssh_server_scripts::tests::install_keeps_only_the_new_release_and_the_previous_one`.
- **No script assigns a name that zsh or bash treat as special.** The login shell runs the scripts, so `LINES`, `COLUMNS`, `status`, `path` and the other special names stay out of every script. Pinned by `ssh_server_scripts::tests::no_script_assigns_a_name_that_zsh_or_bash_treat_as_special`.
- **Ports are fixed.** The local end of the forward is `127.0.0.1:3456`..`3459` (`ssh_session::LOCAL_PORTS`, `pick_local_port`, `forward_args` binds `127.0.0.1` only). The server core binds `127.0.0.1` on the first free port in `3460`..`3479`: `START` searches that range, and `parse_core_state` rejects any reported port outside `PORT_MIN`..=`PORT_MAX` (`ssh_server_scripts.rs`). The local range is the one `desktop/src-tauri/tauri.conf.json` `connect-src` allows. Pinned by `ssh_session::tests::no_free_local_port_stops_before_any_ssh_call` and `ssh_server_scripts::tests::state_rejects_bad_port`.
- **No login before the host key is trusted, and every login is strict against the saved pin.** `ssh_service::require_pin` gates `open_link`, `stop_server`, `uninstall` and `install_key`. `pinned_dir` writes only the saved pin into a fresh known_hosts file; `Link::run` calls `exec_args` with `strict = true`, `forward_args` always passes `StrictHostKeyChecking=yes`, and both pass `GlobalKnownHostsFile=/dev/null`. The pin is written only by `ssh_service::confirm`, after the native dialog, through `prefs::upsert_ssh_known_host` (the list is `ssh_known_hosts`), and `prefs::patched` keeps the stored pins over any webview patch. Pinned by `ssh_service::tests::test_untrusted_key_makes_no_login`, `ssh_service::tests::confirm_stores_the_pin`, `ssh_service::tests::connect_without_a_pin_is_refused`, `prefs::tests::a_webview_patch_cannot_write_the_ssh_pin`.
- **SSH mode is per session: a launch in SSH mode writes the saved mode back to `Local`.** The host reads the saved mode at start (`prefs::launch()`), runs that session in SSH, and saves `Local` again before the window opens. So every start, including one after a crash, opens the local Welcome page. Hub (`remote`) mode is not changed by this. Close server (below) relies on this: after its restart the saved mode is already `Local`. Pinned by `prefs::ssh_lists_tests::a_launch_in_ssh_mode_runs_ssh_and_saves_local_with_the_server_intact`, `prefs::ssh_lists_tests::a_launch_in_hub_mode_stays_remote` and `prefs::ssh_lists_tests::a_launch_in_local_mode_stays_local_and_keeps_a_saved_server` (`prefs::take_launch_mode`). If saving `Local` fails at start, the saved mode stays SSH: the next start opens the server again, and Close server does too.
- **Close server returns to Welcome and never stops the core.** `closeServerConnection` (`ui/screens/shell/close-server.ts`, re-exported by `ui/screens/welcome/ServerHome.tsx`) runs `projectStore.guardLeave` first and then `app_restart`. It never calls a stop command and never calls a mode-saving command. Pinned by `ui/screens/welcome/tests/server-home.test.mjs` (the Close server cases: the question comes first, Cancel calls nothing, the guard runs before the restart, and local Welcome has no Close server).
- **SSH mode spawns no local core, and a mode change applies at the next start.** `core_host::run_ssh_startup` spawns nothing. Local-only host commands refuse with `ssh_mode` (`core_host::require_local_mode`, `MODE` 2). `ssh_service::connect` saves the server, its recent entry and its host key, but keeps the saved mode. Only `remote_ssh_switch_mode` saves `ServerMode::Ssh`, and it refuses with `invalid_host` when no SSH host is saved and with the pin-missing code when no pin is saved. The UI restarts the app only after that switch is confirmed; Cancel saves nothing, so the next start is local. `ssh_service::attach_link` answers `restart_required` outside SSH mode instead of attaching. Neither path starts, restarts or stops a local core. Pinned by `core_host::tests::require_local_mode_refuses_in_ssh_mode`, `ssh_service::tests::connect_keeps_the_mode_and_switch_mode_saves_it` and `ssh_service::tests::switch_mode_needs_a_saved_server_and_a_pinned_host_key` (the switch command is `ssh_cmds::remote_ssh_switch_mode`).
- **The server terminals and the file-helper channel end with the link.** `detach_ssh_link` (Disconnect, Stop server, Uninstall, and a switch to another server) closes the SSH terminal sessions and the helper channel, and so does `attach_ssh_link` when the endpoint changes. Local terminals are not touched. Pinned by `pty::tests::killing_ssh_terminals_leaves_local_ones_running`, which shows that the SSH terminal ends and the local shell keeps running. The calls from `detach_ssh_link` and `attach_ssh_link` (`core_host.rs`) have no direct test; `ssh_service::tests::stop_server_detaches_then_stops` covers the detach path indirectly. The live terminal check is still owed.
- **Server home and Settings stay reachable while the link is down.** In SSH mode, when the link is `failed`, `stopped` or `needs_password`, the gate in `ui/screens/shell/gate.ts` mounts the server home and Settings as usable, so the user can reconnect or type the password. Sections that need the link stay inert. Pinned by `ui/screens/shell/tests/ssh-home-reachable.test.mjs` (the Welcome and Settings reachability cases, and the gate cases for a down link).
- **Server scripts are POSIX `sh`, never `sudo`, `pkill -f` or `pgrep -f`.** A running core is identified by its pid in `state.json`, its `/proc/<pid>/cmdline` and its owner (`is_core` and `stop_core` in the shared shell helpers), never by a name pattern. The owner check matters on a shared server: the command line is readable by every account and pids are reused, so a process of another account is never the core, and an owner that cannot be read counts as not the core. Pinned by `ssh_server_scripts::tests::scripts_are_constant_and_safe` (no `sudo`, `pkill`, `pgrep`, `[[` or `<(`), `ssh_server_scripts::tests::scripts_pass_sh_syntax` and `ssh_server_scripts::tests::is_core_requires_the_process_owner`.

- **The helper confines every request to the server user's home folder.** `Session::root()` runs `confined` on each request, not only when the folder opens, so a folder replaced by a link outside home is refused. `home_path` refuses any `open` or `list_dirs` path outside home with `outside_home`, and `list_dirs` lists a link that points outside home but never enters it. The helper serves stdin and stdout only and has no socket listener (`desktop/workspace-helper/src/main.rs`). Pinned by `workspace-helper` `open_refuses_outside_home`, `list_dirs_marks_links_outside_home` and `root_swapped_for_a_link_outside_home_is_refused`.
- **Destructive git commands confirm in two phases, and the question is the proof.** The helper answers `confirm_required` with the question and changes nothing. The desktop shows its native dialog (`workspace_backend::native_dialog`) and repeats the request only with that question text as `confirm`; a different text changes nothing. The nine commands in the helper's `CONFIRMED_GIT` list use this path. `fs_delete` has no confirmation step in the helper; it moves to the Trash and fails with `trash_unavailable` when no Trash takes it. Pinned by `workspace-helper` `confirm_required_round_trip` and `wrong_confirm_text_changes_nothing`, and by `workspace_backend::tests::confirm_required_round_trip`.
- **The helper and terminal commands are constants, and the folder is data.** `ssh_server_scripts::WORKSPACE` is the only remote command for the helper, and it carries no path. The folder is the first request (`open`) on stdin. `ssh_server_scripts::TERMINAL` is one line that reads the folder from the terminal's first input line, and `pty::remote_terminal_launch` writes that line; `cd --` keeps a folder name that starts with `-` from being read as an option. Pinned by `ssh_workspace::tests::workspace_argv_is_strict_and_quiet`, `ssh_server_scripts::tests::terminal_script_is_one_constant_line_group`, `pty::tests::terminal_argv_is_strict_and_constant` and `pty::tests::terminal_folder_is_data`.
- **No Explorer command reaches this computer's disk in SSH mode.** `workspace_backend::dispatch` calls the remote path whenever SSH mode is on, and its local closure runs only in local and hub mode. Opening a PDF (`fs_open_pdf`) and the other local-only actions stay refused in SSH mode (`refuse_in_ssh_mode`), and the webview admits only the Explorer's command set (`ui/screens/shell/host.ts`, `sshExplorerAdmitted`). `project_active` reports the server folder in SSH mode. Pinned by `workspace_backend::tests::ssh_mode_dispatch_without_folder_is_no_project`, `workspace_backend::tests::project_active_reports_server_folder`, `workspace_backend::tests::open_pdf_stays_local_only` and `ui/screens/shell/tests/ssh-explorer-guard.test.mjs`.
- **The server part is checked before it is used.** The helper's `hello` must match this build's protocol number (`ssh_workspace::check_hello`), or the desktop answers `workspace_version`, and a `hello` that an older helper refuses counts the same way. The version text in `hello` is kept for display and logs only; it is not compared, because the bundle's SHA-256 check keeps the helper and the app in step. Pinned by `ssh_workspace::tests::hello_version_is_not_compared` and the `ssh_workspace` tests that assert `VERSION_MESSAGE`.
- **Project setup on the server behaves as it does locally, through one shared implementation in `workspace-core`.**
  The helper's `project_create` scaffolds a new folder inside the server home, and refuses an existing name, a parent
  outside home and a target too broad to be a project (the `paths` rule in `workspace-core`). The home folder itself
  may hold a project (`~/<name>`), as it does locally. Opening an empty folder scaffolds it as a project
  (`project::scaffold::ensure_scaffold`), and a scaffold failure does not fail the open. Opening a non-empty folder
  without `system/project.json` writes nothing. Only an open the user asked for carries `scaffold: true`; the re-open
  after a reconnect does not, so a reconnect never writes. Rebuild (`project_rebuild`) works in any open server folder and
  creates the missing layout and the marker. Every write is write-if-absent, so an edited file keeps its text. The
  core calls that New project makes after the scaffold (`/kb/projects/register`, `/kb/project/install-skills`) are
  the only other writes to the project. The scaffold refuses a path that resolves outside the project root, as the
  Explorer's file commands do (`<path> resolves outside the project root`; over SSH, Rebuild answers `outside_root`).
  It checks every folder it would create or write a file into before the first write, so a refusal writes nothing.
  A link that stays inside the project folder is allowed, and so is an existing linked folder that receives no
  write (for example `code` linked to another disk); a broken link in a checked folder is refused the same way. A seed file that is itself a link is not a refusal: files are created only
  when absent and never through a link, so only a linked folder can carry a write out. The rule is the same locally
  and on the server. Pinned by the workspace-helper tests `create_refuses_existing_name`,
  `create_allows_home_refuses_outside`, `rebuild_scaffolds_a_plain_folder_and_keeps_existing_files`,
  `opening_an_empty_folder_scaffolds_it`, `opening_a_non_empty_plain_folder_writes_nothing` and
  `reopening_keeps_the_marker_byte_for_byte`, `opening_without_the_scaffold_flag_writes_nothing` and
  `a_scaffold_failure_does_not_fail_the_open`, by the desktop tests `a_user_open_sends_the_scaffold_flag` and
  `reconnect_reopens_folder_and_reregisters_watch` (the reconnect re-open sends no `scaffold`), by the workspace-core tests `ensure_scaffold_fills_an_empty_folder` and
  `ensure_scaffold_leaves_a_non_empty_folder_alone`,
  `rebuild_refuses_a_linked_folder_that_leaves_the_root_and_writes_nothing`,
  `rebuild_refuses_a_linked_template_folder_and_writes_nothing`,
  `rebuild_refuses_a_linked_folder_that_would_receive_a_file`,
  `rebuild_allows_an_outside_link_that_receives_no_write`, `rebuild_tolerates_a_seed_file_that_is_a_link`,
  `every_scaffolded_file_sits_in_a_checked_directory` and `rebuild_accepts_a_link_that_stays_inside_the_root`, by
  the workspace-helper test
  `rebuild_refuses_a_link_out_of_the_folder`, and by the live harness project steps in
  `desktop/src-tauri/src/ssh_live.rs`.
- **The clone token exists only in git's child environment on the server.** The desktop puts the token in the
  helper request, which travels on the SSH channel's stdin. The helper passes it to git only through git's
  environment (`GIT_CONFIG_*` extra header, `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=/usr/bin/true`). It is never in argv,
  a log, an error, a reply, an event, a file or `Debug` output (the type prints `<redacted>`). A rejected token gets one
  anonymous retry. Pinned by the workspace-helper test `token_never_appears_in_any_output`.
- **A saved provider token reaches a server clone only through a single-use grant redeemed on the server.** The grant
  lasts 60 s, is bound to the user and the provider, and is redeemed only over loopback, with the file-only key. The
  core writes `<data dir>/clone-redeem.key` (0600) only when it starts as an SSH server core (`LLMIDE_SSH_SERVER=1`),
  and the helper sends that key as `x-llmide-redeem-key`. The key is never in `/health` or `state.json`, and a local
  desktop core answers the redeem with 404 and writes no key. The token never reaches the desktop, the webview, a log,
  an error, an event or argv. A GitLab grant is made only for gitlab.com. Pinned by the desktop tests
  `workspace_backend::tests::clone_grant_is_sent_only_when_no_token_is_usable` and
  `ssh_server_scripts::tests::start_marks_the_core_as_an_ssh_server_only`, and by the core tests
  `extension/tests/clone-credential.test.mjs` and `extension/tests/clone-redeem-key-server.test.mjs`.
- **A clone runs in any open server folder and lands in `code/<name>`.** The helper's `clone_start` uses the same
  `clone::plan` as the desktop, so the folder does not need `system/project.json`, and the Repositories card always
  offers `<folder>/code/<repo>` as the destination. A `code` link that leaves the folder is refused before anything is
  created (`clone_refused` over SSH, with `<path> resolves outside the project root`). Pinned by the workspace-helper
  tests `clone_in_a_plain_folder_lands_in_code` and `clone_refuses_a_code_link_out_of_the_folder`, and by the
  workspace-core test `clone_plan_refuses_a_code_link_that_leaves_the_root`.
- **Clone results arrive as events, and only one clone runs at a time on each connection.** The helper answers `repo_clone` at once and
  sends the result as a `clone` event, so requests keep being answered during a clone (`requests_are_answered_while_a_clone_runs`).
  The `repo_clone` reply is `{started: true, id}`, and every `clone` event carries that `id`. The desktop accepts only
  the event with its own id, so a late event from an earlier clone is never read as this one's result. `clone_cancel {id}`
  cancels only that clone, and a stale id does nothing. The helper sends a clone's event before it frees the one-clone
  slot, under the same lock, so a request that sees the event never finds a slot that is free while the event is unsent.
  A second clone is refused with `busy` while the slot is taken, and the desktop refuses it first with "A repository is
  already being cloned." The desktop waits up to the 30-minute cap for its event and cancels its own id on timeout; that
  wait ends with `clone_timeout` ("The clone took longer than 30 minutes and was stopped."). When the channel closes the
  wait ends with `lost_connection`
  (`clone_wait_ends_when_channel_closes` in `desktop/src-tauri/src/workspace_backend/tests.rs`).

### ❌ DO NOT

- Build a remote command from a string at runtime, or add a second caller of `exec_args` that does not use a constant script.
- Add the password to a prefs field, the keychain, a log line, an error message, an argv or an environment variable.
- Send the JWT secret, vault key or host approval key anywhere except the core's stdin. The per-start health nonce is the only value the server keeps on disk, in `state.json` (mode `0600`).
- Set `LLMIDE_PARENT_PID` on the server core, or stop it from the link or from a mode change.
- Pass the server login's environment to the core or to any node that a script runs, or add a start path that skips the lock.
- Let a webview patch write `ssh_known_hosts`, or start a forward before the pin is checked.
- Save `ServerMode::Ssh` from `connect`, or restart the app after Connect without the user confirming the switch.
- Leave a server terminal or the helper channel open after the link is detached or moved to another endpoint.
- Give the helper a network listener, or let any request reach a path outside the home folder without the `confined` check.
- Put a folder, a file name or a search term inside `WORKSPACE` or `TERMINAL`, or add a second remote command for the workspace.
- Route an Explorer command to the local closure in SSH mode, or admit a new `fs_`, `git_` or `pty_` command in the webview without checking that it runs on the server.
- Run a destructive git command without its two-phase confirm, or make a delete permanent when the server's Trash refuses.
- Write a project file from anything but New project and Rebuild on a folder that has `system/project.json`, or
  overwrite an existing file in one of those writes.
- Put a clone token in argv, a log, an error, an event, a reply, a file, or the server's environment outside git's
  child process, or add a second clone slot.

## One copy of shared desktop code (workspace, ssh helpers, UI building blocks)

### ✅ MUST preserve

- **Local and SSH workspace logic lives once, in `desktop/workspace-core`.** The Tauri host (`desktop/src-tauri`) and `desktop/workspace-helper` only adapt it; the host-to-helper wire types live in workspace-core (its `wire` module and command table). A fix to file, git, search or path rules goes into workspace-core, never into the host or the helper alone.
- **Loop's project logic lives once, in `desktop/workspace-core/src/loops/`.** The local desktop and the server helper both reach it through the shared command table. The host keeps the approval store and the run index, because those belong to this Mac; approval tokens never reach the server. An SSH run is not in the host run index: the helper finds it in the open server folder (Ruling 22), and only its approvals are kept on this Mac.
- **A lost SSH link interrupts a Loop stage; it never fails the run.** A host call during a stage that returns `lost_connection` ends the run as `Interrupted: the connection to the server was lost; its branch is kept.`, the same outcome as an app quit (an aborted record, the run marker kept so Resume is offered). The helper stops the server's stage when the link closes or goes silent. Pinned by `native-stage-exec` (`lost_connection` on a shell stage) and `native-run-manager` (aborted record, marker kept).
- **Every host command is classified for SSH parity in `desktop/src-tauri/src/ssh_parity.rs`.** Each command is `SHARED` (works in SSH mode through a server route), `MAC_ONLY` (needs this Mac: native dialogs, keychain, window or app lifecycle, approval store) or `SSH_NOT_YET` (a real gap that still refuses in SSH mode). `SSH_NOT_YET` may only shrink; a new host command needs a classification, and a command never moves to `SSH_NOT_YET` to get past the guard.
- **Shared ssh and remote host helpers have one home each.** Host keys: `host_keys.rs`. ssh argv: `ssh_transport.rs`. Hex and constant-time compare: `fsutil` (`hex`, `ct_eq`). A `remote*.rs` or `ssh_*.rs` file does not carry its own copy.
- **UI building blocks live in `ui/kit`.** Buttons, fields, error text, inline confirmations, dialog focus, and the pure helpers `decode.ts` (`isRecord`), `paths.ts` (`joinRel` root-relative, `joinAbs` absolute, `baseName`, `lastSegment`), `entry-name.ts` (`entryNameProblem`) and `host-error.ts` (`hostErrorText`). New screen code imports them and must not define its own (review holds this, except the record guard, which the test enforces).
- **New code calls the host only through `invokeHost`** (`ui/screens/shell/host.ts`); the guard's allow-list of older direct importers may only shrink. `desktop/src/tauriChannel.ts` is the one `Channel` factory.
- **The one-copy rule covers every `ui/kit` building block; the guard test enforces only two parts of it.** The guard is `ui/screens/shell/tests/no-duplicate-helpers.test.mjs` (scans `ui/screens`, `ui/kit/src`, `desktop/src`, `web/src`). It fails on a second record guard under any name (matched by body) and on any value import of `@tauri-apps/api` or `@tauri-apps/api/core` (static or dynamic) outside its allow-list. Everything else (paths, entry names, buttons, fields) is held by review. `tauriChannel.ts` is the one factory for app code.

### ❌ MUST NOT

- Copy a helper from another screen or from `remote*`/`ssh_*` to "keep the change small"; move it to the shared home and import it.
- Put a Loop project rule in the host or the helper alone; it belongs in `workspace-core/src/loops/`.
- Merge `joinRel` and `joinAbs`: one is root-relative (`""` is the root), the other absolute (`/` is the root).

## AI Office and Agent meeting (`ui/screens/live/`, `ui/screens/meeting/`)

### ✅ MUST preserve

- **AI Office has no second agent store or model path.** It reads and writes the same per-project `MeetingAgents` as Agent meeting, asks through `askAgent`, and starts the existing meeting; the 3D scene is a view over the shared roster. The office controls the meeting only through the command channel (`ui/screens/meeting/meeting-control.ts`), and a command acts only on a mounted Agent meeting; there is no second meeting engine.
- **Every AI Office action has a non-WebGL roster path.** The 3D canvas may fail or be unavailable; selecting, adding/editing and asking an agent remain reachable from the accessible Agents dialog or the full-screen fallback roster; the selected agent's command bar opens from either.
- **The full-bleed AI Office keeps its overview on the wall screens and its controls on demand.** The selected agent is shown on its wall screen (name, status, source, skill, template and its latest real exchange) and its actions sit in an on-demand, dismissible command bar docked at the bottom of the stage (non-modal): the room never goes inert for it, and clicking another desk switches it. Do not reintroduce a persistent bottom roster or a right-hand inspector; the Duet rail and app toolbar are the persistent navigation. The wall screens draw only real project, roster, status and selected-agent facts.

## Controller (`ui/screens/controller/`)

The Controller turns one goal into a model-written plan and runs it with no person in the loop, so the rules below are the only check between a model's plan and the app's data. The engine lives in `ui/screens/controller/engine/`; the guards in `ui/screens/controller/tests/`.

### ✅ MUST preserve

- **The model writes a plan and holds no tool that writes app data; fixed code checks the whole plan before anything runs** (`engine/check.ts`, `engine/run.ts`).
- **A data key that is not in the table is refused, and the never-set list has no switch** (`engine/key-table.ts`, `engine/data-keys.ts`).
- **The loop key runs every rule on the merged, decoded loop:** no new or changed shell command or setup command, no removed or weakened stored step, no change to review mode, budgets or scope, and new loops only with default settings (`engine/keys-project.ts`).
- **Every loop run the controller starts carries `scheduled: true`; a Factory step needs a valid approval at check time and again right before it starts; the controller never approves, ships or merges** (`engine/targets.ts`, `engine/check.ts`).
- **A failed step or a goal that was not met is re-planned at most once per run; the new plan goes through the same whole-plan check, and none of its steps runs before the whole new plan has passed it.** A re-plan cannot change a loop an earlier step already changed. A re-plan that is refused, empty, throws, has no room (the record's plan stays within 20 steps) or no budget ends the run as "failed" with the original failure, never as "refused" or "nothing" (`engine/run.ts`).
- **Step results given to an agent step, to the planner (its short note only) or to the goal check are marked data, each as one JSON string, and the model is told not to follow them; they live in memory for the run only and are not in the record.** This is advice to the model, not enforcement: a model can still copy text from a result into a step it writes, which is why a re-plan goes through the same whole-plan check and an agent step is asked about in Chat as usual (`engine/run.ts`, `engine/targets.ts`, `engine/planner.ts`).
- **A goal check that cannot run (no budget, a failed call, no valid answer) never fails a run and never starts a re-plan; the run passes and its summary says the check did not run** (`engine/run.ts`, `engine/planner.ts`).
- **A run it did not start is never waited on or cancelled; a started run that disappears fails its step instead of hanging** (`engine/targets.ts`).
- **The record is written after every step, and a change that could not be put back is recorded, so an interrupted run can still be reverted** (`engine/run.ts`, `engine/record.ts`).
- **Revert writes a recorded value back only after the same checks allow it, because the record is a file in the project** (`engine/revert.ts`).
- **Planning writes nothing: the world is read with read-only calls** (`engine/controller-host.ts`).
- **The engine lives outside the Loop core (`ui/screens/loop/native/`), which may not import app code; no engine file imports `shell/host` or Tauri, and only `engine/controller-host.ts` imports the shell runtime and the project store (`engine/keys-settings.ts` uses the pure decoder module `shell/host-prefs.ts`)** (`engine/controller-host.ts`, `engine/keys-settings.ts`).
- **While a run is going, every section but Task (its Controller page stays usable; its Auto Tasks page is view-only; a waiting agent-step approval goes to the Controller page, not the locked Chat, and there it can only be allowed once or denied: no session or project rule can be saved, `ApprovalsPanel` `noRules`), the terminal, the side chat, project switching and the account menu are inert. A scheduled Auto Task that comes due is skipped, not run later; the daily Self-Heal run and phone-queued commands wait until the run ends. The controller's own start functions are never behind that lock** (`ui/screens/shell/gate.ts`, `ui/screens/shell/Shell.tsx`, `ui/screens/task/index.tsx`, `engine/signals.ts`).

### ❌ MUST NOT

- Add a data key without a `check` and a test.
- Add a write tool for the model.
- Call `approveLoop` / `approveStage` or a ship route from the engine.
- Make the plan check a warning.
- Write a recorded value in Revert without the refusal check.

Guards: `ui/screens/controller/tests/controller-guard.test.mjs`, `ui/screens/controller/tests/controller-lock.test.mjs`.
