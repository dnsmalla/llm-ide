// The Loop's confined agent step on a provider model (llm_agent/adapter/loop-turn.mjs): the same contract as
// runLoopAgent, with the tools implemented in Node. A fake model and a fake fetch only; no network, no paid call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { freshDb, fakeFetch, jsonResponse } from './provider-test-env.mjs';

const conns = await import('../server/provider-connections.mjs');
const { runProviderLoopAgent } = await import('../llm_agent/adapter/loop-turn.mjs');
const models = await import('../providers/provider-models.mjs');
const { _clearCooldownsForTests } = await import('../providers/provider-fallback.mjs');

const KEY = 'sk-loop-0123456789abcdef';
const MODEL = 'llama-3.3-70b-versatile';
const usage = (i, o) => ({ inputTokens: { total: i }, outputTokens: { total: o } });
const toolStep = (id, name, input) => [
  { type: 'stream-start', warnings: [] },
  { type: 'tool-input-start', id, toolName: name }, { type: 'tool-input-delta', id, delta: JSON.stringify(input) }, { type: 'tool-input-end', id },
  { type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify(input) },
  { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: usage(10, 5) },
];
const textStep = (t) => [
  { type: 'stream-start', warnings: [] }, { type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: t }, { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: usage(12, 2) },
];
// One scripted reply per model call (the last one repeats).
function script(...steps) {
  let i = 0;
  return new MockLanguageModelV3({
    doStream: async () => ({ stream: simulateReadableStream({ chunks: steps[Math.min(i++, steps.length - 1)] }) }),
  });
}
const listFetch = (ids) => fakeFetch(() => jsonResponse({ data: ids.map((id) => ({ id })) }));

function setup({ tools = true } = {}) {
  const { db, users: [a] } = freshDb(1);
  models._clearModelCacheForTests();
  _clearCooldownsForTests();
  conns.connectProvider(a, { catalogId: 'groq', apiKey: KEY }, db);
  if (tools) conns.updateSettings(a, { toolsEnabled: true }, db);
  // The route hands over a realpath'd root (validateLoopRepoRoot), so the test does too.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'loop-prov-')));
  return { db, userId: a, root, fetchImpl: listFetch([MODEL]), provider: 'custom:cat-groq' };
}
// Runs one step; `model` is the scripted fake, `extra` overrides runProviderLoopAgent's args.
async function step(s, model, extra = {}) {
  return runProviderLoopAgent({
    message: 'make the change', skills: [], root: s.root, userId: s.userId, model: MODEL, provider: s.provider,
    ...extra,
  }, { db: s.db, fetchImpl: s.fetchImpl, modelFor: () => model });
}
const toolNamesOf = (model) => (model.doStreamCalls[0].tools ?? []).map((t) => t.name);

test('Edit and Write change files and land in changedPaths and createdPaths', async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.root, 'a.txt'), 'hello world\n');
  const m = script(
    toolStep('w1', 'Write', { file_path: 'notes/new.txt', content: 'fresh' }),
    toolStep('e1', 'Edit', { file_path: 'a.txt', old_string: 'hello', new_string: 'bye' }),
    textStep('done'),
  );
  const out = await step(s, m);
  assert.equal(out.ran, true);
  assert.equal(out.reply, 'done');
  assert.equal(fs.readFileSync(path.join(s.root, 'a.txt'), 'utf8'), 'bye world\n');
  assert.equal(fs.readFileSync(path.join(s.root, 'notes/new.txt'), 'utf8'), 'fresh');
  assert.deepEqual(out.changedPaths, ['a.txt', 'notes/new.txt']);
  assert.deepEqual(out.createdPaths, ['notes/new.txt']);
  assert.equal(out.model, MODEL);
  assert.equal(out.byModel[0].model, MODEL);
  assert.equal(out.usage.numTurns, 3);
  assert.deepEqual(out.denied, []);
});

test('a write outside the roots or to a Loop control file is refused and recorded in denied', async () => {
  const s = setup();
  const outside = path.join(os.tmpdir(), `loop-prov-outside-${process.pid}.txt`);
  const out = await step(s, script(
    toolStep('w1', 'Write', { file_path: outside, content: 'x' }),
    toolStep('w2', 'Write', { file_path: 'system/loop.json', content: '{}' }),
    textStep('stopped'),
  ));
  assert.deepEqual(out.denied.map((d) => d.toolName), ['Write', 'Write']);
  assert.match(out.denied[1].reason, /written only by the app/);
  assert.equal(fs.existsSync(outside), false);
  assert.equal(fs.existsSync(path.join(s.root, 'system/loop.json')), false);
  assert.deepEqual(out.changedPaths, []);
});

test('readOnly mounts no Edit or Write; planOnly mounts no tools at all', async () => {
  const s = setup();
  const ro = script(textStep('looked'));
  await step(s, ro, { readOnly: true });
  const roNames = toolNamesOf(ro);
  assert.ok(roNames.includes('Read') && roNames.includes('Grep'));
  assert.ok(!roNames.includes('Edit') && !roNames.includes('Write'));
  const plan = script(textStep('planned'));
  const out = await step(s, plan, { planOnly: true });
  assert.equal(toolNamesOf(plan).length, 0);
  assert.equal(out.reply, 'planned');
});

test('an Implement step in a run worktree can delete and move files; no other step is offered it', async () => {
  const s = setup();
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
  fs.writeFileSync(path.join(s.root, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(s.root, 'b.txt'), 'b\n');
  git(s.root, 'init', '-q'); git(s.root, 'add', '.'); git(s.root, 'commit', '-qm', 'i');
  const root = path.join(s.root, 'system/loop-worktrees/r1');
  git(s.root, 'worktree', 'add', '-q', '--detach', root);
  const DEL = 'mcp__llmide__delete-file';
  const m = script(toolStep('d1', DEL, { file_path: 'a.txt' }), toolStep('m1', 'mcp__llmide__move-file', { from: 'b.txt', to: 'x/b.txt' }), toolStep('d2', DEL, { file_path: '.factory/PLAN.md' }), textStep('done'));
  const readSkill = (id) => ({ id, name: id, content: 'x', truncated: false });
  const run = (model, extra) => runProviderLoopAgent({ message: 'm', root, userId: s.userId, model: MODEL, provider: s.provider, skills: ['skills/test-driven-development'], denyWrite: '.factory', ...extra }, { db: s.db, fetchImpl: s.fetchImpl, modelFor: () => model, readSkill });
  const out = await run(m, {});
  assert.deepEqual(out.changedPaths, ['a.txt', 'b.txt', 'x/b.txt']);
  assert.deepEqual(out.createdPaths, ['x/b.txt']);
  assert.deepEqual(out.denied.map((d) => d.toolName), [DEL]);
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), false);
  const other = script(textStep('no'));
  await run(other, { skills: ['skills/factory-review'] });
  assert.ok(toolNamesOf(m).includes(DEL) && !toolNamesOf(other).includes(DEL));
});

test('Grep never returns the content of a secret file', async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.root, '.env'), 'TOKEN=xyz-secret\n');
  fs.writeFileSync(path.join(s.root, 'app.mjs'), 'const token = "xyz-secret";\n');
  const m = script(
    toolStep('g1', 'Grep', { pattern: 'xyz-secret' }),
    textStep('searched'),
  );
  const out = await step(s, m);
  const sentBack = JSON.stringify(m.doStreamCalls[1].prompt);
  assert.match(sentBack, /app\.mjs:1:/);
  assert.ok(!sentBack.includes('TOKEN=xyz-secret'), 'the .env line must not reach the model');
  assert.deepEqual(out.denied, []);
});

test('a catastrophic Grep pattern is cut off with a tool error, not a frozen core', async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.root, 'slow.txt'), `${'a'.repeat(40)}b\n`);
  const m = script(toolStep('g1', 'Grep', { pattern: '(a+)+$' }), textStep('gave up'));
  const started = Date.now();
  await step(s, m);
  assert.ok(Date.now() - started < 3000, 'the search must stop well before the event loop is held for long');
  assert.match(JSON.stringify(m.doStreamCalls[1].prompt), /pattern too slow/);
});

test('run-checks is offered only when runChecks is given, and is capped', async () => {
  const s = setup();
  const without = script(textStep('no checks'));
  await step(s, without);
  assert.ok(!toolNamesOf(without).includes('mcp__llmide__run-checks'));

  let calls = 0;
  const runChecks = async () => { calls += 1; return { ok: true, exitCode: 0, output: 'all good' }; };
  // A write before each check, so the repeat guard never fires; six checks are asked for, five run.
  const steps = [];
  for (let i = 0; i < 6; i += 1) {
    steps.push(toolStep(`w${i}`, 'Write', { file_path: 'a.txt', content: `v${i}` }));
    steps.push(toolStep(`c${i}`, 'mcp__llmide__run-checks', {}));
  }
  steps.push(textStep('checked'));
  const withChecks = script(...steps);
  const out = await step(s, withChecks, { runChecks });
  assert.ok(toolNamesOf(withChecks).includes('mcp__llmide__run-checks'));
  assert.equal(calls, 5);
  assert.match(JSON.stringify(withChecks.doStreamCalls.at(-1).prompt), /No check runs left in this step/);
  assert.equal(out.reply, 'checked');
});

test('outputSchema mounts StructuredOutput and captures its object as structured', async () => {
  const s = setup();
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const m = script(toolStep('s1', 'StructuredOutput', { ok: true }), textStep('fin'));
  const out = await step(s, m, { outputSchema: schema });
  assert.ok(toolNamesOf(m).includes('StructuredOutput'));
  assert.deepEqual(out.structured, { ok: true });
  assert.equal(out.structuredError, null);
});

test('authorityCheck that is not ok refuses the write and stops the step as an abort', async () => {
  const s = setup();
  const m = script(toolStep('w1', 'Write', { file_path: 'a.txt', content: 'x' }), textStep('never'));
  await assert.rejects(
    step(s, m, { authorityCheck: () => ({ ok: false, message: 'membership revoked' }) }),
    (err) => err.code === 'ABORTED' && err.name === 'AbortError' && err.partialUsage?.usage?.numTurns === 0,
  );
  assert.equal(fs.existsSync(path.join(s.root, 'a.txt')), false);
});

test('the reply is the model\'s last text, after its last tool call, as on the Claude step', async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.root, 'a.txt'), 'x\n');
  const narrate = [{ type: 'stream-start', warnings: [] }, { type: 'text-start', id: 'n' }, { type: 'text-delta', id: 'n', delta: 'Let me read it first.' }, { type: 'text-end', id: 'n' },
    ...toolStep('c1', 'Read', { file_path: 'a.txt' }).slice(1)];
  const out = await step(s, script(narrate, textStep('All done: nothing to change.')));
  assert.equal(out.reply, 'All done: nothing to change.');
});

test('the step keeps the Claude step\'s USD budget: it stops at the ceiling with error_max_budget_usd', async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.root, 'a.txt'), 'x\n');
  const loop = toolStep('c1', 'Read', { file_path: 'a.txt' });
  // A budget of a fraction of a cent covers less than one call's tokens at the estimated rate.
  const out = await step(s, script(loop, loop, loop, textStep('never')), { budget: () => 0.00001 });
  assert.equal(out.resultSubtype, 'error_max_budget_usd');
  assert.doesNotMatch(out.reply, /session token limit/, 'no chat wording in a Loop reply');
  const ok = await step(s, script(textStep('fine')), { budget: () => null, remainingRunUsd: null });
  assert.equal(ok.resultSubtype, 'success', 'no cap at all: the step runs');
});

test('Glob stops at the walk deadline and says so, without listing files past it', async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.root, 'a.txt'), 'x\n');
  const m = script(toolStep('g1', 'Glob', { pattern: '*.txt' }), textStep('listed'));
  // walkDeadlineMs: 0 makes the deadline already past, so the walk must stop before it lists anything.
  await runProviderLoopAgent({
    message: 'list the text files', skills: [], root: s.root, userId: s.userId, model: MODEL, provider: s.provider,
  }, { db: s.db, fetchImpl: s.fetchImpl, modelFor: () => m, walkDeadlineMs: 0 });
  const sentBack = JSON.stringify(m.doStreamCalls[1].prompt);
  assert.match(sentBack, /search stopped early \(time or size limit\); these are the hits so far/);
  assert.ok(!sentBack.includes('a.txt'), 'no file is listed once the deadline has passed');
});
