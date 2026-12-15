// The legacy plan dispatcher and the shared Issue Generation engine must agree on meeting-plan issue identity.
// This pins both directions: a legacy GitHub create records the shared mapping; the legacy path reuses an issue
// already recorded by the new engine instead of creating a duplicate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDb = path.join(__dirname, '_plan-dispatch-mapping-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;

const db = await import('../kb/db.mjs');
const users = await import('../server/users.mjs');
const { dispatchPlan } = await import('../agents/dispatcher.mjs');
const { findMeetingPlanIssue, recordMeetingPlanIssue, claimMeetingPlanGroup } = await import('../kb/issue-source-links.mjs');
const { runIssuesGenerate } = await import('../agents/tasks/issues-generate.mjs');
let U;
function reset() {
  db.closeDb();
  for (const f of [tmpDb, `${tmpDb}-shm`, `${tmpDb}-wal`]) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } }
  db.getDb();
  U = users.registerUser(db.getDb(), { email: `dispatch-map-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`, password: 'CorrectHorseBattery', displayName: 'map' }).id;
}
function seed() {
  reset();
  db.savePlan(U, { id: 'plan1', title: 'Q3 plan', tasks: [{ id: 't1', title: 'Build API' }] });
}
function stubGithub() {
  const orig = globalThis.fetch;
  const state = { posts: 0 };
  globalThis.fetch = async () => {
    state.posts += 1;
    return new Response(JSON.stringify({ html_url: 'https://github.com/octo/repo/issues/7', number: 7, state: 'open' }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  };
  return { state, restore: () => { globalThis.fetch = orig; } };
}

test('a legacy GitHub dispatch records the shared meeting-plan mapping', async () => {
  seed();
  const fetchStub = stubGithub();
  try {
    const res = await dispatchPlan(U, { planId: 'plan1', target: 'github', taskIds: ['t1'], config: { repo: 'octo/repo', token: 't' } });
    assert.equal(res.results[0].status, 'ok');
    assert.deepEqual(findMeetingPlanIssue(U, 'github', 'octo/repo', 'plan1', 't1'), { issueNumber: 7, issueUrl: 'https://github.com/octo/repo/issues/7' });
    assert.equal(fetchStub.state.posts, 1);
  } finally { fetchStub.restore(); }
});

test('the legacy path reuses an issue already filed by the new engine', async () => {
  seed();
  recordMeetingPlanIssue(U, 'github', 'octo/repo', 'plan1', 't1', 42, 'https://github.com/octo/repo/issues/42');
  const orig = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = async () => { posts += 1; throw new Error('the legacy dispatcher should not call the provider'); };
  try {
    const res = await dispatchPlan(U, { planId: 'plan1', target: 'github', taskIds: ['t1'], config: { repo: 'octo/repo', token: 't' } });
    assert.equal(posts, 0);
    assert.equal(res.results[0].status, 'ok');
    assert.equal(res.results[0].number, 42);
    assert.equal(db.getTaskById(U, 't1').meta.dispatched.url, 'https://github.com/octo/repo/issues/42');
  } finally { globalThis.fetch = orig; }
});

test('the new engine reuses an issue filed by the legacy dispatcher', async () => {
  seed();
  const fetchStub = stubGithub();
  try {
    await dispatchPlan(U, { planId: 'plan1', target: 'github', taskIds: ['t1'], config: { repo: 'octo/repo', token: 't' } });
  } finally { fetchStub.restore(); }
  let creates = 0;
  let updates = 0;
  const out = await runIssuesGenerate({
    userId: U, projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'octo/repo', source: 'plan-tasks', planId: 'plan1' },
    deps: {
      isOnBoard: async () => true,
      getToken: async () => 't',
      writePlan: async () => {},
      createIssue: async () => { creates += 1; return { status: 200, number: 99, body: { url: 'https://example.test/99', deduped: false } }; },
      updateIssue: async () => { updates += 1; return { status: 200, body: { ok: true } }; },
    },
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(creates, 0, 'the new engine must not create a second issue');
  assert.equal(updates, 0, 'a legacy bridge row must preserve the guardrail-reviewed body');
});

test('an in-flight Issue Generation claim blocks a legacy duplicate', async () => {
  seed();
  assert.equal(claimMeetingPlanGroup(U, 'github', 'octo/repo', 'plan1', 't1'), 'claimed');
  const orig = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = async () => { posts += 1; throw new Error('no provider call expected'); };
  try {
    const res = await dispatchPlan(U, { planId: 'plan1', target: 'github', taskIds: ['t1'], config: { repo: 'octo/repo', token: 't' } });
    assert.equal(posts, 0);
    assert.equal(res.results[0].status, 'skipped');
    assert.match(res.results[0].reason, /in progress/);
  } finally { globalThis.fetch = orig; }
});

test('existing legacy meta.dispatched backfills the shared mapping', async () => {
  seed();
  const fetchStub = stubGithub();
  try {
    await dispatchPlan(U, { planId: 'plan1', target: 'github', taskIds: ['t1'], config: { repo: 'octo/repo', token: 't' } });
  } finally { fetchStub.restore(); }
  db.getDb().prepare("DELETE FROM issue_source_links WHERE user_id = ? AND provider = 'github' AND repo = 'octo/repo'").run(U);
  assert.equal(findMeetingPlanIssue(U, 'github', 'octo/repo', 'plan1', 't1'), null);
  let creates = 0;
  const out = await runIssuesGenerate({
    userId: U, projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'octo/repo', source: 'plan-tasks', planId: 'plan1' },
    deps: {
      isOnBoard: async () => true,
      getToken: async () => 't',
      writePlan: async () => {},
      createIssue: async () => { creates += 1; return { status: 200, number: 99, body: { url: 'https://example.test/99', deduped: false } }; },
      updateIssue: async () => ({ status: 200, body: { ok: true } }),
    },
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(creates, 0, 'the old dispatched issue must be reused');
  assert.deepEqual(findMeetingPlanIssue(U, 'github', 'octo/repo', 'plan1', 't1'), { issueNumber: 7, issueUrl: 'https://github.com/octo/repo/issues/7' });
});

test('a repeat legacy dispatch is skipped and does not rewrite meta.dispatched', async () => {
  seed();
  const fetchStub = stubGithub();
  try {
    const first = await dispatchPlan(U, { planId: 'plan1', target: 'github', taskIds: ['t1'], config: { repo: 'octo/repo', token: 't' } });
    const at = db.getTaskById(U, 't1').meta.dispatched.dispatchedAt;
    const second = await dispatchPlan(U, { planId: 'plan1', target: 'github', taskIds: ['t1'], config: { repo: 'octo/repo', token: 't' } });
    assert.equal(first.results[0].status, 'ok');
    assert.equal(second.results[0].status, 'skipped');
    assert.equal(fetchStub.state.posts, 1);
    assert.equal(db.getTaskById(U, 't1').meta.dispatched.dispatchedAt, at);
  } finally { fetchStub.restore(); }
});
