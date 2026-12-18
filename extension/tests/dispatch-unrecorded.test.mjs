// A Backlog ticket that was created but whose answer could not be read keeps its claim
// and leaves one bell row, so the user can find the ticket instead of seeing "already dispatched" forever.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-dispatch-unrecorded-'));
process.env.LLMIDE_DB_PATH = path.join(root, 'kb.db');
process.env.LLMIDE_DATA_DIR = root;

const db = await import('../kb/db.mjs');
const users = await import('../server/users.mjs');
const { dispatchPlan } = await import('../agents/dispatcher.mjs');
const { listActivity } = await import('../kb/activity.mjs');
const { closeAgentDb } = await import('../kb/agent-db.mjs');
const { claimMeetingPlanGroup } = await import('../kb/issue-source-links.mjs');

after(() => {
  closeAgentDb();
  db.closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

const BACKLOG_CONFIG = { space: 'team.backlog.com', projectId: 1, apiKey: 'bl_testkey', issueTypeId: 2 };

test('a Backlog 200 with a non-JSON body keeps the claim and writes exactly one dispatch_unrecorded row', async () => {
  const uid = users.registerUser(db.getDb(), {
    email: `unrecorded-${Date.now()}@example.com`, password: 'CorrectHorseBattery', displayName: 'unrecorded',
  }).id;
  db.savePlan(uid, { id: 'plan-bl', title: 'Plan', tasks: [{ id: 'tb1', title: 'Write docs', risk: 'low' }] });

  const orig = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = async () => {
    posts += 1;
    return new Response('<html>not json</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
  };
  try {
    const first = await dispatchPlan(uid, { planId: 'plan-bl', target: 'backlog', taskIds: ['tb1'], config: BACKLOG_CONFIG });
    assert.equal(first.results[0].status, 'error');
    assert.equal(posts, 1);
    // The claim is kept: a second attempt must not file the ticket again.
    const second = await dispatchPlan(uid, { planId: 'plan-bl', target: 'backlog', taskIds: ['tb1'], config: BACKLOG_CONFIG });
    assert.equal(second.results[0].status, 'skipped');
    assert.equal(posts, 1, 'no second POST');
  } finally {
    globalThis.fetch = orig;
  }

  const rows = listActivity(uid, { limit: 50 }).filter((a) => a.kind === 'dispatch_unrecorded');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'A Backlog ticket was created but its link could not be saved');
  assert.match(rows[0].detail.taskTitle, /Write docs/);
  assert.doesNotMatch(JSON.stringify(rows[0]), /bl_testkey|not json/, 'no token or provider text in the row');
});

test('a GitHub 201 with a non-JSON body keeps the claim and marks the shared mapping filed', async () => {
  const uid = users.registerUser(db.getDb(), {
    email: `unrecorded-gh-${Date.now()}@example.com`, password: 'CorrectHorseBattery', displayName: 'unrecorded-gh',
  }).id;
  db.savePlan(uid, { id: 'plan-gh', title: 'Plan', tasks: [{ id: 'tg1', title: 'Ship it', risk: 'low' }] });
  const config = { repo: 'octo/repo', token: 'gh_testtoken' };

  const orig = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = async () => {
    posts += 1;
    return new Response('<html>not json</html>', { status: 201, headers: { 'Content-Type': 'text/html' } });
  };
  try {
    const first = await dispatchPlan(uid, { planId: 'plan-gh', target: 'github', taskIds: ['tg1'], config });
    assert.equal(first.results[0].status, 'error');
    assert.equal(posts, 1);
    const second = await dispatchPlan(uid, { planId: 'plan-gh', target: 'github', taskIds: ['tg1'], config });
    assert.equal(second.results[0].status, 'skipped');
    assert.equal(posts, 1, 'no second POST');
  } finally {
    globalThis.fetch = orig;
  }

  // Age every claim past ISSUE_CLAIM_STALE_MS: a filed mapping must still refuse a new claim.
  db.getDb().prepare('UPDATE issue_source_links SET created_at = ? WHERE user_id = ?').run('2000-01-01T00:00:00.000Z', uid);
  assert.equal(claimMeetingPlanGroup(uid, 'github', 'octo/repo', 'plan-gh', 'tg1'), 'filed');

  const rows = listActivity(uid, { limit: 50 }).filter((a) => a.kind === 'dispatch_unrecorded');
  assert.equal(rows.length, 1);
  assert.doesNotMatch(JSON.stringify(rows[0]), /gh_testtoken|not json/, 'no token or provider text in the row');
});

test('a Linear 200 with a non-JSON body keeps the claim and writes exactly one dispatch_unrecorded row', async () => {
  const uid = users.registerUser(db.getDb(), {
    email: `unrecorded-lin-${Date.now()}@example.com`, password: 'CorrectHorseBattery', displayName: 'unrecorded-lin',
  }).id;
  db.savePlan(uid, { id: 'plan-lin', title: 'Plan', tasks: [{ id: 'tl1', title: 'Triage bugs', risk: 'low' }] });
  const config = { teamId: 'team-1', apiKey: 'lin_testkey' };

  const orig = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = async () => {
    posts += 1;
    return new Response('<html>not json</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
  };
  try {
    const first = await dispatchPlan(uid, { planId: 'plan-lin', target: 'linear', taskIds: ['tl1'], config });
    assert.equal(first.results[0].status, 'error');
    assert.equal(posts, 1);
    const second = await dispatchPlan(uid, { planId: 'plan-lin', target: 'linear', taskIds: ['tl1'], config });
    assert.equal(second.results[0].status, 'skipped');
    assert.equal(posts, 1, 'no second POST');
  } finally {
    globalThis.fetch = orig;
  }

  const rows = listActivity(uid, { limit: 50 }).filter((a) => a.kind === 'dispatch_unrecorded');
  assert.equal(rows.length, 1);
  assert.doesNotMatch(JSON.stringify(rows[0]), /lin_testkey|not json/, 'no token or provider text in the row');
});
