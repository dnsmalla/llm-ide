// An agent task's spend is carried from the agent port to the core answer, so the desktop scheduler can count it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCoreTask } from '../agents/task-runner.mjs';

test('an agent task answer carries the costUsd its port reports', async () => {
  const out = await runCoreTask({
    taskId: 'review.code',
    userId: 'u1',
    projectRoot: '/p',
    args: {},
    deps: { runAgent: async () => ({ ok: true, summary: 'No findings.', output: 'No findings.', costUsd: 0.42 }) },
  });
  assert.equal(out.ok, true);
  assert.equal(out.costUsd, 0.42);
});

test('an agent task whose port reports no cost has no costUsd field', async () => {
  for (const cost of [undefined, null, Number.NaN, '0.4']) {
    const out = await runCoreTask({
      taskId: 'review.code',
      userId: 'u1',
      projectRoot: '/p',
      args: {},
      deps: { runAgent: async () => ({ ok: true, summary: 'ok', output: 'ok', costUsd: cost }) },
    });
    assert.equal(Object.hasOwn(out, 'costUsd'), false, String(cost));
  }
});
