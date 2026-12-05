import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCoreTask } from '../agents/task-runner.mjs';

const answer = { summary: 'Overall status: OK.', output: '[Moderator] hello', warnings: ['w'], result: { overall: 'ok' } };

test('meeting.repo_status runs the status meeting with the project folder and maps its answer', async () => {
  let seen = null;
  const deps = { git: async () => null, runStatusMeeting: async (run) => { seen = run; return answer; } };
  const out = await runCoreTask({ taskId: 'meeting.repo_status', userId: 'u1', projectRoot: '/p', args: { agents: ['code'] }, deps });
  assert.deepEqual(out, {
    taskId: 'meeting.repo_status', runner: 'core-route', ok: true,
    summary: 'Overall status: OK.', output: '[Moderator] hello', warnings: ['w'], result: { overall: 'ok' },
  });
  assert.equal(seen.userId, 'u1');
  assert.equal(seen.projectRoot, '/p');
  assert.deepEqual(seen.args, { agents: ['code'] });
  assert.equal(seen.deps, deps);
});

test('meeting.repo_status: a refusal is a failed run with its code, and a cancelled run never starts', async () => {
  const failing = { runStatusMeeting: async () => { throw Object.assign(new Error('The status meeting needs an open project.'), { code: 'PROJECT_REQUIRED' }); } };
  const out = await runCoreTask({ taskId: 'meeting.repo_status', userId: 'u1', projectRoot: null, args: {}, deps: failing });
  assert.deepEqual([out.ok, out.code, out.summary], [false, 'PROJECT_REQUIRED', 'The status meeting needs an open project.']);
  const ac = new AbortController();
  ac.abort();
  let ran = false;
  const cancelled = await runCoreTask({ taskId: 'meeting.repo_status', userId: 'u1', projectRoot: '/p', args: {}, signal: ac.signal, deps: { runStatusMeeting: async () => { ran = true; return answer; } } });
  assert.deepEqual([cancelled.ok, cancelled.code, ran], [false, 'cancelled', false]);
});
