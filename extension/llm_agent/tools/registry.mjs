//
// Single source of truth for every "special function" the /code-assist
// agent loop can dispatch, engine-agnostic. The v2 engine (sdk/tools.mjs) and the provider adapter (adapter/tool-bridge.mjs) mount it; the classic
// v2 (sdk/tools.mjs) both derive their dispatch/mount tables from
// entries()/names() instead of hand-maintaining their own copy.
//
// Deliberately does NOT carry `description`/schema: those already live in
// llm_agent/global/<name>.md frontmatter (loaded once at boot into
// globalSkills — see skills/registry.mjs), and a third copy here would
// recreate the exact two-place-drift bug class this module exists to close.
// `execute(args, ctx)` is a thin reference to the existing handler; `ctx` is
// the same superset context object route.mjs already builds per request
// PLUS `loopCtx` (`ask-internal`/`ask-subagent` read it for `depth`;
// `run-bash` reads it for `emit`). `loopCtx` is also the ENGINE
// DISCRIMINATOR: only the legacy dispatch path (buildDispatch, below) ever
// sets it — v2 calls `execute` with sdk/tools.mjs's flat toolCtx, which has no
// such field. run-bash relies on that to know which engine owns its gate.
//
// `kind` is a NEW safety axis, independent of the .md frontmatter's
// 'read'/'write' kind (which drives the unrelated client-side pendingTool
// flow in loop.mjs). Only 'act' entries carry a `gate(args) ->
// 'blocked'|'auto'|'prompt'`; entries with no meaningful safety tiering
// (task-create/task-update) get the constant `autoGate`.
import { askInternal } from './handlers/ask-internal.mjs';
import { askSubagent } from './handlers/ask-subagent.mjs';
import { handleWebSearch } from './handlers/web-search.mjs';
import { handleFetchUrl } from './handlers/fetch-url.mjs';
import { handleListFiles, handleReadFile, buildTrustedRoots } from './handlers/repo-files.mjs';
import { handleFindCode } from './handlers/find-code.mjs';
import { handleCheckCitations } from './handlers/check-citations.mjs';
import { searchKb } from './handlers/search-kb.mjs';
import { handleCodeRelations } from './handlers/code-relations.mjs';
import { tasks } from './handlers/session-tasks.mjs';
import { handleRunBash, resolveBashCwd } from './handlers/run-bash.mjs';
import { handleProjectMemory } from './handlers/project-memory.mjs';
import { handleLoadSkill } from './handlers/load-skill.mjs';
import { handleDecide } from './handlers/decide.mjs';
import { handleIssueCreate, handleIssueComment } from './handlers/issues.mjs';
import { runBashGate, autoGate, bashNeedsPerCallApproval, mentionsLearnedKnowledge } from './gates.mjs';
import { isGitPushCommand, pushOffMessage } from '../../core/git-push-command.mjs';
import { pushOffProviders } from '../../kb/user.mjs';
import { registerDecision, abortDecisionsForSession } from '../sdk/decisions.mjs';
import { isAllowedByRule, suggestRule, addRule } from '../../kb/tool-permissions.mjs';
import { neutralizePromptFences } from '../../core/utils.mjs';
import { resolveTier, resolveFeatureRoute, featureTierName } from '../../providers/tier-routing.mjs';

// The turn's abort signal, wherever the driving engine puts it. v2
// (sdk/tools.mjs) sets `signal` on its flat toolCtx; the legacy loop nests its
// per-call ctx under `loopCtx`. Both are the SAME cancellation — the route's
// client-disconnect controller — so every consumer here reads it through this
// one accessor rather than picking one shape and silently ignoring the other.
export function signalFor(ctx) {
  return ctx?.signal ?? ctx?.loopCtx?.signal;
}

const ABORTED_ERROR = 'Cancelled — the user stopped this turn before the tool ran.';

/**
 * `{ error }` when the turn is ALREADY cancelled, else null.
 *
 * Applied at both dispatch points (buildDispatch below, and the mounted tool
 * in sdk/tools.mjs) so no entry can start work after a Stop. It is a returned
 * error rather than a throw because that is the shape every caller in this
 * file already handles; a throw would surface as "tool threw" noise on a path
 * the user deliberately ended.
 */
export function abortedResult(ctx) {
  return signalFor(ctx)?.aborted ? { error: ABORTED_ERROR } : null;
}

const ENTRIES = [
  {
    name: 'ask-internal',
    kind: 'read',
    // `signal` matters here as much as it does for run-bash: this handler runs
    // a full nested agent loop IN THIS PROCESS, so an un-signalled delegation
    // kept calling the model after the user hit Stop. On v2 the SDK's
    // abortController only kills its CLI subprocess, never this.
    execute: (args, ctx) => askInternal(args, {
      agentContext: ctx.agentContext,
      runClaude: ctx.runClaude,
      kb: ctx.kb,
      userId: ctx.userId,
      depth: ctx.loopCtx?.depth ?? 1,
      internalSkills: { skills: ctx.userSkills, base: ctx.internalSkills?.base },
      model: ctx.internalModel,
      signal: signalFor(ctx),
    }),
  },
  {
    name: 'ask-subagent',
    kind: 'read',
    execute: (args, ctx) => askSubagent(args, {
      // Read only for workspaceRoot (a granted search-kb's scope); the
      // subagent's own prompt context stays isolated.
      agentContext: ctx.agentContext,
      runClaude: ctx.runClaude,
      kb: ctx.kb,
      userId: ctx.userId,
      subagents: ctx.userSubagents,
      defaultModel: ctx.subagentModel,
      // Bound to this user; resolved lazily, only when a subagent actually runs.
      resolveTier: (tier) => resolveTier(ctx.userId, tier),
      // `tier` rides along so the subagent's result `meta` can name it.
      resolveFeatureRoute: (feature) => {
        const route = resolveFeatureRoute(ctx.userId, feature);
        return route ? { ...route, tier: featureTierName(ctx.userId, feature) } : null;
      },
      depth: ctx.loopCtx?.depth ?? 1,
      internalSkillsBase: ctx.internalSkills?.base,
      signal: signalFor(ctx),
    }),
  },
  { name: 'web-search', kind: 'read', execute: (args, ctx) => handleWebSearch(args, { userId: ctx.userId }) },
  // Calibrated yes/no / pick-one / score decisions about given material —
  // Jev when the user's `decisions` role routes to it, else one LLM call in
  // Jev's answer shape (tools/decide.mjs). Read-only: it judges, never acts,
  // so every mode (and a subagent that opts in) may use it.
  { name: 'decide', kind: 'read', execute: (args, ctx) => handleDecide(args, { userId: ctx.userId, signal: signalFor(ctx) }) },
  { name: 'fetch-url', kind: 'read', execute: (args, ctx) => handleFetchUrl(args, { userId: ctx.userId }) },
  { name: 'list-files', kind: 'read', execute: (args, ctx) => handleListFiles(args, { roots: ctx.readableRoots }) },
  { name: 'read-file', kind: 'read', execute: (args, ctx) => handleReadFile(args, { roots: ctx.readableRoots }) },
  {
    name: 'find-code',
    kind: 'read',
    execute: (args, ctx) => handleFindCode(args, {
      userId: ctx.userId,
      roots: ctx.readableRoots,
      workspaceRoot: ctx.agentContext?.workspaceRoot,
      activeRepoRoot: ctx.agentContext?.activeRepoRoot,
    }),
  },
  {
    name: 'code-relations',
    kind: 'read',
    execute: (args, ctx) => handleCodeRelations(args, {
      userId: ctx.userId,
      roots: ctx.readableRoots,
      workspaceRoot: ctx.agentContext?.workspaceRoot,
      activeRepoRoot: ctx.agentContext?.activeRepoRoot,
    }),
  },
  {
    name: 'check-citations',
    kind: 'read',
    execute: (args, ctx) => handleCheckCitations(args, {
      userId: ctx.userId,
      roots: ctx.readableRoots,
      workspaceRoot: ctx.agentContext?.workspaceRoot,
      activeRepoRoot: ctx.agentContext?.activeRepoRoot,
    }),
  },
  // Unifies legacy's search-kb with the v2-only kb_search (sdk/tools.mjs
  // wrote a near-duplicate during the P1 spike — same kb.search call, a
  // slightly richer {query, limit} schema and {hits, total} shape). One
  // execute, one name, per the spec's §4 finding.
  { name: 'search-kb', kind: 'read', execute: (args, ctx) => searchKb(args, { kb: ctx.kb, userId: ctx.userId, workspaceRoot: ctx.agentContext?.workspaceRoot }) },
  // Reads one SKILL.md out of the user's own library so a skill that ends by
  // naming another skill can hand over to it (plan/plan-pipeline.mjs's
  // stage 2 is the motivating case). kind:'read' by construction — it
  // resolves the id through the catalog-gated reader and returns text —
  // which also makes it available in every restricted mode, where the
  // hand-off matters most.
  { name: 'load-skill', kind: 'read', execute: (args, ctx) => handleLoadSkill(args, { userId: ctx.userId, pluginSkills: ctx.userSkills }) },
  { name: 'task-list', kind: 'read', execute: (args, ctx) => ({ tasks: tasks.listTasks(ctx.userId, ctx.sessionId) }) },
  {
    name: 'issue-create',
    kind: 'act',
    gate: () => 'prompt',
    execute: (args, ctx) => handleIssueCreate(args, ctx),
  },
  {
    name: 'issue-comment',
    kind: 'act',
    gate: () => 'prompt',
    execute: (args, ctx) => handleIssueComment(args, ctx),
  },

  {
    name: 'task-create',
    kind: 'act',
    gate: autoGate,
    execute: (args = {}, ctx) => tasks.createTask(ctx.userId, ctx.sessionId, args.title),
  },
  {
    name: 'task-update',
    kind: 'act',
    gate: autoGate,
    execute: (args = {}, ctx) => tasks.updateTask(ctx.userId, ctx.sessionId, args.taskId, { status: args.status, title: args.title }),
  },
  {
    name: 'run-bash',
    kind: 'act',
    // The gate sees `args.cwd` too: a relocated command must be judged where
    // it will run, not where the workspace is. (No ctx here, so a relative
    // cwd cannot be rooted and prompts, and with no trusted-roots list test
    // runners prompt too; handleRunBash's containment is the backstop once
    // approved.)
    gate: (args) => runBashGate(args.command, args.cwd),
    async execute(args, ctx) {
      // Built once and used for EVERY handleRunBash call below, so a new
      // approval outcome can't accidentally drop the abort signal.
      // signalFor reads BOTH engine shapes: `ctx.signal` is v2's flat toolCtx
      // (set by sdk/tools.mjs from runAgentV2Turn's abortController) and
      // `ctx.loopCtx.signal` is the legacy loop's per-call ctx. Whichever
      // engine is driving, an aborted turn has to take the spawned process
      // group with it rather than leaving an `npm test` running for the rest
      // of its 120 s timeout. (v2 cannot actually reach run-bash today —
      // engine.mjs disallows it in both tool policies — but the value is read
      // through the same accessor as every other entry, so this cannot rot.)
      const bashCtx = {
        workspaceRoot: ctx.agentContext?.workspaceRoot,
        signal: signalFor(ctx),
      };
      // ONE gate per engine. `ctx.loopCtx` is the discriminator:
      //
      //  - PRESENT  => legacy engine. buildDispatch (below) always nests the
      //    loop's per-call ctx under `loopCtx`, and loop.mjs always passes one
      //    (`{ userId, kb, handlers, depth, emit }`). Legacy has no SDK-level
      //    permission hook, so THIS function is the gate — full gate + park
      //    logic below, unchanged.
      //  - ABSENT   => v2 engine. sdk/tools.mjs's toolCtx has no `loopCtx`
      //    field at all. On v2 the SOLE gate is engine.mjs's `canUseTool`
      //    (run-bash is deliberately NOT in `allowedTools`, so the SDK must
      //    consult it): by the time the SDK actually invokes the mounted tool
      //    function, canUseTool has already returned 'allow' for this exact
      //    invocation. Re-gating here would be redundant AND broken — there is
      //    no emit channel on v2, so a second parked decision could never be
      //    answered and would hang the registry's full timeout before
      //    denying (DEFAULT_TIMEOUT_MS in ../sdk/decisions.mjs — 15 minutes,
      //    not the 300 s this comment used to claim).
      if (!ctx.loopCtx) {
        return handleRunBash(args, bashCtx);
      }
      // Gate FIRST, always-allow only short-circuits the 'prompt' tier —
      // see the identical fix + rationale in Task 7's canUseTool. Checking
      // always-allow before the gate would let a run-bash always-allowed for
      // one safe command bypass the blocked check on every later invocation.
      // Judge the command in the directory it will actually run in — the
      // same resolution handleRunBash performs (and refuses when a
      // model-supplied cwd escapes the workspace).
      const resolvedCwd = resolveBashCwd(args, bashCtx);
      if (resolvedCwd.error) return { error: resolvedCwd.error };
      const decision = runBashGate(args.command, resolvedCwd.cwd, {
        trustedRoots: buildTrustedRoots(ctx.userId),
      });
      if (decision === 'blocked') return { error: 'Command blocked for safety. Confirm destructive operations with the user before running.' };
      // Settings → Repositories "Push" off: refused before Bypass or a saved rule, as on a Claude turn's Bash.
      if (isGitPushCommand(args.command)) {
        const refused = pushOffMessage(pushOffProviders(ctx.userId));
        if (refused) return { error: refused };
      }
      // A command naming the learned-knowledge folder asks every time, whatever the settings say (as on Bash).
      const learned = mentionsLearnedKnowledge(args.command);
      if (decision === 'auto' && !learned) return handleRunBash(args, bashCtx);
      // Bypass (the chat's permission setting) skips the prompt only, after the gate above (turn/approval-policy.mjs).
      if (ctx.loopCtx.allowAll === true && !learned) return handleRunBash(args, bashCtx);
      // decision === 'prompt' — a saved project rule only matters here.
      // ...but never for a sensitive-path / expanding command: those are
      // approved per call, whatever rules are saved.
      const perCall = bashNeedsPerCallApproval(args.command, resolvedCwd.cwd);
      if (!perCall && !learned && isAllowedByRule(ctx.userId, bashCtx.workspaceRoot, 'run-bash', args)) {
        return handleRunBash(args, bashCtx);
      }
      // No live emit channel => no human can ever see this approval. That is
      // exactly the BUFFERED (non-SSE) /code-assist path, which passes no
      // onProgress at all (server/ai-routes.mjs): parking there would hang the
      // turn for the registry's full timeout (see ../sdk/decisions.mjs
      // DEFAULT_TIMEOUT_MS) and then deny anyway. Fail fast
      // with an actionable message instead.
      if (typeof ctx.loopCtx.emit !== 'function') {
        return { error: 'This command needs interactive approval — please use a message that streams a live response.' };
      }
      // Same park-and-await pattern as v2's canUseTool, reusing the SAME
      // dependency-free decisions.mjs registry (spec §7).
      const sessionKey = ctx.agentContext?.sessionId;
      // Same "always allow" offer as v2: a project-scoped command-prefix rule,
      // or none for a compound command (then the answer is only "once").
      const rule = bashCtx.workspaceRoot && !perCall ? suggestRule('run-bash', args) : null;
      const suggestion = rule ? { ...rule, scope: 'project' } : null;
      const { requestId, promise } = registerDecision({ sdkSessionId: sessionKey, userId: ctx.userId, kind: 'ToolApproval' });
      try {
        // buildDispatch's dispatch function is `(args, loopCtx) =>
        // entry.execute(args, { ...ctx, loopCtx })` — the per-call ctx that
        // runReadHandler/runNativeAgentLoop pass in arrives HERE as
        // `ctx.loopCtx`, not spread onto `ctx` itself (same convention
        // ask-internal/ask-subagent already rely on for `ctx.loopCtx?.depth`).
        // `emit` therefore lives at `ctx.loopCtx.emit`, never `ctx.emit`.
        ctx.loopCtx?.emit?.({
          phase: 'approval_request', requestId, kind: 'ToolApproval', toolName: 'run-bash', argsSummary: args.command,
          ...(suggestion ? { suggestion } : {}),
        });
      } catch {
        abortDecisionsForSession(sessionKey);
        return { error: 'Failed to surface the approval request.' };
      }
      const outcome = await promise;
      if (outcome.action === 'always-allow') {
        if (suggestion) addRule(ctx.userId, bashCtx.workspaceRoot, suggestion.toolName, suggestion.pattern);
        return handleRunBash(args, bashCtx);
      }
      if (outcome.action === 'allow') return handleRunBash(args, bashCtx);
      return { error: outcome.feedback
        ? `Command not approved by the user. They said: ${neutralizePromptFences(String(outcome.feedback))}`
        : 'Command not approved by the user.' };
    },
  },
  {
    name: 'project_memory',
    kind: 'read',
    execute: (args, ctx) => handleProjectMemory(args, { agentContext: ctx.agentContext, userId: ctx.userId, currentMessage: ctx.currentMessage, renderMemory: ctx.renderMemory }),
  },
];

export function entries() {
  return ENTRIES;
}

export function names() {
  return Object.freeze(ENTRIES.map((e) => e.name));
}

export function get(name) {
  return ENTRIES.find((e) => e.name === name);
}

// Builds the dispatch table (name -> (args, loopCtx) => result) that
// route.mjs's runAgentLoop/runNativeAgentLoop hand to loop.mjs's
// runReadHandler. `ctx` is the per-request superset context (agentContext,
// runClaude, kb, userId, userSkills, userSubagents, internalSkills,
// internalModel, subagentModel, readableRoots, sessionId — see route.mjs's
// call site); `loopCtx` is per-call loop state (only depth, read by
// ask-internal/ask-subagent) threaded through by the caller, not by this
// function. Always produces exactly names()'s keys, so there is nothing
// left to drift-check against GLOBAL_HANDLER_NAMES.
export function buildDispatch(ctx) {
  const dispatch = {};
  for (const entry of ENTRIES) {
    dispatch[entry.name] = (args, loopCtx) => {
      const callCtx = { ...ctx, loopCtx };
      // Same "never start after a Stop" guard the mounted v2 tool applies —
      // the loop checks the signal between iterations, but a tool call it had
      // already decided on must not begin either.
      return abortedResult(callCtx) ?? entry.execute(args, callCtx);
    };
  }
  return dispatch;
}
