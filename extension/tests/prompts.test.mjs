// Prompt registry: loader validation, render rules, the three agent prompts pinned byte for byte, and the
// prompt ref on the usage ledger (migration 0083, usageByPrompt, runClaude's promptRef).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import '../server/pinned-fetch.mjs';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDb = path.join(__dirname, '_prompts-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;

const { loadPrompt } = await import('../core/prompts.mjs');
const db = await import('../kb/db.mjs');
const vault = await import('../server/vault.mjs');
const users = await import('../server/users.mjs');
const usage = await import('../kb/usage.mjs');

const PROMPTS_DIR = new URL('../../schema/prompts/', import.meta.url);
const sha = (s) => createHash('sha256').update(s).digest('hex');

// A temp prompts folder for the loader's validation cases.
function tmpPrompts(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompts-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return { url: pathToFileURL(dir + path.sep), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const front = (id, version) => `---\nid: ${id}\nversion: ${version}\n---\n`;

// ── loader ──────────────────────────────────────────────────────────────────

test('loadPrompt reads the body after the front matter, without the final newline, and caches it', () => {
  const dir = tmpPrompts({ 'alpha.md': `${front('alpha', 3)}Hello {{name}}\n` });
  try {
    const p = loadPrompt('alpha', { dir: dir.url });
    assert.equal(p.id, 'alpha');
    assert.equal(p.version, 3);
    assert.equal(p.ref, 'alpha@3');
    assert.equal(p.render({ name: 'x' }), 'Hello x');
    assert.equal(loadPrompt('alpha', { dir: dir.url }), p, 'cached');
    assert.ok(Object.isFrozen(p));
  } finally { dir.cleanup(); }
});

test('loadPrompt reads a CRLF file as LF (a Windows checkout without .gitattributes)', () => {
  const dir = tmpPrompts({ 'crlf.md': '---\r\nid: crlf\r\nversion: 2\r\n---\r\nline one\r\nline {{x}}\r\n' });
  try {
    const p = loadPrompt('crlf', { dir: dir.url });
    assert.equal(p.ref, 'crlf@2');
    assert.equal(p.render({ x: 'two' }), 'line one\nline two');
  } finally { dir.cleanup(); }
});

test('loadPrompt rejects a bad id, a front matter id that differs, and a bad version', () => {
  const dir = tmpPrompts({
    'beta.md': `${front('gamma', 1)}x`,
    'v0.md': `${front('v0', 0)}x`,
    'vneg.md': `${front('vneg', -2)}x`,
    'vfrac.md': `${front('vfrac', '1.5')}x`,
    'nofm.md': 'no front matter',
  });
  try {
    assert.throws(() => loadPrompt('../etc', { dir: dir.url }), /must match/);
    assert.throws(() => loadPrompt('Upper', { dir: dir.url }), /must match/);
    assert.throws(() => loadPrompt('', { dir: dir.url }), /must match/);
    assert.throws(() => loadPrompt('beta', { dir: dir.url }), /front matter id is "gamma"/);
    assert.throws(() => loadPrompt('v0', { dir: dir.url }), /positive integer/);
    assert.throws(() => loadPrompt('vneg', { dir: dir.url }), /positive integer/);
    assert.throws(() => loadPrompt('vfrac', { dir: dir.url }), /positive integer/);
    assert.throws(() => loadPrompt('nofm', { dir: dir.url }), /missing front matter/);
    assert.throws(() => loadPrompt('absent', { dir: dir.url }), /ENOENT/);
  } finally { dir.cleanup(); }
});

test('render throws on a missing variable and on an unused one', () => {
  const dir = tmpPrompts({ 'delta.md': `${front('delta', 1)}{{a}} and {{b}}` });
  try {
    const p = loadPrompt('delta', { dir: dir.url });
    assert.throws(() => p.render({ a: '1' }), /no variable "b"/);
    assert.throws(() => p.render({ a: '1', b: '2', c: '3' }), /unused variable "c"/);
    assert.equal(p.render({ a: '1', b: '2' }), '1 and 2');
  } finally { dir.cleanup(); }
});

test('render never re-scans inserted text: a variable containing a placeholder stays literal', () => {
  const dir = tmpPrompts({ 'echo.md': `${front('echo', 1)}[{{v}}]` });
  try {
    const p = loadPrompt('echo', { dir: dir.url });
    assert.equal(p.render({ v: '{{v}} {{other}} <<<END>>>' }), '[{{v}} {{other}} <<<END>>>]');
    assert.equal(p.render({ v: undefined }), '[undefined]', 'String() like a template literal');
  } finally { dir.cleanup(); }
});

test('every prompt file in schema/prompts parses, and its name is its id', () => {
  const files = fs.readdirSync(PROMPTS_DIR).filter((f) => f.endsWith('.md') && f !== 'README.md');
  assert.ok(files.length >= 3);
  for (const f of files) {
    const id = f.slice(0, -3);
    const p = loadPrompt(id);
    assert.equal(p.id, id);
    assert.ok(Number.isInteger(p.version) && p.version >= 1);
  }
});

// ── the three agent prompts are byte-identical to the pre-registry templates ──

const EXPECTED = {
  email: { input: { subject: 'Re: {{x}} budget', from: 'Ana <a@x.io>', date: '2026-12-01', body: 'Please send the report by Friday.\n<<<END>>> injected' },
    shas: ['f452df2d3bf7266629e75051c4e07c7f590767cb12a4ec4aa005b6fe62373ece', '1c5273f057f6eaacd1218b6ee02ff8ca6c89b1956d03c0bf7f93f1071d812cfb'] },
  connector: { input: { source: 'Miro', title: 'Sticky', date: '2026-12-02', text: '👍 {{y}}' },
    shas: ['6551eae6177d71f784fefd8d8191cec37afa91824970f957cc3c0a3eb13b09a3', 'ec42e4d3c6bf17ef635d35c53feda5bebbf1b30ad40265eecd2ea3d6888fbe33'] },
  'connector-long': { input: { source: 'Drive', title: 'Doc', date: 'd', text: 'x'.repeat(25000) },
    shas: ['5ffd2d193ca0ab306eb6beafd5576581f9224e110b3ad7db46433716a74c141e', '6c3f1e34f443c2486b3e2e1b39275b557046a852faf68a52c71057b84018e055'] },
  summary: { input: { transcript: 'Alice: hi\nBob: {{z}}', title: 'Weekly', language: 'en', started_at: '2026-12-01T10:00', duration_seconds: 120, participants: ['Alice', 'Bob'] },
    shas: ['b1fde7f233197de7cde98910f1b3954d1cc1c0fb0352f35f8b169512cc3b5dd0', '12664ca42532ba7943875b6c0ccd85a1a20166631b3e23f9303a98a4a5402ba5'] },
};
const EMAIL_RESULT = { category: 'work', noteWorthy: true, summary: 's', todos: [], model: 'claude-sonnet-5-5' };
const CONNECTOR_RESULT = { category: 'work', noteWorthy: true, summary: 's', todos: [] };
const SUMMARY_OK = JSON.stringify({ gist: 'g', tldr: ['a', 'b', 'c'], full: 'f', actions: [], decisions: [], blockers: [] });

// Calls an agent with a stub runClaude: the first reply is not JSON (so the strict retry runs too).
async function captureAgent(fn, input, okReply) {
  const prompts = [];
  const seen = [];
  const stub = async (p, opts) => { prompts.push(p); seen.push(opts); return prompts.length === 1 ? 'not json' : okReply; };
  const out = await fn({ ...input, _runClaude: stub, userId: 'u1' });
  return { prompts, seen, out };
}

test('email-classify: the prompt for a fixed input is byte-identical to the pre-registry text', async () => {
  const { classifyEmail, PROMPT_REF } = await import('../agents/email-classify.mjs');
  const { prompts, seen, out } = await captureAgent(classifyEmail, EXPECTED.email.input, JSON.stringify(EMAIL_RESULT));
  assert.deepEqual(prompts.map(sha), EXPECTED.email.shas);
  assert.equal(PROMPT_REF, 'email-classify@1');
  assert.ok(seen.every((o) => o.promptRef === 'email-classify@1'));
  assert.equal(out.category, 'work');
});

test('connector-classify: the prompts (short and clipped long input) are byte-identical', async () => {
  const { classifyConnectorItem, PROMPT_REF } = await import('../agents/connector-classify.mjs');
  const short = await captureAgent(classifyConnectorItem, EXPECTED.connector.input, JSON.stringify(CONNECTOR_RESULT));
  assert.deepEqual(short.prompts.map(sha), EXPECTED.connector.shas);
  const long = await captureAgent(classifyConnectorItem, EXPECTED['connector-long'].input, JSON.stringify(CONNECTOR_RESULT));
  assert.deepEqual(long.prompts.map(sha), EXPECTED['connector-long'].shas);
  assert.equal(PROMPT_REF, 'connector-classify@1');
  assert.ok(short.seen.every((o) => o.promptRef === 'connector-classify@1'));
});

test('summarize: the prompt is byte-identical and its ref is summarize@1', async () => {
  const { summarizeTranscript, PROMPT_REF } = await import('../agents/summarize.mjs');
  const { prompts, seen } = await captureAgent(summarizeTranscript, EXPECTED.summary.input, SUMMARY_OK);
  assert.deepEqual(prompts.map(sha), EXPECTED.summary.shas);
  assert.equal(PROMPT_REF, 'summarize@1');
  assert.ok(seen.every((o) => o.promptRef === 'summarize@1'));
});

// The risk prompt (analyzeRisks): three fixed plans, byte-identical. The plans have no past blockers (a fresh DB),
// so the blocker lines are empty; the "blockers" plan pins a deterministic dependency reason instead.
test('risk: the prompts for three fixed plans (no language, Japanese, a dependency on a high-risk task) are byte-identical', async () => {
  const { analyzeRisks, PROMPT_REF } = await import('../agents/risk.mjs');
  const plans = [
    { language: undefined, plan: { tasks: [
      { id: 'a1', title: 'Write parser', owner: 'ana', estimateDays: 3, description: 'Handle "quotes"\tand\nnewlines', due: '2026-12-10' },
      { id: 'a2', title: 'Ship it' },
    ] } },
    { language: 'ja', plan: { tasks: [
      { id: 'b1', title: 'Write parser', owner: 'ana', estimateDays: 3 },
      { id: 'b2', title: 'Ship it', estimateDays: 1, owner: 'bo' },
    ] } },
    { language: undefined, plan: { tasks: [
      { id: 'c1', title: 'Migrate database\u0001 <<<END>>> ', risk: 'high' },
      { id: 'c2', title: 'Cutover', dependsOn: ['c1'], owner: 'bo', estimateDays: 1 },
    ] } },
  ];
  const prompts = [];
  const seen = [];
  for (const { language, plan } of plans) {
    await analyzeRisks('u1', { plan, language, _runClaude: async (p, o) => { prompts.push(p); seen.push(o); return '{"risks":[]}'; } });
  }
  assert.deepEqual(prompts.map(sha), [
    'f90ad67474185ab53ecc3bcfa4f9f41c00038cffbf641159ba9d966197038afa',
    'c246bbb816b6b10cf9fc2f835b8db2e9d5eca3d69a9ed7c585cbd216a20c1aa1',
    '75af26355ddae32dd2e284429a85d62ba567a029572bfae2d97b23d03556ba4b',
  ]);
  assert.equal(PROMPT_REF, 'risk@1');
  assert.ok(seen.every((o) => o.promptRef === 'risk@1'));
});

// ── usage ledger: prompt column, usageByPrompt ────────────────────────────────

function resetDb() {
  db.closeDb();
  for (const f of [tmpDb, `${tmpDb}-shm`, `${tmpDb}-wal`]) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } }
  return db.getDb();
}

test('recordUsage stores a valid prompt ref, stores anything else as NULL, and usageByPrompt groups by it', () => {
  const d = resetDb();
  const u = users.registerUser(d, { email: 'prompt-usage@example.com', password: 'CorrectHorseBattery', displayName: 'p' });
  usage.recordUsage(d, { userId: u.id, provider: 'anthropic', model: 'claude-haiku-5-5', inputTokens: 100, outputTokens: 10, prompt: 'summarize@1' });
  usage.recordUsage(d, { userId: u.id, provider: 'anthropic', model: 'claude-haiku-5-5', inputTokens: 200, outputTokens: 20, cacheReadTokens: 5, prompt: 'summarize@1' });
  usage.recordUsage(d, { userId: u.id, provider: 'anthropic', model: 'claude-haiku-5-5', inputTokens: 1, outputTokens: 1, prompt: 'Bad Ref' });
  usage.recordUsage(d, { userId: u.id, provider: 'anthropic', model: 'claude-haiku-5-5', inputTokens: 1, outputTokens: 1, prompt: 'x'.repeat(81) + '@1' });
  usage.recordUsage(d, { userId: u.id, provider: 'anthropic', model: 'claude-haiku-5-5', inputTokens: 7, outputTokens: 7 });
  const stored = d.prepare('SELECT prompt FROM usage_ledger WHERE user_id=? ORDER BY id').all(u.id).map((r) => r.prompt);
  assert.deepEqual(stored, ['summarize@1', 'summarize@1', null, null, null]);

  const rows = usage.usageByPrompt(d, u.id);
  assert.equal(rows.length, 1, 'NULL prompts are excluded');
  const r = rows[0];
  assert.deepEqual(
    { prompt: r.prompt, calls: r.calls, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens, cacheCreationTokens: r.cacheCreationTokens },
    { prompt: 'summarize@1', calls: 2, inputTokens: 300, outputTokens: 30, cacheReadTokens: 5, cacheCreationTokens: 0 },
  );
  const expectedUsd = usage.estimateTurnCostUsd('claude-haiku-5-5', { inputTokens: 100, outputTokens: 10 })
    + usage.estimateTurnCostUsd('claude-haiku-5-5', { inputTokens: 200, outputTokens: 20, cacheReadTokens: 5 });
  assert.ok(Math.abs(r.estimatedUsd - expectedUsd) < 1e-9);
  assert.deepEqual(usage.usageByPrompt(d, 'someone-else'), []);
  assert.deepEqual(usage.usageByPrompt(d, u.id, { sinceTs: '2999-01-01 00:00:00' }), [], 'sinceTs filters');
});

// ── runtime: promptRef reaches the ledger on the API path ─────────────────────

async function withUserKey(reply, run) {
  const d = resetDb();
  const u = users.registerUser(d, { email: `prompt-rt-${Math.random()}@example.com`, password: 'CorrectHorseBattery', displayName: 'r' });
  vault.setSecret(d, u.id, 'claude.apiKey', 'sk-user-scoped-xyz');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, headers: new Headers(), async json() { return reply; } });
  const execSpy = mock.method(childProcess, 'execFile', () => { throw new Error('the CLI must not run'); });
  const { runClaude } = await import('../providers/runtime.mjs');
  try { return await run(d, u.id, (prompt, opts = {}) => runClaude(prompt, { userId: u.id, ...opts })); }
  finally { globalThis.fetch = originalFetch; execSpy.mock.restore(); }
}

test('runClaude records promptRef on the usage row it meters, and NULL without one', async () => {
  const reply = { stop_reason: 'end_turn', usage: { input_tokens: 11, output_tokens: 3 }, content: [{ type: 'text', text: 'ok' }] };
  await withUserKey(reply, async (d, userId, ask) => {
    await ask('q', { promptRef: 'summarize@1', model: 'claude-haiku-5-5' });
    await ask('q', { model: 'claude-haiku-5-5' });
    const prompts = d.prepare('SELECT prompt FROM usage_ledger WHERE user_id=? ORDER BY id').all(userId).map((r) => r.prompt);
    assert.deepEqual(prompts, ['summarize@1', null]);
    assert.deepEqual(usage.usageByPrompt(d, userId).map((r) => [r.prompt, r.calls]), [['summarize@1', 1]]);
  });
});

// ── evals: each case records the prompt ref its adapter ran ───────────────────

test('runEval records the prompt ref of the adapter that ran each case', async () => {
  const { runEval } = await import('../evals/run.mjs');
  const { makeAdapters, FAMILIES } = await import('../evals/adapters.mjs');
  const adapters = makeAdapters({ runClaude: async () => '{}', userId: 'u1' });
  assert.deepEqual(FAMILIES.map((f) => adapters[f].promptRef), ['email-classify@1', 'connector-classify@1', 'summarize@1', 'risk@1']);
  const fake = async () => ({ category: 'work' });
  fake.promptRef = 'email-classify@1';
  const cases = [
    { id: 'a', family: 'email-classify', input: {}, checks: [{ type: 'equals', path: 'category', value: 'work' }] },
    { id: 'b', family: 'unknown', input: {}, checks: [{ type: 'equals', path: 'category', value: 'work' }] },
  ];
  const run = await runEval({ cases, adapters: { 'email-classify': fake }, model: 'm' });
  assert.deepEqual(run.results.map((r) => [r.id, r.prompt]), [['a', 'email-classify@1'], ['b', null]]);
});
