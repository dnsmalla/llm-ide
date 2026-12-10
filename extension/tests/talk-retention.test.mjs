// Talk keeps one day (user decision 2026-12-10): the sweep deletes Talk sessions last used more than 24 h ago,
// never a normal chat, never a fresh Talk session, and skips one with a turn running. Temp DB only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDb = path.join(__dirname, '_talk-retention-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
for (const f of [tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`]) fs.rmSync(f, { force: true });
const db = await import('../kb/db.mjs');
const users = await import('../server/users.mjs');
const chats = await import('../kb/chat-sessions.mjs');
const { markTalkSession, getQuickChatId, setQuickChatId } = await import('../kb/host-api-devices.mjs');
const { sweepOldTalkSessions, TALK_KEEP_MS, purgeChat } = await import('../routes/lifecycle-routes.mjs');
const conn = db.getDb();
const U = users.registerUser(conn, { email: `tr-${Date.now()}@example.test`, password: 'CorrectHorseBattery', displayName: 't' }).id;
test.after(() => { db.closeDb(); for (const f of [tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`]) fs.rmSync(f, { force: true }); });

const NOW = Date.now();
const make = (title, { talk, ageMs }) => {
  const c = chats.createChatSession(U, { title, surface: 'any', mode: 'ask' });
  chats.appendChatMessage(U, c.id, { role: 'user', content: 'hello' });
  if (talk) markTalkSession(U, c.id);
  conn.prepare('UPDATE chat_sessions SET updated_at = ? WHERE id = ?').run((NOW - ageMs) / 1000, c.id);
  return c.id;
};

test('only Talk sessions older than one day are deleted; a busy one waits for the next sweep', () => {
  const oldTalk = make('old talk', { talk: true, ageMs: TALK_KEEP_MS + 60_000 });
  const busyTalk = make('busy talk', { talk: true, ageMs: TALK_KEEP_MS + 60_000 });
  const freshTalk = make('fresh talk', { talk: true, ageMs: TALK_KEEP_MS - 60_000 });
  const oldChat = make('old desktop chat', { talk: false, ageMs: 30 * TALK_KEEP_MS });
  setQuickChatId(U, oldTalk, null, 'talk');
  const purge = (u, id) => purgeChat(u, id, { isBusy: (_u, x) => x === busyTalk });
  assert.equal(sweepOldTalkSessions({ now: NOW, purge }), 1);
  assert.equal(chats.chatSessionExists(U, oldTalk), false, 'old Talk session deleted');
  assert.equal(chats.chatSessionExists(U, busyTalk), true, 'a turn is running: kept for the next sweep');
  assert.equal(chats.chatSessionExists(U, freshTalk), true, 'used within a day: kept');
  assert.equal(chats.chatSessionExists(U, oldChat), true, 'a normal chat is never touched');
  assert.equal(getQuickChatId(U, null, 'talk'), null, 'the phone\'s current Talk pointer no longer names a deleted chat');
  assert.equal(sweepOldTalkSessions({ now: NOW }), 1, 'next sweep: the no-longer-busy session goes');
  assert.equal(chats.chatSessionExists(U, busyTalk), false);
});

test('a failing delete is logged and does not stop the sweep', () => {
  make('a', { talk: true, ageMs: TALK_KEEP_MS + 1 });
  make('b', { talk: true, ageMs: TALK_KEEP_MS + 1 });
  const logs = [];
  let calls = 0;
  const purge = () => { calls += 1; if (calls === 1) throw new Error('disk'); return { busy: false }; };
  assert.equal(sweepOldTalkSessions({ now: NOW, purge, log: (...a) => logs.push(a.join(' ')) }), 1);
  assert.equal(calls, 2);
  assert.match(logs[0], /talk retention failed/);
});
