// LLM progress (P5): the scan, the decisions, tenancy and the transition rules, through the real kb module and the
// real route handler (deps for the live model list and the SDK status are stubbed; no network, no model call).
// Set LLM_UPDATES_DUMP_FIXTURES=<dir> to write every exchange as a contract fixture (schema/http/fixtures/llm-updates).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
process.env.LLMIDE_LOG_FILE = 'none';
const tmpDb = path.join(path.dirname(fileURLToPath(import.meta.url)), '_llm-updates-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }

const kb = await import('../kb/db.mjs');
const users = await import('../server/users.mjs');
const upd = await import('../kb/llm-updates.mjs');
const tiers = await import('../server/tier-routing.mjs');
const { handleLlmUpdatesRoutes, runningEvaluation } = await import('../routes/llm-updates.mjs');
const job = await import('../routes/llm-eval-job.mjs');

const db = kb.getDb();
let n = 0;
const mkUser = () => users.registerUser(db, { email: `llmu-${Date.now()}-${++n}@example.com`, password: 'CorrectHorseBattery', displayName: 'u' }).id;

const exchanges = [];
function makeRes() {
  return { statusCode: 200, headers: {}, _body: '', headersSent: false,
    writeHead(c, h) { this.statusCode = c; this.headersSent = true; Object.assign(this.headers, h || {}); },
    setHeader(k, v) { this.headers[k] = v; }, end(c) { if (c) this._body += c; this.ended = true; } };
}
// deps: the live model list and the SDK status. Stubs by default; a test passes its own.
function stubDeps({ models = [], sdk = { installed: '1.0.0', latest: '1.0.0' }, modelsError, sdkError } = {}) {
  return {
    listModels: async () => { if (modelsError) throw new Error(modelsError); return models; },
    sdkStatus: async () => (sdkError ? { installed: sdk.installed, latest: null, error: sdkError } : { ...sdk, error: null }),
  };
}
async function call(userId, method, url, { body, deps = stubDeps(), record = true, label } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  const req = Object.assign(Readable.from(chunks), { method, url, headers: {} });
  const res = makeRes();
  const handled = await handleLlmUpdatesRoutes(req, res, { userId, url, deps });
  assert.equal(handled, true, `${method} ${url} not handled`);
  const json = res._body ? JSON.parse(res._body) : null;
  if (record) {
    const pathOnly = url.split('?')[0];
    const ex = { method, path: pathOnly, status: res.statusCode, label };
    if (body !== undefined) ex.request = { ...(ex.request || {}), body: typeof body === 'string' ? JSON.parse(body) : body };
    ex.response = json;
    exchanges.push(ex);
  }
  return { status: res.statusCode, json };
}
const scan = (uid, opts) => call(uid, 'POST', '/kb/llm-updates/scan', opts);
const decide = (uid, id, body, opts) => call(uid, 'POST', `/kb/llm-updates/${encodeURIComponent(id)}/decide`, { body, ...opts });

after(() => {
  if (process.env.LLM_UPDATES_DUMP_FIXTURES) dump(process.env.LLM_UPDATES_DUMP_FIXTURES);
  kb.closeDb();
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
});

test('a first scan seeds the known models and creates no update', async () => {
  const u = mkUser();
  const r = await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5', 'claude-opus-5-5'] }), label: 'first scan seeds' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { created: [], errors: {} });
  assert.deepEqual((await call(u, 'GET', '/kb/llm-updates', { record: false })).json, { updates: [] });
});

test('a later scan creates one update for a new model, and an identical scan creates none', async () => {
  const u = mkUser();
  await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5'] }) });
  const second = await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5', 'claude-fable-5-1'] }), label: 'a new model appears' });
  assert.deepEqual(second.json.created, [{ id: 'model:claude-fable-5-1', kind: 'model', subject: 'claude-fable-5-1' }]);
  const third = await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5', 'claude-fable-5-1'] }), label: 'same list again' });
  assert.deepEqual(third.json.created, []);
  const { updates } = (await call(u, 'GET', '/kb/llm-updates', { record: false })).json;
  assert.equal(updates.length, 1);
  assert.equal(updates[0].status, 'new');
});

test('a new non-Claude id in the list is remembered but never proposed (it could not be accepted)', async () => {
  const u = mkUser();
  await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5'] }) });
  const r = await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5', 'default', 'gpt-x'] }) });
  assert.deepEqual(r.json.created, []);
  assert.deepEqual((await call(u, 'GET', '/kb/llm-updates', { record: false })).json, { updates: [] });
});

test('an SDK release newer than the installed one is one update; the same latest again is none', async () => {
  const u = mkUser();
  const deps = stubDeps({ sdk: { installed: '0.3.283', latest: '0.3.290' } });
  const a = await scan(u, { deps, label: 'sdk release newer' });
  assert.deepEqual(a.json.created, [{ id: 'sdk:0.3.290', kind: 'sdk', subject: '0.3.290' }]);
  assert.deepEqual((await scan(u, { deps })).json.created, []);
});

test('an SDK latest that is not newer than installed creates nothing', async () => {
  const u = mkUser();
  const r = await scan(u, { deps: stubDeps({ sdk: { installed: '0.3.290', latest: '0.3.283' } }) });
  assert.deepEqual(r.json.created, []);
});

test('a failing model list still records the SDK update and reports errors.models', async () => {
  const u = mkUser();
  const deps = stubDeps({ modelsError: 'SDK did not answer', sdk: { installed: '1.0.0', latest: '1.2.0' } });
  const r = await scan(u, { deps, label: 'model list failed, sdk recorded' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.created, [{ id: 'sdk:1.2.0', kind: 'sdk', subject: '1.2.0' }]);
  assert.equal(r.json.errors.models, 'SDK did not answer');
  assert.equal(r.json.errors.sdk, undefined);
});

test('a failing SDK status is reported and the model scan still runs', async () => {
  const u = mkUser();
  await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5'] }) });
  const r = await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5', 'claude-haiku-5-5'], sdkError: 'npm registry answered 503' }) });
  assert.deepEqual(r.json.created.map((c) => c.id), ['model:claude-haiku-5-5']);
  assert.equal(r.json.errors.sdk, 'npm registry answered 503');
});

test('accepting a model update points the chosen tier at it and keeps the other tiers and features', async () => {
  const u = mkUser();
  tiers.syncTierRouting({
    tiers: { cheap: { provider: 'deepseek', model: 'deepseek-chat' } },
    features: { loop: 'cheap' },
  }, u, db);
  await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5'] }) });
  await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5', 'claude-fable-5-1'] }) });
  const r = await decide(u, 'model:claude-fable-5-1', { decision: 'accept', tier: 'strong' }, { label: 'accept a model for the strong tier' });
  assert.equal(r.status, 200);
  assert.equal(r.json.update.status, 'accepted');
  assert.equal(r.json.next, undefined);
  const cfg = tiers.getTierRoutingConfig(u, db);
  assert.deepEqual(cfg.tiers.strong, { provider: 'anthropic', model: 'claude-fable-5-1' });
  assert.deepEqual(cfg.tiers.cheap, { provider: 'deepseek', model: 'deepseek-chat' });
  assert.deepEqual(cfg.features, { loop: 'cheap' });
});

test('accepting a model update without a tier answers 400 and changes nothing', async () => {
  const u = mkUser();
  await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5'] }) });
  await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5', 'claude-nova-5-2'] }) });
  const r = await decide(u, 'model:claude-nova-5-2', { decision: 'accept' }, { label: 'accept without a tier' });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, 'VALIDATION_FAILED');
  assert.equal(tiers.getTierRoutingConfig(u, db).tiers.strong, undefined);
  assert.equal((await call(u, 'GET', '/kb/llm-updates', { record: false })).json.updates[0].status, 'new');
});

test('accepting an SDK update records it and names the existing SDK update route as next', async () => {
  const u = mkUser();
  await scan(u, { deps: stubDeps({ sdk: { installed: '0.3.283', latest: '0.3.290' } }) });
  const r = await decide(u, 'sdk:0.3.290', { decision: 'accept' }, { label: 'accept an SDK update' });
  assert.equal(r.status, 200);
  assert.equal(r.json.update.status, 'accepted');
  assert.equal(r.json.next, 'POST /kb/agent-sdk/update');
});

test('dismissing an update records the decision time', async () => {
  const u = mkUser();
  await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5'] }) });
  await scan(u, { deps: stubDeps({ models: ['claude-sonnet-5-5', 'claude-lyra-5-3'], sdk: { installed: '0.3.283', latest: '0.3.293' } }) });
  const r = await decide(u, 'model:claude-lyra-5-3', { decision: 'dismiss' }, { label: 'dismiss a model update' });
  assert.equal(r.status, 200);
  assert.equal(r.json.update.status, 'dismissed');
  assert.equal(typeof r.json.update.decidedAt, 'number');
  assert.equal(r.json.next, undefined);
  const list = await call(u, 'GET', '/kb/llm-updates', { label: 'list the updates' });
  assert.deepEqual(list.json.updates.map((x) => x.status).sort(), ['dismissed', 'new']);
});

test('deciding an update twice answers 409 with its current status', async () => {
  const u = mkUser();
  await scan(u, { deps: stubDeps({ sdk: { installed: '0.3.283', latest: '0.3.291' } }) });
  await decide(u, 'sdk:0.3.291', { decision: 'dismiss' });
  const r = await decide(u, 'sdk:0.3.291', { decision: 'accept' }, { label: 'decide a decided update' });
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, 'TRANSITION_NOT_ALLOWED');
  assert.deepEqual(r.json.error.details, { status: 'dismissed' });
});

test('an unknown update id answers 404', async () => {
  const u = mkUser();
  const r = await decide(u, 'model:claude-ghost-9-9', { decision: 'dismiss' }, { label: 'unknown update id' });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, 'NOT_FOUND');
});

test('a malformed id or decision answers 400', async () => {
  const u = mkUser();
  assert.equal((await decide(u, 'bogus id!', { decision: 'accept', tier: 'strong' }, { record: false })).status, 400);
  assert.equal((await decide(u, 'model:claude-x', { decision: 'maybe' }, { record: false })).status, 400);
});

test('another user cannot see or decide the first user\'s updates', async () => {
  const a = mkUser();
  const b = mkUser();
  await scan(a, { deps: stubDeps({ sdk: { installed: '0.3.283', latest: '0.3.292' } }) });
  assert.equal((await call(b, 'GET', '/kb/llm-updates', { record: false })).json.updates.length, 0);
  const r = await decide(b, 'sdk:0.3.292', { decision: 'accept' }, { record: false });
  assert.equal(r.status, 404);
  assert.equal((await call(a, 'GET', '/kb/llm-updates', { record: false })).json.updates[0].status, 'new');
});

test('setStatus follows the transition rules', () => {
  const u = mkUser();
  db.prepare(`INSERT INTO llm_updates (user_id, id, kind, subject, status, detected_at) VALUES (?, 'sdk:9.9.9', 'sdk', '9.9.9', 'new', 1)`).run(u);
  const id = 'sdk:9.9.9';
  assert.throws(() => upd.setStatus(u, id, 'proposed'), (e) => e.code === 'LLM_UPDATE_TRANSITION' && e.current === 'new');
  assert.equal(upd.setStatus(u, id, 'evaluating').status, 'evaluating');
  assert.equal(upd.setStatus(u, id, 'failed', { eval: { reason: 'regressed' } }).eval.reason, 'regressed');
  assert.equal(upd.setStatus(u, id, 'evaluating').status, 'evaluating');
  assert.equal(upd.setStatus(u, id, 'proposed', { eval: { cost: 1 } }).status, 'proposed');
  assert.equal(upd.setStatus(u, id, 'accepted').decidedAt != null, true);
  assert.throws(() => upd.setStatus(u, id, 'dismissed'), (e) => e.code === 'LLM_UPDATE_TRANSITION');
  assert.equal(upd.setStatus(u, 'sdk:0.0.0-none', 'evaluating'), null);
  assert.throws(() => upd.setStatus(u, id, 'bogus'), /unknown LLM update status/);
});

// ---- evaluation ---------------------------------------------------------------------------------------------------

// A canned eval run (the shape scripts/eval.mjs writes): `cases` is [id, passed, score] rows.
function fakeRun(model, cases) {
  const results = cases.map(([id, passed, score]) => ({ id, passed, score }));
  const passed = results.filter((r) => r.passed).length;
  return {
    meta: { model, set: 'small', cases: results.length, family: null },
    results,
    totals: { passed, passRate: passed / results.length, meanScore: 0.9, medianMs: 120, tokens: 300, estimatedUsd: 0.02 },
  };
}
// Seed one update row directly (the scan path is covered above); status defaults to new.
function seed(u, id, kind, subject, status = 'new', evalResult = null) {
  db.prepare(`INSERT INTO llm_updates (user_id, id, kind, subject, detail, status, eval, detected_at)
    VALUES (?, ?, ?, ?, NULL, ?, ?, 1)`).run(u, id, kind, subject, status, evalResult ? JSON.stringify(evalResult) : null);
}
const evaluate = (uid, id, deps = {}, opts = {}) => call(uid, 'POST', `/kb/llm-updates/${encodeURIComponent(id)}/evaluate`, { deps: { ...stubDeps(), ...deps }, ...opts });
const rowOf = async (u, id) => (await call(u, 'GET', '/kb/llm-updates', { record: false })).json.updates.find((x) => x.id === id);

test('evaluating a model update runs the small set on the standard and the candidate and proposes it with the numbers', async () => {
  const u = mkUser();
  const baseline = job.baselineModelFor(u);
  seed(u, 'model:claude-fable-5-1', 'model', 'claude-fable-5-1');
  const calls = [];
  const runEvalCli = async (o) => {
    calls.push(o);
    return o.model === baseline
      ? fakeRun(baseline, [['case-a', true, 1], ['case-b', false, 0.2]])
      : fakeRun('claude-fable-5-1', [['case-a', true, 1], ['case-b', true, 1]]);
  };
  const r = await evaluate(u, 'model:claude-fable-5-1', { runEvalCli }, { label: 'evaluate a model update' });
  assert.equal(r.status, 202);
  assert.deepEqual(r.json, { id: 'model:claude-fable-5-1', status: 'evaluating' });
  await runningEvaluation();
  assert.deepEqual(calls.map((c) => c.model), [baseline, 'claude-fable-5-1'], 'baseline first, then the candidate');
  assert.deepEqual(calls.map((c) => [c.set, c.timeoutMs]), [['small', job.EVAL_TIMEOUT_MS], ['small', job.EVAL_TIMEOUT_MS]]);
  const row = await rowOf(u, 'model:claude-fable-5-1');
  assert.equal(row.status, 'proposed');
  assert.equal(row.eval.set, 'small');
  assert.equal(row.eval.verdict, 'better');
  assert.equal(row.eval.sameCaseSet, true);
  assert.deepEqual(row.eval.changed, [{ id: 'case-b', change: 'better' }]);
  assert.equal(row.eval.baseline.model, baseline);
  assert.equal(row.eval.baseline.passRate, 0.5);
  assert.equal(row.eval.candidate.passRate, 1);
  assert.equal(row.eval.candidate.tokens, 300);
  assert.equal(typeof row.eval.finishedAt, 'string');
  assert.equal(tiers.getTierRoutingConfig(u, db).tiers.standard, undefined, 'an evaluation changes no routing');
});

test('a candidate that fails a case the standard passes is worse, and that case is marked worse', async () => {
  const u = mkUser();
  const baseline = job.baselineModelFor(u);
  seed(u, 'model:claude-fable-5-1', 'model', 'claude-fable-5-1');
  const runEvalCli = async (o) => (o.model === baseline
    ? fakeRun(baseline, [['case-a', true, 1], ['case-b', true, 1]])
    : fakeRun('claude-fable-5-1', [['case-a', true, 1], ['case-b', false, 0.2]]));
  await evaluate(u, 'model:claude-fable-5-1', { runEvalCli });
  await runningEvaluation();
  const row = await rowOf(u, 'model:claude-fable-5-1');
  assert.equal(row.status, 'proposed');
  assert.equal(row.eval.verdict, 'worse');
  assert.deepEqual(row.eval.changed, [{ id: 'case-b', change: 'worse' }]);
});

test('a runner failure marks the update failed with the reason and the stderr tail', async () => {
  const u = mkUser();
  seed(u, 'model:claude-fable-5-1', 'model', 'claude-fable-5-1');
  const runEvalCli = async () => { throw Object.assign(new Error('the eval exited with code 1'), { stderrTail: 'boom' }); };
  assert.equal((await evaluate(u, 'model:claude-fable-5-1', { runEvalCli })).status, 202);
  await runningEvaluation();
  const row = await rowOf(u, 'model:claude-fable-5-1');
  assert.equal(row.status, 'failed');
  assert.deepEqual(row.eval, { error: 'the eval exited with code 1', stderrTail: 'boom' });
});

test('a candidate equal to the standard model is failed without running the eval', async () => {
  const u = mkUser();
  const baseline = job.baselineModelFor(u);
  seed(u, `model:${baseline}`, 'model', baseline);
  let ran = 0;
  await evaluate(u, `model:${baseline}`, { runEvalCli: async () => { ran++; return fakeRun(baseline, []); } });
  await runningEvaluation();
  assert.equal(ran, 0);
  assert.deepEqual((await rowOf(u, `model:${baseline}`)).eval, { error: 'the candidate is already your standard model' });
  assert.equal((await rowOf(u, `model:${baseline}`)).status, 'failed');
});

test('an SDK update is not evaluable (409 NOT_EVALUABLE)', async () => {
  const u = mkUser();
  seed(u, 'sdk:9.9.9', 'sdk', '9.9.9');
  const r = await evaluate(u, 'sdk:9.9.9', {}, { label: 'evaluate an sdk update' });
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, 'NOT_EVALUABLE');
  assert.equal((await rowOf(u, 'sdk:9.9.9')).status, 'new');
});

test('without the source checkout (no eval CLI) evaluation answers 409 EVAL_UNAVAILABLE', async () => {
  const u = mkUser();
  seed(u, 'model:claude-fable-5-1', 'model', 'claude-fable-5-1');
  const r = await evaluate(u, 'model:claude-fable-5-1', { cliPath: '/nonexistent/llmide/scripts/eval.mjs' }, { label: 'evaluate without the source checkout' });
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, 'EVAL_UNAVAILABLE');
  assert.equal((await rowOf(u, 'model:claude-fable-5-1')).status, 'new');
});

test('a second evaluation while one runs answers 409 EVAL_BUSY with the running id', async () => {
  const u = mkUser();
  seed(u, 'model:claude-fable-5-1', 'model', 'claude-fable-5-1');
  seed(u, 'model:claude-nova-5-2', 'model', 'claude-nova-5-2');
  let release;
  const gate = new Promise((res) => { release = res; });
  const runEvalCli = async () => { await gate; return fakeRun('x', [['c', true, 1]]); };
  assert.equal((await evaluate(u, 'model:claude-fable-5-1', { runEvalCli }, { label: 'evaluate while another runs' })).status, 202);
  const busy = await evaluate(u, 'model:claude-nova-5-2', { runEvalCli }, { label: 'evaluate while one runs' });
  assert.equal(busy.status, 409);
  assert.equal(busy.json.error.code, 'EVAL_BUSY');
  assert.deepEqual(busy.json.error.details, { id: 'model:claude-fable-5-1' });
  // Another user learns only that a run exists: no id, no details.
  const other = mkUser();
  seed(other, 'model:claude-quartz-1-0', 'model', 'claude-quartz-1-0');
  const foreign = await evaluate(other, 'model:claude-quartz-1-0', { runEvalCli }, { record: false });
  assert.equal(foreign.status, 409);
  assert.equal(foreign.json.error.code, 'EVAL_BUSY');
  assert.equal(foreign.json.error.message, 'an evaluation is already running');
  assert.equal(foreign.json.error.details, undefined);
  release();
  await runningEvaluation();
  assert.equal((await rowOf(u, 'model:claude-fable-5-1')).status, 'proposed');
  assert.equal((await rowOf(u, 'model:claude-nova-5-2')).status, 'new');
});

test('a shared core (hub or remote bind) refuses evaluation with 409 EVAL_UNAVAILABLE before any CLI runs', async () => {
  const u = mkUser();
  seed(u, 'model:claude-fable-5-1', 'model', 'claude-fable-5-1');
  let ran = 0;
  const runEvalCli = async () => { ran++; return fakeRun('x', []); };
  for (const config of [{ hub: true, allowRemote: false }, { hub: false, allowRemote: true }]) {
    const r = await evaluate(u, 'model:claude-fable-5-1', { config, runEvalCli }, { record: false });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'EVAL_UNAVAILABLE');
    assert.equal(r.json.error.message, 'evaluations run only on a local desktop core');
  }
  assert.equal(ran, 0);
  assert.equal((await rowOf(u, 'model:claude-fable-5-1')).status, 'new');
});

test('evaluating a proposed update answers 409 with its status; a failed one may be evaluated again', async () => {
  const u = mkUser();
  seed(u, 'model:claude-fable-5-1', 'model', 'claude-fable-5-1', 'proposed', { set: 'small' });
  const r = await evaluate(u, 'model:claude-fable-5-1', {}, { label: 'evaluate a proposed update' });
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, 'TRANSITION_NOT_ALLOWED');
  assert.deepEqual(r.json.error.details, { status: 'proposed' });
  seed(u, 'model:claude-nova-5-2', 'model', 'claude-nova-5-2', 'failed', { error: 'earlier' });
  const again = await evaluate(u, 'model:claude-nova-5-2', { runEvalCli: async () => fakeRun('x', [['c', true, 1]]) });
  assert.equal(again.status, 202);
  await runningEvaluation();
  assert.equal((await rowOf(u, 'model:claude-nova-5-2')).status, 'proposed');
});

test('an unknown update id answers 404 and another user cannot evaluate the update', async () => {
  const a = mkUser();
  const b = mkUser();
  seed(a, 'model:claude-fable-5-1', 'model', 'claude-fable-5-1');
  const missing = await evaluate(a, 'model:claude-ghost-9-9', {}, { label: 'evaluate an unknown update' });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'NOT_FOUND');
  const other = await evaluate(b, 'model:claude-fable-5-1', {}, { label: 'evaluate another user\'s update', record: false });
  assert.equal(other.status, 404);
  assert.equal((await rowOf(a, 'model:claude-fable-5-1')).status, 'new');
});

test('a malformed id on evaluate answers 400', async () => {
  const u = mkUser();
  const r = await evaluate(u, 'bogus id!', {}, { label: 'evaluate a malformed id' });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, 'VALIDATION_FAILED');
});

test('a boot after a quit mid-evaluation fails the interrupted rows and leaves the others alone', () => {
  const u = mkUser();
  seed(u, 'model:claude-fable-5-1', 'model', 'claude-fable-5-1', 'evaluating');
  seed(u, 'model:claude-nova-5-2', 'model', 'claude-nova-5-2', 'proposed', { set: 'small' });
  assert.ok(upd.failInterruptedEvaluations() >= 1);
  const rows = db.prepare('SELECT id, status, eval FROM llm_updates WHERE user_id = ? ORDER BY id').all(u);
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId['model:claude-fable-5-1'].status, 'failed');
  assert.deepEqual(JSON.parse(byId['model:claude-fable-5-1'].eval), { error: 'interrupted: the app quit during the evaluation' });
  assert.equal(byId['model:claude-nova-5-2'].status, 'proposed');
});

// The real spawn runner, against tiny fake CLIs in a temp dir (no model, no network).
test('spawnEvalCli resolves with the run a CLI writes to --out', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-eval-fake-'));
  const cli = path.join(dir, 'ok.mjs');
  fs.writeFileSync(cli, `import fs from 'node:fs';
const a = process.argv;
fs.writeFileSync(a[a.indexOf('--out') + 1], JSON.stringify({ meta: { model: a[a.indexOf('--model') + 1] }, results: [], totals: { passRate: 1 } }));`);
  try {
    const run = await job.spawnEvalCli({ cliPath: cli, repoRoot: dir, model: 'claude-x', set: 'small', timeoutMs: 20000 });
    assert.equal(run.meta.model, 'claude-x');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('spawnEvalCli gives the child no LLMIDE_* variable, but keeps the ANTHROPIC_ and CLAUDE_ ones it needs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-eval-fake-'));
  const cli = path.join(dir, 'env.mjs');
  fs.writeFileSync(cli, `import fs from 'node:fs';
const a = process.argv;
const env = Object.keys(process.env);
fs.writeFileSync(a[a.indexOf('--out') + 1], JSON.stringify({
  meta: { model: 'm', llmide: env.filter((k) => k.startsWith('LLMIDE_')), anthropic: env.filter((k) => k.startsWith('ANTHROPIC_')) },
  results: [], totals: { passRate: 1 },
}));`);
  process.env.LLMIDE_TEST_MARKER = 'secret';
  process.env.ANTHROPIC_TEST_MARKER = 'key';
  try {
    const run = await job.spawnEvalCli({ cliPath: cli, repoRoot: dir, model: 'm', set: 'small', timeoutMs: 20000 });
    assert.deepEqual(run.meta.llmide, [], 'no LLMIDE_* variable reaches the eval child');
    // Compare with the parent's own ANTHROPIC_* set, not a fixed list: a shell (e.g. a Claude Code session setting
    // ANTHROPIC_MODEL) may carry more, and the child must get exactly those, no fewer and no extra.
    const expected = Object.keys(process.env).filter((k) => k.startsWith('ANTHROPIC_')).sort();
    assert.ok(expected.includes('ANTHROPIC_TEST_MARKER'));
    assert.deepEqual([...run.meta.anthropic].sort(), expected);
  } finally {
    delete process.env.LLMIDE_TEST_MARKER;
    delete process.env.ANTHROPIC_TEST_MARKER;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('spawnEvalCli rejects a non-zero exit with the stderr tail', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-eval-fake-'));
  const exit1 = path.join(dir, 'exit1.mjs');
  fs.writeFileSync(exit1, "process.stderr.write('bad things'); process.exit(1);");
  try {
    await assert.rejects(job.spawnEvalCli({ cliPath: exit1, repoRoot: dir, model: 'm', set: 'small', timeoutMs: 20000 }),
      (e) => /exited with code 1/.test(e.message) && e.stderrTail === 'bad things');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a timeout kills the eval CLI and the grandchildren it spawned', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-eval-fake-'));
  const cli = path.join(dir, 'tree.mjs');
  const pidFile = path.join(dir, 'grandchild.pid');
  // The grandchild stays in the CLI's process group (detached: false), as a real model-tool child would.
  fs.writeFileSync(cli, `import fs from 'node:fs';
import { spawn } from 'node:child_process';
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync('${pidFile.replace(/\\/g, '/')}', String(g.pid));
setInterval(() => {}, 1000);`);
  try {
    await assert.rejects(job.spawnEvalCli({ cliPath: cli, repoRoot: dir, model: 'm', set: 'small', timeoutMs: 1500 }),
      (e) => /timed out/.test(e.message));
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(pid > 0, 'the grandchild started');
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) {
      try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 50)); } catch (e) { gone = e.code === 'ESRCH'; }
    }
    assert.ok(gone, `grandchild ${pid} still alive after the timeout`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- fixtures -----------------------------------------------------------------------------------------------------

// One fixture per contract case; the labels name the test that made the exchange.
const FIXTURE_LABELS = [
  ['first scan seeds', 'post-kb-llm-updates-scan-200'],
  ['a new model appears', 'post-kb-llm-updates-scan-200-created'],
  ['model list failed, sdk recorded', 'post-kb-llm-updates-scan-200-errors'],
  ['accept a model for the strong tier', 'post-kb-llm-updates-id-decide-200-model'],
  ['accept an SDK update', 'post-kb-llm-updates-id-decide-200-sdk'],
  ['dismiss a model update', 'post-kb-llm-updates-id-decide-200-dismiss'],
  ['accept without a tier', 'post-kb-llm-updates-id-decide-400'],
  ['decide a decided update', 'post-kb-llm-updates-id-decide-409'],
  ['unknown update id', 'post-kb-llm-updates-id-decide-404'],
  ['list the updates', 'get-kb-llm-updates-200'],
  ['evaluate a model update', 'post-kb-llm-updates-id-evaluate-202'],
  ['evaluate an sdk update', 'post-kb-llm-updates-id-evaluate-409-not-evaluable'],
  ['evaluate without the source checkout', 'post-kb-llm-updates-id-evaluate-409-unavailable'],
  ['evaluate while one runs', 'post-kb-llm-updates-id-evaluate-409-busy'],
  ['evaluate a proposed update', 'post-kb-llm-updates-id-evaluate-409'],
  ['evaluate an unknown update', 'post-kb-llm-updates-id-evaluate-404'],
  ['evaluate a malformed id', 'post-kb-llm-updates-id-evaluate-400'],
];

function dump(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const byLabel = new Map(exchanges.filter((e) => e.label).map((e) => [e.label, e]));
  for (const [label, file] of FIXTURE_LABELS) {
    const e = byLabel.get(label);
    if (e) writeFixture(dir, file, e);
  }
}

function writeFixture(dir, file, e) {
  const fx = { endpoint: `${e.method} ${e.path.replace(/^(\/kb\/llm-updates\/)[^/]+\/(decide|evaluate)$/, '$1:id/$2')}`, status: e.status };
  if (/\/(decide|evaluate)$/.test(e.path)) {
    fx.request = { params: { id: decodeURIComponent(e.path.split('/')[3]) }, body: e.request?.body };
  } else if (e.request) {
    fx.request = e.request;
  }
  if (e.response !== null && e.response !== undefined) fx.response = e.response;
  fs.writeFileSync(path.join(dir, `${file}.json`), `${JSON.stringify(fx, null, 2)}\n`, 'utf8');
}
