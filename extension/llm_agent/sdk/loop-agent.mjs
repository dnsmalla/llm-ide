// The Loop's headless, confined agent run — the engine behind
// POST /kb/loop/agent-run (routes/loop-agent.mjs).
//
// Why this exists: the Mac Loop's skill stages, stage repairs and fault
// repairs used to call POST /code-assist with no agentContext, which takes
// that route's tool-less legacy path (`runClaude` with no tools). No Loop
// repair or skill stage could edit a single file, and the repo root reached
// the model only as prompt text, so a worktree run could not be targeted.
//
// The ruling this module implements: a Loop agent run is NON-INTERACTIVE and
// CONFINED.
//   - File tools only — Read, Glob, Grep, Edit, Write — rooted at the run's
//     git root (the worktree when one is in use), plus ONE read-only code
//     search (mcp__llmide__find-code) from an in-process server, and for the
//     Factory's Implement step delete-file / move-file in the run's own
//     worktree (turn/loop-file-ops.mjs, owner decision 2026-12-17). No shell, no
//     network, no subagents, no other MCP server (strictMcpConfig), no
//     plugins, no operator settings.
//   - Nothing ever waits for a human: a tool call the confinement refuses is
//     DENIED, never parked as an approval. The Loop verifies by running its
//     own stages afterwards.
//
// Engine choice — the Agent SDK, not the legacy CLI agent loop. The legacy
// loop (the deleted llm_agent/runtime) has no file-edit tool at all (writes go through the
// attach+confirm flow; its only mutating tool is run-bash), so it could only
// ever "edit" through a shell, which the ruling forbids. The SDK has exactly
// the needed surface: a `tools` allowlist that removes everything else from
// the model's context, `cwd`, a `canUseTool` callback, and PreToolUse /
// PostToolUse hooks. Confinement is enforced twice — a PreToolUse hook (runs
// for EVERY tool call, including the reads the SDK auto-allows inside cwd)
// and canUseTool (the permission prompt, which here decides instead of
// asking) — with the same gate as the chat engine's native Edit/Write
// (tools/gates.mjs writePathGate: realpath of the nearest existing ancestor,
// so a symlink pointing out of the repo is refused, plus the secret-path
// denylist).

import fs from 'node:fs';
import path from 'node:path';
import { query, tool, createSdkMcpServer, SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from '@anthropic-ai/claude-agent-sdk';
import { requireClaudeExecutable } from '../../providers/claude-path.mjs';
import { z } from 'zod';
import { recordModelFacts } from '../../kb/model-facts.mjs';
import {
  AGENT_SDK_PROVIDER, resolveAgentEngineAuth, agentEngineHomeFor, agentEngineEnv, normalizeModelUsage,
  resolveMaxBudgetUsd, usageOnly,
} from './engine.mjs';
import { readLoopSkillInstructions } from '../skills/index.mjs';
import { buildLoopSkillsText } from '../../core/prompt-framing.mjs';
import { neutralizePromptFences } from '../../core/utils.mjs';
import { resolveLanguage } from '../../providers/runtime.mjs';
import { withToolOutputCap } from './tool-output-cap.mjs';
import { createToolAccounting } from './tool-accounting.mjs';
import { createProgressGuard } from './loop-progress.mjs';
import { LOOP_BASE_PROMPT, compactEnvironmentBlock, loopCustomPromptEnabled } from './compact-system-prompt.mjs';
import { MAX_LOOP_MESSAGE_CHARS } from './constants.mjs';
import { withSecretExclusions } from './read-confine.mjs';
import {
  LOOP_AGENT_TOOLS, MAX_CHECK_RUNS, CHECK_ANSWER_TIMEOUT_MS, WRITE_TOOLS,
  MAX_TURNS, loopToolRefusal, graphScopeRoot, loopFindCode, checkResultText, repoRelative, extraRootPath,
  headlessSystemAppend,
} from '../turn/loop-tools.mjs';

// The SDK-free contract lives in turn/loop-tools.mjs; re-exported so importers see no change.
export {
  LOOP_AGENT_TOOLS, LOOP_FIND_CODE_TOOL, LOOP_RUN_CHECKS_TOOL, MAX_CHECK_RUNS, loopToolRefusal, graphScopeRoot,
  loopFindCode, checkResultText,
} from '../turn/loop-tools.mjs';
// Root validation is shared with the provider Loop step and must not load the SDK.
export { MAX_LOOP_EXTRA_ROOTS, validateLoopExtraRoots, validateLoopRepoRoot } from '../turn/loop-roots.mjs';
import { LOOP_DELETE_TOOL, LOOP_MOVE_TOOL, fileOpsAllowed, runFileOp } from '../turn/loop-file-ops.mjs';
export { patternTargetsSecret, LOOP_GREP_SECRET_EXCLUSIONS } from './read-confine.mjs';

// The only built-ins a Loop run may see. Everything else — Bash, WebFetch,
// WebSearch, Agent/Task, AskUserQuestion, NotebookEdit, Skill, … — is absent
// from the model's context entirely (SDK `tools` is an allowlist). `StructuredOutput`
// is the SDK's schema-bound final-answer tool, allowed separately only when the
// request supplied an outputSchema (it runs nothing and touches no file).
// Belt to the `tools` braces: removed from context even if a future SDK
// default re-added one. MCP is NOT wildcard-disallowed any more (a deny would
// also hide find-code); every other MCP name is refused by loopToolRefusal,
// and the only server mounted is the one-tool server below.
const LOOP_AGENT_DISALLOWED = Object.freeze([
  'Bash', 'BashOutput', 'KillShell', 'WebFetch', 'WebSearch', 'Agent', 'Task',
  'AskUserQuestion', 'NotebookEdit', 'Skill',
]);

// The composed Loop message's cap lives in constants.mjs (the route validates
// against it without loading this module); re-exported for existing importers.
export { MAX_LOOP_MESSAGE_CHARS };


const LOOP_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * The effort of one Loop / Factory / Auto Task / Self-Heal step. `LLMIDE_LOOP_EFFORT` pins a level for every step
 * (`default` = send none, the model's own default); otherwise long agentic work that changes files runs at `high`
 * and a read-only review at `medium`.
 */
export function loopEffort({ readOnly = false, env = process.env.LLMIDE_LOOP_EFFORT } = {}) {
  const pinned = typeof env === 'string' ? env.trim().toLowerCase() : '';
  if (pinned === 'default') return null;
  if (LOOP_EFFORT_LEVELS.has(pinned)) return pinned;
  return readOnly ? 'medium' : 'high';
}






function runChecksTool(runChecks) {
  let used = 0;
  return tool(
    'run-checks',
    'Run this loop\'s own checks (its Verify command, chosen by the loop, not by you) on the files as they are now, '
      + `and get the result and the end of the output. Use it after a change to see failing tests, then fix them. At most ${MAX_CHECK_RUNS} runs per step.`,
    {},
    async () => {
      if (used >= MAX_CHECK_RUNS) return { content: [{ type: 'text', text: `No check runs left in this step (${MAX_CHECK_RUNS} used). Finish with what you have; the Loop runs the checks again after you.` }] };
      used += 1;
      const result = await runChecks(CHECK_ANSWER_TIMEOUT_MS).catch(() => null);
      return { content: [{ type: 'text', text: checkResultText(result, MAX_CHECK_RUNS - used) }] };
    },
    { alwaysLoad: true },
  );
}

function fileOpTools(run) {
  const answer = (name) => async (args) => {
    try { return { content: [{ type: 'text', text: run(name, args) }] }; }
    catch (e) { return { content: [{ type: 'text', text: `Error: ${e?.message || e}` }], isError: true }; }
  };
  return [
    tool('delete-file', 'Delete ONE file of the repository. Only a file git holds, or one you wrote in this step.',
      { file_path: z.string().describe('Path relative to the repository root.') }, answer(LOOP_DELETE_TOOL), { alwaysLoad: true }),
    tool('move-file', 'Move or rename ONE file of the repository, keeping its content and executable bit. Never overwrites a file.',
      { from: z.string().describe('Path relative to the repository root.'), to: z.string().describe('New path, relative to the repository root. It must not exist yet.') },
      answer(LOOP_MOVE_TOOL), { alwaysLoad: true }),
  ];
}

function loopCodeSearchServer(userId, roots, runChecks = null, fileOp = null) {
  const scopeRoot = graphScopeRoot(roots[0]);
  return createSdkMcpServer({
    name: 'llmide',
    version: '0.2.0',
    tools: [...(runChecks ? [runChecksTool(runChecks)] : []), ...(fileOp ? fileOpTools(fileOp) : []), tool(
      'find-code',
      'Search the project\'s code index and graph for a symbol, file, or feature — returns definition sites '
        + 'with file:line, related code (callers, callees, importers), and full-text hits. Use this before any Grep.',
      {
        query: z.string().max(256).describe('A symbol name, filename, feature, or error string to locate.'),
        limit: z.number().optional().describe('Max results per section (1-20, default 8).'),
        hops: z.number().optional().describe('Graph hops from each match (0-2, default 1).'),
      },
      async (args) => ({
        content: [{ type: 'text', text: JSON.stringify(loopFindCode(args, { userId, roots, scopeRoot })) }],
      }),
      { annotations: { readOnlyHint: true }, alwaysLoad: true },
    )],
  });
}


// LLMIDE_LOOP_CUSTOM_PROMPT=1: LLM-IDE's own static base (compact-system-prompt.mjs)
// before the SDK's cache boundary, the environment and this run's append after
// it. Otherwise the claude_code preset with the same append. `snapshot: false`
// either way: a step is one-shot (persistSession: false), nothing to record.
function loopSystemPrompt({ root, model, append }) {
  if (!loopCustomPromptEnabled()) {
    return { type: 'preset', preset: 'claude_code', append, snapshot: false };
  }
  return {
    type: 'custom',
    prompt: [
      LOOP_BASE_PROMPT,
      SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
      compactEnvironmentBlock({ cwd: root, shell: null, model: typeof model === 'string' ? model : '' }),
      append,
    ],
    snapshot: false,
  };
}

// A tool_result's content is a string or an array of content blocks; only the
// text blocks count toward its size.
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
}

// Feeds the raw SDK stream into the same accounting the chat route uses
// (tool-accounting.mjs), translated into its event shape. Read from the stream,
// not the hooks: a call the hook or canUseTool denies never reaches
// PostToolUse, but it still cost a round trip and shows up as an error result.
// Known gaps: a call cut off before its result arrives is not counted, and if
// a subagent tool is ever enabled here its nested calls (parent_tool_use_id)
// would count as this step's.
function observeToolBlocks(accounting, msg) {
  const blocks = Array.isArray(msg?.message?.content) ? msg.message.content : [];
  for (const b of blocks) {
    if (msg.type === 'assistant' && b?.type === 'tool_use') {
      accounting.observe({ type: 'tool_use_start', id: b.id, name: b.name });
    } else if (msg.type === 'user' && b?.type === 'tool_result') {
      accounting.observe({
        type: 'tool_result', toolUseId: b.tool_use_id, text: toolResultText(b.content), isError: b.is_error === true,
      });
    }
  }
}

// The injectable factory contract (prompt, options) — same shape as the chat
// engine's, so tests drive this runner with the same kind of fake.
const sdkQueryFactory = (prompt, options) => {
  // The packaged desktop core removes the SDK's platform binary; point the SDK
  // at the user's installed Claude Code, exactly as the chat engine does.
  let opts = options;
  if (!options?.pathToClaudeCodeExecutable) {
    const exe = requireClaudeExecutable({ purpose: 'sdk' });
    if (exe.source !== 'bundled') opts = { ...options, pathToClaudeCodeExecutable: exe.path };
  }
  return query({ prompt, options: opts });
};

/**
 * Run one headless, confined agent step.
 *
 * `root` must already be validated (validateLoopRepoRoot) — this function
 * trusts it as the confinement root. Throws on engine failure; an abort
 * (timeout / client gone) surfaces as the SDK's abort error, and the caller
 * reads its own controller to tell which. A thrown error carries
 * `partialUsage` ({ usage, byModel, model }) — what the SDK reported before
 * the run was cut off — so the caller can still meter it.
 *
 * @returns {Promise<{ reply: string, changedPaths: string[], changedExtraPaths: string[],
 *   createdPaths: string[], usage: object,
 *   resolvedSkills: string[], unresolvedSkills: string[], truncatedSkills: string[],
 *   ran: boolean, resultSubtype: string|null, denied: Array<{toolName: string, reason: string}>,
 *   model: string|null, byModel: object[],
 *   toolEvents: Array<{tool: string, resultChars: number, truncated: boolean, isError: boolean}>,
 *   structured: unknown, structuredError: string|null }>}  (structured: the SDK's validated output when outputSchema was given, else null; structuredError: why the StructuredOutput tool refused the answer)
 */
export async function runLoopAgent(
  {
    message, skills, root, extraRoots = [], userId, language, model, provider, abortController,
    authorityCheck = null, allowAmbientAuth = false, queryFactory = sdkQueryFactory, readOnly = false, writeScope = null, denyWrite = null,
    projectId = null, budget = resolveMaxBudgetUsd, remainingRunUsd = null, outputSchema = null, planOnly = false,
    runChecks = null,
  } = {},
  { readSkill = readLoopSkillInstructions } = {},
) {
  if (typeof root !== 'string' || !root) throw new Error('root is required');
  // `extraRoots` must already be validated (validateLoopExtraRoots).
  const roots = [root, ...(Array.isArray(extraRoots) ? extraRoots : [])];
  // In-step checks only for a step that may write: a read-only or planning step has nothing to check.
  const checksOn = typeof runChecks === 'function' && !readOnly && !planOnly;
  const fileOpsOn = fileOpsAllowed({ root, skills, readOnly, planOnly, writeScope, denyWrite });
  const { text: skillsText, resolved, unresolved, truncated } = buildLoopSkillsText(skills, userId, readSkill);
  const usage = {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    costUsd: 0, numTurns: 0, durationMs: 0,
  };
  const base = {
    resolvedSkills: resolved, unresolvedSkills: unresolved, truncatedSkills: truncated,
  };
  // A requested skill that is not installed means the step cannot do what it
  // was configured to do. Running the agent anyway would make edits nobody
  // asked for under the name of a skill that never ran — so nothing runs.
  if (unresolved.length > 0) {
    return {
      reply: '', changedPaths: [], changedExtraPaths: [], createdPaths: [], usage, ...base, ran: false, resultSubtype: null, denied: [],
      model: null, byModel: [], toolEvents: [], structured: null,
    };
  }

  // `provider` (tier routing): absent/"anthropic" keeps the first-party auth
  // ladder; an Anthropic-compatible custom provider brings its own key + base
  // URL; anything else throws PROVIDER_UNAVAILABLE / PROVIDER_NOT_AGENT_CAPABLE
  // here — before anything spawns. Only auth changes: the confinement below
  // is the same for every provider.
  const auth = resolveAgentEngineAuth(provider || AGENT_SDK_PROVIDER, userId);
  const { key, baseUrl: gatewayBaseUrl } = auth;
  if (!key && !allowAmbientAuth) {
    throw Object.assign(
      new Error('No Anthropic API key available (set vault claude.apiKey or ANTHROPIC_API_KEY)'),
      { code: 'NO_KEY' },
    );
  }
  // Same per-user engine home rule as the chat engine (engine.mjs): only a
  // first-party-keyed user is redirected; ambient auth needs the operator's
  // default config dir to stay logged in.
  const sdkHome = agentEngineHomeFor(userId, auth);

  const lang = resolveLanguage(language);
  const languageLine = lang.directive
    ? `Always write your reply in ${lang.name}.`
    : '';

  const changed = new Set();
  const changedExtra = new Set();
  // Files a Write CREATED (absent when the call was allowed). The Mac's guard
  // may delete a violating path it cannot restore from HEAD only when it is
  // one of these — never a file that existed before the edit.
  const pendingCreate = new Set();
  const created = new Set();
  const absOf = (p) => (path.isAbsolute(p) ? path.normalize(p) : path.resolve(root, p));
  const denied = [];
  const refuse = (toolName, reason) => {
    if (denied.length < 50) denied.push({ toolName, reason });
  };
  // No-progress stop (loop-progress.mjs). The step gets its OWN controller so
  // stopping it is told apart from the caller's timeout / disconnect, which
  // is forwarded into it.
  const progress = createProgressGuard();
  const stepAc = new AbortController();
  if (abortController?.signal) {
    if (abortController.signal.aborted) stepAc.abort();
    else abortController.signal.addEventListener('abort', () => stepAc.abort(), { once: true });
  }
  let noProgressReason = null;
  const stopForNoProgress = (reason) => {
    if (!reason || noProgressReason) return;
    noProgressReason = reason;
    stepAc.abort();
  };

  const fileOp = (name, args) => {
    // The hooks judged this call already; a delete must not depend on them alone.
    const reason = loopToolRefusal(name, args, roots, { readOnly, writeScope, denyWrite, allowFileOps: fileOpsOn });
    if (reason) throw new Error(reason);
    const text = runFileOp(name, args, root, { changed, created });
    progress.onWrite();
    return text;
  };
  const preToolUse = async (input) => {
    const reason = loopToolRefusal(input?.tool_name, input?.tool_input, roots, { readOnly, writeScope, denyWrite, allowStructuredOutput: outputSchema !== null, allowChecks: checksOn, allowFileOps: fileOpsOn });
    // Refused calls never count as repeats (only on the error streak).
    const verdict = reason ? { action: 'ok' } : progress.onCall(input?.tool_name, input?.tool_input);
    if (verdict.action !== 'ok') {
      if (verdict.action === 'stop') stopForNoProgress(verdict.reason);
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse', permissionDecision: 'deny',
          permissionDecisionReason: verdict.action === 'stop' ? `Stopped: ${verdict.reason}.` : verdict.message,
        },
      };
    }
    if (!reason) {
      const fp = input?.tool_input?.file_path;
      if (input?.tool_name === 'Write' && typeof fp === 'string' && fp && !fs.existsSync(absOf(fp))) {
        pendingCreate.add(absOf(fp));
      }
      if (input?.tool_name !== 'Grep') return {};
      // A content search must never print a secret file's lines, even one
      // .gitignore does not hide: force the denylist in as negative globs.
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse', permissionDecision: 'allow',
          updatedInput: withSecretExclusions(input?.tool_input),
        },
      };
    }
    refuse(input?.tool_name, reason);
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason,
      },
    };
  };
  const postToolUse = async (input) => {
    if (WRITE_TOOLS.has(input?.tool_name)) {
      progress.onWrite();
      const rel = repoRelative(root, input?.tool_input?.file_path);
      if (rel) {
        changed.add(rel);
        const fp = input?.tool_input?.file_path;
        if (input?.tool_name === 'Write' && pendingCreate.has(absOf(fp))) created.add(rel);
      } else {
        const abs = extraRootPath(roots.slice(1), input?.tool_input?.file_path);
        if (abs) changedExtra.add(abs);
      }
    }
    return {};
  };
  // Decides instead of asking: never parks, never prompts.
  const canUseTool = async (toolName, input) => {
    // R-034 #13: a Loop may run for hours; re-read authority/caps before every tool and abort the
    // step on a refusal instead of letting the model keep working on stale grants.
    const current = typeof authorityCheck === 'function' ? authorityCheck() : null;
    if (current && current.ok === false) {
      refuse(toolName, current.message || 'authority_changed');
      try { stepAc.abort(); } catch { /* already stopping */ }
      return { behavior: 'deny', message: current.message || 'Your team or project access changed; this run was stopped.' };
    }
    const reason = loopToolRefusal(toolName, input, roots, { readOnly, writeScope, denyWrite, allowStructuredOutput: outputSchema !== null, allowChecks: checksOn, allowFileOps: fileOpsOn });
    if (reason) {
      refuse(toolName, reason);
      return { behavior: 'deny', message: reason };
    }
    return { behavior: 'allow', updatedInput: toolName === 'Grep' ? withSecretExclusions(input) : input };
  };

  const safeMessage = neutralizePromptFences(String(message ?? '')).slice(0, MAX_LOOP_MESSAGE_CHARS);
  // R-034 #6: the same spend bound as a chat turn (per-model cap, member month, project month). The
  // ledger row is written after the run, so without this a Loop could spend past every cap in one run.
  let maxBudgetUsd = null;
  if (userId) {
    try { maxBudgetUsd = budget(userId, model, { provider: provider || AGENT_SDK_PROVIDER, projectId }); }
    catch (err) {
      // A budget read failure must not become an uncapped run (R-036 C1).
      const e = new Error('The spend budget could not be read, so the run was refused.');
      e.code = 'BUDGET_UNAVAILABLE';
      e.cause = err;
      throw e;
    }
  }
  // The Loop run's own remaining USD ceiling can only tighten the per-call cap.
  if (Number.isFinite(remainingRunUsd) && remainingRunUsd > 0) maxBudgetUsd = maxBudgetUsd == null ? remainingRunUsd : Math.min(maxBudgetUsd, remainingRunUsd);
  const q = queryFactory(safeMessage, {
    cwd: root,
    additionalDirectories: roots.slice(1),
    // No operator settings, no user MCP, no plugins, no claude.ai connectors —
    // only the in-process, read-only code-search server.
    settingSources: [],
    mcpServers: planOnly ? {} : { llmide: loopCodeSearchServer(userId, roots, checksOn ? runChecks : null, fileOpsOn ? fileOp : null) },
    // ONLY the server above: settingSources [] alone does not drop .mcp.json /
    // user-scope / plugin servers, and `mcp__*` can no longer be denied
    // wholesale (it would hide find-code too).
    strictMcpConfig: true,
    tools: planOnly ? [] : readOnly ? LOOP_AGENT_TOOLS.filter((t) => !WRITE_TOOLS.has(t)) : [...LOOP_AGENT_TOOLS],
    // Nothing is pre-approved: every call the SDK would ask about reaches
    // canUseTool, which applies the confinement rule.
    allowedTools: [],
    disallowedTools: planOnly
      ? [...LOOP_AGENT_DISALLOWED, ...LOOP_AGENT_TOOLS]
      : readOnly ? [...LOOP_AGENT_DISALLOWED, ...WRITE_TOOLS] : [...LOOP_AGENT_DISALLOWED],
    permissionMode: 'default',
    canUseTool,
    // + the native-tool output cap (tool-output-cap.mjs) — a no-op for this
    // file-tools-only agent today (it caps Bash/Grep), kept so a future shell
    // or search tool here is capped like the chat engine's.
    hooks: withToolOutputCap({
      PreToolUse: [{ hooks: [preToolUse] }],
      PostToolUse: [{ matcher: 'Edit|Write', hooks: [postToolUse] }],
    }),
    systemPrompt: loopSystemPrompt({
      root, model, append: headlessSystemAppend(root, roots.slice(1), languageLine, skillsText, checksOn, fileOpsOn),
    }),
    maxTurns: MAX_TURNS,
    ...(maxBudgetUsd != null ? { maxBudgetUsd } : {}),
    // A one-shot step: nothing resumes it, so nothing is written to disk.
    persistSession: false,
    ...(typeof model === 'string' && model ? { model } : {}),
    // Effort is stated, never left to the model's default (Opus 5.5 defaults to
    // medium): a step that writes code or reports runs at high, a read-only
    // review at medium. A gateway may not accept the parameter, so it gets none.
    ...(() => { const effort = gatewayBaseUrl ? null : loopEffort({ readOnly }); return effort ? { effort } : {}; })(),
    // The chat engine's env, gateway included (engine.mjs agentEngineEnv):
    // server secrets stripped, no claude.ai connectors.
    env: {
      ...agentEngineEnv({ key, baseUrl: gatewayBaseUrl, sdkHome }),
      // A check may take as long as the loop's Verify does; the CLI must not time the tool out first.
      ...(checksOn ? { MCP_TOOL_TIMEOUT: String(CHECK_ANSWER_TIMEOUT_MS + 60_000) } : {}),
    },
    abortController: stepAc,
    ...(outputSchema ? { outputFormat: { type: 'json_schema', schema: outputSchema } } : {}),
  });

  let reply = '';
  let lastAssistantText = '';
  let resultSubtype = null;
  let structured = null;
  // Why the SDK's StructuredOutput tool refused the model's answer. Diagnostic only: it never changes the run.
  let structuredError = null;
  const toolNames = new Map();
  let resolvedModel = null;
  let byModel = [];
  let sawResult = false;
  // Per-API-call usage from assistant messages, keyed by message id (one API
  // response can arrive split across several assistant messages carrying the
  // same usage). Only consulted when no `result` arrives — a timeout or an
  // abort — so a cut-off run is still metered for what it spent.
  const streamed = new Map();
  const toolAccounting = createToolAccounting();
  const applyRows = (rows) => {
    byModel = rows;
    usage.inputTokens = 0; usage.outputTokens = 0; usage.cacheReadTokens = 0; usage.cacheCreationTokens = 0;
    for (const row of rows) {
      usage.inputTokens += row.inputTokens;
      usage.outputTokens += row.outputTokens;
      usage.cacheReadTokens += row.cacheReadTokens;
      usage.cacheCreationTokens += row.cacheCreationTokens;
    }
  };
  const streamedRows = () => {
    const perModel = new Map();
    for (const { model: m, u } of streamed.values()) {
      const key = m || resolvedModel || model || 'unknown';
      const row = perModel.get(key) ?? {
        model: key, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
      };
      row.inputTokens += Number(u.input_tokens) || 0;
      row.outputTokens += Number(u.output_tokens) || 0;
      row.cacheReadTokens += Number(u.cache_read_input_tokens) || 0;
      row.cacheCreationTokens += Number(u.cache_creation_input_tokens) || 0;
      perModel.set(key, row);
    }
    return [...perModel.values()];
  };
  try {
    for await (const msg of q) {
      observeToolBlocks(toolAccounting, msg);
      if (msg?.type === 'user') {
        for (const b of Array.isArray(msg?.message?.content) ? msg.message.content : []) {
          if (b?.type === 'tool_result') {
            stopForNoProgress(progress.onResult(b.is_error === true));
            if (b.is_error === true && toolNames.get(b.tool_use_id) === 'StructuredOutput') {
              structuredError = toolResultText(b.content).slice(0, 500);
            }
          }
        }
      }
      if (msg?.type === 'system' && msg?.subtype === 'init' && typeof msg.model === 'string') {
        resolvedModel = msg.model;
      } else if (msg?.type === 'assistant') {
        const blocks = Array.isArray(msg?.message?.content) ? msg.message.content : [];
        for (const b of blocks) {
          if (b?.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') toolNames.set(b.id, b.name);
        }
        const text = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text).join('');
        if (text.trim()) lastAssistantText = text;
        const u = msg?.message?.usage;
        if (u && typeof u === 'object') {
          streamed.set(msg.message.id ?? `anon-${streamed.size}`, { model: msg.message.model, u });
        }
      } else if (msg?.type === 'result') {
        sawResult = true;
        resultSubtype = msg.subtype ?? null;
        structured = msg.structured_output ?? null;
        if (typeof msg.result === 'string' && msg.result.trim()) reply = msg.result;
        // A fresh, unpersisted session: the result's running totals ARE this
        // run's totals (no resume baseline to subtract — see engine.mjs).
        const modelRows = normalizeModelUsage(msg.modelUsage);
        // Model facts for budgeting; a facts write must never break a run.
        try { recordModelFacts(modelRows); } catch (err) { console.warn(`model facts not recorded: ${err?.code ?? err?.name ?? 'error'}`); }
        applyRows(usageOnly(modelRows));
        usage.costUsd = Number.isFinite(msg.total_cost_usd) ? msg.total_cost_usd : 0;
        usage.numTurns = Number.isFinite(msg.num_turns) ? msg.num_turns : 0;
        usage.durationMs = Number.isFinite(msg.duration_ms) ? msg.duration_ms : 0;
      }
    }
  } catch (err) {
    // Timeout / abort / engine failure: hand the caller what was spent so far.
    if (!sawResult) applyRows(streamedRows());
    // Our own no-progress stop (and not the caller's timeout/disconnect) is a
    // finished step, not an engine failure.
    if (noProgressReason && !abortController?.signal?.aborted) return finish();
    if (err && typeof err === 'object') {
      err.partialUsage = {
        usage: { ...usage }, byModel,
        model: resolvedModel ?? (typeof model === 'string' && model ? model : null),
        toolEvents: toolAccounting.events(),
      };
    }
    throw err;
  }
  if (!sawResult) applyRows(streamedRows());
  return finish();

  function finish() {
    const stoppedNote = noProgressReason
      ? `[LLM-IDE stopped this step: ${noProgressReason} — no progress, so further turns would only cost tokens.]`
      : '';
    return {
      reply: [(reply || lastAssistantText).trim(), stoppedNote].filter(Boolean).join('\n\n'),
      changedPaths: [...changed].sort(),
      changedExtraPaths: [...changedExtra].sort(),
      createdPaths: [...created].sort(),
      usage,
      ...base,
      ran: true,
      resultSubtype,
      denied,
      model: resolvedModel ?? (typeof model === 'string' && model ? model : null),
      byModel,
      toolEvents: toolAccounting.events(),
      structured,
      structuredError,
      // Never over the caller's own timeout / disconnect, which the route names.
      ...(noProgressReason && !abortController?.signal?.aborted
        ? { resultSubtype: 'no_progress', noProgressReason } : {}),
    };
  }
}
