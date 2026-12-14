// /agent/v2/* — the public HTTP surface of the v2 chat engine (the
// Agent-SDK-powered successor of the CLI loop behind the Mac chat). The wire
// contract is pinned by tests/agent-v2-routes.test.mjs.
//
// Three endpoints, all JWT-authenticated (req.user is attached by the
// global auth middleware before dispatch reaches here):
//   POST   /agent/v2/stream   one chat turn → SSE event stream
//   POST   /agent/v2/decision answers a parked AskUserQuestion approval
//   DELETE /agent/v2/session  drops the chat→SDK-session mapping (+ SDK
//                             transcript files, best-effort)
//
// Contract (mirrors the sibling route modules):
//   handleAgentV2Routes(req, res, deps) → Promise<boolean>
//     true  = route handled (response written)
//     false = not an /agent/v2/* request — caller continues dispatch
// The `deps` seam ({ runTurn }) is how the tests fake the engine;
// production always runs the real runAgentV2Turn, loaded lazily (below).

import { AGENT_SDK_PROVIDER } from '../llm_agent/sdk/constants.mjs';
import { deleteSdkTranscripts } from '../llm_agent/sdk/transcripts.mjs';
import { taskTurnResponse, makeTaskProgressEmitter } from '../llm_agent/tasks/task-session-context.mjs';
import { answerDecision, abortDecisionsForSession } from '../llm_agent/sdk/decisions.mjs';
import { classifyCodeAssistMode, quickMode, MODES, AUTO_READ_ONLY, clampToReadOnly, isAutoContinueTurn } from '../llm_agent/modes/mode-classify.mjs';
import { restrictsTools } from '../llm_agent/modes/mode-personas.mjs';
import { buildPerUserSkillSet } from '../llm_agent/skills/registry.mjs';
import { expandSlashCommand } from '../plugins/loader.mjs';
import { getDb } from '../kb/db.mjs';
import { beginChatTurn } from '../core/agent-busy.mjs';
import { getMember, hubClampedMember } from '../kb/members.mjs';
import { deleteContinuation } from '../kb/chat-continuations.mjs';
import { deleteSessionMemory } from '../kb/session-memory.mjs';
import { clearChatMessages } from '../kb/chat-sessions.mjs';
import {
  getOrCreateAgentSession,
  markAgentSessionUsed,
  markAgentSessionProvider,
  providerChangedSince,
  deleteAgentSession,
} from '../kb/agent-sessions.mjs';
import { recordUsage, pickMainModelRow, newTurnTokenTotals, countTurnTokens, chargeUsageToProject, usedUsdMonth, usdCapForModel, estimateTurnCostUsd } from '../kb/usage.mjs';
import { usedUsdMonthForProject } from '../kb/project-usage.mjs';
import { effectiveProjectGrant, getProject, getProjectMember, projectIdForFolder } from '../kb/projects.mjs';
import { authorizeAction } from '../server/route-authority.mjs';
import { randomUUID } from 'node:crypto';
import { hostApprovalEnabled, verifyRequestApproval, bypassForbiddenOrigin, bypassGrants, CHAT_ID_RE, bypassPurpose } from '../core/host-approval.mjs';
import { recordAudit } from '../server/audit.mjs';
import { createToolAccounting } from '../llm_agent/sdk/tool-accounting.mjs';
import { createNoticeEffects } from '../llm_agent/sdk/notice-effects.mjs';
import { recordToolEvents } from '../kb/tool-events.mjs';
import { recordTurnComposition } from '../kb/turn-composition.mjs';
import { beginAgentRun, runTotals } from '../kb/agent-runs.mjs';
import { isSdkUpdating } from '../llm_agent/sdk/updater.mjs';
import { isPluginUpdating } from '../plugins/claude-update.mjs';
import { sendJSON, readBody, parseJSON, readJsonObjectOr400, onClientDisconnect } from '../core/utils.mjs';
import { recordAgentTurnPhase } from '../server/metrics.mjs';
import { logger } from '../core/logger.mjs';
import { emitOsEvent } from '../core/os-events.mjs';
import { openTurnReplay, listRunningTurns, attachTurnReplay } from './turn-replay.mjs';
import { extensionChatWorkspace } from '../core/extension-chat-workspace.mjs';
import {
  beginRouteTurn, createRouteTurn, routeSwitchNotice, runAdapterTurn, isAdapterProvider, sendRouteRefusal,
  handleRouteGet, handleRoutePut, handleRouteHistory,
} from './agent-v2-router.mjs';
import { RouteError, deleteRoute, setHandoffPointer, recordRouteEvent, commitTurnUsage } from '../kb/chat-route.mjs';
import { runTalkTurn } from './host-api/talk.mjs';
import { resolveTier } from '../providers/tier-routing.mjs';
import { buildHandoff } from '../providers/handoff.mjs';
import { planContinuation } from '../providers/continuation.mjs';
import { runClaude } from '../providers/runtime.mjs';
import { getCustomProvider } from '../server/custom-providers.mjs';
import { routerEnabled, routerCapEnabled } from '../core/router-flags.mjs';
import { config } from '../core/config.mjs';
import { Semaphore } from '../core/semaphore.mjs';
import { listMcpPluginsWithState } from '../mcp/state.mjs';
import { mcpServerDef } from '../connectors/mcp-connector-defs.mjs';
import { refreshStaleMcpTokens } from '../connectors/mcp-client.mjs';

const log = logger.child({ component: 'agent-v2' });

// --- Lazy engine ---------------------------------------------------------------
//
// engine.mjs imports the Agent SDK and the whole engine graph (~200 ms of
// module loading, measured). router.mjs imports this module statically, so a
// static engine import put that cost on every server boot before /health could
// answer. The engine is imported on the first turn instead — and server.mjs
// prewarms it right after listen (prewarmAgentEngine), so in practice the first
// turn does not pay it either.
//
// Memoised; a REJECTED import clears the memo so a transient failure (a
// half-finished SDK update on disk, say) is retried on the next turn instead
// of failing every turn until restart.
const importEngine = () => import('../llm_agent/sdk/engine.mjs');
let engineImporter = importEngine;
let enginePromise = null;

/** The engine module, imported once. Rejects (without memoising) on failure. */
export function loadAgentEngine() {
  enginePromise ??= Promise.resolve()
    .then(() => engineImporter())
    .catch((err) => { enginePromise = null; throw err; });
  return enginePromise;
}

/** Tests only: swap the importer (null = the real one) and forget the memo. */
export function __setEngineImporterForTest(fn) {
  engineImporter = fn ?? importEngine;
  enginePromise = null;
}

// The production `runTurn`. It awaits the import INSIDE the route's turn
// try/catch, so an import failure ends the stream with the same terminal
// ENGINE_ERROR event as any other engine failure.
//
// Test seam for the token bench (scripts/token-bench.mjs --fake): with
// LLMIDE_BENCH_FAKE=1 a turn goes to llm_agent/sdk/bench-fake-engine.mjs, which
// makes no model call and never loads the SDK. The switch needs BOTH the env
// var AND the `--bench-fake` argv flag (the Mac app never passes the flag, and
// it also strips LLMIDE_BENCH_FAKE from the child env), and it is refused under
// NODE_ENV=production.
export function benchFakeEngineEnabled(env = process.env, argv = process.argv) {
  return env.LLMIDE_BENCH_FAKE === '1'
    && argv.includes('--bench-fake')
    && env.NODE_ENV !== 'production';
}

export async function runEngineTurn(args) {
  if (benchFakeEngineEnabled()) {
    const { runBenchFakeTurn } = await import('../llm_agent/sdk/bench-fake-engine.mjs');
    return runBenchFakeTurn(args);
  }
  const { runAgentV2Turn } = await loadAgentEngine();
  await refreshSignedInMcpServers(args?.userId, { mode: args?.mode });
  return runAgentV2Turn(args);
}

// The engine hands MCP servers a static Authorization header (mcp/mcp-config.mjs), so a sign-in about to expire is
// refreshed before the turn. Only tokens near expiry cost a network call; the wait is capped so a slow authorization
// server delays the turn by at most this, and then the server reports its own auth failure.
const MCP_REFRESH_BUDGET_MS = 10_000;

export async function refreshSignedInMcpServers(userId, { mode, refresh = refreshStaleMcpTokens, budgetMs = MCP_REFRESH_BUDGET_MS } = {}) {
  if (!userId || (typeof mode === 'string' && restrictsTools(mode))) return;
  try {
    const defs = listMcpPluginsWithState(userId).plugins
      .filter((p) => p.enabled && p.consented).map(mcpServerDef).filter(Boolean);
    if (!defs.length) return;
    let timer;
    await Promise.race([
      refresh(getDb(), userId, defs),
      new Promise((r) => { timer = setTimeout(r, budgetMs); timer.unref?.(); }),
    ]);
    clearTimeout(timer);
  } catch (err) {
    log.warn('mcp_token_refresh_failed', { error: String(err?.message || err).slice(0, 120) });
  }
}

/**
 * Imports the engine ahead of the first turn. Never throws: a failure is
 * logged and the memo is already cleared, so the first real turn retries.
 * @returns {Promise<{ ok: boolean, ms: number }>}
 */
export async function prewarmAgentEngine({ log: out = log } = {}) {
  const started = performance.now();
  try {
    await loadAgentEngine();
    const ms = Math.round(performance.now() - started);
    out.info('engine_prewarmed', { ms });
    return { ok: true, ms };
  } catch (err) {
    const ms = Math.round(performance.now() - started);
    out.warn('engine_prewarm_failed', { ms, error: err?.message || String(err) });
    return { ok: false, ms };
  }
}

// Mirrors buildEngineOptions' mode default so the mode_set echo reports
// what actually ran. Keep the two in sync.
const DEFAULT_MODE = 'execute';

// Permission settings a client may send (the Mac chat's Manual / Bypass
// chip). Validated here rather than in the engine so an unknown string can
// never be mistaken for one of them — it degrades to the server's own policy.
// 'ask' / 'accept-edits' / 'bypass' mirror Claude Code's modes; 'manual' is
// the pre-rename spelling of 'ask', still sent by older Mac builds.
const PERMISSION_MODES = new Set(['ask', 'accept-edits', 'bypass', 'manual']);

// Leading-slash plugin commands expand exactly like the legacy loop
// (the removed classic route): the enabled command set for THIS user,
// then template expansion before the turn runs. Default seam so tests can
// pin the route contract without plugin state on disk.
function expandUserSlashCommand(message, userId) {
  const { commands: userCommands } = buildPerUserSkillSet(userId);
  return expandSlashCommand(message, userCommands);
}

// One v2 turn at a time per (user, chat session): `agent_sessions` has no
// row-level lock, so two overlapping streams for the same chat would both
// read the same `sdk_session_id` and call `resume:` on it concurrently — the
// SDK has no defined behavior for resuming one session from two callers at
// once. In-process Set is sufficient (single Node server, single writer);
// a second request for a key already running is rejected fast, before any
// session-row or engine work, rather than raced.
const inFlightChatSessions = new Set();

/** Chat turns running right now — an SDK update refuses to start while any are. */
export function activeTurnCount() {
  return inFlightChatSessions.size;
}

function chatSessionLockKey(userId, chatSessionId) {
  return `${userId}:${chatSessionId}`;
}

// One process-wide cap on in-flight turns (LLMIDE_MAX_TURNS, default 8). The providers CLI has its own
// 6-slot semaphore; this one covers every engine turn, the Host API's in-process turns included. A turn
// that cannot get a slot within TURN_QUEUE_MS is refused 429 BUSY before the engine starts, so it never
// writes a usage row. A queued acquire that arrives after the refusal hands its slot straight back.
const TURN_QUEUE_MS = 30_000;
const turnSlots = new Semaphore(config.maxConcurrentTurns, { maxQueue: Math.max(16, config.maxConcurrentTurns * 2) });

function acquireTurnSlot(queueMs) {
  return turnSlots.acquire(queueMs).then(() => true, () => false);
}

/** Test hook: holds one global turn slot until the returned release() runs (the LLMIDE_MAX_TURNS gate). */
export async function holdTurnSlotForTests() {
  await turnSlots.acquire();
  return () => turnSlots.release();
}

// The abort controller of each chat's in-flight turn, by the same lock key —
// what POST /agent/v2/cancel reaches. A turn the client has lost track of
// (its Stop still unwinding, or a stream the app no longer holds) otherwise
// kept the lock until it ran to completion, and every message sent to that
// chat meanwhile was refused with TURN_IN_PROGRESS — minutes, with no way
// out: the app showed the chat as idle, so there was no Stop to press.
const inFlightAborts = new Map();

// Who owns each in-flight turn and when it started, by the same lock key.
// Read-only view for GET /kb/os/state (listInFlightChatTurns).
const inFlightTurns = new Map();

/**
 * This user's chat turns running right now (read-only). Entries of other
 * users are never returned: the owner is compared, not parsed from the key.
 */
/** True while any user's v2 chat turn runs (the agent.db compact guard). */
export function anyChatTurnInFlight() {
  return inFlightTurns.size > 0;
}

/** True while this user's v2 turn runs on `chatSessionId` (the purge routes refuse a busy chat). */
export function isChatTurnInFlight(userId, chatSessionId) {
  for (const turn of inFlightTurns.values()) {
    if (turn.userId === userId && turn.chatSessionId === chatSessionId) return true;
  }
  return false;
}

export function listInFlightChatTurns(userId) {
  const out = [];
  for (const turn of inFlightTurns.values()) {
    if (turn.userId !== userId) continue;
    out.push({ chatSessionId: turn.chatSessionId, startedAt: new Date(turn.startedAt).toISOString() });
  }
  return out.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
}

// The 409 both lock checks in handleV2Stream answer with — one body so the
// early probe and the authoritative check can never drift apart.
//
// Refunds the request's rate-limit token (attached by server.mjs's limiter,
// which runs before routing). A 409 is a refusal, not a turn: the Mac client
// replays it up to four times after Stop while the previous SDK subprocess
// unwinds, and each replay was charged against the `llm` bucket (capacity 3,
// refill 1/30 s). The retries alone emptied it, so the user's next genuine
// turn — the one the retries were waiting to send — was met with a 429 and
// a half-minute lockout. The early probe below already spares a refused
// retry the classifier's LLM call; this spares it the token too.
function turnInProgressRefusal() {
  return {
    code: 'TURN_IN_PROGRESS', status: 409, refund: true,
    message: 'A turn is already in progress for this chat session',
  };
}


// The ledger rows one v2 turn writes. With the SDK's per-model totals
// (`usageTotals.byModel`, from result.modelUsage) each model gets its own row
// under its own name — the main model carries the turn; any other model the
// query used (a subagent, the CLI's internal helper calls) is metered as
// '/agent/v2/stream:internal' so its tokens are neither lost nor priced as
// the main model's. Without byModel (older SDK, a crashed result) it is the
// single summed row it always was.
export function ledgerRowsForTurn(meteredModel, usageTotals) {
  const byModel = Array.isArray(usageTotals?.byModel) ? usageTotals.byModel : [];
  const row = (u, m, endpoint) => ({
    model: m, endpoint,
    inputTokens: u?.inputTokens, outputTokens: u?.outputTokens,
    cacheReadTokens: u?.cacheReadTokens, cacheCreationTokens: u?.cacheCreationTokens,
  });
  // Round trips and the stop reason describe the WHOLE turn, so they ride the
  // main row only — never the :internal rows, or they would be counted twice.
  const turnInfo = { turns: usageTotals?.turns ?? null, stopReason: usageTotals?.stopReason ?? null };
  if (!byModel.length) {
    return [{ ...row(usageTotals, meteredModel, '/agent/v2/stream'), ...turnInfo, costUsd: usageTotals?.costUsd ?? null }];
  }
  // The main entry: the metered model by name (the SDK may add a suffix such
  // as "[1m]"), else the entry that produced the most output.
  const main = pickMainModelRow(byModel, meteredModel);
  return [
    // The turn's USD cost rides the main row only: the SDK total already includes the internal rows.
    { ...row(main, meteredModel ?? main.model, '/agent/v2/stream'), ...turnInfo, costUsd: usageTotals?.costUsd ?? null },
    ...byModel.filter((m) => m !== main).map((m) => row(m, m.model, '/agent/v2/stream:internal')),
  ];
}

// The chat history a FRESH turn carries (the client's retry after
// SESSION_UNRESUMABLE opens a context-blind SDK session). Ignored otherwise —
// a resumable session already holds its transcript. Only well-formed
// user/assistant turns, each clipped (and marked so); then the first user
// turn — the original request, the anchor the Mac's historyForRequest also
// reserves — plus the newest turns that fit the total.
const HISTORY_TURN_CHARS = 20_000;
const HISTORY_TOTAL_CHARS = 60_000;
export function freshTurnHistory(body) {
  if (body?.fresh !== true || !Array.isArray(body.history)) return [];
  const turns = body.history
    .filter((t) => t && (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string')
    .map((t) => ({
      role: t.role,
      content: t.content.length > HISTORY_TURN_CHARS
        ? `${t.content.slice(0, HISTORY_TURN_CHARS)}\n…(turn clipped)`
        : t.content,
    }));
  let budget = HISTORY_TOTAL_CHARS;
  const anchorIdx = turns.findIndex((t) => t.role === 'user');
  const anchor = anchorIdx >= 0 && turns[anchorIdx].content.length <= budget ? turns[anchorIdx] : null;
  if (anchor) budget -= anchor.content.length;
  const tail = [];
  for (let i = turns.length - 1; i > (anchor ? anchorIdx : -1); i -= 1) {
    if (turns[i].content.length > budget) break;
    budget -= turns[i].content.length;
    tail.unshift(turns[i]);
  }
  return anchor ? [anchor, ...tail] : tail;
}

// The production seams; tests pass their own (see the header).
// The ended-chat summary call: runClaude, or under the token bench's fake engine a metered stand-in (no model call).
async function defaultSummarize(prompt, opts) {
  if (benchFakeEngineEnabled()) {
    const { benchFakeSummary } = await import('../llm_agent/sdk/bench-fake-engine.mjs');
    return benchFakeSummary(prompt, opts);
  }
  return runClaude(prompt, opts);
}

const DEFAULT_DEPS = { runTurn: runEngineTurn, classifyMode: classifyCodeAssistMode, expandSlash: expandUserSlashCommand, summarize: defaultSummarize };

export async function handleAgentV2Routes(req, res, deps = DEFAULT_DEPS) {
  const url = req.url || '';
  if (!url.startsWith('/agent/v2')) return false;

  // Tenancy gate — the dispatcher has already authenticated, but this module
  // is also callable directly (tests); refuse to operate without a user.
  const userId = req.user?.id;
  if (!userId) {
    sendJSON(res, 401, { error: { code: 'AUTH_REQUIRED', message: 'Authenticated user required' } });
    return true;
  }

  if (req.method === 'POST' && url === '/agent/v2/stream') {
    return handleV2Stream(req, res, userId, deps);
  }
  if (req.method === 'POST' && url === '/agent/v2/decision') {
    return handleV2Decision(req, res, userId);
  }
  if (req.method === 'DELETE' && url === '/agent/v2/session') {
    return handleV2SessionDelete(req, res, userId);
  }
  if (req.method === 'POST' && url === '/agent/v2/cancel') {
    return handleV2Cancel(req, res, userId);
  }
  // Session router (K1 P6b): the per-chat provider/model pick and token cap.
  const routePath = url.split('?')[0];
  if (req.method === 'GET' && routePath === '/agent/v2/turns') {
    sendJSON(res, 200, { turns: listRunningTurns(userId) });
    return true;
  }
  if (req.method === 'GET' && routePath === '/agent/v2/turns/stream') {
    return handleV2TurnAttach(req, res, userId);
  }
  if (req.method === 'GET' && routePath === '/agent/v2/session/route') {
    return handleRouteGet(req, res, userId, getDb());
  }
  if (req.method === 'PUT' && routePath === '/agent/v2/session/route') {
    return handleRoutePut(req, res, userId, getDb(), { isChatTurnInFlight });
  }
  if (req.method === 'GET' && routePath === '/agent/v2/session/route/history') {
    return handleRouteHistory(req, res, userId);
  }

  sendJSON(res, 404, { error: { code: 'NOT_FOUND', message: `No agent/v2 route for ${req.method} ${url}` } });
  return true;
}

// Each refusal is a value ({ code, status, message, refund?, route? }) so the HTTP route answers it as JSON
// and startHostTurn throws it as a coded error (io.refuse below).
//
// While Settings → Claude Agent SDK is installing a new version, the
// package on disk is being replaced: a turn started now would launch its
// CLI from a half-installed (or newer) package under this process's old
// SDK code. Refused plainly instead; the update is minutes at most.
// Same reasoning for a Claude-plugin update: the plugin tree and hook trust
// are being rewritten, so a turn started now could see a half-copied plugin.
function updateRefusal() {
  if (isSdkUpdating()) return { code: 'SDK_UPDATING', status: 503, message: 'The Claude Agent SDK is being updated — try again in a moment.' };
  if (isPluginUpdating()) return { code: 'PLUGIN_UPDATING', status: 503, message: 'A plugin is being updated — try again in a moment.' };
  return null;
}

// A session-router refusal (402 SESSION_TOKEN_LIMIT, 503 ROUTE_UNAVAILABLE): answered by sendRouteRefusal.
const routeRefusal = (r) => ({ code: r.code, status: r.status, message: r.message, route: r });

/** The session router's cap probe (402 SESSION_TOKEN_LIMIT), read-only: null when the chat may spend. Off unless LLMIDE_ROUTER=on. */
function routeCapRefusal({ userId, chatSessionId, body }) {
  if (!routerEnabled()) return null;
  try {
    const early = beginRouteTurn({
      db: getDb(), userId, chatSessionId, apply: false, seed: routeSeedFrom(body, userId, getDb()),
      requested: { provider: typeof body.provider === 'string' && body.provider ? body.provider : AGENT_SDK_PROVIDER, model: typeof body.model === 'string' ? body.model : null },
    });
    return early.refusal ? routeRefusal(early.refusal) : null;
  } catch (err) {
    if (err instanceof RouteError) return routeRefusal(err);
    throw err;
  }
}

/** The monthly USD caps, the member's then the project's, read from the ledger. Null when the turn may spend. */
function usdCapRefusal({ userId, member, turnProjectId }) {
  const db = getDb();
  const usdCap = Number(member?.usdCapMonth ?? 0);
  if (usdCap > 0 && usedUsdMonth(db, userId) >= usdCap) {
    recordAudit(db, { userId, action: 'team.deny', outcome: 'denied', detail: { reason: 'usd_cap' } });
    return { code: 'USD_CAP', status: 429, message: 'Monthly USD cap reached' };
  }
  const projectMember = turnProjectId ? getProjectMember(db, userId, turnProjectId) : null;
  const projectCap = Number(projectMember?.usdCapMonth ?? 0);
  const globalCap = Number(member?.usdCapMonth ?? 0);
  if (turnProjectId && projectCap > 0 && (globalCap === 0 || projectCap <= globalCap)
      && usedUsdMonthForProject(db, userId, turnProjectId) >= projectCap) {
    recordAudit(db, { userId, action: 'team.deny', outcome: 'denied', detail: { reason: 'usd_cap' } });
    return { code: 'USD_CAP', status: 429, message: 'Monthly USD cap reached' };
  }
  return null;
}

/** A refusal as a thrown Error carrying its code (and the cap's used/limit), for the in-process callers. */
function refusalError(r) {
  const details = r.route?.used !== undefined ? { details: { used: r.route.used, limit: r.route.limit } } : {};
  return Object.assign(new Error(r.message), { code: r.code, ...details });
}

/** The HTTP io.refuse: the JSON answer each refusal always had. */
function sendRefusal(req, res, r) {
  if (r.route) { sendRouteRefusal(req, res, r.route); return true; }
  if (r.refund) req.rateLimitRefund?.();
  sendJSON(res, r.status, { error: { code: r.code, message: r.message } });
  return true;
}

/**
 * The optional `routeSeed` of a stream request: the client's own copy of the chat's route (the Mac chat file).
 * Only plain fields are read; the store validates and bounds them (seedRouteIfMissing).
 */
function routeSeedFrom(body, userId, db) {
  const seed = body?.routeSeed;
  if (!seed || typeof seed !== 'object' || Array.isArray(seed)) return null;
  // A pin naming a provider this user does not own is dropped from the seed (the limit and tokens still apply).
  let { provider, model } = seed;
  if (typeof provider === 'string' && provider.startsWith('custom:')) {
    let owned = false;
    try { owned = !!getCustomProvider(provider, userId, db); } catch { owned = false; }
    if (!owned) { provider = undefined; model = undefined; }
  }
  return { tokenLimit: seed.tokenLimit, tokensUsed: seed.tokensUsed, provider, model };
}

// --- POST /agent/v2/stream ----------------------------------------------------
//
// Body: { message, language?, model?, provider?, mode?, skills?, planExecute?,
// agentContext: { chatSessionId, workspaceRoot, … }, attachments?, fresh?,
// history? (only read when fresh — see freshTurnHistory), continueMode? ('replay':
// the full history instead of an ended-chat summary, providers/continuation.mjs) } →
// SSE stream of engine events with `mode_set` injected right after the first
// `init`. `provider` is `anthropic` (or absent — older clients only ever sent
// v2 turns for Anthropic) or an Anthropic-compatible `custom:<uuid>`; the
// engine refuses anything it cannot run (resolveAgentEngineAuth).
//
// Session mapping: the server owns the chat→SDK-session binding
// (kb/agent-sessions.mjs) so consecutive turns resume the same SDK
// conversation; `fresh` deliberately skips the recorded id (client asked to
// start over, e.g. after SESSION_UNRESUMABLE). On success the mapping is
// refreshed with the session the stream actually reported and the turn is
// metered into the usage ledger (per-model caps keep working).

// Host-approved Bypass (core/host-approval.mjs). Only when the Tauri host started this core
// (LLMIDE_HOST_APPROVAL_KEY set) does a turn that asks for permissionMode 'bypass' need proof that a human
// accepted the host's native dialog. Env unset (the Mac app, the extension, dev) is the legacy path, untouched.
// Returns true when the request was answered (refused).
function gateBypassRequest(req, res, userId, body, chatSessionId, agentContext) {
  if (!hostApprovalEnabled()) return false;
  if (body.permissionMode !== 'bypass') { bypassGrants.revoke(userId, chatSessionId); return false; }
  const audit = (action, outcome, detail) => {
    try {
      recordAudit(getDb(), {
        userId, requestId: req.id, ip: req.socket?.remoteAddress || 'unknown', userAgent: req.headers?.['user-agent'] || '',
        action, resource: chatSessionId, outcome, detail,
      });
    } catch (err) { log.warn('bypass_audit_failed', { error: String(err?.message || err).slice(0, 120) }); }
  };
  if (bypassForbiddenOrigin(req, agentContext)) {
    // Phone, extension and remote origins never get Bypass, with or without a token: the turn runs as Ask.
    body.permissionMode = 'ask';
    audit('agent.bypass_capped', 'denied', { reason: 'origin', cappedTo: 'ask' });
    return false;
  }
  // A fresh token (re)starts the chat's grant; without one, only a live grant carries the turn.
  const viaToken = CHAT_ID_RE.test(chatSessionId) && verifyRequestApproval(req, { purpose: bypassPurpose(chatSessionId) });
  if (viaToken) bypassGrants.grant(userId, chatSessionId);
  if (!viaToken && !bypassGrants.has(userId, chatSessionId)) {
    audit('agent.bypass_refused', 'denied', { reason: 'host_approval_required' });
    sendJSON(res, 403, { error: { code: 'HOST_APPROVAL_REQUIRED', message: 'Bypass needs a fresh approval from the desktop app' } });
    return true;
  }
  audit('agent.bypass_turn', 'success', { approvedBy: 'host', via: viaToken ? 'token' : 'chat_grant' });
  return false;
}

async function handleV2Stream(req, res, userId, deps) {
  const turnStartedAt = Date.now();
  const body = parseJSON(await readBody(req, 8 * 1024 * 1024)) || {};

  // Validation happens BEFORE the SSE headers: once the stream has started
  // the status code is fixed, so a bad request must answer as plain JSON.
  const message = typeof body.message === 'string' ? body.message : '';
  if (!message.trim()) {
    sendJSON(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'Missing message' } });
    return true;
  }
  let agentContext = body.agentContext && typeof body.agentContext === 'object' ? body.agentContext : {};
  const chatSessionId = typeof agentContext.chatSessionId === 'string' ? agentContext.chatSessionId : '';
  if (!chatSessionId) {
    sendJSON(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'agentContext.chatSessionId is required' } });
    return true;
  }
  // The extension side panel has no project folder and sends no paths: its
  // turns run in a server-owned scratch directory (core/extension-chat-workspace.mjs).
  // On a hub the scratch surfaces ALWAYS run in the server-owned folder: runV2Turn exempts them from
  // the folder-in-a-project rule, so a client-supplied root here would be an unregistered folder the
  // SDK then reads from (R-034 #4 follow-up).
  const scratchSurface = agentContext.surface === 'extension' || agentContext.surface === 'host-api';
  if ((agentContext.surface === 'extension' && !agentContext.workspaceRoot) || (config.hub && scratchSurface)) {
    agentContext = { ...agentContext, workspaceRoot: extensionChatWorkspace(config.dataDir, userId) };
  }
  const workspaceRoot = typeof agentContext.workspaceRoot === 'string' ? agentContext.workspaceRoot : '';
  if (!workspaceRoot) {
    sendJSON(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'agentContext.workspaceRoot is required' } });
    return true;
  }
  if (gateBypassRequest(req, res, userId, body, chatSessionId, agentContext)) return true;
  return runV2Turn({ userId, chatSessionId, agentContext, message, body, deps, turnStartedAt }, {
    refuse: (r) => sendRefusal(req, res, r),
    // SSE framing identical to the legacy /code-assist + spike streams.
    start: () => res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    }),
    send: (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`),
    isGone: () => res.writableEnded,
    onGone: (fn) => onClientDisconnect(req, res, fn),
    end: () => { if (!res.writableEnded) res.end(); },
  });
}

// One turn from its refusal checks to its end, for the HTTP route and startHostTurn alike. `io` is the
// only transport-bound part: refuse(refusal) answers a refusal (JSON / a throw), start() fires once the turn
// is accepted, send(obj) delivers one event, isGone() / onGone(fn) report a dropped client, end() closes.
// Returns true (the route's "handled").
async function runV2Turn({ userId, chatSessionId, agentContext, message, body, deps, turnStartedAt }, io) {
  const updating = updateRefusal();
  if (updating) return io.refuse(updating);

  // Early lock probe — a cheap read only, the authoritative check-and-add
  // is below. The Mac client retries a 409 for a few seconds after Stop
  // (the lock outlives the client's own cancel while the SDK subprocess
  // unwinds), and without this probe every one of those retries paid for
  // the "auto" classifier's LLM call below before being refused. The TOCTOU
  // gap between this probe and the real check is absorbed by that check.
  const lockKey = chatSessionLockKey(userId, chatSessionId);
  if (inFlightChatSessions.has(lockKey)) return io.refuse(turnInProgressRefusal());
  // Session router, early probe: a chat at its cap (or a route store that cannot be read) is refused
  // BEFORE the classifier's model call below. Read-only; the authoritative check runs under the lock.
  const routeEarly = routeCapRefusal({ userId, chatSessionId, body });
  if (routeEarly) return io.refuse(routeEarly);

  // Mode resolution — parity with the legacy loop (the deleted
  // llm_agent/runtime/route.mjs): "auto" (the Mac client's default) classifies the message
  // into a concrete mode, an explicit mode must be a known MODES member,
  // and anything else (missing / typo / stale client) runs execute rather
  // than a mode string the engine's personas don't recognize. Resolved
  // BEFORE the lock so the per-chat lock never spans the classifier's LLM
  // call; the classifier's own failure fallback (execute) is defended here
  // too so a classify infrastructure error can never fail the turn.
  const requestedMode = typeof body.mode === 'string' && body.mode ? body.mode : '';
  // `auto_read_only` classifies exactly like `auto` and then refuses any mode
  // that could write — for a client with no way to answer a confirmation (the
  // phone). See AUTO_READ_ONLY. Its fallbacks are `ask`, not execute: a client
  // that asked for read-only must not get the full agentic mode because the
  // classifier had a bad day.
  const member = getMember(getDb(), userId);
  // R-034 #18: a caller with no authority row has no cap and no role; fail closed rather than run.
  if (!member) {
    recordAudit(getDb(), { userId, action: 'team.deny', outcome: 'denied', detail: { reason: 'no_member' } });
    return io.refuse({ code: 'ROLE_DENIED', status: 403, message: 'No team authority row for this account' });
  }
  // ADR 0022: a turn that names a project (or runs in a registered project folder) is clamped by the
  // PROJECT grant — the project role, the tighter run mode, the tighter cap. A team owner/admin
  // overrides every project; a team viewer stays a viewer. A frame with no project keeps today's team
  // clamp, so an existing client is unchanged.
  const requestedProjectId = typeof body.projectId === 'string' && body.projectId
    ? body.projectId
    : (typeof agentContext?.projectId === 'string' && agentContext.projectId ? agentContext.projectId : '');
  // R-021 #1: the FOLDER decides. A request that names a project and runs in another registered project's folder
  // is refused rather than trusted; a hub turn in an unregistered folder has no project at all.
  const folder = typeof agentContext?.workspaceRoot === 'string' && agentContext.workspaceRoot
    ? agentContext.workspaceRoot : null;
  const folderProjectId = folder ? projectIdForFolder(getDb(), folder) : null;
  if (requestedProjectId && folderProjectId && requestedProjectId !== folderProjectId) {
    return io.refuse({ code: 'PROJECT_MISMATCH', status: 403, message: 'That project does not own this folder' });
  }
  // R-022 #1: on a hub a folder inside no project cannot borrow a named project. R-034 #4: the two
  // server-owned chat surfaces (the extension side panel and a phone/browser Host API turn) do not
  // name a user folder at all — their scratch workspace belongs to no project by design. They are
  // exempt from the FOLDER rule, never from the project grant: a hub turn still needs a real project
  // the caller may use (the check below), it just no longer needs the scratch folder to be in one.
  const scratchSurface = agentContext?.surface === 'extension' || agentContext?.surface === 'host-api';
  if (config.hub && folder && !folderProjectId && !scratchSurface) {
    return io.refuse({ code: 'PROJECT_DENIED', status: 403, message: 'This folder is not in a project on this hub' });
  }
  const turnProjectId = folderProjectId || requestedProjectId || null;
  if (config.hub) {
    if (!turnProjectId) {
      // R-034 #4: the extension side panel has no project picker, so a projectless extension turn
      // runs in its empty, per-user scratch folder under the team authority (read-only on a hub).
      // The Host API still needs a project on a hub (the gateway enforces it; this is the same rule
      // one layer down, so a direct startHostTurn cannot borrow a projectless turn either).
      if (agentContext?.surface !== 'extension') {
        return io.refuse({ code: 'PROJECT_DENIED', status: 403, message: 'This folder is not in a project on this hub' });
      }
    } else if (!getProject(getDb(), turnProjectId)) {
      return io.refuse({ code: 'PROJECT_DENIED', status: 403, message: 'That project is not available' });
    }
  }
  if (turnProjectId) body.projectId = turnProjectId;
  const projectGrant = turnProjectId ? effectiveProjectGrant(getDb(), userId, turnProjectId) : null;
  const authority = projectGrant
    ? { teamRole: projectGrant.role, maxMode: projectGrant.maxMode, usdCapMonth: projectGrant.usdCapMonth }
    // R-034 #1 / D1: a projectless turn is still clamped on a hub (a solo install is unchanged).
    : hubClampedMember(member, config.hub);
  // R-034 #18: the authority and cap checks run BEFORE the classifier, so an over-cap or no-run
  // member never pays for a classification model call. The clamp still applies after the mode is final.
  const maxMode = authority?.maxMode ?? 'read_only';
  if (maxMode === 'none') {
    recordAudit(getDb(), { userId, action: 'team.deny', outcome: 'denied', detail: { reason: 'max_mode_none' } });
    return io.refuse({ code: 'ROLE_DENIED', status: 403, message: 'Your team role cannot run turns' });
  }
  const usdRefusal = usdCapRefusal({ userId, member, turnProjectId });
  if (usdRefusal) return io.refuse(usdRefusal);
  const readOnly = requestedMode === AUTO_READ_ONLY;
  let mode;
  if (authority?.teamRole === 'viewer') {
    mode = 'ask';
  } else if ((requestedMode === 'auto' || readOnly) && isAutoContinueTurn(message, userId, chatSessionId)) {
    // An auto-continue round of a task run: execute, without a classifier call.
    mode = readOnly ? clampToReadOnly('execute') : 'execute';
  } else if (requestedMode === 'auto' || readOnly) {
    try {
      const classifyStartedAt = Date.now();
      // The classifier is a model call the chat caused: with the cap on its billable tokens count against the chat
      // (a call that reports no usage stays uncounted: a bounded under-count, see docs/spec/session-router.md).
      const classifierTokens = newTurnTokenTotals();
      const classified = (await countTurnTokens(classifierTokens, () => deps.classifyMode(message, { userId })))?.mode;
      if (routerCapEnabled() && classifierTokens.calls > 0) {
        try { commitTurnUsage(getDb(), userId, chatSessionId, classifierTokens, {}); } catch (e) { log.warn('classifier_tokens_not_counted', { message: String(e?.message || e).slice(0, 120) }); }
      }
      // Timed only when the model was asked: a local quickMode answer takes
      // ~0 ms and would drag the histogram toward a latency nobody waits for.
      if (quickMode(message) === null) {
        recordAgentTurnPhase({ engine: 'v2', phase: 'classify', durationMs: Date.now() - classifyStartedAt });
      }
      const resolved = typeof classified === 'string' && MODES.has(classified)
        ? classified
        : (readOnly ? 'ask' : DEFAULT_MODE);
      mode = readOnly ? clampToReadOnly(resolved) : resolved;
    } catch {
      mode = readOnly ? 'ask' : DEFAULT_MODE;
    }
  } else {
    mode = requestedMode && MODES.has(requestedMode) ? requestedMode : DEFAULT_MODE;
  }

  if (maxMode === 'read_only' && !restrictsTools(mode)) {
    mode = clampToReadOnly(mode);
    body.permissionMode = null;
    bypassGrants.revoke(userId, chatSessionId);
  }
  // User decision 2026-11-08 (plan H1.2): everyone but owners, admins and engineers may only Ask —
  // a read-only question with no edit or command tools — whatever mode or permission they asked for.
  if (authority?.teamRole === 'viewer') {
    mode = 'ask';
    body.permissionMode = null;
    bypassGrants.revoke(userId, chatSessionId);
  }
  // The Controller's talk changes nothing: whatever mode it asked for (a plan card's Execute, say), a planIntake turn
  // runs as read-only Assist Plan, never executes a plan, and gets no Bypass. A viewer's Ask stays Ask.
  if (body.planIntake === true) {
    if (mode !== 'ask') mode = 'assist_plan';
    body.planExecute = false;
    body.permissionMode = null;
    bypassGrants.revoke(userId, chatSessionId);
  }

  // Slash-command expansion — parity with the legacy loop: a message that
  // starts with "/" is looked up against the user's enabled command set
  // and its template expanded before the turn. An unknown/bad command
  // answers pre-SSE JSON like the other validation failures.
  let effectiveMessage = message;
  if (message.trim().startsWith('/')) {
    const expansion = deps.expandSlash(message, userId);
    if (expansion && expansion.error) return io.refuse({ code: 'SLASH_COMMAND_FAILED', status: 400, message: expansion.error });
    if (expansion) effectiveMessage = expansion.prompt;
  }

  const model = typeof body.model === 'string' && body.model ? body.model : null;
  // Metered and passed through as-is: the engine validates it before the SDK
  // spawns, so a turn that reaches recordUsage really ran on this provider.
  const provider = typeof body.provider === 'string' && body.provider ? body.provider : AGENT_SDK_PROVIDER;

  if (inFlightChatSessions.has(lockKey)) return io.refuse(turnInProgressRefusal());
  // Re-checked here because the classifier above can await an LLM call: an
  // SDK or plugin update that started meanwhile saw no active turn (this one
  // is not in inFlightChatSessions yet), so the turn must not start now.
  const updatingNow = updateRefusal();
  if (updatingNow) return io.refuse(updatingNow);
  // Global in-flight cap. Waiting can outlive the checks above (another turn may start or an update may
  // begin while queued), so both are re-checked after the slot is held.
  const queueMs = Number.isFinite(deps.turnQueueMs) ? deps.turnQueueMs : TURN_QUEUE_MS;
  return withTurnSlotAndChatLock({
    userId, chatSessionId, mode, turnStartedAt, queueMs, refuse: io.refuse,
    run: () => runV2Stream(io, userId, chatSessionId, agentContext, mode, model, provider, effectiveMessage, body, deps, turnStartedAt),
  });
}

/**
 * The global turn slot (BUSY) and the per-chat lock (TURN_IN_PROGRESS), held for `run()` and released on every exit.
 * Shared by runV2Turn and the Talk turn. `refuse(refusal)` answers a refusal (the HTTP JSON or a thrown Error).
 */
async function withTurnSlotAndChatLock({ userId, chatSessionId, mode, turnStartedAt, queueMs, refuse, run }) {
  const lockKey = chatSessionLockKey(userId, chatSessionId);
  if (!(await acquireTurnSlot(queueMs))) {
    return refuse({ code: 'BUSY', status: 429, message: 'The computer is busy with other turns — try again in a moment.' });
  }
  let holdsChat = false;
  let endChatBusy = null;
  try {
    if (inFlightChatSessions.has(lockKey)) return refuse(turnInProgressRefusal());
    const updatingAfterQueue = updateRefusal();
    if (updatingAfterQueue) return refuse(updatingAfterQueue);
    inFlightChatSessions.add(lockKey);
    holdsChat = true;
    endChatBusy = beginChatTurn();
    inFlightTurns.set(lockKey, { userId, chatSessionId, startedAt: turnStartedAt, mode });
    emitOsEvent(userId, 'turn-start');
    return await run();
  } finally {
    if (typeof endChatBusy === 'function') endChatBusy();
    if (holdsChat) {
      inFlightChatSessions.delete(lockKey);
      inFlightAborts.delete(lockKey);
      inFlightTurns.delete(lockKey);
      emitOsEvent(userId, 'turn-end');
    }
    turnSlots.release();
  }
}

// Error codes the engine's provider gate throws (llm_agent/sdk/engine.mjs
// resolveAgentEngineAuth) — forwarded verbatim on the stream's error event.
const PROVIDER_ERROR_CODES = new Set(['PROVIDER_NOT_AGENT_CAPABLE', 'PROVIDER_UNAVAILABLE']);

/** A per-turn USD ceiling the client may send as `maxTurnUsd`: a finite number above zero, else null (ignored). */
export function turnUsdCeiling(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

// The rest of the turn, once this chat session's lock is held — split out so
// the lock's try/finally above stays a thin wrapper around it.
async function runV2Stream(io, userId, chatSessionId, agentContext, mode, requestedModel, requestedProvider, message, body, deps, turnStartedAt = Date.now()) {
  // A project-scoped turn's ledger rows carry the project id, so a project cap sums only that project.
  const ledgerProjectId = typeof body.projectId === 'string' && body.projectId ? body.projectId : null;
  const db = getDb();
  // Session router (K1 P6b), authoritative pass with the chat's lock held and BEFORE the SSE headers:
  // fail closed (503 ROUTE_UNAVAILABLE), the cap (402 SESSION_TOKEN_LIMIT), a pending switch, the pick.
  // Off (the default) this is `{ enabled: false }` and nothing below differs from before.
  let begin;
  try {
    begin = beginRouteTurn({ db, userId, chatSessionId, apply: true, seed: routeSeedFrom(body, userId, getDb()), requested: { provider: requestedProvider, model: requestedModel } });
  } catch (err) {
    if (err instanceof RouteError) return io.refuse(routeRefusal(err));
    throw err;
  }
  if (begin.refusal) return io.refuse(routeRefusal(begin.refusal));
  const model = begin.enabled ? (begin.pick.model || requestedModel) : requestedModel;
  const provider = begin.enabled ? (begin.pick.provider || requestedProvider) : requestedProvider;
  // A provider change since the last turn never resumes a Claude SDK session: the turn is seeded like
  // an ended chat (plan 3.4) from the history the client sent, never from a cold transcript.
  // A catalog provider runs on the adapter whether or not the session router is on (ADR 0026): the router only adds
  // the per-chat route row, its switch rules and the cap.
  const adapterTurn = isAdapterProvider(provider);
  const freshTurn = body.fresh === true || (begin.enabled && begin.pick.freshSession);
  const row = getOrCreateAgentSession(db, userId, chatSessionId);
  // Router off: nothing else tracks the provider (ADR 0026). A chat whose last turn ran on another provider never
  // resumes that provider's SDK session, which would replay the whole transcript to another company: it starts fresh,
  // seeded with the same handoff the router builds.
  const providerChanged = !begin.enabled && !!(row.sdk_session_id || row.provider) && providerChangedSince(row, provider);
  let resumeSdkSessionId = freshTurn || adapterTurn || providerChanged ? null : row.sdk_session_id;
  const routeTurn = begin.enabled
    ? createRouteTurn({ db, userId, chatSessionId, begin, provider, model, send: (ev) => send(ev) })
    : null;
  // What the turn is seeded with. A provider switch carries the handoff (the client's summary if it sent
  // one, else an extractive note of the older turns) plus the last turns, never the old transcript. An
  // adapter has no session to resume, so it is handed the client's history on every turn.
  let turnHistory;
  const switching = begin.enabled && (begin.pick.freshSession || (begin.pick.changed && adapterTurn));
  if (switching) {
    const h = buildHandoff({ history: body.history, summary: typeof body.summary === 'string' ? body.summary.slice(0, 20_000) : null });
    turnHistory = h.history;
    recordRouteEvent(userId, chatSessionId, { kind: 'handoff_built', toProvider: provider, toModel: model, reason: h.source, handoffChars: h.noteChars });
    if (typeof body.summaryUpTo === 'string') { try { setHandoffPointer(db, userId, chatSessionId, body.summaryUpTo); } catch { /* a pointer only */ } }
  } else if (providerChanged) {
    turnHistory = buildHandoff({ history: body.history, summary: typeof body.summary === 'string' ? body.summary.slice(0, 20_000) : null }).history;
  } else {
    turnHistory = freshTurnHistory(adapterTurn || freshTurn ? { ...body, fresh: true } : body);
  }
  // Billable tokens left under the chat's cap, handed to the engine as its ceiling (null = none).
  const capRemaining = begin.enabled && begin.capOn && begin.cap.limit !== null ? begin.cap.remaining : null;
  // The USD ceiling this turn may spend — the same remaining monthly budget the engine resolves for the
  // SDK's `maxBudgetUsd`. Captured before the turn so a cancelled/failed turn, whose cost never comes back
  // from the engine, can be charged conservatively instead of skipping the ledger (R-012#1).
  // R-034 #6: the project's remaining cap is part of the minimum, so a 5 USD project cannot spend 100
  // because the member's month is 100.
  const memberBudget = usdCapForModel(db, userId, provider, model);
  const ledgerProjectCap = Number(ledgerProjectId ? getProjectMember(db, userId, ledgerProjectId)?.usdCapMonth : 0);
  const projectBudget = ledgerProjectId && ledgerProjectCap > 0
    ? Math.max(0, ledgerProjectCap - usedUsdMonthForProject(getDb(), userId, ledgerProjectId))
    : null;
  const budgets = [memberBudget, projectBudget, turnUsdCeiling(body.maxTurnUsd)].filter((v) => v != null);
  const turnBudgetUsd = budgets.length ? Math.min(...budgets) : null;

  // R-034 #13: the engine calls this before EVERY tool. It re-reads the member row and the project
  // grant (and their caps) at that moment, so a demotion or a cap reached mid-turn aborts the work.
  const toolAuthorityCheck = () => {
    const decision = authorizeAction(db, userId, restrictsTools(mode) ? 'model.ask' : 'model.exec', { projectId: ledgerProjectId ?? null });
    return decision.ok
      ? { ok: true }
      : { ok: false, message: 'Your team or project access changed during this turn; the tool call was refused.' };
  };

  io.start();
  const ac = new AbortController();
  // The SDK session THIS turn runs in: the resumed id until the stream
  // reports its own (init carries it first). A dropped stream unparks any
  // pending approval for exactly that session immediately — belt and braces
  // alongside the engine's own abort wiring (its canUseTool listeners
  // target the same id).
  let currentSdkSessionId = resumeSdkSessionId;
  const abortTurn = () => {
    ac.abort();
    if (currentSdkSessionId) abortDecisionsForSession(currentSdkSessionId);
  };
  // Replay buffer (memory only, bounded): lets GET /agent/v2/turns/stream re-attach to this turn.
  const replay = openTurnReplay({ userId, chatSessionId, mode, startedAt: turnStartedAt });
  // `detach: true` (a client that can re-attach, e.g. a webview that may reload) keeps the turn running when
  // its own stream drops; without it a dropped stream stops the turn, exactly as before.
  const detachable = body.detach === true;
  let primaryGone = false;
  io.onGone(() => {
    if (detachable) { primaryGone = true; return; }
    abortTurn();
  });
  inFlightAborts.set(chatSessionLockKey(userId, chatSessionId), abortTurn);
  const send = (obj) => {
    if (ac.signal.aborted) return;
    replay.push(obj);
    if (!primaryGone && !io.isGone()) io.send(obj);
  };
  // Joins this turn's tool accounting (turn_tool_events) and the continuation summary's ledger row to the turn's
  // own ledger rows (usage_ledger.request_id).
  const turnId = randomUUID();
  // Ended-chat continuation (providers/continuation.mjs): OFF unless LLMIDE_V2_CONTINUE_SUMMARY=on, and never on a
  // provider switch (its own handoff above) or an adapter turn (handed the history every turn). Runs after the
  // abort is registered, so Stop also stops the summary call. null = exactly today's turn.
  let continuedNotice = null;
  if (!switching && !adapterTurn) {
    const plan = await planContinuation({
      userId, chatSessionId, agentContext, body, sdkSessionId: resumeSdkSessionId, provider, model,
      requestId: turnId, summarize: deps.summarize ?? DEFAULT_DEPS.summarize, signal: ac.signal,
    });
    if (plan?.kind === 'replay') {
      turnHistory = freshTurnHistory({ fresh: true, history: plan.turns });
      resumeSdkSessionId = null;
      currentSdkSessionId = null;
    } else if (plan?.kind === 'summary') {
      turnHistory = plan.history;
      resumeSdkSessionId = null;
      currentSdkSessionId = null;
      continuedNotice = plan.notice;
      // The summary call is a model call the chat caused: with the cap on it counts against the chat, like the classifier.
      if (routerCapEnabled() && plan.usage?.calls > 0) {
        try { commitTurnUsage(db, userId, chatSessionId, plan.usage, {}); } catch (e) { log.warn('continuation_tokens_not_counted', { message: String(e?.message || e).slice(0, 120) }); }
      }
    }
  }
  // mode_set rides right after the first init event (spec §4 ordering) —
  // the engine doesn't know its resolved mode is a UI concern.
  let initSeen = false;
  // The model the engine actually ran, mirrored from currentSdkSessionId's
  // capture pattern: the SDK's system/init reports it (result events don't
  // carry model, so one guard covers exactly the init). Without it, a turn
  // whose client sent no `model` would meter model:null — recordUsage skips
  // such rows entirely, blinding the per-model usage caps.
  let resolvedModel = null;
  // Live task progress (shared emitter — task-session-context.mjs). The
  // terminal `tasks` event below is emitted AFTER the SDK result, so before
  // this a plan-execute run of 30 steps showed a progress bar frozen at
  // "Step 1 of 30" for the whole turn. A task tool can only change the list
  // by running, so a tool_result is the exact moment to re-check it.
  const emitTaskProgress = makeTaskProgressEmitter({ userId, agentContext, mode, send });
  // agent.db run row (plan 2.5): run_id = turn id. Closed once, after the turn.
  const agentRun = beginAgentRun(userId, { runId: turnId, source: 'chat', engine: 'v2', mode, provider, model });
  let runUsage = null;
  // The turn's last `usage` event. Kept because a Stop, a dropped stream or an engine error throws
  // before `runUsage` is assigned; that event still carries the tokens the turn spent (never a cost).
  let liveUsage = null;
  // Partial totals (tokens + any cost) the engine attached to its thrown error. Preferred over the bare
  // usage event: it may carry a `total_cost_usd` from an interrupted result (R-013#1).
  let partialUsage = null;
  let usageRecorded = false;
  // The USD the turn's ledger row carries (null = unknown), reused by the turn.end audit row.
  let ledgerCostUsd = null;
  let runErrorCode = null;
  const toolAccounting = createToolAccounting();
  // SDK signals (rate limit, permission denial, refusal): audit and record only.
  const noticeEffects = createNoticeEffects({ userId, turnId, db, log });
  // Time to the first streamed text — what the user actually waits for.
  let firstTokenMs = null;
  const onEvent = (ev) => {
    if (firstTokenMs === null && ev?.type === 'delta') {
      firstTokenMs = Date.now() - turnStartedAt;
      recordAgentTurnPhase({ engine: 'v2', phase: 'first_token', durationMs: firstTokenMs });
    }
    // An adapter turn's session key is not an SDK session: never bind it as the chat's resume id.
    if (!adapterTurn && ev && typeof ev.sessionId === 'string' && ev.sessionId) currentSdkSessionId = ev.sessionId;
    if (typeof ev?.model === 'string' && ev.model) resolvedModel = ev.model;
    // The one usage event the engine sends per turn (ahead of its result). Recorded here as well as in
    // `runUsage` so an exit that never returns usageTotals can still meter the turn (R-012#1).
    if (ev?.type === 'usage') {
      liveUsage = {
        inputTokens: ev.inputTokens, outputTokens: ev.outputTokens,
        cacheReadTokens: ev.cacheReadTokens, cacheCreationTokens: ev.cacheCreationTokens,
      };
    }
    send(ev);
    // The engine reports ONE usage event per turn, ahead of its result: counted here so the chat's
    // counters move before any terminal event (a crash after this point loses nothing).
    if (routeTurn && !adapterTurn && ev?.type === 'usage') routeTurn.commit(ev);
    toolAccounting.observe(ev);
    try { noticeEffects(ev); } catch { /* bookkeeping never breaks the stream */ }
    if (!initSeen && ev && ev.type === 'init') {
      initSeen = true;
      send({ type: 'mode_set', mode });
      if (continuedNotice) send(continuedNotice);
      if (begin.enabled) {
        const notice = routeSwitchNotice({ userId, chatSessionId, begin, provider, model });
        if (notice) send(notice);
      }
    }
    if (ev && ev.type === 'tool_result') emitTaskProgress();
  };

  // One ledger write per turn, on EVERY exit path (R-012#1). A success uses the engine's totals, which
  // carry cost_usd. A cancelled / failed / dropped turn has no cost, so it charges an ESTIMATE from the
  // token counts it did report, bounded by the turn's USD budget (R-013#1). The old fallback charged the
  // whole remaining monthly budget, which locked a capped member out for a month after one Stop click
  // and recorded spend that never happened. A partial cost the engine attached to the thrown error wins
  // over the estimate (it is the SDK's own accounting, not a guess).
  // An adapter turn writes its own ledger row (llm_agent/adapter/provider-turn.mjs).
  const recordTurnUsage = (usage, { conservativeCost = false } = {}) => {
    if (usageRecorded) return;
    usageRecorded = true;
    const meteredModel = resolvedModel ?? model;
    let costForLedger = usage?.costUsd ?? null;
    if (conservativeCost && costForLedger == null) {
      const estimate = estimateTurnCostUsd(meteredModel, usage);
      // The monthly cap is only an upper bound, never the amount charged.
      costForLedger = turnBudgetUsd != null ? Math.min(estimate, turnBudgetUsd) : estimate;
    }
    ledgerCostUsd = costForLedger;
    if (adapterTurn) return;
    for (const row of ledgerRowsForTurn(meteredModel, { ...usage, costUsd: costForLedger })) {
      recordUsage(db, { userId, provider, requestId: turnId, projectId: ledgerProjectId, ...row });
    }
  };

  // Bind/refresh the chat→SDK-session mapping. Called on EVERY exit path that
  // learned a session id, not just success: a turn interrupted before it
  // resolved (Stop, or a client disconnect) still created a real SDK session
  // whose transcript holds this conversation. Binding only on success meant an
  // interrupted FIRST turn left sdk_session_id NULL forever — that chat could
  // never resume its model context, so every later message silently started
  // from zero while the UI still showed the whole transcript.
  const bindSdkSession = () => {
    // An adapter turn binds no SDK session but still records its provider, so the next Claude turn hands off.
    if (adapterTurn) { markAgentSessionProvider(db, userId, chatSessionId, provider); return; }
    if (!currentSdkSessionId) return;
    markAgentSessionUsed(db, userId, chatSessionId, {
      sdkSessionId: currentSdkSessionId, model: resolvedModel ?? model, mode, provider,
    });
    // A fresh turn (or an unresumable-session recovery) REPLACES the
    // recorded SDK session — the old session's transcript then belongs to
    // no mapping, so session delete could never find it again. Clean it
    // now. Gated on "no resume was attempted" rather than a bare
    // id-comparison: today a resumed turn reports the SAME id (verified
    // live), but if a future SDK resumes-as-fork, an id-only check would
    // delete the parent transcript holding the conversation's history.
    if (!resumeSdkSessionId && row.sdk_session_id && row.sdk_session_id !== currentSdkSessionId) {
      deleteSdkTranscripts(userId, row.sdk_session_id);
    }
  };

  let runEngineDone = false;
  try {
    // Set when the engine finished the turn (sizes only — migration 0040).
    let turnComposition = null;
    let answeredBy = null;   // set by an adapter turn the start-of-turn fallback moved to another provider
    try {
      const runTurn = adapterTurn ? (deps.runAdapterTurn ?? runAdapterTurn) : deps.runTurn;
      const { usageTotals, composition, answered } = await runTurn({
        message,
        // An adapter has no session to resume: it is handed the client's history on every turn.
        history: turnHistory,
        maxBillableTokens: capRemaining ?? undefined,
        userId,
        mode,
        model,
        provider,
        // R-034 #6: the project the turn was clamped to, so the engine's USD budget also respects the
        // project's remaining monthly cap.
        projectId: ledgerProjectId ?? undefined,
        authorityCheck: toolAuthorityCheck,
        language: body.language,
        // The composer's effort pick (a level string, or "auto"); the engine
        // checks it against the model's own levels. Older clients send none.
        effort: typeof body.effort === 'string' ? body.effort : undefined,
        skills: body.skills,
        // Set by the saved-plan card's "Execute plan" action — the one
        // signal the server can trust that this Execute turn is working an
        // already-approved plan, so the pipeline injects the execution
        // skill (llm_agent/plan/plan-pipeline.mjs).
        planExecute: body.planExecute === true,
        // Stage 2 of the plan pipeline: the saved-plan card's "Write full plan"
        // action. Like planExecute, it is a client signal the server cannot
        // derive from the message, and it selects writing-plans over stage 1's
        // discovery skill.
        planWrite: body.planWrite === true,
        // The Controller's talk: an assist_plan turn that ends in a goal brief for the Controller (plan-pipeline.mjs).
        planIntake: body.planIntake === true,
        // The Live → Hub tab: adds the stable Hub Agent system instructions for this surface.
        hubAgent: body.hubAgent === true,
        // The chat's own permission chip (Manual / Bypass), forwarded per turn
        // so the agent follows the setting the user is looking at. Anything
        // else — including absent, which is what an older client sends — means
        // "no instruction", and the server's own approval policy applies.
        permissionMode: PERMISSION_MODES.has(body.permissionMode) ? body.permissionMode : null,
        // A per-turn USD ceiling from the client (the Controller's agent step, which has a run's budget left): the engine
        // takes the lower of it and the user's budget. Invalid values are ignored (turnUsdCeiling).
        maxTurnUsd: turnUsdCeiling(body.maxTurnUsd),
        agentContext,
        attachments: body.attachments,
        resumeSdkSessionId: resumeSdkSessionId ?? undefined,
        onEvent,
        // Two views of ONE controller: `signal` aborts parked approval
        // decisions, `abortController` is the shape the Agent SDK needs to
        // actually terminate its CLI subprocess (its Options has no `signal`
        // member, so passing only the signal let a stopped turn run to
        // completion, tools included).
        signal: ac.signal,
        abortController: ac,
        // Auth ladder's last rung (spec §7, the same ladder runClaude uses):
        // after the per-user vault key and ANTHROPIC_API_KEY miss, the SDK
        // subprocess falls back to the operator's ambient claude login. The
        // engine keeps the rung opt-in (hermetic tests pin the no-key error);
        // the route is what enables it — without this, a user with no stored
        // key gets ENGINE_ERROR on every v2 turn.
        allowAmbientAuth: true,
      });
      turnComposition = composition ?? null;
      runUsage = usageTotals ?? null;
      if (answered?.provider) answeredBy = answered;
      // From here the ENGINE has finished: a bookkeeping throw below is not a
      // failed run (it must not be recorded as 'error').
      runEngineDone = true;
      // Success bookkeeping: bind/refresh the mapping with the session the
      // stream reported, then meter the turn. The engine-resolved model wins
      // over the client's request (the SDK resolves defaults/fallbacks); with
      // neither, model is null and recordUsage skips the row — accepted, since
      // there is then genuinely no model name to meter under. The ledger row
      // carries the turn's USD cost on its main row (usage_ledger.cost_usd,
      // migration 0069); ledgerRowsForTurn passes usageTotals.costUsd through
      // and stores NULL when the engine reported none.
      bindSdkSession();
      recordTurnUsage(usageTotals ?? null);
      // Task parity with legacy /code-assist: emit after the SDK result so the
      // Mac can populate PlanTimelineCard and auto-continue when work remains.
      const { tasks: currentTasks, continueNeeded } = taskTurnResponse(userId, agentContext, mode);
      send({ type: 'tasks', tasks: currentTasks, continueNeeded });
    } catch (err) {
      if (!runEngineDone) runErrorCode = err?.code || 'ENGINE_ERROR';
      // The engine attaches its partial usage totals (tokens and, when an interrupted result reported
      // one, the SDK's own cost) to the thrown error (R-013#1). Prefer them over the usage event.
      if (!runUsage && err?.usageTotals) partialUsage = err.usageTotals;
      // A summary was already used for this turn: never let a pre-init engine failure hide that.
      if (continuedNotice && !initSeen) {
        initSeen = true;
        send({ type: 'mode_set', mode });
        send(continuedNotice);
      }
      if (err?.code === 'SESSION_UNRESUMABLE') {
        // The resumed SDK session is gone (pruned/cleared). Terminal error
        // event carrying the code — the stream has already started, so the
        // "409" is realized here; the client retries the turn with fresh:true.
        // Deliberately NOT bound here: the resume is what failed, so
        // currentSdkSessionId is the id that just proved unusable. The client's
        // fresh:true retry opens a replacement and binds that instead.
        send({
          type: 'error',
          code: 'SESSION_UNRESUMABLE',
          message: err?.message || 'SDK session is no longer resumable',
          retryable: true,
        });
      } else {
        // An interrupted (Stop / client disconnect) or failed turn still owns
        // whatever SDK session it opened, and that session's transcript holds
        // the conversation so far — bind it so the next message resumes rather
        // than silently starting the model from zero.
        bindSdkSession();
        if (!ac.signal.aborted) {
          // Provider refusals keep their own code (resolveAgentEngineAuth) so a
          // client can tell "this provider cannot take the Agent engine" / "the
          // custom-provider registry hasn't been synced since the server
          // restarted" apart from a genuine engine failure. Everything else
          // stays ENGINE_ERROR.
          const code = PROVIDER_ERROR_CODES.has(err?.code) || err?.name === 'ProviderTurnError' ? err.code : 'ENGINE_ERROR';
          send({ type: 'error', code, message: err?.message || 'agent v2 turn failed', retryable: false });
        }
      }
    }
    // The chat's token counters, on EVERY exit path (success, error, Stop, cap trip): once. The engine
    // already committed at its usage event; an adapter turn, or an exit with no usage event, commits here.
    routeTurn?.commit(runUsage, answeredBy);
    // Every exit path — success, Stop, failure: a stopped turn's tool calls
    // still cost tokens and are exactly the data the report needs.
    const toolEvents = toolAccounting.events();
    recordToolEvents(userId, { turnId, engine: 'v2', mode, events: toolEvents });
    // Tool-result text this turn put into the transcript (turn_composition,
    // migration 0044): the same resultChars turn_tool_events keeps per call.
    if (turnComposition) {
      const toolResultChars = toolEvents.reduce((n, e) => n + (Number(e?.resultChars) || 0), 0);
      recordTurnComposition(userId, { ...turnComposition, turnId, toolResultChars });
    }
    const totalMs = Date.now() - turnStartedAt;
    recordAgentTurnPhase({ engine: 'v2', phase: 'total', durationMs: totalMs });
    log.info('agent_turn_timing', { engine: 'v2', mode, turnId, firstTokenMs, totalMs, aborted: ac.signal.aborted });
    io.end();
    return true;
  } finally {
    // A turn that failed, was stopped, or whose stream dropped still spent tokens. The engine throws
    // without returning its totals, so its attached partial totals (preferred) or the usage event are
    // the evidence; meter from them and charge a small estimate, never the whole remaining budget
    // (R-013#1). A success has already recorded above (usageRecorded), and an adapter turn writes its
    // own row.
    if (!usageRecorded) {
      if (runUsage) recordTurnUsage(runUsage);
      else if (partialUsage) recordTurnUsage(partialUsage, { conservativeCost: true });
      else if (liveUsage) recordTurnUsage(liveUsage, { conservativeCost: true });
    }
    // One audit row per finished turn (F12): who ran what. Names, counts and the mode/model/cost only —
    // never the prompt, the reply, a file path or any tool input/output text.
    try {
      recordAudit(db, {
        userId, action: 'turn.end', outcome: runErrorCode ? 'failure' : 'success',
        detail: {
          chatId: chatSessionId, mode, model: resolvedModel ?? model, provider,
          toolNames: [...new Set(toolAccounting.events().map((e) => e.tool))],
          costUsd: ledgerCostUsd, stopReason: runUsage?.stopReason ?? null,
        },
      });
    } catch { /* bookkeeping never breaks the turn */ }
    replay.end();
    // Closed on every exit, a throw included: a run never stays 'running' because
    // bookkeeping failed. Status: cancelled (Stop / disconnect), error (the engine
    // failed), else ok.
    agentRun.finish({
      ...runTotals(runUsage ?? partialUsage ?? liveUsage),
      status: ac.signal.aborted ? 'cancelled' : (runErrorCode ? 'error' : 'ok'),
      toolCalls: toolAccounting.events().length,
      stopReason: runUsage?.stopReason ?? null,
      errorCode: runErrorCode,
    });
  }
}

// --- POST /agent/v2/decision ----------------------------------------------------
//
// Body: { requestId, sdkSessionId, answers } → resolves a parked approval
// (llm_agent/sdk/decisions.mjs). The registry owns tenancy: the deciding
// user AND session must match the parked entry.

/**
 * POST /agent/v2/cancel — body `{ chatSessionId }`. Stops the caller's
 * in-flight turn for that chat, if any: the same abort a dropped stream
 * triggers (SDK subprocess + parked decisions). Answers `{ cancelled }`;
 * the lock itself is released when the turn finishes unwinding (about two
 * seconds), so a client retries its send after this rather than at once.
 * Scoped to the caller: the key includes the user id, so no user can stop
 * another's turn.
 */
async function handleV2Cancel(req, res, userId) {
  const body = parseJSON(await readBody(req, 16 * 1024)) || {};
  const chatSessionId = typeof body.chatSessionId === 'string' ? body.chatSessionId : '';
  if (!chatSessionId) {
    sendJSON(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'chatSessionId is required' } });
    return true;
  }
  sendJSON(res, 200, { cancelled: cancelChatTurn(userId, chatSessionId) });
  return true;
}

/** Stops this user's in-flight turn on `chatSessionId` (POST /agent/v2/cancel's core). True when one was running. */
export function cancelChatTurn(userId, chatSessionId) {
  // A Map lookup can only return what runV2Stream stored, but the key is
  // request-derived — so call it only once it is proven to be a function.
  const abort = inFlightAborts.get(chatSessionLockKey(userId, chatSessionId));
  const cancelled = typeof abort === 'function';
  if (cancelled) abort();
  return cancelled;
}

/**
 * GET /agent/v2/turns/stream?sessionId=&after= — re-attach to the caller's running (or just ended, 60 s) turn.
 * SSE: every buffered event after `after` (a count of events already received; default 0), then live events,
 * `id: <seq>` on each frame; ends when the turn ends. A `replay_info` event { gap, dropped, ended } comes first
 * when the ring dropped events the reader asked for. 404 NO_TURN when the user has no such turn (another
 * user's session is the same 404), 429 TOO_MANY_READERS. Memory-only, bounded buffer (turn-replay.mjs).
 */
function handleV2TurnAttach(req, res, userId) {
  const q = new URL(req.url, 'http://x').searchParams;
  const sessionId = q.get('sessionId') || '';
  const afterRaw = q.get('after');
  const after = afterRaw === null || afterRaw === '' ? 0 : Number(afterRaw);
  if (!sessionId || sessionId.length > 200 || !Number.isInteger(after) || after < 0 || after > 1e9) {
    sendJSON(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'sessionId (string) and after (integer >= 0) are required' } });
    return true;
  }
  let headed = false;
  const head = () => {
    if (headed) return;
    headed = true;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
  };
  let finished = false;
  const onEvent = (seq, line) => {
    if (finished || res.writableEnded) return;
    head();
    if (seq === null) { finished = true; res.end(); return; }
    res.write(`id: ${seq}\ndata: ${line}\n\n`);
  };
  const onInfo = (info) => {
    head();
    res.write(`data: ${JSON.stringify({ type: 'replay_info', gap: info.gap, dropped: info.dropped, ended: info.ended })}\n\n`);
  };
  const handle = attachTurnReplay(userId, sessionId, after, onEvent, onInfo);
  if (!handle) {
    sendJSON(res, 404, { error: { code: 'NO_TURN', message: 'No running turn for this session' } });
    return true;
  }
  if (handle.full) {
    sendJSON(res, 429, { error: { code: 'TOO_MANY_READERS', message: 'Too many readers are attached to this turn' } });
    return true;
  }
  head();
  res.on('close', () => handle.detach?.());
  return true;
}

async function handleV2Decision(req, res, userId) {
  const body = await readJsonObjectOr400(req, res, 64 * 1024);
  if (body === null) return true;
  const out = answerDecision({
    requestId: body.requestId,
    sdkSessionId: body.sdkSessionId,
    userId,
    action: body.action,
    answers: body.answers,
    feedback: body.feedback,
  });
  if (out.ok) {
    sendJSON(res, 200, { ok: true });
    return true;
  }
  if (out.reason === 'tenancy') {
    sendJSON(res, 403, {
      error: { code: 'DECISION_FORBIDDEN', message: 'This decision belongs to another user or session' },
    });
    return true;
  }
  // unknown | expired — either way there is nothing pending to answer.
  sendJSON(res, 404, {
    error: {
      code: out.reason === 'expired' ? 'DECISION_EXPIRED' : 'DECISION_UNKNOWN',
      message: `No pending decision for this requestId (${out.reason})`,
    },
  });
  return true;
}

// --- DELETE /agent/v2/session ---------------------------------------------------

async function handleV2SessionDelete(req, res, userId) {
  const body = parseJSON(await readBody(req, 16 * 1024)) || {};
  const chatSessionId = typeof body.chatSessionId === 'string' ? body.chatSessionId : '';
  if (!chatSessionId) {
    sendJSON(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'chatSessionId is required' } });
    return true;
  }
  sendJSON(res, 200, { ok: true, sdkSessionId: dropAgentSessionState(userId, chatSessionId) });
  return true;
}

// DELETE /agent/v2/session's sequence; returns the dropped SDK session id (or null).
function dropAgentSessionState(userId, chatSessionId) {
  const dropped = deleteAgentSession(getDb(), userId, chatSessionId);
  const sdkSessionId = dropped?.sdkSessionId ?? null;
  deleteSdkTranscripts(userId, sdkSessionId);
  // The chat's DB-backed session-memory facts go with it — one route call
  // cleans everything, instead of trusting every client to also call
  // DELETE /kb/agent/session-memory (session memory keys on the same
  // chatSessionId — see resolveChatSessionId).
  try { deleteSessionMemory(userId, chatSessionId); } catch { /* best-effort, like the transcript cleanup */ }
  // The chat's route row (pick, cap, counters) goes with the chat.
  try { deleteRoute(getDb(), userId, chatSessionId); } catch { /* best-effort */ }
  // A continuation summary made from a client's history is that chat's working state.
  try { deleteContinuation(userId, chatSessionId, { clientOnly: true }); } catch { /* best-effort */ }
  return sdkSessionId;
}

/**
 * Clears one server chat in process (the Host API's chat.history.clear): the DELETE /agent/v2/session sequence
 * plus the chat's stored messages. Refused ({ cleared: false }) while a turn runs on it.
 */
export function clearChatSessionState(userId, chatSessionId) {
  if (isChatTurnInFlight(userId, chatSessionId)) return { cleared: false };
  dropAgentSessionState(userId, chatSessionId);
  clearChatMessages(userId, chatSessionId);
  return { cleared: true };
}

/** The modes a Host API client may ask for: `auto` (run as auto_read_only) and the tool-restricted modes. Never execute. */
export const HOST_TURN_MODES = Object.freeze(['auto', 'ask', 'plan', 'assist_plan', 'review', 'document', 'execute']);

/**
 * Runs one Agent v2 turn in process, exactly as POST /agent/v2/stream would for a read-only client (the Host
 * API gateway): mode auto_read_only unless the client picked one of HOST_TURN_MODES (clamped to read-only again
 * here), the default provider with an optional model id the gateway already checked, the extension chat
 * workspace, no Bypass. Every event the SSE stream would carry goes to `onEvent`. Resolves when the turn ends; a
 * refusal the route answers with 409/503/402 (TURN_IN_PROGRESS, SDK_UPDATING, PLUGIN_UPDATING, SESSION_TOKEN_LIMIT,
 * ROUTE_UNAVAILABLE) rejects with an Error carrying that `code`.
 */
export async function startHostTurn({ userId, chatSessionId, message, files = [], mode = 'auto', model = null, projectId = null, onEvent, deps = {}, allowExecute = false, hubAgent = false }) {
  // One scratch folder per member (R-034 #4): two people's phone/browser chats must not share a
  // workspace, and the folder is server-owned so it can never name another project's files.
  const agentContext = { chatSessionId, workspaceRoot: extensionChatWorkspace(config.dataDir, userId), surface: 'host-api' };
  const hostMode = mode === 'execute' && allowExecute
    ? 'execute'
    : mode !== 'auto' && HOST_TURN_MODES.includes(mode) ? clampToReadOnly(mode) : AUTO_READ_ONLY;
  const body = {
    message, mode: hostMode, agentContext, attachments: files,
    ...(typeof model === 'string' && model ? { model } : {}),
    ...(typeof projectId === 'string' && projectId ? { projectId } : {}),
    ...(hubAgent ? { hubAgent: true } : {}),
  };
  // A non-Bypass turn ends the chat's Bypass grant, as gateBypassRequest does on HTTP.
  if (hostApprovalEnabled()) bypassGrants.revoke(userId, chatSessionId);
  await runV2Turn({ userId, chatSessionId, agentContext, message, body, deps: { ...DEFAULT_DEPS, ...deps }, turnStartedAt: Date.now() }, {
    // The same details.used/limit the HTTP 402 body carries (sendRouteRefusal).
    refuse: (r) => { throw refusalError(r); },
    start: () => {},
    send: onEvent,
    isGone: () => false,
    onGone: () => {},
    end: () => {},
  });
}

/**
 * One Talk turn (the phone's speaking practice) under the spend and load rules of runV2Turn: the updating
 * refusal, the session cap (SESSION_TOKEN_LIMIT), the monthly USD caps, the global slot (BUSY) and the per-chat
 * lock (TURN_IN_PROGRESS). Refusals throw with the engine's code, so the gateway answers them as it answers an
 * engine refusal. The model call's usage lands in usage_ledger (monthly and project caps) and, with the router
 * on, in the chat's session counter, as the engine's turns do.
 */
export async function startHostTalkTurn({ userId, chatSessionId, projectId = null, message, language, signal, onEvent, stream, queueMs = TURN_QUEUE_MS }) {
  const db = getDb();
  const refuse = (r) => { throw refusalError(r); };
  const updating = updateRefusal();
  if (updating) refuse(updating);
  const early = routeCapRefusal({ userId, chatSessionId, body: {} });
  if (early) refuse(early);
  const member = getMember(db, userId);
  if (!member) {
    recordAudit(db, { userId, action: 'team.deny', outcome: 'denied', detail: { reason: 'no_member' } });
    refuse({ code: 'ROLE_DENIED', status: 403, message: 'No team authority row for this account' });
  }
  const turnProjectId = projectId || null;
  const authority = turnProjectId ? effectiveProjectGrant(db, userId, turnProjectId) : hubClampedMember(member, config.hub);
  if ((authority?.maxMode ?? 'read_only') === 'none') {
    recordAudit(db, { userId, action: 'team.deny', outcome: 'denied', detail: { reason: 'max_mode_none' } });
    refuse({ code: 'ROLE_DENIED', status: 403, message: 'Your team role cannot run turns' });
  }
  const capRefusal = usdCapRefusal({ userId, member, turnProjectId });
  if (capRefusal) refuse(capRefusal);
  const route = resolveTier(userId, 'cheap', db);
  return withTurnSlotAndChatLock({
    userId, chatSessionId, mode: 'ask', turnStartedAt: Date.now(), queueMs, refuse,
    run: async () => {
      // Authoritative under the chat's lock, as runV2Stream does: a turn that queued past the cap is refused here.
      const capped = routeCapRefusal({ userId, chatSessionId, body: {} });
      if (capped) refuse(capped);
      const totals = newTurnTokenTotals();
      await countTurnTokens(totals, () => chargeUsageToProject(turnProjectId, () => runTalkTurn({
        userId, chatSessionId, message, language, signal, onEvent, route, stream,
      })));
      if (routerEnabled() && totals.calls > 0) {
        try { commitTurnUsage(db, userId, chatSessionId, totals, { provider: route?.provider, model: route?.model }); } catch (e) {
          log.warn('talk_tokens_not_counted', { message: String(e?.message || e).slice(0, 120) });
        }
      }
    },
  });
}
