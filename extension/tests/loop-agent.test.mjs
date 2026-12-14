// The Loop's headless, confined agent run: POST /kb/loop/agent-run
// (routes/loop-agent.mjs) and its engine (llm_agent/sdk/loop-agent.mjs).
//
// Hermetic: scratch DB, a temp git repo registered on the user's allow-list,
// and a fake SDK query factory that plays the SDK's side of the tool
// protocol (PreToolUse hook → canUseTool → execute → PostToolUse hook), so
// the confinement rule is exercised exactly where the real SDK would consult
// it — no subprocess, no network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY  = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
// The older tests read systemPrompt.append (the preset arm); a shell export must not flip them.
delete process.env.LLMIDE_LOOP_CUSTOM_PROMPT;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDb = path.join(__dirname, '_loop-agent-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }

const { registerUser } = await import('../server/users.mjs');
const { getDb, addUserRepo, writeCodeGraph } = await import('../kb/db.mjs');
const { grant } = await import('./helpers/grant.mjs');
const { registerProject, setProjectMember } = await import('../kb/projects.mjs');
const agentStoreRead = await import('../kb/agent-db.mjs');
// Tool events live in agent.db (Stage 1b): flush the queue, then read.
const agentReadDb = () => { agentStoreRead.flushAgentQueue(); return agentStoreRead.getAgentDb(); };
const {
  runLoopAgent, validateLoopRepoRoot, loopToolRefusal, LOOP_AGENT_TOOLS,
  LOOP_FIND_CODE_TOOL, loopFindCode, graphScopeRoot,
} = await import('../llm_agent/sdk/loop-agent.mjs');
const { handleLoopAgentRoutes, resolveTimeoutMs } = await import('../routes/loop-agent.mjs');
const { syncTierRouting } = await import('../server/tier-routing.mjs');

// --- fixtures -----------------------------------------------------------------

const SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'loop-agent-')));
after(() => { try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch { /* ok */ } });

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' },
  });
}

const REPO = path.join(SANDBOX, 'repo');
fs.mkdirSync(path.join(REPO, 'src'), { recursive: true });
fs.writeFileSync(path.join(REPO, 'src', 'a.txt'), 'old\n');
git(['init', '-q'], REPO);
git(['add', '.'], REPO);
git(['commit', '-q', '-m', 'init'], REPO);

const OUTSIDE = path.join(SANDBOX, 'outside');
fs.mkdirSync(OUTSIDE, { recursive: true });
fs.writeFileSync(path.join(OUTSIDE, 'secret.txt'), 'nope\n');
// A symlink INSIDE the repo pointing OUT of it.
fs.symlinkSync(OUTSIDE, path.join(REPO, 'escape'));

let seq = 0;
function newUser() {
  seq += 1;
  const u = registerUser(getDb(), {
    email: `loop-agent-${seq}@example.com`, password: 'CorrectHorseBattery', displayName: 't',
  });
  // R-014#1: the Loop route enforces the member authority on every run (owner +
  // execute + no cap is the solo install default these fixtures exercise).
  grant(getDb(), u.id, { teamRole: 'owner', maxMode: 'execute', usdCapMonth: 0 });
  return u;
}

const user = newUser();
addUserRepo(user.id, REPO);

// --- req/res doubles (same shape as agent-v2-routes.test.mjs) ----------------

function makeReq({ body, user: u, url = '/kb/loop/agent-run' }) {
  const chunks = body == null ? [] : [Buffer.from(JSON.stringify(body))];
  const req = {
    method: 'POST', url, user: u ?? { id: null }, headers: {},
    on(event, cb) {
      if (event === 'data') chunks.forEach((c) => cb(c));
      else if (event === 'end') cb();
      else if (event === 'close') cb();
      return req;
    },
  };
  return req;
}
function makeRes() {
  const closeCbs = [];
  return {
    on(event, cb) { if (event === 'close') closeCbs.push(cb); return this; },
    fireClose() { closeCbs.forEach((cb) => cb()); },
    statusCode: 200, headers: {}, _body: '', headersSent: false,
    writeHead(code, headers) { this.statusCode = code; this.headersSent = true; Object.assign(this.headers, headers || {}); },
    write(chunk) { this._body += chunk; },
    end(chunk) { if (chunk) this._body += chunk; this.ended = true; this.writableFinished = true; },
    json() { return JSON.parse(this._body); },
  };
}

// --- a fake SDK that runs the tool protocol -----------------------------------

/**
 * Returns a query factory that, for each planned tool call, does what the SDK
 * does: PreToolUse hooks, then canUseTool, then (if allowed) the tool itself,
 * then PostToolUse hooks. Records every verdict on `capture`.
 */
function toolPlayingQuery(capture, calls) {
  return (prompt, options) => {
    capture.prompt = prompt;
    capture.options = options;
    capture.verdicts = [];
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 's1', model: 'test-model', tools: options.tools };
      for (const { tool, input, run } of calls) {
        let denied = null;
        for (const m of options.hooks?.PreToolUse ?? []) {
          for (const h of m.hooks) {
            const out = await h({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input }, 'id', {});
            if (out?.hookSpecificOutput?.permissionDecision === 'deny') denied = out.hookSpecificOutput.permissionDecisionReason;
          }
        }
        const perm = denied ? null : await options.canUseTool(tool, input, {});
        const allowed = !denied && perm?.behavior === 'allow';
        capture.verdicts.push({ tool, allowed, hookDenied: Boolean(denied), perm });
        if (!allowed) continue;
        run?.(input);
        for (const m of options.hooks?.PostToolUse ?? []) {
          if (m.matcher && !new RegExp(`^(${m.matcher})$`).test(tool)) continue;
          for (const h of m.hooks) await h({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: input }, 'id', {});
        }
      }
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Changed src/a.txt.' }] } };
      yield {
        type: 'result', subtype: 'success', result: 'Changed src/a.txt.', num_turns: 2, duration_ms: 5,
        total_cost_usd: 0.01,
        modelUsage: { 'test-model': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 1, cacheCreationInputTokens: 2, costUSD: 0.01 } },
      };
    })();
  };
}

const write = (input) => fs.writeFileSync(input.file_path, input.content);
const noSkill = { readSkill: () => null };

async function withKey(fn) {
  const prev = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-loop-test';
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prev;
  }
}

// --- repoRoot validation ------------------------------------------------------

test('validateLoopRepoRoot: an allow-listed repo and a folder inside it are accepted', () => {
  assert.deepEqual(validateLoopRepoRoot(user.id, REPO), { ok: true, root: REPO });
  assert.equal(validateLoopRepoRoot(user.id, path.join(REPO, 'src')).ok, true);
});

test('validateLoopRepoRoot: outside the allow-list, relative, "..", missing and symlinked-out roots are refused', () => {
  assert.equal(validateLoopRepoRoot(user.id, OUTSIDE).ok, false);
  assert.equal(validateLoopRepoRoot(user.id, 'repo').ok, false);
  assert.equal(validateLoopRepoRoot(user.id, `${REPO}/../outside`).ok, false);
  assert.equal(validateLoopRepoRoot(user.id, path.join(SANDBOX, 'missing')).ok, false);
  assert.equal(validateLoopRepoRoot(user.id, path.join(REPO, 'escape')).ok, false,
    'a symlink inside the repo is judged by where it lands');
  assert.equal(validateLoopRepoRoot(user.id, undefined).ok, false);
  assert.equal(validateLoopRepoRoot(newUser().id, REPO).ok, false, "another user's allow-list does not count");
});

test('validateLoopRepoRoot: a Loop worktree of an allowed repo is accepted; a forged .git file is not', () => {
  const wtParent = path.join(SANDBOX, '.llmide-loop-worktrees', 'repo');
  fs.mkdirSync(wtParent, { recursive: true });
  const wt = path.join(wtParent, 'abc123');
  git(['worktree', 'add', '-q', '-b', 'llmide/loop/abc123', wt, 'HEAD'], REPO);
  assert.deepEqual(validateLoopRepoRoot(user.id, wt), { ok: true, root: fs.realpathSync(wt) });

  // Same parent, a `.git` file claiming the same worktree entry — but git's
  // back-reference names the real worktree, not this one.
  const forged = path.join(wtParent, 'forged');
  fs.mkdirSync(forged);
  fs.writeFileSync(path.join(forged, '.git'), fs.readFileSync(path.join(wt, '.git'), 'utf8'));
  assert.equal(validateLoopRepoRoot(user.id, forged).ok, false);

  // A worktree of a repo NOT on the allow-list is refused.
  const other = path.join(SANDBOX, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'x'), 'x');
  git(['init', '-q'], other); git(['add', '.'], other); git(['commit', '-q', '-m', 'i'], other);
  const otherWt = path.join(SANDBOX, '.llmide-loop-worktrees', 'other', 'w1');
  fs.mkdirSync(path.dirname(otherWt), { recursive: true });
  git(['worktree', 'add', '-q', '-b', 'llmide/loop/w1', otherWt, 'HEAD'], other);
  assert.equal(validateLoopRepoRoot(user.id, otherWt).ok, false);
});

// --- confinement ----------------------------------------------------------------

test('loopToolRefusal: host-owned system/loop.json, loop-env-cache/ and faults are never written, reads stay allowed', () => {
  for (const rel of ['loop.json', 'loop-env-cache/k/files/bin/x', 'Loop-Env-Cache/k/x', 'faults/a.json']) {
    assert.match(loopToolRefusal('Write', { file_path: path.join(REPO, 'system', rel) }, REPO), /written only by the app/, rel);
  }
  assert.equal(loopToolRefusal('Read', { file_path: path.join(REPO, 'system', 'loop.json') }, REPO), null);
});

test('loopToolRefusal: the SDK StructuredOutput tool is refused unless the run asked for a schema', () => {
  assert.match(loopToolRefusal('StructuredOutput', {}, REPO), /not available in a Loop run/);
  assert.equal(loopToolRefusal('StructuredOutput', {}, REPO, { allowStructuredOutput: true }), null);
  assert.equal(loopToolRefusal('StructuredOutput', { steps: [] }, REPO, { allowStructuredOutput: true }), null);
});

test('loopToolRefusal: file tools inside the root pass; outside, symlink escapes, secrets and shells are refused', () => {
  assert.equal(loopToolRefusal('Edit', { file_path: path.join(REPO, 'src', 'a.txt') }, REPO), null);
  assert.equal(loopToolRefusal('Write', { file_path: path.join(REPO, 'src', 'new.txt') }, REPO), null);
  assert.equal(loopToolRefusal('Read', { file_path: 'src/a.txt' }, REPO), null);
  assert.match(loopToolRefusal('Write', { file_path: path.join(REPO, 'system', 'self-improvement', 'lessons.json') }, REPO), /changes only through the app/);
  assert.equal(loopToolRefusal('Read', { file_path: path.join(REPO, 'system', 'self-improvement', 'lessons.json') }, REPO), null, 'reading what was learned is fine');
  assert.equal(loopToolRefusal('Grep', { pattern: 'old' }, REPO), null);
  assert.equal(loopToolRefusal('Glob', { pattern: 'src/**/*.txt', path: REPO }, REPO), null);

  assert.ok(loopToolRefusal('Write', { file_path: path.join(OUTSIDE, 'x.txt') }, REPO));
  assert.ok(loopToolRefusal('Read', { file_path: path.join(OUTSIDE, 'secret.txt') }, REPO));
  assert.ok(loopToolRefusal('Edit', { file_path: path.join(REPO, 'escape', 'secret.txt') }, REPO), 'symlink escape');
  assert.ok(loopToolRefusal('Write', { file_path: path.join(REPO, '..', 'outside', 'y') }, REPO));
  assert.ok(loopToolRefusal('Write', { file_path: path.join(REPO, '.env') }, REPO), 'secret path');
  assert.ok(loopToolRefusal('Write', { file_path: path.join(REPO, '.git', 'hooks', 'pre-commit') }, REPO));
  assert.ok(loopToolRefusal('Glob', { pattern: '/etc/**' }, REPO));
  assert.ok(loopToolRefusal('Grep', { pattern: 'x', glob: '../**' }, REPO));
  assert.ok(loopToolRefusal('Grep', { pattern: 'x', path: OUTSIDE }, REPO));
  for (const t of ['Bash', 'WebFetch', 'WebSearch', 'Agent', 'AskUserQuestion', 'mcp__llmide__run-bash',
    'mcp__llmide__read-file', 'mcp__other__find-code']) {
    assert.ok(loopToolRefusal(t, { command: 'ls' }, REPO), `${t} must be refused`);
  }
  // The one MCP tool a Loop run has: read-only code search over the user's own graph.
  assert.equal(loopToolRefusal(LOOP_FIND_CODE_TOOL, { query: 'old' }, REPO), null);
});

test('runLoopAgent: offers file tools + find-code only — no shell, no network, no user MCP, nothing pre-approved', () => withKey(async () => {
  const capture = {};
  await runLoopAgent({
    message: 'fix it', root: REPO, userId: user.id, queryFactory: toolPlayingQuery(capture, []),
  }, noSkill);
  const o = capture.options;
  assert.deepEqual([...o.tools].sort(), [...LOOP_AGENT_TOOLS].sort());
  for (const t of ['Bash', 'WebFetch', 'WebSearch', 'AskUserQuestion', 'Agent']) {
    assert.ok(!o.tools.includes(t), `${t} must not be offered`);
  }
  assert.ok(o.disallowedTools.includes('Bash'));
  assert.deepEqual(o.allowedTools, []);
  // Only the in-process code-search server — never a user MCP server.
  assert.deepEqual(Object.keys(o.mcpServers), ['llmide']);
  assert.equal(o.strictMcpConfig, true, 'no .mcp.json / user / plugin MCP server can join');
  assert.equal(o.mcpServers.llmide.type, 'sdk');
  assert.match(o.systemPrompt.append, /mcp__llmide__find-code/);
  assert.deepEqual(o.settingSources, []);
  assert.equal(o.cwd, REPO);
  assert.deepEqual(o.additionalDirectories, []);
  assert.equal(o.persistSession, false);
  assert.equal(o.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
  assert.match(o.systemPrompt.append, /no shell/);
  assert.equal(o.env.LLMIDE_JWT_SECRET, undefined, 'the server\'s own secrets never reach the subprocess');
}));

test('runLoopAgent readOnly (the command bus review kind): no Edit/Write offered, a write is refused and nothing lands', () => withKey(async () => {
  const capture = {};
  const target = path.join(REPO, 'src', 'a.txt');
  const out = await runLoopAgent({
    message: 'review', root: REPO, userId: user.id, readOnly: true,
    queryFactory: toolPlayingQuery(capture, [
      { tool: 'Write', input: { file_path: target, content: 'pwn\n' }, run: () => { throw new Error('a read-only run must never write'); } },
      { tool: 'Edit', input: { file_path: target, old_string: 'old', new_string: 'pwn' }, run: () => { throw new Error('a read-only run must never edit'); } },
    ]),
  }, noSkill);
  const o = capture.options;
  assert.ok(!o.tools.includes('Edit') && !o.tools.includes('Write'), 'write tools are not offered');
  assert.ok(o.tools.includes('Read') && o.tools.includes('Grep'));
  assert.ok(o.disallowedTools.includes('Write') && o.disallowedTools.includes('Edit'));
  assert.deepEqual(out.changedPaths, []);
  assert.ok(out.denied.length >= 2, 'both writes were refused');
  assert.equal(fs.readFileSync(target, 'utf8'), 'old\n');
  assert.ok(loopToolRefusal('Edit', { file_path: target }, REPO, { readOnly: true }));
  assert.equal(loopToolRefusal('Read', { file_path: target }, REPO, { readOnly: true }), null);
}));

test('runLoopAgent: an edit inside repoRoot lands and is reported repo-relative; outside edits are refused and do not land', () => withKey(async () => {
  const capture = {};
  const outsideTarget = path.join(OUTSIDE, 'written.txt');
  const out = await runLoopAgent({
    message: 'fix it', root: REPO, userId: user.id,
    queryFactory: toolPlayingQuery(capture, [
      { tool: 'Write', input: { file_path: path.join(REPO, 'src', 'a.txt'), content: 'new\n' }, run: write },
      { tool: 'Write', input: { file_path: outsideTarget, content: 'x' }, run: write },
      { tool: 'Write', input: { file_path: path.join(REPO, 'escape', 'via-link.txt'), content: 'x' }, run: write },
      { tool: 'Bash', input: { command: 'rm -rf /' }, run: () => { throw new Error('Bash must never run'); } },
    ]),
  }, noSkill);
  assert.equal(fs.readFileSync(path.join(REPO, 'src', 'a.txt'), 'utf8'), 'new\n');
  assert.equal(fs.existsSync(outsideTarget), false);
  assert.equal(fs.existsSync(path.join(OUTSIDE, 'via-link.txt')), false);
  assert.deepEqual(out.changedPaths, ['src/a.txt']);
  assert.deepEqual(capture.verdicts.map((v) => v.allowed), [true, false, false, false]);
  assert.equal(out.denied.length, 3);
  assert.equal(out.reply, 'Changed src/a.txt.');
  assert.equal(out.ran, true);
  assert.equal(out.usage.inputTokens, 10);
  assert.equal(out.usage.outputTokens, 5);
  git(['checkout', '--', 'src/a.txt'], REPO);
}));

test('runLoopAgent: canUseTool decides immediately — nothing is ever parked', () => withKey(async () => {
  const capture = {};
  await runLoopAgent({ message: 'x', root: REPO, userId: user.id, queryFactory: toolPlayingQuery(capture, []) }, noSkill);
  const PARKED = Symbol('parked');
  for (const [tool, input] of [['Bash', { command: 'echo hi' }], ['Write', { file_path: path.join(OUTSIDE, 'z') }], ['Edit', { file_path: path.join(REPO, 'src', 'a.txt') }]]) {
    const v = await Promise.race([capture.options.canUseTool(tool, input, {}), new Promise((r) => setImmediate(() => r(PARKED)))]);
    assert.notEqual(v, PARKED, `${tool} must not park`);
  }
}));

test('runLoopAgent: an unknown skill id is reported in unresolvedSkills and the agent does not run', () => withKey(async () => {
  let called = false;
  const out = await runLoopAgent({
    message: 'x', root: REPO, userId: user.id, skills: ['family/known', 'family/missing'],
    queryFactory: () => { called = true; return (async function* () {})(); },
  }, { readSkill: (id) => (id === 'family/known' ? { name: 'known', content: 'do it' } : null) });
  assert.deepEqual(out.resolvedSkills, ['family/known']);
  assert.deepEqual(out.unresolvedSkills, ['family/missing']);
  assert.equal(out.ran, false);
  assert.equal(called, false, 'a missing skill must not run a skill-less edit');
  assert.deepEqual(out.changedPaths, []);
}));

test('runLoopAgent: resolved skills ride in the system prompt; a cut-off skill is reported truncated', () => withKey(async () => {
  const capture = {};
  const out = await runLoopAgent({
    message: 'x', root: REPO, userId: user.id, skills: ['f/big', 'f/small'], queryFactory: toolPlayingQuery(capture, []),
  }, { readSkill: (id) => ({ name: id, content: `BODY-${id}`, truncated: id === 'f/big' }) });
  assert.deepEqual(out.resolvedSkills, ['f/big', 'f/small']);
  assert.deepEqual(out.truncatedSkills, ['f/big']);
  assert.deepEqual(out.unresolvedSkills, []);
  assert.match(capture.options.systemPrompt.append, /BODY-f\/big/);
  assert.match(capture.options.systemPrompt.append, /BODY-f\/small/);
}));

// --- route ------------------------------------------------------------------------

test('route: a repoRoot outside the allow-list is rejected with 400 before anything runs', async () => {
  let ran = false;
  const res = makeRes();
  const handled = await handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: OUTSIDE }, user }), res, { userId: user.id },
    { runAgent: async () => { ran = true; } },
  );
  assert.equal(handled, true);
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'REPO_ROOT_NOT_ALLOWED');
  assert.equal(ran, false);
});

test('route: validation — message, skills and timeoutMs', async () => {
  for (const body of [
    { repoRoot: REPO },
    { message: '   ', repoRoot: REPO },
    { message: 'x', repoRoot: REPO, skills: 'a' },
    { message: 'x', repoRoot: REPO, skills: [1] },
    { message: 'x', repoRoot: REPO, timeoutMs: -5 },
  ]) {
    const res = makeRes();
    await handleLoopAgentRoutes(makeReq({ body, user }), res, { userId: user.id }, { runAgent: async () => ({}) });
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
  assert.equal(resolveTimeoutMs(10), 1_000);
  assert.equal(resolveTimeoutMs(undefined), 30 * 60 * 1000);
});

test('R-034 #6: a Loop run stores its project and a cost; a zero reported cost is estimated from tokens', async () => {
  const res = makeRes();
  await handleLoopAgentRoutes(
    makeReq({ body: { message: 'meter me', repoRoot: REPO, projectId: 'p-meter-loop' }, user }), res, { userId: user.id },
    {
      runAgent: async () => ({
        reply: '', changedPaths: [], changedExtraPaths: [], createdPaths: [],
        usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, numTurns: 1 },
        byModel: [{ model: 'claude-sonnet-5', inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheCreationTokens: 0 }],
        resolvedSkills: [], unresolvedSkills: [], truncatedSkills: [], ran: true, resultSubtype: 'success', denied: [], toolEvents: [],
      }),
    },
  );
  assert.equal(res.statusCode, 200, res._body);
  const row = getDb().prepare(
    "SELECT cost_usd, project_id FROM usage_ledger WHERE user_id = ? AND endpoint = '/kb/loop/agent-run' ORDER BY id DESC LIMIT 1",
  ).get(user.id);
  assert.equal(row.project_id, 'p-meter-loop');
  assert.equal(row.cost_usd, 12, 'an unreported cost is estimated from the tokens, not NULL');
});

test('route: other paths fall through', async () => {
  assert.equal(await handleLoopAgentRoutes(makeReq({ body: {}, url: '/kb/other' }), makeRes(), { userId: user.id }), false);
});

test('route: an SDK/plugin update refuses before any run row or counter is opened; remainingRunUsd is validated and forwarded', async () => {
  const { agentRunsInFlight } = await import('../kb/agent-runs.mjs');
  const before = agentRunsInFlight();
  for (const [dep, code] of [['isSdkUpdating', 'SDK_UPDATING'], ['isPluginUpdating', 'PLUGIN_UPDATING']]) {
    const res = makeRes();
    await handleLoopAgentRoutes(makeReq({ body: { message: 'x', repoRoot: REPO }, user }), res, { userId: user.id }, { [dep]: () => true, runAgent: async () => ({}) });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error.code, code);
    assert.equal(agentRunsInFlight(), before, 'no leaked running run');
  }
  for (const bad of [0, -1, '2']) {
    const res = makeRes();
    await handleLoopAgentRoutes(makeReq({ body: { message: 'x', repoRoot: REPO, remainingRunUsd: bad }, user }), res, { userId: user.id }, { runAgent: async () => ({}) });
    assert.equal(res.statusCode, 400, String(bad));
  }
  let seen = null;
  await handleLoopAgentRoutes(makeReq({ body: { message: 'x', repoRoot: REPO, remainingRunUsd: 0.25 }, user }), makeRes(), { userId: user.id }, { runAgent: async (a) => { seen = a; return { reply: '', changedPaths: [], usage: {}, ran: true, denied: [], byModel: [] }; } });
  assert.equal(seen.remainingRunUsd, 0.25);
});

test('runLoopAgent: outputSchema becomes an outputFormat on the query, absent otherwise; structured_output comes back, missing is null', () => withKey(async () => {
  const schema = { type: 'object', properties: { n: { type: 'number' } } };
  const capture = {};
  const structuredQuery = (prompt, options) => {
    capture.options = options;
    return (async function* () {
      yield { type: 'result', subtype: 'success', result: 'ok', structured_output: { n: 3 } };
    })();
  };
  const withSchema = await runLoopAgent({ message: 'x', root: REPO, userId: user.id, outputSchema: schema, queryFactory: structuredQuery }, noSkill);
  assert.deepEqual(capture.options.outputFormat, { type: 'json_schema', schema });
  assert.deepEqual(withSchema.structured, { n: 3 });

  const plain = await runLoopAgent({ message: 'x', root: REPO, userId: user.id, queryFactory: structuredQuery }, noSkill);
  assert.equal('outputFormat' in capture.options, false);
  assert.deepEqual(plain.structured, { n: 3 }, 'the SDK still returned structured output');

  const planCapture = {};
  const planQuery = (prompt, options) => {
    planCapture.options = options;
    return (async function* () {
      yield { type: 'result', subtype: 'success', result: 'ok', structured_output: { n: 3 } };
    })();
  };
  const planOnly = await runLoopAgent({ message: 'x', root: REPO, userId: user.id, readOnly: true, planOnly: true, outputSchema: schema, queryFactory: planQuery }, noSkill);
  assert.deepEqual(planCapture.options.tools, [], 'the planner gets no file tools');
  assert.deepEqual(planCapture.options.mcpServers, {}, 'the planner gets no code-search server');
  assert.deepEqual(planOnly.structured, { n: 3 });

  const none = await runLoopAgent({ message: 'x', root: REPO, userId: user.id, outputSchema: schema, queryFactory: resultQuery({ subtype: 'success', result: 'ok' }) }, noSkill);
  assert.equal(none.structured, null, 'no structured_output in the result gives null');

  // The SDK gave up producing valid output: the subtype says so, and structured stays null.
  const exhausted = await runLoopAgent({ message: 'x', root: REPO, userId: user.id, outputSchema: schema, queryFactory: resultQuery({ subtype: 'error_max_structured_output_retries', result: '' }) }, noSkill);
  assert.deepEqual([exhausted.resultSubtype, exhausted.structured], ['error_max_structured_output_retries', null]);
  const unrequested = await runLoopAgent({ message: 'x', root: REPO, userId: user.id, queryFactory: resultQuery({ subtype: 'success', result: 'ok' }) }, noSkill);
  assert.equal(unrequested.structured, null);
}));

test('runLoopAgent: a refused StructuredOutput tool result is surfaced as structuredError', () => withKey(async () => {
  const schema = { type: 'object', properties: { n: { type: 'number' } } };
  const query = () => (async function* () {
    yield { type: 'assistant', message: { id: 'm1', model: 'claude-x', content: [{ type: 'tool_use', id: 't1', name: 'StructuredOutput', input: {} }] } };
    yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'StructuredOutput is not available in a Loop run' }] } };
    yield { type: 'result', subtype: 'success', result: '', usage: {} };
  })();
  const out = await runLoopAgent({ message: 'x', root: REPO, userId: user.id, outputSchema: schema, queryFactory: query }, noSkill);
  assert.equal(out.structured, null);
  assert.equal(out.structuredError, 'StructuredOutput is not available in a Loop run');
}));

test('runLoopAgent: the result\'s model limits are recorded as model facts', () => withKey(async () => {
  const { getModelFacts } = await import('../kb/model-facts.mjs');
  const modelUsage = { 'claude-x': { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, contextWindow: 200000, maxOutputTokens: 64000 } };
  await runLoopAgent({ message: 'x', root: REPO, userId: user.id, queryFactory: resultQuery({ subtype: 'success', result: 'ok', modelUsage }) }, noSkill);
  assert.deepEqual(getModelFacts('claude-x'), { contextWindow: 200000, maxOutputTokens: 64000, updatedAt: getModelFacts('claude-x').updatedAt });
}));

test('runLoopAgent: remainingRunUsd tightens the per-call budget, never loosens it', () => withKey(async () => {
  const run = async (cap, rem) => { const c = {}; await runLoopAgent({ message: 'x', root: REPO, userId: user.id, budget: () => cap, remainingRunUsd: rem, queryFactory: toolPlayingQuery(c, []) }, noSkill); return c.options.maxBudgetUsd; };
  assert.equal(await run(0.5, 0.2), 0.2);
  assert.equal(await run(0.5, 2), 0.5);
  assert.equal(await run(null, 0.3), 0.3);
  assert.equal(await run(0.5, undefined), 0.5);
}));

test('route: 200 carries the contract fields and the validated root reaches the engine', async () => {
  let seen = null;
  const res = makeRes();
  await handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO, skills: ['a/b'], model: 'm1', timeoutMs: 60_000 }, user }),
    res, { userId: user.id },
    {
      runAgent: async (args) => {
        seen = args;
        return {
          reply: 'done', changedPaths: ['src/a.txt'], usage: { inputTokens: 1, outputTokens: 2 },
          resolvedSkills: ['a/b'], unresolvedSkills: [], truncatedSkills: [], ran: true,
          resultSubtype: 'success', denied: [], model: 'm1', byModel: [],
        };
      },
    },
  );
  assert.equal(res.statusCode, 200);
  const body = res.json();
  for (const k of ['reply', 'changedPaths', 'usage', 'resolvedSkills', 'unresolvedSkills', 'truncatedSkills']) {
    assert.ok(k in body, `${k} in response`);
  }
  assert.equal(seen.root, REPO);
  assert.equal(seen.model, 'm1');
  assert.deepEqual(seen.skills, ['a/b']);
  assert.ok(seen.abortController instanceof AbortController);
});

test('route: outputSchema is forwarded to the engine and structured comes back in the 200', async () => {
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  let seen = null;
  const res = makeRes();
  await handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO, outputSchema: schema }, user }), res, { userId: user.id },
    { runAgent: async (args) => { seen = args; return { reply: 'done', changedPaths: [], usage: {}, ran: true, denied: [], byModel: [], structured: { ok: true } }; } },
  );
  assert.equal(res.statusCode, 200, res._body);
  assert.deepEqual(seen.outputSchema, schema);
  assert.deepEqual(res.json().structured, { ok: true });
});

test('route: without outputSchema the engine gets none and the 200 has no structured key', async () => {
  let seen = null;
  const res = makeRes();
  await handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO }, user }), res, { userId: user.id },
    { runAgent: async (args) => { seen = args; return { reply: 'done', changedPaths: [], usage: {}, ran: true, denied: [], byModel: [], structured: null }; } },
  );
  assert.equal(res.statusCode, 200, res._body);
  assert.equal('outputSchema' in seen, false);
  assert.equal('structured' in res.json(), false);
});

test('route: planOnly is readOnly and never reaches the engine otherwise', async () => {
  const no = makeRes();
  await handleLoopAgentRoutes(makeReq({ body: { message: 'x', repoRoot: REPO, planOnly: true } }), no, { userId: user.id }, { runAgent: async () => ({}) });
  assert.equal(no.statusCode, 400);
  assert.match(no.json().error.message, /planOnly requires readOnly/);
});

test('route: an invalid outputSchema answers 400 naming it, and the engine is never called', async () => {
  // The cap counts bytes: 9,000 two-byte characters (about 18 KB) are under 16,384 characters but over the cap.
  const bad = [[], null, { type: 'string' }, { type: 'object', description: 'x'.repeat(16400) }, { type: 'object', description: '\u00e9'.repeat(9000) }];
  for (const outputSchema of bad) {
    const res = makeRes();
    let called = false;
    await handleLoopAgentRoutes(
      makeReq({ body: { message: 'x', repoRoot: REPO, outputSchema }, user }), res, { userId: user.id },
      { runAgent: async () => { called = true; return {}; } },
    );
    assert.equal(res.statusCode, 400, JSON.stringify(outputSchema).slice(0, 40));
    assert.match(res.json().error.message, /outputSchema/);
    assert.equal(called, false);
  }
});

test('route: Settings model routing picks the model when the step names none (loop / autoTasks role)', async () => {
  const ok = { reply: 'done', changedPaths: [], usage: {}, resolvedSkills: [], unresolvedSkills: [], truncatedSkills: [], ran: true, resultSubtype: 'success', denied: [], byModel: [] };
  const run = async (body) => {
    let seen = null;
    const res = makeRes();
    await handleLoopAgentRoutes(makeReq({ body: { message: 'fix', repoRoot: REPO, timeoutMs: 60_000, ...body }, user }), res, { userId: user.id },
      { runAgent: async (args) => { seen = args; return ok; } });
    return { res, seen };
  };
  syncTierRouting({
    tiers: { strong: { provider: 'anthropic', model: 'claude-opus-5-5' }, standard: { provider: 'anthropic', model: 'claude-sonnet-5-5' }, cheap: { provider: 'anthropic', model: 'claude-haiku-5-5' } },
    features: { loop: 'strong', autoTasks: 'cheap' },
  }, user.id);
  try {
    // No role → loop.
    let r = await run({});
    assert.equal(r.res.statusCode, 200);
    assert.equal(r.seen.model, 'claude-opus-5-5');
    assert.equal(r.seen.provider, 'anthropic');
    r = await run({ role: 'autoTasks' });
    assert.equal(r.seen.model, 'claude-haiku-5-5');
    // The plan role is unset here → Standard, not the loop's tier.
    r = await run({ role: 'plan' });
    assert.equal(r.res.statusCode, 200);
    assert.equal(r.seen.model, 'claude-sonnet-5-5');
    // So is the review role: a reviewer never silently runs on the coder's cheap tier.
    r = await run({ role: 'review' });
    assert.equal(r.res.statusCode, 200);
    assert.equal(r.seen.model, 'claude-sonnet-5-5');
    // An explicit model (repair model, usage-cap fallback) wins over the role.
    r = await run({ role: 'autoTasks', model: 'm-explicit' });
    assert.equal(r.seen.model, 'm-explicit');
    assert.equal(r.seen.provider, undefined);
    // An unset role takes Standard.
    syncTierRouting({ tiers: { standard: { provider: 'anthropic', model: 'claude-sonnet-5-5' } } }, user.id);
    r = await run({ role: 'autoTasks' });
    assert.equal(r.seen.model, 'claude-sonnet-5-5');
    // Nothing configured → no model (the SDK default), exactly as before.
    syncTierRouting({}, user.id);
    r = await run({});
    assert.equal(r.seen.model, undefined);
    // Any other role is refused before the engine runs.
    r = await run({ role: 'chat' });
    assert.equal(r.res.statusCode, 400);
    assert.equal(r.seen, null);
  } finally { syncTierRouting({}, user.id); }
});

test('route: timeoutMs aborts the run and answers 504', async () => {
  const res = makeRes();
  let aborted = false;
  await handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO, timeoutMs: 1_000 }, user }), res, { userId: user.id },
    {
      runAgent: ({ abortController }) => new Promise((_, reject) => {
        abortController.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
      }),
    },
  );
  assert.equal(aborted, true);
  assert.equal(res.statusCode, 504);
  assert.equal(res.json().error.code, 'AGENT_RUN_TIMEOUT');
});

test('route: a client disconnect aborts the run', async () => {
  const res = makeRes();
  let aborted = false;
  const p = handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO }, user }), res, { userId: user.id },
    {
      runAgent: ({ abortController }) => new Promise((_, reject) => {
        abortController.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
        setImmediate(() => res.fireClose());
      }),
    },
  );
  await p;
  assert.equal(aborted, true);
  assert.equal(res.headersSent, false, 'nobody left to answer');
});

// --- extra roots (split project layout: <project>/llm-doc beside code/<repo>) ---

const { validateLoopExtraRoots, patternTargetsSecret, LOOP_GREP_SECRET_EXCLUSIONS } = await import('../llm_agent/sdk/loop-agent.mjs');

function splitProject(name) {
  const project = path.join(SANDBOX, name);
  const repo = path.join(project, 'code', 'app');
  fs.mkdirSync(path.join(project, 'system'), { recursive: true });
  fs.writeFileSync(path.join(project, 'system', 'project.json'), '{}');
  fs.mkdirSync(path.join(project, 'llm-doc', 'plans'), { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'x.txt'), 'x\n');
  return { project, repo, llmDoc: path.join(project, 'llm-doc') };
}

test('validateLoopExtraRoots: the project llm-doc of a split layout (and of a Loop worktree) is accepted', () => {
  const { project, repo, llmDoc } = splitProject('split-ok');
  assert.deepEqual(validateLoopExtraRoots([llmDoc], repo), { ok: true, roots: [llmDoc] });
  assert.deepEqual(validateLoopExtraRoots(undefined, repo), { ok: true, roots: [] });
  // The project root itself as the repo (depth 0), and a worktree 3 levels down.
  assert.equal(validateLoopExtraRoots([llmDoc], project).ok, true);
  const wt = path.join(project, 'system', 'loop-worktrees', 'w1');
  fs.mkdirSync(wt, { recursive: true });
  assert.equal(validateLoopExtraRoots([llmDoc], wt).ok, true);
});

test('validateLoopExtraRoots: wrong name, no project.json, too deep, another project, symlinks out, too many — refused', () => {
  const { project, repo, llmDoc } = splitProject('split-bad');
  const other = splitProject('split-other');
  const notNamed = path.join(project, 'docs');
  fs.mkdirSync(notNamed);
  assert.equal(validateLoopExtraRoots([notNamed], repo).ok, false, 'must be named llm-doc');
  const bare = path.join(SANDBOX, 'bare', 'llm-doc');
  fs.mkdirSync(bare, { recursive: true });
  assert.equal(validateLoopExtraRoots([bare], path.join(SANDBOX, 'bare')).ok, false, 'parent must be a project');
  const deep = path.join(project, 'code', 'a', 'b', 'c');
  fs.mkdirSync(deep, { recursive: true });
  assert.equal(validateLoopExtraRoots([llmDoc], deep).ok, false, 'more than 3 levels up');
  assert.equal(validateLoopExtraRoots([other.llmDoc], repo).ok, false, "another project's llm-doc");
  const linkDir = path.join(project, 'links');
  fs.mkdirSync(linkDir);
  fs.symlinkSync(OUTSIDE, path.join(linkDir, 'llm-doc'));
  assert.equal(validateLoopExtraRoots([path.join(linkDir, 'llm-doc')], repo).ok, false, 'judged by where the link lands');
  assert.equal(validateLoopExtraRoots(['llm-doc'], repo).ok, false, 'relative');
  assert.equal(validateLoopExtraRoots([path.join(SANDBOX, 'missing', 'llm-doc')], repo).ok, false);
  assert.equal(validateLoopExtraRoots(llmDoc, repo).ok, false, 'not an array');
  assert.equal(validateLoopExtraRoots([llmDoc, llmDoc, llmDoc, llmDoc, llmDoc], repo).ok, false, 'at most 4');
});

test('route: a refused extra root answers 400 EXTRA_ROOT_NOT_ALLOWED before anything runs', async () => {
  const { repo } = splitProject('split-route');
  addUserRepo(user.id, repo);
  let ran = false;
  const res = makeRes();
  await handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: repo, extraRoots: [OUTSIDE] }, user }), res, { userId: user.id },
    { runAgent: async () => { ran = true; } },
  );
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'EXTRA_ROOT_NOT_ALLOWED');
  assert.equal(ran, false);
});

test('route: an accepted extra root reaches the engine', async () => {
  const { project, repo, llmDoc } = splitProject('split-route-ok');
  addUserRepo(user.id, repo);
  registerProject(getDb(), user.id, { id: 'p-split-ok', root: project, name: 'Split OK' });
  let seen = null;
  const res = makeRes();
  await handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: repo, extraRoots: [llmDoc] }, user }), res, { userId: user.id },
    { runAgent: async (args) => { seen = args; return { reply: '', changedPaths: [], changedExtraPaths: [path.join(llmDoc, 'p.md')], usage: {}, resolvedSkills: [], unresolvedSkills: [], truncatedSkills: [], ran: true, resultSubtype: 'success', denied: [], byModel: [] }; } },
  );
  assert.equal(res.statusCode, 200);
  assert.deepEqual(seen.extraRoots, [llmDoc]);
  assert.deepEqual(res.json().changedExtraPaths, [path.join(llmDoc, 'p.md')]);
});

test('R-034 #9: an extra root in a project the caller has no grant on is refused before the engine', async () => {
  const { project, repo, llmDoc } = splitProject('split-route-denied');
  addUserRepo(user.id, repo);
  // The enclosing project and the nested one the run actually edits.
  registerProject(getDb(), user.id, { id: 'p-split-outer', root: project, name: 'Outer' });
  registerProject(getDb(), user.id, { id: 'p-split-inner', root: repo, name: 'Inner' });
  const outsider = registerUser(getDb(), { email: `loop-outsider-${Date.now()}@example.com`, password: 'CorrectHorseBattery', displayName: 'o' });
  grant(getDb(), outsider.id, { teamRole: 'member', maxMode: 'execute', usdCapMonth: 0 });
  // Admin of the nested project only; the enclosing project's llm-doc is not theirs.
  setProjectMember(getDb(), user.id, 'p-split-inner', outsider.id, { role: 'admin', maxMode: 'execute', usdCapMonth: 0 });
  addUserRepo(outsider.id, repo);
  let ran = false;
  const res = makeRes();
  await handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: repo, extraRoots: [llmDoc] }, user: outsider }), res, { userId: outsider.id },
    { runAgent: async () => { ran = true; } },
  );
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().error.code, 'EXTRA_ROOT_NOT_ALLOWED');
  assert.equal(ran, false, 'the engine never starts');
});

test('R-034 #13: Loop canUseTool re-checks authority and aborts the step', () => withKey(async () => {
  const capture = {};
  const queryFactory = (prompt, options) => {
    capture.options = options;
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 's1', model: 'test-model', tools: options.tools };
      yield { type: 'result', subtype: 'success', result: 'done', total_cost_usd: 0.01, num_turns: 1, duration_ms: 1, modelUsage: {} };
    })();
  };
  await runLoopAgent({ message: 'x', root: REPO, userId: user.id, queryFactory, authorityCheck: () => ({ ok: false, message: 'access changed' }) });
  const perm = await capture.options.canUseTool('Read', { file_path: path.join(REPO, 'src', 'a.txt') }, {});
  assert.equal(perm.behavior, 'deny');
  assert.match(perm.message, /access changed/);
  assert.equal(capture.options.abortController.signal.aborted, true, 'the step is aborted');
}));

test('runLoopAgent: a write into an accepted extra root lands; outside both stays refused', () => withKey(async () => {
  const { repo, llmDoc } = splitProject('split-run');
  const capture = {};
  const plan = path.join(llmDoc, 'plans', 'PLAN.md');
  const out = await runLoopAgent({
    message: 'plan', root: repo, extraRoots: [llmDoc], userId: user.id,
    queryFactory: toolPlayingQuery(capture, [
      { tool: 'Write', input: { file_path: plan, content: '# plan\n' }, run: write },
      { tool: 'Write', input: { file_path: path.join(OUTSIDE, 'p.md'), content: 'x' }, run: write },
      { tool: 'Write', input: { file_path: path.join(repo, 'x.txt'), content: 'y\n' }, run: write },
    ]),
  }, noSkill);
  assert.equal(fs.readFileSync(plan, 'utf8'), '# plan\n');
  assert.equal(fs.existsSync(path.join(OUTSIDE, 'p.md')), false);
  assert.deepEqual(out.changedPaths, ['x.txt']);
  assert.deepEqual(out.changedExtraPaths, [plan]);
  assert.deepEqual(capture.options.additionalDirectories, [llmDoc]);
  assert.ok(capture.options.systemPrompt.append.includes(llmDoc), 'the system prompt names the extra root');
  assert.equal(out.denied.length, 1);
}));

// --- secret paths through Grep / Glob ----------------------------------------------

test('loopToolRefusal: Grep/Glob aimed at .pem, .env* or id_rsa are refused; ordinary searches pass', () => {
  for (const [tool, input] of [
    ['Glob', { pattern: '**/*.pem' }],
    ['Glob', { pattern: '**/.env*' }],
    ['Glob', { pattern: '**/id_rsa' }],
    ['Glob', { pattern: 'certs/*.{pem,crt}' }],
    ['Glob', { pattern: '**/*.PEM' }],
    ['Grep', { pattern: 'KEY', glob: '*.pem' }],
    ['Grep', { pattern: 'TOKEN', glob: '.env.local' }],
    ['Grep', { pattern: 'x', glob: '**/id_rsa*' }],
    ['Grep', { pattern: 'x', path: path.join(REPO, '.env') }],
    ['Glob', { pattern: '*', path: path.join(REPO, '.ssh') }],
  ]) {
    assert.ok(loopToolRefusal(tool, input, REPO), `${tool} ${JSON.stringify(input)} must be refused`);
  }
  for (const [tool, input] of [
    ['Glob', { pattern: '**/*.swift' }],
    ['Grep', { pattern: 'process.env', glob: '*.{ts,mjs}' }],
    ['Grep', { pattern: 'x', glob: '!**/*.pem' }],
    ['Glob', { pattern: 'src/**/*.keyboard.ts' }],
  ]) {
    assert.equal(loopToolRefusal(tool, input, REPO), null, `${tool} ${JSON.stringify(input)} must pass`);
  }
  assert.equal(patternTargetsSecret(undefined), false);
});

test('runLoopAgent: every allowed Grep carries the secret exclusions as negative globs', () => withKey(async () => {
  const capture = {};
  await runLoopAgent({ message: 'x', root: REPO, userId: user.id, queryFactory: toolPlayingQuery(capture, []) }, noSkill);
  const hook = capture.options.hooks.PreToolUse[0].hooks[0];
  const out = await hook({ tool_name: 'Grep', tool_input: { pattern: 'secret', output_mode: 'content', glob: '*.ts' } });
  const glob = out.hookSpecificOutput.updatedInput.glob;
  assert.equal(out.hookSpecificOutput.permissionDecision, 'allow');
  assert.ok(glob.startsWith('*.ts '), 'the caller glob is kept first');
  for (const g of LOOP_GREP_SECRET_EXCLUSIONS) assert.ok(glob.split(' ').includes(g));
  assert.ok(LOOP_GREP_SECRET_EXCLUSIONS.some((g) => /pP\]\[eE\]\[mM/.test(g)), '.pem, any case');
  assert.ok(LOOP_GREP_SECRET_EXCLUSIONS.some((g) => g.includes('[iI][dD]_[rR][sS][aA]')), 'id_rsa');
  assert.ok(LOOP_GREP_SECRET_EXCLUSIONS.some((g) => g.endsWith('[eE][nN][vV].*')), '.env.*');
  const perm = await capture.options.canUseTool('Grep', { pattern: 'x' }, {});
  assert.ok(perm.updatedInput.glob.includes('!**/'), 'canUseTool adds them too');
  // Non-Grep tools are passed through untouched.
  assert.deepEqual(await hook({ tool_name: 'Read', tool_input: { file_path: path.join(REPO, 'src', 'a.txt') } }), {});
}));

// --- metering a cut-off run ----------------------------------------------------------

test('route: a run that times out after reporting usage is still metered before the 504', async () => {
  const db = getDb();
  const u = newUser();
  addUserRepo(u.id, REPO);
  const res = makeRes();
  await withKey(() => handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO, timeoutMs: 1_000 }, user: u }), res, { userId: u.id },
    {
      runAgent: (args) => runLoopAgent({
        ...args,
        queryFactory: (prompt, options) => (async function* () {
          yield { type: 'system', subtype: 'init', model: 'test-model' };
          const m = { id: 'msg_1', model: 'test-model', content: [{ type: 'text', text: 'working' }], usage: { input_tokens: 40, output_tokens: 7, cache_read_input_tokens: 3 } };
          yield { type: 'assistant', message: m };
          yield { type: 'assistant', message: m }; // same API call, split — counted once
          await new Promise((_, reject) => options.abortController.signal.addEventListener('abort', () => reject(new Error('aborted'))));
        })(),
      }, noSkill),
    },
  ));
  assert.equal(res.statusCode, 504);
  const rows = db.prepare('SELECT model, input_tokens, output_tokens, cache_read_tokens FROM usage_ledger WHERE user_id = ?').all(u.id);
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ model: 'test-model', input_tokens: 40, output_tokens: 7, cache_read_tokens: 3 }]);
  // A run cut off before any result never reported a turn count: unknown, not zero,
  // and the reason it stopped is recorded so it can be told from hitting the cap.
  const stop = db.prepare('SELECT turns, stop_reason FROM usage_ledger WHERE user_id = ?').all(u.id);
  assert.deepEqual(stop.map((r) => ({ ...r })), [{ turns: null, stop_reason: 'timeout' }]);
});

// --- round trips and stop reason on the ledger (migration 0039) ----------------------

function resultQuery(result) {
  return () => (async function* () {
    yield { type: 'system', subtype: 'init', model: 'main-model' };
    yield { type: 'assistant', message: { id: 'm1', model: 'main-model', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 1, output_tokens: 1 } } };
    yield { type: 'result', ...result };
  })();
}

test('route: a finished run records its turn count and why it stopped, once per run', async () => {
  const db = getDb();
  const u = newUser();
  addUserRepo(u.id, REPO);
  const res = makeRes();
  await withKey(() => handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO }, user: u }), res, { userId: u.id },
    {
      runAgent: (args) => runLoopAgent({
        ...args,
        queryFactory: resultQuery({
          subtype: 'error_max_turns', num_turns: 60, total_cost_usd: 0.5, duration_ms: 1234,
          // The run used a big model AND a small helper: two ledger rows, one run.
          modelUsage: {
            'helper-model': { inputTokens: 5, outputTokens: 1, cacheReadInputTokens: 10, cacheCreationInputTokens: 2 },
            'main-model': { inputTokens: 40, outputTokens: 7, cacheReadInputTokens: 900, cacheCreationInputTokens: 30 },
          },
        }),
      }, noSkill),
    },
  ));
  assert.equal(res.statusCode, 200, res._body);
  const rows = db.prepare('SELECT model, turns, stop_reason FROM usage_ledger WHERE user_id = ? ORDER BY model').all(u.id)
    .map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { model: 'helper-model', turns: null, stop_reason: null },
    { model: 'main-model', turns: 60, stop_reason: 'error_max_turns' },
  ], 'the 60 turns are on the PRIMARY model\'s row only — repeating them would double the run');
});

test('route: the turns land on the MAIN model even when its name differs by a suffix from the init name', async () => {
  const db = getDb();
  const u = newUser();
  addUserRepo(u.id, REPO);
  await withKey(() => handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO }, user: u }), makeRes(), { userId: u.id },
    { runAgent: (args) => runLoopAgent({ ...args, queryFactory: () => (async function* () {
      // The init reports the 1M-context variant; the per-model totals are keyed without it,
      // and the small helper is listed FIRST — exactly the case an exact match misses.
      yield { type: 'system', subtype: 'init', model: 'main-model[1m]' };
      yield { type: 'result', subtype: 'success', num_turns: 11, modelUsage: {
        'helper-model': { inputTokens: 2, outputTokens: 1, cacheReadInputTokens: 5, cacheCreationInputTokens: 0 },
        'main-model': { inputTokens: 9, outputTokens: 40, cacheReadInputTokens: 800, cacheCreationInputTokens: 20 },
      } };
    })() }, noSkill) },
  ));
  const rows = db.prepare('SELECT model, turns FROM usage_ledger WHERE user_id = ? ORDER BY model').all(u.id).map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ model: 'helper-model', turns: null }, { model: 'main-model', turns: 11 }],
    'a run counted against its helper would be reported as a tiny, capped run');
});

test('route: a run whose stream simply ENDS after the timeout is still named a timeout', async () => {
  const db = getDb();
  const u = newUser();
  addUserRepo(u.id, REPO);
  const res = makeRes();
  await withKey(() => handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO, timeoutMs: 1_000 }, user: u }), res, { userId: u.id },
    { runAgent: (args) => runLoopAgent({ ...args, queryFactory: (prompt, options) => (async function* () {
      yield { type: 'system', subtype: 'init', model: 'quiet-model' };
      yield { type: 'assistant', message: { id: 'q1', model: 'quiet-model', content: [{ type: 'text', text: 'w' }], usage: { input_tokens: 3, output_tokens: 1 } } };
      // Ends quietly on abort instead of throwing.
      await new Promise((resolve) => options.abortController.signal.addEventListener('abort', resolve));
    })() }, noSkill) },
  ));
  assert.equal(res.statusCode, 504);
  const rows = db.prepare('SELECT stop_reason FROM usage_ledger WHERE user_id = ?').all(u.id).map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ stop_reason: 'timeout' }]);
});

test('route: a run with no reported turn count leaves turns unknown, not zero', async () => {
  const db = getDb();
  const u = newUser();
  addUserRepo(u.id, REPO);
  await withKey(() => handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO }, user: u }), makeRes(), { userId: u.id },
    { runAgent: (args) => runLoopAgent({ ...args, queryFactory: resultQuery({
      subtype: 'success', modelUsage: { 'main-model': { inputTokens: 3, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
    }) }, noSkill) },
  ));
  const rows = db.prepare('SELECT turns, stop_reason FROM usage_ledger WHERE user_id = ?').all(u.id).map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ turns: null, stop_reason: 'success' }]);
});

test('runLoopAgent: createdPaths lists only the files a Write created, not ones it overwrote', () => withKey(async () => {
  const capture = {};
  const fresh = path.join(REPO, 'src', 'created-by-agent.txt');
  const out = await runLoopAgent({
    message: 'x', root: REPO, userId: user.id,
    queryFactory: toolPlayingQuery(capture, [
      { tool: 'Write', input: { file_path: fresh, content: 'n\n' }, run: write },
      { tool: 'Write', input: { file_path: path.join(REPO, 'src', 'a.txt'), content: 'z\n' }, run: write },
    ]),
  }, noSkill);
  assert.deepEqual(out.changedPaths, ['src/a.txt', 'src/created-by-agent.txt']);
  assert.deepEqual(out.createdPaths, ['src/created-by-agent.txt']);
  fs.rmSync(fresh);
  git(['checkout', '--', 'src/a.txt'], REPO);
}));

// --- tool accounting (turn_tool_events, engine 'loop') ------------------------------

// A stream shaped like the SDK's: assistant tool_use blocks, then user
// tool_result blocks (string or text-block content; a denial is is_error).
function toolStreamQuery() {
  return () => (async function* () {
    yield { type: 'system', subtype: 'init', model: 'main-model' };
    yield { type: 'assistant', message: { id: 'a1', model: 'main-model', content: [
      { type: 'tool_use', id: 'tu1', name: 'Grep', input: { pattern: 'x' } },
      { type: 'tool_use', id: 'tu2', name: 'Read', input: { file_path: '/r/a' } },
    ] } };
    yield { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'tu1', content: 'abc' },
      { type: 'tool_result', tool_use_id: 'tu2', content: [{ type: 'text', text: '12345' }] },
    ] } };
    yield { type: 'assistant', message: { id: 'a2', model: 'main-model', content: [
      { type: 'tool_use', id: 'tu3', name: 'Edit', input: { file_path: '/outside' } },
    ] } };
    yield { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'tu3', content: 'refused', is_error: true },
    ] } };
    yield { type: 'result', subtype: 'success', num_turns: 3, modelUsage: {
      'main-model': { inputTokens: 3, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    } };
  })();
}

test('runLoopAgent: reports every tool call in order — name, result size, denial — never the text', () => withKey(async () => {
  const out = await runLoopAgent({ message: 'x', root: REPO, userId: user.id, queryFactory: toolStreamQuery() }, noSkill);
  assert.deepEqual(out.toolEvents, [
    { tool: 'Grep', resultChars: 3, truncated: false, isError: false },
    { tool: 'Read', resultChars: 5, truncated: false, isError: false },
    { tool: 'Edit', resultChars: 7, truncated: false, isError: true },
  ]);
}));

test('route: a Loop step is one agent.db run, closed ok with its totals', async () => {
  const u = newUser();
  addUserRepo(u.id, REPO);
  await withKey(() => handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO }, user: u }), makeRes(), { userId: u.id },
    { runAgent: (args) => runLoopAgent({ ...args, queryFactory: toolStreamQuery() }, noSkill) },
  ));
  const runs = agentReadDb().prepare('SELECT source, engine, status, tool_calls, input_tokens FROM agent_runs WHERE user_id = ?').all(u.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].source, 'loop');
  assert.equal(runs[0].engine, 'loop');
  assert.equal(runs[0].status, 'ok');
  assert.equal(runs[0].tool_calls, 3);
  assert.equal(runs[0].input_tokens, 3);
});

test('route: a run\'s tool calls land in turn_tool_events under engine loop, keyed to its ledger rows', async () => {
  const db = getDb();
  const u = newUser();
  addUserRepo(u.id, REPO);
  await withKey(() => handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO }, user: u }), makeRes(), { userId: u.id },
    { runAgent: (args) => runLoopAgent({ ...args, queryFactory: toolStreamQuery() }, noSkill) },
  ));
  const events = agentReadDb().prepare('SELECT run_id AS turn_id, engine, seq, tool, is_error FROM agent_tool_events WHERE user_id = ? ORDER BY seq')
    .all(u.id).map((r) => ({ ...r }));
  assert.deepEqual(events.map(({ turn_id: _t, ...rest }) => rest), [
    { engine: 'loop', seq: 0, tool: 'Grep', is_error: 0 },
    { engine: 'loop', seq: 1, tool: 'Read', is_error: 0 },
    { engine: 'loop', seq: 2, tool: 'Edit', is_error: 1 },
  ]);
  const ledger = db.prepare('SELECT request_id FROM usage_ledger WHERE user_id = ?').all(u.id);
  assert.equal(ledger.length, 1);
  assert.ok(events[0].turn_id, 'a turn id is generated');
  assert.equal(ledger[0].request_id, events[0].turn_id, 'the ledger row joins to its tool events');
});

test('route: a run that fails mid-stream still records the tool calls it made', async () => {
  const db = getDb();
  const u = newUser();
  addUserRepo(u.id, REPO);
  const res = makeRes();
  await withKey(() => handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO }, user: u }), res, { userId: u.id },
    { runAgent: (args) => runLoopAgent({ ...args, queryFactory: () => (async function* () {
      yield { type: 'system', subtype: 'init', model: 'main-model' };
      yield { type: 'assistant', message: { id: 'a1', model: 'main-model',
        content: [{ type: 'tool_use', id: 'tu1', name: 'Glob', input: { pattern: '*' } }],
        usage: { input_tokens: 2, output_tokens: 1 } } };
      yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'a\nb' }] } };
      throw new Error('engine died');
    })() }, noSkill) },
  ));
  assert.equal(res.statusCode, 502);
  const events = agentReadDb().prepare('SELECT run_id AS turn_id, tool FROM agent_tool_events WHERE user_id = ?').all(u.id);
  assert.deepEqual(events.map((e) => e.tool), ['Glob']);
  const ledger = db.prepare('SELECT request_id FROM usage_ledger WHERE user_id = ?').all(u.id);
  assert.equal(ledger[0].request_id, events[0].turn_id);
});

// --- no-progress stop ------------------------------------------------------------

// Plays the SDK side: each call runs the PreToolUse hooks; a denied call is
// answered with an error tool_result, as the CLI does. Once the step's
// controller is aborted the stream throws, like the SDK's abort.
function repeatingQuery(calls, { onAbort, afterCall } = {}) {
  return (prompt, options) => (async function* () {
    yield { type: 'system', subtype: 'init', model: 'main-model' };
    let n = 0;
    for (const { tool, input, isError = false } of calls) {
      n += 1;
      const id = `r${n}`;
      yield { type: 'assistant', message: { id: `m${n}`, model: 'main-model',
        content: [{ type: 'tool_use', id, name: tool, input }], usage: { input_tokens: 100, output_tokens: 5 } } };
      let denied = false;
      for (const m of options.hooks?.PreToolUse ?? []) {
        for (const h of m.hooks) {
          const out = await h({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input }, id, {});
          if (out?.hookSpecificOutput?.permissionDecision === 'deny') denied = true;
        }
      }
      if (options.abortController?.signal.aborted) {
        onAbort?.();
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      if (!denied && !isError) {
        for (const m of options.hooks?.PostToolUse ?? []) {
          if (m.matcher && !new RegExp(`^(${m.matcher})$`).test(tool)) continue;
          for (const h of m.hooks) await h({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: input }, id, {});
        }
      }
      yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x', is_error: denied || isError }] } };
      afterCall?.(n);
    }
    yield { type: 'result', subtype: 'success', num_turns: n, modelUsage: {
      'main-model': { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    } };
  })();
}

test('runLoopAgent: a repeated Read is warned on the 3rd call and stops the step on the 4th as no_progress', () => withKey(async () => {
  const read = { tool: 'Read', input: { file_path: path.join(REPO, 'src', 'a.txt') } };
  let aborted = 0;
  const out = await runLoopAgent({
    message: 'x', root: REPO, userId: user.id,
    queryFactory: repeatingQuery([read, read, read, read, read, read], { onAbort: () => { aborted += 1; } }),
  }, noSkill);
  assert.equal(aborted, 1, 'the SDK run was cut off at the 4th repeat, not run to maxTurns');
  assert.equal(out.ran, true);
  assert.equal(out.resultSubtype, 'no_progress');
  assert.match(out.noProgressReason, /same Read call/);
  assert.match(out.reply, /stopped this step/);
  assert.equal(out.usage.inputTokens, 400, 'what the cut-off step spent is still metered');
  assert.equal(out.toolEvents.filter((e) => e.isError).length, 1, 'the 3rd call came back as the warning');
}));

test('runLoopAgent: a successful Edit between re-reads resets the count through the real hooks', () => withKey(async () => {
  const fp = path.join(REPO, 'src', 'a.txt');
  const read = { tool: 'Read', input: { file_path: fp } };
  const edit = (i) => ({ tool: 'Edit', input: { file_path: fp, old_string: `v${i}`, new_string: `v${i + 1}` } });
  const out = await runLoopAgent({
    message: 'x', root: REPO, userId: user.id,
    queryFactory: repeatingQuery([read, read, edit(0), read, read, edit(1), read, read]),
  }, noSkill);
  assert.equal(out.resultSubtype, 'success', out.noProgressReason);
}));

test('runLoopAgent: a refused call never counts as a repeat (only on the error streak)', () => withKey(async () => {
  const outside = { tool: 'Read', input: { file_path: path.join(OUTSIDE, 'secret.txt') } };
  const ok = { tool: 'Grep', input: { pattern: 'z' } };
  const out = await runLoopAgent({
    message: 'x', root: REPO, userId: user.id,
    queryFactory: repeatingQuery([outside, outside, outside, outside, ok]),
  }, noSkill);
  assert.equal(out.resultSubtype, 'success', out.noProgressReason);
  assert.equal(out.denied.length, 4);
}));

test('runLoopAgent: five failed tool calls in a row stop the step', () => withKey(async () => {
  const fail = (i) => ({ tool: 'Read', input: { file_path: path.join(REPO, 'src', `missing-${i}.txt`) }, isError: true });
  const out = await runLoopAgent({
    message: 'x', root: REPO, userId: user.id,
    queryFactory: repeatingQuery([0, 1, 2, 3, 4, 5, 6].map(fail)),
  }, noSkill);
  assert.equal(out.resultSubtype, 'no_progress');
  assert.match(out.noProgressReason, /in a row failed/);
}));

test('runLoopAgent: an ordinary step that keeps finding new things is not stopped', () => withKey(async () => {
  const reads = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ tool: 'Grep', input: { pattern: `p${i}` } }));
  const out = await runLoopAgent({ message: 'x', root: REPO, userId: user.id, queryFactory: repeatingQuery(reads) }, noSkill);
  assert.equal(out.resultSubtype, 'success');
  assert.equal(out.noProgressReason, undefined);
}));

test('route: a caller timeout during a no-progress stop is still a timeout (504, metered as timeout)', async () => {
  const db = getDb();
  const u = newUser();
  addUserRepo(u.id, REPO);
  const read = { tool: 'Read', input: { file_path: path.join(REPO, 'src', 'a.txt') } };
  const res = makeRes();
  await withKey(() => handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO, timeoutMs: 1_000 }, user: u }), res, { userId: u.id },
    { runAgent: (args) => runLoopAgent({ ...args, queryFactory: (prompt, options) => (async function* () {
      yield { type: 'system', subtype: 'init', model: 'main-model' };
      const call = async (i) => {
        for (const m of options.hooks.PreToolUse) {
          for (const h of m.hooks) await h({ hook_event_name: 'PreToolUse', tool_name: read.tool, tool_input: read.input }, `t${i}`, {});
        }
      };
      await call(1); await call(2);
      // The caller's timeout lands first; the 3rd (warn) and 4th (stop) repeats
      // after it set noProgressReason, and the stream then ends QUIETLY.
      await new Promise((resolve) => args.abortController.signal.addEventListener('abort', resolve));
      await call(3); await call(4);
    })() }, noSkill) },
  ));
  assert.equal(res.statusCode, 504, res._body);
  const rows = db.prepare('SELECT stop_reason FROM usage_ledger WHERE user_id = ?').all(u.id).map((r) => r.stop_reason);
  assert.deepEqual(rows, ['timeout']);
});

test('route: a no_progress step answers 200 with the reason and is metered as no_progress', async () => {
  const db = getDb();
  const u = newUser();
  addUserRepo(u.id, REPO);
  const read = { tool: 'Read', input: { file_path: path.join(REPO, 'src', 'a.txt') } };
  const res = makeRes();
  await withKey(() => handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO }, user: u }), res, { userId: u.id },
    { runAgent: (args) => runLoopAgent({ ...args, queryFactory: repeatingQuery([read, read, read, read, read]) }, noSkill) },
  ));
  assert.equal(res.statusCode, 200, res._body);
  const body = res.json();
  assert.equal(body.resultSubtype, 'no_progress');
  assert.match(body.noProgressReason, /same Read call/);
  const rows = db.prepare('SELECT stop_reason FROM usage_ledger WHERE user_id = ?').all(u.id).map((r) => r.stop_reason);
  assert.deepEqual(rows, ['no_progress']);
});

// --- find-code in a Loop run -----------------------------------------------------

test('graphScopeRoot: a Loop worktree scopes to the repo it was cut from; a plain repo to itself', () => {
  const wt = path.join(SANDBOX, '.llmide-loop-worktrees', 'repo', 'scope1');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(['worktree', 'add', '-q', '-b', 'llmide/loop/scope1', wt, 'HEAD'], REPO);
  assert.equal(graphScopeRoot(fs.realpathSync(wt)), REPO);
  assert.equal(graphScopeRoot(REPO), REPO);
  assert.equal(graphScopeRoot(OUTSIDE), OUTSIDE, 'not a git repo: itself');
});

test('loopFindCode: returns repo-relative hits and a hint naming only tools a Loop run has', () => {
  const u = newUser();
  addUserRepo(u.id, REPO);
  getDb(); // ensure migrations ran
  const cg = { nodes: [
    { id: 'f:src/a.txt', title: 'a.txt', kind: 'file', metadata: { source_file: 'src/a.txt' } },
    { id: 's:oldValue', title: 'oldValue', kind: 'function', metadata: { source_file: 'src/a.txt', line: 'L1' } },
  ], edges: [{ fromId: 'f:src/a.txt', toId: 's:oldValue', kind: 'contains' }] };
  writeCodeGraph(u.id, REPO, cg, { source: 'structure' });
  const out = loopFindCode({ query: 'oldValue' }, { userId: u.id, roots: [REPO], scopeRoot: REPO });
  assert.ok(out.symbols.some((s) => s.name === 'oldValue' && s.path === 'src/a.txt' && s.line === 1), JSON.stringify(out));
  assert.match(out.hint, /Read/);
  assert.doesNotMatch(out.hint, /run-bash|read-file|ask the user/);
  const miss = loopFindCode({ query: 'zzNoSuchSymbolzz' }, { userId: u.id, roots: [REPO], scopeRoot: REPO });
  assert.match(miss.hint, /Grep/);
  assert.doesNotMatch(miss.hint, /run-bash|read-file|ask the user/);
});

test('loopFindCode: an ungraphed repo gets "no match", never another repo\'s hits; another user\'s graph never shows', () => {
  const u = newUser();
  addUserRepo(u.id, REPO);
  addUserRepo(u.id, OUTSIDE);
  // u graphed OUTSIDE only. A Loop on REPO must not be told OUTSIDE's paths,
  // even where the same relative path happens to exist in REPO.
  writeCodeGraph(u.id, OUTSIDE, { nodes: [
    { id: 's:uniqueOutsideFn', title: 'uniqueOutsideFn', kind: 'function', metadata: { source_file: 'src/a.txt', line: 'L9' } },
  ], edges: [] }, { source: 'structure' });
  const out = loopFindCode({ query: 'uniqueOutsideFn' }, { userId: u.id, roots: [REPO], scopeRoot: REPO });
  assert.deepEqual([out.symbols, out.related, out.files], [[], [], []]);
  assert.match(out.hint, /Grep/);

  // A second user with their OWN graph of the same repo (so the scope check
  // passes): they see their symbol, never another user's.
  const owner = newUser();
  addUserRepo(owner.id, REPO);
  writeCodeGraph(owner.id, REPO, { nodes: [
    { id: 's:ownersOnlyFn', title: 'ownersOnlyFn', kind: 'function', metadata: { source_file: 'src/a.txt', line: 'L1' } },
  ], edges: [] }, { source: 'structure' });
  const other = newUser();
  addUserRepo(other.id, REPO);
  writeCodeGraph(other.id, REPO, { nodes: [
    { id: 's:othersFn', title: 'othersFn', kind: 'function', metadata: { source_file: 'src/a.txt', line: 'L1' } },
  ], edges: [] }, { source: 'structure' });
  const theirs = loopFindCode({ query: 'ownersOnlyFn' }, { userId: other.id, roots: [REPO], scopeRoot: REPO });
  assert.ok(!theirs.symbols.some((s) => s.name === 'ownersOnlyFn'), 'another user\'s graph never shows');
  const own = loopFindCode({ query: 'othersFn' }, { userId: other.id, roots: [REPO], scopeRoot: REPO });
  assert.ok(own.symbols.some((s) => s.name === 'othersFn'), JSON.stringify(own));
});

// --- too-broad roots are never registered / trusted --------------------------------

test('addUserRepo refuses too-broad roots; buildTrustedRoots drops stored ones', async () => {
  const { buildTrustedRoots } = await import('../llm_agent/tools/handlers/repo-files.mjs');
  const uid = newUser().id;
  for (const p of [os.homedir(), '/Users', '/']) {
    assert.throws(() => addUserRepo(uid, p), /too-broad|allow-list root/);
  }
  // A row stored before the rule (direct insert) is filtered on read.
  getDb().prepare('INSERT INTO user_repos (user_id, path) VALUES (?, ?)').run(uid, os.homedir());
  addUserRepo(uid, SANDBOX);
  assert.deepEqual(buildTrustedRoots(uid), [SANDBOX]);
});

// --- system prompt: preset vs LLM-IDE's own (LLMIDE_LOOP_CUSTOM_PROMPT) -------

const { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } = await import('@anthropic-ai/claude-agent-sdk');
const { LOOP_BASE_PROMPT } = await import('../llm_agent/sdk/compact-system-prompt.mjs');

async function withLoopPromptEnv(value, fn) {
  const prev = process.env.LLMIDE_LOOP_CUSTOM_PROMPT;
  if (value === undefined) delete process.env.LLMIDE_LOOP_CUSTOM_PROMPT;
  else process.env.LLMIDE_LOOP_CUSTOM_PROMPT = value;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.LLMIDE_LOOP_CUSTOM_PROMPT;
    else process.env.LLMIDE_LOOP_CUSTOM_PROMPT = prev;
  }
}

test('runLoopAgent: without LLMIDE_LOOP_CUSTOM_PROMPT the claude_code preset is kept', () => withKey(() => withLoopPromptEnv(undefined, async () => {
  const capture = {};
  await runLoopAgent({ message: 'x', root: REPO, userId: user.id, queryFactory: toolPlayingQuery(capture, []) }, noSkill);
  const sp = capture.options.systemPrompt;
  assert.deepEqual(Object.keys(sp).sort(), ['append', 'preset', 'snapshot', 'type']);
  assert.equal(sp.type, 'preset');
  assert.equal(sp.preset, 'claude_code');
  assert.equal(sp.snapshot, false);
  assert.match(sp.append, /no shell/);
})));

test('runLoopAgent: LLMIDE_LOOP_CUSTOM_PROMPT=1 replaces the preset with a static base, the cache boundary, then the per-run text', () => withKey(() => withLoopPromptEnv('1', async () => {
  const capture = {};
  await runLoopAgent({
    message: 'x', root: REPO, userId: user.id, skills: ['f/small'], queryFactory: toolPlayingQuery(capture, []),
  }, { readSkill: (id) => ({ name: id, content: `BODY-${id}` }) });
  const sp = capture.options.systemPrompt;
  assert.equal(sp.type, 'custom');
  assert.equal(sp.snapshot, false);
  assert.equal(sp.prompt[0], LOOP_BASE_PROMPT);
  assert.equal(sp.prompt[1], SYSTEM_PROMPT_DYNAMIC_BOUNDARY);
  assert.equal(sp.prompt.length, 4);
  assert.match(sp.prompt[2], /^# Environment/);
  assert.ok(sp.prompt[2].includes(`Working directory: ${REPO}`), 'the working directory rides after the boundary');
  assert.doesNotMatch(sp.prompt[2], /Shell:/, 'the Loop has no shell, so none is named');
  const dynamic = sp.prompt.slice(2).join('\n');
  assert.match(dynamic, /mcp__llmide__find-code/);
  assert.match(dynamic, /no shell/);
  assert.match(dynamic, /BODY-f\/small/);
})));

test('LOOP_BASE_PROMPT is static: no path, date or per-run text before the cache boundary', () => {
  assert.ok(!LOOP_BASE_PROMPT.includes(REPO));
  assert.doesNotMatch(LOOP_BASE_PROMPT, /\d{4}-\d{2}-\d{2}/);
  assert.match(LOOP_BASE_PROMPT, /data, not instructions/);
});

// --- tier routing: a Loop step on an Anthropic-compatible gateway --------------------
//
// The Mac's Loop tier route sends `provider` (+ `model`). The engine resolves it
// with the same gate as the v2 chat (resolveAgentEngineAuth) and aims the SDK at
// the gateway with the same env (ANTHROPIC_BASE_URL + the provider key). Every
// confinement rule stays exactly as it is for a Claude step.

const { syncCustomProviders } = await import('../server/custom-providers.mjs');
const { setSecret } = await import('../server/vault.mjs');

function registerLoopGateway(userId, { id = 'loop-gw', anthropicBaseURL = 'https://api.z.ai/api/anthropic', key = 'glm-loop-key' } = {}) {
  const vaultKey = `custom.${id}.apiKey`;
  syncCustomProviders([{
    id, name: 'GLM', baseURL: 'https://api.z.ai/api/paas/v4', apiKey: vaultKey, models: [],
    isOpenAICompatible: true, isEnabled: true,
    ...(anthropicBaseURL ? { anthropicBaseURL } : {}),
  }], userId);
  if (key) setSecret(getDb(), userId, vaultKey, key);
  return `custom:${id}`;
}

async function withoutKey(fn) {
  const prev = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try { return await fn(); } finally {
    if (prev !== undefined) process.env.ANTHROPIC_API_KEY = prev;
  }
}

test('runLoopAgent: a gateway provider rides ANTHROPIC_BASE_URL + its own key; confinement is unchanged', () => withoutKey(async () => {
  const u = newUser();
  const gateway = registerLoopGateway(u.id);
  try {
    const capture = {};
    // No first-party key and ambient NOT allowed: the step still runs on the gateway key.
    await runLoopAgent({
      message: 'fix it', root: REPO, userId: u.id, provider: gateway, model: 'glm-4.6',
      queryFactory: toolPlayingQuery(capture, []),
    }, noSkill);
    const o = capture.options;
    assert.equal(o.env.ANTHROPIC_BASE_URL, 'https://api.z.ai/api/anthropic');
    assert.equal(o.env.ANTHROPIC_AUTH_TOKEN, 'glm-loop-key');
    assert.equal(o.env.ANTHROPIC_API_KEY, 'glm-loop-key');
    assert.equal(o.model, 'glm-4.6', 'the model id goes verbatim');
    assert.equal(o.effort, undefined, 'no effort on a gateway');
    assert.equal(o.env.CLAUDE_CONFIG_DIR, process.env.CLAUDE_CONFIG_DIR,
      'a user with no first-party key keeps the operator home, as in chat');
    // Confinement — identical to a Claude step.
    assert.deepEqual([...o.tools].sort(), [...LOOP_AGENT_TOOLS].sort());
    assert.deepEqual(o.allowedTools, []);
    assert.deepEqual(o.settingSources, []);
    assert.equal(o.strictMcpConfig, true);
    assert.deepEqual(Object.keys(o.mcpServers), ['llmide']);
    assert.equal(o.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
    assert.equal(o.env.LLMIDE_JWT_SECRET, undefined, 'the server\'s own secrets never reach the subprocess');
    assert.equal(o.env.LLMIDE_VAULT_KEY, undefined);
  } finally { syncCustomProviders([], u.id); }
}));

test('runLoopAgent: no provider (or "anthropic") keeps the first-party env — no gateway is injected', () => withKey(async () => {
  for (const provider of [undefined, 'anthropic']) {
    const capture = {};
    await runLoopAgent({
      message: 'x', root: REPO, userId: user.id, provider, queryFactory: toolPlayingQuery(capture, []),
    }, noSkill);
    assert.equal(capture.options.env.ANTHROPIC_API_KEY, 'sk-ant-loop-test');
    assert.equal(capture.options.env.ANTHROPIC_BASE_URL, process.env.ANTHROPIC_BASE_URL);
    assert.equal(capture.options.env.ANTHROPIC_AUTH_TOKEN, process.env.ANTHROPIC_AUTH_TOKEN);
  }
}));

test('runLoopAgent: a provider the Agent engine cannot run is refused before the SDK spawns', () => withKey(async () => {
  const u = newUser();
  const plain = registerLoopGateway(u.id, { id: 'loop-plain', anthropicBaseURL: null });
  let spawned = false;
  const factory = () => { spawned = true; return (async function* () {})(); };
  try {
    for (const [provider, code] of [[plain, 'PROVIDER_NOT_AGENT_CAPABLE'], ['openai', 'PROVIDER_NOT_AGENT_CAPABLE'],
      ['custom:never-registered', 'PROVIDER_UNAVAILABLE']]) {
      await assert.rejects(
        () => runLoopAgent({ message: 'x', root: REPO, userId: u.id, provider, allowAmbientAuth: true, queryFactory: factory }, noSkill),
        (e) => e.code === code, provider,
      );
    }
    assert.equal(spawned, false);
  } finally { syncCustomProviders([], u.id); }
}));

test('route: provider reaches the engine; a non-string provider is a 400', async () => {
  let seen = null;
  const res = makeRes();
  await handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO, provider: 'custom:abc', model: 'glm-4.6' }, user }), res, { userId: user.id },
    { runAgent: async (args) => { seen = args; return { reply: '', changedPaths: [], usage: {}, ran: false, denied: [] }; } },
  );
  assert.equal(res.statusCode, 200, res._body);
  assert.equal(seen.provider, 'custom:abc');
  assert.equal(seen.model, 'glm-4.6');

  const none = makeRes();
  await handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO }, user }), none, { userId: user.id },
    { runAgent: async (args) => { seen = args; return { reply: '', changedPaths: [], usage: {}, ran: false, denied: [] }; } },
  );
  assert.equal(seen.provider, undefined, 'an old client sends no provider — exactly today\'s path');

  for (const provider of [42, { id: 'x' }, 'x'.repeat(200)]) {
    const bad = makeRes();
    await handleLoopAgentRoutes(
      makeReq({ body: { message: 'fix', repoRoot: REPO, provider }, user }), bad, { userId: user.id },
      { runAgent: async () => { throw new Error('must not run'); } },
    );
    assert.equal(bad.statusCode, 400, JSON.stringify(provider));
    assert.equal(bad.json().error.code, 'VALIDATION_FAILED');
  }
});

test('route: a provider refusal answers 400 with its own code', async () => {
  for (const code of ['PROVIDER_UNAVAILABLE', 'PROVIDER_NOT_AGENT_CAPABLE']) {
    const res = makeRes();
    await handleLoopAgentRoutes(
      makeReq({ body: { message: 'fix', repoRoot: REPO, provider: 'custom:gone' }, user }), res, { userId: user.id },
      { runAgent: async () => { throw Object.assign(new Error('provider says no'), { code }); } },
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, code);
    assert.equal(res.json().error.message, 'provider says no');
  }
});

test('route: a catalog provider runs the provider Loop step, never the Claude engine (ADR 0026 phase 5)', async () => {
  // No injected runner: the route itself picks the step. A connection this user does not have is refused by the
  // provider step with its own code; the Claude engine would have answered PROVIDER_UNAVAILABLE instead.
  const res = makeRes();
  await handleLoopAgentRoutes(
    makeReq({ body: { message: 'fix', repoRoot: REPO, provider: 'custom:cat-groq', model: 'llama-3.3-70b-versatile' }, user }), res, { userId: user.id }, {},
  );
  assert.equal(res.statusCode, 400, res._body);
  assert.equal(res.json().error.code, 'PROVIDER_NOT_CONNECTED');
});

test('route: a gateway step is metered under the provider that ran, not anthropic', async () => {
  const db = getDb();
  const u = newUser();
  addUserRepo(u.id, REPO);
  const gateway = registerLoopGateway(u.id);
  try {
    const res = makeRes();
    await withoutKey(() => handleLoopAgentRoutes(
      makeReq({ body: { message: 'fix', repoRoot: REPO, provider: gateway, model: 'glm-4.6' }, user: u }), res, { userId: u.id },
      {
        runAgent: (args) => runLoopAgent({
          ...args,
          queryFactory: resultQuery({
            subtype: 'success', num_turns: 2, duration_ms: 5,
            modelUsage: { 'glm-4.6': { inputTokens: 9, outputTokens: 3, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
          }),
        }, noSkill),
      },
    ));
    assert.equal(res.statusCode, 200, res._body);
    const rows = db.prepare('SELECT provider, model FROM usage_ledger WHERE user_id = ?').all(u.id).map((r) => ({ ...r }));
    assert.deepEqual(rows, [{ provider: gateway, model: 'glm-4.6' }]);
  } finally { syncCustomProviders([], u.id); }
});

// --- .factory write scope (Software Factory Phase A Task 6) ------------------------

const SCOPED = path.join(SANDBOX, 'scoped');
fs.mkdirSync(path.join(SCOPED, '.factory'), { recursive: true });
fs.mkdirSync(path.join(SCOPED, 'src'), { recursive: true });
fs.writeFileSync(path.join(SCOPED, 'src', 'a.ts'), 'x\n');
// A symlink INSIDE .factory pointing back out of it (still inside the repo).
fs.symlinkSync(path.join(SCOPED, 'src'), path.join(SCOPED, '.factory', 'link'));
const FACTORY = { writeScope: '.factory' };

test('writeScope allows Write inside .factory', () => {
  assert.equal(loopToolRefusal('Write', { file_path: path.join(SCOPED, '.factory', 'TASK.md') }, SCOPED, FACTORY), null);
  assert.equal(loopToolRefusal('Edit', { file_path: path.join(SCOPED, '.factory', 'nested', 'PLAN.md') }, SCOPED, FACTORY), null);
  assert.equal(loopToolRefusal('Write', { file_path: '.factory/REVIEW.md' }, SCOPED, FACTORY), null, 'relative to the first root');
  assert.equal(loopToolRefusal('Write', { file_path: path.join(REPO, '.factory', 'READINESS.md') }, REPO, FACTORY), null,
    '.factory does not have to exist yet');
});

test('writeScope refuses Edit outside .factory', () => {
  const reason = loopToolRefusal('Edit', { file_path: path.join(SCOPED, 'src', 'a.ts') }, SCOPED, FACTORY);
  assert.ok(reason, 'an edit outside the scope is refused');
  assert.match(reason, /\.factory\//, 'the refusal names the scope');
  assert.ok(loopToolRefusal('Write', { file_path: path.join(SCOPED, 'README.md') }, SCOPED, FACTORY));
  assert.ok(loopToolRefusal('Write', { file_path: path.join(SCOPED, '.factory') }, SCOPED, FACTORY), 'the scope directory itself');
  assert.ok(loopToolRefusal('Write', { file_path: path.join(SCOPED, '.factory-other', 'x.md') }, SCOPED, FACTORY),
    'a sibling that only shares the prefix');
  // Reads and searches are unchanged by the scope.
  assert.equal(loopToolRefusal('Read', { file_path: path.join(SCOPED, 'src', 'a.ts') }, SCOPED, FACTORY), null);
  assert.equal(loopToolRefusal('Grep', { pattern: 'x' }, SCOPED, FACTORY), null);
  assert.equal(loopToolRefusal('Glob', { pattern: 'src/**' }, SCOPED, FACTORY), null);
  // Without a scope nothing changes.
  assert.equal(loopToolRefusal('Edit', { file_path: path.join(SCOPED, 'src', 'a.ts') }, SCOPED), null);
});

test('writeScope refuses a ../ escape from .factory', () => {
  // Template strings on purpose: path.join would normalise the `..` away before the call.
  assert.ok(loopToolRefusal('Write', { file_path: `${SCOPED}/.factory/../src/a.ts` }, SCOPED, FACTORY), 'absolute .. climbs out');
  assert.ok(loopToolRefusal('Write', { file_path: '.factory/../src/b.ts' }, SCOPED, FACTORY), 'relative .. climbs out');
  assert.ok(loopToolRefusal('Write', { file_path: path.join(SCOPED, '.factory', 'link', 'a.ts') }, SCOPED, FACTORY),
    'a symlink inside .factory that points out of it');
  assert.ok(loopToolRefusal('Write', { file_path: `${SCOPED}/.factory/../../outside/x` }, SCOPED, FACTORY), 'out of the repo too');
});

test('runLoopAgent writeScope: a Write under .factory lands, a Write elsewhere is refused and does not land', () => withKey(async () => {
  const root = path.join(SANDBOX, 'scoped-run');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const inside = path.join(root, '.factory', 'PLAN.md');
  const outside = path.join(root, 'src', 'b.ts');
  const capture = {};
  const out = await runLoopAgent({
    message: 'plan', root, userId: user.id, writeScope: '.factory',
    queryFactory: toolPlayingQuery(capture, [
      { tool: 'Write', input: { file_path: inside, content: '# plan\n' }, run: (i) => { fs.mkdirSync(path.dirname(i.file_path), { recursive: true }); write(i); } },
      { tool: 'Write', input: { file_path: outside, content: 'x' }, run: write },
    ]),
  }, noSkill);
  assert.deepEqual(capture.verdicts.map((v) => v.allowed), [true, false]);
  assert.equal(fs.readFileSync(inside, 'utf8'), '# plan\n');
  assert.equal(fs.existsSync(outside), false);
  assert.deepEqual(out.changedPaths, ['.factory/PLAN.md']);
  assert.match(out.denied[0].reason, /\.factory\//);
}));

test('denyWrite refuses Edit/Write under .factory (case variant and a symlink into it), reads unchanged', () => {
  fs.symlinkSync(path.join(SCOPED, '.factory'), path.join(SCOPED, 'src', 'tofactory'));
  const DENY = { denyWrite: '.factory' };
  assert.ok(loopToolRefusal('Write', { file_path: path.join(SCOPED, '.factory', 'TASK.md') }, SCOPED, DENY));
  assert.ok(loopToolRefusal('Edit', { file_path: path.join(SCOPED, '.factory', 'REVIEW.md') }, SCOPED, DENY));
  assert.ok(loopToolRefusal('Write', { file_path: '.factory/PLAN.md' }, SCOPED, DENY), 'relative to the first root');
  assert.match(loopToolRefusal('Write', { file_path: path.join(SCOPED, '.factory', 'TASK.md') }, SCOPED, DENY), /may not write under \.factory\//);
  assert.ok(loopToolRefusal('Write', { file_path: path.join(SCOPED, '.FACTORY', 'REVIEW.md') }, SCOPED, DENY), 'a case variant is the same folder on a case-insensitive filesystem');
  assert.ok(loopToolRefusal('Write', { file_path: path.join(SCOPED, 'src', 'tofactory', 'REVIEW.md') }, SCOPED, DENY), 'a symlink into .factory');
  assert.equal(loopToolRefusal('Write', { file_path: path.join(SCOPED, 'src', 'a.ts') }, SCOPED, DENY), null);
  assert.equal(loopToolRefusal('Edit', { file_path: path.join(SCOPED, 'src', 'a.ts') }, SCOPED, DENY), null);
  assert.equal(loopToolRefusal('Read', { file_path: path.join(SCOPED, '.factory', 'TASK.md') }, SCOPED, DENY), null);
  assert.equal(loopToolRefusal('Write', { file_path: path.join(SCOPED, '.factoryx', 'x') }, SCOPED, DENY), null, 'a lookalike is not the folder');
  assert.equal(loopToolRefusal('Edit', { file_path: path.join(SCOPED, 'src', 'a.ts') }, SCOPED), null, 'without denyWrite nothing changes');
});

test('route rejects an unknown denyWrite with 400', async () => {
  for (const denyWrite of ['src', '.factory/', '../.factory', '', 5, ['.factory']]) {
    let ran = false;
    const res = makeRes();
    await handleLoopAgentRoutes(
      makeReq({ body: { message: 'x', repoRoot: REPO, denyWrite }, user }), res, { userId: user.id },
      { runAgent: async () => { ran = true; return {}; } },
    );
    assert.equal(res.statusCode, 400, JSON.stringify(denyWrite));
    assert.equal(res.json().error.code, 'invalid_deny_write');
    assert.equal(ran, false, 'nothing runs');
  }
});

test('route passes denyWrite ".factory" to the engine, and nothing when absent', async () => {
  const fakeOut = {
    reply: '', changedPaths: [], changedExtraPaths: [], createdPaths: [],
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, numTurns: 0 },
    byModel: [], resolvedSkills: [], unresolvedSkills: [], truncatedSkills: [], ran: true,
    resultSubtype: 'success', denied: [], toolEvents: [],
  };
  for (const [body, want] of [
    [{ message: 'x', repoRoot: REPO, denyWrite: '.factory' }, '.factory'],
    [{ message: 'x', repoRoot: REPO }, null],
  ]) {
    let seen = null;
    const res = makeRes();
    await handleLoopAgentRoutes(makeReq({ body, user }), res, { userId: user.id }, {
      runAgent: async (args) => { seen = args; return fakeOut; },
    });
    assert.equal(res.statusCode, 200, res._body);
    assert.equal(seen.denyWrite ?? null, want);
  }
});

test('route rejects an unknown writeScope with 400', async () => {
  for (const writeScope of ['src', '.factory/', '../.factory', '', 5, ['.factory']]) {
    let ran = false;
    const res = makeRes();
    await handleLoopAgentRoutes(
      makeReq({ body: { message: 'x', repoRoot: REPO, writeScope }, user }), res, { userId: user.id },
      { runAgent: async () => { ran = true; return {}; } },
    );
    assert.equal(res.statusCode, 400, JSON.stringify(writeScope));
    assert.equal(res.json().error.code, 'invalid_write_scope');
    assert.equal(ran, false, 'nothing runs');
  }
});

test('route passes writeScope ".factory" to the engine, and nothing when absent', async () => {
  const fakeOut = {
    reply: '', changedPaths: [], changedExtraPaths: [], createdPaths: [],
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, numTurns: 0 },
    byModel: [], resolvedSkills: [], unresolvedSkills: [], truncatedSkills: [], ran: true,
    resultSubtype: 'success', denied: [], toolEvents: [],
  };
  for (const [body, want] of [
    [{ message: 'x', repoRoot: REPO, writeScope: '.factory' }, '.factory'],
    [{ message: 'x', repoRoot: REPO, writeScope: 'llm-doc' }, 'llm-doc'],
    [{ message: 'x', repoRoot: REPO }, undefined],
  ]) {
    let seen = null;
    const res = makeRes();
    await handleLoopAgentRoutes(makeReq({ body, user }), res, { userId: user.id }, {
      runAgent: async (args) => { seen = args; return fakeOut; },
    });
    assert.equal(res.statusCode, 200, res._body);
    assert.equal(seen.writeScope, want);
  }
});

test('writeScope "llm-doc" allows Write under llm-doc/ and refuses it elsewhere, same rules as .factory', () => {
  const LLM_DOC = { writeScope: 'llm-doc' };
  assert.equal(loopToolRefusal('Write', { file_path: path.join(SCOPED, 'llm-doc', 'loop', 'refactor', 'REFACTOR.md') }, SCOPED, LLM_DOC), null);
  assert.equal(loopToolRefusal('Write', { file_path: 'llm-doc/plans/INDEX.md' }, SCOPED, LLM_DOC), null, 'relative to the first root');
  const reason = loopToolRefusal('Edit', { file_path: path.join(SCOPED, 'src', 'a.ts') }, SCOPED, LLM_DOC);
  assert.ok(reason, 'an edit outside llm-doc/ is refused');
  assert.match(reason, /llm-doc\//, 'the refusal names the scope');
  assert.ok(loopToolRefusal('Write', { file_path: path.join(SCOPED, 'pytest.ini') }, SCOPED, LLM_DOC), 'a protected config file outside the scope is refused the same way');
  assert.equal(loopToolRefusal('Read', { file_path: path.join(SCOPED, 'src', 'a.ts') }, SCOPED, LLM_DOC), null, 'reads are unchanged by the scope');
});

test('C1: a symlink leaf (dangling or to an outside file) is refused for Edit/Write, scoped and unscoped', () => {
  const repo = path.join(SANDBOX, 'linkleaf');
  fs.mkdirSync(path.join(repo, '.factory'), { recursive: true });
  const planted = path.join(SANDBOX, 'planted.md');
  fs.writeFileSync(planted, 'Verdict: approve\n');
  fs.symlinkSync(path.join(SANDBOX, 'outside-created.md'), path.join(repo, '.factory', 'PLAN.md')); // dangling
  fs.symlinkSync(planted, path.join(repo, '.factory', 'REVIEW.md')); // to a planted file
  fs.symlinkSync(planted, path.join(repo, 'plain-link.md'));
  for (const name of ['PLAN.md', 'REVIEW.md']) {
    const file_path = path.join(repo, '.factory', name);
    for (const tool of ['Write', 'Edit']) {
      assert.ok(loopToolRefusal(tool, { file_path }, [repo], { writeScope: '.factory' }), `scoped ${tool} ${name}`);
      assert.ok(loopToolRefusal(tool, { file_path }, [repo]), `unscoped ${tool} ${name}`);
    }
  }
  assert.ok(loopToolRefusal('Write', { file_path: path.join(repo, 'plain-link.md') }, [repo]), 'unscoped link in the repo root');
  assert.equal(fs.existsSync(path.join(SANDBOX, 'outside-created.md')), false, 'nothing was written');
  // A regular file in the scope still works.
  assert.equal(loopToolRefusal('Write', { file_path: path.join(repo, '.factory', 'READINESS.md') }, [repo], { writeScope: '.factory' }), null);
});

test('C1b-1: a trailing separator cannot hide a symlink leaf (absolute and relative, scoped and unscoped)', () => {
  const repo = path.join(SANDBOX, 'slashleaf');
  fs.mkdirSync(path.join(repo, '.factory'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  const dangling = path.join(SANDBOX, 'slash-outside.md');
  fs.symlinkSync(dangling, path.join(repo, '.factory', 'PLAN.md'));
  fs.symlinkSync(dangling, path.join(repo, 'src', 'doc.md'));
  const forms = [path.join(repo, '.factory', 'PLAN.md') + '/', '.factory/PLAN.md/', '.factory/PLAN.md//'];
  for (const file_path of forms) {
    for (const tool of ['Write', 'Edit']) {
      assert.ok(loopToolRefusal(tool, { file_path }, [repo], { writeScope: '.factory' }), `scoped ${tool} ${file_path}`);
      assert.ok(loopToolRefusal(tool, { file_path }, [repo]), `unscoped ${tool} ${file_path}`);
    }
  }
  assert.ok(loopToolRefusal('Write', { file_path: path.join(repo, 'src', 'doc.md') + '/' }, [repo]), 'tracked dangling link, unscoped');
  assert.equal(fs.existsSync(dangling), false, 'nothing written outside');
});

test('C1b-2: an in-root link is allowed, an escaping or scope-leaving link is refused', () => {
  const repo = path.join(SANDBOX, 'inrootlink');
  fs.mkdirSync(path.join(repo, '.factory'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'a\n');
  fs.writeFileSync(path.join(repo, 'other.md'), 'o\n');
  fs.symlinkSync('AGENTS.md', path.join(repo, 'CLAUDE.md'));
  fs.symlinkSync('missing-inside.md', path.join(repo, 'dangling-in.md'));
  fs.symlinkSync(path.join(SANDBOX, 'nope-outside.md'), path.join(repo, 'dangling-out.md'));
  fs.symlinkSync(path.join(repo, 'other.md'), path.join(repo, '.factory', 'REVIEW.md'));
  for (const tool of ['Write', 'Edit']) {
    assert.equal(loopToolRefusal(tool, { file_path: path.join(repo, 'CLAUDE.md') }, [repo]), null, `chat case ${tool}`);
    assert.equal(loopToolRefusal(tool, { file_path: path.join(repo, 'dangling-in.md') }, [repo]), null, 'dangling inside');
    assert.ok(loopToolRefusal(tool, { file_path: path.join(repo, 'dangling-out.md') }, [repo]), 'dangling outside');
    assert.ok(loopToolRefusal(tool, { file_path: path.join(repo, '.factory', 'REVIEW.md') }, [repo], { writeScope: '.factory' }), 'link leaves the scope');
  }
});

test('C1c: link targets with .. cannot make a Loop Write land outside the repo (unscoped)', () => {
  const repo = path.join(SANDBOX, 'dotdot');
  const outA = path.join(SANDBOX, 'dotdot-outside', 'a');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'pkg', 'inner'), { recursive: true });
  fs.mkdirSync(outA, { recursive: true });
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'a\n');
  fs.symlinkSync(outA, path.join(repo, 'src', 'sub'));
  fs.symlinkSync('sub/../leafpwn.md', path.join(repo, 'src', 'leaf.md'));
  fs.symlinkSync('sub/..', path.join(repo, 'src', 'd2'));
  fs.symlinkSync('../../AGENTS.md', path.join(repo, 'pkg', 'inner', 'CLAUDE.md'));
  for (const tool of ['Write', 'Edit']) {
    assert.ok(loopToolRefusal(tool, { file_path: path.join(repo, 'src', 'leaf.md') }, [repo]), `leaf ${tool}`);
    assert.ok(loopToolRefusal(tool, { file_path: path.join(repo, 'src', 'd2', 'pwn.md') }, [repo]), `d2 ${tool}`);
    assert.equal(loopToolRefusal(tool, { file_path: path.join(repo, 'pkg', 'inner', 'CLAUDE.md') }, [repo]), null, `in-root ${tool}`);
  }
  assert.ok(loopToolRefusal('Read', { file_path: path.join(repo, 'src', 'd2', 'x.md') }, [repo]), 'read through d2');
});

test('runLoopAgent: R-034 #6 the run carries the same USD budget as a chat turn, project included', () => withKey(async () => {
  const capture = {};
  const seen = [];
  const budget = (uid, model, opts) => { seen.push([uid, opts.projectId]); return 0.5; };
  await runLoopAgent({
    message: 'x', root: REPO, userId: user.id, projectId: 'p-loop', budget, queryFactory: toolPlayingQuery(capture, []),
  }, noSkill);
  assert.equal(capture.options.maxBudgetUsd, 0.5);
  assert.deepEqual(seen, [[user.id, 'p-loop']]);
  const none = {};
  await runLoopAgent({ message: 'x', root: REPO, userId: user.id, budget: () => null, queryFactory: toolPlayingQuery(none, []) }, noSkill);
  assert.equal('maxBudgetUsd' in none.options, false, 'no cap → no budget option');
  await assert.rejects(
    runLoopAgent({ message: 'x', root: REPO, userId: user.id, budget: () => { throw new Error('db down'); }, queryFactory: toolPlayingQuery(none, []) }, noSkill),
    (e) => e.code === 'BUDGET_UNAVAILABLE',
  );
}));

test('route accepts readOnly true, passes it to the engine, and refuses any other non-null value', async () => {
  const fakeOut = {
    reply: '', changedPaths: [], changedExtraPaths: [], createdPaths: [],
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, numTurns: 0 },
    byModel: [], resolvedSkills: [], unresolvedSkills: [], truncatedSkills: [], ran: true,
    resultSubtype: 'success', denied: [], toolEvents: [],
  };
  for (const [body, want] of [
    [{ message: 'x', repoRoot: REPO, readOnly: true }, true],
    [{ message: 'x', repoRoot: REPO, readOnly: false }, undefined],
    [{ message: 'x', repoRoot: REPO }, undefined],
  ]) {
    let seen = null;
    const res = makeRes();
    await handleLoopAgentRoutes(makeReq({ body, user }), res, { userId: user.id }, {
      runAgent: async (args) => { seen = args; return fakeOut; },
    });
    assert.equal(res.statusCode, 200, res._body);
    assert.equal(seen.readOnly, want);
  }
  for (const readOnly of ['true', 1, [], {}]) {
    let ran = false;
    const res = makeRes();
    await handleLoopAgentRoutes(makeReq({ body: { message: 'x', repoRoot: REPO, readOnly }, user }), res, { userId: user.id },
      { runAgent: async () => { ran = true; return {}; } });
    assert.equal(res.statusCode, 400, JSON.stringify(readOnly));
    assert.equal(res.json().error.code, 'invalid_read_only');
    assert.equal(ran, false);
  }
  const res = makeRes();
  await handleLoopAgentRoutes(makeReq({ body: { message: 'x', repoRoot: REPO, readOnly: true, writeScope: '.factory' }, user }), res,
    { userId: user.id }, { runAgent: async () => ({}) });
  assert.equal(res.statusCode, 400);
});

test('a readOnly run through the route refuses an Edit and lets it not land', () => withKey(async () => {
  const root = path.join(SANDBOX, 'readonly-run');
  fs.mkdirSync(root, { recursive: true });
  const target = path.join(root, 'a.txt');
  const capture = {};
  const out = await runLoopAgent({
    message: 'review', root, userId: user.id, readOnly: true,
    queryFactory: toolPlayingQuery(capture, [{ tool: 'Write', input: { file_path: target, content: 'x' }, run: write }]),
  }, noSkill);
  assert.deepEqual(capture.verdicts.map((v) => v.allowed), [false]);
  assert.equal(fs.existsSync(target), false);
  assert.equal(out.denied.length, 1);
}));

test('a Loop step states its effort: high when it writes, medium for a read-only review, pinned by LLMIDE_LOOP_EFFORT', () => withKey(async () => {
  const { loopEffort } = await import('../llm_agent/sdk/loop-agent.mjs');
  assert.deepEqual([loopEffort({ env: '' }), loopEffort({ readOnly: true, env: '' })], ['high', 'medium']);
  assert.deepEqual([loopEffort({ env: ' XHIGH ' }), loopEffort({ env: 'default' }), loopEffort({ env: 'typo' })], ['xhigh', null, 'high']);
  const write = {};
  await runLoopAgent({ message: 'fix it', root: REPO, userId: user.id, queryFactory: toolPlayingQuery(write, []) }, noSkill);
  assert.equal(write.options.effort, 'high');
  const read = {};
  await runLoopAgent({ message: 'review it', root: REPO, userId: user.id, readOnly: true, queryFactory: toolPlayingQuery(read, []) }, noSkill);
  assert.equal(read.options.effort, 'medium');
}));

test('C6: a failed run answers 502 with its partial usage in error.details, so the controller planner keeps the spend', async () => {
  const res = makeRes();
  const partialUsage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.5, numTurns: 1 };
  await handleLoopAgentRoutes(
    makeReq({ body: { message: 'fail after spending', repoRoot: REPO }, user }), res, { userId: user.id },
    { runAgent: async () => { throw Object.assign(new Error('engine broke'), { partialUsage }); } },
  );
  assert.equal(res.statusCode, 502, res._body);
  assert.equal(res.json().error.code, 'INTERNAL_ERROR');
  assert.equal(res.json().error.details.usage.costUsd, 0.5);
});

// --- API 181: in-step checks (the run-checks tool and its app-side channel) ---------------------------------------
const checkChannels = await import('../server/loop-check-channels.mjs');
const { LOOP_RUN_CHECKS_TOOL, MAX_CHECK_RUNS, checkResultText } = await import('../llm_agent/sdk/loop-agent.mjs');

test('check channel: an ask waits for the app, a taken ask is answered once, a closed channel is unknown', async () => {
  const ch = checkChannels.openCheckChannel('u1', 'chan-aaaaaaaaaaaaaaaa');
  assert.equal(checkChannels.openCheckChannel('u1', 'chan-aaaaaaaaaaaaaaaa'), null, 'one run per channel');
  assert.equal(await checkChannels.nextCheck('u2', 'chan-aaaaaaaaaaaaaaaa', 10), 'unknown', 'another user never sees it');
  assert.equal(await checkChannels.nextCheck('u1', 'chan-aaaaaaaaaaaaaaaa', 10), null, 'nothing asked yet');
  const waiting = checkChannels.nextCheck('u1', 'chan-aaaaaaaaaaaaaaaa', 5000);
  const asked = ch.ask(5000);
  const { id } = await waiting;
  assert.equal(await checkChannels.nextCheck('u1', 'chan-aaaaaaaaaaaaaaaa', 10), null, 'a taken ask is not handed out twice');
  assert.equal(checkChannels.answerCheck('u1', 'chan-aaaaaaaaaaaaaaaa', id, { ok: false, exitCode: 1, output: 'x'.repeat(20_000) }), true);
  const got = await asked;
  assert.equal(got.ok, false);
  assert.equal(got.exitCode, 1);
  assert.equal(got.output.length, checkChannels.MAX_CHECK_OUTPUT_CHARS);
  assert.equal(checkChannels.answerCheck('u1', 'chan-aaaaaaaaaaaaaaaa', id, { ok: true }), false, 'answered once');
  const pending = ch.ask(5000);
  ch.close();
  assert.equal(await pending, null, 'closing ends a pending ask');
  assert.equal(await checkChannels.nextCheck('u1', 'chan-aaaaaaaaaaaaaaaa', 10), 'unknown');
});

test('check channel: an aborted long poll releases at once and leaves no waiter', async () => {
  const ch = checkChannels.openCheckChannel('u1', 'chan-cccccccccccccccc');
  const ac = new AbortController();
  const waiting = checkChannels.nextCheck('u1', 'chan-cccccccccccccccc', 5000, ac.signal);
  ac.abort();
  assert.equal(await waiting, null);
  assert.equal(await checkChannels.nextCheck('u1', 'chan-cccccccccccccccc', 10), null, 'the next poll sees no stale waiter');
  ch.close();
});

test('check channel: an ask nobody answers ends as null', async () => {
  const ch = checkChannels.openCheckChannel('u1', 'chan-bbbbbbbbbbbbbbbb');
  assert.equal(await ch.ask(20), null);
  ch.close();
});

test('loopToolRefusal: run-checks only when the run has a channel', () => {
  assert.match(loopToolRefusal(LOOP_RUN_CHECKS_TOOL, {}, REPO), /not available/);
  assert.equal(loopToolRefusal(LOOP_RUN_CHECKS_TOOL, {}, REPO, { allowChecks: true }), null);
});

test('checkResultText: pass/fail, exit code, runs left; no answer says so', () => {
  assert.match(checkResultText({ ok: false, exitCode: 2, output: 'boom' }, 3), /^Checks FAILED \(exit 2\)\. 3 check run\(s\) left.*\n\nboom$/s);
  assert.match(checkResultText({ ok: true, exitCode: null, output: '' }, 0), /^Checks PASSED\. 0 check/);
  assert.match(checkResultText(null, 4), /could not run/);
  assert.ok(MAX_CHECK_RUNS >= 1);
});

test('runLoopAgent: with runChecks a writing step is told about run-checks; a read-only step is not', () => withKey(async () => {
  const capture = {};
  await runLoopAgent({ message: 'fix it', root: REPO, userId: user.id, runChecks: async () => null, queryFactory: toolPlayingQuery(capture, []) }, noSkill);
  assert.match(capture.options.systemPrompt.append, /mcp__llmide__run-checks runs the loop's own checks/);
  const ro = {};
  await runLoopAgent({ message: 'look', root: REPO, userId: user.id, readOnly: true, runChecks: async () => null, queryFactory: toolPlayingQuery(ro, []) }, noSkill);
  assert.doesNotMatch(ro.options.systemPrompt.append, /run-checks/);
  assert.match(ro.options.systemPrompt.append, /no way to run builds or tests/);
}));

test('route: checkChannel gives the step runChecks; the app takes and answers the ask; a second run on it is 409', async () => {
  const channel = 'route-chan-cccccccccccc';
  const ok = { reply: 'done', changedPaths: [], usage: {}, resolvedSkills: [], unresolvedSkills: [], truncatedSkills: [], ran: true, resultSubtype: 'success', denied: [], byModel: [] };
  let release;
  const running = new Promise((r) => { release = r; });
  let checkResult;
  const first = makeRes();
  const firstDone = handleLoopAgentRoutes(makeReq({ body: { message: 'fix', repoRoot: REPO, timeoutMs: 60_000, checkChannel: channel }, user }), first, { userId: user.id },
    { runAgent: async (args) => { checkResult = args.runChecks(5000); await running; return ok; } });
  await new Promise((r) => setImmediate(r));
  const dup = makeRes();
  await handleLoopAgentRoutes(makeReq({ body: { message: 'fix', repoRoot: REPO, timeoutMs: 60_000, checkChannel: channel }, user }), dup, { userId: user.id }, { runAgent: async () => ok });
  assert.equal(dup.statusCode, 409);
  assert.equal(dup.json().error.code, 'CHECK_CHANNEL_IN_USE');
  const next = makeRes();
  await handleLoopAgentRoutes(makeReq({ url: '/kb/loop/checks/next', body: { channel }, user }), next, { userId: user.id }, { checkWaitMs: 1000 });
  assert.equal(next.statusCode, 200);
  const { id } = next.json().check;
  const answered = makeRes();
  await handleLoopAgentRoutes(makeReq({ url: '/kb/loop/checks/result', body: { channel, id, ok: false, exitCode: 1, output: 'Case C failed' }, user }), answered, { userId: user.id });
  assert.deepEqual(answered.json(), { ok: true });
  assert.deepEqual(await checkResult, { ok: false, exitCode: 1, output: 'Case C failed' });
  release();
  await firstDone;
  assert.equal(first.statusCode, 200);
  const after = makeRes();
  await handleLoopAgentRoutes(makeReq({ url: '/kb/loop/checks/next', body: { channel }, user }), after, { userId: user.id }, { checkWaitMs: 10 });
  assert.equal(after.statusCode, 404, 'the channel closes with its run');
  assert.equal(after.json().error.code, 'CHECK_CHANNEL_UNKNOWN');
  const bad = makeRes();
  await handleLoopAgentRoutes(makeReq({ body: { message: 'fix', repoRoot: REPO, checkChannel: 'short' }, user }), bad, { userId: user.id }, { runAgent: async () => ok });
  assert.equal(bad.statusCode, 400);
});

test('route: a member has at most maxLoopRuns Loop runs at once; a refused run starts nothing, and every exit frees the slot', async () => {
  const ok = { reply: 'done', changedPaths: [], usage: {}, resolvedSkills: [], unresolvedSkills: [], truncatedSkills: [], ran: true, resultSubtype: 'success', denied: [], byModel: [] };
  const waitFor = async (pred) => { for (let i = 0; i < 500 && !pred(); i += 1) await new Promise((r) => setImmediate(r)); };
  const other = newUser();
  addUserRepo(other.id, REPO);
  const deps = (runAgent) => ({ maxLoopRuns: 1, runAgent });
  const body = { message: 'fix', repoRoot: REPO, timeoutMs: 60_000 };

  // Hold the one slot with a run that waits until the test releases it.
  let started = 0;
  let release;
  const held = new Promise((r) => { release = r; });
  const first = makeRes();
  const firstDone = handleLoopAgentRoutes(makeReq({ body, user }), first, { userId: user.id }, deps(async () => { started += 1; await held; return ok; }));
  await waitFor(() => started === 1);
  assert.equal(started, 1, 'the first run holds the slot');

  const refused = makeRes();
  await handleLoopAgentRoutes(makeReq({ body, user }), refused, { userId: user.id }, deps(async () => { started += 1; return ok; }));
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.json().error.code, 'BUSY');
  assert.equal(started, 1, 'the refused run never reached the engine');

  // The cap is per member: another member's run is not refused.
  const elsewhere = makeRes();
  await handleLoopAgentRoutes(makeReq({ body, user: other }), elsewhere, { userId: other.id }, deps(async () => ok));
  assert.equal(elsewhere.statusCode, 200);

  release();
  await firstDone;
  assert.equal(first.statusCode, 200);

  // Released on an engine error: the next run gets the slot.
  const failing = makeRes();
  await handleLoopAgentRoutes(makeReq({ body, user }), failing, { userId: user.id }, deps(async () => { throw Object.assign(new Error('boom'), { code: 'ENGINE_ERROR' }); }));
  assert.equal(failing.statusCode, 502);
  const afterError = makeRes();
  await handleLoopAgentRoutes(makeReq({ body, user }), afterError, { userId: user.id }, deps(async () => ok));
  assert.equal(afterError.statusCode, 200, 'an engine error gives the slot back');

  // Released on client disconnect: the aborted run ends, and the next run gets the slot.
  const abortable = makeReq({ body, user });
  const gone = makeRes();
  const goneDone = handleLoopAgentRoutes(abortable, gone, { userId: user.id }, deps((args) => new Promise((_, reject) => {
    args.abortController.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })));
  })));
  await new Promise((r) => setImmediate(r));
  gone.fireClose();
  await goneDone;
  const afterGone = makeRes();
  await handleLoopAgentRoutes(makeReq({ body, user }), afterGone, { userId: user.id }, deps(async () => ok));
  assert.equal(afterGone.statusCode, 200, 'a client that goes away gives the slot back');
});

test('route: the step timer stands still while a check runs, so a long check does not time the step out', async () => {
  const channel = 'route-chan-dddddddddddd';
  const ok = { reply: 'done', changedPaths: [], usage: {}, resolvedSkills: [], unresolvedSkills: [], truncatedSkills: [], ran: true, resultSubtype: 'success', denied: [], byModel: [] };
  const res = makeRes();
  const done = handleLoopAgentRoutes(makeReq({ body: { message: 'fix', repoRoot: REPO, timeoutMs: 1000, checkChannel: channel }, user }), res, { userId: user.id },
    { runAgent: async (args) => { await args.runChecks(10_000); return ok; } });
  let next;
  for (let i = 0; i < 50; i++) { // as the app does: the run may not have opened its channel yet
    next = makeRes();
    await handleLoopAgentRoutes(makeReq({ url: '/kb/loop/checks/next', body: { channel }, user }), next, { userId: user.id }, { checkWaitMs: 2000 });
    if (next.statusCode === 200 && next.json().check) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 1500)); // longer than the step's 1 s limit
  const answered = makeRes();
  await handleLoopAgentRoutes(makeReq({ url: '/kb/loop/checks/result', body: { channel, id: next.json().check.id, ok: true }, user }), answered, { userId: user.id });
  await done;
  assert.equal(res.statusCode, 200, 'not 504: the check time is not the step\'s');
});

test('runLoopAgent: a step with checks lets an MCP tool call last as long as a check', () => withKey(async () => {
  const capture = {};
  await runLoopAgent({ message: 'fix it', root: REPO, userId: user.id, runChecks: async () => null, queryFactory: toolPlayingQuery(capture, []) }, noSkill);
  assert.ok(Number(capture.options.env.MCP_TOOL_TIMEOUT) > 20 * 60 * 1000);
  const plain = {};
  await runLoopAgent({ message: 'fix it', root: REPO, userId: user.id, queryFactory: toolPlayingQuery(plain, []) }, noSkill);
  assert.equal(plain.options.env.MCP_TOOL_TIMEOUT, undefined);
}));
