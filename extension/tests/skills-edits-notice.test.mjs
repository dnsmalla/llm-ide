// A Central Skills update that set the user's edits aside leaves one lasting bell row.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-skills-notice-'));
process.env.LLMIDE_DB_PATH = path.join(root, 'kb.db');
process.env.LLMIDE_DATA_DIR = root;

const { closeDb } = await import('../kb/db.mjs');
const { closeAgentDb } = await import('../kb/agent-db.mjs');
const { listActivity } = await import('../kb/activity.mjs');
const { noteUpdateWarnings } = await import('../routes/extension-routes.mjs');

after(() => {
  closeAgentDb();
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

const SET_ASIDE = 'Your own edits in the Central Skills folder were set aside, not deleted. '
  + 'To bring them back, run "git stash pop" in that folder.';

test('an update whose result carries warnings writes exactly one row for that user', () => {
  noteUpdateWarnings('user-a', { ok: true, warnings: [SET_ASIDE] });
  const rows = listActivity('user-a', { limit: 50 }).filter((a) => a.kind === 'skills_edits_set_aside');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'Your edits in Central Skills were set aside');
  assert.equal(rows[0].detail.warnings, SET_ASIDE);
  assert.equal(listActivity('user-b', { limit: 50 }).length, 0, 'no row for another user');
});

test('an update without warnings writes no row', () => {
  noteUpdateWarnings('user-c', { ok: true });
  noteUpdateWarnings('user-c', { ok: true, warnings: [] });
  assert.equal(listActivity('user-c', { limit: 50 }).length, 0);
});
