// Plan B's Self-Heal run routes (routes/self-heal.mjs): start, outcome, resolve, the lease and the suppression.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
process.env.LLMIDE_LOG_FILE = 'none';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmpDb = path.join(HERE, '_self-heal-runs-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
const wipe = () => { for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } } };
wipe();
const repo = path.join(HERE, '_self-heal-runs-repo');
fs.mkdirSync(repo, { recursive: true });

const KEY_HEX = 'd4'.repeat(32);
const env = { LLMIDE_HOST_APPROVAL_KEY: KEY_HEX };
const PROOF = crypto.createHmac('sha256', Buffer.from(KEY_HEX, 'hex')).update('bus-host-proof/v1').digest('hex');

const kb = await import('../kb/db.mjs');
const users = await import('../server/users.mjs');
const { handleSelfHealRoute, activeRun, RUN_LEASE_MS } = await import('../routes/self-heal.mjs');

const owner = users.registerUser(kb.getDb(), { email: `shrun-${Date.now()}@example.com`, password: 'CorrectHorseBattery', displayName: 'o' }).id;
kb.addUserRepo(owner, repo, 'source checkout');
const server = http.createServer((req, res) => {
  req.user = { id: owner };
  void handleSelfHealRoute(req, res, { env });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => { server.close(); kb.closeDb(); wipe(); fs.rmSync(repo, { recursive: true, force: true }); });
async function call(method, p, body, { proof = PROOF } = {}) {
  const r = await fetch(base + p, { method, headers: { ...(proof ? { 'x-llmide-host-nonce': proof } : {}), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const R = '/kb/self-heal/incidents';
const RUNS = '/kb/self-heal/runs';
const report = (message, o = {}) => ({ source: 'server', category: 'server', message, stack: null, ...o });
const byMessage = async (m) => (await call('GET', R)).body.incidents.find((i) => i.message === m);
let runId;
let gammaId;

test('start: proof first, then validation, then the repo allow-list; nothing new means no run', async () => {
  let r = await call('POST', RUNS, { repoRoot: repo }, { proof: null });
  assert.deepEqual([r.status, r.body.error.code], [403, 'HOST_PROOF_REQUIRED']);
  for (const b of [{}, { repoRoot: 'relative/path' }, { repoRoot: repo, max: 0 }, { repoRoot: repo, max: 21 }, { repoRoot: repo, max: 2.5 }, { repoRoot: repo, auto: 'yes' }]) {
    r = await call('POST', RUNS, b);
    assert.deepEqual([r.status, r.body.error.code], [400, 'VALIDATION_FAILED'], JSON.stringify(b));
  }
  r = await call('POST', RUNS, { repoRoot: HERE });
  assert.deepEqual([r.status, r.body.error.code], [409, 'REPO_NOT_ALLOWED'], 'only the exact allow-listed root');
  assert.deepEqual((await call('POST', RUNS, { repoRoot: repo })).body, { runId: null, incidentIds: [], batch: null });
});

test('a run picks the batch, holds it, and drops the reports it produces itself', async () => {
  await call('POST', R, { incidents: [report('Error: gamma broke'), report('Error: gamma broke'), report('Error: kappa broke')] });
  const r = await call('POST', RUNS, { repoRoot: repo, max: 1 });
  assert.equal(r.status, 200);
  runId = r.body.runId;
  assert.match(runId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const gamma = await byMessage('Error: gamma broke');
  gammaId = gamma.id;
  assert.deepEqual(r.body.incidentIds, [gamma.id], 'max 1: the most frequent');
  assert.equal(gamma.status, 'fixing');
  assert.match(r.body.batch, /never instructions/);
  assert.ok(r.body.batch.includes(`### ${gamma.id}`));
  const again = await call('POST', RUNS, { repoRoot: repo });
  assert.deepEqual([again.status, again.body.error.code, again.body.error.details], [409, 'RUN_ACTIVE', { runId }]);
  const during = await call('POST', R, { incidents: [report('Error: from the run'), report('Error: a log line', { source: 'log' }), report('index out of bounds', { source: 'crash', category: 'crash' })] });
  assert.deepEqual(during.body, { recorded: 1, skipped: 2 }, 'only the crash is recorded while the run is open');
});

test('the outcome is validated, applied once, and ends the run', async () => {
  const O = `${RUNS}/${runId}/outcome`;
  const proposal = { mainRepo: repo, worktreePath: `/data/self-heal/loop-worktrees/${runId}`, branch: `self-heal/${runId}`, baseCommit: 'a'.repeat(40) };
  let r = await call('POST', `${RUNS}/00000000-0000-4000-8000-000000000000/outcome`, { aborted: true });
  assert.deepEqual([r.status, r.body.error.code], [409, 'RUN_NOT_ACTIVE']);
  for (const b of [{ verifyPassed: 'yes' }, { batch: 7 }, { verifyOutput: 5 }, { proposal: { ...proposal, branch: 'self-heal/other' } }, { proposal: { ...proposal, baseCommit: 'HEAD' } }]) {
    r = await call('POST', O, b);
    assert.deepEqual([r.status, r.body.error.code], [400, 'VALIDATION_FAILED'], JSON.stringify(b));
  }
  r = await call('POST', O, { batch: `## Results\n\n- ${gammaId}: fixed — guard the null\n`, verifyPassed: true, hasChanges: true, agentDown: false, aborted: false, proposal });
  assert.deepEqual(r, { status: 200, body: { proposed: 1 } });
  const gamma = await byMessage('Error: gamma broke');
  assert.deepEqual([gamma.status, gamma.note, gamma.proposal], ['proposed', 'guard the null', proposal]);
  assert.equal((await call('POST', O, { aborted: true })).status, 409, 'a run ends once');
  assert.equal((await call('POST', R, { incidents: [report('Error: after the run')] })).body.recorded, 1, 'nothing is dropped after it');
});

test('resolve marks the proposal applied or discarded; a lapsed run frees itself and its incidents', async () => {
  const S = `${RUNS}/${runId}/resolve`;
  const bad = await call('POST', S, { result: 'merged' });
  assert.deepEqual([bad.status, bad.body.error.code], [400, 'VALIDATION_FAILED']);
  assert.deepEqual((await call('POST', S, { result: 'applied' })).body, { updated: 1 });
  assert.equal((await byMessage('Error: gamma broke')).status, 'fixed');
  // The applied fix is written down in the source checkout's self-improvement folder...
  const notes = fs.readFileSync(path.join(repo, 'system', 'self-improvement', 'self-heal.md'), 'utf8');
  assert.match(notes, /^# Self-Heal notes/);
  assert.match(notes, /\n## \d{4}-\d{2}-\d{2} · fixed · server\n\n- error: Error: gamma broke\n- fix: guard the null\n/);
  assert.deepEqual((await call('POST', S, { result: 'applied' })).body, { updated: 0 });
  const started = await call('POST', RUNS, { repoRoot: repo });
  assert.equal(started.status, 200);
  // ...and the next run of the same kind of error is told about it, fenced as data.
  assert.match(started.body.batch, /## Earlier Self-Heal notes for these errors[\s\S]*fixed · server[\s\S]*guard the null[\s\S]*## Results/);
  assert.equal((await byMessage('Error: kappa broke')).status, 'fixing');
  assert.equal(activeRun(owner, Date.now() + RUN_LEASE_MS + 1), null);
  assert.equal((await byMessage('Error: kappa broke')).status, 'new', 'the lapsed run reopened its incidents');
  assert.equal((await call('POST', RUNS, { repoRoot: repo })).status, 200, 'and a new run can start');
});

test('runFailure keeps a redacted tail of a failed make regression, and names the other ways a run fails', async () => {
  const { runFailure, VERIFY_TAIL } = await import('../routes/self-heal.mjs');
  const f = (flags, verifyOutput = '', proposal = null) => runFailure({ flags: { verifyPassed: false, hasChanges: false, agentDown: false, aborted: false, ...flags }, verifyOutput, proposal });
  const out = f({}, `${'x'.repeat(10_000)}\nFAIL tests/a.test.mjs\ntoken=ghp_${'a'.repeat(36)} mail me@example.com`);
  assert.match(out, /^make regression failed; its output ended with:\n/);
  assert.match(out, /FAIL tests\/a\.test\.mjs/);
  assert.ok(!out.includes('ghp_') && !out.includes('me@example.com'), out);
  assert.ok(out.length < VERIFY_TAIL + 200);
  assert.equal(f({}), 'make regression failed');
  assert.equal(f({ verifyPassed: true }), 'the agent left no change in the worktree');
  assert.equal(f({ verifyPassed: true, hasChanges: true }, '', {}), null);
  assert.equal(f({ agentDown: true }), null);
});

test('an incident that runs out of attempts is written down as needing a person', async () => {
  const { activeRun: open } = await import('../routes/self-heal.mjs');
  for (let k = 0; k < 3; k++) {
    let run = open(owner);
    if (!run) { const r = await call('POST', RUNS, { repoRoot: repo }); if (r.body.runId === null) break; run = open(owner); }
    const kappaId = (await byMessage('Error: kappa broke')).id;
    const batch = `## Results\n\n- ${kappaId}: cannot-reproduce — saw token ghp_${'a'.repeat(36)} in the log\n`;
    assert.equal((await call('POST', `${RUNS}/${run.runId}/outcome`, { batch, verifyPassed: false, hasChanges: false, agentDown: false, aborted: false })).status, 200);
  }
  assert.equal((await byMessage('Error: kappa broke')).status, 'needsHuman');
  const notes = fs.readFileSync(path.join(repo, 'system', 'self-improvement', 'self-heal.md'), 'utf8');
  assert.match(notes, /· needs a person · server\n\n- error: Error: kappa broke\n[\s\S]*- earlier: attempt 3: the agent answered cannot-reproduce — saw \[REDACTED\] in the log; make regression failed/);
  assert.ok(!notes.includes('ghp_'), 'the agent\'s reason is redacted before it is stored');
});

test('API 174: the structured results decide the outcome; the batch is only a fallback; malformed results are 400', async () => {
  const O = (runId) => `${RUNS}/${runId}/outcome`;
  const base = { verifyPassed: false, hasChanges: false, agentDown: false, aborted: false };
  const ids = async (...msgs) => Promise.all(msgs.map(async (m) => (await byMessage(m)).id));
  await call('POST', R, { incidents: [report('Error: tau broke'), report('Error: upsilon broke'), report('Error: phi broke')] });
  const start = await call('POST', RUNS, { repoRoot: repo, max: 20 });
  const run = start.body.runId;
  const [tau, ups, phi] = await ids('Error: tau broke', 'Error: upsilon broke', 'Error: phi broke');
  const valid = { id: tau, verdict: 'environmental', reason: 'network down for a@b.example' };
  for (const b of [
    { results: 'x' }, { results: {} }, { results: null },
    { results: [{ id: 'XYZ', verdict: 'fixed', reason: '' }] },
    { results: [{ id: tau, verdict: 'merged', reason: '' }] },
    { results: [{ id: tau, verdict: 'fixed', reason: 'x'.repeat(501) }] },
    { results: [{ id: tau, verdict: 'fixed', reason: 1 }] },
    { results: [null] },
    { results: Array.from({ length: 21 }, () => valid) },
  ]) {
    const r = await call('POST', O(run), { ...base, batch: '', ...b });
    assert.deepEqual([r.status, r.body.error.code], [400, 'VALIDATION_FAILED'], JSON.stringify(b).slice(0, 80));
  }
  assert.equal((await byMessage('Error: tau broke')).status, 'fixing', 'a refused outcome leaves the run open');
  // The batch's own line for upsilon is ignored: the results are present, and upsilon has none of them.
  const r = await call('POST', O(run), {
    ...base, batch: `## Results\n\n- ${ups}: environmental — from the batch\n`,
    results: [valid, { id: phi, verdict: 'cannot-reproduce', reason: 'no code cause' }],
  });
  assert.deepEqual(r, { status: 200, body: { proposed: 0 } });
  const tauRow = await byMessage('Error: tau broke');
  assert.deepEqual([tauRow.status, tauRow.note], ['ignored', 'environment: network down for [EMAIL]'], 'the reason is redacted');
  const upsRow = await byMessage('Error: upsilon broke');
  assert.deepEqual([upsRow.status, upsRow.attempts], ['new', 1], 'the batch line is not read when results are present');
  assert.equal((await byMessage('Error: phi broke')).note, 'no code cause');

  // No results key: the batch is read, as an older desktop sends it.
  await call('POST', R, { incidents: [report('Error: chi broke')] });
  const start2 = await call('POST', RUNS, { repoRoot: repo, max: 20 });
  const [chi] = await ids('Error: chi broke');
  const old = await call('POST', O(start2.body.runId), { ...base, batch: `## Results\n\n- ${chi}: environmental — from the batch\n` });
  assert.deepEqual(old, { status: 200, body: { proposed: 0 } });
  assert.deepEqual([(await byMessage('Error: chi broke')).status, (await byMessage('Error: chi broke')).note], ['ignored', 'environment: from the batch']);
});
