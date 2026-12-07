// Talk turns (startHostTalkTurn) under the same spend and load gates as an engine turn: the monthly USD cap,
// the session token cap, the global turn slots, and the usage they leave behind. The model call is a fake that
// meters through recordUsage the way providers/runtime.mjs does; no network happens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDb = path.join(__dirname, '_agent-v2-talk-limits-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }

const v2 = await import('../routes/agent-v2.mjs');
const { config } = await import('../core/config.mjs');
const { registerUser } = await import('../server/users.mjs');
const { getDb } = await import('../kb/db.mjs');
const { recordUsage } = await import('../kb/usage.mjs');
const { putRoute, getRoute } = await import('../kb/chat-route.mjs');
const { grant } = await import('./helpers/grant.mjs');

let seq = 0;
async function makeUser({ usdCapMonth = 0 } = {}) {
  seq += 1;
  const u = await registerUser(getDb(), { email: `talk-limits-${seq}@example.com`, password: 'CorrectHorseBattery', displayName: 't' });
  const userId = u.id ?? u.user?.id;
  grant(getDb(), userId, { teamRole: 'owner', maxMode: 'execute', usdCapMonth });
  return userId;
}

/** A fake model call that meters its usage the way runtime.mjs's meterUsage does (inside the turn's scope). */
function meteredStream({ inputTokens = 120, outputTokens = 30, costUsd = null, calls }) {
  return async (_prompt, { userId, onChunk }) => {
    calls.push(userId);
    recordUsage(getDb(), { userId, provider: 'anthropic', model: 'claude-haiku-4-5', source: 'api', inputTokens, outputTokens, costUsd });
    onChunk('Good to hear.');
    return 'Good to hear.';
  };
}

const talk = (args) => v2.startHostTalkTurn({ message: 'I went out today', onEvent: () => {}, ...args });

test('a talk turn over the monthly USD cap is refused USD_CAP and the model is never called', async () => {
  const userId = await makeUser({ usdCapMonth: 1 });
  recordUsage(getDb(), { userId, provider: 'anthropic', model: 'claude-haiku-4-5', costUsd: 5, inputTokens: 1, outputTokens: 1 });
  const calls = [];
  await assert.rejects(
    talk({ userId, chatSessionId: 'talk-usd', stream: meteredStream({ calls }) }),
    (e) => e.code === 'USD_CAP' && e.message === 'Monthly USD cap reached',
  );
  assert.equal(calls.length, 0);
});

test('a talk turn over the session token limit is refused SESSION_TOKEN_LIMIT with used and limit', async () => {
  const userId = await makeUser();
  process.env.LLMIDE_ROUTER = 'on'; process.env.LLMIDE_ROUTER_CAP = 'on';
  try {
    putRoute(getDb(), userId, 'talk-cap', { tokenLimit: 100, tokensUsed: 100 });
    const calls = [];
    await assert.rejects(
      talk({ userId, chatSessionId: 'talk-cap', stream: meteredStream({ calls }) }),
      (e) => e.code === 'SESSION_TOKEN_LIMIT' && e.details?.used === 100 && e.details?.limit === 100,
    );
    assert.equal(calls.length, 0);
  } finally { delete process.env.LLMIDE_ROUTER; delete process.env.LLMIDE_ROUTER_CAP; }
});

test('a talk turn with every global turn slot taken is refused BUSY and the model is never called', async () => {
  const userId = await makeUser();
  const releases = [];
  for (let i = 0; i < config.maxConcurrentTurns; i += 1) releases.push(await v2.holdTurnSlotForTests());
  try {
    const calls = [];
    await assert.rejects(
      talk({ userId, chatSessionId: 'talk-busy', queueMs: 0, stream: meteredStream({ calls }) }),
      (e) => e.code === 'BUSY',
    );
    assert.equal(calls.length, 0);
  } finally {
    for (const release of releases) release();
  }
  // With a slot free again the same chat talks.
  const calls = [];
  await talk({ userId, chatSessionId: 'talk-busy', queueMs: 0, stream: meteredStream({ calls }) });
  assert.equal(calls.length, 1);
});

test('a talk turn that is in progress on the same chat is refused TURN_IN_PROGRESS', async () => {
  const userId = await makeUser();
  let release;
  const first = talk({ userId, chatSessionId: 'talk-lock', stream: async (_p, o) => { await new Promise((r) => { release = r; }); o.onChunk('a'); return 'a'; } });
  await new Promise((r) => setImmediate(r));
  await assert.rejects(talk({ userId, chatSessionId: 'talk-lock', stream: meteredStream({ calls: [] }) }), (e) => e.code === 'TURN_IN_PROGRESS');
  release();
  await first;
});

test('a normal talk turn records its usage in the ledger and the session counter, under the project', async () => {
  const userId = await makeUser();
  process.env.LLMIDE_ROUTER = 'on'; process.env.LLMIDE_ROUTER_CAP = 'on';
  try {
    await talk({ userId, chatSessionId: 'talk-usage', projectId: 'p-talk', stream: meteredStream({ calls: [] }) });
    const row = getDb().prepare('SELECT input_tokens, output_tokens, project_id FROM usage_ledger WHERE user_id = ? ORDER BY ts DESC LIMIT 1').get(userId);
    assert.deepEqual({ ...row }, { input_tokens: 120, output_tokens: 30, project_id: 'p-talk' });
    assert.equal(getRoute(getDb(), userId, 'talk-usage')?.used?.in, 120, 'the session counter moved');
  } finally { delete process.env.LLMIDE_ROUTER; delete process.env.LLMIDE_ROUTER_CAP; }
});

test('the usage a talk turn records counts against the monthly cap for the next talk turn', async () => {
  const userId = await makeUser({ usdCapMonth: 1 });
  await talk({ userId, chatSessionId: 'talk-spend', stream: meteredStream({ calls: [], costUsd: 5 }) });
  await assert.rejects(talk({ userId, chatSessionId: 'talk-spend', stream: meteredStream({ calls: [] }) }), (e) => e.code === 'USD_CAP');
});
