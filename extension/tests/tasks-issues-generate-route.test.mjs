// POST /kb/tasks/issues.generate/run: the desktop task route reads the project's Plan Director plan, files the accepted
// groups once through the shared writer, and records the durable source link that skips the second run.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.LLMIDE_HOST_APPROVAL_KEY = 'c'.repeat(64);
process.env.NODE_ENV = 'test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-task-issues-generate-'));
process.env.LLMIDE_DB_PATH = path.join(root, 'kb.db');
process.env.LLMIDE_DATA_DIR = root;
const projectRoot = path.join(root, 'issues');
fs.mkdirSync(path.join(projectRoot, 'system'), { recursive: true });
fs.writeFileSync(path.join(projectRoot, 'system', 'project.json'), '{}');
fs.mkdirSync(path.join(projectRoot, 'llm-doc', 'loop', 'plan'), { recursive: true });
fs.writeFileSync(path.join(projectRoot, 'llm-doc', 'loop', 'plan', 'PLAN.md'), `### A1 Auth (goal: G1 · status: 0/1 tasks done)\n#### A1.F1 src/auth.js\n- [ ] A1.F1.1 \`login()\` — reject expired sessions. Done when: an expired session is rejected.\n`);

const { getDb, closeDb } = await import('../kb/db.mjs');
const { handleTaskRoutes } = await import('../routes/tasks.mjs');
const { busHostProof } = await import('../core/host-approval.mjs');
const { setSecret } = await import('../server/vault.mjs');
const { _setPinnedFetchForTests } = await import('../server/pinned-fetch.mjs');
const { indexTicketsJson } = await import('./helpers/seed-tickets.mjs');
const { registerProject } = await import('../kb/projects.mjs');
const { registerProjectRoot } = await import('../kb/project-roots.mjs');
const { grant } = await import('./helpers/grant.mjs');
const { closeAgentDb } = await import('../kb/agent-db.mjs');

after(() => {
  _setPinnedFetchForTests(null);
  try { closeAgentDb(); } catch { /* closed */ }
  try { closeDb(); } catch { /* closed */ }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
});

const db = () => getDb();
const PROOF = busHostProof();
let seq = 0;
function user() {
  const id = `tg-${++seq}`;
  db().prepare("INSERT INTO users (id, email, display_name, password_hash, role, status) VALUES (?, ?, ?, 'x', 'user', 'active')")
    .run(id, `${id}@example.com`, id);
  grant(db(), id, { teamRole: 'member', maxMode: 'execute', usdCapMonth: 0 });
  return id;
}
const owner = user();
registerProject(db(), owner, { id: 'p-generate', name: 'Generate', root: projectRoot });
registerProjectRoot(owner, { id: 'p-generate', root: projectRoot });
indexTicketsJson(owner, { provider: 'github', tickets: [
  { url: 'https://github.com/o/r/issues/1', title: 'One', meta: { repo: 'o/r', number: 1, state: 'open', isPR: false } },
] });
setSecret(db(), owner, 'github.token', 'ghp_test_token_value_123');

function fakeRes() {
  const out = { status: null, body: null };
  return { out, writeHead(status) { out.status = status; }, end(text) { out.body = JSON.parse(String(text)); } };
}
function fakeReq(url, body) {
  const chunk = Buffer.from(JSON.stringify(body));
  const req = {
    method: 'POST', url, headers: { 'x-llmide-host-nonce': PROOF }, socket: { remoteAddress: '127.0.0.1' },
    pause() {},
    on(ev, cb) { if (ev === 'data') cb(chunk); else if (ev === 'end') cb(); return req; },
  };
  return req;
}
let providerCalls = 0;
function providerOk() {
  providerCalls = 0;
  _setPinnedFetchForTests(async (url, init) => {
    providerCalls += 1;
    if (init.method === 'POST' && url === 'https://api.github.com/repos/o/r/issues') {
      return new Response(JSON.stringify({ id: 501, number: 77, html_url: 'https://github.com/o/r/issues/77' }), { status: 201 });
    }
    return new Response('{}', { status: 404 });
  });
}
const run = () => {
  const res = fakeRes();
  return handleTaskRoutes(fakeReq('/kb/tasks/issues.generate/run', { projectId: 'p-generate', args: { provider: 'github', repo: 'o/r' } }), res, { userId: owner, url: '/kb/tasks/issues.generate/run', taskPorts: { projectAllowed: () => true } })
    .then(() => res.out);
};

test('the route files an accepted Plan Director group once and then uses the durable mapping', async () => {
  providerOk();
  const first = await run();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.ok, true);
  assert.equal(first.body.taskId, 'issues.generate');
  assert.equal(providerCalls, 1);
  assert.deepEqual(first.body.result.issues, [77]);
  assert.match(first.body.summary, /^Created 1 issue;/);
  providerOk();
  const second = await run();
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(providerCalls, 0, 'the durable source link stops the provider call');
  assert.equal(second.body.result.created, 0);
  assert.equal(second.body.result.skipped, 1);
});
