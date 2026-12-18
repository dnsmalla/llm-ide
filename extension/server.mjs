// Alias legacy MEETNOTES_* env vars to LLMIDE_* before any config is read.
import './core/env-compat.mjs';
// The desktop hands the spawned core its secrets on stdin; this must run before config.mjs reads them.
import './core/secrets-stdin.mjs';
import { parentPidFrom, watchParent } from './core/parent-watch.mjs';
// Must precede every import that reads config/logger/DB (see the module).
import { dataDirMigration } from './kb/data-dir-boot.mjs';
import { completeGraceAfterHealthyBoot } from './kb/data-dir-migration.mjs';
import http from 'http';
import { execFile } from 'child_process';
import path from 'path';
import fs from 'fs';
import { handleKB, initFeatureRoutes } from './routes/router.mjs';
import { sweepOldTalkSessions } from './routes/lifecycle-routes.mjs';
import { pruneBackups } from './kb/backup-retention.mjs';
import { clientIp } from './server/route-http.mjs';
import { agentBusySummary } from './core/agent-busy.mjs';
import { expireCrashRows, pruneLiveAcks } from './kb/live-acks.mjs';
import { prewarmAgentEngine, benchFakeEngineEnabled } from './routes/agent-v2.mjs';
import { enabledEndpoints, featureDisabledFor, sendFeatureDisabled } from './routes/feature-routes.mjs';
import { handleAIRoutes } from './server/ai-routes.mjs';
import { handleExportRoutes } from './server/export-routes.mjs';

import { logger, newRequestId, urlForLog } from './core/logger.mjs';
import { authenticate, requireRole } from './server/auth.mjs';
import { enforceRouteAuthority } from './server/route-authority.mjs';
import { handleCloneCredentialRedeem } from './routes/clone-credential.mjs';
import { initCloneRedeemKey, isCloneRedeemServerMode } from './server/clone-redeem-key.mjs';
import { handleAuth, isAuthRoute } from './server/auth-routes.mjs';
import { handleExtensionRoute, isExtensionRoute } from './routes/extension-routes.mjs';
import { handleTeamRoute, isTeamRoute } from './routes/team-routes.mjs';
import { handleProjectRoute, isProjectRoute } from './routes/project-routes.mjs';
import { applyTeamYamlAtBoot } from './server/team-boot.mjs';
import { handleBusRoute, isBusRoute, closeBusStreams } from './routes/bus/bus-routes.mjs';
import { handleHostApiRoute, isHostApiRoute } from './routes/host-api/http-routes.mjs';
import { createBus, busEnabled } from './routes/bus/executor.mjs';
import { ensureLocalOwnerAtBoot, purgeExpiredRefreshTokens, purgeExpiredResetTokens } from './server/users.mjs';
import { purgeOldAuditRows } from './server/audit.mjs';
import { AppError, sendError, errInternal, errNotFound, errValidation, errRateLimit } from './core/errors.mjs';
import { tryConsume, saveBuckets, loadBuckets } from './server/rate-limit.mjs';
import { recordHttpRequest, recordRateLimitDeny, setKbGauge, renderPrometheus } from './server/metrics.mjs';
import { getDb, closeDb, statsAdmin, purgeExpiredJti, pruneMissingCodeRepos } from './kb/db.mjs';
import { backupDatabasesInWorker, killBackupWorkers } from './kb/backup-databases.mjs';
import { scrubbedChildEnv } from './core/child-env.mjs';
import { runMaintenance } from './kb/maintenance.mjs';
import { agentRunsInFlight } from './kb/agent-runs.mjs';
import { openAgentStoreAtBoot, startAgentStoreJobs, stopAgentStoreJobs } from './kb/agent-jobs.mjs';
import { closeAgentDb } from './kb/agent-db.mjs';
import { stopAllAgents } from './agents/meeting-agent.mjs';

import { migrationStatus } from './kb/migrations.mjs';
import { failInterruptedEvaluations } from './kb/llm-updates.mjs';
import { stopEvaluationsForExit } from './routes/llm-eval-job.mjs';
import { config, configSummary } from './core/config.mjs';
import { extensionOriginAllowed } from './core/extension-origins.mjs';
import { sendJSON, decodeParam } from './core/utils.mjs';
import { isHostAllowed } from './server/host-allowlist.mjs';
import { routeTimeoutMs, withRouteTimeout } from './server/route-timeout.mjs';
import { buildHealthPayload, buildNotFoundDetails } from './server/control-plane.mjs';
import { configureOsRoutes } from './routes/os.mjs';
import { startBackgroundOutcomePoller, stopBackgroundOutcomePoller } from './agents/outcome-watcher.mjs';
import { sweepStaleCliTempDirs } from './providers/providers.mjs';
import { flushWarmCliPool } from './providers/warm-cli-pool.mjs';

const PORT = config.port;
// Per-launch identity nonce from the desktop host (see the /health handler); never logged.
const CORE_NONCE = /^[0-9a-f]{32,128}$/.test(process.env.LLMIDE_CORE_NONCE || '') ? process.env.LLMIDE_CORE_NONCE : '';
const HOST = config.host;

// Bump whenever the HTTP surface changes so the extension can detect
// a stale server process ("you installed the new client but forgot to
// restart node server.mjs") and surface a clear message.
// 25: update-file gained the anchored `old_text`/`new_text` edit shape
//     alongside whole-file `content`, so a pendingTool payload from this
//     server can carry fields an older client doesn't decode.
// 26: added the /auth/me/skills-sources/* management endpoints (list,
//     toggle, add, update, remove) — not tracked in ENDPOINTS below since
//     /auth/* routes are excluded from that list by convention.
// 27: renamed those endpoints to /auth/me/llm-sources/* (the feature was
//     renamed + generalized from skills-only to skills/agents/hooks
//     discovery) and added a GET .../<id>/discovery detail route.
// 28: llm-sources gained a 4th discoverable kind (MCP servers, via .mcp.json)
//     — GET /auth/me/llm-sources and .../<id>/discovery responses gained
//     mcpCount / mcpServers fields an older client doesn't decode.
// 29: added the /auth/me/mcp-plugins/* management endpoints (list, scan
//     claude-sources, add, consent, toggle, remove) — not tracked in
//     ENDPOINTS below since /auth/* routes are excluded from that list by
//     convention.
// 31: llm_default_sources moved INTO THE REPO (committed at the repo root)
//     and is seeded as a default, non-removable source ("Default Sources",
//     first in registry order). GET /auth/me/llm-sources responses gain that
//     source; skill-library entries are deduped by id (first source wins) so
//     enabling several overlapping sources no longer duplicates skills in the
//     chat "/" menu.
// 30: llm_default_sources snapshot — materializes the effective chat config
//     (skills+agents copied from enabled sources, hooks discovery catalog,
//     effective .mcp.json) into <app-support>/llm-sources/llm_default_sources/.
//     New POST /auth/me/llm-sources/refresh-default rebuilds it on demand;
//     also refreshed automatically on source toggle, MCP consent/toggle, and
//     server start. /auth/* path — not tracked in ENDPOINTS by convention.
// 31→32: P0 spike — POST /agent-sdk/spike (SSE stream from the Claude Agent
//     SDK engine with the kb_search in-process tool). Temporary endpoint;
//     its successor is the P1 /agent/v2/* chat protocol.
// 32→33: P1 v2 engine — POST /agent/v2/stream (SSE chat turns with
//     init/mode_set/delta/tool_*/approval_*/result/error events),
//     POST /agent/v2/decision (AskUserQuestion approval answers), and
//     DELETE /agent/v2/session (chat→SDK-session mapping + transcripts).
// 33→34: legacy engine's run-bash tool is now gated the same way as v2's
//     act tools (Tasks 5-7): a 'prompt'-tier command parks a ToolApproval
//     decision and emits an approval_request progress event instead of
//     running unattended. New POST /code-assist/decision resolves it,
//     reusing the same llm_agent/sdk/decisions.mjs registry as
//     /agent/v2/decision.
// 34→35: the `approval_request` SSE event's `args` payload gained new
//     additive fields (Edit's replaceAll, Write's exists) for the native
//     Edit/Write/Bash approval ladder — an additive wire-format change per
//     docs/explanation/invariants.md (final whole-branch review, M1).
// 35→36: MCP plugins learned the HOSTED transport. GET /auth/me/mcp-plugins
//     records gain transport/url/headers/credential/credentialMissing, and a
//     hosted record has NO `command` — a client that still requires that
//     field fails to decode the whole list, which is why this is a version
//     bump and not an additive change. The claude-sources/codex-sources scans
//     likewise now return url-only entries they previously dropped. New
//     GET /auth/me/mcp-plugins/catalog serves the curated one-click list, and
//     POST /auth/me/mcp-plugins/add accepts { catalogId, arg } alongside the
//     existing shapes. /auth/* path — not tracked in ENDPOINTS by convention.
// 36→37: POST /auth/refresh now returns the `user` object alongside the
//     rotated tokens, matching /auth/login. Additive, but load-bearing: the
//     Mac app's SessionResponse required `user`, so its absence made every
//     refresh fail decoding after rotation had already committed — the stale
//     token replay then tripped reuse detection and silently logged the user
//     out of every session. /auth/* path — not tracked in ENDPOINTS.
// 37→38: MCP-backed connectors, phase 2a. New POST /kb/mcp-connector/test
//     ({ id } -> { ok, server, tools }) proves an authenticated round trip
//     against a remote MCP server. The /auth/mcp-connector/{start,callback,
//     status} routes land in the same change but are /auth/* paths — not
//     tracked in ENDPOINTS by convention.
// 38→39: MCP-backed connectors, phase 2b. Three new endpoints beside the
//     phase-2a test route, all served from one route block for every MCP
//     connector: POST /kb/mcp-connector/fetch ({ id, limit? } -> { items,
//     drained, skipped, failures }), /seen ({ id, itemIds } -> { ok, marked })
//     and /classify (the manifest engine's { body: {…} } envelope -> a
//     SourceConnectorClassification). /kb/mcp-connector/test additionally
//     returns `toolSchemas` — additive, and the only offline-safe way to read
//     a remote server's real tool argument names.
// 39→40: planning pipeline. Both chat endpoints (/code-assist and
//     /agent/v2/stream) accept an optional `planExecute: true` on the request
//     body — set by the Mac's saved-plan card "Execute plan" action, it tells
//     the server this Execute turn is working an already-approved plan so it
//     injects the execution skill (executing-plans or
//     subagent-driven-development, picked from the user's subagents). Purely
//     additive: an older client omits it and behaves exactly as before. The
//     plan-like modes also gained the `load-skill` read tool, which is how a
//     skill hands over to the next one (llm_agent/plan/plan-pipeline.mjs).
//   v41 — /agent/v2/stream emits `tasks_progress` events mid-turn (the
//     session task list, re-checked after every tool_result that changed
//     it). The terminal `tasks` event is unchanged and still carries
//     `continueNeeded`; this one carries the list only, so a client can move
//     a progress bar during a long turn instead of at the end of it. Purely
//     additive: an unknown event type is ignored by the v2 wire contract.
//   v42 — the legacy /code-assist SSE stream emits the same `tasks_progress`
//     events (shared emitter in task-session-context.mjs), fired from the
//     loop's phase:'tool' progress hook, so legacy-stamped chats get the
//     same live progress bar. Additive for the same reason.
//   v43 — POST /agent/v2/stream accepts `provider` (`anthropic` or an
//     Anthropic-compatible `custom:<uuid>`): the engine points the Agent SDK
//     at that provider's Anthropic-format endpoint and meters under it. Bumped
//     although the field is optional: an older server IGNORES it and would run
//     a GLM turn on the user's Claude credentials — exactly the silent
//     fallback the Mac's provider gate promises never happens — so the Mac's
//     floor (BackendManager.minimumServerApiVersion) must refuse such a server.
//   v44 — removed `default_sources`: llm_default_sources/, its curated
//     core-builtin-skills.json allowlist, and POST /auth/me/llm-sources/
//     refresh-default are all gone (an older client calling it now gets a
//     plain 404, not a dedicated status). `.skills` (BUILTIN_ID) is now read
//     directly, unfiltered, as the sole always-on source — no committed
//     fallback copy. GET /auth/me/llm-sources no longer seeds a
//     "Default Sources" row. GET /health gained a `checks.skills` /
//     `checks.skillsError` pair: false/set means .skills isn't initialized,
//     so every skill (planning pipeline included) is unavailable until it is
//     — see docs/explanation/invariants.md. Bumped because an older client
//     (Mac) still special-cases the `default-sources` id in its Library UI
//     and still calls the removed refresh-default endpoint. Additive in the
//     same release, not independently bumped: GET /auth/me/llm-sources and
//     .../<id>/discovery gained `commandCount`/`templateCount` and
//     `commands`/`templates` (new discovery-only families, same shape as the
//     existing `agents`), and hook discovery gained a third, named
//     `hooks/<name>/hook.json` convention alongside the existing two — an
//     older client simply doesn't decode the new fields.
//   v45 — POST /generate-doc accepts optional `command` and `prompt` fields
//     and no longer requires a template: a request with a non-empty
//     `command` (and no `templateName`/`sections`) generates a document from
//     that reusable instruction text instead. Additive — an older client
//     that still always sends templateName + sections behaves exactly as
//     before. (Authored as v44 on a branch cut before the skills-registry
//     refactor landed on main and took 44 for its own wire change; renumbered
//     to 45 at merge so the two formats stay distinguishable.)
//   v46 — GET/DELETE /kb/agent/tool-approvals: the user's standing "Always
//     Allow" tool grants become listable and revocable (they were write-only,
//     so a permission to run shell commands could never be withdrawn). Purely
//     additive — an older client just never calls them — but the endpoint list
//     changed, so the version moves with it: that list is what drives the
//     client's stale-server banner, and without a bump a Mac app talking to an
//     orphaned older server would show "Couldn't load tool permissions"
//     instead of "restart the server".
//   v47 — `mode: "ask"` accepted on /code-assist and /agent/v2/stream: a
//     read-only mode for the quick chat (menu bar / sheet / phone). NOT
//     additive in the safe direction — an older server silently resolves an
//     unknown mode to `execute`, i.e. FULL act tools for a surface whose
//     approvals may have no window to render them, so the client must gate on
//     this version before offering the quick chat rather than degrade.
//   v48 — `permissionMode: "bypass" | "manual"` accepted on /agent/v2/stream:
//     the chat's own Manual/Bypass chip, which until now the Agent engine
//     never saw (the legacy loop applies it client-side). Degrades in BOTH
//     directions, and only one of them is safe: an older server ignoring
//     "bypass" merely keeps asking, but one ignoring "manual" keeps letting
//     stored always-allow rows auto-run tools the user asked to be consulted
//     about. A client that wants "manual" honoured must check this version.
//   v49 — session memory becomes observable: /agent/v2/stream emits a
//     `memory` event ({ sessionFacts, chars, approxTokens }) so the client's
//     memory footnote is truthful on the Agent engine, and GET
//     /kb/agent/session-memory?sessionId= lists a chat's facts (the table
//     was write-and-delete only). Both additive; an older client ignores the
//     event and never calls the route.
//   v50 — the usage ledger records cache tokens (migration 0032) and
//     /kb/usage/summary reports a per-model `tokens` breakdown (fresh input,
//     output, cache read, cache creation, cache-hit %, and how many rows had
//     no token data). Before this the ledger counted only the input NOT
//     served from cache, so an Agent-engine turn with a multi-KB system
//     prompt recorded ~60 tokens. Additive: an older client ignores the key.
//   v51 — GET /kb/agent/generation-library: the kit's `templates/` and
//     `commands/` families with each entry's `surface` (doc | visual). The Mac
//     app's Doc Gen and Visual defaults come from here instead of from Swift
//     constants, so adding one is a file in the kit rather than an app
//     release. Additive; an older client never calls it.
//   v52 — POST /generate-doc: the 20-source cap is gone. Every selected
//     source is now sent, fitted into a TOTAL character budget by
//     equal-share water-filling over the RENDERED block, headings included
//     (export-routes.mjs#packSources). The response gained `truncated:
//     string[]` (sources sent only in part) and `omitted: string[]` (sources
//     that did not fit at all, dropped from the end). Additive: an older
//     client ignores both keys, and one that used to send at most 20 sources
//     still behaves identically. The Mac client treats the ABSENCE of
//     `truncated` as "this server is pre-v52" and warns when it sent more
//     than 20 sources, since such a server drops the rest silently.
//   v53 — classic engine: new `ask-user` pendingTool (a question with 2-4
//     fixed options, rendered as a tappable card; the chosen label returns
//     as the tool result). Offered only when the request carries
//     `clientCaps: ["question-card"]` (the Code Assistant panel); every other
//     caller — quick surfaces, the phone, headless callers, pre-v53 clients —
//     never receives one.
//   v54 — POST /agent/v2/cancel {chatSessionId}: stops the caller's
//     in-flight Agent-engine turn for that chat. The Mac calls it when a send
//     keeps getting TURN_IN_PROGRESS while its own chat is idle — a turn it
//     lost track of that would otherwise hold the chat's lock until done.
//   v55 — Claude-style permissions. Agent-engine `permissionMode` accepts
//     'ask' | 'accept-edits' | 'bypass' ('manual' = old spelling of 'ask').
//     ToolApproval `approval_request` events carry an optional `suggestion`
//     { toolName, pattern?, scope: 'project'|'session', label } — what
//     "always allow" would save. Decisions accept `feedback` with `deny`.
//     "Always allow" now saves a PROJECT-scoped rule (command prefix for
//     shell tools) or, for edits, a grant for this chat; the old global
//     per-tool grants are no longer honoured. GET/DELETE
//     /kb/agent/tool-approvals gain `rules`.
//   v56 — LLM-source item selection + update-and-repair. /auth/* only (not in
//     ENDPOINTS): POST /auth/me/llm-sources/items { sourceId, kind, names,
//     enabled }; GET /auth/me/llm-sources/updates[?force=1]; list rows gain
//     `disabledItemCount`; discovery items gain `enabled` / `isNew`; POST
//     …/update returns { fromRev, toRev, added, removed, corrected }.
//     /kb/project/install-skills leaves the user's unchecked Central Skills
//     items out of the project.
//   v57 — Claude Agent SDK version + update: GET /kb/agent-sdk[?force=1]
//     { running, installed, declared, latest, updateAvailable, restartNeeded,
//     updating, canUpdate, error }; POST /kb/agent-sdk/update { ok, from, to,
//     rolledBack, restartNeeded, log } (always 200; `ok` says whether it updated).
//     /kb/providers/models (anthropic) gains `entries` + `source: 'sdk'`.
//   v58 — POST /kb/loop/agent-run { message, skills?, repoRoot, language?,
//     model?, timeoutMs? } → { reply, changedPaths, usage, resolvedSkills,
//     unresolvedSkills, truncatedSkills, ran, resultSubtype, denied }: the
//     Loop's headless agent step — file tools only (Read/Glob/Grep/Edit/Write,
//     plus the in-process read-only mcp__llmide__find-code)
//     confined to `repoRoot` (an allow-listed repo or a Loop worktree of one),
//     no shell/network, never parks an approval. 400 REPO_ROOT_NOT_ALLOWED,
//     504 AGENT_RUN_TIMEOUT. Replaces the Loop's tool-less /code-assist calls.
//     Also `extraRoots?: [abs]` (≤ 4; each a project `llm-doc/` whose parent
//     holds system/project.json and is repoRoot or ≤ 3 levels above it, else
//     400 EXTRA_ROOT_NOT_ALLOWED) → `changedExtraPaths: [abs]`, plus
//     `createdPaths` (the changedPaths a Write created); Grep/Glob
//     never reach secret paths; a timed-out/aborted run is still metered.
//     Additive (no bump): a step that repeats itself or fails 5 tool calls in
//     a row ends 200 with `resultSubtype: 'no_progress'` + `noProgressReason`.
//   v60 — GET /auth/me/claude-plugins/updates[?force=1] (non-forced = local `claude plugin list` only; force=1 also refreshes marketplaces, single-flight, ≤ once/30 min, skipped during an update) → { cli, checkedAt, updates:[{ name, pluginId, importedVersion, claudeVersion, latest, tier, sourceVersion, source }] } (rows keep importedVersion (never null, '' if unknown)/sourceVersion/source for older clients); POST /auth/me/claude-plugins/update { name, acceptCommand? } → 400 VALIDATION_FAILED | 404 NOT_FOUND | 200 { ok, from, to, trustReset, claudeUpdated } (Tier 1 = offline re-import, claudeUpdated:false) | 409 NEEDS_CONFIRMATION { command, sha256 } | 409 UPDATE_IN_PROGRESS | 409 BUSY | 502 CLI_FAILED | 200 { ok:false, code: REIMPORT_FAILED }; codex …/updates same shape. GET /auth/me/plugins rows gain origin ('claude'|'codex'|null) and sourceVersion (import stamp, else null); claude/codex import responses gain trustReset. /agent/v2/stream refuses 503 PLUGIN_UPDATING during an update.
//   v61 — POST /auth/me/plugins/install accepts X-Llmide-Plugin-Source (base64url JSON {kind:git|marketplace|zip,...}) → records provenance; response plugin.trustReset, plugin.replaced (true only when a copy existed), installSource; 400 INVALID_SOURCE; ?expect=<name> refuses a package naming another plugin (409 NAME_MISMATCH, nothing installed). GET /auth/me/plugins rows gain installSource.
//   v62 — MCP server versions: GET /auth/me/mcp-plugins rows gain package/catalogId/sourceName; GET /auth/me/mcp-plugins/updates[?force=1] (non-forced is available to any authenticated user; force is admin-only and silently degrades to the cached check otherwise); POST /auth/me/mcp-plugins/<id>/update {to?,expectArgs?} (re-pin npx/uvx, revokes consent for all users; 400 NOT_MANAGED, 409 STALE, 502 REGISTRY_UNAVAILABLE); GET|POST /auth/me/mcp-plugins/<id>/resync; catalog add resolves+pins the latest version (response pinned/reason).
//   v63 — POST /kb/providers/models entries[] gain effortLevels (the SDK's supportedEffortLevels, verbatim; [] when unsupported); POST /agent/v2/stream accepts optional `effort` (a level the chosen model lists, or "auto"; anything else falls back to auto; LLMIDE_CHAT_EFFORT still wins).
//   v64 — /agent/v2/stream emits `context_usage` { totalTokens, maxTokens (SDK rawMaxTokens), percentage, categories:[{ name, kind, tokens }] } once after `result` (SDK getContextUsage detail 'summary', ≤ 2 s; omitted on gateway turns and when the read fails).
//   v65 — POST /kb/routing-tiers { tiers: { strong|standard|cheap: { provider: anthropic|openai|google|deepseek|custom:<id>, model } }, features: { subagents|loop|autoTasks|quickChat|pipeline|internal: <tier> } } → 200 { success: true } (replaces the caller's config; invalid entries dropped; 400 VALIDATION_FAILED on a non-object body). Server-side roles (plugin subagents, planner/codegen, internal helpers) then run on the routed provider+model; an unset/unusable tier keeps the default. Plugin subagent frontmatter gains optional `tier:`.
//   v66 — POST /kb/loop/agent-run accepts optional `provider` ("anthropic" | Anthropic-compatible "custom:<id>"; the Mac's Loop tier route) → the step runs on that provider through the chat engine's gateway env (ANTHROPIC_BASE_URL + its key), confinement unchanged; 400 PROVIDER_UNAVAILABLE / PROVIDER_NOT_AGENT_CAPABLE on a refused provider (VALIDATION_FAILED on a non-string); metered under the provider that ran. Absent = first-party Anthropic as before.
//   v67 — GET /kb/routing-tiers → { tiers, features, status: { strong|standard|cheap: { usable, reason?, agentCapable, agentReason? } } } (the resolver's own usability check, so the Mac skips a route the server would refuse); POST /kb/routing-tiers answers { success, dropped: [{ entry, reason }] }; model ids may end in the SDK's `[1m]`; a tier on openai/google without an API key is now unusable (was: CLI fallback); a body read error answers 400 (413 only for an oversized body); /code-assist answers 400 PROVIDER_UNAVAILABLE (message = the Settings hint) when the named provider is missing/disabled/keyless instead of the generic 502.
//   v68 — GET /kb/routing-tiers status entries gain `via: 'key' | 'cli'` on a usable tier; a tier on openai/google with no API key is usable again when its CLI (codex/gemini) is installed (reason 'no_key_or_cli' when neither) — the CLI path now passes the routed model (`-m`) and, with no caller workspace, runs in an empty private temp dir (codex `--skip-git-repo-check -C <tmp> -s read-only`).
//   v69 — GET /kb/routing-tiers: keyless openai/google tiers are usable only after a passing CLI health probe (`<cli> --version`; reasons 'cli_unverified' until probed, 'no_key_or_cli' on failure) and a route that failed at runtime reports 'cli_failed' / 'route_failed' for ~10 min; new `featureStatus: { <feature>: { usable, reason? } }` per configured feature ('cli_untrusted_input' = a keyless codex/gemini route never serves `internal`/`pipeline`). A provider CLI that cannot run (missing/broken/logged out) now fails /code-assist with 400 PROVIDER_UNAVAILABLE. CLI argv: codex ends `-- <prompt>`, gemini takes `--prompt=<prompt>`.
//   v70 — SSE /code-assist: an `error` event for a provider that cannot run (PROVIDER_UNAVAILABLE), sent before any progress/chunk event, carries `code: 'PROVIDER_UNAVAILABLE'` (the Mac retries once without its tier route); routed-call failures are remembered per (provider, model) — ~60 s for transient (429/5xx/network), ~10 min for broken — and a usage pause on a routed provider falls back to the default.
//   v71 — ask-subagent results gain `meta: { subagent, provider, model, tier?, ms }` as their FIRST key (so a 20k-truncated tool_result text keeps it; what actually ran — the default after a routeFallback, model "default" when the deployment default ran unnamed, `tier` only when the routed provider+model ran; v2 carries it inside the tool_result text JSON); the legacy /code-assist `progress` event for an ask-subagent call gains `subagent: <name>`.
//   v72 — the classic /code-assist `usage` (JSON body and the SSE `done` event) gains the turn's summed model tokens: `inputTokens`, `outputTokens`, optional `cacheReadTokens` / `cacheCreationTokens`, and `modelCalls` (calls that reported tokens) — omitted when none did. Covers the native tool loop (now also metered into the usage ledger), the Anthropic HTTP stream, and every other metered call; a reply streamed through a provider CLI prints no usage and is not counted.
//   v73 — decisions: new decision-only provider `jev` (vault `jev.apiKey`, env JEV_AI_API_KEY; /kb/providers/verify lists its models, /kb/providers/models lists them) — every chat/completion path refuses it (400 PROVIDER_UNAVAILABLE "Jev is a decision provider…"). Tier routing: `jev` is a valid tier provider and `decisions` a new feature; a jev tier serves `decisions` only — featureStatus reports `decision_only` for any other feature and routes it to its default. New agent tool `decide` (kind read, both engines; plugin subagents opt in via `allowed_tools`) → { engine: 'jev'|'llm', model, answers, fallback? }; tool schemas may declare `type: object`.
//   v74 — LLMIDE_FEATURES (comma-separated ENABLED feature keys, the Mac's AppFeature raw values; unset/empty = all) is honoured: a disabled feature's route group (auto_tasks → /kb/loop/*, gantt_issues → /kb/issue-schedule, code_graph_3d → /kb/ingest-code-graph) is never loaded and answers 404 { error: 'feature_disabled', feature }; /health gains `features` (null = all, else the sorted enabled keys) and its `endpoints` omit the disabled groups' paths.
//   v76 — ALL_ENDPOINTS now lists /kb/issues, /kb/export-all, /kb/live/:id/stream and /kb/email/classify (already served by routes/router.mjs and routes/live.mjs; /health ENDPOINTS advertises them). No request or response shape change.
//   v77 — GET /kb/usage/turn-composition?limit= → { turns: [...] }: the caller's newest v2 chat turns' measured context split (migration 0044): LLM-IDE parts as approximate tokens (chars/4), the SDK's own end-of-turn categories (sdk_*), tool-result size and user MCP server count. Additive; read-only.
//   v78 — GET /kb/meeting/:id?include=transcript adds `transcript` (the stored transcript text) to the record; the default response is unchanged (no transcript). Used by the Mac's Doc Gen.
//   v79 — GET /kb/os/state: the read-only System view aggregate (feature set + kit table, health checks, this user's running chat turns / meeting-agent runs / live sessions with their cancel routes, activity, token usage by window, turn composition, knowledge counts). No model call, no write. Additive. Also GET /kb/os/stream: a per-user SSE change channel (hello, then activity / usage / turn-start / turn-end / agent-run / live-session events carrying only {type, at}; the client re-fetches /kb/os/state).
//   v86 — live capture verification (additive): POST /kb/live/:id/append and /finalize accept optional startedAt (ms), language and durationSec (400 when implausible); POST /kb/live/:id/finalize accepts an optional body with the complete `captions` (held as the authoritative copy, 413 CAPTURE_TOO_LARGE over 2000 lines) and answers captionHash; GET /kb/live/:id/status answers lines, hash, captionHash, language, startedAt for finalized and acked captures. Migration 0051.
//   v90 — provider catalog (agent-kit K1 Phase 6, additive): GET /kb/providers/catalog (catalog entries with the caller's connections and settings), POST /kb/providers/catalog/connect (key goes to the per-user vault as custom.<id>.apiKey, never returned) | /disconnect | /test (free GET /models) | /models (live list or static, each model with toolsSupported, toolsSource, streaming, contextWindow), GET and PUT /kb/providers/settings (toolsEnabled and fallbackEnabled, both default off; fallbackOrder; toolOverrides), POST /kb/providers/turn (SSE, agent/v2 events, 409 PROVIDER_TOOLS_DISABLED unless toolsEnabled; 400 MODEL_LACKS_TOOLS in a tool mode for a model without tools). Catalog connections dispatch as custom:cat-<id>. No existing shape changes.
//   v87 — GET /kb/storage gains an additive `shadow` block: counts from the last usage-ledger and note-index shadow compares (state, windows/pairs, scored queries, mean overlap, at). No query text.
//   v85 — live-then-archive Phase 2: chunked note-index scan (POST /kb/index/scan; the final chunk with complete:true may prune).
//   v84 — live-then-archive Phase 1 (additive, nothing calls them yet): the derived note index (POST /kb/index/notes, POST /kb/index/reconcile, DELETE /kb/index/notes/:key, GET /kb/index/status); chat lifecycle (GET /kb/agent/working-state, POST /agent/v2/sessions/purge with verified:true, POST /kb/chat/sessions/:id/archive/begin and /commit (409 ARCHIVE_STALE), POST /kb/session-purges); live-capture acks (POST /kb/live/:id/ack, GET /kb/live/:id/status, GET /kb/live/unacked). Finalize keeps an unacked capture only when LLMIDE_LIVE_ACK=1; otherwise unchanged.
//   v83 — Agent store (Stage 1c): GET /kb/storage (storage groups and the agent-history summary), GET and PUT /kb/agent-history/settings (retention 7..365 days), POST /kb/agent-history/clear (dry run returns counts and a previewId; a real clear needs it, 409 preview_stale when the counts moved), POST /kb/agent-history/compact (409 busy while a chat or meeting-agent run is in flight). GET /kb/os/state adds storage and agents.recentRuns. Additive.
//   v82 — docs-kit K1 hardening: GET /kb/docs/templates and /kb/docs/commands add `truncated` and `scannedFolders` (a family is scanned to at most 2000 folders); DELETE /kb/docs/* adds `folderRemoved` (only the template/command file is removed, the folder is removed only when empty); PUT and DELETE refuse ingest layouts and the ingest folder names (meeting-note, email-note) with 400/409 RESERVED_FOLDER; POST /kb/projects/register answers every root refusal as one INVALID_ROOT and caps a user at 200 projects (409 TOO_MANY_PROJECTS). Additive except the register error collapse.
//   v81 — docs-kit K1: GET/PUT/DELETE /kb/docs/templates[/:folder] and GET/PUT/DELETE /kb/docs/commands[/:folder] (Doc Gen project template and command files under the project's templates/ and commands/, addressed by ?project=<id>), POST /kb/docs/seed (kit defaults, write-if-absent), POST /kb/projects/register ({id, root}: the per-user project id -> folder map the docs routes resolve through, validated like the System bridge's roots). All in the doc_gen group: with doc_gen off they answer 404 feature_disabled. Additive; no existing shape changes.
//   v80 — POST /generate-doc is gated by the doc_gen feature (routes/doc-gen.mjs): with doc_gen off it answers 404 { error: 'feature_disabled', feature: 'doc_gen' } and /health endpoints omit it. /generate-docx is unchanged (always on). Otherwise identical.
//   v88 — POST /kb/complete { prompt, language?, model?, provider?, tier?, framing? } → { reply, usage? }: a plain one-shot completion (no tools, no history, no SSE; tier 'subagent' = LLMIDE_SUBAGENT_MODEL; framing 'code-assist' = the legacy /code-assist prompt wrapper). Same provider-config refusal envelope as /code-assist (400 PROVIDER_UNAVAILABLE). llmFast bucket; metered under endpoint '/kb/complete'; recorded in agent history (source loop, engine complete). The Mac's RegressionRunner moves onto it; /code-assist is unchanged. Additive.
//   v89 — POST /chat answers 410 { error: { code: 'ENDPOINT_REMOVED', message, details: { use: '/agent/v2/stream', removedInApiVersion: 89 } } } (body not read; deleted with the classic runtime, API 92). The extension side-panel chat is a live client of POST /agent/v2/stream: a turn with `agentContext.surface: 'extension'` and no workspaceRoot runs in a server-owned scratch folder. /kb/chat/sessions* are unchanged (the live-then-archive protocol still uses them). The extension's MIN_SERVER_API_VERSION is 89.
//   v91 — session router (agent-kit K1 Phase 6b, additive; every part off unless LLMIDE_ROUTER=on): GET /agent/v2/session/route?chatSessionId= (the chat's route: provider, model, pin, billable-token cap and counters, warm map, switchSeq, pending change), PUT /agent/v2/session/route { chatSessionId, provider?, model?, tokenLimit? (null/0 clears), tokensUsed?, ifSeq? } (409 ROUTE_CONFLICT with details.current for a stale ifSeq, 409 ROUTER_DISABLED, 503 ROUTE_UNAVAILABLE; a change during a turn answers appliesAt 'next_turn'), GET /agent/v2/session/route/history?chatSessionId= (switch history from agent.db; { events, degraded }). /agent/v2/stream answers 402 SESSION_TOKEN_LIMIT { details: { used, limit } } (402, not 409: 409 is the turn lock, which clients retry) and 503 ROUTE_UNAVAILABLE before any model call, and emits notice kinds `route_switch` and `session_budget` (additive; old clients ignore them). Migration 0053, agent.db migration 0004.
//   v92 — the classic chat engine is deleted (agent-kit K1 P6 T6.8/T6.9): POST /code-assist and POST /code-assist/decision answer 410 { error: { code: 'ENDPOINT_REMOVED', message, details: { use: '/agent/v2/stream' | '/agent/v2/decision', removedInApiVersion: 92 } } } (body not read; the Mac app of API 91 and older gets a clear "update the app" error). A provider-catalog connection (custom:cat-*) completes through the multi-provider adapter (no tools) wherever runClaude takes a provider: POST /kb/complete, the tier-routed background roles, /generate-notes JSON, /generate-questions and /extract-entities (internal role). The ask-subagent tool answers with one completion and no longer runs its subagent's allowed_tools. GET /kb/providers/catalog runs a one-time, idempotent, non-destructive carry-over of the user's existing openai / google / deepseek / OpenAI-compatible custom keys into catalog connections (old keys kept; tools stay off, reported as toolsSuggested) and answers an optional `migration: { created, needsReview, toolsSuggested }` block. Every request to a model-provider host goes through the pinned fetch. MIN_SERVER_API_VERSION of the clients is unchanged (the Mac app never needed /code-assist from this version on).
//   v93 — extensions catalog (additive; LLMIDE_EXT_CATALOG=off refuses install): GET /auth/me/extensions/installed → { corrupt, items:[{ id, kind, name, description, version, publisher:{id,trust}, source:{kind:'git',url,ref?,commit}, subpath?, pinnedCommit, installedAt, members[], declared:{executableKinds}, permissions[], scan:{count,byRule,findings[]}, consents, state:{enabled,disabledMembers} }] }; POST /auth/me/extensions/install { url:'https://github.com/<owner>/<repo>', ref?, commit?, path? } → 200 { ok, alreadyInstalled?, item } (installed at a 40-hex commit, switched OFF, nothing executed; scan findings only warn) | 400 INVALID_URL|INVALID_REF|INVALID_COMMIT|INVALID_PATH | 403 SOURCE_NOT_ALLOWED|BLOCKED | 404 NOT_FOUND|CATALOG_DISABLED | 409 ALREADY_INSTALLED|BUSY | 422 MARKETPLACE (details.entries)|NOTHING_INSTALLABLE|UNSAFE_PATH|TOO_LARGE|BAD_ARCHIVE | 502 UPSTREAM; POST …/toggle { id, enabled, consents?, members? } → 200 { ok, item } | 409 CONSENT_REQUIRED (details.kinds); POST …/uninstall { id } → 200 { ok }. The install route is on the 'dispatch' rate bucket.
//   v94 — extensions catalog P5 (additive; every route is per user; every route that reaches the network is a user-initiated POST on the 'dispatch' rate bucket, a GET never does; LLMIDE_EXT_CATALOG=off refuses the network steps): GET /auth/me/extensions/catalog?q=&kind=&limit=&offset= → { query, total, offset, results:[{ indexId, kind, name, description, publisher, version?, source:{url?,path?}, remote?, installable, reason?, installed }], sources:[{ id, title, kind, status:'fresh'|'stale'|'empty'|'error', count, fetchedAt, error? }] } (cached indexes only; 400 VALIDATION_FAILED for a bad kind); POST …/catalog/refresh { source?, force? } → 200 { results:[{ id, status:'refreshed'|'fresh'|'throttled'|'error', count?, error? }] } (one source failing never affects another, its last entries are kept) | 400 | 404 NOT_FOUND (unknown source)|CATALOG_DISABLED; GET …/active → { fingerprint, failClosed, items, skills, pluginSkills, commands, subagents, sdkPlugins, mcpServers:[id], excluded, warnings } (names and counts only, no configs or paths); GET …/updates → { corrupt, items:[{ id, name, kind, current, latest, checkedAt, ref?, hasPrevious }] } (what the last check found, no network); POST …/updates/check { id? } → { checkedAt, results:[{ id, current, latest?, updateAvailable, error? }] } (resolves refs to commits, installs nothing); POST …/update/preview { id, commit? } → { id, from, to, version, files:{ counts, added, removed, changed, truncated }, scan:{ before, after, newFindings, resolvedCount }, executable:{ newKinds, newMembers, kinds }, members:{ added, removed }, consent:{ required, kinds }, wasEnabled, staysEnabledWithoutConsent, flags } (writes nothing) | 409 ALREADY_CURRENT|BYTES_MISSING | 422 IDENTITY_CHANGED; POST …/update { id, commit?, consents? } → { ok, item, update:{ from, to, enabled, wasEnabled, reason?:'consent_required', kinds } } (the item keeps its on/off state only while its consents cover the NEW commit, otherwise it is switched off; one previous version stays on disk); POST …/rollback { id } → { ok, item, rollback:{ from, to, enabled, wasEnabled, reason?, kinds } } | 404 NO_PREVIOUS | 409 PREVIOUS_UNAVAILABLE; POST …/repair { id } → { ok, repaired, status:'ok'|'verified'|'restored', was?, item } | 409 INTEGRITY_MISMATCH. The installed item gains integrity, updatedAt?, update?:{latest,checkedAt}, previous?:{pinnedCommit,version,installedAt}. POST …/install at another commit answers 409 ALREADY_INSTALLED with details.use '/auth/me/extensions/update'.
//   v95 — workspace trust and the per-user install allowlist (additive; every route is per user; no route reaches the network). GET /auth/me/workspace-trust → { enforced, items:[{ path, trusted, updatedAt }] } (enforced is false under LLMIDE_WORKSPACE_TRUST=off); PUT /auth/me/workspace-trust { path, trusted } → 200 { ok, item:{ path, trusted, updatedAt } } | 400 VALIDATION_FAILED|INVALID_PATH (a folder too broad to be one project) | 404 NOT_FOUND (path stored as its real path; trust is only ever set by this explicit request). A folder is untrusted unless trusted: in one, the folder's own .mcp.json servers that start a process are not loaded on a Claude turn, and a turn (Claude or provider adapter) emits `notice` kind `workspace_trust` { text, data:{ path, trusted:false, skipped:[{ kind:'mcp-stdio'|'hooks'|'plugin'|'skill-scripts', name, file, withheld }] } } (level warning when something was withheld, info otherwise; names only, never a command line or env). GET /auth/me/extensions/allowlist → { operator:[glob], ceiling:[glob]|null, user:[entry], ignored:[entry], effective:[glob] }; PUT …/allowlist { sources:[string] } replaces the user's additions → same shape | 400 VALIDATION_FAILED|INVALID_SOURCE|TOO_MANY_SOURCES (details.entry|max) | 403 SOURCE_EXCEEDS_CEILING (details.entry). A user may add owner/repo or owner/*; wider globs need the operator's LLMIDE_EXT_ALLOWED_SOURCES_CEILING to cover them. Install, update and catalog search use operator list + the user's additions. Migrations 0056, 0057.
//   v96 — re-attach to a running chat turn (additive; per user, memory only). GET /agent/v2/turns → { turns:[{ sessionId, startedAt, mode }] } (the caller's running turns, oldest first; another user's are never listed); GET /agent/v2/turns/stream?sessionId=&after= → SSE replay of the running (or just-ended, 60 s) turn: every buffered event after the `after`-th (a count, default 0), then live events, `id: <seq>` on each frame, ends when the turn ends; a first `replay_info` { gap, dropped, ended } event when the bounded ring (2000 events / 4 MB per turn, 64 turns, 4 readers per turn) dropped events the reader asked for | 400 VALIDATION_FAILED | 404 NO_TURN (also another user's session) | 429 TOO_MANY_READERS. Nothing is ever written to disk. POST /agent/v2/stream accepts `detach: true` (default false): the turn then keeps running when its own stream drops (a webview reload) and is stopped only by POST /agent/v2/cancel; without it a dropped stream stops the turn as before. Both GETs ride the 'kbWrite' rate bucket.
//   v97 — chat history paging (additive): GET /kb/chat/sessions/:id?beforeSeq=&limit= — with `beforeSeq` (integer >= 1, else 400 VALIDATION_FAILED) the page is the newest `limit` (default 200, max 2000) messages whose seq is below it, so older history pages without re-reading the newest; absent, the newest page exactly as before. Every session answer gains `hasMore` (true when older messages remain below the page).
//   v98 — note index full-text search and more note kinds (additive; no migration: note_index.kind is free text). GET /kb/index/search?q=&limit=&projectId= → { results:[{ noteKey, title, snippet, date, kind, projectId }] } (kind 'note' FTS rows of the caller only, best match first; limit 1-50, default 20; q 1-200 characters, a query with no 2+ character word answers an empty list; snippet is plain text of about 200 characters around the first matched word, secrets redacted again, control, bidi and zero-width characters removed; projectId omitted = every project) | 400 VALIDATION_FAILED. POST /kb/index/notes now accepts `kind` in meeting|note|email|slack|document|repo|plan|other (default meeting; anything else 400). Rides the 'kbWrite' rate bucket.
//   v99 — Claude-compatible (Anthropic Messages) endpoints, additive and without a new dependency. The built-in provider catalog gains the entry `anthropic-compatible` (kind 'anthropic-compatible', custom base URL, key required, private network only with the same opt-in and operator gate as the OpenAI-style custom endpoint); it is connected through the existing POST /kb/providers/catalog/connect { catalogId:'anthropic-compatible', baseURL, slug, name, apiKey, allowPrivate? } and removed through /disconnect, and is NOT part of the GET /kb/providers/catalog list (that shape is unchanged). Its connection id is `ac-<slug>`, provider `custom:ac-<slug>`: a chat on it runs on the Agent engine (the Claude Agent SDK pointed at the URL through ANTHROPIC_BASE_URL), never the OpenAI-form adapter, and the base URL is re-checked (https, no credentials, address class, operator gate) on every dispatch (`blocked` otherwise). /test and /models list `<base>/v1/models` with x-api-key through the pinned fetch. GET /kb/providers/custom → { providers:[{ id, provider, name, baseURL, kind:'anthropic-compatible', allowPrivate, enabled, hasKey, source:'connection'|'synced' }] } (the caller's own; 'synced' = the Mac's custom providers that have an Anthropic door, read-only; never a key). Rides the 'kbWrite' rate bucket.
//   v100 — command bus job API (additive; LLMIDE_BUS=off answers every /bus route 503 BUS_DISABLED and never starts the runner; spec docs/spec/command-bus.md, contract schema/bus). POST /bus/commands { v?:1, kind, args, idem, ttlMs? } → 202 { command, deduped:false } | 200 { command, deduped:true } (same idem, same kind and args) | 400 VALIDATION_FAILED|UNSUPPORTED_VERSION|UNKNOWN_KIND|INVALID_ARGS (details.errors) | 403 TIER_DENIED | 404 NOT_FOUND (unregistered project) | 409 IDEM_CONFLICT | 413 PAYLOAD_TOO_LARGE | 429 QUOTA_EXCEEDED | 501 KIND_NOT_AVAILABLE | 503 BUS_DISABLED; GET /bus/commands?state=&limit= → { items }; GET /bus/commands/:id → { command } (with result when succeeded); GET /bus/commands/:id/events?after=N → SSE of BusEvent, `id: <seq>`, seq per command from 1 gap-free from the durable job_events log, ends after the one terminal event or after 10 min (re-attach with after) | 400 | 404 | 429 TOO_MANY_READERS; POST /bus/commands/:id/cancel → { command } | 409 ALREADY_FINISHED; POST /bus/commands/:id/approve { nonce, confirm? } and /deny → { command } (desktop class only: 403 TIER_DENIED | 403 APPROVAL_NONCE_INVALID | 400 CONFIRM_MISMATCH | 409 NOT_PENDING|EXPIRED); GET /bus/approvals → { items } (desktop class only; carries the per-command nonce); GET /bus/kinds → { v, client, registryVersion, limits, kinds } (the registry as the caller sees it); PUT /bus/kinds/:kind { enabled } → { kind, enabled } (desktop class only). Client class: advisory header x-llmide-client capped at `extension` unless x-llmide-host-nonce equals LLMIDE_CORE_NONCE. All routes ride the 'kbWrite' rate bucket. Migration 0058 (bus_commands, job_events, bus_kind_flags).
//   v101 — host-approved Bypass (additive; only when the core was started by the Tauri host, i.e. env LLMIDE_HOST_APPROVAL_KEY is set; with it unset nothing changes): POST /agent/v2/stream with permissionMode "bypass" must carry a valid single-use 60 s x-llmide-host-approval token (core/host-approval.mjs, desktop/PACKAGING.md) or answers 403 { error: { code: 'HOST_APPROVAL_REQUIRED' } } before any turn; phone, extension and remote origins are capped at Ask regardless of token; an approved turn is audited approvedBy: host. No new route.
//   v102 — security review fixes, additive on the wire. (1) Command bus host proof is a separate secret derived from LLMIDE_HOST_APPROVAL_KEY (header x-llmide-host-nonce; the /health nonce no longer proves anything). (2) Bypass: format v2 approval token bound to the chat (x-llmide-host-approval: v2.<expiry>.<nonce>.<mac>, purpose bypass:<chatId>) plus x-llmide-client: desktop-ui and the host proof; v1 only with LLMIDE_HOST_APPROVAL_COMPAT=1. (3) GET /bus/kinds: kinds[].engines lists only selectable engines, new engineStatus [{ id, available, reason? }]; a codex or gemini review is refused 501 ENGINE_NOT_SANDBOXED. (4) bus result reads are scoped by client class (docs/spec/command-bus.md). Spec: docs/spec/command-bus.md, docs/spec/api-server.md section 7g.
//   v103 — Google connectors, additive (docs/spec/google-connectors.md, contract schema/http/google.schema.json): ten routes under /kb/google/* (start, status, accounts, disconnect, options, calendars, drive/folders, gmail/fetch, gmail/seen, sync). Google sign-in is a connector credential only: bring-your-own OAuth client, PKCE with a loopback listener owned by the core, read-only scopes, refresh tokens only in the vault (key pattern google.acct.<id>.*), every Google request through the pinned fetch with a host allowlist. Migration 0059 (google_accounts, connector_sync_state). Starting a connect revokes the legacy mail.google.com token of /auth/google/* if one exists. No existing route or field changed.
//   v104 — iCal feed connector, additive (docs/spec/calendar-ical.md, contract schema/http/calendar-ical.schema.json): five routes under /kb/calendar-ical/* (POST+GET sources, DELETE sources/:id, POST sync, POST options). Read-only Google Calendar via the "Secret address in iCal format" (no OAuth, no Google Cloud project): the URL is a bearer secret, stored only in the vault (key ical.src.<id>.url, not settable through /auth/me/secrets), never returned, logged or audited. Fetch through the pinned fetch, https:443, host allowlist calendar.google.com (+ operator LLMIDE_ICAL_HOSTS), same-host redirects only (2 hops), 5 MiB streamed cap, 20 s deadline, conditional GET. Safe in-repo ICS parser with bounded RRULE expansion. Migration 0060 (ical_sources; connector_sync_state accepts connector 'ical'). No existing route or field changed.
//   v105 — issues paging and fields (additive; no new route). GET /kb/issues pages in SQL: `offset` (default 0; negative, NaN or empty is 0) with `limit` (default 20, capped at 100), ordered updatedAt descending then id; the answer gains `total` (matches after the provider, repo and state filters), `hasMore` and `nextOffset` (null when there is no further page). Each issue gains `milestone` ({ title, dueOn } or null) and `assignees` (logins, [] when none), and `url` now carries the stored issue URL (it was always empty). An absent offset is the first page, as before, in the new order. The GitHub import (POST /kb/connect-github-issues) pages up to 20 pages of 100 per run, stops at 2 000 rows or 60 s and answers `truncated` and `pages` in addition to the existing fields. Spec docs/spec/api-server.md section 7j.
//   v106 — additive (no new route). (1) Issue schedule overlay: GitLab repo keys may nest groups (group/sub/project, 2 to 20 segments, 255 characters; GitHub stays owner/name). (2) PUT /kb/docs/templates/:folder and /kb/docs/commands/:folder accept createOnly: true, which answers 409 TEMPLATE_EXISTS or COMMAND_EXISTS for an existing folder (any case, or an oversize template) and writes nothing; creation is an exclusive mkdir. (3) GitHub import (POST /kb/connect-github-issues): a run that stopped early (cap, budget or secondary limit) upserts and deletes nothing; a secondary limit (429, or 403 with Retry-After) stops the run and answers retryAfter (seconds, or null). (4) GET /kb/agent-sdk answers busy {chatTurns, loopRuns, total} (counts only). Spec docs/spec/api-server.md section 7k.
//   v107 — Host API v1 desktop pairing, additive (contract schema/http/host-api.schema.json, schema/host-api/v1/README.md): POST /host-api/pin → { pin (6 digits), expiresAt (ms), port (the v1 listener's bound port) } (one-use, 10 minutes, one live PIN per user; 503 HOST_API_UNAVAILABLE while the listener is not up), GET /host-api/devices → { devices:[{ deviceId, name, pairedAt, lastSeenAt }] } (never a token), DELETE /host-api/devices/:id → { revoked } (also drops the device's live sessions; another user's id answers revoked:false). Every route needs the JWT and the bus host proof (x-llmide-host-nonce) or answers 403 HOST_PROOF_REQUIRED, then 404 HOST_API_DISABLED unless LLMIDE_HOST_API_DEV=1 (never in production). All three ride the 'kbWrite' rate bucket.
//   v108 — Host API v1 pinned TLS, additive: POST /host-api/pin also returns fingerprint (string "sha256:<base64url SHA-256 of the certificate SPKI>" when the v1 listener runs TLS, LLMIDE_HOST_API_TLS=1; null for the plaintext dev listener). The /host-api/* routes are enabled whenever a v1 listener mode is on (TLS or dev), else 404 HOST_API_DISABLED.
//   v128 — per-project chat history for Host API clients (contract schema/http/agent.schema.json,
//          schema/host-api/v1; migration 0074), additive: GET /kb/chat/sessions accepts an optional
//          `projectId` and answers only that project's chats (omitted = every chat, unchanged; an
//          invalid id is 400 VALIDATION_FAILED). Host API `chat.sessions` / `chat.history` accept the
//          same optional `projectId`; `chat.new` / `chat.send` / `chat.snapshot` / `chat.history.clear`
//          already carried it and now use a per-(user, project) phone chat (`host_api_project_chat`,
//          project_id '' = the legacy/global chat). A history request whose session belongs to another
//          project is refused (`denied`, the frame's 403 class, message starts PROJECT_MISMATCH). On a
//          hub (`LLMIDE_HUB=1`) every project-scoped Host API command must name a project
//          (PROJECT_REQUIRED). Sessions written before 0074 stay project_id NULL and remain the
//          legacy/global chat.
//   v127 — chat retry repair, additive (U#F5; contract schema/http/agent.schema.json):
//          DELETE /kb/chat/sessions/:id/messages/:seq drops exactly ONE interrupted assistant reply from
//          the caller's chat (the partial a retried turn replaces). Ownership is the session's own
//          (user_id + id); a complete reply is refused 409 MESSAGE_NOT_INTERRUPTED and a repeat DELETE is
//          a 200 { deleted: false, status: 'already_gone' }, so the call is idempotent. A missing/foreign
//          session answers 404 NOT_FOUND; a non-integer seq answers 400 VALIDATION_FAILED. The row is hard
//          deleted (see kb/chat-sessions.mjs `deleteChatMessage` for why no tombstone fits this store).
//   v126 — Team Hub H1.3, per-project roles (ADR 0022; contract schema/http/projects.schema.json;
//          migration 0070 projects + project_members + usage_ledger.project_id), additive:
//          GET /projects → { projects:[{ id, name, role, maxMode, usdCapMonth, permissions }] } (the caller's
//          effective role; an unassigned team member is a viewer, a global owner/admin overrides);
//          GET /projects/:id/members → { project:{ id, name }, members:[{ userId, email, displayName, status,
//          role, maxMode, usdCapMonth, updatedAt }] } and POST /projects/:id/members { email, role?, maxMode?,
//          usdCapMonth? } (add an existing team member) and PATCH /projects/:id/members/:userId { role?,
//          maxMode?, usdCapMonth? } and DELETE /projects/:id/members/:userId → { removed } — project admin
//          (or a global team admin/owner), audited, written through to team.yaml. GET /auth/me gains
//          `projects` with the same rows. POST /kb/projects/register also creates/updates the canonical
//          registry row (a new project's creator becomes its owner) and accepts an optional `name`.
//          A project-scoped route (`?project=`/`?projectId=` or /projects/:id) and a chat turn that names a
//          project use the project role, run mode and cap; a project row never lifts a team viewer (H1.2).
//   v125 — additive, no new route (REQ-014): a disabled account is refused on its next request with
//          401 { error: { code: 'ACCOUNT_DISABLED' } } even while its access token is still valid (auth.mjs),
//          and a turn that waits 30 s for a free in-flight slot answers 429 { error: { code: 'BUSY' } } before
//          the engine starts (LLMIDE_MAX_TURNS, routes/agent-v2.mjs). In hub mode (LLMIDE_HUB=1) the
//          /host-api/pin|devices|push HTTP routes accept the member's JWT + `member` team role instead of the
//          desktop bus host proof (403 ROLE_DENIED for a viewer); outside hub mode nothing changes.
//   v124 — Team Hub H1.2 (plan 2026-11-08), additive: GET /auth/me member.permissions (the action
//          classes the caller may use). Every route now has an action class; an authenticated request
//          no rule declares answers 404 NOT_FOUND. Refusals stay 403 ROLE_DENIED / 429 USD_CAP.
//   v123 — Team Hub H1 (ADR 0021), additive (contract schema/http/team.schema.json; migration 0068 members + invites):
//          GET /admin/members → { members: [{ userId, email, displayName, status, teamRole owner|admin|member|viewer, maxMode none|read_only|execute, usdCapMonth, updatedAt }] };
//          PATCH /admin/members/:userId { teamRole?, maxMode?, usdCapMonth? } → { member } (409 LAST_OWNER, 403 SELF_GRANT / ROLE_DENIED, 400 VALIDATION_FAILED);
//          POST /admin/invites { email?, teamRole? admin|member|viewer, maxMode?, usdCapMonth?, ttlHours? 1-168 } → { id, token, expiresAt } (the token is shown once);
//          GET /admin/invites → { invites } (never a token); DELETE /admin/invites/:id → { revoked }.
//          All five need the JWT and the admin team role (403 ROLE_DENIED); writes ride 'kbWrite'. Every grant, mint and
//          revocation is audited without a token or content. GET /auth/me gains `member: { teamRole, maxMode, usdCapMonth }`
//          (null for the legacy row); POST /auth/register accepts `invite` (a valid invite registers while registration is
//          closed, with the invite's grants; an invalid one answers 403 REGISTRATION_CLOSED) and LLMIDE_HUB=1 closes
//          registration and starts a no-invite member read-only with a 20 USD/month cap. A turn above the member's
//          `max_mode` is refused 403 { error: { code: 'ROLE_DENIED' } } / clamped to a read-only mode, a member past its
//          monthly `usd_cap_month` is refused 429 { error: { code: 'USD_CAP' } }, and Host API pairing filters served
//          capabilities for a viewer / max_mode none member to host + read + push. DELETE /admin/users/:id answers
//          403 ROLE_DENIED for an owner target an admin may not touch and 409 LAST_OWNER for the last owner;
//          POST /auth/me/delete answers 409 LAST_OWNER for the sole owner. Migration 0069 usage_ledger.cost_usd.
//   v122 — Self-Heal fix runs (plan B), additive, debug desktop builds only (same switch, guard and 404 feature_disabled as v121; contract schema/http/self-heal.schema.json): POST /kb/self-heal/runs { repoRoot (absolute, exactly a root on the user's repo allow-list), max? (1-20, default 5) } → { runId (uuid) | null, incidentIds, batch (.self-heal/BATCH.md text) | null } (picks the most frequent new, non-environmental incidents → fixing; environmental ones met → ignored; 409 RUN_ACTIVE { details: { runId } } while the user's one run is open, 4 h lease; 409 REPO_NOT_ALLOWED); POST /kb/self-heal/runs/:id/outcome { batch?, verifyPassed?, hasChanges?, agentDown?, aborted?, proposal? { mainRepo, worktreePath, branch = self-heal/<id>, baseCommit } } → { proposed } (only verdicts under the last ## Results count; fixed + verify passed + a diff → proposed; environmental → ignored; agent down / aborted → new; else attempts + 1, needsHuman at 3; ends the run; 409 RUN_NOT_ACTIVE); POST /kb/self-heal/runs/:id/resolve { result: applied | discarded } → { updated } (proposed → fixed | ignored, proposal cleared). While a run is open POST /kb/self-heal/incidents skips log and server reports (the run's own). No migration.
//   v121 — Self-Heal incidents (plan A), additive, debug desktop builds only (LLMIDE_SELF_HEAL=1, which the Tauri host passes only in a debug build; never with NODE_ENV=production; contract schema/http/self-heal.schema.json): GET /kb/self-heal/incidents → { incidents: Incident[] } (most recently seen first; Incident = { id (16 hex signature), source ui|log|crash|server, category, message, stack, environmental, firstSeen, lastSeen, count, attempts, status new|fixing|proposed|ignored|needsHuman|fixed, note, proposal }); POST /kb/self-heal/incidents { incidents: [{ source, category, message, stack? }] (1-50) } → { recorded, skipped } (redacted, deduped by signature, 200 per user; an unusable report is skipped); POST /kb/self-heal/incidents/:id/ignore → { ignored }; DELETE /kb/self-heal/incidents → { deleted } (keeps fixing and proposed). JWT + bus host proof (403 HOST_PROOF_REQUIRED first); without the switch every path answers 404 { error: 'feature_disabled', feature: 'self_heal' } and /health does not advertise them; 'kbWrite' bucket. Migration 0067 self_heal_incidents.
//   v120 — push notifications sent by the desktop, additive (contract schema/http/host-api.schema.json, schema/host-api/v1/README.md `push`): POST /host-api/push/send { kind (one of the notifier's 11 webview kinds), key? (opaque de-dup key, [A-Za-z0-9_.:-]{1,64}), count? (1-999) } → { sent } (fans out to the user's paired devices with a push target and the `push` grant; de-dup per key, one per user and kind per 10 s, 30 per device per hour); GET /host-api/push/status → { served, apns: { configured, keyId, teamId }, devices: [{ deviceId, name, kind, lastResult, lastAt }] } (never an endpoint, token or key); PUT /host-api/push/apns { key (.p8 PEM, EC P-256), keyId, teamId (10 × [A-Z0-9]) } → { configured, keyId, teamId } (400 VALIDATION_FAILED "Invalid <field>"); DELETE /host-api/push/apns → { configured: false, keyId: null, teamId: null }. Same guards as the other /host-api routes: JWT + bus host proof (403 HOST_PROOF_REQUIRED first), then 404 HOST_API_DISABLED without a v1 listener; 'kbWrite' bucket. Pushes go out only when LLMIDE_HOST_API_PUSH=1. Migration 0066 host_api_push.
//   v119 — additive, ended-chat continuation (bench-gated, only with LLMIDE_V2_CONTINUE_SUMMARY=on; off changes nothing): POST /agent/v2/stream accepts continueMode: 'replay' (the turn gets the chat's full history instead of a summary) and may emit notice { kind: 'chat_continued', level: 'info', data: { reason: fresh | no_session | idle, coveredTurns, keptTurns, cached } } right after mode_set when an ended chat continues from a summary. The summary call is metered as /agent/v2/stream:continuation under the turn's request id. Migration 0065 chat_continuations. Spec docs/spec/session-router.md section 6a.
//   v118 — additive: POST /auth/me/extensions/toggle takes commit (40 hex). Enabling is bound to it: a commit other than the item's pinnedCommit answers 409 COMMIT_CHANGED { details.pinnedCommit } and changes nothing; an item that declares executable kinds needs it (400 INVALID_COMMIT without it); disabling ignores it. Spec docs/spec/extensions-catalog.md §9. GET /auth/me/extensions/active answers turns { claude, providers } (whether Claude turns and provider-adapter turns follow the catalog switches).
//   v117 — additive: GET /kb/live/:id/capture → { sessionId, title, startedAt, durationSec, language, lines, hash, rows: [{ time (UTC HH:MM:SS), speaker, text }] } for a finalized, unacked capture (404 NOT_FOUND while live, once acked, or unknown). Read by the desktop archivist, which writes and verifies the note before POST /kb/live/:id/ack.
//   v116 — hosted issue writes (gantt_issues group), now advertised and guarded: POST /kb/issues/create { provider, repo, title, body?, idem } -> { ok, id, url, state, deduped }; POST /kb/issues/comment { provider, repo, number, body } and POST /kb/issues/close { provider, repo, number } -> { ok, id, url, state }. JWT + bus host proof (403 HOST_PROOF_REQUIRED first); only an issue or repo already on the caller's board whose stored URL is on github.com / gitlab.com (403 REPO_NOT_ALLOWED; a PR or MR is 400 NOT_AN_ISSUE); vault token only, fixed hosts api.github.com and gitlab.com; provider is required; title 1-255, body at most 20 000 characters (400 VALIDATION_FAILED details.field, never cut short); create dedupes on idem for 10 minutes (409 IDEM_CONFLICT for other content); provider 401 -> 403 TOKEN_UNAUTHORIZED, 403/404 -> 403 TOKEN_FORBIDDEN, 400/422 -> 400 PROVIDER_REJECTED, else 502 PROVIDER_ERROR / PROVIDER_UNREACHABLE (the old GITHUB_/GITLAB_WRITE_FAILED codes are gone). A close also marks the board row closed. 'dispatch' rate bucket; audit rows issues.<op> carry no title or body. Spec docs/spec/api-server.md section 7l.
//   v115 — Box sync store (SP6), additive: POST /kb/sync/box/start { clientId, clientSecret, folder? } -> { authorizeUrl }; POST /kb/sync/box/poll -> { phase, code }; GET /kb/sync/box/callback (public HTML, Box's redirect). Status store for box = { folder, account (masked) }. Saving another storage kind than the configured one unlinks every device and clears the old kind's login. Start/poll: JWT + bus host proof; 'kbWrite' bucket.
//   v114 — own-server sync (SP5), additive: POST /kb/sync/sftp { host, port?, username?, hostFingerprint, webHost? } -> status; for storeKind 'sftp' status.store = { host, port, username, hostFingerprint, webHost, publicKey } (the desktop's ed25519 public line; the private key never leaves the vault). New 502 code SYNC_HOST_KEY_CHANGED (sync turns off); 409 SYNC_BUSY from either setup route. Saving another storage kind than the configured one unlinks every device. JWT + bus host proof; 'kbWrite' bucket.
//   v113 — sync device enrollment and registry, additive: POST /kb/sync/devices/enroll { tier } -> { qr, expiresAt, tier }; POST /kb/sync/devices/enroll/poll|confirm|cancel; DELETE /kb/sync/devices/:id; POST /kb/sync/rotate. Status gains rotationPending and devices[].folderHint. JWT + bus host proof; 'kbWrite' bucket.
//   v112 — encrypted sync, additive: GET /kb/sync/status, POST /kb/sync/mega { email, password, folder? }, POST /kb/sync/test, POST /kb/sync/enabled { enabled }, POST /kb/sync/publish. JWT + bus host proof (403 HOST_PROOF_REQUIRED first). Never returns the MEGA password or full email, a private key, root key or folder capability. Status, mega and enabled ride 'kbWrite'; test and publish ride 'dispatch'.
//   v109 — Host API v1 pairing QR, additive (no new route): POST /host-api/pin also returns addresses (string[]): in TLS mode this computer's IPv4s best first (Tailscale 100.64.0.0/10, then LAN, then container or VM bridges; never loopback, link-local or IPv6), so the desktop Settings card can show the llmide://pair QR; always [] for the dev listener.
//   v110 — additive: POST /kb/repos/check-token { provider } verifies the vault's github.token / gitlab.token
//          against the provider's /user endpoint and answers { ok, login, name, scopes? }; no token is returned.
//   v111 — command bus desktop schedules, additive (spec docs/spec/command-bus.md section 9, migration 0063): GET /bus/schedules → { items: BusSchedule[] } (desktop-ui and ios-native; else 403 TIER_DENIED); POST /bus/schedules { kind: 'sources.update', args, intervalHours 1-168, standing?, standingDays? 1-90 } → 201 { schedule } (desktop-ui only; 400 INVALID_ARGS, 429 QUOTA_EXCEEDED at 10); DELETE /bus/schedules/:id → { deleted: true } | 404 (desktop-ui only; revokes its standing approval). POST /bus/commands/:id/approve takes an optional scheduleId: with the nonce it approves a desktop-enqueued run on that schedule's live standing approval (same kind and args, idem sched:<id>:, T1, at most one per half interval), else 403 STANDING_APPROVAL_INVALID { reason }. No server timer.
const isSyncRoute = (url) => { const p = String(url || '').split('?')[0]; return p === '/kb/sync' || p.startsWith('/kb/sync/'); };
const isSelfHealRoute = (url) => { const p = String(url || '').split('?')[0]; return p === '/kb/self-heal' || p.startsWith('/kb/self-heal/'); };

//   v129 — hub pairing, additive (schema/http/host-api.schema.json; Host API v1 unchanged): in hub mode
//          POST /host-api/pin returns port 443, `url` (wss://<hub>/host-api/v1), the front certificate's leaf
//          SPKI `fingerprint`, and the hub hostname in `addresses`; a missing pin file/URL is 503
//          HUB_PIN_UNAVAILABLE. Outside hub mode the answer is unchanged.
//   v130 — plan-task assignment, additive (migration 0075; contract schema/http/planning.schema.json and
//          schema/http/projects.schema.json): POST /kb/plan-task/assign { taskId, userId? } assigns a task
//          (omitted/null userId = me) and POST /kb/plan-task/unassign { taskId } clears it. The assignee
//          must be an effective member (role >= member) of the task's project (`plans.meta.projectId`);
//          assigning another account needs project admin/owner, while a member may claim an unassigned
//          task for themselves or release their own. Cross-project and non-member ids answer 403
//          NOT_PROJECT_MEMBER, and a plan with no project answers 400 PROJECT_REQUIRED. GET
//          /kb/plan-task/assignments lists the caller's assignments across projects (only projects they
//          still belong to). GET /projects/:id/plan-tasks lists a project's plan tasks with assignees
//          (project member). Assign/reassign/unassign are audited (`plan.task.assign` /
//          `plan.task.unassign`) and recorded in plan_task_assignment_log; assigning someone else also
//          writes one in-app `task_assigned` activity row. Plan responses gain `projectId` and each
//          task's `assignee`; `owner` stays planner-authored text.
//   v131 — Software Factory Phase A, additive: POST /kb/loop/agent-run accepts `writeScope: ".factory"`
//          (Edit/Write only under <repoRoot>/.factory/; any other value is 400 invalid_write_scope).
//          New POST /kb/loop/ship { worktree, branch, provider: github|gitlab, repo, base, title, body? }
//          (feature auto_tasks, desktop host proof, class external.write) commits a Factory worktree
//          (<project>/system/loop-worktrees/<run id>, branch factory/<run id>) without .factory/, refuses a
//          secret-looking diff (422 secret_detected), pushes, and opens a draft PR/MR or reuses the open
//          one → { url, commit, reused }. Errors: 400 invalid_worktree, 409 push_rejected, 502 provider_error,
//          502 push_unreachable (git could not reach the provider to push; nothing pushed, no provider call).
//   v132 — factory PR/MR status, additive (feature auto_tasks; contract schema/http/live-loop-misc.schema.json):
//          POST /kb/loop/ship-status { requests: [{ url, since? }] } (at most 20, else 400 VALIDATION_FAILED) →
//          { results: [ShipStatus | { url, error: 'provider_error' | 'unauthorized' | 'unsupported_url' }] }, one per
//          request, in order. ShipStatus = { url, state: open|merged|closed, ci: none|pending|success|failed,
//          ciSummary, comments: [{ author, body, at }] } (newer than `since`, the newest 20, bodies cut at 4,000
//          characters). github.com PRs and gitlab.com MRs only; the vault github.token / gitlab.token is used and never
//          returned. Rides the 'dispatch' bucket.
//   v143 — project registration is always on, additive: POST /kb/projects/register (routes/project-register.mjs) is
//          no longer in the doc_gen group, so with LLMIDE_FEATURES excluding doc_gen it answers 200 (or its usual
//          4xx) instead of 404 feature_disabled, and /health ENDPOINTS lists it. The /kb/docs/* routes still answer
//          feature_disabled with doc_gen off. Request and response shapes are unchanged.
//   v146 — additive (no new route). POST /kb/loop/ship-status comments gain `bot` (true for an integration: GitHub
//          user.type Bot or a [bot] login, GitLab author.bot), so the Factory restarts a run only for a person's comment.
//   v145 — additive (no new route). POST /kb/connect-github-issues takes an optional `provider` (github, the default,
//          or gitlab): gitlab imports a gitlab.com project's issues (nested groups, the vault gitlab.token) through
//          the same paging, caps and replace-on-exhaust rules, and answers GITLAB_INDEX_FAILED on an error. GET
//          /kb/issues gains `dueDate` (GitLab's own YYYY-MM-DD due date, else null) on every issue.
//   v135 — Factory Ship verifies the reviewed diff, additive (contract schema/http/live-loop-misc.schema.json):
//          POST /kb/loop/ship requires `patchId` (64 lowercase hex; the host's loop_worktree_diff.patchId).
//          After staging without .factory/, commitAndPush recomputes the sha256 of the staged --binary patch
//          against the run's base commit with the host's exact git arguments (schema/factory/staged-patch.json
//          pins them on both sides) and refuses 409 diff_changed, resetting the index, when it differs from the
//          reviewed id. A commit's id is recorded so a re-ship of that commit (after push_rejected) is accepted.
//   v134 — Factory write confinement, additive (contract schema/http/live-loop-misc.schema.json):
//          POST /kb/loop/agent-run accepts `denyWrite: ".factory"` (Edit/Write anywhere inside repoRoot except
//          under .factory/; any other value is 400 invalid_deny_write). Factory Implement and every repair send
//          it, so only Intake, Plan and Review can write the reports the gates read (R-036 A2). Plan also joins
//          the existing writeScope.
//   v133 — desktop-claimed Factory commands (feature auto_tasks; contract schema/http/bus.schema.json):
//          the command bus gains a `runner: "desktop"` kind (`issues.implement`, now available and engineless).
//          The core creates the job on the T2 desktop approval and never runs it; the desktop host claims it with
//          a single-claimer lease renewed by heartbeat: GET /bus/claimable (approved, unheld, this user, with the
//          project folder), POST /bus/commands/:id/claim { claimToken? } → { command, claimToken, leaseExpiresAt }
//          (409 LEASE_HELD while a live lease holds it; the token is returned once), POST /bus/commands/:id/events
//          { claimToken, type: "progress", payload } (progress only, 4 KiB cap, also the heartbeat) and
//          POST /bus/commands/:id/finish { claimToken, state, result?, errorCode? } (one terminal event; a replay
//          is idempotent, a wrong token is 409 LEASE_LOST). All four need the desktop class AND the bus host proof
//          (403 HOST_PROOF_REQUIRED). An expired lease becomes `interrupted` in the minute sweep. `ship` never
//          ships: a passed run answers { readyToShip: true, shipped: false } and a desktop click is still the only Ship.
//   v147 — additive (no new route). POST /kb/loop/agent-run accepts `role` ("loop" | "autoTasks"; else 400
//          invalid_role): a step that sends neither model nor provider runs on that Settings → Model routing role's
//          tier (default loop; an unset role takes standard) when the Claude engine can run it, else the SDK default.
//          GET /kb/routing-tiers featureStatus always carries loop and autoTasks, with the `tier` they run on.
//   v148 — additive: POST /kb/repos/clone-grant { provider } (JWT, external.read) answers { grant: 64 hex | null }, a
//          single-use 60 s grant for the user's saved github/gitlab token. POST /internal/clone-credential { grant } (no JWT,
//          POST only) redeems it to { token } when the loopback peer sends x-llmide-redeem-key equal to <data dir>/clone-redeem.key.
//          That key exists only on an SSH server core (LLMIDE_SSH_SERVER=1, not a hub, loopback bind); otherwise 404. The SSH
//          server helper is its only caller. Refusals are 403 { error: 'clone_credential_refused' }. Not in /health ENDPOINTS.
//   v149 — removed (no caller in the repo's clients): POST /kb/ingest-code-graph, POST /kb/ingest-scip, the
//          /kb/agent/persona(s) family except GET|PUT /kb/agent/persona, GET /kb/agent/feedback/by-task,
//          GET /kb/agent/generation-library, POST /kb/agent/ask and GET|DELETE /kb/agent/ask/history, the /kb/review/get|reject|delete
//          routes, GET|POST /kb/plans, POST /kb/plan/delete, POST|PATCH /kb/plan-task/update, GET /kb/outcomes/stats|task/:id,
//          POST /kb/outcomes/retry-failed, GET /kb/index/status, POST /kb/index/reconcile, GET /kb/system/status,
//          GET /kb/export-all, GET /kb/meeting/:id, GET /kb/entity/:id, POST|DELETE /kb/delete, POST /kb/connect-tickets-json,
//          POST /kb/usage/record, POST /kb/custom-providers, POST /kb/providers/turn, POST /code-assist/decision and
//          POST /agent-sdk/spike. Each now answers the generic unknown-route 404. POST /code-assist still answers 410.
//          The code_graph_3d feature key remains (desktop toggle) but owns no route.
//   v150 — Loop self-improvement, additive: POST /kb/loop/improve/signal { projectRoot, loopId, stageKey?, kind, runId?, payload }
//          → { id, duplicate }, POST /kb/loop/improve/state { projectRoot, loops: [{ loopId, templateKey, stageKeys }],
//          reviewInputFor? } → { loops, offers, reviewInput? }, POST /kb/loop/improve/proposals { projectRoot, loopId,
//          expectedCursor, cursor, proposals } → { ids } (409 REVIEW_RACE) and POST /kb/loop/improve/decide { projectRoot,
//          action: accept|reject|revert|adopt|dismiss, id, scope?, loopId? } → { improvement }. An unregistered folder is
//          404 PROJECT_UNKNOWN. POST /kb/loop/agent-run accepts `readOnly: true` (no Edit/Write; anything else non-null is
//          400 invalid_read_only, and readOnly with writeScope is 400). Feature auto_tasks.
//   v151 — Self-Heal attempt history, additive: an incident carries `history` ([{ at, text }], at most 4, migration 0079),
//          and POST /kb/self-heal/runs/:id/outcome accepts `verifyOutput` (a failed make regression's output; its
//          redacted tail is kept). The next run's BATCH.md lists earlier attempts so the agent takes another approach.
//   v152 — Self-improvement inbox, additive: GET /kb/agent/self-improvement/inbox → { repo, moved, sources } and POST
//          /kb/agent/self-improvement/inbox { repo, source, kind: memory|note, key, action: adopt|dismiss }. A folder
//          copied in from another project is moved to system/self-improvement/inbox/ before anything reads it.
//   v153 — Loop changes keep their text in the project's log, additive: POST /kb/loop/improve/decide accepts
//          `logged: true` (the decision is in system/self-improvement/changes.jsonl: the row keeps no text and
//          state/offers read it from that file) and, on adopt, `newId` (the adopted row's uuid, chosen by the client).
//   v154 — Review fixes, additive: POST /kb/agent/self-improvement/claim { workspaceRoot } → { moved } (the desktop
//          records its own writes to the folder and claims a new one); a logged Loop row whose log line is missing is
//          listed with change null + recordMissing instead of hidden; logged:true wipes DB text only when the line exists.
//   v155 — Memory checked against the code, additive: GET /kb/agent/project-memory returns `stale` (the facts whose
//          cited files are all gone); such a fact is ranked last and labelled where the model reads memory.
//   v156 — Extension health check, additive: POST /auth/me/extensions/check { kind, id, force? } → { status, checkedAt,
//          problems[{ code, message, fix, detail? }], tools? } tests one installed extension (no model) and names one fix per problem.
//   v157 — POST /kb/loop/ship accepts a second branch shape, additive: `loop/<loop slug>` (one branch, one worktree and one
//          draft MR per Loop; the slug is the worktree folder name) beside `factory/<run id>`. Also additive: ship takes an optional
//          `mergedMr` (the loop's previous MR URL; the core asks the provider itself whether it merged from this branch and, only
//          then, retries a rejected first push with --force-with-lease pinned to that MR's head), and a new POST /kb/loop/sync-base
//          { worktree, branch, provider, repo, base } → { base, commit } fetches origin/<base> with the user's git credentials. A re-ship of a loop's branch
//          pushes a new fast-forward commit and updates the open draft MR (`reused: true`); a closed MR gets a new draft.
//   v158 — POST /kb/self-heal/runs accepts `auto: true`, additive: the desktop's daily automatic run. Its triage passes
//          over `uncaught` incidents (text that can come from outside the app) and leaves them new for a manual run.
//   v159 — PATCH /admin/members/:userId and POST /admin/invites accept `unlimited: true`; a `usdCapMonth` of 0 (= no cap)
//          without it answers 400 VALIDATION_FAILED, so an unlimited grant is always an explicit request.
//   v160 — Model routing gains an agent role `plan` (Plan steps of Loop/Factory): POST /kb/loop/agent-run accepts `role: "plan"`,
//          PUT/GET tier-routing carry `features.plan`, and `featureStatus.plan` is always reported (unset → standard).
//   v161 — POST /kb/loop/ship pushes with the saved provider token and answers 409 `push_auth_failed` when the provider
//          did not accept it (a protected-branch or hook decline stays `push_rejected`).
//          A push that fails at the network (DNS, connect, timeout, TLS, a dropped transport, a 5xx) answers 502
//          `push_unreachable`; a 4xx answer or any remote text stays `push_rejected`.
//   v162 — POST /chat (410 since v89) and POST /code-assist (410 since v92) are deleted outright: both now 404 like any unknown route.
//          The 410 ENDPOINT_REMOVED stubs promised "one release" and lasted seventy. No shipped client calls either path.
//   v163 — POST /auth/reset-request never returns the reset token: a known email answers the same 200 `{ ok, message }` as an unknown
//          or disabled one (the `{ ok, token, expiresAt }` development shape is gone). The token goes only to the `password_reset_token` log line.
//   v164 — POST /kb/loop/agent-run accepts `writeScope: "llm-doc"`, additive alongside `".factory"`: the plan/index-only
//          stages of the Refactor, Test, Plan and Docs loops (Refactor Plan, Refactor/Test Setup, Plan Director,
//          Structure Index, Doc Index, Doc Writer) may write only under llm-doc/, the same confinement Factory's
//          Intake/Plan/Review already had.
//   v165 — agent/v2 stream, additive: a `thinking` event { type, text } carries the model's summarized thinking. The engine
//          asks for `thinking: { type: "adaptive", display: "summarized" }` only on models the SDK lists as adaptive-thinking
//          (their default mode already); display changes visibility only, so no extra tokens. Gateway turns send no thinking config.
//   v166 — POST /kb/agent/project-memory { repo, workspaceRoot?, fact, replace? } → 200 { facts }: a fact added by hand
//          (memory viewer, chat /remember) or `replace`d by identity; 3-500 chars, one line, secret-looking refused (400).
//   v167 — self-improvement inbox, additive: each source lists `regressions` [{ file, title, verify }], and the POST takes
//          kind `regression` (key = file name): adopt moves the check into regressions/ (never over one), dismiss deletes it.
//   v168 — POST /kb/repos/check-token, additive: the answer may carry `kind` (github: classic | fine-grained), `scopes`
//          (only when the provider states them) and `expiresAt` (ISO or null). Fine-grained GitHub tokens have no scope list.
//   v169 — POST /kb/loop/lint-commit, additive: commits the Factory baseline's lint auto-fix as its own `style:` commit in the
//          run's branch (desktop host only, the same worktree proof as sync-base). Nothing is pushed.
//   v170 — POST /auth/me/secrets, additive: the request may carry `gitlabBaseUrl` (self-hosted GitLab for the glab sign-in) and the answer may carry
//          `cliLogin` { provider, status, message } when saving or clearing a GitHub/GitLab token also signs gh/glab in or out. status is
//          signed_in | signed_out | already_signed_in | shared_server | not_installed | failed; a remote or hub core answers shared_server.
//   v171 — POST /kb/loop/agent-run, additive: the request may carry `outputSchema` (a JSON object schema, type object, at most 16384 bytes)
//          and the 200 then carries `structured` (the SDK's validated structured output, or null). Without it the answer is unchanged.
//   v172 — LLM progress (Loop C, P5), additive: GET /kb/llm-updates → { updates }; POST /kb/llm-updates/scan → { created, errors }
//          (the live model list and the SDK's latest release, recorded per user); POST /kb/llm-updates/:id/decide { decision: accept|dismiss, tier? }
//          → { update, next? } (an accepted model update points `tier` at it; an accepted SDK update answers next: 'POST /kb/agent-sdk/update').
//   v173 — LLM progress (P5), additive: POST /kb/llm-updates/:id/evaluate → 202 { id, status: 'evaluating' } (the golden small set
//          on the standard model and the candidate, in the background; the row ends proposed or failed with its numbers).
//   v174 — Self-Heal, additive: POST /kb/self-heal/runs/:id/outcome may carry `results` [{ id, verdict, reason }] (at most 20; the agent's
//          structured verdicts). When present they decide the outcome and the BATCH.md lines are not read; absent, the batch is read as before.
//          POST /kb/loop/agent-run is unchanged (the desktop sends outputSchema, as v171 allows).
//   v175 — local owner sign-in, additive (/auth/* paths, not in ENDPOINTS by convention): POST /auth/host-session (no body; header
//          x-llmide-host-nonce = bus host proof, or x-llmide-redeem-key on an SSH server core) → the /auth/login session body for the
//          owner (created on a fresh install); 404 on a hub, non-loopback bind or peer; 401 AUTH_REQUIRED bad proof; 409 NO_OWNER.
//          POST /auth/pair-code (JWT, owner) → { code: 'XXXX-XXXX', expiresAt } (10 min, single use); POST /auth/pair { code } →
//          session body | 401 PAIR_CODE_INVALID | 429.
//   v176 — Model routing gains the role `meeting` (the Repo Status Meeting task), additive: POST/GET /kb/routing-tiers carry
//          `features.meeting` (a tier name; an older server drops it as unknown_feature). The meeting runs on that tier's model
//          only (no fallback); unset = the built-in default; a keyless OpenAI/Google CLI tier never serves it
//          (featureStatus reason cli_untrusted_input). No route is added.
//   v177 — additive (feature code_graph_3d): POST /kb/ingest-code-graph { root, force? } loads <project>/system/graph/graph-code.json
//          (the desktop's code-mode graph) into the code index; the core reads the file, the client names only an allow-listed
//          project or code/<child>. → 200 { ok, status: 'ingested'|'fresh', repo, … } | 403 PATH_NOT_APPROVED | 404 GRAPH_NOT_FOUND
//          | 409 GRAPH_NOT_FOR_REPO | 413 GRAPH_TOO_LARGE | 422 GRAPH_INVALID. find-code / code-relations refresh the same way.
//   v178 — additive: POST /agent/v2 accepts `planIntake: true` on an assist_plan turn (the desktop Controller's talk): the
//          server injects the controller-intake skill and the turn ends in a fenced `goal` brief, never a plan. An older
//          server ignores the field and runs a plain Assist Plan turn. No route is added.
//   v179 — additive: POST /agent/v2 accepts `maxTurnUsd` (a number above zero): the turn's USD ceiling, the lower of it and
//          the user's budget. Any other value is ignored. An older server ignores the field and runs the user's budget only.
//   v180 — Model routing gains an agent role `review` (Factory Review and Loop step reviews): POST /kb/loop/agent-run
//          accepts `role: "review"`, tier-routing carries `features.review`, and `featureStatus.review` is always
//          reported (unset → standard). An older server answers 400 invalid_role and the app resends without the role.
//   v181 — In-step checks for Loop agents: POST /kb/loop/agent-run accepts `checkChannel` (16-64 of [A-Za-z0-9_-]); the
//          step then has the `run-checks` tool, whose asks the app takes over the new POST /kb/loop/checks/next (held up
//          to 20 s; 404 CHECK_CHANNEL_UNKNOWN once the run ended) and answers over POST /kb/loop/checks/result (404
//          CHECK_UNKNOWN for an ended ask). The app runs only the loop's own approved Verify steps; the core relays text.
//          A second run on a channel in use is 409 CHECK_CHANNEL_IN_USE. An older server ignores checkChannel.
//   v182 — PUT /auth/me/workspace-trust with trusted:true needs the host's `x-llmide-host-approval` token for that exact
//          path when the desktop spawned the core (403 HOST_APPROVAL_REQUIRED otherwise). Other cores and untrust are unchanged.
//   v183 — additive (no new route). POST /kb/project/install-skills answers 404 { error: { code: 'PYTHON_MISSING', message } } when the kit's installer cannot run because python3 is not installed where the core runs (it was a 500 INSTALL_FAILED with the shell's text). The Settings client words it; nothing else changes.
//   v184 — additive: POST /kb/loop/agent-run accepts `provider: "custom:cat-<id>"` (a provider-catalog connection). The Loop or Factory step runs through the multi-provider adapter (llm_agent/adapter/loop-turn.mjs) on that connection, metered under it. An older server answers 400 PROVIDER_NOT_AGENT_CAPABLE for it. No route is added.
//   v185 — additive: GET /auth/me/cli-status?provider=gitlab|github[&gitlabBaseUrl=] answers { tool, host, installed, signedIn,
//          canInstall, installHint, available } for glab/gh where the core runs; POST /auth/me/cli-setup { provider,
//          gitlabBaseUrl? } (class install; 403 CLI_SETUP_UNAVAILABLE on a shared core) runs `brew install <tool>` on a Mac
//          when it is missing, then signs it in with the saved vault token (stdin only) and answers { status, install,
//          cliLogin }. An older server answers 404 and the Settings button stays hidden.
//   v186 — additive: GET /auth/me/workspace-trust items carry `missing` (the folder no longer exists); PUT with
//          trusted:false on a deleted folder removes its stored record and answers 200 { item: { …, missing, removed:
//          true } } (was 404 NOT_FOUND, so the row could never be cleared). Trusting a missing folder is still 404.
//   v187 — additive: each Google product's options carry `enabled` (boolean, default true) in GET /kb/google/accounts and
//          POST /kb/google/options (accepted and echoed; only an explicit false turns it off). While off, /kb/google/gmail/fetch
//          and /kb/google/sync (and the scheduled sources.update run, which skips it) answer 409 GOOGLE_PRODUCT_DISABLED.
//          Indexed notes are kept. No route is added.
//   v188 — additive: GET /auth/me/llm-sources also answers `missingRequired` (ids of the Central Skills the app needs that
//          are nowhere on the core's computer). The desktop checks it on open. No route is added.
//   v189 — additive: each POST /kb/loop/ship-status ShipStatus gains `mergeable: 'yes' | 'no' | 'unknown'`, read from the
//          PR/MR the status already fetches (no extra request); a closed or merged PR/MR, one the provider has not
//          computed yet, or a GitLab MR that only needs a rebase is 'unknown', never 'no'. No route is added.
//   v190 — POST /kb/loop/close-superseded { url, supersededBy } → { closed, reason? }, additive (feature auto_tasks, desktop
//          host proof, class external.write, push switch applies): comments on and closes an open PR/MR the Factory redid on
//          the current base because it conflicted. Only when both are open requests of one repository; nothing closes
//          without its replacement.
//   v191 — POST /kb/loop/merge { url, sha, projectId? }: the Controller's merge of a github.com PR or gitlab.com MR whose
//          repository is on the Issues board, at the head commit `sha` a person approved. Desktop only (host proof); 200
//          { merged: true }, or 400 VALIDATION_FAILED / NOT_OPEN / DRAFT, 403 REPO_NOT_ALLOWED, 409 HEAD_CHANGED /
//          NOT_MERGEABLE, 502. { url, preview: true } reads the MR and merges nothing: 200 { open, draft, head, title, source,
//          target } (the facts the approval shows). Part of the auto_tasks feature.
const SERVER_API_VERSION = 191;
// Every endpoint this server can serve. ENDPOINTS (below) is what /health
// advertises: this list minus the paths of features LLMIDE_FEATURES disabled.
const ALL_ENDPOINTS = [
  '/generate-notes',
  '/generate-docx',
  '/generate-doc',
  '/kb/docs/templates',
  '/kb/docs/templates/:folder',
  '/kb/docs/commands',
  '/kb/docs/commands/:folder',
  '/kb/docs/seed',
  '/kb/projects/register',
  '/projects',
  '/projects/:id/members',
  '/projects/:id/members/:userId',
  '/projects/:id/plan-tasks',
  '/agent/v2/stream',
  '/agent/v2/decision',
  '/agent/v2/session',
  '/agent/v2/cancel',
  '/agent/v2/turns',
  '/agent/v2/turns/stream',
  '/agent/v2/session/route',
  '/agent/v2/session/route/history',
  '/kb/loop/agent-run',
  '/kb/tasks',
  '/kb/tasks/:id/run',
  '/kb/loop/ship',
  '/kb/loop/close-superseded',
  '/kb/loop/merge',
  '/kb/loop/ship-status',
  '/kb/loop/sync-base',
  '/kb/loop/lint-commit',
  '/kb/loop/checks/next',
  '/kb/loop/checks/result',
  '/kb/loop/improve/signal',
  '/kb/loop/improve/state',
  '/kb/loop/improve/proposals',
  '/kb/loop/improve/decide',
  '/kb/complete',
  '/generate-questions',
  '/extract-entities',
  '/kb/ingest',
  '/kb/search',
  '/kb/issues',
  '/kb/issues/detail',
  '/kb/issues/create',
  '/kb/issues/comment',
  '/kb/issues/close',
  '/kb/issues/update',
  '/kb/project/:id/export',
  '/kb/project/install-skills',
  '/kb/stats',
  '/kb/connect-git',
  '/kb/ingest-code-graph',
  '/kb/connect-github-issues',
  '/kb/repos/check-token',
  '/kb/repos/clone-grant',
  '/kb/connect-qa',
  '/kb/email/test',
  '/kb/email/fetch',
  '/kb/email/seen',
  '/kb/email/classify',
  '/kb/slack/test',
  '/kb/slack/fetch',
  '/kb/slack/seen',
  '/kb/slack/conversations',
  '/kb/box/test',
  '/kb/connect-box',
  '/kb/mcp-connector/test',
  '/kb/mcp-connector/fetch',
  '/kb/mcp-connector/seen',
  '/kb/mcp-connector/classify',
  '/kb/google/start',
  '/kb/google/status',
  '/kb/google/accounts',
  '/kb/google/disconnect',
  '/kb/google/options',
  '/kb/google/calendars',
  '/kb/google/drive/folders',
  '/kb/google/gmail/fetch',
  '/kb/google/gmail/seen',
  '/kb/google/sync',
  '/kb/calendar-ical/sources',
  '/kb/calendar-ical/sources/:id',
  '/kb/calendar-ical/sync',
  '/kb/calendar-ical/options',
  '/kb/activity',
  '/kb/activity/seen',
  '/kb/usage/limits',
  '/kb/usage/summary',
  '/kb/usage/resolve',
  '/kb/usage/ratelimits',
  '/kb/usage/turn-composition',
  '/kb/storage',
  '/kb/agent-history/settings',
  '/kb/agent-history/clear',
  '/kb/agent-history/compact',
  '/kb/generate-plan',
  '/kb/analyze-risks',
  '/kb/summarize',
  '/kb/conflict-questions',
  '/kb/providers/verify',
  '/kb/providers/models',
  '/kb/providers/catalog',
  '/kb/providers/catalog/connect',
  '/kb/providers/catalog/disconnect',
  '/kb/providers/catalog/test',
  '/kb/providers/catalog/models',
  '/kb/providers/custom',
  '/kb/providers/settings',
  '/kb/agent-sdk',
  '/kb/agent-sdk/update',
  '/kb/llm-updates',
  '/kb/llm-updates/scan',
  '/kb/llm-updates/:id/decide',
  '/kb/llm-updates/:id/evaluate',
  '/kb/routing-tiers',
  '/kb/code-sync',
  '/kb/plan/:id',
  '/kb/plan/save',
  '/kb/plan-task/assign',
  '/kb/plan-task/unassign',
  '/kb/plan-task/assignments',
  '/kb/dispatch',
  '/kb/generate-code',
  '/kb/issue-schedule',
  '/kb/review/submit',
  '/kb/review/list',
  '/kb/review/approve',
  '/kb/notify/slack',
  '/kb/outcomes/refresh',
  '/kb/live/sessions',
  '/kb/live/:id',
  '/kb/live/:id/append',
  '/kb/live/:id/finalize',
  '/kb/live/:id/stream',
  '/kb/agent/dispatch',
  '/kb/agent/stop',
  '/kb/agent/runs',
  '/kb/agent/feedback',
  '/kb/agent/feedback/stats',
  '/kb/agent/persona',
  '/kb/agent/catalog',
  '/kb/agent/commands',
  '/kb/agent/skill-library',
  '/kb/agent/project-memory',
  '/kb/agent/self-improvement/inbox',
  '/kb/agent/self-improvement/claim',
  '/kb/agent/session-memory',
  '/kb/agent/tool-approvals',
  '/kb/chat/sessions',
  '/kb/chat/sessions/:id',
  '/kb/chat/sessions/:id/messages',
  '/kb/chat/sessions/:id/messages/:seq',
  '/kb/chat/sessions/:id/archive/begin',
  '/kb/chat/sessions/:id/archive/commit',
  '/kb/live/unacked',
  '/kb/live/:id/ack',
  '/kb/live/:id/status',
  '/kb/live/:id/capture',
  '/kb/agent/working-state',
  '/agent/v2/sessions/purge',
  '/kb/session-purges',
  '/kb/archive-receipts',
  '/kb/index/notes',
  '/kb/index/notes/:key',
  '/kb/index/scan',
  '/kb/index/search',
  '/kb/os/state',
  '/kb/os/stream',
  '/bus/commands',
  '/bus/commands/:id',
  '/bus/commands/:id/events',
  '/bus/commands/:id/cancel',
  '/bus/commands/:id/approve',
  '/bus/commands/:id/deny',
  '/bus/commands/:id/claim',
  '/bus/commands/:id/finish',
  '/bus/approvals',
  '/bus/claimable',
  '/bus/kinds',
  '/bus/kinds/:kind',
  '/bus/schedules',
  '/bus/schedules/:id',
  '/host-api/pin',
  '/host-api/devices',
  '/host-api/devices/:id',
  '/host-api/push/send',
  '/host-api/push/status',
  '/host-api/push/apns',
  '/kb/sync/status',
  '/kb/sync/mega',
  '/kb/sync/sftp',
  '/kb/sync/box/poll',
  '/kb/sync/box/start',
  '/kb/sync/test',
  '/kb/sync/enabled',
  '/kb/sync/password-changed',
  '/kb/sync/publish',
  '/kb/sync/devices/enroll',
  '/kb/sync/devices/enroll/poll',
  '/kb/sync/devices/enroll/confirm',
  '/kb/sync/devices/enroll/cancel',
  '/kb/sync/devices/:id',
  '/kb/sync/rotate',
  '/kb/self-heal/incidents',
  '/kb/self-heal/incidents/:id/ignore',
  '/kb/self-heal/runs',
  '/kb/self-heal/runs/:id/outcome',
  '/kb/self-heal/runs/:id/resolve',
  '/admin/members',
  '/admin/members/:userId',
  '/admin/invites',
  '/admin/invites/:id',
];
// Self-Heal paths are advertised only while config.selfHeal is on (debug desktop builds).
const ENDPOINTS = enabledEndpoints(ALL_ENDPOINTS, config.features).filter((e) => config.selfHeal || !isSelfHealRoute(e));
// The command bus executor (routes/bus/executor.mjs), created and started after listen; null while LLMIDE_BUS=off.
let bus = null;
// Host API v1 listener (config.hostApiMode 'tls' or 'dev'); { gateway, listener, fingerprint } once started.
let hostApi = null;
// One Host API gateway for the LAN/dev listener (lazy: off the boot path).
let gatewayPromise = null;
function ensureHostApiGateway() {
  if (hostApi?.gateway) return Promise.resolve(hostApi.gateway);
  gatewayPromise ??= (async () => {
    const { createGateway } = await import('./routes/host-api/gateway.mjs');
    const { sessionTransport } = await import('./server/host-api-listener.mjs');
    const { hostname } = await import('node:os');
    const { sharedAuditSink } = await import('./routes/host-api/audit.mjs');
    const audit = sharedAuditSink();
    const { listenerAddresses } = await import('./routes/host-api/http-routes.mjs');
    const gateway = createGateway({ hostName: () => hostname(), log: (l) => logger.info(l), certificateFingerprint: () => hostApi?.fingerprint ?? null,
      addresses: () => listenerAddresses(hostApi),
      audit: (event, fields) => audit.record(event, fields), bus: () => bus, ...sessionTransport });
    hostApi ??= { gateway, listener: null, fingerprint: null };
    hostApi.gateway = gateway;
    return gateway;
  })();
  return gatewayPromise;
}
// Feature route-group handlers, filled at boot (see initFeatureRoutes below).
let featureHandlers = {};

// Map a route URL to a rate-limit profile (see server/rate-limit.mjs).
// Anything not listed has no limit applied.
function rateLimitProfile(url, method) {
  // Route handlers strip `?…` before matching, so the profile lookup must too —
  // otherwise `POST /kb/loop/agent-run?x=1` would dodge its bucket entirely.
  url = url.split('?')[0];
  // Expensive GET reads get a profile BEFORE the POST-only short-circuit.
  // (Strip any query string first.)
  if (method === 'GET') {
    const path = url.split('?')[0];
    // Same 'dispatch' bucket as /kb/slack/test|fetch — this route makes up
    // to 20 outbound Slack API calls per request, so it must be throttled
    // to avoid burning through Slack's per-method rate limit and causing
    // collateral SLACK_FETCH_FAILED errors on unrelated /kb/slack/fetch calls.
    if (path === '/kb/slack/conversations') return 'dispatch';
    // The Google pickers each make an outbound Google API call.
    if (path === '/kb/google/calendars' || path === '/kb/google/drive/folders') return 'dispatch';
    if (path === '/kb/sync/test' || path === '/kb/sync/publish') return 'dispatch';
    if (path.startsWith('/kb/sync/')) return 'kbWrite';
    if (path.startsWith('/kb/self-heal/')) return 'kbWrite';
    if (path === '/kb/calendar-ical/sources') return 'kbWrite';
    if (path === '/agent/v2/turns' || path === '/agent/v2/turns/stream' || path === '/kb/index/search' || path === '/kb/providers/custom') return 'kbWrite';
    if (path.startsWith('/bus/')) return 'kbWrite';
    if (path.startsWith('/host-api/')) return 'kbWrite';
    if (path.startsWith('/projects/')) return 'kbWrite';
    return null;
  }
  // Mutating PUT/DELETE writes need the same throttle as their POST siblings —
  // without this they'd fall through the POST-only short-circuit below and run
  // unlimited. (Strip any query string / path params first.)
  if (method === 'PUT' || method === 'DELETE' || method === 'PATCH') {
    const path = url.split('?')[0];
    if (path === '/kb/usage/limits')           return 'kbWrite';
    if (path === '/kb/agent-history/settings') return 'kbWrite';
    if (path === '/kb/providers/settings')     return 'kbWrite';
    if (path === '/agent/v2/session/route')    return 'kbWrite';
    if (path.startsWith('/bus/'))              return 'kbWrite';
    if (path.startsWith('/kb/issue-schedule')) return 'kbWrite';
    if (path.startsWith('/kb/docs/')) return 'kbWrite';
    if (path.startsWith('/kb/calendar-ical/')) return 'kbWrite';
    if (path.startsWith('/kb/index/notes/')) return 'kbWrite';
    if (path.startsWith('/kb/self-heal/')) return 'kbWrite';
    if (path.startsWith('/host-api/')) return 'kbWrite';
    if (path.startsWith('/projects/')) return 'kbWrite';
    return null;
  }
  if (method !== 'POST') return null;
  if (url === '/generate-notes')         return 'llmFast';
  if (url === '/kb/complete')            return 'llmFast';          // one plain model call, same cost class as /generate-notes
  if (url === '/generate-questions')     return 'llmFast';
  if (url === '/extract-entities')       return 'llmFast';
  if (url === '/generate-docx')          return 'llmFast';
  if (url === '/generate-doc')           return 'llmFast';          // LLM export twin of /generate-docx
  if (url === '/kb/docs/seed' || url === '/kb/projects/register') return 'kbWrite';
  if (url.startsWith('/projects')) return 'kbWrite';
  // Chat agent turns get their own bucket — see `agentTurn` in
  // server/rate-limit.mjs for why `llm`'s burst of 3 was too small.
  // The v2 engine's chat turn stream (multi-minute agent turns).
  if (url === '/agent/v2/stream')        return 'agentTurn';
  // The Loop's headless agent step — the same multi-minute agent-turn cost.
  if (url === '/kb/loop/agent-run')      return 'agentTurn';
  if (url === '/kb/tasks')              return null;            // the catalog is a cheap read
  if (/^\/kb\/tasks\/(sources\.update|plan\.status)\/run$/.test(url)) return null;   // deterministic, no model
  if (url.startsWith('/kb/tasks'))       return 'agentTurn';   // an agent task run may call a model
  if (url === '/kb/loop/close-superseded') return 'dispatch';  // two provider reads, one comment and one close
  if (url === '/kb/loop/ship')           return 'dispatch';   // one push + up to two outbound GitHub/GitLab calls
  if (url === '/kb/loop/merge')          return 'dispatch';   // reads one MR/PR and merges it: two outbound GitHub/GitLab calls
  if (url === '/kb/generate-plan')       return 'llm';
  if (url === '/kb/analyze-risks')       return 'llm';
  if (url === '/kb/generate-code')       return 'llm';
  if (url === '/kb/summarize')           return 'llm';            // runClaude, 3-min ceiling
  if (url === '/kb/email/classify')      return 'llm';            // classifyEmail, same cost class as summarize
  if (url === '/kb/conflict-questions')  return 'llm';            // runClaude
  if (url === '/kb/providers/verify')    return 'llmFast';        // tiny live probe / CLI check
  if (url === '/kb/providers/models')    return 'llmFast';        // provider model-list fetch
  // A scan asks the SDK for its model list (a CLI spawn on a cache miss) and the npm registry for the SDK release.
  if (url === '/kb/llm-updates/scan') return 'dispatch';
  // An evaluation runs the golden set twice through a model (a child process, minutes).
  if (/^\/kb\/llm-updates\/[^/]+\/evaluate$/.test(url)) return 'dispatch';
  if (url === '/kb/providers/catalog/test' || url === '/kb/providers/catalog/models') return 'llmFast';   // one free GET /models
  if (url === '/kb/providers/catalog/connect' || url === '/kb/providers/catalog/disconnect') return 'kbWrite';
  if (url === '/kb/dispatch')            return 'dispatch';
  if (url === '/kb/repos/check-token')   return 'dispatch';   // one /user call, plus one token-info call for GitLab; both share this limit
  if (url.startsWith('/kb/loop/improve/')) return 'kbWrite';   // local SQLite only; signals are small and frequent
  if (url === '/kb/loop/ship-status')    return 'dispatch';   // reads GitHub / GitLab PR or MR status
  if (url === '/kb/loop/sync-base')      return 'dispatch';   // one git fetch of the base branch
  if (url === '/kb/loop/lint-commit')    return 'dispatch';   // one local git commit of the lint auto-fix, in a Loop worktree
  if (url === '/kb/loop/checks/next' || url === '/kb/loop/checks/result') return 'kbWrite';   // in-memory relay; a 20 s long poll
  if (url === '/kb/issues/create' || url === '/kb/issues/comment' || url === '/kb/issues/close' || url === '/kb/issues/update') return 'dispatch';   // one outbound GitHub/GitLab write
  if (url.startsWith('/bus/'))           return 'kbWrite';        // command bus: enqueue, cancel, approve, deny
  if (url === '/host-api/pin')           return 'kbWrite';        // Host API pairing PIN mint
  if (url === '/kb/sync/test' || url === '/kb/sync/publish') return 'dispatch';
  if (url.startsWith('/kb/sync/'))       return 'kbWrite';
  if (url.startsWith('/kb/self-heal/'))  return 'kbWrite';
  // Team Hub admin writes (ADR 0021): a member grant or an invite mint is a small authenticated write.
  if (url.startsWith('/admin/members') || url.startsWith('/admin/invites')) return 'kbWrite';
  // Everything under /auth/me/extensions that reaches GitHub or the MCP registry (user-initiated POSTs).
  if (['install', 'catalog/refresh', 'updates/check', 'update/preview', 'update', 'repair'].some((p) => url === `/auth/me/extensions/${p}`)) return 'dispatch';
  if (url === '/kb/notify/slack')        return 'dispatch';
  if (url === '/kb/outcomes/refresh')    return 'outcomePoll';
  // /kb/connect-box triggers a full external Box crawl (up to ~2000 sequential
  // API calls), same externally-directed cost profile as /kb/box/test — so it
  // belongs on the slow dispatch bucket, NOT the cheap kbWrite bucket its
  // '/kb/connect-' siblings use. Must precede the generic startsWith rule below.
  if (url === '/kb/connect-box')         return 'dispatch';
  if (url.startsWith('/kb/connect-'))    return 'kbWrite';
  if (url.startsWith('/kb/review/'))     return 'kbWrite';
  if (url.startsWith('/kb/plan-task/'))  return 'kbWrite';
  if (url === '/kb/ingest')              return 'kbWrite';
  // Email routes open outbound IMAP connections + parse mail — expensive and
  // externally-directed, so throttle them like other external-API writes
  // (dispatch: ~1/10s burst 4) rather than the cheap kbWrite bucket.
  if (url === '/kb/email/test' || url === '/kb/email/fetch') return 'dispatch';
  // /kb/email/seen is a cheap LOCAL write (dedup ledger + high-water) — no
  // outbound IMAP — so it belongs on the kbWrite bucket, not dispatch.
  if (url === '/kb/email/seen') return 'kbWrite';
  // Slack routes mirror email: test/fetch hit the Slack API (dispatch bucket);
  // seen is a cheap local write (kbWrite bucket).
  if (url === '/kb/slack/test' || url === '/kb/slack/fetch') return 'dispatch';
  if (url === '/kb/slack/seen') return 'kbWrite';
  // Box test hits the Box API directly (token exchange + folder read), same
  // cost profile as slack/email test — dispatch bucket. (/kb/connect-box is
  // special-cased onto dispatch above, before the '/kb/connect-' rule.)
  if (url === '/kb/box/test') return 'dispatch';
  // MCP connector test + fetch open a real session to a remote MCP server
  // (discovery + token refresh + initialize + tools/call) — same
  // externally-directed cost profile as slack/box/email test, so the same
  // dispatch bucket. seen is a cheap LOCAL ledger write (kbWrite, exactly like
  // /kb/slack/seen), and classify is one Claude call (llm, exactly like
  // /kb/email/classify).
  if (url === '/kb/mcp-connector/test' || url === '/kb/mcp-connector/fetch') return 'dispatch';
  if (url === '/kb/mcp-connector/seen') return 'kbWrite';
  if (url === '/kb/mcp-connector/classify') return 'llm';
  // Google connectors: fetch and sync reach Google (dispatch bucket; the GET pickers are in the GET block above); start,
  // options, disconnect and the seen commit are local writes (kbWrite). status and accounts are cheap local reads, unthrottled.
  if (url === '/kb/google/gmail/fetch' || url === '/kb/google/sync') return 'dispatch';
  if (url === '/kb/google/start' || url === '/kb/google/options' || url === '/kb/google/disconnect' || url === '/kb/google/gmail/seen') return 'kbWrite';
  // iCal feeds: sync reaches the feed host (dispatch); add, options are local writes (kbWrite).
  if (url === '/kb/calendar-ical/sync') return 'dispatch';
  if (url === '/kb/calendar-ical/sources' || url === '/kb/calendar-ical/options') return 'kbWrite';
  if (url === '/kb/activity' || url === '/kb/activity/seen') return 'kbWrite';
  if (url === '/kb/agent-history/clear' || url === '/kb/agent-history/compact') return 'kbWrite';
  // Local filesystem symlink install of the skills kit into a project path.
  if (url === '/kb/project/install-skills') return 'kbWrite';
  // live-then-archive Phase 1 (plan section 4.1): cheap local writes, no model call.
  if (url === '/kb/index/notes' || url === '/kb/index/scan') return 'kbWrite';
  if (url === '/kb/session-purges' || url === '/agent/v2/sessions/purge' || url === '/kb/archive-receipts') return 'kbWrite';
  if (/^\/kb\/chat\/sessions\/[^/]+\/archive\/(begin|commit)$/.test(url)) return 'kbWrite';
  if (/^\/kb\/live\/[^/]+\/ack$/.test(url)) return 'kbWrite';
  return null;
}

// Only allow requests from Chrome extensions and localhost origins.
// This prevents random websites from calling the local server.
// We never echo "*" — if the origin isn't allowed, the ACAO header is
// simply omitted, which makes the browser block the response from the caller.
function setCORS(req, res) {
  const origin = req.headers.origin || '';
  // IPv6 loopback parity: the client-side `isSafeServerUrl()` accepts
  // `http://[::1]:<port>`; without the same here a user on an
  // IPv6-only loopback would see CORS-blocked requests with no
  // diagnostic.  Also accept https:// localhost variants for the
  // hypothetical TLS-fronted deployment.
  const isAllowed =
    extensionOriginAllowed(origin, config.pinnedExtensionIds) ||
    origin.startsWith('http://localhost:')   || origin.startsWith('https://localhost:')   ||
    origin.startsWith('http://127.0.0.1:')   || origin.startsWith('https://127.0.0.1:')   ||
    origin.startsWith('http://[::1]:')       || origin.startsWith('https://[::1]:')       ||
    config.extraCorsOrigins.includes(origin);

  if (isAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  // Advertise the mutating verbs too: several routes are PATCH/DELETE/PUT-only
  // (chat sessions, issue-schedule, usage/limits, personas). Without these, a
  // browser/extension-origin preflight rejects them. The origin allowlist above
  // is unchanged — this only permits methods for already-allowed origins.
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '600');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Request-ID, X-Llmide-Client, X-Llmide-Host-Nonce, X-Llmide-Host-Approval');
  res.setHeader('Access-Control-Expose-Headers', 'X-Request-ID');
  // Security headers — minimal but meaningful for an API server.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
}

const server = http.createServer(async (req, res) => {
  // First thing, before CORS and auth, for every method: a rebound DNS name (attacker.example -> 127.0.0.1)
  // is same-origin for the page, so CORS never sees it. The Host value is not echoed back.
  if (!isHostAllowed(req.headers.host, config)) {
    sendJSON(res, 403, { error: { code: 'HOST_NOT_ALLOWED', message: 'Host header is not allowed' } });
    return;
  }
  setCORS(req, res);

  // Per-request logger child — every line emitted by handlers downstream
  // carries the same request ID so a single user action can be traced
  // through agents, KB writes, and external API calls.
  // Strip CR/LF/NUL from the client-supplied header before echoing it
  // back.  An unvalidated echo of a value containing \r\n allows a
  // response-splitting / header-injection attack.
  const rawId = req.headers['x-request-id'];
  const requestId = (typeof rawId === 'string' && rawId.length > 0 && rawId.length <= 128)
    ? rawId.replace(/[\r\n\0]/g, '').trim() || newRequestId()
    : newRequestId();
  res.setHeader('X-Request-ID', requestId);
  const reqLog = logger.child({ requestId, method: req.method, url: urlForLog(req.url) });
  req.log = reqLog;

  const startedAt = Date.now();
  res.on('finish', () => {
    const durationMs = Date.now() - startedAt;
    const level = res.statusCode >= 500 ? 'error'
                : res.statusCode >= 400 ? 'warn'
                : 'info';
    reqLog[level]('http_request', {
      status: res.statusCode, durationMs, userId: req.user?.id || null,
    });
    recordHttpRequest({
      method: req.method,
      route: req.url || 'unknown',
      status: res.statusCode,
      durationMs,
    });
  });

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  // Authenticate — public paths (health, /auth/login etc.) are
  // exempted inside `authenticate`.  On success it attaches req.user.
  try {
    authenticate(req);
  } catch (err) {
    sendError(res, err, { logger: reqLog });
    return;
  }

  // Auth-route dispatcher — registration, login, refresh, /me/*.
  // Runs before rate limiting because the auth-routes module applies
  // its own per-IP profile to login/register.
  //
  // These two dispatchers run before the rate limiter, so the authority table
  // is applied here for them; the general hook below covers every other route.
  // SSH helper clone-credential redeem (route-authority 'public'): loopback + redeem key file + single-use grant, no JWT.
  if ((req.url || '').split('?')[0] === '/internal/clone-credential') {
    try { await handleCloneCredentialRedeem(req, res, { logger: reqLog }); } catch (err) { sendError(res, err, { logger: reqLog }); }
    return;
  }
  if ((isAuthRoute(req.url || '') || isExtensionRoute(req.url || ''))
      && enforceRouteAuthority(getDb({ logger }), req, res, { logger: reqLog })) return;
  if (isAuthRoute(req.url || '')) {
    try {
      await handleAuth(req, res, { db: getDb({ logger }), logger: reqLog, requestId });
    } catch (err) {
      sendError(res, err, { logger: reqLog });
    }
    return;
  }

  // Plugin / LLM-source / MCP-plugin routes (still under /auth/me/*): moved
  // out of auth-routes.mjs, dispatched at the same point — after authenticate,
  // before rate limiting — so ordering and rate-limit behaviour are unchanged.
  if (isExtensionRoute(req.url || '')) {
    try {
      await handleExtensionRoute(req, res, { db: getDb({ logger }), logger: reqLog, requestId });
    } catch (err) {
      sendError(res, err, { logger: reqLog });
    }
    return;
  }

  // A disabled feature's path answers 404 before the rate limiter: it does no work, so it must not spend a token or
  // turn into a 429 (the feature matrix calls these paths in a burst).
  const featureOffEarly = featureDisabledFor(req.url || '', config.features);
  if (featureOffEarly) {
    sendFeatureDisabled(res, featureOffEarly);
    return;
  }

  // Rate limit per-(profile, user).  Anonymous health probes don't
  // hit this branch because they have no profile.
  const profile = rateLimitProfile(req.url || '', req.method || 'GET');
  if (profile) {
    // R-034 #19: behind the hub proxy the socket is always 127.0.0.1; use the one trusted XFF hop.
    const scope = req.user?.id || clientIp(req) || 'anon';
    const r = tryConsume(profile, scope);
    if (!r.ok) {
      recordRateLimitDeny(profile);
      res.setHeader('Retry-After', String(r.retryAfterSec));
      sendError(res, errRateLimit(r.retryAfterSec), { logger: reqLog });
      return;
    }
    // The token is spent HERE, before routing, so a route that then refuses
    // the request without doing the budgeted work would otherwise still
    // charge for it. Handing the refund down on the request keeps this
    // middleware generic — it needs no knowledge of which routes refuse, and
    // a route needs no knowledge of profile names or scopes to give a token
    // back. Consumed by agent-v2's `sendTurnInProgress` (409).
    req.rateLimitRefund = r.refund;
  }

  // Team authority for EVERY route (plan H1.2): server/route-authority.mjs gives each method + path one
  // action class; an authenticated request that no rule declares is refused 404 and logged. Runs AFTER
  // the rate limiter so a refused caller still spends its token; a disabled feature keeps its own
  // 404 feature_disabled.
  if (!featureDisabledFor(req.url || '', config.features)
      && enforceRouteAuthority(getDb({ logger }), req, res, { logger: reqLog })) return;

  // Command bus (/bus/*): per user, after authenticate and the rate limiter. A kill switch (LLMIDE_BUS=off) answers 503.
  if (isBusRoute(req.url || '')) {
    await handleBusRoute(req, res, { bus });
    return;
  }

  // Project-scoped team roles (/projects, /projects/:id/members): always on; the route policy above
  // checks the project grant, and the handler re-checks it (ADR 0022).
  if (isProjectRoute(req.url || '')) {
    try {
      await handleProjectRoute(req, res, {
        db: getDb({ logger }),
        logger: reqLog,
        requestId,
        dir: config.dataDir ?? path.dirname(config.dbPath),
      });
    } catch (err) { sendError(res, err, { logger: reqLog }); }
    return;
  }

  // Team Hub admin (/admin/members, /admin/invites): always on, JWT + admin team role inside (ADR 0021).
  if (isTeamRoute(req.url || '')) {
    try {
      await handleTeamRoute(req, res, {
        logger: reqLog,
        requestId,
        // Same directory the boot applies team.yaml from: a PATCH writes it through (R-013#2).
        dir: config.dataDir ?? path.dirname(config.dbPath),
      });
    } catch (err) { sendError(res, err, { logger: reqLog }); }
    return;
  }

  // Encrypted sync settings (/kb/sync/*): JWT + bus host proof.
  if (isSyncRoute(req.url || '')) {
    try { const { handleSyncRoute } = await import('./routes/sync/http-routes.mjs'); await handleSyncRoute(req, res); } catch (err) { sendError(res, err, { logger: reqLog }); }
    return;
  }

  // Self-Heal incidents (/kb/self-heal/*): on by default in a debug desktop build, opt-in (LLMIDE_SELF_HEAL=1) in a
  // release one (config.selfHeal). Off: the feature-disabled 404 and the module is never loaded. On: JWT + bus host
  // proof inside the route.
  if (isSelfHealRoute(req.url || '')) {
    if (!config.selfHeal) { sendFeatureDisabled(res, 'self_heal'); return; }
    try { const { handleSelfHealRoute } = await import('./routes/self-heal.mjs'); await handleSelfHealRoute(req, res); } catch (err) { sendError(res, err, { logger: reqLog }); }
    return;
  }

  // Host API v1 pairing PIN and devices (/host-api/*): JWT + bus host proof; 404 HOST_API_DISABLED unless LLMIDE_HOST_API_TLS=1 or LLMIDE_HOST_API_DEV=1.
  if (isHostApiRoute(req.url || '')) {
    try {
      await handleHostApiRoute(req, res, { hostApi: () => hostApi, logger: reqLog });
    } catch (err) {
      sendError(res, err, { logger: reqLog });
    }
    return;
  }

  // Mount the Phase-2 KB router before the rest so /kb/* never falls
  // through to the legacy "no route" branch.  handleKB returns true once
  // it has written a response; false means the URL isn't a handled path.
  // /agent/v2/* (the Agent-SDK chat engine) rides the same dispatcher —
  // its route module is mounted inside handleKB next to the other
  // handle*Routes calls and shares that tenancy gate.
  if ((req.url || '').startsWith('/kb') || (req.url || '').startsWith('/agent/v2')) {
    const budgetMs = routeTimeoutMs(req.url || '', req.method || 'GET');
    const handled = budgetMs != null
      ? await withRouteTimeout(req, res, budgetMs, () => handleKB(req, res))
      : await handleKB(req, res);
    if (handled) return;
  }

  // Health check.  The client checks this on load and every 30s; it
  // doubles as an API-capability probe so the side panel can show an
  // informative error ("restart the server to pick up new endpoints")
  // instead of a raw 404 when a new feature ships.  In production we
  // also surface schema status, uptime, and a Claude-CLI presence
  // indicator so an operator can spot problems without grepping logs.
  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
    // /health is unauthenticated. Minimal liveness shape only — the
    // verbose detail (pid, env, schema, endpoint list) used to be
    // gated behind ?debug=1 but that was no gate at all: any caller
    // could just append the query. Operators who need verbose status
    // should authenticate and hit /metrics or /auth/me/audit.
    // Desktop host identity proof: a host that spawned this process passed a
    // per-launch random nonce (LLMIDE_CORE_NONCE) and checks it comes back
    // here, so a different process squatting the port cannot pass as this core.
    // Header only: the JSON body (and its schema) is unchanged.
    // This nonce is IDENTITY only. It is readable by any local process, so it is never a credential: the bus host
    // proof is a separate secret derived from LLMIDE_HOST_APPROVAL_KEY (core/host-approval.mjs busHostProof).
    if (CORE_NONCE) res.setHeader('x-llmide-nonce', CORE_NONCE);
    sendJSON(res, 200, await collectHealth());
    return;
  }

  // Cross-client deep link to the desktop app.  Used by the Chrome
  // extension's ↗ button: it opens this URL in a new tab; the server
  // returns a 302 with `Location: llmide://<tab>`.  Chrome's URL
  // bar then asks the OS to handle the custom scheme — the JS-driven
  // path from a chrome-extension:// origin is unreliable because MV3
  // strips user-gesture context on cross-tab navigation, but a real
  // server-side redirect is treated like any other navigation.
  //
  // We also serve a small HTML body alongside the redirect so a
  // browser that ignores the Location header (or the user clicks
  // back) still gets a manual button.  Public path — anyone on the
  // local machine can launch the desktop app via this URL.


  if (req.method === 'GET' && (req.url || '').startsWith('/launch-app')) {
    const u = new URL(req.url, 'http://127.0.0.1');
    const ALLOWED_TABS = new Set(['transcript', 'plan', 'review', 'history', 'settings']);
    const requestedTab = (u.searchParams.get('to') || 'transcript').toLowerCase();
    const tab = ALLOWED_TABS.has(requestedTab) ? requestedTab : 'transcript';
    const session = u.searchParams.get('session');
    let target = `llmide://${tab}`;
    if (session) target += `?session=${encodeURIComponent(session)}`;
    const targetHtml = target.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

    const body = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8" />
<meta http-equiv="refresh" content="0; url=${targetHtml}" />
<title>Opening LLM-IDE…</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family:-apple-system,BlinkMacSystemFont,sans-serif;
         display:flex; align-items:center; justify-content:center;
         min-height:100vh; margin:0; background:#f5f6f8; color:#1f2027; }
  @media (prefers-color-scheme: dark) {
    body { background:#0d0e12; color:#e8eaf2; }
    .card { background:#16181f; border-color:#25272f; }
    .muted { color:#8a8e98; }
  }
  .card { padding:24px 28px; border-radius:12px; max-width:420px;
          background:#fff; border:1px solid #e4e6ea;
          box-shadow:0 8px 28px rgba(0,0,0,.08); text-align:center; }
  h1 { margin:0 0 6px; font-size:18px; font-weight:600; }
  p { margin:0; font-size:13px; line-height:1.5; }
  .muted { color:#6b6f78; font-size:12px; margin-top:10px; }
  a.btn { display:inline-block; margin-top:14px; padding:8px 16px;
          background:#2f7f93; color:#fff; border-radius:6px;
          font-size:13px; text-decoration:none; font-weight:600; }
  a.btn:hover { filter:brightness(1.1); }
  .pulse { display:inline-block; width:10px; height:10px; border-radius:50%;
           background:#2f7f93; margin-right:6px; vertical-align:middle;
           animation:pulse 1.1s ease-out infinite; }
  @keyframes pulse {
    0% { transform:scale(.7); opacity:.6; }
    50% { transform:scale(1); opacity:1; }
    100% { transform:scale(.7); opacity:.6; }
  }
</style>
</head><body>
<div class="card">
  <h1><span class="pulse"></span>Opening LLM-IDE…</h1>
  <p>Handing off to the desktop app.</p>
  <p class="muted">If nothing happens, click the button below.</p>
  <a class="btn" href="${targetHtml}">Open LLM-IDE</a>
</div>
<script>
  // Belt-and-braces: in addition to the meta refresh, fire the URL
  // explicitly.  Window-level setTimeout(0) is treated as a real
  // navigation by Chrome when initiated from an http(s) origin.
  setTimeout(function () { try { location.href = ${JSON.stringify(target)}; } catch (e) {} }, 0);
  // Self-close the tab after the OS has had time to pick up the URL
  // and the user is back in their meeting / desktop app.
  setTimeout(function () { try { window.close(); } catch (e) {} }, 5000);
</script>
</body></html>`;

    res.writeHead(302, {
      'Location': target,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      // Don't cache — the redirect target depends on the query string
      // and we want every click to re-evaluate.
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return;
  }

  // Admin-only DB backup. Uses SQLite `VACUUM INTO` which produces a
  // self-consistent copy without locking the live DB (works on a hot
  // database). Defaults to <dbDir>/backups/data-<unix>.db; explicit
  // `?path=` lets ops aim it at a mounted volume. The endpoint is
  // synchronous — on a small DB (single-user) it returns in <1s; on
  // larger DBs the client may hit a timeout, but the backup completes
  // server-side regardless.
  if (req.method === 'POST' && (req.url === '/admin/backup' || req.url?.startsWith('/admin/backup?'))) {
    try { requireRole(getDb(), req, 'admin'); } catch (err) { sendError(res, err, { logger: reqLog }); return; }
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const defaultBackupDir = config.backupDir;
      const rawDir = u.searchParams.get('dir') || defaultBackupDir;
      // Resolve symlinks / ".." components and enforce containment:
      // the final target must sit inside the default backup directory so
      // an admin cannot aim the backup at an arbitrary path (e.g. /etc).
      const targetDir  = path.resolve(rawDir);
      const backupBase = path.resolve(defaultBackupDir);
      if (!targetDir.startsWith(backupBase + path.sep) && targetDir !== backupBase) {
        sendError(res, errValidation(`dir must be under the server backup directory (${backupBase})`), { logger: reqLog });
        return;
      }
      fs.mkdirSync(targetDir, { recursive: true });
      const stamp = Math.floor(Date.now() / 1000);
      const filename = `data-${stamp}.db`;
      const target = path.join(targetDir, filename);
      const made = await backupDatabasesInWorker(target);
      reqLog.info('db_backup_created', { path: made.path, bytes: made.bytes, agentPath: made.agentPath, agentBytes: made.agentBytes });
      const pruned = pruneBackups(targetDir, config.backupKeep, { allowed: config.backupPrune.prune, reason: config.backupPrune.reason });
      for (const file of pruned.deleted) reqLog.info('db_backup_pruned', { file });
      if (pruned.skipped) reqLog.warn('db_backup_prune_skipped', { reason: pruned.skipped });
      sendJSON(res, 200, { ok: true, path: made.path, bytes: made.bytes, agentPath: made.agentPath, agentBytes: made.agentBytes });
    } catch (err) {
      reqLog.error('db_backup_failed', { error: err.message });
      sendError(res, errInternal(`backup failed: ${err.message}`), { logger: reqLog });
    }
    return;
  }

  // Admin-only, EXPLICIT database maintenance: bounded FTS5 segment merging and
  // incremental vacuum (kb/maintenance.mjs). Never on a request path of its own,
  // never a full VACUUM; each statement is small and the pass yields between
  // them. `?pages=` and `?ms=` only lower the built-in caps.
  if (req.method === 'POST' && (req.url === '/admin/maintenance' || req.url?.startsWith('/admin/maintenance?'))) {
    try { requireRole(getDb(), req, 'admin'); } catch (err) { sendError(res, err, { logger: reqLog }); return; }
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const bounded = (key, def, min, max) => {
        const n = Number(u.searchParams.get(key));
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : def;
      };
      const report = await runMaintenance({
        maxPages: bounded('pages', 4000, 1, 50000),
        mergePages: bounded('mergePages', 500, 1, 5000),
        vacuumPages: bounded('vacuumPages', 500, 1, 5000),
        maxMs: bounded('ms', 5000, 1, 60000),
        // A chat/Loop/meeting run that is still in flight: finish this batch and
        // stop, like the agent-history compact guard.
        inFlight: () => agentRunsInFlight() > 0,
      });
      reqLog.info('db_maintenance', {
        ok: report.ok, ftsSegmentsBefore: report.fts.segmentsBefore, ftsSegmentsAfter: report.fts.segmentsAfter,
        ftsPages: report.fts.pagesMerged, vacuumPages: report.vacuum.pagesFreed, vacuumSkipped: report.vacuum.skipped,
        durationMs: report.durationMs,
      });
      sendJSON(res, 200, report);
    } catch (err) {
      reqLog.error('db_maintenance_failed', { error: err.message });
      sendError(res, errInternal(`maintenance failed: ${err.message}`), { logger: reqLog });
    }
    return;
  }

  // DELETE /admin/users/:userId — admin-only data-subject delete.
  //
  // Cascades through every user-scoped table (meetings, sources,
  // plans, tasks, outcomes, reviews, repos, secrets, feedback,
  // refresh tokens) and removes the users row. audit_log entries are
  // anonymised (user_id → NULL) rather than deleted so the operator
  // retains forensic context. Same cascade primitive as the user-
  // initiated /auth/me/delete, but here the actor is the admin.
  //
  // Safety rails:
  //   - Admin cannot delete themselves through this endpoint; use
  //     /auth/me/delete instead (which requires password confirmation).
  //   - The reserved 'legacy' user is refused — it's a system row
  //     used to attribute pre-multitenancy data and removing it would
  //     orphan every legacy row.
  //   - The whole operation runs in a single transaction so a
  //     mid-cascade failure leaves nothing partially deleted.
  if (req.method === 'DELETE' && req.url?.startsWith('/admin/users/')) {
    try { requireRole(getDb(), req, 'admin'); } catch (err) { sendError(res, err, { logger: reqLog }); return; }
    let targetId;
    try {
      targetId = decodeParam(req.url.slice('/admin/users/'.length).split('?')[0]);
      if (!/^[a-z0-9_-]{1,64}$/.test(targetId)) {
        sendError(res, errValidation('Invalid user id'), { logger: reqLog });
        return;
      }
      if (targetId === req.user.id) {
        sendError(res, errValidation('Admins cannot delete themselves via /admin/users — use /auth/me/delete'), { logger: reqLog });
        return;
      }
      if (targetId === 'legacy') {
        sendError(res, errValidation("The 'legacy' system user cannot be deleted"), { logger: reqLog });
        return;
      }
      const { deleteUserCascade, getDb: openDb } = await import('./kb/db.mjs');
      const { findUserById } = await import('./server/users.mjs');
      const { assertDeletable } = await import('./kb/members.mjs');
      const target = findUserById(getDb({ logger }), targetId);
      if (!target) {
        sendError(res, errNotFound(`User ${targetId} not found`), { logger: reqLog });
        return;
      }
      // Team authority: an admin cannot delete an owner, and nobody deletes the last owner (409 LAST_OWNER).
      assertDeletable(openDb({ logger }), req.user.id, targetId);
      const counts = deleteUserCascade(targetId);
      try { (await import('./llm_agent/extensions/install.mjs')).forgetUserExtensions(targetId); } catch { /* best effort */ }
      // Re-import the audit helper inline to keep server.mjs lean.
      const { recordAudit } = await import('./server/audit.mjs');
      try {
        recordAudit(getDb({ logger }), {
          userId: req.user.id,  // actor = admin
          requestId,
          ip: clientIp(req),
          userAgent: req.headers['user-agent'] || '',
          action: 'admin.user_deleted',
          resource: targetId,
          outcome: 'success',
          detail: { ...counts, targetEmail: target.email },
        });
      } catch { /* audit failure must not block the delete */ }
      sendJSON(res, 200, { ok: true, targetUserId: targetId, counts });
    } catch (err) {
      // A team-authority refusal (ROLE_DENIED 403 / LAST_OWNER 409) keeps its status and code.
      if (err instanceof AppError) { sendError(res, err, { logger: reqLog }); return; }
      reqLog.error('admin_user_delete_failed', { error: err.message, targetId });
      sendError(res, errInternal(`user delete failed: ${err.message}`), { logger: reqLog });
    }
    return;
  }

  // Prometheus scrape target.  Public so a scraper running in-cluster
  // Requires admin JWT — or lock down at the network layer (firewall to scraper subnet).
  if (req.method === 'GET' && req.url === '/metrics') {
    try { requireRole(getDb(), req, 'admin'); } catch (err) { sendError(res, err, { logger: reqLog }); return; }
    try {
      const admin = statsAdmin();
      setKbGauge('meeting',  admin.meetings);
      setKbGauge('entity',   admin.entities);
      setKbGauge('source',   admin.sources);
      setKbGauge('plan',     admin.plans);
      setKbGauge('task',     admin.tasks);
      setKbGauge('review',   admin.reviews);
      setKbGauge('outcome',  admin.outcomes);
      setKbGauge('user',     admin.users);
      setKbGauge('audit',    admin.audit);
    } catch { /* metrics path must never throw */ }
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
    res.end(renderPrometheus());
    return;
  }

  try {
    const featureOff = featureDisabledFor(req.url, config.features);
    if (featureOff) {
      sendFeatureDisabled(res, featureOff);
      return;
    }
    if (await handleAIRoutes(req, res)) return;
    if (await featureHandlers.doc_gen?.(req, res)) return;
    if (await handleExportRoutes(req, res)) return;

    sendError(res, new AppError('NOT_FOUND', `No route for ${req.method} ${req.url}`, {
      status: 404,
      details: buildNotFoundDetails(ENDPOINTS),
    }), { logger: reqLog });
  } catch (err) {
    if (err instanceof AppError) {
      sendError(res, err, { logger: reqLog });
    } else {
      // Unexpected — log full stack at error level, return generic
      // INTERNAL_ERROR to the client (no stack leak).
      reqLog.error('unhandled_exception', { error: err.message, stack: err.stack });
      sendError(res, errInternal('Internal error'), { logger: null });
    }
  }
});


const SERVER_STARTED_AT = Date.now();

// The health payload /health serves, built from the same probes. The System
// view (GET /kb/os/state) reads its `status` and `checks` from here too, so
// the two can never disagree.
async function collectHealth() {
  let migration = null;
  let dbOk = false;
  try { migration = migrationStatus(getDb({ logger })); dbOk = true; } catch { /* dbOk stays false */ }
  // Mirror the cached Claude-CLI probe result; the probe runs at
  // boot and once an hour after.  We don't run it inline because
  // execFile would add ~50ms to every health request.
  const claude = claudeProbeResult();
  // Cheap existsSync check, not a fresh clone/fetch — resolveCentralSkillsRepo()
  // is pure path resolution (see core/skills-repo.mjs).
  let skillsAvailable = false;
  try {
    const { resolveCentralSkillsRepo } = await import('./core/skills-repo.mjs');
    skillsAvailable = !!resolveCentralSkillsRepo();
  } catch { /* skillsAvailable stays false */ }
  return buildHealthPayload({
    dbOk,
    claude,
    migration,
    apiVersion: SERVER_API_VERSION,
    endpoints: ENDPOINTS,
    serverStartedAt: SERVER_STARTED_AT,
    skillsAvailable,
    features: config.features,
    hub: config.hub,
    busy: agentBusySummary(),
    storage: {
      location: config.dataLocation,
      migration: dataDirMigration.status,
      legacyDiverged: dataDirMigration.legacyDiverged === true,
      notes: dataDirMigration.healthNotes,
    },
  });
}

configureOsRoutes({ apiVersion: SERVER_API_VERSION, health: collectHealth });

// Claude-CLI presence probe.  Runs at boot and every hour; cached so
// /health is cheap.  We treat a missing CLI as "degraded" rather than
// "down" because read-only routes (history, search, audit) still work
// without it.
let _claudeProbe = { ok: false, error: 'not yet probed', checkedAt: 0 };
const CLAUDE_PROBE_INTERVAL_MS = 60 * 60_000;

function probeClaude() {
  return new Promise((resolve) => {
    // A child gets no vault/JWT secret in its environment (B4's promise; R-020 B#4).
    execFile('claude', ['--version'], { timeout: 5000, env: scrubbedChildEnv() }, (err) => {
      if (err) {
        _claudeProbe = {
          ok: false,
          error: err.code === 'ENOENT' ? 'CLI not installed' : `version probe failed: ${(err.message || '').slice(0, 80)}`,
          checkedAt: Date.now(),
        };
      } else {
        _claudeProbe = { ok: true, checkedAt: Date.now() };
      }
      resolve();
    });
  });
}

function claudeProbeResult() {
  // Re-probe lazily if the cache is stale; never blocks the request.
  if (Date.now() - _claudeProbe.checkedAt > CLAUDE_PROBE_INTERVAL_MS) {
    probeClaude().catch(() => { /* swallow */ });
  }
  return _claudeProbe;
}

// Process-fatal handlers: once we land here Node's invariants are
// broken — the safe move is to log a structured record and exit(1) so
// the supervisor (Mac BackendManager or `npm run server`) restarts us
// in a clean state.  Previously we swallowed these, which left the
// process running with half-torn-down state and held the port.
process.on('uncaughtException', (err) => {
  logger.error('uncaught_exception', { error: err.message, stack: err.stack });
  process.exit(1);
});
// Unhandled rejection: log and keep running.  An unhandledRejection is
// not the same kind of state corruption as uncaughtException — Node's
// invariants are still intact, only a Promise chain was dropped on the
// floor.  Exiting on every dangling rejection turned a single bad
// request (e.g. SSE write after socket close, fire-and-forget audit
// rejection) into a server-wide DoS.  Log loudly so we can fix the
// missing await, but don't take the supervisor down.
process.on('unhandledRejection', (reason) => {
  logger.error('unhandled_rejection', {
    reason: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
});

// Graceful shutdown — SIGTERM/SIGINT both stop accepting new requests,
// drain the in-flight ones, then close the DB cleanly.  10-second hard
// timeout protects against a stuck Claude CLI subprocess holding the
// process open forever.
let shuttingDown = false;
let syncScheduler = null; // routes/sync/scheduler.mjs, started after listen; its stop() logs the MEGA sessions out
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutdown_initiated', { signal });
  // Idle classifier children hold the user's login; never outlive the server.
  flushWarmCliPool('shutdown');
  if (authGcTimer)  { clearInterval(authGcTimer);  authGcTimer  = null; }
  if (backupTimer)  { clearInterval(backupTimer);  backupTimer  = null; }
  // A copy still running is killed; its staging file is removed and never becomes a "backup".
  killBackupWorkers();
  stopBackgroundOutcomePoller();
  const syncStopped = syncScheduler ? syncScheduler.stop().catch(() => {}) : Promise.resolve();
  if (hostApi) { try { hostApi.gateway.closeAll(); void hostApi.listener?.close(); } catch { /* best-effort */ } }
  // Command bus: end open event streams (server.close waits for them) and abort running jobs (their process groups).
  closeBusStreams();
  const busStopped = bus ? bus.stop().catch((err) => logger.warn('shutdown_bus_stop_failed', { error: err.message })) : Promise.resolve();
  // Stop per-meeting agent tick loops so they don't fire (or publish a
  // late question) while we drain in-flight requests.
  try { stopAllAgents(); } catch (err) { logger.warn('shutdown_stop_agents_failed', { error: err.message }); }
  // A running LLM-update evaluation runs in its own detached process group: stop it, or it keeps spending after the core is gone.
  try { stopEvaluationsForExit(); } catch (err) { logger.warn('shutdown_stop_evaluations_failed', { error: err.message }); }
  const hardTimeout = setTimeout(() => {
    logger.warn('shutdown_hard_timeout');
    process.exit(1);
  }, 10_000);
  hardTimeout.unref();
  server.close(async () => {
    await busStopped;
    await Promise.race([syncStopped, new Promise((r) => setTimeout(r, 2000))]);
    // Save rate-limit state before closing the DB so the next startup
    // inherits current bucket levels.
    try { saveBuckets(getDb({ logger })); } catch (err) { logger.warn('shutdown_save_buckets_failed', { error: err.message }); }
    closeDb({ logger });
    // agent.db: stop the tick, then flush the queue and checkpoint (closeAgentDb).
    stopAgentStoreJobs();
    closeAgentDb();
    logger.info('shutdown_complete');
    process.exit(0);
  });
}
process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// A core spawned by the desktop host must not outlive it: after a force quit or crash of the app it would stay on
// the port with the database open, and the next launch would start a second writer on the same SQLite file.
watchParent({ pid: parentPidFrom(), onGone: () => shutdown('PARENT_GONE') });
// Ignore SIGPIPE — prevents the process from terminating when a client
// disconnects mid-response (broken pipe on the socket write).
process.on('SIGPIPE', () => {});

// Bound per-socket lifetimes so abandoned/stalled clients can't pile up
// FDs.  requestTimeout caps a single in-flight request end-to-end;
// headersTimeout ensures slowloris-style clients can't hold half-open
// sockets; keepAliveTimeout reaps idle pooled sockets before they
// outlive any reasonable client expectation.
// requestTimeout is DISABLED (0 = no limit). It used to be 600 s, sized against
// the agent loop's old 360 s deadline; both are gone (see route.mjs / loop.mjs).
// Leaving it at 600 s would just move the failure: the work would keep running
// server-side while Node cut the socket out from under it, so the user would get
// a dead connection instead of an answer — strictly worse than the deadline
// message it replaced. A long agent turn now holds its socket until it finishes
// or the client cancels.
//
// The other two stay: neither bounds WORK.
//   headersTimeout  — a slowloris guard. Request headers arrive in milliseconds
//                     for any real client; this only catches a client that opens
//                     a socket and dribbles.
//   keepAliveTimeout — reaps sockets sitting IDLE between requests. It cannot
//                     interrupt an in-flight request.
//
// Accepted trade-off: requestTimeout covered header AND body reception, so a
// client that dribbles a request BODY can now hold a socket indefinitely, and
// neither remaining timeout catches that. Node offers no body-only timeout — the
// only knob is requestTimeout itself, which would also bound the agent work this
// change exists to unbound. The exposure is small and bounded: the server binds
// to 127.0.0.1 (remote bind requires an explicit opt-in), every body is capped at
// 8 MB, and the attacker would have to be a local process. If this ever needs
// fixing, do it with a body-read stall detector in the body parser, NOT by
// restoring requestTimeout.
server.requestTimeout   = 0;         // no per-request wall clock
server.headersTimeout   = 65_000;    // headers must arrive within 65 s
server.keepAliveTimeout = 60_000;    // close idle keep-alive sockets after 60 s

// Catch listen-time errors (EADDRINUSE, EACCES) cleanly — otherwise the
// process logs the error but the http.Server stays half-initialised,
// which historically caused us to hold the port in a broken state.
server.on('error', (err) => {
  logger.error('server_listen_error', { code: err.code, message: err.message });
  process.exit(1);
});

// Periodic auth-table GC. Boot-only sweeps left rows piling up on
// long-running servers; the interval picks them up between restarts.
// 6 hours is a tradeoff: short enough that a runaway refresh-token
// flood can't bloat the table for too long, long enough that a single
// stuck DB lock can't pin the loop.
const AUTH_GC_INTERVAL_MS = 6 * 60 * 60 * 1000;
let authGcTimer = null;
function runAuthGc(stage) {
  // Skip if shutdown began between the timer tick and now — closeDb()
  // may have already run in the shutdown callback. Future refactors
  // that make purgeExpired* async would otherwise race the close.
  if (shuttingDown) return;
  try {
    const purgedJti    = purgeExpiredJti();
    const purgedTokens = purgeExpiredRefreshTokens(getDb({ logger }));
    const purgedReset  = purgeExpiredResetTokens(getDb({ logger }));
    const purgedAudit  = purgeOldAuditRows(getDb({ logger }));
    // Extension captures the desktop never acked within 7 days are dropped (user decision 2026-12-03), so stale ones
    // stop filling the per-user cap; each drop is logged by id and line count only, never the meeting's title.
    const expiredCaptures = expireCrashRows({ log: () => {} });
    for (const e of expiredCaptures) logger.warn('live_capture_expired', { sessionId: e.sessionId, lines: e.lines });
    const prunedAcks = pruneLiveAcks();
    if (prunedAcks > 0) logger.info(`live_ack_purge_${stage}`, { purged: prunedAcks });
    if (purgedJti    > 0) logger.info(`jti_purge_${stage}`,            { purged: purgedJti });
    if (purgedTokens > 0) logger.info(`refresh_token_purge_${stage}`,  { purged: purgedTokens });
    if (purgedReset  > 0) logger.info(`reset_token_purge_${stage}`,    { purged: purgedReset });
    if (purgedAudit  > 0) logger.info(`audit_purge_${stage}`,          { purged: purgedAudit });
    // Persist rate-limit bucket state so a restart doesn't give a free burst window.
    try { saveBuckets(getDb({ logger })); } catch (err) {
      logger.warn(`rate_limit_save_${stage}_failed`, { error: err.message });
    }
  } catch (err) {
    logger.error(`auth_gc_${stage}_failed`, { error: err.message });
  }
}

// Automatic DB backup — runs every 24 hours (configurable via
// LLMIDE_BACKUP_INTERVAL_HOURS). Uses the same VACUUM INTO primitive
// as the /admin/backup endpoint: produces a self-consistent snapshot
// without locking the live DB. Keeps the newest LLMIDE_BACKUP_KEEP copies
// (default 2, see kb/backup-retention.mjs) and deletes older ones. Disabled
// when LLMIDE_BACKUP_INTERVAL_HOURS=0.
const BACKUP_INTERVAL_HOURS = (() => {
  const v = Number(process.env.LLMIDE_BACKUP_INTERVAL_HOURS ?? 24);
  return Number.isFinite(v) && v >= 0 ? v : 24;
})();
let backupTimer = null;

async function runAutoBackup() {
  if (shuttingDown) return;
  if (BACKUP_INTERVAL_HOURS === 0) return;
  try {
    const backupDir = config.backupDir;
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp  = Math.floor(Date.now() / 1000);
    const target = path.join(backupDir, `data-${stamp}.db`);
    const made = await backupDatabasesInWorker(target);
    logger.info('auto_backup_created', { path: made.path, bytes: made.bytes, agentPath: made.agentPath, agentBytes: made.agentBytes });

    const pruned = pruneBackups(backupDir, config.backupKeep, { allowed: config.backupPrune.prune, reason: config.backupPrune.reason });
    for (const file of pruned.deleted) logger.info('auto_backup_pruned', { file });
    if (pruned.skipped) logger.warn('auto_backup_prune_skipped', { reason: pruned.skipped });
    for (const f of pruned.failed) logger.warn('auto_backup_prune_failed', { file: f.name, error: f.error });
  } catch (err) {
    logger.error('auto_backup_failed', { error: err.message });
  }
}

// ── Fail-closed loopback guard ──────────────────────────────────────────
// This server has no built-in TLS and exposes auth tokens + an encrypted
// vault. Binding a non-loopback address is only allowed when the operator
// has explicitly opted in via LLMIDE_ALLOW_REMOTE=1 AND is expected to
// front it with a TLS-terminating reverse proxy. Otherwise we refuse to
// start rather than silently exposing secrets on the network.
const IS_LOOPBACK = HOST === '127.0.0.1' || HOST === 'localhost' || HOST === '::1';
if (!IS_LOOPBACK && !config.allowRemote) {
  logger.error('server_bind_refused', {
    host: HOST,
    message:
      `Refusing to bind non-loopback address "${HOST}" without LLMIDE_ALLOW_REMOTE=1. ` +
      'This server has no built-in TLS; exposing it leaks tokens and vault data. ' +
      'Set LLMIDE_HOST=127.0.0.1 for local use, or set LLMIDE_ALLOW_REMOTE=1 ' +
      'AND place a TLS-terminating reverse proxy (nginx, Caddy) in front.',
  });
  process.exit(1);
}

// ADR 0021 hub: a non-loopback hub bind is only safe behind a declared TLS terminator. Refuse the boot
// rather than serve every member's data over plaintext HTTP (a loopback bind needs no declaration).
if (config.hub && !IS_LOOPBACK && !config.tlsTerminated) {
  logger.error('hub_requires_tls', {
    host: HOST,
    message:
      `Hub mode refuses to bind non-loopback address "${HOST}" without LLMIDE_TLS_TERMINATED=1. ` +
      'The only thing in front of this core may be a TLS terminator (nginx, Caddy): set ' +
      'LLMIDE_TLS_TERMINATED=1 only when that is true, or set LLMIDE_HOST=127.0.0.1.',
  });
  process.exit(1);
}

// Import the enabled feature route groups BEFORE accepting traffic: a broken
// route module then fails the boot (as its static import used to) instead of
// the first request, and no request pays the import cost.
({ handlers: featureHandlers } = await initFeatureRoutes(config.features));

// Clone redeem key (server/clone-redeem-key.mjs): SSH server core only (LLMIDE_SSH_SERVER=1); written 0600 before listen.
initCloneRedeemKey({
  dataDir: config.dataDir ?? path.dirname(config.dbPath),
  serverMode: isCloneRedeemServerMode({ hub: config.hub, host: HOST }),
});
// ADR 0023: an app-started core's owner exists before the first connection, so single-owner registration is closed
// from the start rather than after the app's first host-session call. Failure refuses the boot, as a DB failure does.
try {
  ensureLocalOwnerAtBoot(getDb({ logger }), {
    hub: config.hub,
    host: HOST,
    dataDir: config.dataDir ?? path.dirname(config.dbPath),
  });
} catch (err) {
  logger.error('local_owner_boot_failed', { error: err.message });
  process.exit(1);
}
server.listen(PORT, HOST, () => {
  // Even when remote binding is explicitly allowed, warn loudly so the
  // operator is reminded the app itself terminates no TLS.
  if (!IS_LOOPBACK) {
    logger.warn('server_network_exposed', {
      host: HOST,
      message:
        'Server is bound to a non-loopback address with no built-in TLS. ' +
        'Place a TLS-terminating reverse proxy (nginx, Caddy) in front before ' +
        'accepting external traffic. All tokens and vault data travel unencrypted otherwise.',
    });
    if (config.registrationOpen) {
      logger.warn('server_remote_registration_open', {
        message:
          'Remote mode AND open registration (LLMIDE_ALLOW_REMOTE_REGISTRATION=1): any network ' +
          'peer can self-register and become a member. Every member runs within the grants in ' +
          '`members`, but open registration on a reachable server still lets any peer in. ' +
          'Unset it unless you intend this.',
      });
    }
  }

  if (config.hub) {
    logger.warn('server_hub_mode', {
      message: 'Hub mode (LLMIDE_HUB=1): registration is closed; members join by invite only (ADR 0021).',
    });
  }

  // Temp dirs a provider-CLI run left behind (crash / kill -9 before its
  // own cleanup) — see runViaCli. Best-effort, off the request path.
  sweepStaleCliTempDirs().catch(() => {});

  // Open the DB at boot so migrations apply BEFORE we accept traffic;
  // a slow first request would otherwise pay the migration cost.
  try {
    const db = getDb({ logger });
    // The DB opened healthily: the previous boot's move may now drop its .pre-move copies.
    {
      const grace = completeGraceAfterHealthyBoot(dataDirMigration);
      if (grace.removed.length) logger.info('data_move_grace_completed', { removed: grace.removed });
      if (grace.kept.length) logger.warn('data_move_grace_kept', { kept: grace.kept });
    }
    // Team Hub H1.1 (ADR 0021): the auditable user assignments are authoritative at boot. Exactly
    // once per boot, after migrations and before any request is handled; a malformed file exits
    // (below) instead of serving with stale or wider grants. Never on a request path.
    applyTeamYamlAtBoot({
      db,
      dir: config.dataDir ?? path.dirname(config.dbPath),
      logger,
    });
    // agent.db (Stage 1b): open and raise the id floors before any request
    // can write. Never throws; a failure leaves the store down (best-effort).
    openAgentStoreAtBoot({ logger });
    // Restore persisted rate-limit state before accepting any requests
    // so a restart doesn't reset all buckets to full.
    try { loadBuckets(getDb({ logger })); } catch (err) {
      logger.warn('rate_limit_load_failed', { error: err.message });
    }
    // LLM progress: an evaluation whose core quit mid-run is failed (the user can evaluate it again). Synchronous, so no request sees the row as running.
    try { failInterruptedEvaluations(); } catch (err) {
      logger.warn('llm_eval_reset_failed', { error: err.message });
    }
    runAuthGc('at_boot');
    // Code index rows of repos whose folder was deleted or moved: nothing else
    // removes them, and retrieval kept citing files that no longer exist.
    try {
      const pruned = pruneMissingCodeRepos();
      if (pruned.rows > 0) logger.info('code_index_pruned_missing_repos', pruned);
    } catch (err) {
      logger.warn('code_index_prune_failed', { error: err.message });
    }
    // Start the recurring sweep. unref() so the timer doesn't keep
    // the process alive past shutdown signals.
    authGcTimer = setInterval(() => runAuthGc('periodic'), AUTH_GC_INTERVAL_MS);
    if (typeof authGcTimer.unref === 'function') authGcTimer.unref();

    // Automatic backup scheduler. Skip when disabled (interval=0).
    if (BACKUP_INTERVAL_HOURS > 0) {
      void runAutoBackup();  // first backup at boot (in a child process; never blocks listen)
      backupTimer = setInterval(() => void runAutoBackup(), BACKUP_INTERVAL_HOURS * 60 * 60 * 1000);
      if (typeof backupTimer.unref === 'function') backupTimer.unref();
    }
    // Server-side outcome poller — polls all dispatched tasks on a
    // schedule using vault-stored credentials. No client needs to be
    // connected for status updates to flow in.
    startBackgroundOutcomePoller();
    // Command bus job runner: after the DB is open and migrated, behind the LLMIDE_BUS=off kill switch. The library is idle
    // until a command is enqueued; boot sweeps jobs a dead process left running (interrupted) and backfills their terminal events.
    if (busEnabled()) {
      try {
        bus = createBus({ logger });
        const swept = bus.start();
        if (swept.interrupted?.length || swept.requeued?.length) logger.info('bus_boot_sweep', { interrupted: swept.interrupted.length, requeued: swept.requeued.length });
      } catch (err) { bus = null; logger.warn('bus_start_failed', { error: err.message }); }
    }

    // Ensure the builtin (.skills) source is registered, and check it's
    // actually present. There is no fallback copy any more (see
    // docs/explanation/invariants.md) — .skills IS the skill library, so a
    // missing submodule means Plan/Assist Plan/Execute have no process skill
    // to inject. Loud, not silent: an ERROR log at boot (not just /health
    // going degraded, which nobody watches until something's already wrong).
    void (async () => {
      try {
        const { seedBuiltinOnce } = await import('./llm-sources/registry.mjs');
        const { resolveCentralSkillsRepo } = await import('./core/skills-repo.mjs');
        seedBuiltinOnce();
        if (!resolveCentralSkillsRepo()) {
          logger.error('skills_repo_missing', {
            message: '.skills is not initialized — every skill (planning pipeline included) is unavailable until this is fixed.',
            fix: 'git submodule update --init .skills && bash scripts/install-skills.sh',
          });
        }
      } catch (err) {
        logger.error('skills_repo_check_failed', { error: err.message });
      }
})();
  } catch (err) {
    // team-yaml already logged team_yaml_invalid with the reason and line.
    if (err?.code !== 'TEAM_YAML_INVALID') logger.error('db_open_failed_at_boot', { error: err.message });
    process.exit(1);
  }
  // agent.db background work (quick_check, history copy, rollups): after listen,
  // so none of it sits on the boot path.
  setImmediate(() => { startAgentStoreJobs({ logger }); });
  // Initial probe — non-blocking; result lands in the cache for /health.
  probeClaude().catch(() => { /* logged inside */ });
  // Self-Heal (when config.selfHeal is on): a 'fixing' incident whose run died with the last core goes back to 'new' (plan B runs).
  if (config.selfHeal) {
    void import('./kb/incidents.mjs').then((m) => m.reopenOrphanedIncidents())
      .catch((err) => logger.warn('self_heal_reopen_failed', { error: err.message }));
  }
  logger.info('server_started', {
    host: HOST,
    port: PORT,
    apiVersion: SERVER_API_VERSION,
    endpoints: ENDPOINTS.length,
    features: config.features ? [...config.features].sort() : null,
    pid: process.pid,
    config: configSummary(),
  });
  // Where the global data lives, and what the boot migration did about it.
  {
    const mig = dataDirMigration;
    const log = mig.status === 'fallback' ? logger.warn.bind(logger) : logger.info.bind(logger);
    log('data_location', {
      location: config.dataLocation,
      migration: mig.status,
      reason: mig.reason,
      notes: mig.notes.length ? mig.notes : undefined,
      durationMs: mig.durationMs,
    });
    if (mig.legacyDiverged === true) {
      logger.warn('legacy_kb_diverged', {
        detail: 'the legacy <repo>/kb/data.db exists again after the data was moved to the data dir; an older server or an adopted dev server recreated it, and this server does not see that data',
      });
    }
  }
  // Token-bench fake engine (scripts/token-bench.mjs --fake): make it loud.
  // Every chat turn on this server is synthetic while it is active.
  if (benchFakeEngineEnabled()) {
    const bar = '!'.repeat(72);
    process.stderr.write(`\n${bar}\n!! LLMIDE BENCH FAKE ENGINE ACTIVE: chat turns are SYNTHETIC, no model is called.\n!! Started with LLMIDE_BENCH_FAKE=1 and --bench-fake. Never run a user server this way.\n${bar}\n\n`);
  }
  // The v2 chat engine + Agent SDK are not on the boot path (routes/agent-v2.mjs
  // loads them lazily), so /health answers ~200 ms sooner. Import them now,
  // off the listen callback, so the first chat turn does not pay that cost
  // either. Never throws — a failure is logged and the first turn retries.
  if (config.enginePrewarm) {
    setImmediate(() => { void prewarmAgentEngine(); });
  }
  if (process.env.NODE_ENV !== 'test') {
    // Talk keeps one day: sweep at start, then hourly (routes/lifecycle-routes.mjs sweepOldTalkSessions).
    const sweepTalk = () => { try { const n = sweepOldTalkSessions(); if (n) logger.info('talk_retention', { deleted: n }); } catch (e) { logger.warn('talk_retention_failed', { message: e.message }); } };
    setTimeout(sweepTalk, 30_000).unref();
    setInterval(sweepTalk, 60 * 60_000).unref();
  }
  if (process.env.NODE_ENV !== 'test' && !config.hub) { // sync is local-mode only
    void import('./routes/sync/scheduler.mjs').then((m) => { syncScheduler = m.startSyncScheduler({ logger }); }).catch((e) => logger.warn('sync_scheduler_failed', { message: e.message }));
  }
  // Host API v1 listener ('tls' pinned on every interface, or 'dev' plaintext loopback): dynamic imports keep the
  // gateway (and agent-v2) off the boot path when the mode is 'off'.
  if (config.hostApiMode !== 'off') {
    void (async () => {
      try {
        const { startHostApiListener } = await import('./server/host-api-listener.mjs');
        const { hostname, networkInterfaces } = await import('node:os');
        const log = (l) => logger.info(l);
        const { sharedAuditSink, listenerRefusalAuditor, identityEventAuditor } = await import('./routes/host-api/audit.mjs');
        const audit = sharedAuditSink();
        let tls = null;
        let fingerprint = null;
        // SSH server core, TLS: bind the Tailscale IPv4 only and refuse any non-Tailscale peer (ADR 0024). No address, no listener.
        const tailscaleOnly = config.hostApiMode === 'tls' && isCloneRedeemServerMode({ hub: config.hub, host: HOST });
        const { hostApiBindHost } = await import('./core/tailscale.mjs');
        // Looked up once at start: if Tailscale comes up later, restart the server core (Server → Stop server, then Connect).
        const bindHost = hostApiBindHost({ tls: config.hostApiMode === 'tls', tailscaleOnly, interfaces: networkInterfaces() });
        if (bindHost === null) {
          logger.warn('host_api_no_tailscale', { message: 'SSH server core: no Tailscale address, Host API listener not started' });
          return;
        }
        if (config.hostApiMode === 'tls') {
          const { loadOrCreateHostIdentity } = await import('./server/host-identity.mjs');
          const id = loadOrCreateHostIdentity(getDb(), { hostName: hostname(), onEvent: identityEventAuditor(audit) });
          tls = { certPem: id.certPem, keyPem: id.keyPem };
          fingerprint = id.fingerprint;
        }
        const gateway = await ensureHostApiGateway();
        // De-duplicated per peer for 60 s and capped per event type, so a refused flood cannot grow audit_log.
        const onRefused = listenerRefusalAuditor(audit);
        const listener = await startHostApiListener({ gateway, tls, hub: config.hostApiHub, candidates: config.hostApiHub ? 1 : 10, log, onRefused, host: bindHost, tailscaleOnly });
        hostApi = { gateway, listener, fingerprint };
        logger.info(tls ? `Host API v1 (TLS, ${listener.address === '0.0.0.0' ? 'all interfaces' : 'Tailscale only'}) on ${listener.address}:${listener.port}, ${fingerprint}`
          : `Host API v1 (development, loopback only) on 127.0.0.1:${listener.port}`);
      } catch (err) { logger.error('host_api_listener_failed', { error: err.message }); }
    })();
  }
});
