// Host API v1 on the desktop core: per-connection sessions, auth, `rev`, and the 17 commands (chat, approvals, the `read` slice and `compose`).
// Chat runs in process (startHostTurn) on one server-side "Phone chat" per user. The engine, decisions and chat-session modules load lazily, so this file stays off the boot path.
// Never log frame content, tokens or PINs: type and size only.
import { parseRequest, response, event, errorFrame, clamp } from './frame.mjs';
import { HostApiSession, helloRefusal, internalId } from './session.mjs';
import { createTranslator } from './translator.mjs';
import { PairingThrottle, peerKey } from './throttle.mjs';
import { createRateLimiter } from './rate.mjs';
import { consumePin, retireAllPins } from './pin.mjs';
import { sessionsOf, historyOf, usageOf, READ_LIMITS } from './reads.mjs';
import { attachmentsToFiles, isBinaryAttachment, optionsOf, offersModel } from './compose.mjs';
import { pushTargetOf } from './push-target.mjs';
import { canonicalTalkLanguage } from './talk.mjs';
import { HOST_API_COMMANDS, HOST_API_LIMITS } from './commands.generated.mjs';
import { issueDeviceToken, authenticateDeviceToken, revokeDevice, getQuickChatId, setQuickChatId, markTalkSession, isTalkSession, LEGACY_SCOPES, MAX_LIFETIME_MS } from '../../kb/host-api-devices.mjs';
import { getDb } from '../../kb/db.mjs';
import { pushOffProviders } from '../../kb/user.mjs';
import { isGitPushCommand, pushOffMessage } from '../../core/git-push-command.mjs';
import { effectiveProjectGrant, projectPermissions } from '../../kb/projects.mjs';
import { deleteChatSession, getChatSession, updateChatSession } from '../../kb/chat-sessions.mjs';
import { config } from '../../core/config.mjs';
import { getMember, classRefusal } from '../../kb/members.mjs';
import { listCommands, getCommand, getCommandArgs, listEvents, lastSeq, expireStale } from '../../kb/bus-store.mjs';
import { listTicketSources } from '../../kb/sources.mjs';
import { usedUsdMonthForProject } from '../../kb/project-usage.mjs';
import { projectsListResult, projectFrameAuthority } from './projects.mjs';
import { busHostProof } from '../../core/host-approval.mjs';
import { handleTaskRoutes } from '../tasks.mjs';
import { TASKS } from '../../core/task-registry.generated.mjs';
import { scopedProjectRoot } from '../bus/project-scope.mjs';
import { MAX_TEXT, hashBytes, writeProjectFile } from './workspace-write.mjs';
import { gitDiff, gitStatus } from './git-read.mjs';
import { gitCommit } from './git-commit.mjs';
import { gitPush } from './git-push.mjs';
import { terminalExec } from './terminal-exec.mjs';
import { shellExec } from './shell-exec.mjs';
import { createHash } from 'node:crypto';
import { isDeniedPath } from '../../llm_agent/tools/handlers/repo-files.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

/** A project role that lacks `fs.write` (viewer/read-only) must not write, commit, push or run a terminal. */
function readOnlyProject(userId, projectId) {
  const grant = effectiveProjectGrant(getDb(), userId, projectId);
  return !projectPermissions(grant).includes('fs.write');
}

// ADR 0021 hub: the cap belongs to ONE member (their phones and browsers), not to the whole install. The
// global ceiling is hub-sized so a team's members do not shut each other out; it still bounds the core.
export const MAX_SESSIONS_PER_USER = 4;
/** A same-device session is superseded only after this long without inbound bytes: one listener liveness ping interval (LIVENESS_PING_MS). */
export const SUPERSEDE_SILENCE_MS = 30_000;
export const MAX_SESSIONS = 64;
export const AUTH_DEADLINE_MS = 10_000; // a session not authenticated by then is closed
const TOP_LEVEL_ID = /^\s*\{(?:\s*"(?:apiVersion|type|command|ts)"\s*:\s*(?:"[^"\\]*"|[0-9.eE+-]+)\s*,)*\s*"id"\s*:\s*"([^"\\]{1,128})"/;
export const MAX_UNAUTHENTICATED_PER_PEER = 2; // so one peer cannot hold every MAX_SESSIONS slot before auth
// Refusals that clear by themselves; SESSION_TOKEN_LIMIT, SLASH_COMMAND_FAILED, ROLE_DENIED and USD_CAP do not.
// ROLE_DENIED is the team clamp's refusal (ADR 0021): its message is the gateway's own text, so it is
// relayed like the other known codes instead of the generic "turn failed" line.
const RETRYABLE = new Set(['TURN_IN_PROGRESS', 'BUSY', 'SDK_UPDATING', 'PLUGIN_UPDATING', 'ROUTE_UNAVAILABLE']);
const KNOWN = new Set([...RETRYABLE, 'SESSION_TOKEN_LIMIT', 'SLASH_COMMAND_FAILED', 'ROLE_DENIED', 'USD_CAP']);
// ADR 0021 + plan H1.2: a max_mode none member, or a caller with no authority row (fail closed), is
// served host + read + push. A viewer may also Ask: chat + approvals (runV2Turn forces the turn to
// `ask`). compose and tool_approvals stay off for both.
const MINIMAL_SCOPES = ['host', 'read', 'push'];
const VIEWER_SCOPES = ['host', 'read', 'push', 'chat', 'approvals'];
function minimalFor(member, caps) {
  if (!member || member.maxMode === 'none') return caps.filter((c) => MINIMAL_SCOPES.includes(c));
  if (member.teamRole === 'viewer') return caps.filter((c) => VIEWER_SCOPES.includes(c));
  return caps;
}

// Plan H1.2: each command's action class, checked on EVERY frame against the member's current row,
// so a demotion applies on the next frame, not at the next re-auth. null = pairing / heartbeat.
export const COMMAND_CLASS = Object.freeze({
  'host.hello': null,
  'host.auth.pair': null,
  'host.auth.token': null,
  'host.auth.revoke': null,
  'host.ping': null,
  'host.snapshot': 'self.read',
  'host.addresses': 'self.read',
  'chat.snapshot': 'self.read',
  'chat.resume': 'self.read',
  'chat.sessions': 'self.read',
  'chat.history': 'self.read',
  'usage.get': 'self.read',
  'chat.options': 'self.read',
  'push.config': 'self.read',
  'chat.cancel': 'self.write',
  'chat.history.clear': 'self.write',
  'chat.delete': 'self.write',
  'chat.new': 'self.write',
  'push.register': 'self.write',
  'push.unregister': 'self.write',
  'chat.send': 'model.ask',
  'approvals.answer': 'model.ask',
  'toolApprovals.answer': 'model.exec',
  // ADR 0022: every project-scoped command may carry projectId; checked on every frame.
  'projects.list': 'self.read',
  'files.list': 'self.read',
  'files.read': 'self.read',
  'files.stat': 'self.read',
  'files.write': 'self.write',
  'git.status': 'self.read',
  'git.diff': 'self.read',
  'git.commit': 'self.write',
  'git.push': 'self.write',
  'terminal.exec': 'self.write',
  'terminal.shell': 'self.write',
  'tasks.list': 'self.read',
  'tasks.run': 'self.write',
  'tasks.status': 'self.read',
  'tasks.cancel': 'self.write',
  'loop.issues': 'self.read',
  'loop.list': 'self.read',
  'loop.history': 'self.read',
  'loop.start': 'model.exec',
  'loop.cancel': 'self.write',
});

export function hostApiCapabilities(env = process.env) {
  return ['host', 'chat', 'approvals',
    ...(env.LLMIDE_HOST_API_TOOL_APPROVALS === '1' ? ['tool_approvals'] : []),
    ...(env.LLMIDE_HOST_API_READ === '1' ? ['read'] : []), // default off: a device gets read only if paired while served
    ...(env.LLMIDE_HOST_API_COMPOSE === '1' ? ['compose'] : []), // default off, as read
    ...(env.LLMIDE_HOST_API_PUSH === '1' ? ['push'] : []), // default off: push notifications sent by this desktop
    // Default off and never in a legacy/viewer token: these let a paired device change files, commit, push and run
    // programs on this computer, so a device gets them only if the owner turned them on BEFORE pairing it.
    ...(env.LLMIDE_HOST_API_WORKSPACE_WRITE === '1' ? ['workspace_write'] : []), // files.write, git.commit, git.push, terminal.exec
    ...(env.LLMIDE_HOST_API_SHELL === '1' ? ['shell'] : [])]; // terminal.shell (still needs LLMIDE_ALLOW_REMOTE_SHELL=1)
}

const agentV2 = () => import('../agent-v2.mjs');
const chatSessions = () => import('../../kb/chat-sessions.mjs');
export const OUTCOME_TTL_MS = 10 * 60_000; // a detached turn's finished outcome stays resumable this long
export const OUTCOME_MAX_PER_USER = 20;
export const DETACH_GRACE_MS = 5 * 60_000; // a detached turn nobody resumes in this time is cancelled (old clients never resume)
const RESUME_TEXT_MAX = 100_000;
const pushModule = () => import('./push.mjs'); // Task 6; lazy, off the boot path

function defaultDeps() {
  return {
    capabilities: () => hostApiCapabilities(),
    // The paired user's authority row (ADR 0021), read fresh at pairing and at every token re-auth.
    member: (userId) => getMember(getDb(), userId),
    // The command bus (server.mjs passes it once started); null while it is off, which refuses Loop commands.
    bus: () => null,
    projectScope: () => ({}), // test hook: scopedProjectRoot options (resolve/allowed)
    chatClearEnabled: () => process.env.LLMIDE_HOST_API_CHAT_CLEAR === '1',
    turn: async (args) => (await agentV2()).startHostTurn(args),
    talkTurn: async (args) => (await agentV2()).startHostTalkTurn(args), // the spend/load gates and usage live there, shared with the engine
    cancel: async (userId, chatSessionId) => (await agentV2()).cancelChatTurn(userId, chatSessionId),
    clear: async (userId, chatSessionId) => (await agentV2()).clearChatSessionState(userId, chatSessionId),
    decide: async (args) => (await import('../../llm_agent/sdk/decisions.mjs')).answerDecision(args),
    // The current Host API chat of ONE project (null = the legacy/global chat).
    history: async (userId, projectId, limit, surface = 'ask') => {
      const id = getQuickChatId(userId, projectId, surface);
      if (!id) return [];
      return (await chatSessions()).getChatSession(userId, id, { messageLimit: limit })?.messages ?? [];
    },
    append: async (userId, chatSessionId, line) => (await chatSessions()).appendChatMessage(userId, chatSessionId, line),
    // In-process, user-scoped stores (never HTTP). The session's userId is the only user a read ever names.
    // A Host API list is project-scoped: with a projectId it is that project; without one it is the
    // legacy/global (NULL) chats only, so a project's chats never leak into another project's list.
    read: {
      sessions: async (userId, { limit, offset, projectId, talk }) => (await chatSessions()).listChatSessions(userId, { limit, offset, projectId, talk, scopedProject: true }),
      history: async (userId, sessionId, { limit, beforeSeq }) => (await chatSessions()).getChatSession(userId, sessionId, { messageLimit: limit, beforeSeq }),
      usage: async (userId) => {
        const [{ usageSummary }, { getDb }] = await Promise.all([import('../../kb/usage.mjs'), import('../../kb/db.mjs')]);
        return usageSummary(getDb(), userId);
      },
    },
    // The account's Claude models, in process and cached by the SDK module (never HTTP). Lazy: off the boot path.
    models: async (userId) => (await import('../../llm_agent/sdk/models.mjs')).listSdkModels(userId),
    push: {
      config: async (userId, deviceId) => (await pushModule()).pushConfig(userId, deviceId),
      register: async (userId, deviceId, target) => (await pushModule()).registerTarget(userId, deviceId, target),
      unregister: async (userId, deviceId) => (await pushModule()).unregisterTarget(userId, deviceId),
    },
    quickChat: {
      get: getQuickChatId,
      set: setQuickChatId,
      create: async (userId, projectId, surface = 'ask') => {
        const store = await chatSessions();
        if (surface === 'talk') {
          // Talk is read-only practice (no tools), so its transcript is an 'ask'-mode chat, marked as talk.
          const talkId = store.createChatSession(userId, { title: 'Talk', surface: 'any', mode: 'ask', projectId }).id;
          markTalkSession(userId, talkId);
          return talkId;
        }
        return store.createChatSession(userId, { title: surface === 'execute' ? 'Execute chat' : surface === 'duet' ? 'Duet' : 'Phone chat', surface: 'any', mode: 'agent', projectId }).id;
      },
    },
    devices: { issueDeviceToken, authenticateDeviceToken, revokeDevice },
    pins: { consumePin, retireAll: retireAllPins },
    // A hub has no global chat: every project-scoped Host API command must name a project.
    projectRequired: () => config.hub,
    now: () => Date.now(),
    log: () => {},
    audit: () => {}, // (event, { peer, userId, deviceId, clientName, detail, dedupeKey }); server.mjs passes routes/host-api/audit.mjs
    certificateFingerprint: () => null, // the TLS listener's pin; a plaintext dev host omits it
    addresses: () => [], // the TLS listener's dialable IPv4s (http-routes listenerAddresses); none on a hub or dev host
  };
}

export function messagesOf(lines, limit) {
  const recent = lines.filter((m) => m?.role === 'user' || m?.role === 'assistant')
    .slice(-Math.min(Math.max(limit, 1), HOST_API_LIMITS.maxListItems))
    .map((m) => ({ role: m.role, content: clamp(typeof m.content === 'string' ? m.content : '', 100_000) }));
  // Newest first within maxListBytes (UTF-8 JSON), so the frame stays under maxFrameBytes. The newest message
  // always goes in: clamped to 100k characters it is at most ~600 KB even fully escaped, under the budget.
  let bytes = 0;
  let start = recent.length;
  while (start > 0) {
    const size = Buffer.byteLength(JSON.stringify(recent[start - 1])) + 1;
    if (start < recent.length && bytes + size > HOST_API_LIMITS.maxListBytes) break;
    bytes += size;
    start -= 1;
  }
  return recent.slice(start);
}

// Read-only project files: the phone sees only regular files inside the registered project's realpath, never a
// denied secret path and never a directory outside it. Paths are project-relative and resolved through realpath.
function projectFile(userId, projectId, rel, { directory = false } = {}, scope = {}) {
  if (typeof rel !== 'string' || rel.length > 4096 || path.isAbsolute(rel)) throw Object.assign(new Error('The path is not valid.'), { code: 'invalid' });
  const parts = rel.replaceAll('\\', '/').split('/');
  if (parts.some((x) => x === '..')) throw Object.assign(new Error('The path is not valid.'), { code: 'invalid' });
  let root;
  try { root = scopedProjectRoot(userId, projectId, scope); } catch (e) {
    // Said plainly: an unlisted folder otherwise looks like an empty project on the phone.
    throw Object.assign(new Error(e.message === 'project_not_allowed'
      ? 'This project folder is not on the desktop\'s allowed list. Add it under Settings, then try again.'
      : 'That project is not registered on this computer.'), { code: e.message === 'project_not_allowed' ? 'denied' : 'not_found' });
  }
  let real;
  try { real = fs.realpathSync(path.resolve(root, rel || '.')); } catch { throw Object.assign(new Error('That path does not exist.'), { code: 'not_found' }); }
  if (real !== root && !real.startsWith(root + path.sep)) throw Object.assign(new Error('That path is outside the project.'), { code: 'denied' });
  if (isDeniedPath(real)) throw Object.assign(new Error('That path is not readable.'), { code: 'denied' });
  const st = fs.statSync(real);
  if (directory ? !st.isDirectory() : !st.isFile()) throw Object.assign(new Error('That path has the wrong kind.'), { code: 'invalid' });
  return { root, real, st };
}

// The desktop task routes are host-proof only. The gateway runs in the same core, so it reuses that route with a
// short-lived user token and the in-process host proof instead of duplicating task validation. The phone only ever
// names a registry task id and an optional project; it never supplies a command, prompt, or repository path.
// The registry's `app` scope (no project needed) is `global` on the wire; one unknown value must never void the whole list.
const TASK_SCOPE = Object.freeze({ project: 'project', repo: 'repo', global: 'global', app: 'global' });
const taskJobs = new Map();
const TASK_JOB_TTL_MS = 60 * 60 * 1000;

async function internalTaskRequest(userId, path, init, signal) {
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  const req = Readable.from(bodyText ? [bodyText] : []);
  req.method = init?.method ?? 'GET';
  req.url = path;
  req.headers = { 'content-type': 'application/json', 'x-llmide-host-nonce': busHostProof() ?? '' };
  const res = new EventEmitter();
  res.statusCode = 200;
  res.setHeader = () => {};
  res.writeHead = (status) => { res.statusCode = status; };
  const done = new Promise((resolve, reject) => {
    res.end = (text) => {
      try { resolve({ status: res.statusCode, body: JSON.parse(String(text ?? '')) }); }
      catch { reject(new Error('task route returned a malformed answer')); }
    };
    res.on('error', reject);
    if (signal) signal.addEventListener('abort', () => reject(Object.assign(new Error('Cancelled.'), { name: 'AbortError' })), { once: true });
  });
  const handled = await handleTaskRoutes(req, res, { userId, url: path, signal });
  if (!handled) throw new Error('task route did not handle the request');
  const out = await done;
  if (out.status >= 400) throw new Error(out.body?.error?.message ?? `task request failed (${out.status})`);
  return out.body;
}

// Expired jobs are swept on every insert too, so a device that runs tasks and never asks for their status
// cannot grow the map without bound.
function sweepTaskJobs(now = Date.now()) {
  for (const [key, job] of taskJobs) if (now - job.startedAt > TASK_JOB_TTL_MS) taskJobs.delete(key);
}

function taskJobFor(deviceId, runId) {
  const key = `${deviceId}:${runId}`;
  const job = taskJobs.get(key);
  if (job && Date.now() - job.startedAt > TASK_JOB_TTL_MS) { taskJobs.delete(key); return null; }
  return job ?? null;
}

export function createGateway(overrides) {
  const deps = { ...defaultDeps(), ...overrides };
  const sessions = new Map(); // handle -> { state, peer, num, queue, timer, rev, grants, lastSent }
  // internal id -> { session, external, cancelRequested, started, zombie, userId, chatSessionId, translator, sdkSessionId, open }.
  // A closed session's in-flight turn is DETACHED (o.session = null): nothing is sent, the translator keeps the reply
  // and pending approvals, and `chat.resume` from the same device rebinds it. `zombie` = cancel requested for good
  // (device revoked / shutdown): nothing sent, so a cancel requested before the turn held the engine lock can still
  // be re-issued when its init arrives.
  const owned = new Map();
  const outcomes = new Map(); // userId -> Map(external id -> { deviceId, state, text, stopReason?, message?, at })
  const creatingQuickChat = new Map(); // `${userId}:${projectId}` -> Promise<chatSessionId>
  // Separate buckets: a wrong PIN must not delay a token reconnect from the same peer, nor the reverse.
  const pairThrottle = new PairingThrottle({ onBudgetSpent: () => {
    deps.pins.retireAll?.();
    audit('pair_budget_spent', { detail: 'live PINs retired' });
  } });
  const tokenThrottle = new PairingThrottle({ globalBudget: false });
  const rate = createRateLimiter();
  let nextNum = 0;

  // A session's capabilities are served ∩ granted (the token's scopes), in served order; `host` is always granted.
  const effective = (entry) => deps.capabilities().filter((c) => entry.grants?.has(c));
  function grant(entry, scopes) {
    entry.grants = new Set(['host', ...scopes]);
    const caps = effective(entry);
    entry.lastSent = JSON.stringify(caps);
    return caps;
  }

  // rev is per connection (spec): events bump the session's own counter; responses and errors carry its value.
  const revOf = (s) => sessions.get(s)?.rev ?? 0;
  const fail = (s, replyTo, code, message, extra = {}) => deps.send(s, errorFrame({ replyTo, code, message, rev: revOf(s), ...extra }));
  function respond(s, replyTo, command, result) {
    let text;
    try { text = response(replyTo, command, result, revOf(s)); } catch {
      deps.log(`Host API v1 ${command} result failed validation — sent internal`);
      return fail(s, replyTo, 'internal', 'This computer could not build this reply.');
    }
    deps.send(s, text);
  }
  function sendEvent(s, command, payload, replyTo) {
    const entry = sessions.get(s);
    if (!entry) return;
    entry.rev += 1;
    let text;
    try { text = event(command, payload, entry.rev, replyTo); } catch {
      return deps.log(`Host API v1 ${command} event failed validation — dropped`);
    }
    deps.send(s, text);
  }

  // Audit fields without undefined keys, so a row carries only what is known.
  const audit = (event, fields) => {
    try { deps.audit(event, Object.fromEntries(Object.entries(fields).filter(([, v]) => v != null))); } catch { /* never fail a frame */ }
  };

  function opened(session, peer) {
    const key = peerKey(peer);
    const pending = [...sessions.values()].filter((e) => !e.state.deviceId && peerKey(e.peer) === key).length;
    const why = sessions.size >= MAX_SESSIONS ? 'This hub already has the maximum number of Host API connections.'
      : pending >= MAX_UNAUTHENTICATED_PER_PEER ? 'This device already has connections waiting to sign in — finish or close one first.' : null;
    if (why) {
      fail(session, null, 'busy', why, { retryable: true });
      deps.close(session);
      return;
    }
    nextNum += 1;
    const entry = { state: new HostApiSession(), peer: String(peer ?? ''), num: nextNum, queue: Promise.resolve(), timer: null, rev: 0, grants: null, lastSent: null };
    entry.timer = setTimeout(() => {
      if (sessions.get(session) !== entry || entry.state.deviceId) return;
      deps.log(`Host API v1 connection ${entry.num} did not authenticate in time — closing`);
      deps.close(session);
      closed(session);
    }, AUTH_DEADLINE_MS);
    entry.timer.unref?.();
    sessions.set(session, entry);
  }

  function closed(session) {
    const entry = sessions.get(session);
    if (entry) { clearTimeout(entry.timer); rate.drop(entry.num); }
    sessions.delete(session);
    // A dropped connection (a locked phone) must not cancel the reply: the turn detaches and can be resumed.
    for (const o of owned.values()) {
      if (o.session !== session || o.zombie) continue;
      o.session = null;
      o.translator.discardPending();
      clearTimeout(o.detachTimer);
      o.detachTimer = setTimeout(() => {
        if (o.session || o.zombie || owned.get(o.iid) !== o) return;
        requestCancel(o); // not zombie: the cancelled outcome is still kept for a late resume
      }, deps.detachGraceMs ?? DETACH_GRACE_MS);
      o.detachTimer.unref?.();
    }
  }

  function cancelDeviceTurns(userId, deviceId) {
    for (const o of owned.values()) {
      if (o.userId !== userId || (deviceId != null && o.deviceId !== deviceId) || o.zombie) continue;
      o.zombie = true;
      requestCancel(o);
    }
    if (deviceId == null) return;
    const mine = outcomes.get(userId);
    if (mine) for (const [k, v] of mine) if (v.deviceId === deviceId) mine.delete(k);
  }

  function keepOutcome(o, events) {
    const last = events.at(-1);
    if (!last || (last.command !== 'chat.done' && last.command !== 'chat.error')) return;
    const now = deps.now();
    const mine = outcomes.get(o.userId) ?? new Map();
    outcomes.set(o.userId, mine);
    for (const [k, v] of mine) if (now - v.at > OUTCOME_TTL_MS) mine.delete(k);
    mine.delete(o.external);
    mine.set(o.external, last.command === 'chat.done'
      ? { deviceId: o.deviceId, state: 'done', ...tail(o.translator.text()), ...(last.payload.stopReason ? { stopReason: last.payload.stopReason } : {}), at: now }
      : { deviceId: o.deviceId, state: 'error', ...tail(o.translator.text()), message: last.payload.message, at: now });
    while (mine.size > OUTCOME_MAX_PER_USER) mine.delete(mine.keys().next().value);
  }

  const tail = (text) => {
    if (text.length <= RESUME_TEXT_MAX) return { text };
    let t = text.slice(-RESUME_TEXT_MAX);
    if (/^[\udc00-\udfff]/.test(t)) t = t.slice(1);
    return { text: t, truncated: true };
  };

  function resume(s, entry, id, p) {
    const { userId, deviceId } = entry.state;
    const o = [...owned.values()].find((x) => x.userId === userId && x.deviceId === deviceId && x.external === p.requestId && !x.zombie);
    if (o) {
      o.session = s;
      clearTimeout(o.detachTimer);
      o.translator.discardPending(); // the response carries the full text
      respond(s, id, 'chat.resume', { state: 'running', ...tail(o.translator.text()) });
      for (const e of o.pending.values()) sendEvent(s, e.command, e.payload, o.external);
      return;
    }
    const k = outcomes.get(userId)?.get(p.requestId);
    if (!k || k.deviceId !== deviceId || deps.now() - k.at > OUTCOME_TTL_MS) return respond(s, id, 'chat.resume', { state: 'unknown' });
    return respond(s, id, 'chat.resume', { state: k.state, text: k.text, ...(k.truncated ? { truncated: true } : {}), ...(k.stopReason ? { stopReason: k.stopReason } : {}), ...(k.message ? { message: k.message } : {}) });
  }

  // Per-member cap (ADR 0021 hub): count only this member's authenticated connections.
  const userSessionCount = (userId) => [...sessions.values()].filter((e) => e.state.userId === userId).length;

  /** Over the member's own cap: the per-install refusal text is unchanged; the connection is closed. */
  function refuseUserCap(s, entry, replyTo, userId, event) {
    audit(event, { peer: entry.peer, userId, detail: 'session_limit' });
    fail(s, replyTo, 'busy', 'This computer already has the maximum number of Host API connections.', { retryable: true });
    deps.close(s);
    closed(s);
  }

  // cancelChatTurn is chat-wide: call it only for a command that holds the engine lock (its init arrived), so a
  // not-yet-started command never aborts another session's running turn on the same chat.
  function requestCancel(o) {
    o.cancelRequested = true;
    if (o.started) cancelTurn(o);
  }

  function cancelTurn(o) {
    if (o.controller) return o.controller.abort(); // Talk: no engine turn to cancel
    const failed = (e) => deps.log(`Host API v1 cancel failed (${e?.code ?? 'error'})`);
    try { Promise.resolve(deps.cancel(o.userId, o.chatSessionId)).catch(failed); } catch (e) { failed(e); }
  }

  function disconnectDevice(userId, deviceId) {
    for (const [s, e] of [...sessions]) {
      if (e.state.deviceId !== deviceId || e.state.userId !== userId) continue;
      fail(s, null, 'auth_failed', 'This device was removed on this computer.');
      deps.close(s);
      closed(s);
    }
    cancelDeviceTurns(userId, deviceId); // a revoked device's detached turns end too
  }

  function closeAll() {
    for (const s of [...sessions.keys()]) {
      deps.close(s);
      closed(s);
    }
    for (const o of owned.values()) { if (!o.zombie) { o.zombie = true; requestCancel(o); } }
  }

  function capabilitiesChanged() {
    for (const [s, e] of sessions) {
      if (!e.state.deviceId) continue;
      const caps = effective(e);
      const key = JSON.stringify(caps);
      if (key === e.lastSent) continue;
      e.lastSent = key;
      sendEvent(s, 'host.capabilities', { capabilities: caps });
    }
  }

  // One session's frames are handled strictly in order; a slow command never reorders them.
  function receive(session, text) {
    const entry = sessions.get(session);
    if (!entry) return Promise.resolve();
    // The frame bucket runs before any parsing, so a flood costs one regex per frame.
    const wait = rate.frame(entry.num, deps.now());
    if (wait != null) {
      rateRefused(session, entry, cheapId(text), wait);
      return Promise.resolve();
    }
    entry.queue = entry.queue.then(() => handle(session, text)).catch((e) => {
      deps.log(`Host API v1 frame handler failed (${e?.code ?? 'error'})`);
      let replyTo = null;
      try { replyTo = JSON.parse(text)?.id ?? null; } catch { /* no id to reply to */ }
      if (sessions.has(session)) fail(session, typeof replyTo === 'string' ? replyTo : null, 'internal', 'This computer could not handle that request.');
    });
    return entry.queue;
  }

  // The top-level request id from the frame's head, never a full parse: only scalar envelope members may precede
  // "id", so a payload's nested "id" never matches (null then).
  function cheapId(text) {
    const m = TOP_LEVEL_ID.exec(String(text).slice(0, 512));
    return m ? m[1] : null;
  }

  function rateRefused(s, entry, replyTo, wait) {
    fail(s, replyTo, 'rate_limited', 'Too many requests — slow down and try again.', { retryable: true, retryAfterMs: wait });
    if (!rate.refused(entry.num)) return;
    deps.log(`Host API v1 connection ${entry.num} closed after repeated rate refusals`);
    audit('rate_closed', { peer: entry.peer, userId: entry.state.userId, deviceId: entry.state.deviceId, dedupeKey: entry.peer });
    deps.close(s);
    closed(s);
  }

  function readRefused(s, entry, id) {
    const wait = rate.read(entry.state.deviceId, deps.now());
    if (wait == null) return false;
    rateRefused(s, entry, id, wait);
    return true;
  }

  function throttled(s, id, peer, throttle, event) {
    const d = throttle.decision(peer, deps.now());
    if (d.kind !== 'allow') audit(event, { peer, detail: d.kind, dedupeKey: peer });
    switch (d.kind) {
      case 'wait': fail(s, id, 'auth_failed', 'Too many attempts — wait a moment and try again.', { retryable: true, retryAfterMs: d.ms }); return true;
      case 'lockedOut': fail(s, id, 'auth_failed', 'Too many wrong PINs — locked out for 15 minutes.', { retryable: true, retryAfterMs: d.ms }); return true;
      case 'serverThrottled': fail(s, id, 'auth_failed', 'This computer is refusing new pairings for a few minutes.', { retryable: true, retryAfterMs: d.ms }); return true;
      default: return false;
    }
  }

  function quickChatFor(userId, projectId, surface = 'ask') {
    const existing = deps.quickChat.get(userId, projectId, surface);
    if (existing) return existing;
    // Two sessions of one user sending to the same project must not create two phone chats. The key is
    // per (user, project), so a turn in project A never waits on project B's creation.
    const key = `${userId}:${surface}:${projectId || ''}`;
    let p = creatingQuickChat.get(key);
    if (!p) {
      p = Promise.resolve(deps.quickChat.create(userId, projectId, surface))
        .then((id) => { deps.quickChat.set(userId, id, projectId, surface); return id; })
        .finally(() => creatingQuickChat.delete(key));
      creatingQuickChat.set(key, p);
    }
    return p;
  }

  // A chat.send that picks a mode or model needs `compose` (served ∩ granted), like a command of that capability.
  // Returns true when it refused (the frame is answered).
  function executeAllowed(entry) {
    const m = deps.member(entry.state.userId);
    return Boolean(m) && m.teamRole !== 'viewer' && m.maxMode !== 'read_only' && m.maxMode !== 'none';
  }

  // Execute parks on tool-approval prompts: without `tool_approvals` (served ∩ granted) the phone could never
  // answer them, so the turn would hang. Same refusal shape as composeRefused.
  const toolApprovalsUsable = (entry) => entry.grants?.has('tool_approvals') && deps.capabilities().includes('tool_approvals');
  function executeRefused(s, entry, id) {
    if (toolApprovalsUsable(entry)) return false;
    if (!deps.capabilities().includes('tool_approvals')) { fail(s, id, 'capability_unavailable', 'This computer does not serve tool approvals right now, so Execute cannot run from here.'); return true; }
    const { userId: u, deviceId: d } = entry.state;
    audit('scope_denied', { peer: entry.peer, userId: u, deviceId: d, detail: 'tool_approvals', dedupeKey: `${d}:tool_approvals` });
    fail(s, id, 'denied', 'This device was not granted tool approvals — pair again to grant it.');
    return true;
  }

  function composeRefused(s, entry, id) {
    if (entry.grants?.has('compose') && deps.capabilities().includes('compose')) return false;
    if (!deps.capabilities().includes('compose')) { fail(s, id, 'capability_unavailable', 'This computer does not serve compose right now.'); return true; }
    const { userId: u, deviceId: d } = entry.state;
    audit('scope_denied', { peer: entry.peer, userId: u, deviceId: d, detail: 'compose', dedupeKey: `${d}:compose` });
    fail(s, id, 'denied', 'This device was not granted compose — pair again to grant it.');
    return true;
  }

  async function lines(userId, limit, projectId = null, surface = 'ask') {
    return messagesOf(await deps.history(userId, projectId, limit, surface), limit);
  }

  // The SDK may be logged out or slow to answer: compose then offers the desktop default only, never an error.
  async function modelsFor(userId) {
    try { return await deps.models(userId); } catch (e) { deps.log(`Host API v1 model list unavailable (${e?.code ?? 'error'})`); return []; }
  }

  // A Talk chat is named after the learner's first line, once: its first assistant reply finds the title still 'Talk'.
  function nameTalkChat(userId, chatSessionId, text) {
    if (getChatSession(userId, chatSessionId, { messageLimit: 1 })?.title !== 'Talk') return;
    const firstLine = String(text).split('\n').map((l) => l.trim()).find(Boolean);
    if (firstLine) updateChatSession(userId, chatSessionId, { title: [...firstLine].slice(0, 40).join('') });
  }

  function startTurn(s, entry, id, p, chatSessionId) {
    const iid = internalId(entry.num, id);
    const talk = p.surface === 'talk';
    const o = { session: s, iid, detachTimer: null, external: id, cancelRequested: false, started: false, zombie: false, userId: entry.state.userId, deviceId: entry.state.deviceId, chatSessionId,
      translator: null, sdkSessionId: null, open: new Set(), pending: new Map(), reply: '', saved: Promise.resolve(),
      controller: talk ? new AbortController() : null };
    // The coalescing timer fires between engine events; a detached turn sends nothing.
    o.translator = createTranslator({ external: id, onFlush: (events) => {
      if (owned.get(iid) !== o || o.zombie || !o.session) return;
      for (const e of events) sendEvent(o.session, e.command, e.payload, id);
    } });
    owned.set(iid, o);
    // The phone chat's lines go to chat_messages (what the snapshots read), in order, even for a closed session.
    const save = (role, content) => {
      o.saved = o.saved.then(() => deps.append(o.userId, chatSessionId, { role, content }))
        .catch((e) => deps.log(`Host API v1 ${role} line not saved (${e?.code ?? 'error'})`));
    };
    respond(s, id, 'chat.send', { accepted: true, requestId: id });
    const push = (ev) => {
      if (owned.get(iid) !== o || o.zombie) return;
      const t = o.translator.push(ev, { cancelledByClient: o.cancelRequested });
      if (t.terminal) { owned.delete(iid); clearTimeout(o.detachTimer); keepOutcome(o, t.events); }
      for (const e of t.events) {
        if (e.command === 'approval.request' || e.command === 'toolApproval.request') o.pending.set(e.payload.requestId, e);
        else if (e.command === 'approval.cleared') o.pending.delete(e.payload.requestId);
      }
      if (!o.session) return;
      for (const e of t.events) sendEvent(o.session, e.command, e.payload, id);
    };
    // Runs inside the engine's event callback: a throw here must never fail the turn.
    const onEvent = (ev) => {
      try {
        if (owned.get(iid) !== o) return;
        // The engine registers decisions under the latest session_id its stream reported (engine.mjs), as here.
        if (typeof ev?.sessionId === 'string' && ev.sessionId) o.sdkSessionId = ev.sessionId;
        if (ev?.type === 'init' && !o.started) {
          o.started = true; // init arrives once the turn holds the lock and its abort is registered
          save('user', p.text); // only after init: a refused turn never stores its line
          if (o.cancelRequested) cancelTurn(o);
        }
        if (ev?.type === 'delta' && typeof ev.text === 'string') o.reply += ev.text;
        if (ev?.type === 'result' && o.started && o.reply) {
          save('assistant', o.reply);
          o.reply = '';
          if (talk) nameTalkChat(o.userId, chatSessionId, p.text);
        }
        if (o.zombie) return;
        if (ev?.type === 'approval_request' && typeof ev.requestId === 'string') o.open.add(ev.requestId);
        if (ev?.type === 'approval_resolved') o.open.delete(ev.requestId);
        // Raw engine error text may carry internals; only the gateway's known refusal codes keep theirs.
        push(ev?.type === 'error' && !KNOWN.has(ev.code) ? { ...ev, message: 'The turn failed on this computer.' } : ev);
      } catch (e) { deps.log(`Host API v1 engine event ${ev?.type ?? '?'} dropped (${e?.code ?? 'error'})`); }
    };
    Promise.resolve()
      .then(() => (talk
        ? deps.talkTurn({ userId: o.userId, chatSessionId, projectId: p.projectId ?? null, message: p.text, language: canonicalTalkLanguage(p.language), signal: o.controller.signal, onEvent })
        : deps.turn({ userId: o.userId, chatSessionId, message: p.text, files: attachmentsToFiles(p.attachments), mode: p.mode ?? 'auto', model: p.model ?? null, projectId: p.projectId ?? null, allowExecute: executeAllowed(entry), hubAgent: p.surface === 'duet', onEvent })))
      // An aborted turn resolves without a terminal event: end it here (a cancelled done when the client asked).
      .then(() => push({ type: 'error', message: 'The turn ended without a reply.', retryable: true }))
      .catch((err) => {
        const code = err?.code;
        deps.log(`Host API v1 turn refused (${KNOWN.has(code) ? code : 'error'})`);
        let message = KNOWN.has(code) && typeof err.message === 'string' && err.message ? err.message : 'This computer could not run the turn.';
        const det = err?.details;
        if (code === 'SESSION_TOKEN_LIMIT' && Number.isFinite(det?.used) && Number.isFinite(det?.limit)) message += ` (${det.used} of ${det.limit} tokens used)`;
        push({ type: 'error', message, retryable: RETRYABLE.has(code) });
      })
      .catch((e) => deps.log(`Host API v1 turn end failed (${e?.code ?? 'error'})`))
      .finally(() => { o.translator.dispose(); clearTimeout(o.detachTimer); if (owned.get(iid) === o) owned.delete(iid); });
  }

  async function answer(s, entry, id, p, action, extra) {
    const o = [...owned.values()].find((x) => x.session === s && x.external === p.commandId);
    if (!o || !o.open.has(p.requestId)) return fail(s, id, 'not_found', 'That chat request is not open on this connection.');
    const out = await deps.decide({ requestId: p.requestId, sdkSessionId: o.sdkSessionId, userId: o.userId, action, ...extra });
    if (!out?.ok) {
      return out?.reason === 'tenancy'
        ? fail(s, id, 'denied', 'That approval belongs to another session.')
        : fail(s, id, 'not_found', 'That approval is no longer waiting for an answer.');
    }
    o.open.delete(p.requestId);
    o.pending.delete(p.requestId);
    respond(s, id, p.command, { accepted: true });
  }

  async function handle(s, text) {
    const entry = sessions.get(s);
    if (!entry) return;
    const r = parseRequest(text);
    if (!r.ok) {
      deps.log(`Host API v1 refused a frame (${r.code}, ${Buffer.byteLength(text, 'utf8')} bytes)`);
      return fail(s, r.replyTo, r.code, r.message);
    }
    const served = deps.capabilities();
    if (entry.state.deviceId) {
      // R-023 #7: the lifetime is checked on EVERY frame, not only at auth: an open WSS session must not outlive
      // its device's 90 days (the lost-phone case).
      if (typeof entry.state.pairedAt === 'number' && deps.now() - entry.state.pairedAt > MAX_LIFETIME_MS) {
        const { userId: u, deviceId: d } = entry.state;
        audit('token_failed', { peer: entry.peer, userId: u, deviceId: d, detail: 'expired', dedupeKey: `${d}:expired` });
        fail(s, r.id, 'auth_failed', 'This device is past its 90 days — pair again with a new PIN.');
        return disconnectDevice(u, d);
      }
      const capability = HOST_API_COMMANDS[r.command]?.capability;
      if (capability && served.includes(capability) && !entry.grants?.has(capability)) {
        deps.log(`Host API v1 connection ${entry.num} refused ${capability} (not granted)`);
        const { userId: u, deviceId: d } = entry.state;
        audit('scope_denied', { peer: entry.peer, userId: u, deviceId: d, detail: capability, dedupeKey: `${d}:${capability}` });
        return fail(s, r.id, 'denied', `This device was not granted ${capability} — pair again to grant it.`);
      }
      const cls = COMMAND_CLASS[r.command];
      if (cls === undefined) {
        const { userId: u, deviceId: d } = entry.state;
        audit('role_denied', { peer: entry.peer, userId: u, deviceId: d, detail: 'unclassified', dedupeKey: `${d}:unclassified` });
        return fail(s, r.id, 'denied', 'This command is not available.');
      }
      if (cls !== null) {
        const { userId: u, deviceId: d } = entry.state;
        const refusal = classRefusal(deps.member(u), cls);
        if (refusal) {
          deps.log(`Host API v1 connection ${entry.num} refused ${r.command} (${refusal})`);
          audit('role_denied', { peer: entry.peer, userId: u, deviceId: d, detail: refusal, dedupeKey: `${d}:${refusal}` });
          return fail(s, r.id, 'denied', 'Your team role no longer allows this.');
        }
        // ADR 0022: a frame that names a project is re-checked against the fresh project row on EVERY
        // frame. An unassigned caller is a viewer (Ask only); a project demotion applies immediately.
        const project = projectFrameAuthority(getDb(), u, r.command, r.payload, {
          usedUsd: (projectId) => usedUsdMonthForProject(getDb(), u, projectId),
          requireProject: deps.projectRequired?.() === true,
        });
        if (!project.ok) {
          deps.log(`Host API v1 connection ${entry.num} refused ${r.command} (project ${project.reason})`);
          audit('project_denied', {
            peer: entry.peer, userId: u, deviceId: d, detail: project.reason,
            dedupeKey: `${d}:project:${project.reason}`,
          });
          // A Host API error frame has no HTTP status: `denied` is its 403 class, and the literal
          // PROJECT_* name in the message is what web/iOS already map to the picker's reason.
          return fail(
            s, r.id,
            project.reason === 'not_found' ? 'not_found' : 'denied',
            project.reason === 'not_found'
              ? 'That project is not registered on this computer.'
              : project.reason === 'required'
                ? 'PROJECT_REQUIRED: Choose a project first.'
                : project.reason === 'usd_cap'
                  ? 'Monthly USD cap reached.'
                  : 'Your project role no longer allows this.',
          );
        }
      }
    }
    const gate = entry.state.gate(r.command, new Set(entry.state.deviceId ? effective(entry) : served));
    if (!gate.allow) return fail(s, r.id, gate.code, gate.message);
    const { id, payload: p, command } = r;
    const userId = entry.state.userId;

    switch (command) {
      case 'host.hello': {
        const why = helloRefusal(p.apiVersions);
        if (why) return fail(s, id, 'capability_unavailable', why);
        entry.state.greeted(p.clientName);
        const fingerprint = deps.certificateFingerprint();
        return respond(s, id, command, {
          hostName: clamp(deps.hostName() || 'Computer', 120), hostKind: config.hub ? 'hub' : 'desktop', apiVersion: 1, apiVersions: [1],
          capabilities: deps.capabilities(), protocolVersion: 1, requiresAuth: true,
          ...(fingerprint ? { certificateFingerprint: fingerprint } : {}),
        });
      }
      case 'host.addresses': {
        // After auth only (the gate needs `host`), so an unpaired peer learns nothing about this computer's networks.
        // Hub: clients dial the public URL, never an interface address.
        return respond(s, id, command, { addresses: config.hub ? [] : deps.addresses().slice(0, 4) });
      }
      case 'host.auth.pair': {
        if (throttled(s, id, entry.peer, pairThrottle, 'pair_throttled')) return;
        // Checked before the PIN so a correct PIN is never spent on a connection that cannot pair.
        if (entry.state.phase.kind !== 'awaitingAuth') return fail(s, id, 'denied', 'This connection is not waiting to pair.');
        const pinUser = deps.pins.consumePin(p.pin, deps.now());
        if (pinUser == null) {
          pairThrottle.failure(entry.peer, deps.now());
          audit('pair_failed', { peer: entry.peer });
          return fail(s, id, 'auth_failed', 'Wrong PIN.');
        }
        pairThrottle.success(entry.peer);
        // The cap is per member: their own phones and browsers, not every member of the hub.
        if (userSessionCount(pinUser) >= MAX_SESSIONS_PER_USER) return refuseUserCap(s, entry, id, pinUser, 'pair_failed');
        // ADR 0021: a viewer / `max_mode` none member is served the minimum only. The filter is applied
        // here, at pairing, so the token's scopes never carry chat / approvals / tool_approvals / compose.
        const served2 = minimalFor(deps.member(pinUser), served);
        // The device is granted exactly what is served now; a capability turned on later needs a re-pair.
        const scopes = [...new Set(['host', ...served2])];
        const { deviceId, token, evicted } = deps.devices.issueDeviceToken(pinUser, entry.state.phase.clientName, deps.now(), scopes);
        // A device pushed out by the per-user device cap is unpaired: its live sockets end like a revoke.
        for (const old of evicted ?? []) disconnectDevice(pinUser, old);
        entry.state.authenticated(pinUser, deviceId);
        entry.state.pairedAt = deps.now();
        clearTimeout(entry.timer);
        audit('pair_ok', { peer: entry.peer, userId: pinUser, deviceId, clientName: entry.state.phase.clientName });
        return respond(s, id, command, { token, capabilities: grant(entry, scopes) });
      }
      case 'host.auth.token': {
        if (throttled(s, id, entry.peer, tokenThrottle, 'token_throttled')) return;
        const auth = deps.devices.authenticateDeviceToken(p.token, deps.now());
        if (!auth) {
          tokenThrottle.failure(entry.peer, deps.now());
          audit('token_failed', { peer: entry.peer });
          return fail(s, id, 'auth_failed', 'This device is no longer paired with this computer — pair again with a new PIN.');
        }
        tokenThrottle.success(entry.peer);
        // A device reconnecting supersedes its own older sockets once the member is at the cap: a phone that lost
        // Wi-Fi without a FIN must not hold slots until every reconnect is `busy`. Only at the cap, so two live tabs
        // sharing one web token do not evict each other in a reconnect loop, and only sessions silent for a full liveness
        // ping interval (the session is the listener's WsConnection; lastHeard = last inbound byte) are replaced:
        // a tab that still answers pings is live, so the newcomer gets `busy` and backs off. Closed silently: an error frame such
        // as auth_failed could make a client forget its token.
        if (userSessionCount(auth.userId) >= MAX_SESSIONS_PER_USER) {
          for (const [other, e] of [...sessions]) {
            if (other === s || e.state.userId !== auth.userId || e.state.deviceId !== auth.deviceId) continue;
            if (Date.now() - (other.lastHeard ?? 0) < SUPERSEDE_SILENCE_MS) continue;
            audit('session_replaced', { peer: e.peer, userId: auth.userId, deviceId: auth.deviceId, dedupeKey: `${auth.deviceId}:replaced` });
            deps.close(other);
            closed(other);
          }
        }
        if (userSessionCount(auth.userId) >= MAX_SESSIONS_PER_USER) return refuseUserCap(s, entry, id, auth.userId, 'token_failed');
        entry.state.authenticated(auth.userId, auth.deviceId);
        entry.state.pairedAt = auth.pairedAt;
        clearTimeout(entry.timer);
        // Re-auth recomputes from the stored scopes ∩ the member filter, so a demoted member loses chat
        // on the next connect (ADR 0021).
        return respond(s, id, command, {
          capabilities: grant(entry, minimalFor(deps.member(auth.userId), auth.scopes ?? LEGACY_SCOPES)),
        });
      }
      case 'host.auth.revoke': {
        const auth = deps.devices.authenticateDeviceToken(p.token, deps.now());
        const { deviceId } = entry.state;
        if (!auth || auth.userId !== userId || auth.deviceId !== deviceId) return fail(s, id, 'denied', 'Only this connection\'s own token can be revoked here.');
        deps.devices.revokeDevice(userId, deviceId);
        audit('revoke_self', { peer: entry.peer, userId, deviceId });
        respond(s, id, command, { revoked: true });
        // Every live session of this device ends, the asking one included (its response is already sent).
        return disconnectDevice(userId, deviceId);
      }
      case 'host.ping':
        return respond(s, id, command, {});
      case 'files.list': {
        if (readRefused(s, entry, id)) return;
        try {
          const { root, real } = projectFile(userId, p.projectId, p.path ?? '', { directory: true });
          const entries = fs.readdirSync(real, { withFileTypes: true }).slice(0, 500).flatMap((d) => {
            const abs = path.join(real, d.name);
            if (isDeniedPath(abs)) return [];
            let size;
            if (d.isFile()) { try { size = fs.statSync(abs).size; } catch { return []; } }
            return [{ name: d.name, path: path.relative(root, abs).split(path.sep).join('/'), kind: d.isDirectory() ? 'dir' : 'file', ...(size !== undefined ? { size } : {}) }];
          });
          return respond(s, id, command, { entries });
        } catch (e) { return fail(s, id, e.code === 'not_found' ? 'not_found' : e.code === 'invalid' ? 'invalid_payload' : 'denied', String(e.message || e)); }
      }
      case 'files.read': {
        if (readRefused(s, entry, id)) return;
        try {
          const max = Math.min(Math.max(1, Number(p.maxBytes) || 200_000), 262_144);
          const { real, st } = projectFile(userId, p.projectId, p.path);
          const fd = fs.openSync(real, 'r');
          let buf;
          try { buf = Buffer.alloc(Math.min(st.size, max + 1)); fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
          if (buf.includes(0)) return fail(s, id, 'denied', 'That file is not text.');
          const truncated = st.size > max;
          return respond(s, id, command, { text: buf.subarray(0, max).toString('utf8'), size: st.size, truncated });
        } catch (e) { return fail(s, id, e.code === 'not_found' ? 'not_found' : e.code === 'invalid' ? 'invalid_payload' : 'denied', String(e.message || e)); }
      }
      case 'files.stat': {
        if (readRefused(s, entry, id)) return;
        try {
          const { real, st } = projectFile(userId, p.projectId, p.path);
          if (st.size > MAX_TEXT) return fail(s, id, 'invalid_payload', 'The file is too large to edit.');
          const buf = fs.readFileSync(real);
          if (buf.includes(0)) return fail(s, id, 'invalid_payload', 'That file is not text.');
          return respond(s, id, command, { hash: hashBytes(buf), size: st.size, mtimeMs: st.mtimeMs });
        } catch (e) { return fail(s, id, e.code === 'not_found' ? 'not_found' : e.code === 'invalid' ? 'invalid_payload' : 'denied', String(e.message || e)); }
      }
      case 'files.write': {
        if (readOnlyProject(userId, p.projectId)) return fail(s, id, 'denied', 'This account has read-only access to this project.');
        const wait = rate.write(entry.state.deviceId, deps.now());
        if (wait != null) return rateRefused(s, entry, id, wait);
        try {
          const root = scopedProjectRoot(userId, p.projectId);
          const out = writeProjectFile({ root, path: p.path, text: p.text, expectedHash: p.expectedHash, mustNotExist: p.mustNotExist === true, create: p.create === true });
          audit('file_write', { peer: entry.peer, userId, deviceId: entry.state.deviceId, detail: `${p.projectId}:${p.path}:${out.size}` });
          return respond(s, id, command, out);
        } catch (e) {
          const code = e.code === 'conflict' ? 'conflict' : e.code === 'not_found' ? 'not_found' : e.code === 'invalid' ? 'invalid_payload' : 'denied';
          // A raw errno message (EACCES, ENOSPC, ...) embeds the absolute host path; only our own curated messages go out.
          const raw = typeof e.code === 'string' && /^E[A-Z0-9]+$/.test(e.code);
          return fail(s, id, code, raw ? 'The file could not be written.' : String(e.message || e));
        }
      }
      case 'git.status': {
        if (readRefused(s, entry, id)) return;
        try { return respond(s, id, command, await gitStatus(scopedProjectRoot(userId, p.projectId))); }
        catch (e) { return fail(s, id, e.code === 'invalid' ? 'invalid_payload' : 'internal', String(e.message || e)); }
      }
      case 'git.diff': {
        if (readRefused(s, entry, id)) return;
        try { return respond(s, id, command, await gitDiff(scopedProjectRoot(userId, p.projectId), { path: p.path, staged: p.staged === true })); }
        catch (e) { return fail(s, id, e.code === 'invalid' ? 'invalid_payload' : 'internal', String(e.message || e)); }
      }
      case 'git.commit': {
        if (readOnlyProject(userId, p.projectId)) return fail(s, id, 'denied', 'This account has read-only access to this project.');
        const wait = rate.write(entry.state.deviceId, deps.now());
        if (wait != null) return rateRefused(s, entry, id, wait);
        try {
          const out = await gitCommit(scopedProjectRoot(userId, p.projectId), { message: p.message, paths: p.paths });
          audit('git_commit', { peer: entry.peer, userId, deviceId: entry.state.deviceId, detail: `${p.projectId}:${p.paths.length}:${out.commit}` });
          return respond(s, id, command, out);
        } catch (e) {
          const code = e.code === 'invalid' ? 'invalid_payload' : e.code === 'nothing_to_commit' ? 'invalid_payload' : 'internal';
          return fail(s, id, code, String(e.message || e));
        }
      }
      case 'git.push': {
        if (readOnlyProject(userId, p.projectId)) return fail(s, id, 'denied', 'This account has read-only access to this project.');
        // The remote's provider is not known here, so any provider with Push switched off refuses it.
        const pushOff = pushOffMessage(pushOffProviders(userId));
        if (pushOff) return fail(s, id, 'denied', pushOff);
        const wait = rate.write(entry.state.deviceId, deps.now());
        if (wait != null) return rateRefused(s, entry, id, wait);
        try {
          const out = await gitPush(scopedProjectRoot(userId, p.projectId));
          audit('git_push', { peer: entry.peer, userId, deviceId: entry.state.deviceId, detail: p.projectId });
          return respond(s, id, command, out);
        } catch (e) {
          return fail(s, id, 'internal', String(e.message || e));
        }
      }
      case 'terminal.exec': {
        if (readOnlyProject(userId, p.projectId)) return fail(s, id, 'denied', 'This account has read-only access to this project.');
        if (Array.isArray(p.argv) && isGitPushCommand(p.argv.map(String).join(' '))) {
          const pushOff = pushOffMessage(pushOffProviders(userId));
          if (pushOff) return fail(s, id, 'denied', pushOff);
        }
        const wait = rate.write(entry.state.deviceId, deps.now());
        if (wait != null) return rateRefused(s, entry, id, wait);
        try {
          const out = await terminalExec(scopedProjectRoot(userId, p.projectId), { argv: p.argv, timeoutMs: p.timeoutMs });
          const fixed = { ...out, exitCode: out.exitCode ?? -1 };
          audit('terminal_exec', { peer: entry.peer, userId, deviceId: entry.state.deviceId, detail: `${p.projectId}:${String(p.argv?.[0] ?? '').slice(0, 40)}:${fixed.exitCode}` });
          return respond(s, id, command, fixed);
        } catch (e) {
          return fail(s, id, e.code === 'invalid' ? 'invalid_payload' : 'internal', String(e.message || e));
        }
      }
      case 'terminal.shell': {
        if (readOnlyProject(userId, p.projectId)) return fail(s, id, 'denied', 'This account has read-only access to this project.');
        if (process.env.LLMIDE_ALLOW_REMOTE_SHELL !== '1') return fail(s, id, 'denied', 'Remote shell is disabled on this host (set LLMIDE_ALLOW_REMOTE_SHELL=1).');
        if (p.confirm !== true) return fail(s, id, 'invalid_payload', 'The command was not confirmed.');
        // Same guard as the agent's shell: a guard against accidents, not a sandbox (see git-push-command.mjs).
        if (isGitPushCommand(p.command)) {
          const pushOff = pushOffMessage(pushOffProviders(userId));
          if (pushOff) return fail(s, id, 'denied', pushOff);
        }
        const wait = rate.write(entry.state.deviceId, deps.now());
        if (wait != null) return rateRefused(s, entry, id, wait);
        try {
          const out = await shellExec(scopedProjectRoot(userId, p.projectId), { command: p.command, timeoutMs: p.timeoutMs });
          const hash = createHash('sha256').update(String(p.command)).digest('hex').slice(0, 16);
          audit('terminal_shell', { peer: entry.peer, userId, deviceId: entry.state.deviceId, detail: `${p.projectId}:${hash}:${out.exitCode}` });
          return respond(s, id, command, out);
        } catch (e) {
          return fail(s, id, e.code === 'invalid' ? 'invalid_payload' : 'internal', String(e.message || e));
        }
      }
      case 'tasks.list': {
        if (readRefused(s, entry, id)) return;
        const body = await internalTaskRequest(userId, '/kb/tasks', { method: 'GET' });
        const tasks = (Array.isArray(body?.tasks) ? body.tasks : []).map((t) => {
          const source = TASKS.find((x) => x.id === t.id || x.aliases?.includes(t.id));
          return {
            id: String(t.id), label: String(t.label), group: String(t.group ?? ''),
            description: String(t.description ?? ''), scope: TASK_SCOPE[t.scope] ?? 'project',
            available: t.availability?.status === 'available', requiresRepo: t.requiresRepo === true,
            args: Object.entries(source?.runner?.args ?? {}).filter(([, spec]) => spec?.type === 'string').map(([name, spec]) => ({
              name, type: 'string', maxLength: Number(spec?.maxLength) || 100000, maxItems: 50,
            })),
          };
        });
        return respond(s, id, command, { tasks });
      }
      case 'tasks.run': {
        if (composeRefused(s, entry, id)) return;
        if (!executeAllowed(entry)) return fail(s, id, 'denied', 'This account or project cannot run tasks from the phone.');
        const wait = rate.turn(entry.state.deviceId, deps.now());
        if (wait != null) return rateRefused(s, entry, id, wait);
        const runId = randomUUID();
        const deviceId = entry.state.deviceId;
        const controller = new AbortController();
        const key = `${deviceId}:${runId}`;
        sweepTaskJobs();
        taskJobs.set(key, { runId, status: 'running', startedAt: Date.now(), controller, summary: null, output: null, error: null });
        void internalTaskRequest(userId, `/kb/tasks/${encodeURIComponent(p.taskId)}/run`, {
          method: 'POST',
          body: JSON.stringify({ ...(p.projectId ? { projectId: p.projectId } : {}), ...(p.args && Object.keys(p.args).length ? { args: p.args } : {}) }),
        }, controller.signal).then((r) => {
          const job = taskJobs.get(key);
          if (!job) return;
          job.status = r?.ok === false ? 'failed' : 'completed';
          job.summary = typeof r?.summary === 'string' ? r.summary : null;
          job.output = typeof r?.output === 'string' ? r.output.slice(0, 100_000) : null;
          if (r?.ok === false) job.error = typeof r?.summary === 'string' ? r.summary.slice(0, 2_000) : 'The task failed.';
        }).catch((e) => {
          const job = taskJobs.get(key);
          if (!job) return;
          job.status = controller.signal.aborted ? 'cancelled' : 'failed';
          job.error = controller.signal.aborted ? 'Cancelled.' : String(e?.message || e).slice(0, 2_000);
        });
        return respond(s, id, command, { runId });
      }
      case 'tasks.status': {
        if (composeRefused(s, entry, id)) return;
        const job = taskJobFor(entry.state.deviceId, p.runId);
        if (!job) return fail(s, id, 'not_found', 'That task run is no longer available.');
        return respond(s, id, command, {
          status: job.status,
          ...(job.summary ? { summary: job.summary } : {}),
          ...(job.output ? { output: job.output } : {}),
          ...(job.error ? { error: job.error } : {}),
        });
      }
      case 'tasks.cancel': {
        if (composeRefused(s, entry, id)) return;
        const job = taskJobFor(entry.state.deviceId, p.runId);
        if (!job) return respond(s, id, command, { cancelled: false });
        if (job.status === 'running') { job.controller.abort(); job.status = 'cancelled'; job.error = 'Cancelled.'; }
        return respond(s, id, command, { cancelled: true });
      }
      // Loop: the phone starts, watches and cancels Factory runs through the command bus (kind issues.implement). The
      // phone is the `ios-native` class: a start waits for a desktop approval (T2), the desktop claims and runs it, and
      // Ship stays a desktop click. Nothing here runs code or reads a prompt from the phone.
      case 'loop.issues': {
        if (readRefused(s, entry, id)) return;
        const rows = ['github', 'gitlab'].flatMap((provider) => listTicketSources(userId, { provider, repo: null, state: 'open', limit: p.limit ?? 50, offset: 0 }).rows);
        const issues = rows.filter((r) => /^[A-Za-z0-9_-]{1,64}$/.test(String(r.id)) && r.meta?.isPR !== true).slice(0, p.limit ?? 50)
          .map((r) => ({ id: String(r.id), title: clamp(String(r.title ?? ''), 300), ...(r.meta?.provider ? { provider: clamp(String(r.meta.provider), 40) } : {}),
            ...(r.meta?.repo ? { repo: clamp(String(r.meta.repo), 200) } : {}), ...(Number.isInteger(r.meta?.number) && r.meta.number >= 0 ? { number: r.meta.number } : {}) }));
        return respond(s, id, command, { issues });
      }
      // The desktop's own Loop journal (`system/loop-runs/index*.jsonl`, written by the Loop screen), newest first: what the
      // phone shows as history. Read through the same realpath-confined project reader as files.read; a missing journal is normal.
      case 'loop.history': {
        if (readRefused(s, entry, id)) return;
        const runs = [];
        try {
          const { real: dir } = projectFile(userId, p.projectId, 'system/loop-runs', { directory: true }, deps.projectScope?.() ?? {});
          const names = fs.readdirSync(dir).filter((n) => /^index(-\d{4}-\d{2})?\.jsonl$/.test(n)).sort().reverse();
          for (const name of names) {
            const file = path.join(dir, name);
            const st = fs.lstatSync(file);
            if (!st.isFile() || st.size > 2_000_000) continue;
            for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/).reverse()) {
              let o; try { o = JSON.parse(line); } catch { continue; }
              if (!o || typeof o.id !== 'string' || typeof o.startedAt !== 'string') continue;
              runs.push({ id: clamp(o.id, 80), loopName: clamp(typeof o.loopName === 'string' ? o.loopName : 'Loop', 120), startedAt: clamp(o.startedAt, 40),
                ...(Number.isFinite(o.durationSeconds) && o.durationSeconds >= 0 ? { durationSeconds: o.durationSeconds } : {}),
                statusCode: clamp(typeof o.statusCode === 'string' ? o.statusCode : '', 40),
                ...(typeof o.statusSummary === 'string' && o.statusSummary ? { statusSummary: clamp(o.statusSummary, 500) } : {}),
                ...(typeof o.trigger === 'string' ? { trigger: clamp(o.trigger, 40) } : {}) });
              if (runs.length >= 30) break;
            }
            if (runs.length >= 30) break;
          }
        } catch (e) { if (e.code && e.code !== 'not_found') return fail(s, id, e.code === 'invalid' ? 'invalid_payload' : 'denied', String(e.message || e)); }
        return respond(s, id, command, { runs });
      }
      case 'loop.list': {
        if (readRefused(s, entry, id)) return;
        expireStale(userId);
        const runs = listCommands(userId, { limit: 50 }).filter((c) => c.kind === 'issues.implement')
          .filter((c) => !p.projectId || getCommandArgs(userId, c.id)?.projectId === p.projectId)
          .map((c) => {
            const args = getCommandArgs(userId, c.id) ?? {};
            const last = lastSeq(userId, c.id);
            const step = listEvents(userId, c.id, Math.max(0, last - 30), 50).reverse().find((e) => e.type === 'progress' && typeof e.payload?.step === 'string')?.payload.step;
            const done = !['awaiting_approval', 'queued', 'running'].includes(c.state);
            return { id: c.id, state: c.state, createdAt: String(c.createdAt), ...(c.finishedAt ? { finishedAt: String(c.finishedAt) } : {}),
              issueCount: Array.isArray(args.issueIds) ? args.issueIds.length : 0, ...(step ? { step: clamp(step, 200) } : {}),
              ...(done && c.result?.readyToShip === true ? { readyToShip: true } : {}), ...(done && typeof c.result?.summary === 'string' ? { summary: clamp(c.result.summary, 500) } : {}) };
          });
        return respond(s, id, command, { runs });
      }
      case 'loop.start': {
        if (composeRefused(s, entry, id)) return;
        if (!executeAllowed(entry)) return fail(s, id, 'denied', 'This account or project cannot start runs from the phone.');
        const bus = deps.bus();
        if (!bus) return fail(s, id, 'capability_unavailable', 'The command bus is off on this computer.');
        const wait = rate.turn(entry.state.deviceId, deps.now());
        if (wait != null) return rateRefused(s, entry, id, wait);
        try {
          const out = bus.receive(userId, { v: 1, kind: 'issues.implement', idem: `loop-${randomUUID()}`, args: { projectId: p.projectId, issueIds: p.issueIds } }, { client: 'ios-native' });
          audit('loop_start', { peer: entry.peer, userId, deviceId: entry.state.deviceId, detail: `issues=${p.issueIds.length}`, dedupeKey: `${entry.state.deviceId}:loop_start` });
          return respond(s, id, command, { id: out.command.id, state: out.command.state });
        } catch (e) { return fail(s, id, e?.status === 403 ? 'denied' : e?.status === 404 ? 'not_found' : 'invalid_payload', clamp(String(e?.message || 'The run could not be queued.'), 300)); }
      }
      case 'loop.cancel': {
        if (composeRefused(s, entry, id)) return;
        const bus = deps.bus();
        if (!bus) return fail(s, id, 'capability_unavailable', 'The command bus is off on this computer.');
        const c = getCommand(userId, p.id);
        if (!c || c.kind !== 'issues.implement') return fail(s, id, 'not_found', 'That run is not on this computer.');
        try { bus.cancel(userId, p.id); } catch (e) { if (e?.code !== 'ALREADY_FINISHED') return fail(s, id, 'invalid_payload', clamp(String(e?.message || 'The run could not be cancelled.'), 300)); return respond(s, id, command, { cancelled: false }); }
        audit('loop_cancel', { peer: entry.peer, userId, deviceId: entry.state.deviceId, dedupeKey: `${entry.state.deviceId}:loop_cancel` });
        return respond(s, id, command, { cancelled: true });
      }
      case 'host.snapshot': {
        if (!p.topics.every((t) => t === 'chat')) {
          return fail(s, id, 'capability_unavailable', 'This computer serves only the chat snapshot.', { hint: 'Served topics: chat' });
        }
        const messages = await lines(userId, HOST_API_LIMITS.defaultListItems);
        return respond(s, id, command, { snapshots: { chat: { messages } } });
      }
      case 'projects.list': {
        return respond(s, id, command, projectsListResult(getDb(), userId));
      }
      case 'chat.snapshot': {
        const limit = p.limit ?? HOST_API_LIMITS.defaultListItems;
        return respond(s, id, command, { messages: await lines(userId, limit, p.projectId ?? null, p.surface) });
      }
      case 'chat.resume':
        return resume(s, entry, id, p);
      case 'chat.send': {
        // Text only (fixtures/security/compose.json imagesAllowed:false): the engine would read `[binary:` framing as an image.
        if ((p.attachments ?? []).some(isBinaryAttachment)) return fail(s, id, 'invalid_payload', 'Attachments must be plain text; images are not accepted.');
        // Talk picks no mode or model and takes no files: it is spoken practice, text only.
        if (p.surface === 'talk' && (p.attachments ?? []).length) return fail(s, id, 'invalid_payload', 'Talk takes text only.');
        if (p.surface === 'talk' && (p.mode !== undefined || p.model !== undefined)) return fail(s, id, 'invalid_payload', 'Talk takes no mode or model.');
        if (p.surface === 'talk' && canonicalTalkLanguage(p.language) === null) return fail(s, id, 'invalid_payload', 'Unknown language.');
        const picks = p.mode !== undefined || p.model !== undefined;
        if (picks && composeRefused(s, entry, id)) return;
        if (p.mode === 'execute' && !executeAllowed(entry)) return fail(s, id, 'denied', 'This account or project cannot run code changes from the phone.');
        if (p.mode === 'execute' && executeRefused(s, entry, id)) return;
        const wait = rate.turn(entry.state.deviceId, deps.now());
        if (wait != null) return rateRefused(s, entry, id, wait);
        if (owned.has(internalId(entry.num, id))) return fail(s, id, 'busy', 'That request id is still running.');
        if ([...owned.values()].some((o) => o.session === s)) return fail(s, id, 'busy', 'A chat turn is already running on this connection.');
        if (p.model !== undefined && !offersModel(await modelsFor(userId), p.model)) {
          return fail(s, id, 'denied', 'That model is not offered on this computer — pick another.');
        }
        if (picks) {
          const deviceId = entry.state.deviceId;
          audit('compose_send', { peer: entry.peer, userId, deviceId, detail: `mode=${p.mode ?? 'auto'} model=${p.model ?? 'default'} files=${p.attachments?.length ?? 0}`,
            dedupeKey: `${deviceId}:${p.mode ?? 'auto'}:${p.model ?? ''}` });
        }
        const chatSessionId = await quickChatFor(userId, p.projectId ?? null, p.surface);
        if (sessions.get(s) !== entry) return;
        return startTurn(s, entry, id, p, chatSessionId);
      }
      case 'chat.options': {
        if (readRefused(s, entry, id)) return;
        audit('chat_options', { peer: entry.peer, userId, deviceId: entry.state.deviceId, dedupeKey: entry.state.deviceId });
        return respond(s, id, command, optionsOf(await modelsFor(userId), executeAllowed(entry) && toolApprovalsUsable(entry)));
      }
      case 'chat.cancel': {
        // Also this device's detached turns: an old client never resumes, so cancel is its only way to stop one.
        const mine = [...owned.values()].filter((o) => !o.zombie && (o.session === s
          || (o.session === null && o.userId === userId && o.deviceId === entry.state.deviceId)));
        for (const o of mine) requestCancel(o);
        return respond(s, id, command, { cancelled: mine.length > 0 });
      }
      case 'chat.delete': {
        // Gated like chat.history.clear, and scoped like chat.history: only a chat chat.sessions lists for this projectId.
        // Talk transcripts are the phone's own practice log, so they go even when chat clearing is off.
        if (!deps.chatClearEnabled() && !isTalkSession(userId, p.sessionId)) return fail(s, id, 'denied', 'Deleting chats is turned off on this computer.');
        if ([...owned.values()].some((o) => o.userId === userId)) return fail(s, id, 'busy', 'A chat turn is running — try again when it ends.', { retryable: true });
        const session = await deps.read.history(userId, p.sessionId, { limit: 1 });
        if (!session) return respond(s, id, command, { deleted: false });
        if ((session.projectId ?? null) !== (p.projectId ?? null)) {
          audit('project_denied', { peer: entry.peer, userId, deviceId: entry.state.deviceId, detail: 'mismatch', dedupeKey: `${entry.state.deviceId}:delete:mismatch` });
          return fail(s, id, 'denied', 'PROJECT_MISMATCH: That chat belongs to another project.');
        }
        const deleted = deleteChatSession(userId, p.sessionId);
        audit('chat_delete', { peer: entry.peer, userId, deviceId: entry.state.deviceId });
        return respond(s, id, command, { deleted });
      }
      case 'chat.history.clear': {
        if (!deps.chatClearEnabled()) return fail(s, id, 'denied', 'Clearing the phone chat is turned off on this computer.');
        // A turn accepted here may not hold the engine's lock yet (mode classification runs first).
        if ([...owned.values()].some((o) => o.userId === userId)) return fail(s, id, 'busy', 'A chat turn is running — try again when it ends.', { retryable: true });
        const chatSessionId = deps.quickChat.get(userId, p.projectId ?? null, p.surface);
        if (!chatSessionId) return respond(s, id, command, { cleared: true });
        const out = await deps.clear(userId, chatSessionId);
        if (!out?.cleared) return fail(s, id, 'busy', 'A chat turn is running — try again when it ends.', { retryable: true });
        return respond(s, id, command, { cleared: true });
      }
      case 'approvals.answer':
        return answer(s, entry, id, { ...p, command }, 'answer', { answers: p.answers });
      case 'toolApprovals.answer':
        // Never always-allow from a client: allow once or deny.
        return answer(s, entry, id, { ...p, command }, p.decision === 'allow_once' ? 'allow' : 'deny', {});
      case 'chat.sessions': {
        if (readRefused(s, entry, id)) return;
        const limit = p.limit ?? READ_LIMITS.sessionsDefault;
        const offset = p.offset ?? 0;
        const projectId = p.projectId ?? null;
        // The phone's Talk list and its normal Chat list are disjoint: each filter runs in SQL, before the page.
        const talk = p.surface === 'talk';
        const rows = await deps.read.sessions(userId, { limit: limit + 1, offset, projectId, talk: talk ? 'only' : 'exclude' });
        return respond(s, id, command, sessionsOf(rows, limit, offset, deps.quickChat.get(userId, projectId, talk ? 'talk' : 'ask')));
      }
      case 'chat.history': {
        if (readRefused(s, entry, id)) return;
        const limit = p.limit ?? READ_LIMITS.historyDefault;
        const session = await deps.read.history(userId, p.sessionId, { limit, beforeSeq: p.beforeSeq });
        // Another user's id reads as unknown: the store query is WHERE user_id = ? AND id = ?.
        if (!session) return fail(s, id, 'not_found', 'That chat is not on this computer.');
        // A session named across project boundaries is refused, never opened. `denied` is the error
        // frame's 403 class; the PROJECT_MISMATCH literal is what the web/iOS pickers already read.
        if ((session.projectId ?? null) !== (p.projectId ?? null)) {
          audit('project_denied', {
            peer: entry.peer, userId, deviceId: entry.state.deviceId, detail: 'mismatch',
            dedupeKey: `${entry.state.deviceId}:history:mismatch`,
          });
          return fail(s, id, 'denied', 'PROJECT_MISMATCH: That chat belongs to another project.');
        }
        return respond(s, id, command, historyOf(session, limit));
      }
      case 'usage.get': {
        if (readRefused(s, entry, id)) return;
        return respond(s, id, command, usageOf(await deps.read.usage(userId)));
      }
      case 'chat.new': {
        const wait = rate.turn(entry.state.deviceId, deps.now()); // a write: the turn bucket, not the read one
        if (wait != null) return rateRefused(s, entry, id, wait);
        if ([...owned.values()].some((o) => o.userId === userId)) return fail(s, id, 'busy', 'A chat turn is running — try again when it ends.', { retryable: true });
        const projectId = p.projectId ?? null;
        await creatingQuickChat.get(`${userId}:${p.surface ?? 'ask'}:${projectId || ''}`); // a first chat being created right now is replaced, not raced
        const sessionId = await deps.quickChat.create(userId, projectId, p.surface);
        deps.quickChat.set(userId, sessionId, projectId, p.surface);
        audit('chat_new', { peer: entry.peer, userId, deviceId: entry.state.deviceId });
        return respond(s, id, command, { sessionId });
      }
      case 'push.config': {
        if (readRefused(s, entry, id)) return;
        return respond(s, id, command, await deps.push.config(userId, entry.state.deviceId));
      }
      case 'push.register': {
        const deviceId = entry.state.deviceId;
        const t = pushTargetOf(p);
        if (!t.ok) {
          audit('push_refused', { peer: entry.peer, userId, deviceId, detail: String(p.kind), dedupeKey: `${deviceId}:push` });
          return fail(s, id, 'invalid_payload', t.message);
        }
        const wait = rate.turn(deviceId, deps.now());
        if (wait != null) return rateRefused(s, entry, id, wait);
        await deps.push.register(userId, deviceId, t.target);
        const detail = t.target.kind === 'apns' ? `apns ${t.target.environment}` : `webpush ${new URL(t.target.endpoint).hostname}`;
        audit('push_register', { peer: entry.peer, userId, deviceId, detail, dedupeKey: `${deviceId}:${detail}` });
        return respond(s, id, command, { registered: true });
      }
      case 'push.unregister': {
        const deviceId = entry.state.deviceId;
        const wait = rate.turn(deviceId, deps.now());
        if (wait != null) return rateRefused(s, entry, id, wait);
        const removed = Boolean(await deps.push.unregister(userId, deviceId));
        audit('push_unregister', { peer: entry.peer, userId, deviceId });
        return respond(s, id, command, { removed });
      }
      default:
        return fail(s, id, 'unknown_command', 'This host does not serve that command.');
    }
  }

  return {
    opened, receive, closed, closeAll, capabilitiesChanged, disconnectDevice,
  };
}
