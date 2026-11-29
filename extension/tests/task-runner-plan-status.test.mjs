import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCoreTask } from '../agents/task-runner.mjs';

// The real poller's shape (agents/outcome-watcher.mjs refreshAllOutcomes).
const pollerSummary = (pollCount, pollErroredCount, changedCount) => ({ pollCount, pollErroredCount, changedCount, durationMs: 1, byState: {}, polled: [] });

const run = (summary) => runCoreTask({
  taskId: 'updatePlanStatus',
  userId: 'u1',
  projectRoot: '/p',
  args: {},
  deps: {
    refreshAllOutcomes: async () => summary,
    runLoopAgent: async () => { throw new Error('no model'); },
  },
});

test('plan.status refreshes outcomes and makes no model call', async () => {
  const out = await run(pollerSummary(3, 0, 1));
  assert.equal(out.ok, true);
  assert.equal(out.runner, 'core-route');
  assert.equal(out.summary, 'Refreshed 3 outcome(s), 1 changed.');
});

test('plan.status names polls that failed', async () => {
  const out = await run(pollerSummary(3, 1, 0));
  assert.equal(out.ok, true);
  assert.match(out.summary, /1 could not be checked/);
});

test('plan.status fails when every poll failed', async () => {
  const out = await run(pollerSummary(2, 2, 0));
  assert.equal(out.ok, false);
  assert.equal(out.code, 'POLL_FAILED');
});

test('plan.status with nothing dispatched is a success', async () => {
  const out = await run(pollerSummary(0, 0, 0));
  assert.equal(out.ok, true);
  assert.equal(out.summary, 'Refreshed 0 outcome(s), 0 changed.');
});
