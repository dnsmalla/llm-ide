// POST /kb/loop/agent-run — the Mac Loop's headless, confined agent step
// (skill stages, stage repairs, fault repairs). The engine and the security
// rules live in llm_agent/sdk/loop-agent.mjs; this module owns the wire
// contract: validation, the timeout, client-disconnect cancellation, usage
// metering and the response shape.
//
// Request  { message, skills?: [id], repoRoot, extraRoots?: [abs], language?,
//            remainingRunUsd?: number > 0 (caps this call's spend), model?, provider?, role?: "loop"|"autoTasks"|"plan"|"review", timeoutMs?, writeScope?: ".factory"|"llm-doc", denyWrite?: ".factory",
//            readOnly?: true (API 150: no Edit/Write at all; the self-improvement review),
//            planOnly?: true (API 178: with readOnly, no file or search tools either; the Controller's planner),
//            outputSchema?: object schema, type "object", at most 16384 bytes (API 171: the SDK's structured output),
//            checkChannel?: 16-64 of [A-Za-z0-9_-] (API 181: the step gets the run-checks tool; the app answers it over
//            POST /kb/loop/checks/next and /kb/loop/checks/result, below) }
//
// `role` (API v147): with neither model nor provider, the run takes that Settings → Model routing role's tier
// (default loop; an unset role takes Standard; API v160: "plan" = the steps that write a plan; API v180: "review" = the
// steps that judge a step or a run), when an agent step can run it; else the SDK default.
//
// `provider` (API v66, the Mac's Loop tier route): "anthropic", an
// Anthropic-compatible "custom:<id>" (one with an anthropicBaseURL), or a catalog
// connection "custom:cat-<id>", which runs on the provider adapter's Loop step
// (llm_agent/adapter/loop-turn.mjs, ADR 0026 phase 5). Absent = first-party
// Anthropic, exactly as before. The Claude engine resolves its provider with the
// v2 chat's gate (resolveAgentEngineAuth) before anything spawns; a refusal
// answers 400 { error: { code: PROVIDER_UNAVAILABLE | PROVIDER_NOT_AGENT_CAPABLE } }.
// The run is metered under the provider that ran.
// Response { reply, changedPaths: [repo-relative], changedExtraPaths: [abs],
//            createdPaths: [repo-relative, the subset a Write created],
//            usage, resolvedSkills, unresolvedSkills, truncatedSkills, ran,
//            resultSubtype, denied, noProgressReason?, structured? (API 171: only when outputSchema was sent; the value or null),
//            structuredError? (API 178: why the StructuredOutput tool refused the answer; diagnostic only) }
//
// Contract (mirrors the sibling route modules):
//   handleLoopAgentRoutes(req, res, { userId }, deps) → Promise<boolean>
// `deps` ({ runAgent, validateRoot }) is the tests' seam for the engine.
// Also POST /kb/loop/ship (handleLoopShip below): commit, scan, push and a draft PR/MR for a Factory worktree.
// Also POST /kb/loop/ship-status: the Factory board's PR/MR status read (agents/factory-status.mjs).
// Also (API 181) POST /kb/loop/checks/next { channel } → { check: { id } | null } (held up to 20 s while none is waiting;
// 404 CHECK_CHANNEL_UNKNOWN once the run has ended) and POST /kb/loop/checks/result { channel, id, ok, exitCode?, output? }
// → { ok: true } (404 CHECK_UNKNOWN for an ask that ended): the app's side of the run-checks tool
// (server/loop-check-channels.mjs). The app runs only the loop's own approved Verify steps; the core relays text.

import { pushOffProviders } from '../kb/user.mjs';
import { pushOffMessage } from '../core/git-push-command.mjs';
import { randomUUID } from 'node:crypto';
// constants.mjs, not engine.mjs: a route must not load the chat engine for one string.
// MAX_LOOP_MESSAGE_CHARS is here too, so validation runs before the Loop engine import.
import { AGENT_SDK_PROVIDER, MAX_LOOP_MESSAGE_CHARS } from '../llm_agent/sdk/constants.mjs';
import { recordUsage, pickMainModelRow } from '../kb/usage.mjs';
import { AGENT_FEATURES, resolveAgentRoute } from '../providers/tier-routing.mjs';
import { engineOf } from '../core/provider-driver.mjs';
import { getDb, recordToolEvents } from '../kb/db.mjs';
import { beginAgentRun, runTotals } from '../kb/agent-runs.mjs';
import { CHECK_CHANNEL_RE, CHECK_POLL_WAIT_MS, answerCheck, checkChannelInUse, nextCheck, openCheckChannel } from '../server/loop-check-channels.mjs';
import { sendJSON, readBody, parseJSON, onClientDisconnect } from '../core/utils.mjs';
import { beginLoopRun } from '../core/agent-busy.mjs';
import { config } from '../core/config.mjs';
import { isSdkUpdating } from '../llm_agent/sdk/updater.mjs';
import { isPluginUpdating } from '../plugins/claude-update.mjs';
import { authorizeAction, enforceRouteAuthority, hubFolderRefusal, projectScopeRefusal } from '../server/route-authority.mjs';
import { projectIdForFolder } from '../kb/projects.mjs';
import { verifyBusHostProof } from '../core/host-approval.mjs';
import { getSecret, makeSecretReader } from '../server/vault.mjs';
import { createDraftPr, assertSafeBaseBranch } from '../agents/github-pr.mjs';
import {
  closeSuperseded, requestRef, commitAndPush, commitLintFix, createDraftMr, currentBranch, findOpenRequest, lintStyleNote, neutraliseMentions, neutraliseShipText, parseLintCommitBody, parseShipBody, parseSyncBody, scanShipText, isFactoryWorktree, isProviderWebUrl, originMatchesRepo, mergedHeadOf, fetchBase,
} from '../agents/factory-ship.mjs';
import { pollRequest, MAX_SHIP_STATUS_REQUESTS } from '../agents/factory-status.mjs';

const MAX_SKILL_IDS = 5;
// "custom:" + a 100-char id (server/tier-routing.mjs's provider shape) fits.
const MAX_PROVIDER_CHARS = 128;
// resolveAgentEngineAuth's refusals — the caller's choice of provider, not an
// engine failure, so they are a 400 with the code kept (as agent-v2.mjs does).
// The Claude engine's refusals, then the provider Loop step's (llm_agent/adapter/loop-turn.mjs): each is the caller's
// choice of provider or setting, answered 400 with its own code and message.
const PROVIDER_ERROR_CODES = new Set([
  'PROVIDER_NOT_AGENT_CAPABLE', 'PROVIDER_UNAVAILABLE',
  'PROVIDER_NOT_CONNECTED', 'PROVIDER_NO_KEY', 'PROVIDER_TOOLS_OFF', 'PROVIDER_MODEL_NO_TOOLS', 'PROVIDER_BLOCKED',
]);
const MIN_TIMEOUT_MS = 1_000;
// API 171: the largest outputSchema (its JSON text) a run accepts.
const MAX_OUTPUT_SCHEMA_BYTES = 16384;
// A Loop step is bounded by default: a headless run nobody is watching must
// not be able to run forever. The Mac passes its own stage budget.
export const DEFAULT_LOOP_AGENT_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_LOOP_AGENT_TIMEOUT_MS = 4 * 60 * 60 * 1000;

// A failed run still reports what it spent: the controller's planner reads error.details.usage.costUsd.
function usageDetails(usage) {
  return usage ? { details: { usage } } : {};
}

function validationError(res, message, code = 'VALIDATION_FAILED') {
  sendJSON(res, 400, { error: { code, message } });
  return true;
}

export function resolveTimeoutMs(raw) {
  if (raw == null) return DEFAULT_LOOP_AGENT_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(MAX_LOOP_AGENT_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(n)));
}

// Best-effort metering of one run (finished or cut off). The run already
// happened — a metering failure never changes the answer. `turnId` keys the
// ledger rows (request_id) to the run's tool calls (turn_tool_events), so
// "which tools did an expensive step call" is one join.
// `provider` is the one the run was started with: the engine refuses an
// unusable one before spawning, so a run that reaches here really ran on it
// (the same rule /agent/v2/stream meters by).
// R-034 #6: the run's own `costUsd` and the resolved `projectId` ride along. The run total is put on
// the primary model's row only (like `turns`) so a helper model cannot multiply it; a 0/absent cost
// leaves the column NULL and `recordUsage` estimates from the tokens.
function meterRun(userId, out, requestedModel, turnId, provider = AGENT_SDK_PROVIDER, projectId = null) {
  if (!out) return;
  recordToolEvents(userId, { turnId, engine: 'loop', events: out.toolEvents });
  const meteredModel = out.model ?? requestedModel;
  const runCost = Number(out.usage?.costUsd);
  const costUsd = Number.isFinite(runCost) && runCost > 0 ? runCost : null;
  try {
    const db = getDb();
    const rows = Array.isArray(out.byModel) && out.byModel.length
      ? out.byModel
      : (meteredModel && out.ran ? [{ model: meteredModel, ...out.usage }] : []);
    // Round trips belong to the RUN, not to a model: put them on the primary
    // model's row only, or a run that also used a helper model would count twice.
    const turns = Number(out.usage?.numTurns) > 0 ? Number(out.usage.numTurns) : null;
    // The same selection the chat meter uses: the init name and the SDK's per-model
    // keys can differ by a suffix ("[1m]"), and an exact match alone would put the
    // turns on whichever model happened to be listed first — often a small helper.
    const primaryIndex = Math.max(0, rows.indexOf(pickMainModelRow(rows, meteredModel)));
    rows.forEach((row, index) => {
      recordUsage(db, {
        userId, provider, model: row.model, endpoint: '/kb/loop/agent-run', requestId: turnId,
        inputTokens: row.inputTokens, outputTokens: row.outputTokens,
        cacheReadTokens: row.cacheReadTokens, cacheCreationTokens: row.cacheCreationTokens,
        projectId: projectId || null,
        ...(index === primaryIndex ? { turns, stopReason: out.resultSubtype ?? null, costUsd } : {}),
      });
    });
  } catch { /* metering is best-effort */ }
}

// The Loop engine (llm_agent/sdk/loop-agent.mjs) imports the Agent SDK and
// engine.mjs. This route module is loaded at boot whenever auto_tasks is
// enabled (routes/feature-routes.mjs), so a static import put the SDK and the
// whole chat engine on every default boot. Imported on the first Loop run
// instead; memoised, and a rejected import is forgotten so the next run
// retries rather than failing until restart.
let loopEnginePromise = null;
function loadLoopEngine() {
  loopEnginePromise ??= import('../llm_agent/sdk/loop-agent.mjs')
    .catch((err) => { loopEnginePromise = null; throw err; });
  return loopEnginePromise;
}

const SHIP_STATUS_ERRORS = new Set(['provider_error', 'unauthorized', 'unsupported_url']);
const MAX_SHIP_STATUS_URL_CHARS = 500;

// POST /kb/loop/ship-status { requests: [{ url, since }] } → { results }, one entry per request, in order.
// The Factory board's PR/MR status read (agents/factory-status.mjs). The vault tokens are used, never returned;
// a failure answers only its code, so no provider text or token reaches the client.
async function handleShipStatus(req, res, userId) {
  const body = parseJSON(await readBody(req, 64 * 1024));
  if (!body || typeof body !== 'object' || !Array.isArray(body.requests)) return validationError(res, 'requests must be an array');
  if (body.requests.length > MAX_SHIP_STATUS_REQUESTS) {
    return validationError(res, `requests must hold at most ${MAX_SHIP_STATUS_REQUESTS} entries`);
  }
  for (const r of body.requests) {
    if (!r || typeof r !== 'object' || typeof r.url !== 'string' || !r.url || r.url.length > MAX_SHIP_STATUS_URL_CHARS) {
      return validationError(res, `each request needs a url of at most ${MAX_SHIP_STATUS_URL_CHARS} characters`);
    }
    if (r.since != null && (typeof r.since !== 'string' || !Number.isFinite(Date.parse(r.since)))) {
      return validationError(res, 'since must be an ISO date string or null');
    }
  }
  const secret = makeSecretReader(getDb(), userId);
  const creds = { github: { token: secret('github.token') || undefined }, gitlab: { token: secret('gitlab.token') || undefined } };
  const results = [];
  // One request at a time: at most 20 PRs/MRs, and each one already runs its provider calls in parallel.
  for (const r of body.requests) {
    try {
      results.push(await pollRequest(r.url, { since: r.since ?? null, creds }));
    } catch (err) {
      results.push({ url: r.url, error: SHIP_STATUS_ERRORS.has(err?.code) ? err.code : 'provider_error' });
    }
  }
  sendJSON(res, 200, { results });
  return true;
}

// Loop runs in progress per member. core/agent-busy.mjs counts them process-wide only, so one member could take every
// agent subprocess; this count is what caps a single member.
const activeLoopRunsByUser = new Map();

/** Takes one of the member's run slots, or returns null when they already hold `limit`. The returned function gives it back (once). */
function claimLoopRunSlot(userId, limit) {
  const held = activeLoopRunsByUser.get(userId) ?? 0;
  if (held >= limit) return null;
  activeLoopRunsByUser.set(userId, held + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (activeLoopRunsByUser.get(userId) ?? 1) - 1;
    if (left > 0) activeLoopRunsByUser.set(userId, left); else activeLoopRunsByUser.delete(userId);
  };
}

export async function handleLoopAgentRoutes(req, res, { userId } = {}, deps = {}) {
  const sdkUpdating = deps.isSdkUpdating ?? isSdkUpdating;
  const pluginUpdating = deps.isPluginUpdating ?? isPluginUpdating;
  if (req.method === 'POST' && (req.url || '').split('?')[0] === '/kb/loop/ship') return handleLoopShip(req, res, { userId }, deps);
  const routePath = (req.url || '').split('?')[0];
  if (req.method === 'POST' && routePath === '/kb/loop/ship-status') return handleShipStatus(req, res, userId);
  if (req.method === 'POST' && routePath === '/kb/loop/sync-base') return handleSyncBase(req, res, { userId }, deps);
  if (req.method === 'POST' && routePath === '/kb/loop/close-superseded') return handleCloseSuperseded(req, res, { userId }, deps);
  if (req.method === 'POST' && routePath === '/kb/loop/lint-commit') return handleLintCommit(req, res, { userId }, deps);
  if (req.method === 'POST' && routePath === '/kb/loop/checks/next') return handleChecksNext(req, res, userId, deps);
  if (req.method === 'POST' && routePath === '/kb/loop/checks/result') return handleChecksResult(req, res, userId);
  if (!(req.method === 'POST' && (req.url || '').split('?')[0] === '/kb/loop/agent-run')) return false;

  const body = parseJSON(await readBody(req, 2 * 1024 * 1024));
  if (!body || typeof body !== 'object') return validationError(res, 'Body must be a JSON object');
  if (typeof body.message !== 'string' || !body.message.trim()) {
    return validationError(res, 'message is required');
  }
  if (body.message.length > MAX_LOOP_MESSAGE_CHARS) {
    return validationError(res, `message exceeds ${MAX_LOOP_MESSAGE_CHARS} characters`);
  }
  if (body.skills != null && !Array.isArray(body.skills)) return validationError(res, 'skills must be an array of ids');
  const skills = Array.isArray(body.skills) ? body.skills : [];
  if (skills.length > MAX_SKILL_IDS || skills.some((s) => typeof s !== 'string' || !s)) {
    return validationError(res, `skills must be at most ${MAX_SKILL_IDS} non-empty id strings`);
  }
  if (body.remainingRunUsd != null && !(typeof body.remainingRunUsd === 'number' && Number.isFinite(body.remainingRunUsd) && body.remainingRunUsd > 0)) {
    return validationError(res, 'remainingRunUsd must be a positive number');
  }
  const remainingRunUsd = body.remainingRunUsd ?? undefined;
  const timeoutMs = resolveTimeoutMs(body.timeoutMs);
  if (timeoutMs == null) return validationError(res, 'timeoutMs must be a positive number of milliseconds');
  let model = typeof body.model === 'string' && body.model.trim() ? body.model.trim().slice(0, 128) : undefined;
  const language = typeof body.language === 'string' ? body.language.slice(0, 32) : undefined;
  if (body.provider != null && (typeof body.provider !== 'string' || body.provider.length > MAX_PROVIDER_CHARS)) {
    return validationError(res, `provider must be a string of at most ${MAX_PROVIDER_CHARS} characters`);
  }
  if (body.role != null && !AGENT_FEATURES.includes(body.role)) {
    return validationError(res, `role must be one of ${AGENT_FEATURES.join(', ')}`, 'invalid_role');
  }
  let provider = body.provider ? body.provider.trim() || undefined : undefined;
  // Settings → Model routing: a step that names neither model nor provider runs on its role's tier (loop by
  // default; an unset role takes Standard). An explicit model (a repair model, a usage-cap fallback) still wins.
  if (!model && !provider) {
    const route = resolveAgentRoute(userId, body.role ?? 'loop');
    if (route) { model = route.model; provider = route.provider; }
  }
  const meteredProvider = provider || AGENT_SDK_PROVIDER;
  // Factory Intake/Plan/Review write only their reports (.factory/); the other default loops' plan/index-only
  // stages (Refactor Plan, Refactor/Test Setup, Plan Director, Structure Index, Doc Index, Doc Writer) write only
  // under llm-doc/ (API 164). Only these two literals are accepted.
  const WRITE_SCOPES = new Set(['.factory', 'llm-doc']);
  if (body.writeScope != null && !WRITE_SCOPES.has(body.writeScope)) {
    return validationError(res, 'writeScope must be ".factory" or "llm-doc"', 'invalid_write_scope');
  }
  const writeScope = WRITE_SCOPES.has(body.writeScope) ? body.writeScope : undefined;
  // Factory Implement and every repair may write code/tests but never the run's own reports.
  if (body.denyWrite != null && body.denyWrite !== '.factory') {
    return validationError(res, 'denyWrite must be ".factory"', 'invalid_deny_write');
  }
  const denyWrite = body.denyWrite === '.factory' ? '.factory' : undefined;
  // Loop self-improvement review: a read-only run may read and search but never edit. Refused alongside
  // writeScope because "write only under .factory" and "write nothing" contradict each other.
  if (body.readOnly != null && typeof body.readOnly !== 'boolean') {
    return validationError(res, 'readOnly must be a boolean', 'invalid_read_only');
  }
  if (body.readOnly === true && writeScope) {
    return validationError(res, 'readOnly cannot be combined with writeScope', 'invalid_read_only');
  }
  const readOnly = body.readOnly === true ? true : undefined;
  if (body.planOnly != null && typeof body.planOnly !== 'boolean') {
    return validationError(res, 'planOnly must be a boolean', 'invalid_plan_only');
  }
  // A plan-only run gets no file or search tools: the Controller gives the planner every list it needs.
  const planOnly = body.planOnly === true ? true : undefined;
  if (planOnly === true && readOnly !== true) {
    return validationError(res, 'planOnly requires readOnly', 'invalid_plan_only');
  }
  // API 171: a structured answer. Presence is `!== undefined` so an explicit null is refused, not ignored.
  if (body.outputSchema !== undefined && (!body.outputSchema || typeof body.outputSchema !== 'object' || Array.isArray(body.outputSchema)
    || body.outputSchema.type !== 'object' || Buffer.byteLength(JSON.stringify(body.outputSchema)) > MAX_OUTPUT_SCHEMA_BYTES)) {
    return validationError(res, `outputSchema must be a JSON object schema with "type": "object", at most ${MAX_OUTPUT_SCHEMA_BYTES} bytes`);
  }
  const outputSchema = body.outputSchema;
  if (body.checkChannel !== undefined && (typeof body.checkChannel !== 'string' || !CHECK_CHANNEL_RE.test(body.checkChannel))) {
    return validationError(res, 'checkChannel must be 16 to 64 letters, digits, _ or -');
  }

  // R-021 #1: the Loop root decides the project. A body projectId that names another project is a mismatch, and a
  // hub run in an unregistered folder is refused. R-020 Q1: the project grant may only narrow the team grant.
  const namedProjectId = typeof body.projectId === 'string' && body.projectId ? body.projectId : null;
  const folder = typeof body.repoRoot === 'string' && body.repoRoot ? body.repoRoot : null;
  const folderProjectId = folder ? projectIdForFolder(getDb(), folder) : null;
  if (namedProjectId && folderProjectId && namedProjectId !== folderProjectId) {
    sendJSON(res, 403, { error: { code: 'PROJECT_MISMATCH', message: 'That project does not own this folder' } });
    return true;
  }
  // R-023 #1: on a hub this run edits a folder that must belong to a project (and it always edits a folder).
  const hubRefusal = hubFolderRefusal(folder, folderProjectId);
  if (hubRefusal) { sendJSON(res, hubRefusal.status, { error: { code: hubRefusal.code, message: hubRefusal.message } }); return true; }
  const projectId = folderProjectId || namedProjectId;
  const scopeRefusal = projectScopeRefusal(getDb(), userId, projectId);
  if (scopeRefusal) { sendJSON(res, scopeRefusal.status, { error: { code: scopeRefusal.code, message: scopeRefusal.message } }); return true; }
  // ADR 0021 + R-014#1: a Loop run edits files on the operator's model login.
  // The server dispatcher applies the same table; this call keeps the direct
  // handler (and its tests) on the one gate, after body validation and before
  // the engine import, the root allow-list or any model call.
  if (enforceRouteAuthority(getDb(), req, res)) return true;
  if (projectId) {
    const decision = authorizeAction(getDb(), userId, 'model.exec', { projectId, req });
    if (!decision.ok) { sendJSON(res, decision.status, { error: { code: decision.code, message: decision.message } }); return true; }
  }

  // A catalog provider runs the step on the provider adapter (ADR 0026 phase 5): the same contract, tools and
  // confinement as the Claude engine's step, never the Agent SDK. Root validation is SDK-free and shared, so the
  // adapter path does not import the engine at all.
  const adapterProvider = engineOf(provider) === 'adapter';
  const rootsApi = adapterProvider
    ? await import('../llm_agent/turn/loop-roots.mjs')
    : null;
  let engine = null;
  if (!adapterProvider) {
    // The engine is imported only now: everything above is pure validation, so
    // a malformed request is answered without pulling in the Agent SDK.
    try {
      engine = await loadLoopEngine();
    } catch (err) {
      // Same answer as a run that failed inside the engine (see the catch below).
      process.stderr.write(`[loop-agent] engine import failed: ${err?.message || err}\n`);
      sendJSON(res, 502, {
        error: { code: 'INTERNAL_ERROR', message: `The Loop agent run failed: ${err?.message || err}` },
      });
      return true;
    }
  }
  const runAgent = deps.runAgent ?? (adapterProvider
    ? (await import('../llm_agent/adapter/loop-turn.mjs')).runProviderLoopAgent
    : engine.runLoopAgent);
  const validateRoot = deps.validateRoot ?? (rootsApi ?? engine).validateLoopRepoRoot;

  const rootCheck = validateRoot(userId, body.repoRoot);
  if (!rootCheck.ok) return validationError(res, rootCheck.reason, 'REPO_ROOT_NOT_ALLOWED');
  const extraCheck = (rootsApi ?? engine).validateLoopExtraRoots(body.extraRoots, rootCheck.root);
  if (!extraCheck.ok) return validationError(res, extraCheck.reason, 'EXTRA_ROOT_NOT_ALLOWED');
  // R-034 #9: every extra root is project work too. It must resolve to a registered project, and the
  // caller needs `model.exec` THERE — a nested project's admin cannot write the enclosing project's docs.
  for (const extraRoot of extraCheck.roots) {
    const extraProjectId = projectIdForFolder(getDb(), extraRoot);
    if (!extraProjectId) {
      sendJSON(res, 403, { error: { code: 'EXTRA_ROOT_NOT_ALLOWED', message: 'That extra root is not in a registered project' } });
      return true;
    }
    const decision = authorizeAction(getDb(), userId, 'model.exec', { projectId: extraProjectId, req });
    if (!decision.ok) {
      sendJSON(res, decision.status, { error: { code: 'EXTRA_ROOT_NOT_ALLOWED', message: 'That extra root is in a project you cannot edit' } });
      return true;
    }
  }

  // Same guards as /agent/v2/stream: replacing the SDK or plugin tree under a
  // running Loop step would launch its CLI from a half-installed package. The
  // updater's own busy check catches a run that is already active; this closes
  // the opposite race, a run that starts while the update is installing.
  if (sdkUpdating()) {
    sendJSON(res, 503, { error: { code: 'SDK_UPDATING', message: 'The Claude Agent SDK is being updated — try again in a moment.' } });
    return true;
  }
  if (pluginUpdating()) {
    sendJSON(res, 503, { error: { code: 'PLUGIN_UPDATING', message: 'A plugin is being updated — try again in a moment.' } });
    return true;
  }
  // API 181: refused here, before any run state exists; the channel itself opens just before the run (below).
  if (typeof body.checkChannel === 'string' && checkChannelInUse(userId, body.checkChannel)) {
    sendJSON(res, 409, { error: { code: 'CHECK_CHANNEL_IN_USE', message: 'That checkChannel is already in use by another run' } });
    return true;
  }
  // One controller for both ways a run ends early: the timeout, and the
  // client going away (Loop Stop / app quit). `abortController` is the shape
  // the SDK needs to kill its CLI subprocess.
  // The member's cap is checked before the run row, the timer or the engine start. The slot is given back in the finally,
  // so every exit (answer, error, timeout, client gone) frees it.
  const releaseLoopSlot = claimLoopRunSlot(userId, deps.maxLoopRuns ?? config.maxLoopRuns);
  if (!releaseLoopSlot) {
    sendJSON(res, 429, { error: { code: 'BUSY', message: 'You already have the maximum number of Loop agent runs in progress. Try again when one finishes.' } });
    return true;
  }
  const ac = new AbortController();
  const turnId = randomUUID();
  // agent.db run row (plan 2.5): run_id = turnId. Closed once, in the finally.
  let agentRun;
  try {
    agentRun = beginAgentRun(userId, { runId: turnId, source: 'loop', engine: 'loop', provider: meteredProvider, model: model ?? null });
  } catch (err) {
    // Nothing else holds the slot yet, so a failure here must not leave it taken for good.
    releaseLoopSlot();
    throw err;
  }
  let runOut = null;          // a finished run's output, or a cut-off run's partial usage
  let runStatus = 'error';
  let runErrorCode = null;
  let timedOut = false;
  // The step's limit; it stands still while a run-checks ask is out (that time is the checks', not the agent's).
  const fire = () => { timedOut = true; ac.abort(); };
  let deadline = Date.now() + timeoutMs;
  let timer = setTimeout(fire, timeoutMs);
  let asksOut = 0;
  let leftAtPause = 0;
  let ended = false;
  const pauseTimer = () => { if (asksOut++ === 0) { clearTimeout(timer); leftAtPause = Math.max(0, deadline - Date.now()); } };
  const resumeTimer = () => { if (--asksOut === 0 && !ended && !ac.signal.aborted) { deadline = Date.now() + leftAtPause; timer = setTimeout(fire, leftAtPause); } };
  onClientDisconnect(req, res, () => ac.abort());
  // Counted for GET /kb/agent-sdk's busy summary: the SDK updater must not run under it.
  const endBusy = beginLoopRun();

  // R-034 #13: a Loop can run for hours. The engine re-reads this before every tool call and aborts
  // the step when the grant or cap no longer allows model.exec on this project.
  const authorityCheck = () => {
    const decision = authorizeAction(getDb(), userId, 'model.exec', { projectId });
    return decision.ok
      ? { ok: true }
      : { ok: false, message: 'Your team or project access changed during this run; it was stopped.' };
  };
  // Opened inside the run's try, so its finally always closes it.
  let checks = null;
  try {
    checks = typeof body.checkChannel === 'string' ? openCheckChannel(userId, body.checkChannel) : null;
    const out = await runAgent({
      message: body.message,
      skills,
      root: rootCheck.root,
      extraRoots: extraCheck.roots,
      userId,
      language,
      model,
      provider,
      writeScope,
      denyWrite,
      readOnly,
      ...(planOnly ? { planOnly } : {}),
      authorityCheck,
      projectId,
      remainingRunUsd,
      abortController: ac,
      // The same auth ladder as /agent/v2/stream: vault key → env key →
      // the operator's ambient `claude login`.
      allowAmbientAuth: true,
      ...(outputSchema ? { outputSchema } : {}),
      ...(checks ? { runChecks: (ms) => { pauseTimer(); return checks.ask(ms).finally(resumeTimer); } } : {}),
    });
    // Metered first: a run cut off by the timeout or a disconnect still spent tokens.
    // A run whose stream just ENDS after an abort (no exception) has no result
    // subtype either; name the cut-off so it is not recorded as "unknown".
    meterRun(userId, {
      ...out,
      resultSubtype: out.resultSubtype ?? (timedOut ? 'timeout' : (ac.signal.aborted ? 'aborted' : null)),
    }, model, turnId, meteredProvider, projectId);
    runOut = out;
    runStatus = timedOut ? 'aborted' : (ac.signal.aborted ? 'cancelled' : 'ok');
    if (ac.signal.aborted && !timedOut) return true; // client gone — nobody to answer
    if (timedOut) {
      sendJSON(res, 504, { error: { code: 'AGENT_RUN_TIMEOUT', message: `The agent run exceeded ${timeoutMs} ms`, ...usageDetails(runOut.usage) } });
      return true;
    }
    sendJSON(res, 200, {
      reply: out.reply,
      changedPaths: out.changedPaths,
      changedExtraPaths: out.changedExtraPaths ?? [],
      createdPaths: out.createdPaths ?? [],
      usage: out.usage,
      resolvedSkills: out.resolvedSkills,
      unresolvedSkills: out.unresolvedSkills,
      truncatedSkills: out.truncatedSkills,
      ran: out.ran,
      resultSubtype: out.resultSubtype,
      denied: out.denied,
      // Set with resultSubtype 'no_progress' (llm_agent/sdk/loop-progress.mjs).
      ...(out.noProgressReason ? { noProgressReason: out.noProgressReason } : {}),
      ...(outputSchema ? { structured: out.structured ?? null } : {}),
      ...(out.structuredError ? { structuredError: out.structuredError } : {}),
    });
  } catch (err) {
    // A cut-off run still reports what it spent before it was stopped.
    // Why it was cut off, so "hit the cap" and "timed out" can be told apart later.
    const cutOffReason = timedOut ? 'timeout' : (ac.signal.aborted ? 'aborted' : 'error');
    if (err?.partialUsage) meterRun(userId, { ...err.partialUsage, ran: true, resultSubtype: cutOffReason }, model, turnId, meteredProvider, projectId);
    runOut = err?.partialUsage ? { usage: err.partialUsage } : null;
    runStatus = timedOut ? 'aborted' : (ac.signal.aborted ? 'cancelled' : 'error');
    runErrorCode = err?.code || 'ENGINE_ERROR';
    if (timedOut) {
      sendJSON(res, 504, { error: { code: 'AGENT_RUN_TIMEOUT', message: `The agent run exceeded ${timeoutMs} ms`, ...usageDetails(runOut?.usage) } });
    } else if (ac.signal.aborted) {
      // Client disconnected mid-run; the socket is gone.
    } else if (PROVIDER_ERROR_CODES.has(err?.code)) {
      sendJSON(res, 400, { error: { code: err.code, message: err.message } });
    } else if (err?.code === 'NO_KEY') {
      sendJSON(res, 503, { error: { code: 'NO_KEY', message: err.message, ...usageDetails(runOut?.usage) } });
    } else if (err?.code === 'BUDGET_UNAVAILABLE') {
      sendJSON(res, 503, { error: { code: 'BUDGET_UNAVAILABLE', message: err.message, ...usageDetails(runOut?.usage) } });
    } else {
      process.stderr.write(`[loop-agent] run failed: ${err?.message || err}\n`);
      sendJSON(res, 502, {
        error: { code: 'INTERNAL_ERROR', message: `The Loop agent run failed: ${err?.message || err}`, ...usageDetails(runOut?.usage) },
      });
    }
  } finally {
    ended = true;
    clearTimeout(timer);
    endBusy();
    releaseLoopSlot();
    checks?.close();
    agentRun.finish({
      ...runTotals(runOut?.usage),
      status: runStatus,
      toolCalls: Array.isArray(runOut?.toolEvents) ? runOut.toolEvents.length : 0,
      stopReason: runOut?.resultSubtype ?? null,
      errorCode: runStatus === 'error' ? runErrorCode : null,
    });
  }
  return true;
}

// POST /kb/loop/checks/next { channel } → { check: { id } | null }: the app's long poll for the run-checks tool's asks.
async function handleChecksNext(req, res, userId, deps = {}) {
  const body = parseJSON(await readBody(req, 4096));
  if (!body || typeof body.channel !== 'string' || !CHECK_CHANNEL_RE.test(body.channel)) return validationError(res, 'channel must be 16 to 64 letters, digits, _ or -');
  if (enforceRouteAuthority(getDb(), req, res)) return true;
  // A client that goes away must release the long poll, not keep a server waiter for up to 20 s.
  const ac = new AbortController();
  onClientDisconnect(req, res, () => ac.abort());
  const check = await nextCheck(userId, body.channel, deps.checkWaitMs ?? CHECK_POLL_WAIT_MS, ac.signal);
  if (ac.signal.aborted) return true;
  if (check === 'unknown') { sendJSON(res, 404, { error: { code: 'CHECK_CHANNEL_UNKNOWN', message: 'No agent run is using that channel' } }); return true; }
  sendJSON(res, 200, { check });
  return true;
}

// POST /kb/loop/checks/result { channel, id, ok, exitCode?, output? } → { ok: true }: the app's answer to one ask.
async function handleChecksResult(req, res, userId) {
  const body = parseJSON(await readBody(req, 256 * 1024));
  if (!body || typeof body.channel !== 'string' || !CHECK_CHANNEL_RE.test(body.channel)) return validationError(res, 'channel must be 16 to 64 letters, digits, _ or -');
  if (typeof body.id !== 'string' || body.id.length > 64 || typeof body.ok !== 'boolean') return validationError(res, 'id (string) and ok (boolean) are required');
  if (body.exitCode != null && !Number.isInteger(body.exitCode)) return validationError(res, 'exitCode must be an integer');
  if (body.output != null && typeof body.output !== 'string') return validationError(res, 'output must be a string');
  if (enforceRouteAuthority(getDb(), req, res)) return true;
  if (!answerCheck(userId, body.channel, body.id, body)) { sendJSON(res, 404, { error: { code: 'CHECK_UNKNOWN', message: 'That check has ended or was already answered' } }); return true; }
  sendJSON(res, 200, { ok: true });
  return true;
}

// POST /kb/loop/sync-base { worktree, branch, provider, repo, base } → { base: 'origin/<base>', commit }.
// Fetches the base branch with the user's git credentials so a loop restarted after its MR merged is cut from the
// real base (the desktop host's git has no credentials). Same worktree/origin proof as the ship route; nothing is pushed.
async function handleSyncBase(req, res, { userId } = {}, deps = {}) {
  if (!verifyBusHostProof(req)) return shipFail(res, 403, 'HOST_PROOF_REQUIRED', 'This route is for the desktop app only');
  const v = parseSyncBody(parseJSON(await readBody(req, SHIP_BODY_LIMIT)));
  if (v.error) return shipFail(res, 400, 'VALIDATION_FAILED', v.error);
  const projectId = projectIdForFolder(getDb(), v.worktree);
  const hubRefusal = hubFolderRefusal(v.worktree, projectId);
  if (hubRefusal) return shipFail(res, hubRefusal.status, hubRefusal.code, hubRefusal.message);
  if (enforceRouteAuthority(getDb(), req, res)) return true;
  if (projectId) {
    const decision = authorizeAction(getDb(), userId, 'external.read', { projectId, req });
    if (!decision.ok) return shipFail(res, decision.status, decision.code, decision.message);
  }
  let engine;
  try { engine = await loadLoopEngine(); } catch { return shipFail(res, 502, 'INTERNAL_ERROR', 'The Loop engine could not be loaded'); }
  const rootCheck = (deps.validateRoot ?? engine.validateLoopRepoRoot)(userId, v.worktree);
  if (!rootCheck.ok || !isFactoryWorktree(rootCheck.root, v.branch)) {
    return shipFail(res, 400, 'invalid_worktree', 'This is not a Loop worktree of a repository on your allow-list.');
  }
  try { await assertSafeBaseBranch(rootCheck.root, v.base); } catch { return shipFail(res, 400, 'VALIDATION_FAILED', 'base is not a valid branch name'); }
  const originOk = await (deps.originMatchesRepo ?? originMatchesRepo)(rootCheck.root, v.provider, v.repo);
  if (!originOk) return shipFail(res, 400, 'VALIDATION_FAILED', 'The repository origin does not match the target repo on the chosen provider.');
  try {
    const commit = await fetchBase(rootCheck.root, v.base);
    sendJSON(res, 200, { base: `origin/${v.base}`, commit });
  } catch {
    return shipFail(res, 502, 'fetch_failed', 'The base branch could not be fetched. Check your git credentials and network.');
  }
  return true;
}

// POST /kb/loop/close-superseded { url, supersededBy } → { closed, reason? }.
// The desktop closes a PR/MR whose work the Factory redid on the current base (it conflicted), after the new one is open.
// Host proof, write authority and the push switch apply as for ship; the vaulted token is used and never returned.
async function handleCloseSuperseded(req, res, { userId } = {}, deps = {}) {
  if (!verifyBusHostProof(req)) return shipFail(res, 403, 'HOST_PROOF_REQUIRED', 'This route is for the desktop app only');
  const b = parseJSON(await readBody(req, 16 * 1024));
  const ok = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_SHIP_STATUS_URL_CHARS;
  if (!b || typeof b !== 'object' || !ok(b.url) || !ok(b.supersededBy)) return shipFail(res, 400, 'VALIDATION_FAILED', 'url and supersededBy are required');
  if (enforceRouteAuthority(getDb(), req, res)) return true;
  const decision = authorizeAction(getDb(), userId, 'external.write', { req });
  if (!decision.ok) return shipFail(res, decision.status, decision.code, decision.message);
  // The provider comes from the same parser closeSuperseded uses, so the token, the push switch and the host always agree.
  const provider = requestRef(b.url)?.provider;
  if (!provider) return shipFail(res, 400, 'VALIDATION_FAILED', 'url must be a github.com pull request or a gitlab.com merge request');
  const pushOff = pushOffMessage(pushOffProviders(userId), provider);
  if (pushOff) return shipFail(res, 403, 'PUSH_DISABLED', pushOff);
  const token = getSecret(getDb(), userId, `${provider}.token`);
  if (!token) return shipFail(res, 400, `${provider.toUpperCase()}_TOKEN_MISSING`, `Add a ${SHIP_PROVIDER_NAME[provider]} token in Settings → Built-in keys first.`);
  try {
    sendJSON(res, 200, await (deps.closeSuperseded ?? closeSuperseded)({ url: b.url, supersededBy: b.supersededBy, token }));
  } catch (err) {
    if (err?.code === 'invalid_request') return shipFail(res, 400, 'VALIDATION_FAILED', err.message);
    return shipFail(res, 502, 'provider_error', 'The request could not be closed.');
  }
  return true;
}

// POST /kb/loop/lint-commit { worktree, message, paths } → { committed, files }.
// Commits the Factory baseline's lint auto-fix as its own `style:` commit in the run's branch. Same host proof and
// worktree proof as the ship route; the message must be a lint-fix subject, so this route cannot make another commit.
// Nothing is pushed: Ship pushes the branch later.
async function handleLintCommit(req, res, { userId } = {}, deps = {}) {
  if (!verifyBusHostProof(req)) return shipFail(res, 403, 'HOST_PROOF_REQUIRED', 'This route is for the desktop app only');
  const v = parseLintCommitBody(parseJSON(await readBody(req, SHIP_BODY_LIMIT)));
  if (v.error) return shipFail(res, 400, 'VALIDATION_FAILED', v.error);
  const projectId = projectIdForFolder(getDb(), v.worktree);
  const hubRefusal = hubFolderRefusal(v.worktree, projectId);
  if (hubRefusal) return shipFail(res, hubRefusal.status, hubRefusal.code, hubRefusal.message);
  if (enforceRouteAuthority(getDb(), req, res)) return true;
  if (projectId) {
    const decision = authorizeAction(getDb(), userId, 'external.write', { projectId, req });
    if (!decision.ok) return shipFail(res, decision.status, decision.code, decision.message);
  }
  let engine;
  try { engine = await loadLoopEngine(); } catch { return shipFail(res, 502, 'INTERNAL_ERROR', 'The Loop engine could not be loaded'); }
  const rootCheck = (deps.validateRoot ?? engine.validateLoopRepoRoot)(userId, v.worktree);
  const branch = rootCheck.ok ? await currentBranch(rootCheck.root) : '';
  if (!rootCheck.ok || !isFactoryWorktree(rootCheck.root, branch)) {
    return shipFail(res, 400, 'invalid_worktree', 'This is not a Loop worktree of a repository on your allow-list.');
  }
  try {
    sendJSON(res, 200, await commitLintFix(rootCheck.root, v.message, v.paths));
  } catch {
    return shipFail(res, 502, 'commit_failed', 'The lint fix could not be committed.');
  }
  return true;
}

// POST /kb/loop/ship: the Factory's only push, from a user click in the desktop Loop screen.
// Body { worktree, branch, provider: 'github'|'gitlab', repo, base, title, body?, patchId }
// → { url, commit, reused }. Commit + secret scan + push happen BEFORE any provider call, so a
// refused scan or push never opens a PR/MR. A second ship reuses the open PR/MR.
const SHIP_BODY_LIMIT = 64 * 1024;
const SHIP_STATUS = Object.freeze({
  invalid_worktree: 400, diff_changed: 409, secret_detected: 422, push_rejected: 409, push_auth_failed: 409, push_unreachable: 502, commit_failed: 500, provider_error: 502, fetch_failed: 502, lease_rejected: 409,
});
const SHIP_PROVIDER_NAME = Object.freeze({ github: 'GitHub', gitlab: 'GitLab' });

function shipFail(res, status, code, message, details = null) {
  sendJSON(res, status, { error: { code, message, ...(details ?? {}) } });
  return true;
}

async function handleLoopShip(req, res, { userId } = {}, deps = {}) {
  // Desktop only (bus host proof), like routes/issue-writes.mjs: this route uses the vaulted token.
  if (!verifyBusHostProof(req)) return shipFail(res, 403, 'HOST_PROOF_REQUIRED', 'This route is for the desktop app only');
  const v = parseShipBody(parseJSON(await readBody(req, SHIP_BODY_LIMIT)));
  if (v.error) return shipFail(res, 400, 'VALIDATION_FAILED', v.error);
  // The title and body go to a third party: a secret in them is refused (the rule name only, never the text), and
  // @ mentions are defused so the request cannot ping people, and a line starting with "/" cannot run as a GitLab
  // quick action (the description is model-written review text).
  if (scanShipText(v.title, v.body)) return shipFail(res, 400, 'secret_detected', 'The title or description appears to contain a secret. Remove it, then Ship again.');
  v.title = neutraliseMentions(v.title);
  v.body = neutraliseShipText(v.body);
  const projectId = projectIdForFolder(getDb(), v.worktree);
  const hubRefusal = hubFolderRefusal(v.worktree, projectId);
  if (hubRefusal) return shipFail(res, hubRefusal.status, hubRefusal.code, hubRefusal.message);
  if (enforceRouteAuthority(getDb(), req, res)) return true;
  if (projectId) {
    const decision = authorizeAction(getDb(), userId, 'external.write', { projectId, req });
    if (!decision.ok) return shipFail(res, decision.status, decision.code, decision.message);
  }
  let engine;
  try { engine = await loadLoopEngine(); } catch { return shipFail(res, 502, 'INTERNAL_ERROR', 'The Loop engine could not be loaded'); }
  const validateRoot = deps.validateRoot ?? engine.validateLoopRepoRoot;
  const rootCheck = validateRoot(userId, v.worktree);
  if (!rootCheck.ok || !isFactoryWorktree(rootCheck.root, v.branch)) {
    return shipFail(res, 400, 'invalid_worktree', 'This is not a Factory run worktree of a repository on your allow-list.');
  }
  try { await assertSafeBaseBranch(rootCheck.root, v.base); } catch { return shipFail(res, 400, 'VALIDATION_FAILED', 'base is not a valid branch name'); }
  // The push goes to the worktree repo's `origin`; the PR/MR goes to `v.repo`. They must be the same repository.
  const originOk = await (deps.originMatchesRepo ?? originMatchesRepo)(rootCheck.root, v.provider, v.repo);
  if (!originOk) return shipFail(res, 400, 'VALIDATION_FAILED', 'The repository origin does not match the target repo on the chosen provider.');
  const pushOff = pushOffMessage(pushOffProviders(userId), v.provider);
  if (pushOff) return shipFail(res, 403, 'PUSH_DISABLED', pushOff);
  const name = SHIP_PROVIDER_NAME[v.provider];
  const token = getSecret(getDb(), userId, `${v.provider}.token`);
  if (!token) return shipFail(res, 400, `${v.provider.toUpperCase()}_TOKEN_MISSING`, `Add a ${name} token in Settings → Built-in keys first.`);
  // A baseline lint auto-fix is its own commit in this branch: the MR says so, so a reviewer knows why it is there.
  const lintNote = await lintStyleNote(rootCheck.root, v.branch);
  if (lintNote) v.body = v.body ? `${v.body}\n\n${lintNote}` : lintNote;
  let commit;
  let secretOverride = null;
  try {
    // Only when the caller names the loop's previous MR AND the provider itself says it merged from this branch, the first
    // push of the restarted branch may replace that merged head (and only that head); otherwise it is fast-forward only.
    const leaseSha = v.mergedMr && v.branch.startsWith('loop/') ? await (deps.mergedHeadOf ?? mergedHeadOf)(v.provider, v.repo, v.branch, v.mergedMr, token) : null;
    ({ commit, secretOverride } = await commitAndPush({ worktree: rootCheck.root, branch: v.branch, message: v.title, patchId: v.patchId, allowSecret: v.allowSecret, leaseSha, providerName: SHIP_PROVIDER_NAME[v.provider], provider: v.provider, repo: v.repo, token }));
  } catch (err) {
    const known = Object.hasOwn(SHIP_STATUS, err?.code);
    return shipFail(res, known ? SHIP_STATUS[err.code] : 500, known ? err.code : 'commit_failed', known ? err.message : 'The commit could not be made.', err?.details ? { details: err.details } : null);
  }
  let url = null;
  let reused = false;
  try {
    url = await findOpenRequest(v.provider, v.repo, v.branch, token);
    reused = Boolean(url);
    if (!url && v.provider === 'github') {
      url = (await createDraftPr({ ghRepo: v.repo, ghToken: token, title: v.title, head: v.branch, base: v.base, body: v.body }))?.html_url;
    } else if (!url) {
      url = (await createDraftMr({ glProject: v.repo, glToken: token, title: v.title, source: v.branch, target: v.base, body: v.body })).url;
    }
  } catch {
    url = null;
  }
  if (!isProviderWebUrl(v.provider, url)) {
    // Fixed text: createDraftPr's error carries (redacted) provider text, which never reaches the client.
    return shipFail(res, 502, 'provider_error', `The branch was pushed, but ${name} did not open the request. Check the token and the base branch, then Ship again.`);
  }
  sendJSON(res, 200, { url, commit, reused, ...(secretOverride ? { secretOverride } : {}) });
  return true;
}
