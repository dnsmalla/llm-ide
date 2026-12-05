// POST /kb/tasks/meeting.repo_status/run (Task 3): the status meeting needs an open project, a member's grant, and
// the checked project folder; the git it reads is the read-only runner. A viewer is refused before the meeting runs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.LLMIDE_HOST_APPROVAL_KEY = 'c'.repeat(64);
process.env.NODE_ENV = 'test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-task-status-route-'));
process.env.LLMIDE_DB_PATH = path.join(root, 'kb.db');
process.env.LLMIDE_DATA_DIR = root;

const { getDb, closeDb } = await import('../kb/db.mjs');
const { handleTaskRoutes } = await import('../routes/tasks.mjs');

const { busHostProof } = await import('../core/host-approval.mjs');
const { grant } = await import('./helpers/grant.mjs');
const { registerProject } = await import('../kb/projects.mjs');
const { closeAgentDb } = await import('../kb/agent-db.mjs');

after(() => {
  try { closeAgentDb(); } catch { /* closed */ }
  try { closeDb(); } catch { /* closed */ }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
});

const db = () => getDb();
const PROOF = busHostProof();
let seq = 0;
function user(teamRole) {
  const id = `t-${++seq}`;
  db().prepare("INSERT INTO users (id, email, display_name, password_hash, role, status) VALUES (?, ?, ?, 'x', 'user', 'active')")
    .run(id, `${id}@example.com`, id);
  grant(db(), id, { teamRole, maxMode: 'execute', usdCapMonth: 0 });
  return id;
}

function fakeRes() {
  const out = { status: null, body: null };
  return { out, writeHead(status) { out.status = status; }, end(text) { out.body = JSON.parse(String(text)); } };
}
const { Readable } = await import('node:stream');
async function post(userId, body, taskPorts) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    method: 'POST',
    url: '/kb/tasks/meeting.repo_status/run',
    headers: { 'x-llmide-host-nonce': PROOF },
  });
  const res = fakeRes();
  await handleTaskRoutes(req, res, { userId, url: req.url, ...(taskPorts ? { taskPorts } : {}) });
  return res.out;
}

test('the status meeting needs a project, gets the checked project folder and a read-only git', async () => {
  const member = user('member');
  registerProject(db(), member, { id: 'p1', name: 'Status', root: path.join(root, 'status') });
  const missing = await post(member, { args: {} });
  assert.deepEqual([missing.status, missing.body.error.code], [400, 'PROJECT_REQUIRED']);

  const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(root, 'project-')));
  let seen = null;
  let spawned = null;
  const ports = {
    resolveProjectRoot: () => projectRoot,
    projectAllowed: () => true,
    spawn: async (_cmd, _argv, opts) => { spawned = opts; return { code: 0, stdout: ' M a.js\n' }; },
    runGit: async (spawn, cwd, args) => (args[0] === 'status' ? spawn('git', args, { cwd }) : { code: 128, stdout: 'fatal: not a git repository' }),
    runStatusMeeting: async (run) => { seen = run; return { summary: 'Overall status: OK.', output: '[Moderator] hello', warnings: [], result: { overall: 'ok' } }; },
  };
  const ok = await post(member, { projectId: 'p1', args: {} }, ports);
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.body.taskId, ok.body.runner, ok.body.ok, ok.body.summary], ['meeting.repo_status', 'core-route', true, 'Overall status: OK.']);
  assert.equal(seen.userId, member);
  assert.equal(seen.projectRoot, projectRoot);
  assert.equal(await seen.deps.git(projectRoot, ['status', '--porcelain']), ' M a.js', 'stdout keeps its leading space and loses the trailing newline');
  assert.equal(spawned.cwd, projectRoot);
  assert.ok(spawned.signal instanceof AbortSignal, "the run's signal reaches the git process, so Stop ends it");
  assert.equal(await seen.deps.git(projectRoot, ['rev-parse', 'HEAD']), null, 'a failed git is null, never its error text');

  const picked = await post(member, { projectId: 'p1', args: { agents: ['code'], custom: ['Tests=extension/tests'] } }, ports);
  assert.equal(picked.status, 200);
  assert.deepEqual(seen.args, { agents: ['code'], custom: ['Tests=extension/tests'] });
  // The interactive meeting's arguments: a question, the agent the user picked, and the chat to save.
  const asked = await post(member, { projectId: 'p1', args: { ask: 'Code agent, status?', to: 'Code agent' } }, ports);
  assert.equal(asked.status, 200);
  assert.deepEqual(seen.args, { ask: 'Code agent, status?', to: 'Code agent' });
  const filed = await post(member, { projectId: 'p1', args: { file: ['You\thi', 'Code agent\tOK.'] } }, ports);
  assert.equal(filed.status, 200);
  assert.deepEqual(seen.args, { file: ['You\thi', 'Code agent\tOK.'] });
  for (const args of [
    { custom: ['x'.repeat(201)] }, { agents: Array.from({ length: 9 }, () => 'code') }, { other: 'x' },
    { ask: 'x'.repeat(1001) }, { ask: ['a list'] }, { to: 'x'.repeat(61) }, { file: ['x'.repeat(2101)] }, { file: Array.from({ length: 201 }, () => 'You\thi') },
  ]) {
    const bad = await post(member, { projectId: 'p1', args }, ports);
    assert.deepEqual([bad.status, bad.body.error.code], [400, 'VALIDATION_FAILED'], JSON.stringify(args).slice(0, 60));
  }

  const refused = await post(member, { projectId: 'p1', args: {} }, { ...ports, projectAllowed: () => false });
  assert.deepEqual([refused.status, refused.body.error.code], [403, 'project_not_allowed']);
});

test('a viewer cannot start the status meeting', async () => {
  const viewer = user('viewer');
  let ran = false;
  const out = await post(viewer, { projectId: 'p1', args: {} }, {
    resolveProjectRoot: () => root, projectAllowed: () => true, runStatusMeeting: async () => { ran = true; return {}; },
  });
  assert.equal(out.status, 403);
  assert.equal(ran, false);
});
