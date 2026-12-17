// The Loop's headless, confined agent step on a provider model (ADR 0026, phase 5).
//
// Same contract as sdk/loop-agent.mjs runLoopAgent: same arguments, same return
// shape, the same confinement (loopToolRefusal, turn/loop-tools.mjs), the same
// no-progress stop and the same changed/created tracking. What differs is the
// engine: the tools are implemented here and run through the Vercel AI SDK
// adapter (providers/adapter) instead of the Claude Agent SDK. This module must
// never import the Agent SDK, so the adapter path loads without it.
//
// The USD budget is the Claude step's (turn/turn-budget.mjs resolveMaxBudgetUsd, lowered by `remainingRunUsd`),
// compared in dollars after each model call (runToolTurn `maxUsd`, estimated with kb/usage.mjs estimateTurnCostUsd);
// the reply is the model's last text, after its last tool call, as on Claude.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { getDb } from '../../kb/db.mjs';
import { recordRateLimits } from '../../kb/usage.mjs';
import { resolveMaxBudgetUsd } from '../turn/turn-budget.mjs';
import { redactWithKey } from '../../core/redact-secrets.mjs';
import { neutralizePromptFences } from '../../core/utils.mjs';
import { buildLoopSkillsText } from '../../core/prompt-framing.mjs';
import { resolveLanguage } from '../../providers/runtime.mjs';
import { resolveCustomProviderDispatch } from '../../providers/providers.mjs';
import { createChatModel, runToolTurn, CAP_STOP_PREFIX } from '../../providers/adapter/index.mjs';
import { listConnectionModels } from '../../providers/provider-models.mjs';
import { getConnection, getSettings } from '../../server/provider-connections.mjs';
import { readLoopSkillInstructions } from '../skills/index.mjs';
import { createProgressGuard } from '../sdk/loop-progress.mjs';
import { createToolAccounting } from '../sdk/tool-accounting.mjs';
import { MAX_LOOP_MESSAGE_CHARS } from '../sdk/constants.mjs';
import { writePathGate } from '../tools/gates.mjs';
import { isDeniedPath } from '../tools/handlers/repo-files.mjs';
import { LOOP_DELETE_TOOL, LOOP_MOVE_TOOL, fileOpsAllowed, runFileOp } from '../turn/loop-file-ops.mjs';
import {
  LOOP_FIND_CODE_TOOL, LOOP_RUN_CHECKS_TOOL, MAX_CHECK_RUNS, CHECK_ANSWER_TIMEOUT_MS,
  MAX_TURNS, loopToolRefusal, graphScopeRoot, loopFindCode, checkResultText, repoRelative, extraRootPath,
  headlessSystemAppend,
} from '../turn/loop-tools.mjs';

const MAX_OUTPUT_TOKENS = 8192;
const MAX_TOOL_OUTPUT_CHARS = 30_000;
const MAX_READ_BYTES = 5 * 1024 * 1024;
const MAX_GREP_FILE_BYTES = 1024 * 1024;
const MAX_WALK_FILES = 5000;
// Directories count too: a tree of many empty folders has no files to cap.
const MAX_WALK_DIRS = 20_000;
const MAX_RESULTS = 200;
const MAX_LINE_CHARS = 2000;
// Grep and Glob walk on the core's one event loop: the per-file regex limit stops a catastrophic
// pattern, and the walk deadline stops a huge tree from holding the core for minutes.
const GREP_REGEX_TIMEOUT_MS = 500;
const WALK_DEADLINE_MS = 10_000;
const SKIP_DIRS = new Set(['node_modules', '.git']);
const DENIED_LIMIT = 50;
const GLOB_TEST_SCRIPT = new vm.Script('re.test(s)');
// Compiled once; the regex is the vm context's `re`, so vm's timeout can interrupt it.
const GREP_LINES_SCRIPT = new vm.Script(`(() => {
  const found = [];
  for (let i = 0; i < lines.length && found.length < limit; i += 1) if (re.test(lines[i])) found.push(i);
  return found;
})()`);

function coded(code, message) {
  return Object.assign(new Error(message), { code });
}

// The glob forms the file tools use: `*`, `**`, `?` and `{a,b}`. Anything else is literal.
export function globToRegExp(glob) {
  let re = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') { i += 1; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { depth += 1; re += '(?:'; }
    else if (c === '}' && depth > 0) { depth -= 1; re += ')'; }
    else if (c === ',' && depth > 0) re += '|';
    else re += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

// A glob with no `/` also matches the file's basename anywhere below the search root.
function globMatcher(glob) {
  const ctx = vm.createContext({ re: globToRegExp(glob), s: '' });
  const bare = !glob.includes('/');
  let dead = false;
  // Stacked `*x` segments backtrack badly: the vm timeout (as for Grep's regex) cuts it off, and the glob then matches nothing.
  const test = (s) => {
    if (dead) return false;
    ctx.s = s;
    try { return GLOB_TEST_SCRIPT.runInContext(ctx, { timeout: GREP_REGEX_TIMEOUT_MS }); } catch { dead = true; return false; }
  };
  return (rel) => test(rel) || (bare && test(path.posix.basename(rel)));
}

function walkBudget(deadlineMs) {
  return { deadline: Date.now() + deadlineMs, dirs: 0, stopped: false };
}

// Generic on purpose: the walk stops for either a time or a size limit, and the note must be true for both.
const STOP_NOTE = '[search stopped early (time or size limit); these are the hits so far]';

// Regular files under `dir`, never through a symlink, never under node_modules/.git, never a denied (secret) path.
// The deadline is checked per directory and per file. `budget.stopped` is set whenever the walk ends
// with work left (the deadline, or a file/dir cap with directories still queued or entries unread),
// so a capped Glob/Grep is never mistaken for a complete one.
function* walkFiles(dir, budget) {
  const stack = [dir];
  let seen = 0;
  while (stack.length && seen < MAX_WALK_FILES && budget.dirs < MAX_WALK_DIRS) {
    if (Date.now() >= budget.deadline) { budget.stopped = true; return; }
    const cur = stack.pop();
    budget.dirs += 1;
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isSymbolicLink() || SKIP_DIRS.has(e.name)) continue;
      const abs = path.join(cur, e.name);
      if (isDeniedPath(abs)) continue;
      if (e.isDirectory()) stack.push(abs);
      else if (e.isFile()) {
        seen += 1;
        yield abs;
        if (seen >= MAX_WALK_FILES) { budget.stopped = true; return; }
        if (Date.now() >= budget.deadline) { budget.stopped = true; return; }
      }
    }
  }
  // The dir cap ended the loop while directories were still queued.
  if (stack.length > 0) budget.stopped = true;
}

function truncateOutput(text) {
  const s = String(text ?? '');
  return s.length > MAX_TOOL_OUTPUT_CHARS ? `${s.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n[output truncated]` : s;
}

/**
 * Run one headless, confined agent step on a provider model.
 *
 * `root` must already be validated (the route's validateLoopRepoRoot); it is the
 * confinement root. Throws on a refused connection or a provider failure, with
 * `partialUsage` ({ usage, byModel, model, toolEvents }) when the run had spent
 * something, exactly as runLoopAgent does.
 *
 * @returns the runLoopAgent return shape (see sdk/loop-agent.mjs).
 */
export async function runProviderLoopAgent(
  {
    message, skills, root, extraRoots = [], userId, language, model, provider, abortController,
    authorityCheck = null, readOnly = false, writeScope = null, denyWrite = null,
    outputSchema = null, planOnly = false, runChecks = null,
    projectId = null, budget = resolveMaxBudgetUsd, remainingRunUsd = null,
  } = {},
  { readSkill = readLoopSkillInstructions, db = null, fetchImpl, chatFetch, modelFor, walkDeadlineMs = WALK_DEADLINE_MS } = {},
) {
  if (typeof root !== 'string' || !root) throw new Error('root is required');
  const roots = [root, ...(Array.isArray(extraRoots) ? extraRoots : [])];
  const checksOn = typeof runChecks === 'function' && !readOnly && !planOnly;
  const fileOpsOn = fileOpsAllowed({ root, skills, readOnly, planOnly, writeScope, denyWrite });
  const { text: skillsText, resolved, unresolved, truncated } = buildLoopSkillsText(skills, userId, readSkill);
  const usage = {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    costUsd: 0, numTurns: 0, durationMs: 0,
  };
  const base = { resolvedSkills: resolved, unresolvedSkills: unresolved, truncatedSkills: truncated };
  // A requested skill that is not installed: nothing runs (same rule as runLoopAgent).
  if (unresolved.length > 0) {
    return {
      reply: '', changedPaths: [], changedExtraPaths: [], createdPaths: [], usage, ...base, ran: false, resultSubtype: null, denied: [],
      model: null, byModel: [], toolEvents: [], structured: null,
    };
  }
  if (!userId) throw coded('PROVIDER_NOT_CONNECTED', 'Authenticated user required');
  if (typeof model !== 'string' || !model.trim()) throw coded('VALIDATION_FAILED', 'model is required');
  if (typeof provider !== 'string' || !provider) throw coded('PROVIDER_NOT_CONNECTED', 'A provider is required');
  const dbh = db ?? getDb();

  // Connection, key, the Settings opt-in, then capability: the same checks as provider-turn.
  const conn = getConnection(provider, userId, dbh);
  if (!conn) throw coded('PROVIDER_NOT_CONNECTED', 'That provider is not connected. Add it in Settings, Providers.');
  const dispatch = resolveCustomProviderDispatch(provider, userId, dbh);
  if (dispatch.error) {
    throw coded(dispatch.error === 'no_key' ? 'PROVIDER_NO_KEY' : 'PROVIDER_NOT_CONNECTED', dispatch.message);
  }
  if (getSettings(userId, dbh).toolsEnabled !== true) {
    throw coded('PROVIDER_TOOLS_OFF', 'Tools on provider models are off (Settings, Providers). A Loop step needs them.');
  }
  let listing;
  try { listing = await listConnectionModels(userId, conn, { fetchImpl, db: dbh }); }
  catch (e) {
    if (e?.code === 'SSRF_BLOCKED') throw coded('PROVIDER_BLOCKED', redactWithKey(e.message, dispatch.apiKey).slice(0, 300));
    throw e;
  }
  if (!listing.models.find((m) => m.id === model)?.toolsSupported) {
    throw coded('PROVIDER_MODEL_NO_TOOLS', `${model} is not known to support tools, so a Loop step cannot run on it. Pick a tool-capable model.`);
  }

  const lang = resolveLanguage(language);
  const languageLine = lang.directive ? `Always write your reply in ${lang.name}.` : '';
  const changed = new Set();
  const changedExtra = new Set();
  const created = new Set();
  const absOf = (p) => (path.isAbsolute(p) ? path.normalize(p) : path.resolve(root, p));
  const displayPath = (abs) => repoRelative(root, abs) ?? abs;
  const denied = [];
  const refuse = (toolName, reason) => { if (denied.length < DENIED_LIMIT) denied.push({ toolName, reason }); };
  const progress = createProgressGuard();
  const stepAc = new AbortController();
  if (abortController?.signal) {
    if (abortController.signal.aborted) stepAc.abort();
    else abortController.signal.addEventListener('abort', () => stepAc.abort(), { once: true });
  }
  let noProgressReason = null;
  // The authority re-check stopped the step (Claude's canUseTool aborts it the same way: an abort error).
  let authorityStopped = false;
  const stopForNoProgress = (reason) => {
    if (!reason || noProgressReason) return;
    noProgressReason = reason;
    stepAc.abort();
  };
  const accounting = createToolAccounting();
  let checkRuns = 0;
  let structured = null;
  let structuredError = null;
  const refusalOpts = { readOnly, writeScope, denyWrite, allowStructuredOutput: outputSchema !== null, allowChecks: checksOn, allowFileOps: fileOpsOn };

  // Every tool call passes here first: the authority re-check, the confinement rule, then the progress guard.
  // A non-null return is the text the model gets instead of running the tool.
  const gate = (name, input) => {
    const current = typeof authorityCheck === 'function' ? authorityCheck() : null;
    if (current && current.ok === false) {
      refuse(name, current.message || 'authority_changed');
      authorityStopped = true;
      stepAc.abort();
      return current.message || 'Your team or project access changed; this run was stopped.';
    }
    const reason = loopToolRefusal(name, input, roots, refusalOpts);
    if (reason) { refuse(name, reason); return reason; }
    const verdict = progress.onCall(name, input);
    if (verdict.action === 'stop') { stopForNoProgress(verdict.reason); return `Stopped: ${verdict.reason}.`; }
    if (verdict.action === 'warn') return verdict.message;
    return null;
  };
  const noteWrite = (filePath, wasAbsent) => {
    progress.onWrite();
    const rel = repoRelative(root, filePath);
    if (rel) {
      changed.add(rel);
      if (wasAbsent) created.add(rel);
    } else {
      const ext = extraRootPath(roots.slice(1), filePath);
      if (ext) changedExtra.add(ext);
    }
  };
  // A file inside the roots, read through its real path (a link that leaves them is refused).
  const readConfined = (abs) => {
    let real;
    try { real = fs.realpathSync.native(abs); } catch { throw new Error(`${abs} does not exist`); }
    if (writePathGate(real, roots) === 'blocked') throw new Error(`${abs} is outside the Loop's repository`);
    if (!fs.statSync(real).isFile()) throw new Error(`${abs} is not a file`);
    return real;
  };

  const fileOp = (name) => (input) => {
    const text = runFileOp(name, input, root, { changed, created });
    progress.onWrite();
    return text;
  };

  const tools = {
    Read: {
      description: 'Read a file in the repository, with line numbers. Use offset and limit to read part of a long file.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path, or relative to the repository root.' },
          offset: { type: 'integer', minimum: 1, description: 'First line to return (1-based).' },
          limit: { type: 'integer', minimum: 1, description: 'Number of lines to return.' },
        },
        required: ['file_path'],
      },
      run: (input) => {
        const real = readConfined(absOf(String(input.file_path)));
        if (fs.statSync(real).size > MAX_READ_BYTES) throw new Error('the file is over 5 MB; search it with Grep instead');
        const lines = fs.readFileSync(real, 'utf8').split('\n');
        const from = Math.max(1, Number(input.offset) || 1);
        const count = Math.max(1, Number(input.limit) || 2000);
        const out = lines.slice(from - 1, from - 1 + count).map((l, i) => `${from + i}\t${l.slice(0, MAX_LINE_CHARS)}`);
        return out.join('\n') || '(no lines in that range)';
      },
    },
    Glob: {
      description: 'List repository files whose path matches a glob (for example src/**/*.mjs). Optional path: a folder to search under.',
      parameters: {
        type: 'object',
        properties: { pattern: { type: 'string' }, path: { type: 'string' } },
        required: ['pattern'],
      },
      run: (input) => {
        const dir = input.path ? absOf(String(input.path)) : root;
        const match = globMatcher(String(input.pattern));
        const hits = [];
        const budget = walkBudget(walkDeadlineMs);
        for (const abs of walkFiles(dir, budget)) {
          if (match(path.relative(dir, abs).split(path.sep).join('/'))) hits.push(displayPath(abs));
          if (hits.length >= MAX_RESULTS) break;
        }
        const out = hits.sort();
        if (budget.stopped) out.push(STOP_NOTE);
        return out.join('\n') || 'No files matched.';
      },
    },
    Grep: {
      description: 'Search file contents with a regular expression. Optional path (folder), glob (space-separated file globs) and -i (case-insensitive). Returns path:line: text.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' }, path: { type: 'string' }, glob: { type: 'string' }, '-i': { type: 'boolean' },
        },
        required: ['pattern'],
      },
      run: (input) => {
        let re;
        try { re = new RegExp(String(input.pattern), input['-i'] ? 'i' : ''); }
        catch (e) { throw new Error(`invalid regular expression: ${e.message}`); }
        const dir = input.path ? absOf(String(input.path)) : root;
        const globs = typeof input.glob === 'string' ? input.glob.trim().split(/\s+/).filter(Boolean).map(globMatcher) : [];
        // One context per call: the regex runs under GREP_REGEX_TIMEOUT_MS per file, so a catastrophic pattern cannot block the core.
        const ctx = vm.createContext({ re, lines: [], limit: 0 });
        const budget = walkBudget(walkDeadlineMs);
        const hits = [];
        for (const abs of walkFiles(dir, budget)) {
          if (globs.length && !globs.some((m) => m(path.relative(dir, abs).split(path.sep).join('/')))) continue;
          let text;
          try {
            if (fs.statSync(abs).size > MAX_GREP_FILE_BYTES) continue;
            text = fs.readFileSync(abs, 'utf8');
          } catch { continue; }
          if (text.slice(0, 8000).includes('\u0000')) continue;
          const lines = text.split('\n');
          ctx.lines = lines;
          ctx.limit = MAX_RESULTS - hits.length;
          let matched;
          try { matched = GREP_LINES_SCRIPT.runInContext(ctx, { timeout: GREP_REGEX_TIMEOUT_MS }); }
          catch (e) {
            if (e?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new Error(`pattern too slow: ${String(input.pattern).slice(0, 80)}. Use a simpler pattern.`);
            throw e;
          }
          for (const i of matched) hits.push(`${displayPath(abs)}:${i + 1}: ${lines[i].slice(0, 300)}`);
          if (hits.length >= MAX_RESULTS) break;
        }
        if (budget.stopped) hits.push(STOP_NOTE);
        return hits.join('\n') || 'No matches.';
      },
    },
    Edit: {
      description: 'Replace old_string with new_string in a file. old_string must occur exactly once unless replace_all is true. Read the file first.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' },
        },
        required: ['file_path', 'old_string', 'new_string'],
      },
      run: (input) => {
        const { old_string: oldS, new_string: newS } = input;
        if (typeof oldS !== 'string' || !oldS) throw new Error('old_string must be a non-empty string');
        if (typeof newS !== 'string') throw new Error('new_string must be a string');
        if (oldS === newS) throw new Error('old_string and new_string are the same');
        const abs = absOf(String(input.file_path));
        const real = readConfined(abs);
        const text = fs.readFileSync(real, 'utf8');
        const count = text.split(oldS).length - 1;
        if (count === 0) throw new Error('old_string was not found in the file; Read the file again and copy the text exactly');
        if (count > 1 && input.replace_all !== true) {
          throw new Error(`old_string occurs ${count} times; add more context to make it unique, or set replace_all`);
        }
        const next = input.replace_all === true ? text.split(oldS).join(newS) : text.replace(oldS, () => newS);
        fs.writeFileSync(real, next);
        noteWrite(String(input.file_path), false);
        return `Edited ${displayPath(real)} (${count} replacement${count === 1 ? '' : 's'}).`;
      },
    },
    Write: {
      description: 'Create a file, or overwrite it with the full content given.',
      parameters: {
        type: 'object',
        properties: { file_path: { type: 'string' }, content: { type: 'string' } },
        required: ['file_path', 'content'],
      },
      run: (input) => {
        if (typeof input.content !== 'string') throw new Error('content must be a string');
        const abs = absOf(String(input.file_path));
        const wasAbsent = !fs.existsSync(abs);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, input.content);
        noteWrite(String(input.file_path), wasAbsent);
        return `Wrote ${displayPath(abs)} (${input.content.length} characters).`;
      },
    },
    [LOOP_DELETE_TOOL]: {
      description: 'Delete ONE file of the repository. Only a file git holds, or one you wrote in this step.',
      parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
      run: fileOp(LOOP_DELETE_TOOL),
    },
    [LOOP_MOVE_TOOL]: {
      description: 'Move or rename ONE file of the repository, keeping its content and executable bit. Never overwrites a file.',
      parameters: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] },
      run: fileOp(LOOP_MOVE_TOOL),
    },
    [LOOP_FIND_CODE_TOOL]: {
      description: 'Search the project\'s code index and graph for a symbol, file or feature: definition sites with file:line, related code and text hits. Use it before Grep.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' }, limit: { type: 'integer' }, hops: { type: 'integer' },
        },
        required: ['query'],
      },
      run: (input) => JSON.stringify(loopFindCode(input, { userId, roots, scopeRoot: graphScopeRoot(root) })),
    },
    [LOOP_RUN_CHECKS_TOOL]: {
      description: `Run this loop's own checks on the files as they are now, and get the result and the end of the output. At most ${MAX_CHECK_RUNS} runs per step.`,
      parameters: { type: 'object', properties: {} },
      run: async () => {
        if (checkRuns >= MAX_CHECK_RUNS) return `No check runs left in this step (${MAX_CHECK_RUNS} used). Finish with what you have; the Loop runs the checks again after you.`;
        checkRuns += 1;
        const result = await runChecks(CHECK_ANSWER_TIMEOUT_MS).catch(() => null);
        return checkResultText(result, MAX_CHECK_RUNS - checkRuns);
      },
    },
    StructuredOutput: {
      description: 'Give your final answer as a JSON object matching the required schema. Call it once, at the end.',
      parameters: outputSchema ?? { type: 'object', properties: {} },
      run: (input) => {
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          structuredError = 'StructuredOutput must be a JSON object';
          throw new Error(structuredError);
        }
        structured = input;
        structuredError = null;
        return 'Structured output accepted.';
      },
    },
  };

  // Which tools this step may see (the same mounting as runLoopAgent's SDK tools list).
  const mounted = [];
  if (!planOnly) {
    mounted.push('Read', 'Glob', 'Grep');
    if (!readOnly) mounted.push('Edit', 'Write');
    if (fileOpsOn) mounted.push(LOOP_DELETE_TOOL, LOOP_MOVE_TOOL);
    mounted.push(LOOP_FIND_CODE_TOOL);
    if (checksOn) mounted.push(LOOP_RUN_CHECKS_TOOL);
  }
  if (outputSchema) mounted.push('StructuredOutput');

  const specs = mounted.map((name) => ({
    name,
    description: tools[name].description,
    parameters: tools[name].parameters,
    execute: async (input, ctx = {}) => {
      const callId = ctx.toolCallId || randomUUID();
      accounting.observe({ type: 'tool_use_start', id: callId, name });
      let out;
      let isError = false;
      const blocked = gate(name, input);
      if (blocked) { out = blocked; isError = true; }
      else {
        try { out = await tools[name].run(input ?? {}); }
        catch (e) { out = `Error: ${String(e?.message || e)}`; isError = true; }
      }
      accounting.observe({ type: 'tool_result', toolUseId: callId, text: String(out), isError });
      stopForNoProgress(progress.onResult(isError));
      return truncateOutput(out);
    },
  }));

  const safeMessage = neutralizePromptFences(String(message ?? '')).slice(0, MAX_LOOP_MESSAGE_CHARS);
  // The same USD budget as the Claude step, compared in dollars after each model call (runToolTurn).
  let maxBudgetUsd;
  try { maxBudgetUsd = budget(userId, model, { provider, projectId }); }
  catch (err) { throw Object.assign(coded('BUDGET_UNAVAILABLE', 'The spend budget could not be read, so the run was refused.'), { cause: err }); }
  if (Number.isFinite(remainingRunUsd) && remainingRunUsd > 0) maxBudgetUsd = maxBudgetUsd == null ? remainingRunUsd : Math.min(maxBudgetUsd, remainingRunUsd);
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
  let lastError = null;
  // The model's last text: what it says after its last tool call (Claude's step reply is the last assistant message).
  let lastText = '';
  const sink = (ev) => {
    if (ev.type === 'tool_use_start') lastText = '';
    // The adapter's session-cap line is a chat's wording; the step reports the budget stop as its result instead.
    if (ev.type === 'delta' && typeof ev.text === 'string' && !ev.text.startsWith(CAP_STOP_PREFIX)) lastText += ev.text;
    if (ev.type === 'usage') {
      totals.inputTokens += ev.inputTokens; totals.outputTokens += ev.outputTokens;
      totals.cacheReadTokens += ev.cacheReadTokens; totals.cacheCreationTokens += ev.cacheCreationTokens;
    }
    if (ev.type === 'error') lastError = ev;
  };

  let chatModel;
  try {
    chatModel = modelFor
      ? modelFor({ conn, apiKey: dispatch.apiKey, model })
      : createChatModel({
        name: conn.catalogId, baseURL: dispatch.baseUrl, apiKey: dispatch.apiKey, modelId: model,
        allowPrivate: conn.allowPrivate, fetchImpl: chatFetch,
        onHeaders: (headers) => recordRateLimits(userId, { provider, model, headers }),
      });
  } catch (e) {
    if (e?.code === 'SSRF_BLOCKED') throw coded('PROVIDER_BLOCKED', redactWithKey(e.message, dispatch.apiKey).slice(0, 300));
    throw e;
  }

  const system = [
    `You are the LLM-IDE Loop agent, running on ${model} through ${conn.name}.`,
    headlessSystemAppend(root, roots.slice(1), languageLine, skillsText, checksOn, fileOpsOn),
  ].join('\n\n');
  const started = Date.now();
  const callerAborted = () => !!abortController?.signal?.aborted;
  const partial = () => ({
    usage: { ...usage, ...totals, numTurns: 0 },
    byModel: [{ model, ...totals }],
    model,
    toolEvents: accounting.events(),
  });
  let summary;
  try {
    summary = await runToolTurn({
      model: chatModel,
      system,
      messages: [{ role: 'user', content: safeMessage }],
      tools: specs,
      maxSteps: MAX_TURNS,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      onEvent: sink,
      signal: stepAc.signal,
      apiKey: dispatch.apiKey,
      maxUsd: maxBudgetUsd, pricingModel: model,
    });
  } catch (err) {
    if (err && typeof err === 'object') err.partialUsage = partial();
    throw err;
  }

  // A provider failure or the caller's abort (not our own no-progress stop) is an error with what was spent attached.
  if (!summary.ok && !(noProgressReason && !callerAborted())) {
    const aborted = callerAborted() || authorityStopped;
    const err = coded(aborted ? 'ABORTED' : (lastError?.code || 'PROVIDER_ERROR'),
      aborted ? 'The Loop agent step was aborted' : (lastError?.message || 'The provider failed'));
    if (aborted) err.name = 'AbortError';
    err.partialUsage = partial();
    throw err;
  }

  usage.inputTokens = totals.inputTokens;
  usage.outputTokens = totals.outputTokens;
  usage.cacheReadTokens = totals.cacheReadTokens;
  usage.cacheCreationTokens = totals.cacheCreationTokens;
  usage.numTurns = summary.steps;
  usage.durationMs = Date.now() - started;
  const stoppedNote = noProgressReason
    ? `[LLM-IDE stopped this step: ${noProgressReason} — no progress, so further turns would only cost tokens.]`
    : '';
  const resultSubtype = summary.capStop ? 'error_max_budget_usd'
    : summary.finishReason === 'length' ? 'error_max_tokens'
      : summary.steps >= MAX_TURNS ? 'error_max_turns' : 'success';
  return {
    reply: [(lastText || summary.text || '').trim(), stoppedNote].filter(Boolean).join('\n\n'),
    changedPaths: [...changed].sort(),
    changedExtraPaths: [...changedExtra].sort(),
    createdPaths: [...created].sort(),
    usage,
    ...base,
    ran: true,
    resultSubtype,
    denied,
    model,
    byModel: [{ model, ...totals }],
    toolEvents: accounting.events(),
    structured,
    structuredError,
    ...(noProgressReason && !callerAborted() ? { resultSubtype: 'no_progress', noProgressReason } : {}),
  };
}
