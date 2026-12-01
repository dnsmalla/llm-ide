// Composes the full `# System context` block from the static
// app-capabilities markdown plus the four agentContext-driven
// renderers. Empty sections are filtered out so the prompt stays
// readable.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { renderActiveProject } from './render-active-project.mjs';
import { renderIndexedRepos } from './render-indexed-repos.mjs';
import { renderLinkedRepos } from './render-linked-repos.mjs';
import { renderRecentIssues } from './render-recent-issues.mjs';
import { renderRecentMeetings } from './render-recent-meetings.mjs';
import { renderGraphifyMemory } from '../../../graphkit/index.mjs';
import { redactFence } from '../../tools/redaction.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_CAPABILITIES_PATH = join(__dirname, 'app-capabilities.md');

// Cache the static markdown once per process.
const appCapabilities = readFileSync(APP_CAPABILITIES_PATH, 'utf8').trim();

// `userMessage` (optional) is the question this turn is answering. It is used
// only to rank curated chat-memory facts by relevance inside
// renderGraphifyMemory; omitting it degrades that selection to newest-first,
// never to an error.
//
// `memory: false` (v2 engine) skips the Graphify block: v2 exposes project
// memory as the callable project_memory tool instead of paying its token
// cost on every turn, but still needs the light sections (project, issues,
// capabilities) to know what app it lives in.
//
// `recent: false` (v2 engine) leaves out the recent issues/meetings: they
// change while a chat is open (the Mac re-polls issues every 60 s), and v2
// keeps its system prompt stable so the resumed transcript behind it stays
// cached. v2 sends them in the turn's own message instead — see
// composeRecentContext and llm_agent/sdk/turn-context.mjs.
export function composeSystemContext(agentContext, userId, userMessage = '', { memory = true, recent = true } = {}) {
  const sections = [
    '# System context',
    '',
    appCapabilities,
    renderActiveProject(agentContext),
    renderIndexedRepos(agentContext),
    // The project's own clones under code/: the project root may be a git repo with no remote.
    renderLinkedRepos(agentContext),
    ...(recent ? [renderRecentIssues(agentContext), renderRecentMeetings(agentContext)] : []),
    // Surfaces the Mac app's Graphify-generated memory (repo.md,
    // graph-notes.md, prior fault reports, prior Q&A) so the internal
    // agent benefits from the same context external CLIs already see.
    // userId is required so we can gate path reads against the user's
    // registered repo allow-list. `stats` is omitted deliberately: route.mjs
    // already logs one `memory_context` line per turn for the global agent's
    // copy of this same block, and a second sink would double-count it.
    ...(memory ? [renderGraphifyMemory(agentContext, userId, undefined, userMessage)] : []),
  ];
  // Neutralise fence sentinels across the whole block: issue titles, meeting
  // content, repo names, and Graphify memory are all external/user-derived and
  // flow straight into the internal agent's system prompt. A `<<<TOOL_CALL>>>`
  // smuggled in via a meeting title or a repo doc must not be able to prime a
  // forged tool call. (Same defense the loop applies to user messages, history,
  // and tool results — and that route.mjs applies to the global memory block.)
  // redactFence only touches `<<<`/`>>>`, so the static capabilities text and
  // section headers are unchanged.
  const block = sections.filter((s) => typeof s === 'string' && s.length > 0).join('\n\n');
  return redactFence(block);
}

// The recent issues + meetings on their own — the part of the system context
// that changes during a chat. '' when there are none. Fence-neutralised for
// the same reason the full block is.
// The active repo's branch and status, for "what branch am I on" without a
// git tool round trip. '' when neither is known. Bounded: the branch name is
// capped at 200 characters and the whole block at GIT_CONTEXT_CHARS. The Mac
// sends gitStatus as counts; a string form is accepted and truncated.
export const GIT_CONTEXT_CHARS = 2000;

function gitCount(v) {
  return Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : null;
}

function renderGitStatus(gs) {
  if (typeof gs === 'string') return oneLine(gs) ? `Status: ${oneLine(gs).slice(0, GIT_CONTEXT_CHARS)}` : '';
  if (!gs || typeof gs !== 'object') return '';
  const staged = gitCount(gs.staged);
  const unstaged = gitCount(gs.unstaged);
  if (staged === null || unstaged === null) return '';
  const upstream = gs.hasUpstream === true
    ? `ahead ${gitCount(gs.ahead) ?? 0}, behind ${gitCount(gs.behind) ?? 0} of upstream`
    : 'no upstream';
  return `Staged: ${staged}, unstaged: ${unstaged}; ${upstream}`;
}

// Git-supplied text is one line: a branch or status with newlines would let
// a line start with a markdown heading or a fake instruction inside the fence.
function oneLine(s) {
  return s.replace(/\s+/g, ' ').trim();
}

function gitBranch(agentContext) {
  return typeof agentContext?.currentBranch === 'string'
    ? oneLine(agentContext.currentBranch).slice(0, 200) : '';
}

/**
 * What decides whether the git block is re-sent: the branch and whether the
 * tree is dirty. Raw counts are left out on purpose: the agent's own file
 * edits move them every turn, and resending the block each time would bloat
 * the transcript. A sent block still shows the counts it had at that time.
 */
export function gitStateKey(agentContext) {
  const gs = agentContext?.gitStatus;
  let dirty = 'unknown';
  if (typeof gs === 'string') dirty = `text:${oneLine(gs)}`;
  else if (gs && typeof gs === 'object') {
    const counts = [gs.staged, gs.unstaged, gs.untracked].map(gitCount);
    if (counts[0] !== null && counts[1] !== null) {
      dirty = counts.some((n) => n !== null && n > 0);
    }
  }
  return JSON.stringify({ branch: gitBranch(agentContext), dirty });
}

export function composeGitContext(agentContext) {
  const branch = gitBranch(agentContext);
  const status = renderGitStatus(agentContext?.gitStatus);
  if (!branch && !status) return '';
  const lines = ['## Git state (the active repo)'];
  if (branch) lines.push(`Current branch: ${branch}`);
  if (status) lines.push(status);
  return redactFence(lines.join('\n')).slice(0, GIT_CONTEXT_CHARS);
}

export function composeRecentContext(agentContext) {
  const block = [renderRecentIssues(agentContext), renderRecentMeetings(agentContext)]
    .filter((s) => typeof s === 'string' && s.length > 0).join('\n\n');
  return block ? redactFence(block) : '';
}
