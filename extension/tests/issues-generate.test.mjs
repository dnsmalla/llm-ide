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

function harness({ board = true, linkFails = false } = {}) {
  const mapping = new Map();
  const created = [];
  const links = [];
  let next = 1;
  const keyOf = (k) => `${k.sourceRef}\0${k.textHash}`;
  const d = {
    readPlan: async () => PLAN,
    isOnBoard: async () => board,
    getToken: async () => 't',
    findLink: (_u, k) => mapping.get(keyOf(k)) ?? null,
    claimLink: (_u, k, { now }) => {
      const prev = mapping.get(keyOf(k));
      if (prev?.status === 'filed') return 'filed';
      mapping.set(keyOf(k), { status: 'pending', createdAt: now, issueNumber: null, issueUrl: null });
      return 'claimed';
    },
    completeLink: (_u, k, { issueNumber, issueUrl }) => { mapping.set(keyOf(k), { status: 'filed', createdAt: 'x', issueNumber, issueUrl }); },
    releaseLink: (_u, k) => { mapping.delete(keyOf(k)); },
    createIssue: async (w) => {
      created.push(w);
      const number = next++;
      return { status: 200, number, body: { id: number * 10, url: `https://example.test/${number}`, deduped: false } };
    },
    linkIssue: async (w) => {
      links.push(w);
      if (linkFails) return { status: 502, body: { error: { code: 'PROVIDER_ERROR', message: 'link failed' } } };
      return { status: 200, body: { ok: true, alreadyLinked: false } };
    },
    verifyLink: async () => ({ status: 200, body: { ok: true, alreadyLinked: true, verified: true } }),
  };
  return { d, mapping, created, links };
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
  const { d, created } = harness();
  d.verifyLink = async () => ({ status: 409, body: { error: { code: 'LINK_MISSING', message: 'The parent link is missing.' } } });
  const out = await runIssuesGenerate({ userId: 'u', projectId: 'p', projectRoot: '/tmp/p', args: { provider: 'github', repo: 'o/r' }, deps: d });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'LINK_MISSING');
  assert.equal(out.created, 4, 'all issues were created before the readback failed');
});
