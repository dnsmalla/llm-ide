// LLM progress (P5): the scan, the decisions, tenancy and the transition rules, through the real kb module and the
// real route handler (deps for the live model list and the SDK status are stubbed; no network, no model call).
// Set LLM_UPDATES_DUMP_FIXTURES=<dir> to write every exchange as a contract fixture (schema/http/fixtures/llm-updates).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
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
const { handleLlmUpdatesRoutes } = await import('../routes/llm-updates.mjs');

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
  const fx = { endpoint: `${e.method} ${e.path.replace(/^(\/kb\/llm-updates\/)[^/]+\/decide$/, '$1:id/decide')}`, status: e.status };
  const req = e.request ? { ...e.request } : null;
  if (e.path.endsWith('/decide')) {
    fx.request = { params: { id: decodeURIComponent(e.path.split('/')[3]) }, body: req.body };
  } else if (req) {
    fx.request = req;
  }
  if (e.response !== null && e.response !== undefined) fx.response = e.response;
  fs.writeFileSync(path.join(dir, `${file}.json`), `${JSON.stringify(fx, null, 2)}\n`, 'utf8');
}
