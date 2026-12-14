// The user's own Anthropic key failing must never fall through to the operator's claude CLI login or SerpAPI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
delete process.env.ANTHROPIC_API_KEY;
const tmpDb = path.join(path.dirname(fileURLToPath(import.meta.url)), '_web-search-fallback-test.db');
for (const f of [tmpDb, `${tmpDb}-shm`, `${tmpDb}-wal`]) fs.rmSync(f, { force: true });
process.env.LLMIDE_DB_PATH = tmpDb;

const db = await import('../kb/db.mjs');
const users = await import('../server/users.mjs');
const { setSecret } = await import('../server/vault.mjs');
const { handleWebSearch } = await import('../llm_agent/tools/handlers/web-search.mjs');

const U = users.registerUser(db.getDb(), {
  email: 'ws@example.com',
  password: 'CorrectHorseBattery',
  displayName: 'ws',
}).id;
const calls = [];
const search = {
  searchWebViaAnthropic: async () => {
    calls.push('api');
    throw new Error('Anthropic web tool 401');
  },
  searchWebViaCli: async () => {
    calls.push('cli');
    return { answer: 'from the operator', sources: [] };
  },
  searchWeb: async () => {
    calls.push('serp');
    return { results: [] };
  },
};

test('a failing user key returns its error and never reaches the CLI', async () => {
  setSecret(db.getDb(), U, 'claude.apiKey', 'sk-ant-user-key-000000000000');
  calls.length = 0;
  const r = await handleWebSearch({ query: 'x' }, { userId: U, search });
  assert.deepEqual(calls, ['api']);
  assert.match(r.error, /your Anthropic API key: Anthropic web tool 401/);
});

test('with no user key the CLI fallback still runs', async () => {
  const u2 = users.registerUser(db.getDb(), {
    email: 'ws2@example.com',
    password: 'CorrectHorseBattery',
    displayName: 'ws2',
  }).id;
  calls.length = 0;
  const r = await handleWebSearch({ query: 'x' }, { userId: u2, search });
  assert.deepEqual(calls, ['cli']);
  assert.equal(r.answer, 'from the operator');
});

test('the operator env key still falls back to the CLI when it fails', async () => {
  const u3 = users.registerUser(db.getDb(), {
    email: 'ws3@example.com',
    password: 'CorrectHorseBattery',
    displayName: 'ws3',
  }).id;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-operator-000000000000';
  try {
    calls.length = 0;
    const r = await handleWebSearch({ query: 'x' }, { userId: u3, search });
    assert.deepEqual(calls, ['api', 'cli']);
    assert.equal(r.answer, 'from the operator');
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});
