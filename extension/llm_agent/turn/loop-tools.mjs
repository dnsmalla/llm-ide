// The Loop's SDK-free tool contract, shared by both Loop engines: the Claude
// Agent SDK step (sdk/loop-agent.mjs) and the provider-adapter step
// (adapter/loop-turn.mjs). Tool names, the confinement rule (loopToolRefusal),
// find-code, the run-checks answer text and the headless system text live here
// unchanged. This module must never import the Agent SDK: llm_agent/adapter
// must load without it.
import fs from 'node:fs';
import path from 'node:path';
import { handleFindCode, STALE_HINT } from '../tools/handlers/find-code.mjs';
import { resolveRepoScope } from '../../kb/db.mjs';
import { isLearnedKnowledgePath, resolveWriteLanding, writePathGate } from '../tools/gates.mjs';
import { FILE_OP_TOOLS, LOOP_DELETE_TOOL, LOOP_MOVE_TOOL, fileOpRefusal } from './loop-file-ops.mjs';
import { patternEscapes, patternTargetsSecret } from '../sdk/read-confine.mjs';

export const LOOP_AGENT_TOOLS = Object.freeze(['Read', 'Glob', 'Grep', 'Edit', 'Write']);
// The ONE MCP tool a Loop run gets: read-only code search over the user's own
// graph, from an in-process server (never a user MCP server). Why: Loop steps
// were ~87% of context tokens (2026-09-26..10-05), and with only Grep/Read the
// agent found code a grep and a whole-file read at a time, each hop re-reading
// the whole context. Same server name as chat, so the model sees the same name.
export const LOOP_FIND_CODE_TOOL = 'mcp__llmide__find-code';
const LOOP_AGENT_TOOL_SET = new Set([...LOOP_AGENT_TOOLS, LOOP_FIND_CODE_TOOL]);
// API 181: the loop's own checks, run by the app (never a command from the model) when the run has a check channel.
export const LOOP_RUN_CHECKS_TOOL = 'mcp__llmide__run-checks';
/** At most this many check runs per step: each one runs the loop's whole Verify command. */
export const MAX_CHECK_RUNS = 5;
/** How long one check run may take before the tool reports that nobody answered. */
export const CHECK_ANSWER_TIMEOUT_MS = 20 * 60 * 1000;
export const WRITE_TOOLS = new Set(['Edit', 'Write']);

// A Loop step is one focused edit, not a chat — but a repair across a few
// files legitimately takes a few dozen tool calls.
export const MAX_TURNS = 60;
// The real path a write would land on: the nearest EXISTING ancestor's realpath plus the
// part that does not exist yet (the same walk as tools/gates.mjs writePathGate), so a
// symlink anywhere in the existing part is followed. null when it cannot be resolved.
function resolveWriteTarget(filePath, base) {
  return resolveWriteLanding(filePath, base);
}

// True when `filePath` lands strictly inside `<root>/<scope>/` (the scope directory itself is
// not a file to write). The first segment is compared case-insensitively: on a case-insensitive
// filesystem `.FACTORY/x` is the same file as `.factory/x`, and `realpathNearest` may not fold a
// path that does not exist yet, so the spelling alone must not slip past a deny rule.
// Host-owned Loop control files: loop.json (stage commands), loop-env-cache/ (restored with no command run, then on PATH), faults.
const LOOP_CONTROL_SEGMENT = /(^|[\\/])system[\\/]+(loop\.json|loop-env-cache([\\/]|$)|faults([\\/]|$))/i;
function isLoopControlPath(filePath, root) {
  if (typeof filePath !== 'string' || !filePath) return false;
  const landing = resolveWriteTarget(filePath, root) ?? path.resolve(root, filePath);
  return LOOP_CONTROL_SEGMENT.test(landing) || LOOP_CONTROL_SEGMENT.test(filePath);
}

function insideWriteScope(filePath, root, scope) {
  let realRoot;
  try { realRoot = fs.realpathSync.native(root); } catch { return false; }
  const target = resolveWriteTarget(filePath, realRoot);
  if (!target) return false;
  const parts = path.relative(realRoot, target).split(path.sep);
  return parts.length > 1 && parts[0].toLowerCase() === scope.toLowerCase();
}
/**
 * Why `toolName(input)` may not run in a run confined to `roots` (the repo
 * root first, then any accepted extra roots; a single string is accepted),
 * or null when it may. The single confinement rule both the PreToolUse hook
 * and canUseTool apply. `writeScope` (e.g. ".factory"): Edit/Write only under
 * `<roots[0]>/<writeScope>/`; reads are unchanged.
 */
export function loopToolRefusal(toolName, input, roots, { readOnly = false, writeScope = null, denyWrite = null, allowStructuredOutput = false, allowChecks = false, allowFileOps = false } = {}) {
  const allowed = (Array.isArray(roots) ? roots : [roots]).filter(Boolean);
  const where = allowed.join(', ');
  // The SDK's schema-bound final answer tool. It runs no command and touches no file; the route only adds it when
  // the caller sent an outputSchema. Without this, every structured Loop step (the Controller planner) is refused.
  if (allowStructuredOutput && toolName === 'StructuredOutput') return null;
  // Runs only what the loop already approved, through the app; no input is passed on.
  if (toolName === LOOP_RUN_CHECKS_TOOL) return allowChecks ? null : `${toolName} is not available in this step.`;
  if (FILE_OP_TOOLS.has(toolName)) {
    if (!allowFileOps) return `${toolName} is not available in this step.`;
    // Only the run's own worktree, never an extra root.
    return fileOpRefusal(toolName, input, allowed[0], (p) => loopToolRefusal('Write', { file_path: p }, [allowed[0]], { readOnly, writeScope, denyWrite }));
  }
  if (!LOOP_AGENT_TOOL_SET.has(toolName)) {
    return `${toolName} is not available in a Loop run (file tools only: ${LOOP_AGENT_TOOLS.join(', ')}, plus ${LOOP_FIND_CODE_TOOL}).`;
  }
  // Read-only and path-free: it returns names and repo-relative paths, and
  // every follow-up Read is judged by the rules below.
  if (toolName === LOOP_FIND_CODE_TOOL) return null;
  // A read-only run (the command bus's review kind) never writes: Edit and Write are refused outright.
  if (readOnly && WRITE_TOOLS.has(toolName)) return `${toolName} is not available in a read-only run.`;
  // Reads may follow a link that stays inside the roots; writes may not end in a link at all.
  const inside = (p, allowLeafLink = true) => writePathGate(p, allowed, { allowLeafLink }) !== 'blocked';
  if (toolName === 'Read' || WRITE_TOOLS.has(toolName)) {
    if (!inside(input?.file_path, !WRITE_TOOLS.has(toolName))) {
      return `${toolName} refused: ${String(input?.file_path ?? '(no path)')} is outside the Loop's repository ${where} (or is a protected secret path).`;
    }
    // Learned knowledge steers later prompts: a run never writes it (the Loop UI also reverts it after the run).
    if (WRITE_TOOLS.has(toolName) && isLearnedKnowledgePath(input?.file_path, allowed[0])) {
      return `${toolName} refused: system/self-improvement/ (memory, lessons, accepted changes) changes only through the app.`;
    }
    if (WRITE_TOOLS.has(toolName) && isLoopControlPath(input?.file_path, allowed[0])) {
      return `${toolName} refused: system/loop.json, system/loop-env-cache/ and system/faults are written only by the app.`;
    }
    // A scoped run (Factory Intake / Plan / Review) may write only its own reports under <git root>/<writeScope>/.
    if (writeScope && WRITE_TOOLS.has(toolName) && !insideWriteScope(input?.file_path, allowed[0], writeScope)) {
      return `${toolName} refused: this run may write only under ${writeScope}/ (${String(input?.file_path ?? '(no path)')} is outside it).`;
    }
    // The inverse (Factory Implement / repairs): code and tests, but never the run's own reports.
    if (denyWrite && WRITE_TOOLS.has(toolName) && insideWriteScope(input?.file_path, allowed[0], denyWrite)) {
      return `${toolName} refused: this run may not write under ${denyWrite}/ (${String(input?.file_path ?? '(no path)')} is inside it).`;
    }
    return null;
  }
  // Glob / Grep: an explicit search root must stay inside (and not be a
  // secret path), and the file pattern must neither climb out nor name a
  // secret file.
  if (input?.path != null && input.path !== '' && !inside(input.path)) {
    return `${toolName} refused: ${String(input.path)} is outside the Loop's repository ${where} (or is a protected secret path).`;
  }
  const pattern = toolName === 'Glob' ? input?.pattern : input?.glob;
  if (patternEscapes(pattern)) {
    return `${toolName} refused: the pattern ${String(pattern)} reaches outside the Loop's repository.`;
  }
  if (patternTargetsSecret(pattern)) {
    return `${toolName} refused: the pattern ${String(pattern)} targets a protected secret path.`;
  }
  return null;
}
// The absolute (real) path of `filePath` when it lies inside one of the extra
// roots, else null.
export function extraRootPath(extraRoots, filePath) {
  if (!extraRoots.length || typeof filePath !== 'string' || !path.isAbsolute(filePath)) return null;
  let resolved = path.normalize(filePath);
  try { resolved = fs.realpathSync.native(resolved); } catch { /* judge the spelling */ }
  return extraRoots.some((r) => resolved === r || resolved.startsWith(r + path.sep)) ? resolved : null;
}

export function repoRelative(root, filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  const abs = path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(root, filePath);
  let resolved = abs;
  try { resolved = fs.realpathSync.native(abs); } catch { /* deleted/renamed — judge the spelling */ }
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}
/**
 * The repo whose code graph a Loop run should search. A Loop worktree has no
 * graph of its own — the graph is keyed by the repo it was cut from — so a
 * worktree (its `.git` FILE points at `<repo>/.git/worktrees/<name>`) maps to
 * `<repo>`; anything else maps to itself. Only narrows which of the user's
 * own graphs are searched; it never widens what may be read.
 */
export function graphScopeRoot(root) {
  try {
    const dotGit = path.join(root, '.git');
    if (!fs.lstatSync(dotGit).isFile()) return root;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    if (!m) return root;
    const entry = fs.realpathSync.native(path.isAbsolute(m[1]) ? m[1] : path.resolve(root, m[1]));
    const worktrees = path.dirname(entry);
    const gitDir = path.dirname(worktrees);
    if (path.basename(worktrees) !== 'worktrees' || path.basename(gitDir) !== '.git') return root;
    return path.dirname(gitDir);
  } catch {
    return root;
  }
}
// find-code's own hints name read-file / run-bash and "ask the user" — none of
// which a headless Loop run has — so following one would cost a refused hop.
const LOOP_HINT_FOUND = 'Read only the lines you need (Read with offset/limit); paths are relative to your working directory.';
const LOOP_HINT_EMPTY = 'No usable match in the code index — fall back to Grep/Glob.';

/**
 * find-code for a Loop run: chat's handler, Loop-scoped, with Loop hints.
 *
 * Unlike chat, a repo with no graph gets "no match" instead of chat's unscoped
 * fallback across every graphed repo: an unattended edit run told
 * `src/server.ts:120` from ANOTHER repo would edit the wrong lines whenever the
 * same relative path exists here, and nobody is watching to catch it.
 */
export function loopFindCode(args, { userId, roots, scopeRoot }) {
  let scoped = null;
  try { scoped = resolveRepoScope(userId, { workspaceRoot: scopeRoot }); } catch { scoped = null; }
  if (!scoped) {
    const query = typeof args?.query === 'string' ? args.query.trim().slice(0, 256) : '';
    return { query, symbols: [], related: [], files: [], hint: LOOP_HINT_EMPTY };
  }
  const out = handleFindCode(args, { userId, roots, workspaceRoot: roots?.[0] || '', scopeRoot });
  if (!out || out.error) return out;
  const found = out.symbols.length > 0 || out.related.length > 0 || out.files.length > 0;
  return { ...out, hint: `${found ? LOOP_HINT_FOUND : LOOP_HINT_EMPTY}${out.staleGraph ? ` ${STALE_HINT}` : ''}` };
}
/** The run-checks tool's answer text: pass/fail, exit code and the (already capped) output tail. */
export function checkResultText(result, runsLeft) {
  if (!result) return 'The checks could not run: the app did not answer (it may be closed or busy). Carry on without them.';
  const head = `Checks ${result.ok ? 'PASSED' : 'FAILED'}${result.exitCode === null ? '' : ` (exit ${result.exitCode})`}. ${runsLeft} check run(s) left in this step.`;
  return `${head}\n\n${result.output || '(no output)'}`;
}
export function headlessSystemAppend(root, extraRoots, languageLine, skillsText, checks = false, fileOps = false) {
  const extra = extraRoots.length
    ? `- You may also read and edit the project's notes directory${extraRoots.length > 1 ? 'ies' : ''} `
      + `${extraRoots.join(', ')} (plans, docs and the refactor plan live there) — use absolute paths for it.`
    : '';
  return [
    'You are running HEADLESS as one step of an automated verify-and-repair Loop in LLM-IDE. '
      + 'Nobody is watching this run and nobody can answer a question.',
    `- Work only inside the repository at ${root} (your working directory)${extraRoots.length ? ' and the directories below' : ''}. `
      + 'Every path you read, search or edit must stay inside them; anything else is refused.',
    extra,
    checks
      ? '- You have file tools only: Read, Glob, Grep, Edit, Write, plus mcp__llmide__find-code and '
        + `${LOOP_RUN_CHECKS_TOOL}. There is no shell and no network. ${LOOP_RUN_CHECKS_TOOL} runs the loop's own `
        + 'checks on your current files: run it after your change, fix what fails, and report only results it gave you.'
      : '- You have file tools only: Read, Glob, Grep, Edit, Write, plus mcp__llmide__find-code. There is no '
        + 'shell, no network and no way to run builds or tests — the Loop runs its own stages afterwards to '
        + 'verify your change. Do not claim you ran or verified anything.',
    fileOps
      ? `- To remove a file use ${LOOP_DELETE_TOOL}; to move or rename one use ${LOOP_MOVE_TOOL} (never a copy with Write: it `
        + 'loses the executable bit and leaves the old file). One file per call. Do it when the task asks for it, and never to make a check pass.'
      : '',
    '- To locate code, your FIRST search is mcp__llmide__find-code (definitions, callers and importers with '
      + 'file:line in one call); then Read only the lines it points at. Use Grep/Glob when it finds nothing, '
      + 'or for a literal string, comment or config value. Every tool result is re-read on each later step: '
      + 'make independent calls in ONE response.',
    '- Do not ask for permission or wait for input: make the change the request describes, or say in '
      + 'your reply why you could not.',
    '- End with a short plain summary of what you changed (which files, and why).',
    languageLine,
    skillsText,
  ].filter(Boolean).join('\n\n');
}
