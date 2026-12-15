import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runIssuesGenerate } from '../agents/tasks/issues-generate.mjs';
import { runCoreTask } from '../agents/task-runner.mjs';

const PLAN = `# Plan Director
## Areas
### A1 Auth (goal: G1 · status: 0/2 tasks done)
#### A1.F1 src/auth.js
- [ ] A1.F1.1 \`login()\` — reject expired sessions. Done when: an expired session is rejected.
- [ ] A1.F1.2 \`logout()\` — clear the refresh token. Done when: no refresh token remains.
### A2 Billing (status: 0/2 tasks done)
#### A2.F1 src/billing.js
- [ ] A2.F1.1 \`charge()\` — reject negative amounts. Done when: a negative amount is rejected.
#### A2.F2 src/invoice.js
- [ ] A2.F2.1 \`render()\` — show the tax line. Done when: an invoice shows the tax line.
### A3 Search (status: proposed)
#### A3.F1 src/search.js
- [ ] A3.F1.1 \`search()\` — add indexing. Done when: new documents are found.
`;

function harness({ board = true, linkFails = false, linkUnsupported = false, plan = PLAN } = {}) {
  const mapping = new Map();
  const created = [];
  const links = [];
  const updates = [];
  let next = 1;
  const keyOf = (k) => `${k.sourceRef}\0${k.textHash}`;
  const d = {
    readPlan: async () => plan,
    readMeetingPlan: async () => ({ id: 'plan1', title: 'Meeting plan', tasks: [{ id: 't1', title: 'Build API', description: 'Add the endpoint', status: 'planned', files: ['src/api.js'], symbols: ['build()'] }] }),
    writePlan: async () => {},
    isOnBoard: async () => board,
    getToken: async () => 't',
    findLink: (_u, k) => mapping.get(keyOf(k)) ?? null,
    claimLink: (_u, k, { now, contentHash = null }) => {
      const prev = mapping.get(keyOf(k));
      if (prev?.status === 'filed') return 'filed';
      mapping.set(keyOf(k), { status: 'pending', createdAt: now, issueNumber: null, issueUrl: null, contentHash });
      return 'claimed';
    },
    completeLink: (_u, k, { issueNumber, issueUrl, contentHash = null }) => { mapping.set(keyOf(k), { status: 'filed', createdAt: 'x', issueNumber, issueUrl, contentHash }); },
    releaseLink: (_u, k) => { mapping.delete(keyOf(k)); },
    createIssue: async (w) => {
      created.push(w);
      const number = next++;
      return { status: 200, number, body: { id: number * 10, url: `https://example.test/${number}`, deduped: false } };
    },
    linkIssue: async (w) => {
      links.push(w);
      if (linkFails) return { status: 502, body: { error: { code: 'PROVIDER_ERROR', message: 'link failed' } } };
      if (linkUnsupported) return { status: 409, body: { error: { code: 'PROVIDER_UNSUPPORTED', message: 'old GitLab' } } };
      return { status: 200, body: { ok: true, alreadyLinked: false } };
    },
    verifyLink: async () => ({ status: 200, body: { ok: true, alreadyLinked: true, verified: true } }),
    updateIssue: async (w) => { updates.push(w); return { status: 200, body: { ok: true } }; },
  };
  return { d, mapping, created, links, updates };
}

test('creates issue groups, keeps proposed areas out, and links multi-file children', async () => {
  const { d, mapping, created, links } = harness();
  const out = await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' }, deps: d });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.created, 4, 'A1 single + A2 parent + two A2 children');
  assert.deepEqual(out.issues, [1, 2, 3, 4]);
  assert.equal(out.linked, 2);
  assert.equal(created.some((w) => w.title.includes('Search')), false, 'proposed area is never filed');
  assert.deepEqual(links.map((l) => [l.parentNumber, l.childNumber]), [[2, 3], [2, 4]]);
  assert.ok([...mapping.keys()].some((k) => k.includes('#task:A1.F1.1')), 'the durable map records the function task');
  assert.ok([...mapping.keys()].some((k) => k.includes('#task:A2.F1.1')), 'tasks in the multi-file area map too');
  assert.equal(created[0].title, 'src/auth.js — Auth');
  assert.match(created[0].body, /A1\.F1\.1/);
});

test('a rerun uses the durable source links and does not create the same group twice', async () => {
  const { d, created, links } = harness();
  await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' }, deps: d });
  const again = await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' }, deps: d });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.created, 0);
  assert.equal(again.skipped, 4);
  assert.equal(created.length, 4, 'no second create');
  assert.equal(links.length, 4, 'relinking is attempted; both providers make it idempotent');
  assert.equal(again.issues.length, 0);
});

test('a missing Done when check blocks publishing before any create', async () => {
  const d = {
    readPlan: async () => `### A1 Auth (status: 0/1 tasks done)\n#### A1.F1 src/a.js\n- [ ] A1.F1.1 \`go()\` — do it.\n`,
    isOnBoard: async () => true, getToken: async () => 't', findLink: () => null, claimLink: () => 'claimed',
    completeLink: () => {}, releaseLink: () => {}, createIssue: async () => { throw new Error('must not create'); }, linkIssue: async () => { throw new Error('must not link'); },
  };
  const out = await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' }, deps: d });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'ISSUE_PLAN_INVALID');
  assert.equal(out.created, 0);
});

test('a repository not on the board is refused before the plan is read or a provider called', async () => {
  const { d, created } = harness({ board: false });
  let read = false;
  d.readPlan = async () => { read = true; return PLAN; };
  const out = await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' }, deps: d });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'REPO_NOT_ALLOWED');
  assert.equal(read, false);
  assert.equal(created.length, 0);
});

test('a link failure leaves the create mapped so the next run retries the link instead of creating again', async () => {
  const first = harness({ linkFails: true });
  const out = await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' }, deps: first.d });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'PROVIDER_ERROR');
  assert.equal(out.created, 3, 'parent plus two children were created before the second link failed');
  const second = harness();
  second.mapping = first.mapping;
  // The real mapping is shared; this harness starts with empty links but reuses the same create map.
  second.d.findLink = (_u, k) => first.mapping.get(`${k.sourceRef}\0${k.textHash}`) ?? null;
  second.d.claimLink = (_u, k, { now }) => {
    const prev = first.mapping.get(`${k.sourceRef}\0${k.textHash}`);
    if (prev?.status === 'filed') return 'filed';
    first.mapping.set(`${k.sourceRef}\0${k.textHash}`, { status: 'pending', createdAt: now, issueNumber: null, issueUrl: null });
    return 'claimed';
  };
  second.d.completeLink = (_u, k, v) => { first.mapping.set(`${k.sourceRef}\0${k.textHash}`, { status: 'filed', createdAt: 'x', ...v }); };
  second.d.updateIssue = async () => ({ status: 200, body: { ok: true } });
  const again = await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' }, deps: second.d });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.created, 1, 'only the child the first run never reached is created');
  assert.equal(again.skipped, 3);
  assert.equal(second.links.length, 2, 'the two children are relinked, not recreated');
});

test('the registry task reaches the issue generation adapter', async () => {
  let got = null;
  const out = await runCoreTask({
    taskId: 'issues.generate', userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' },
    deps: { runIssuesGenerate: async (ctx) => { got = ctx; return { ok: true, summary: 'Created 2 issues; linked 1 child issue; 0 left for the next run.', created: 2, skipped: 0, deferred: 0, linked: 1, issues: [1, 2] }; } },
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.runner, 'core-route');
  assert.equal(got.projectRoot, '/tmp/p');
  assert.deepEqual(got.args, { provider: 'github', repo: 'o/r' });
  assert.match(out.summary, /Created 2 issues/);
});

test('a missing provider relationship fails the verify pass after creating issues', async () => {
  const { d } = harness();
  d.verifyLink = async () => ({ status: 409, body: { error: { code: 'LINK_MISSING', message: 'The parent link is missing.' } } });
  const out = await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' }, deps: d });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'LINK_MISSING');
  assert.equal(out.created, 4, 'all issues were created before the readback failed');
});

test('preview writes the issue plan and does not read the board, token or provider', async () => {
  const { d, created, mapping } = harness();
  let board = false, token = false;
  let written = null;
  d.writePlan = async (_root, plan) => { written = plan; };
  d.isOnBoard = async () => { board = true; return true; };
  d.getToken = async () => { token = true; return 't'; };
  const out = await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r', mode: 'preview' }, deps: d });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.preview, true);
  assert.equal(out.created, 0);
  assert.equal(created.length, 0);
  assert.equal(mapping.size, 0);
  assert.equal(board, false);
  assert.equal(token, false);
  assert.equal(written.summary.groups, 4);
});

test('a changed plan group updates the existing issue instead of leaving a stale body', async () => {
  const h = harness();
  await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' }, deps: h.d });
  h.d.readPlan = async () => PLAN.replace('reject expired sessions', 'reject expired sessions and invalidate the cache');
  const out = await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' }, deps: h.d });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.created, 0);
  assert.ok(out.updated >= 1);
  assert.ok(h.updates.some((w) => w.number === 1 && /invalidate the cache/.test(w.body)));
});

test('a GitLab without work-item hierarchy keeps the local mapping and succeeds', async () => {
  const { d, created } = harness({ linkUnsupported: true });
  const out = await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'gitlab', repo: 'g/sub/p' }, deps: d });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.created, 4);
  assert.equal(out.linked, 0);
  assert.equal(out.fallback, 2);
  assert.equal(out.verified, 0);
  assert.equal(created.length, 4);
});

test('meeting plan tasks can use the same publisher and mapping engine', async () => {
  const { d, created, mapping } = harness();
  const out = await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r', source: 'plan-tasks', planId: 'plan1' }, deps: d });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.created, 1);
  assert.equal(created[0].title, 'Build API');
  assert.ok([...mapping.keys()].some((k) => k.includes('#task:t1')), 'the meeting task is durably mapped');
  assert.ok([...mapping.keys()].some((k) => k.includes('meeting-plan:plan1#issue:task:t1')), 'the meeting group has its own plan namespace');
});

test('a meeting-plan preview does not seed legacy issue links', async () => {
  const { d } = harness();
  let seeded = 0;
  d.writePlan = async () => {};
  d.readMeetingPlan = async () => ({ id: 'plan1', title: 'Meeting plan', tasks: [{ id: 't1', title: 'Build API', description: 'x', status: 'planned', meta: { dispatched: { provider: 'github', number: 7, url: 'https://github.com/o/r/issues/7' } } }] });
  d.recordLegacyMeetingIssue = async () => { seeded += 1; };
  const out = await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r', source: 'plan-tasks', planId: 'plan1', mode: 'preview' }, deps: d });
  assert.equal(out.preview, true, JSON.stringify(out));
  assert.equal(seeded, 0);
});

test('a stale pending task row from a crashed claim gets its issue number', async () => {
  const { d, mapping } = harness();
  await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' }, deps: d });
  const taskKey = [...mapping.keys()].find((k) => k.includes('#task:A1.F1.1'));
  mapping.set(taskKey, { status: 'pending', createdAt: '2000-01-01T00:00:00.000Z', issueNumber: null, issueUrl: null, contentHash: null });
  await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' }, deps: d });
  assert.equal(mapping.get(taskKey).status, 'filed');
  assert.equal(mapping.get(taskKey).issueNumber, 1);
});
