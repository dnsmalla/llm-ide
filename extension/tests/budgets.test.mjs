// Per-turn size budgets (llm_agent/sdk/budgets.mjs): the switch, the scaling
// from the model's context window, the clamps, and the fallbacks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { turnBudgets } from '../llm_agent/sdk/budgets.mjs';

// The default facts lookup opens the DB; keep it in a throwaway file.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDb = path.join(__dirname, '_budgets-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }

const ON = { LLMIDE_BUDGETS_FROM_MODEL: '1' };
const facts = (contextWindow) => () => ({ contextWindow, maxOutputTokens: 64_000, updatedAt: 0 });
const DEFAULTS = { inputChars: 150_000, promptChars: 120_000, toolOutputChars: 12_000, source: 'default' };

test('switch off: today\'s numbers even when the model has facts', () => {
  assert.deepEqual(turnBudgets('m', { facts: facts(1_000_000), env: {} }), DEFAULTS);
  assert.deepEqual(turnBudgets('m', { facts: facts(1_000_000), env: { LLMIDE_BUDGETS_FROM_MODEL: '0' } }), DEFAULTS);
  assert.deepEqual(turnBudgets('m', { facts: facts(1_000_000), env: { LLMIDE_BUDGETS_FROM_MODEL: 'true' } }), DEFAULTS, 'only the exact value 1 switches it on');
});

test('switch on, no facts for the model: defaults', () => {
  assert.deepEqual(turnBudgets('m', { facts: () => null, env: ON }), DEFAULTS);
});

test('switch on, facts lookup throws: defaults', () => {
  const boom = () => { throw new Error('db gone'); };
  assert.deepEqual(turnBudgets('m', { facts: boom, env: ON }), DEFAULTS);
});

test('switch on, no model (SDK account default): defaults without a lookup', () => {
  const calls = [];
  const spy = (m) => { calls.push(m); return { contextWindow: 1_000_000 }; };
  assert.deepEqual(turnBudgets(undefined, { facts: spy, env: ON }), DEFAULTS);
  assert.deepEqual(turnBudgets('', { facts: spy, env: ON }), DEFAULTS);
  assert.deepEqual(calls, []);
});

test('switch on, 200k window: exactly today\'s numbers, source model', () => {
  assert.deepEqual(turnBudgets('m', { facts: facts(200_000), env: ON }), { ...DEFAULTS, source: 'model' });
});

test('switch on, 1M window: scaled 5x, then capped at 500k chars and 48k tool output', () => {
  // input 150k*5 = 750k -> 500k; prompt 120k*5 = 600k -> 500k; tool 12k*5 = 60k -> 48k
  assert.deepEqual(turnBudgets('m', { facts: facts(1_000_000), env: ON }),
    { inputChars: 500_000, promptChars: 400_000, toolOutputChars: 48_000, source: 'model' });
});

test('switch on, 400k window: scaled 2x, under the caps', () => {
  // 300k, 240k, 24k
  assert.deepEqual(turnBudgets('m', { facts: facts(400_000), env: ON }),
    { inputChars: 300_000, promptChars: 240_000, toolOutputChars: 24_000, source: 'model' });
});

test('switch on, 100k window: never below today\'s numbers (floor)', () => {
  assert.deepEqual(turnBudgets('m', { facts: facts(100_000), env: ON }), { ...DEFAULTS, source: 'model' });
});

test('switch on, a nonsense window is ignored: defaults', () => {
  for (const cw of [0, -5, 1.5, '200000', null]) {
    assert.deepEqual(turnBudgets('m', { facts: () => ({ contextWindow: cw }), env: ON }), DEFAULTS, `window ${cw}`);
  }
});
