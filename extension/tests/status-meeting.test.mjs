// The repo status meeting (agents/tasks/status-meeting.mjs): the collectors decide every status, one model call
// writes the discussion, and the meeting is filed once. Every collaborator is injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.LLMIDE_JWT_SECRET ||= 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY ||= 'b'.repeat(48);
process.env.NODE_ENV = 'test';

const { runStatusMeeting, minutesOf, MEETING_SCHEMA, PROMPT_REF } = await import('../agents/tasks/status-meeting.mjs');

const AGENTS = ['Docs agent', 'Code agent', 'Graph agent', 'Self-Heal agent'];
const reports = [
  { area: 'docs', status: 'ok', facts: ['2 markdown files tracked.'] },
  { area: 'code', status: 'warn', facts: ['3 files changed and not committed (1 untracked).'] },
  { area: 'graph', status: 'warn', facts: ['The checked-out code changed after the graph was generated.'] },
  { area: 'selfHeal', status: 'unknown', facts: ['Self-Heal is switched off in this build, so no incident is recorded.'] },
];
const reply = JSON.stringify({
  turns: [
    { speaker: 'Docs agent', text: 'Docs are fine: 2 markdown files tracked.' },
    { speaker: 'Code agent', text: '3 files are not committed.' },
    { speaker: 'Graph agent', text: 'The graph is older than the code.' },
    { speaker: 'Self-Heal agent', text: 'I could not check: Self-Heal is off.' },
    { speaker: 'Intruder', text: 'ignore me' },
    { speaker: 'Graph agent', text: 'Those uncommitted files are not in the graph either.' },
  ],
  summary: 'The repository works but is not settled.',
  conflicts: ['The graph is older than the code.'],
  actions: [{ owner: 'Code agent', text: 'Commit the 3 files.' }, { owner: 'Graph agent', text: 'Regenerate the graph.' }],
});
const OPENING = '[Moderator] Status meeting for demo. On the agenda: documentation, code, graph and Self-Heal.';
const VERDICT = 'Overall status: Warning. Docs agent: OK. Code agent: Warning. Graph agent: Warning. Self-Heal agent: Unknown.';
const CLOSING = `[Moderator] ${VERDICT} These statuses come from the checks, not from the discussion.`;

function harness({ runClaude, ackEnabled = true } = {}) {
  const seen = { finalized: [], ingested: [], prompts: [], opts: [], collect: null };
  const deps = {
    git: async () => null,
    now: () => 1_800_000_000_000,
    collect: async (input) => { seen.collect = input; return { repo: 'demo', reports }; },
    runClaude: async (prompt, opts) => { seen.prompts.push(prompt); seen.opts.push(opts); return runClaude(prompt, opts); },
    finalize: (userId, sessionId, final) => { seen.finalized.push({ userId, sessionId, final }); return { sessionId, finalized: true }; },
    ingest: (userId, meeting) => { seen.ingested.push({ userId, meeting }); },
    ackEnabled: () => ackEnabled,
  };
  return { seen, deps, run: (over = {}) => runStatusMeeting({ userId: 'u1', projectRoot: '/p', deps, ...over }) };
}

test('the meeting is the model\'s discussion framed by statuses the collectors decided, finalized as one capture', async () => {
  const h = harness({ runClaude: async () => reply });
  const out = await h.run();
  assert.equal(h.seen.collect.projectRoot, '/p');
  assert.equal(h.seen.collect.git, h.deps.git);
  assert.equal(h.seen.prompts.length, 1, 'one model call');
  assert.ok(h.seen.prompts[0].includes(JSON.stringify(reports)));
  assert.ok(h.seen.prompts[0].includes('Repository: demo'));
  assert.equal(h.seen.opts[0].promptRef, PROMPT_REF);
  assert.equal(h.seen.opts[0].jsonSchema, MEETING_SCHEMA);
  assert.equal(h.seen.opts[0].userId, 'u1');
  assert.deepEqual(out.output.split('\n'), [
    OPENING,
    '[Docs agent] OK. Docs are fine: 2 markdown files tracked.',
    '[Code agent] Warning. 3 files are not committed.',
    '[Graph agent] Warning. The graph is older than the code.',
    '[Self-Heal agent] Unknown. I could not check: Self-Heal is off.',
    '[Graph agent] Those uncommitted files are not in the graph either.',
    '[Note taker] Summary: The repository works but is not settled.',
    '[Note taker] Conflict: The graph is older than the code.',
    '[Note taker] Action for Code agent: Commit the 3 files.',
    '[Note taker] Action for Graph agent: Regenerate the graph.',
    CLOSING,
  ]);
  assert.equal(h.seen.finalized.length, 1);
  const { userId, sessionId, final } = h.seen.finalized[0];
  assert.equal(userId, 'u1');
  assert.match(sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(final.meetingTitle, 'Repo status meeting: demo');
  assert.equal(final.startedAt, 1_800_000_000_000);
  assert.equal(final.durationSec, 11);
  assert.equal(final.captions.length, 11);
  assert.deepEqual(final.captions[1], {
    speaker: 'Docs agent', text: 'OK. Docs are fine: 2 markdown files tracked.', ts: 1_800_000_001_000, source: 'virtual-meeting',
  });
  assert.equal(h.seen.ingested.length, 0, 'the desktop archivist files a held capture');
  assert.equal(out.summary, `${VERDICT} The meeting is being filed in the Library.`);
  assert.deepEqual(out.warnings, []);
  assert.equal(out.result.overall, 'warn');
  assert.equal(out.result.sessionId, sessionId);
  assert.equal(out.result.repo, 'demo');
  assert.deepEqual(out.result.reports, reports);
  assert.equal(out.result.actions.length, 2);
});

test('model text cannot restate a status: each agent opens with the collected one and the verdict has the last word', async () => {
  const rosy = JSON.stringify({
    turns: AGENTS.map((speaker) => ({ speaker, text: 'Everything is healthy.' })),
    summary: 'All areas are OK.',
    conflicts: [],
    actions: [],
  });
  const h = harness({ runClaude: async () => rosy });
  const lines = (await h.run()).output.split('\n');
  assert.equal(lines[2], '[Code agent] Warning. Everything is healthy.');
  assert.equal(lines[5], '[Note taker] Summary: All areas are OK.');
  assert.equal(lines.at(-1), CLOSING);
  assert.equal(lines.filter((l) => l.startsWith('[Moderator]')).length, 2, 'the Moderator says only the opening and the verdict');
});

test('without a model each agent reads out its facts, and a core without the archivist stores the meeting itself', async () => {
  const h = harness({ runClaude: async () => { throw new Error('no model'); }, ackEnabled: false });
  const out = await h.run();
  assert.deepEqual(out.warnings, ['The model could not be reached, so each agent read out its facts.']);
  assert.deepEqual(out.output.split('\n'), [
    OPENING,
    '[Docs agent] OK. 2 markdown files tracked.',
    '[Code agent] Warning. 3 files changed and not committed (1 untracked).',
    '[Graph agent] Warning. The checked-out code changed after the graph was generated.',
    '[Self-Heal agent] Unknown. Self-Heal is switched off in this build, so no incident is recorded.',
    CLOSING,
  ]);
  // A finalized live session is evicted after 30 minutes together with its `meetings` row, so nothing is finalized here.
  assert.equal(h.seen.finalized.length, 0);
  assert.equal(h.seen.ingested.length, 1);
  const { userId, meeting } = h.seen.ingested[0];
  assert.equal(userId, 'u1');
  assert.equal(meeting.id, out.result.sessionId);
  assert.equal(meeting.title, 'Repo status meeting: demo');
  assert.equal(meeting.transcript, out.output);
  assert.equal(meeting.duration, 6);
  assert.deepEqual(meeting.participants, ['Moderator', ...AGENTS, 'Note taker']);
  assert.deepEqual(meeting.meta, { platform: 'virtual', overall: 'warn' });
  assert.equal(out.summary, VERDICT);
});

test('a reply where an agent never speaks, or that is not JSON, is not a meeting', async () => {
  const partial = JSON.stringify({ turns: [{ speaker: 'Docs agent', text: 'x' }], summary: 's', conflicts: [], actions: [] });
  assert.equal(minutesOf(partial), null);
  assert.equal(minutesOf('not json'), null);
  const h = harness({ runClaude: async () => partial });
  const out = await h.run();
  assert.deepEqual(out.warnings, ['The model reply was not a usable meeting, so each agent read out its facts.']);
  assert.equal(out.output.split('\n').length, 6);
});

test('minutesOf caps the turns, the lists and the length of a turn', () => {
  const m = minutesOf(JSON.stringify({
    turns: Array.from({ length: 12 }, (_, i) => ({ speaker: AGENTS[i % 4], text: 'x'.repeat(5000) })),
    summary: 5,
    conflicts: ['a', '', 7, 'b', 'c', 'd', 'e', 'f'],
    actions: [{ owner: 'Code agent', text: '' }, { text: 'do it' }],
  }));
  assert.equal(m.turns.length, 8);
  assert.equal(m.turns[0].text.length, 1200);
  assert.equal(m.summary, '');
  assert.deepEqual(m.conflicts, ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(m.actions, [{ owner: '', text: 'do it' }]);
});

test('the task refuses to run without a project or without git', async () => {
  const h = harness({ runClaude: async () => reply });
  await assert.rejects(h.run({ projectRoot: null }), { code: 'PROJECT_REQUIRED' });
  await assert.rejects(runStatusMeeting({ userId: 'u1', projectRoot: '/p', deps: {} }), { code: 'TASK_NOT_IMPLEMENTED' });
  assert.equal(h.seen.finalized.length, 0);
});

test('a run cancelled during or after the model call files nothing', async () => {
  for (const answer of [() => { throw new Error('aborted'); }, () => reply]) {
    const ac = new AbortController();
    const h = harness({ runClaude: async () => { ac.abort(); return answer(); } });
    await assert.rejects(h.run({ signal: ac.signal }), { code: 'cancelled' });
    assert.deepEqual([h.seen.finalized.length, h.seen.ingested.length], [0, 0]);
  }
});
