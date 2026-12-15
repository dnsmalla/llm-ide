// The task registry's HTTP adapter (feature auto_tasks). Every task's prompt/route is fixed by the registry; this
// route never accepts a prompt, a command or a repo path. The desktop is the only caller (D14): a JWT-only or hub
// caller gets 403 HOST_PROOF_REQUIRED before the body is read.
import { getDb } from '../kb/db.mjs';
import { randomUUID } from 'node:crypto';
import { sendJSON, readBody, parseJSON, onClientDisconnect } from '../core/utils.mjs';
import { resolveProjectRoot } from '../kb/project-roots.mjs';
import { verifyBusHostProof } from '../core/host-approval.mjs';
import { authorizeAction, projectScopeRefusal } from '../server/route-authority.mjs';
import { getSecret } from '../server/vault.mjs';
import { config } from '../core/config.mjs';
import { TASKS } from '../core/task-registry.generated.mjs';
import { runCoreTask, TaskCoreError } from '../agents/task-runner.mjs';
import { TASK_CLASS } from '../agents/task-classes.mjs';
import { runSourcesUpdate } from './bus/sources-update.mjs';
import { KIND_CLASS } from './bus/executor.mjs';
import { runTask, engineIdFor } from './bus/engines.mjs';
import { meterAgentRun } from './bus/metering.mjs';
import { runGit } from './bus/git-safe.mjs';
import { scopedProjectRoot, scopedRepoRoot, defaultProjectAllowed } from './bus/project-scope.mjs';
import { runReviewTask } from '../agents/tasks/review.mjs';
import { runGrouped } from '../core/process-group.mjs';
import { resolveAgentRoute } from '../providers/tier-routing.mjs';

const BODY_KEYS = new Set(['projectId', 'args']);

// What a registry task's `runner.needs` may ask the route for. Each need resolves to deps; only the route reads the vault.
const NEEDS = Object.freeze({
  trackerCreds: (userId) => ({
    creds: {
      github: { token: getSecret(getDb(), userId, 'github.token') || undefined },
      backlog: { apiKey: getSecret(getDb(), userId, 'backlog.apiKey') || undefined },
      linear: { apiKey: getSecret(getDb(), userId, 'linear.apiKey') || undefined },
    },
  }),
  // The checked project folder. The handler resolves it (scopedProjectRoot) and passes it as `projectRoot`; no dep.
  projectRoot: () => ({}),
});

// The real collaborators of the agent ports. A test replaces them through `ctx.taskPorts`; the router never does.
const DEFAULT_PORTS = Object.freeze({
  runTask,
  engineIdFor,
  runGit,
  spawn: (cmd, argv, opts = {}) => runGrouped(cmd, argv, opts),
  resolveProjectRoot,
  projectAllowed: defaultProjectAllowed,
  // Settings → Model routing → Auto Tasks: the tier an agent task runs on when the desktop names no model.
  agentRoute: (userId) => resolveAgentRoute(userId, 'autoTasks'),
});

const MODEL_RE = /^[A-Za-z0-9._:/[\]-]{1,128}$/;

/** The dollars the agent run spent, or null when the engine reported none. */
function runCostOf(run) {
  const cost = run?.usage?.costUsd;
  return typeof cost === 'number' && Number.isFinite(cost) ? cost : null;
}

/** The status meeting's per-agent role cards, loaded on the first meeting request (never at boot). */
async function meetingRoleDeps() {
  try {
    const { meetingRoleCards, roleCard } = await import('../llm_agent/meeting-roles.mjs');
    return { roleCards: meetingRoleCards, roleCard };
  } catch {
    // A broken skill module must not refuse the meeting: the task falls back to a neutral role card.
    return {};
  }
}

// The agent runner's port per bus kind: the engine, git and spawn come from `ports`; agents/ never imports them.
const AGENT_PORTS = Object.freeze({
  review: async ({ task, userId, projectRoot, projectId, args, signal, emit, ports }) => {
    const { repo, model, focusText } = args;
    if (model !== undefined && !MODEL_RE.test(model)) throw Object.assign(new Error('model is not valid'), { code: 'TASK_BAD_ARG' });
    // A clone folder inside the project (the linked repo) is what the review reads; it must pass the same checks.
    const cwd = repo === undefined ? projectRoot : scopedRepoRoot(userId, projectRoot, repo, { allowed: ports.projectAllowed });
    // A model the desktop names (a usage-cap fallback) wins; otherwise the Auto Tasks tier; else the engine default.
    const route = model === undefined ? ports.agentRoute(userId) : null;
    const engine = model !== undefined ? { provider: 'anthropic', model } : route ? { provider: route.provider, model: route.model } : null;
    let run = null;
    const r = await runReviewTask({
      userId,
      args: {
        ...task.runner.busArgs,
        ...(focusText !== undefined ? { focusText } : {}),
        ...(engine ? { engine } : {}),
      },
      cwd,
      signal,
      spawn: ports.spawn,
      emit,
      deterministicFirst: task.runner.deterministicFirst ?? null,
      deps: {
        runTask: (opts) => ports.runTask(opts).then((answer) => { run = answer; return answer; }),
        engineIdFor: ports.engineIdFor,
        runGit: ports.runGit,
      },
    });
    if (run) meterAgentRun({ userId, run, source: 'auto-task', endpoint: `auto-task:${task.id}`, projectId: projectId ?? null, requestId: `task-${randomUUID()}` });
    return { ok: true, summary: r.text.split('\n').find((l) => l.trim()) ?? 'completed', output: r.text, warnings: r.truncated ? ['The review was truncated.'] : [], costUsd: runCostOf(run) };
  },
});

function publicTask(task) {
  const runner = task.runner;
  return {
    id: task.id,
    label: task.label,
    group: task.group,
    description: task.description,
    aliases: task.aliases,
    runner: runner ? {
      kind: runner.kind,
      ...(runner.route ? { route: runner.route } : {}),
      ...(runner.busKind ? { busKind: runner.busKind } : {}),
      ...(runner.action ? { action: runner.action } : {}),
      ...(runner.timeoutSeconds ? { timeoutSeconds: runner.timeoutSeconds } : {}),
    } : null,
    input: task.input,
    output: task.output,
    schedule: task.schedule,
    scope: task.scope,
    readOnly: task.readOnly,
    requiresRepo: task.requiresRepo,
    requiresLocalHost: task.requiresLocalHost,
    features: task.features,
    availability: task.availability,
    revision: task.revision,
  };
}

function taskEnabled(task) {
  const enabled = config.features;
  return enabled == null || task.features.every((f) => enabled.has(f));
}

function failure(res, status, code, message, details) {
  sendJSON(res, status, { error: { code, message, ...(details ? { details } : {}) } });
  return true;
}

export async function handleTaskRoutes(req, res, ctx) {
  const { userId } = ctx;
  const path = String(ctx.url || req.url || '').split('?')[0];
  if (!path.startsWith('/kb/tasks')) return false;

  if (req.method === 'GET' && path === '/kb/tasks') {
    const tasks = TASKS.filter(taskEnabled)
      .filter((t) => t.availability.status === 'available' || t.availability.status === 'unported')
      // A Loop-stage agent task (no busKind) runs only inside a Loop; this route could only refuse it.
      .filter((t) => t.runner?.kind !== 'agent' || Object.hasOwn(AGENT_PORTS, t.runner.busKind ?? ''))
      .map(publicTask);
    sendJSON(res, 200, { tasks });
    return true;
  }

  const m = /^\/kb\/tasks\/([^/]+)\/run$/.exec(path);
  if (req.method !== 'POST' || !m) {
    if (path.startsWith('/kb/tasks/')) return failure(res, 404, 'NOT_FOUND', 'Not found');
    return false;
  }

  if (!verifyBusHostProof(req)) return failure(res, 403, 'HOST_PROOF_REQUIRED', 'This route is for the desktop app only');

  let raw;
  try { raw = parseJSON(await readBody(req, 64 * 1024)); } catch { return failure(res, 400, 'VALIDATION_FAILED', 'Invalid JSON body'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return failure(res, 400, 'VALIDATION_FAILED', 'body must be an object');
  for (const key of Object.keys(raw)) if (!BODY_KEYS.has(key)) return failure(res, 400, 'VALIDATION_FAILED', `unknown field ${key.slice(0, 40)}`);
  if (raw.args !== undefined && (!raw.args || typeof raw.args !== 'object' || Array.isArray(raw.args))) {
    return failure(res, 400, 'VALIDATION_FAILED', 'args must be an object');
  }
  if (raw.projectId !== undefined && typeof raw.projectId !== 'string') return failure(res, 400, 'VALIDATION_FAILED', 'projectId must be a string');
  let taskId;
  try { taskId = decodeURIComponent(m[1]); } catch { return failure(res, 404, 'TASK_NOT_FOUND', 'Unknown task.'); }
  const found = TASKS.find((t) => t.id === taskId || t.aliases.includes(taskId));
  if (!found) return failure(res, 404, 'TASK_NOT_FOUND', `Unknown task "${taskId}".`);
  // An alias entry (retired id, e.g. updateIssues) runs the task it points at, one hop, as the core adapter does.
  // (conformance-tasks.mjs guarantees the target exists and is available.)
  const task = found.availability.status === 'alias' ? TASKS.find((t) => t.id === found.aliasOf) : found;
  if (!taskEnabled(task)) {
    const feature = task.features.find((f) => config.features != null && !config.features.has(f));
    return failure(res, 404, 'feature_disabled', `The ${feature} feature is off.`, { feature });
  }
  if (task.availability.status !== 'available') return failure(res, 404, 'TASK_NOT_AVAILABLE', task.availability.reason ?? 'This task is not available.');
  const argSpecs = task.runner?.args ?? {};
  const runArgs = {};
  for (const [key, rawValue] of Object.entries(raw.args ?? {})) {
    const spec = argSpecs[key];
    if (!spec) return failure(res, 400, 'VALIDATION_FAILED', `unknown args field ${key.slice(0, 40)}`);
    // Host API args are strings only, so a string[] arrives as newline-separated text.
    const value = spec.type !== 'string' && typeof rawValue === 'string'
      ? rawValue.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)
      : rawValue;
    const ok = spec.type === 'string'
      ? typeof value === 'string' && value.length <= spec.maxLength
      : Array.isArray(value) && value.length <= (spec.maxItems ?? 50) && value.every((v) => typeof v === 'string' && v.length <= spec.maxLength);
    if (!ok) return failure(res, 400, 'VALIDATION_FAILED', `args.${key.slice(0, 40)} is not valid`);
    runArgs[key] = value;
  }
  if (task.scope === 'project' && !raw.projectId) return failure(res, 400, 'PROJECT_REQUIRED', 'This task runs on a registered project.');
  // A hub accepts a project-scoped task only for a known project (the same rule the Issues board's writes follow).
  if (task.scope === 'project') {
    const scope = projectScopeRefusal(getDb(), userId, raw.projectId);
    if (scope) return failure(res, scope.status, scope.code, scope.message);
  }
  const cls = task.runner?.kind === 'core-route' ? TASK_CLASS[task.runner.route] : task.runner?.kind === 'agent' ? KIND_CLASS[task.runner.busKind] : null;
  if ((task.runner?.kind === 'core-route' || task.runner?.kind === 'agent') && !cls) {
    return failure(res, 400, 'TASK_BAD_ROUTE', `Task "${task.id}" has no action class.`);
  }
  if (cls) {
    const decision = authorizeAction(getDb(), userId, cls, { req, ...(raw.projectId ? { projectId: raw.projectId } : {}) });
    if (!decision.ok) return failure(res, decision.status, decision.code, decision.message);
  }
  // An agent task, and a core task that asks for it, runs in one registered project; the root is the same
  // realpath-checked one a bus job runs in.
  const ports = { ...DEFAULT_PORTS, ...(ctx.taskPorts ?? {}) };
  let projectRoot = null;
  if (task.runner?.kind === 'agent' || task.runner?.needs?.includes('projectRoot')) {
    try { projectRoot = scopedProjectRoot(userId, raw.projectId, { resolve: ports.resolveProjectRoot, allowed: ports.projectAllowed }); } catch (err) {
      return err.message === 'project_not_registered'
        ? failure(res, 404, 'project_not_registered', 'The project is not registered.')
        : failure(res, 403, 'project_not_allowed', 'This project folder is not on your allowed list. Add it under Library → Sources → Repositories, then run again.');
    }
  }

  // The run stops when the client goes away before the answer is sent (the desktop's Stop, or a closed app).
  const ac = new AbortController();
  onClientDisconnect(req, res, () => ac.abort());
  // The Host API gateway calls this handler in-process and asks for a cancellable run; a phone's Stop aborts it.
  if (ctx.signal) {
    ctx.signal.addEventListener('abort', () => ac.abort(), { once: true });
    if (ctx.signal.aborted) ac.abort(); // a listener never fires for an abort that already happened
  }
  const port = task.runner?.kind === 'agent' ? AGENT_PORTS[task.runner.busKind] : undefined;
  const deps = {
    runSourcesUpdate,
    // Read-only git for a core task, through the hardened runner: stdout without its trailing whitespace, or null
    // when git fails (not a repository, no upstream). A core task never sees git's error text. The run's signal goes
    // to the process, so Stop ends a git that hangs.
    git: async (cwd, args) => {
      try {
        const r = await ports.runGit((cmd, argv, opts = {}) => ports.spawn(cmd, argv, { ...opts, signal: ac.signal }), cwd, args);
        return r.code === 0 ? String(r.stdout ?? '').trimEnd() : null;
      } catch { return null; }
    },
    // A test replaces the meeting itself through `ctx.taskPorts`; the router never does.
    ...(ports.runStatusMeeting ? { runStatusMeeting: ports.runStatusMeeting } : {}),
    // Lazy: the meeting role cards read the agent-kit skills. The import stays off the boot path and
    // agents/ never imports llm_agent/ (ESLint boundary); the route is the only layer that may.
    ...(task.id === 'meeting.repo_status' ? await meetingRoleDeps() : {}),
    ...(port ? { runAgent: (run) => port({ ...run, ports, projectId: raw.projectId ?? null }) } : {}),
    ...(task.runner?.needs ?? []).reduce((acc, need) => ({ ...acc, ...NEEDS[need]?.(userId) }), {}),
  };
  try {
    const result = await runCoreTask({
      taskId: task.id,
      userId,
      projectRoot,
      projectId: raw.projectId ?? null,
      args: runArgs,
      signal: ac.signal,
      deps,
    });
    sendJSON(res, 200, result);
    return true;
  } catch (err) {
    if (err instanceof TaskCoreError) {
      const status = err.code === 'feature_disabled' ? 404 : err.code === 'TASK_NOT_FOUND' || err.code === 'TASK_NOT_AVAILABLE' ? 404 : err.code === 'TASK_LOCAL_ONLY' ? 400 : 500;
      return failure(res, status, err.code, err.message, err.details);
    }
    return failure(res, 500, 'TASK_FAILED', 'The task could not run.');
  }
}
