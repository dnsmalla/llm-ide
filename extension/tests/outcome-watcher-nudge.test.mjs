// A nudge that lands while a background poll is in flight must not start a second permanent poll chain
// (outcome-watcher.mjs pollAndReschedule / nudgeOutcomePoller). Counted via the per-cycle
// `outcome_bg_poll_next` log line, which pollAndReschedule writes once per cycle.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-nudge-'));
process.env.LLMIDE_DB_PATH = path.join(dbDir, 'test.db');

const { startBackgroundOutcomePoller, stopBackgroundOutcomePoller, nudgeOutcomePoller } = await import('../agents/outcome-watcher.mjs');
const { closeDb } = await import('../kb/db.mjs');

const BASE = 5 * 60_000;
const CEILING = 60 * 60_000; // quiet cycles back off; the ceiling is past any armed delay
const flush = () => new Promise((r) => setImmediate(r));

test('a nudge during an in-flight poll leaves exactly one poll chain', async () => {
  let cycles = 0;
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    if (String(chunk).includes('outcome_bg_poll_next')) cycles += 1;
    return realWrite(chunk, ...rest);
  };
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    startBackgroundOutcomePoller();
    mock.timers.tick(BASE);           // first poll starts; it is awaiting its (empty) work
    nudgeOutcomePoller();             // lands while that poll is still in flight
    await flush();                    // the in-flight poll finishes and re-arms
    assert.equal(cycles, 1, 'one cycle completed');
    mock.timers.tick(CEILING);        // exactly one chain: one more poll
    await flush();
    assert.equal(cycles, 2, 'a duplicate chain would have polled twice here');
    mock.timers.tick(CEILING);
    await flush();
    assert.equal(cycles, 3);
  } finally {
    stopBackgroundOutcomePoller();
    mock.timers.reset();
    process.stdout.write = realWrite;
    closeDb();
    fs.rmSync(dbDir, { recursive: true, force: true });
  }
});
