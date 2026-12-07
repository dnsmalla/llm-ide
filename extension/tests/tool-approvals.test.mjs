import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDb = path.join(__dirname, '_tool-approvals-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }

// No code writes this table any more (rules replaced Always Allow); rows from older installs are seeded by hand.
const { getDb } = await import('../kb/db.mjs');
const setAlwaysAllow = (userId, tool) => getDb().prepare('INSERT OR IGNORE INTO tool_approvals (user_id, tool_name) VALUES (?, ?)').run(userId, tool);
const hasAlwaysAllow = (userId, tool) => !!getDb().prepare('SELECT 1 FROM tool_approvals WHERE user_id = ? AND tool_name = ?').get(userId, tool);

// Revocation of standing approvals that older installs still hold.

test('listAlwaysAllow reports the grants with their timestamps, per user', async () => {
  const { registerUser } = await import('../server/users.mjs');
  const { listAlwaysAllow } = await import('../kb/tool-approvals.mjs');
  const u = registerUser(getDb(), { email: 'toolapprovals5@example.com', password: 'CorrectHorseBattery', displayName: 't' });
  const other = registerUser(getDb(), { email: 'toolapprovals6@example.com', password: 'CorrectHorseBattery', displayName: 'o' });
  assert.deepEqual(listAlwaysAllow(u.id), [], 'no grants to start');
  setAlwaysAllow(u.id, 'run-bash');
  setAlwaysAllow(other.id, 'task-create');
  const mine = listAlwaysAllow(u.id);
  assert.deepEqual(mine.map((a) => a.toolName), ['run-bash'], 'only this user\'s grants');
  assert.match(mine[0].grantedAt, /^\d{4}-\d{2}-\d{2}T/, 'grantedAt is an ISO timestamp');
});

test('clearAlwaysAllow revokes exactly one tool and reports whether it removed anything', async () => {
  const { registerUser } = await import('../server/users.mjs');
  const { clearAlwaysAllow } = await import('../kb/tool-approvals.mjs');
  const u = registerUser(getDb(), { email: 'toolapprovals7@example.com', password: 'CorrectHorseBattery', displayName: 't' });
  setAlwaysAllow(u.id, 'run-bash');
  setAlwaysAllow(u.id, 'task-create');
  assert.equal(clearAlwaysAllow(u.id, 'run-bash'), true, 'reports the removal');
  assert.equal(hasAlwaysAllow(u.id, 'run-bash'), false, 'the grant is gone');
  assert.equal(hasAlwaysAllow(u.id, 'task-create'), true, 'the other grant survives');
  assert.equal(clearAlwaysAllow(u.id, 'run-bash'), false, 'revoking twice removes nothing the second time');
});

test('clearAlwaysAllow cannot revoke another user\'s grant', async () => {
  const { registerUser } = await import('../server/users.mjs');
  const { clearAlwaysAllow } = await import('../kb/tool-approvals.mjs');
  const u = registerUser(getDb(), { email: 'toolapprovals8@example.com', password: 'CorrectHorseBattery', displayName: 't' });
  const other = registerUser(getDb(), { email: 'toolapprovals9@example.com', password: 'CorrectHorseBattery', displayName: 'o' });
  setAlwaysAllow(other.id, 'run-bash');
  assert.equal(clearAlwaysAllow(u.id, 'run-bash'), false);
  assert.equal(hasAlwaysAllow(other.id, 'run-bash'), true, 'the owner keeps their grant');
});

test('clearAllAlwaysAllow revokes only the calling user\'s grants', async () => {
  const { registerUser } = await import('../server/users.mjs');
  const { clearAllAlwaysAllow, listAlwaysAllow } = await import('../kb/tool-approvals.mjs');
  const u = registerUser(getDb(), { email: 'toolapprovals10@example.com', password: 'CorrectHorseBattery', displayName: 't' });
  const other = registerUser(getDb(), { email: 'toolapprovals11@example.com', password: 'CorrectHorseBattery', displayName: 'o' });
  setAlwaysAllow(u.id, 'run-bash');
  setAlwaysAllow(u.id, 'task-create');
  setAlwaysAllow(other.id, 'run-bash');
  assert.equal(clearAllAlwaysAllow(u.id), 2, 'reports how many were removed');
  assert.deepEqual(listAlwaysAllow(u.id), []);
  assert.equal(hasAlwaysAllow(other.id, 'run-bash'), true, 'another user is untouched');
});
