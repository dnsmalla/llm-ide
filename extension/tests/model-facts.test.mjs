// Model facts (P2-T1): the SDK's per-model context window and max output tokens, recorded install-wide.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDb = path.join(__dirname, '_model-facts-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
process.env.LLMIDE_LOG_FILE = 'none';
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }

const { normalizeModelUsage } = await import('../llm_agent/sdk/engine.mjs');
const { recordModelFacts, getModelFacts, listModelFacts } = await import('../kb/model-facts.mjs');
const { getDb } = await import('../kb/db.mjs');
getDb();

after(() => { for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } } });

const row = (model, contextWindow, maxOutputTokens) => ({ model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, contextWindow, maxOutputTokens });

test('normalizeModelUsage carries the two limits and guards bad values', () => {
  const [a, b, c] = normalizeModelUsage({
    a: { contextWindow: 200000, maxOutputTokens: 64000 },
    b: { contextWindow: -1, maxOutputTokens: 'x' },
    c: { inputTokens: 5 },
  });
  assert.deepEqual([a.contextWindow, a.maxOutputTokens], [200000, 64000]);
  assert.deepEqual([b.contextWindow, b.maxOutputTokens], [0, 0]);
  assert.deepEqual([c.contextWindow, c.maxOutputTokens], [0, 0]);
});

test('recordModelFacts inserts, skips an unchanged repeat, and updates a change', () => {
  assert.equal(recordModelFacts([row('m-1', 200000, 64000)], 1000), 1);
  assert.equal(recordModelFacts([row('m-1', 200000, 64000)], 2000), 0, 'same values: no write');
  assert.equal(recordModelFacts([row('m-1', 1000000, 64000)], 3000), 1, 'changed window: updated');
  assert.deepEqual(getModelFacts('m-1'), { contextWindow: 1000000, maxOutputTokens: 64000, updatedAt: 3000 });
});

test('a row already stored is not rewritten by a fresh process (no in-memory entry)', () => {
  getDb().prepare("INSERT INTO model_facts (model, context_window, max_output_tokens, updated_at) VALUES ('m-db', 10, 5, 1)").run();
  assert.equal(recordModelFacts([row('m-db', 10, 5)], 9), 0);
  assert.equal(getModelFacts('m-db').updatedAt, 1);
});

test('zero, negative, fractional or missing limits and empty or 200-char names are ignored', () => {
  const before = listModelFacts().length;
  const long = 'x'.repeat(200);
  const written = recordModelFacts([
    row('bad-zero', 0, 5),
    row('bad-neg', 10, -5),
    row('bad-frac', 10.5, 5),
    { model: 'bad-missing', inputTokens: 1 },
    row('', 10, 5),
    row(long, 10, 5),
    null,
  ], 1);
  assert.equal(written, 0);
  assert.equal(listModelFacts().length, before);
  assert.equal(getModelFacts('bad-zero'), null);
});

test('a zero limit never overwrites a stored fact; a 1M variant is its own row; usageOnly drops the limits', async () => {
  const { usageOnly } = await import('../llm_agent/sdk/engine.mjs');
  recordModelFacts([{ model: 'claude-keep-1', contextWindow: 200000, maxOutputTokens: 64000 }]);
  recordModelFacts([{ model: 'claude-keep-1', contextWindow: 0, maxOutputTokens: 0 }]);
  assert.equal(getModelFacts('claude-keep-1').contextWindow, 200000);
  recordModelFacts([{ model: 'claude-keep-1[1m]', contextWindow: 1000000, maxOutputTokens: 64000 }]);
  assert.deepEqual([getModelFacts('claude-keep-1').contextWindow, getModelFacts('claude-keep-1[1m]').contextWindow], [200000, 1000000]);
  const [row] = usageOnly([{ model: 'm', inputTokens: 3, contextWindow: 1, maxOutputTokens: 2 }]);
  assert.deepEqual(row, { model: 'm', inputTokens: 3 });
});

test('values above the sanity ceilings are ignored, not clamped', () => {
  assert.equal(recordModelFacts([row('huge-ctx', 10_000_001, 5)], 1), 0);
  assert.equal(recordModelFacts([row('huge-out', 10, 1_000_001)], 1), 0);
  assert.equal(getModelFacts('huge-ctx'), null);
  assert.equal(getModelFacts('huge-out'), null);
  assert.equal(recordModelFacts([row('at-ceiling', 10_000_000, 1_000_000)], 1), 1, 'exactly at the ceiling is kept');
  assert.deepEqual(getModelFacts('at-ceiling'), { contextWindow: 10_000_000, maxOutputTokens: 1_000_000, updatedAt: 1 });
});

test('getModelFacts returns null for an unknown model; listModelFacts is sorted by model', () => {
  assert.equal(getModelFacts('nope'), null);
  const models = listModelFacts().map((r) => r.model);
  assert.deepEqual(models, [...models].sort());
  assert.ok(models.includes('m-1'));
});
