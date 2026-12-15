import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIssuePlan, buildIssuePlanFromPlanTasks, parsePlanDirector, renderIssuePlan, validateIssuePlan } from '../agents/issue-plan.mjs';

const PLAN = `---
updated: 2026-12-15
commit: abc1234
---
# Plan Director

## Goals
- G1 Make authentication reliable

## Areas
### A1 Authentication  (goal: G1 · status: 1/3 tasks done)
Source plans: [auth](auth.md)
Keep sign-in reliable.

#### A1.F1 src/auth.ts
- [x] A1.F1.1 \`login()\` — old login. Done when: existing login tests pass.
- [ ] A1.F1.2 \`login()\` — reject an expired session. Done when: an expired session is rejected by a test.
- [ ] A1.F1.3 \`logout()\` — clear the refresh token. Done when: no refresh token remains after logout.
### A2 Search  (status: proposed)
#### A2.F1 src/search.ts
- [ ] A2.F1.1 \`search()\` — add indexing. Done when: search finds a new document.
### A3 Billing  (goal: G1 · status: 0/2 tasks done)
#### A3.F1 src/billing.ts
- [ ] A3.F1.1 \`charge()\` — reject a negative amount. Done when: a negative amount is rejected.
#### A3.F2 src/invoice.ts
- [ ] A3.F2.1 \`render()\` — show the tax line. Done when: an invoice shows the tax line.
`;

test('Plan Director parsing keeps hierarchy, checkboxes and Done when', () => {
  const areas = parsePlanDirector(PLAN);
  assert.deepEqual(areas.map((a) => [a.id, a.proposed, a.tasks.length]), [['A1', false, 3], ['A2', true, 1], ['A3', false, 2]]);
  const open = areas[0].tasks.find((t) => t.id === 'A1.F1.2');
  assert.equal(open.fn, 'login()');
  assert.equal(open.change, 'reject an expired session');
  assert.match(open.doneWhen, /expired session is rejected/);
  assert.equal(areas[0].tasks.find((t) => t.id === 'A1.F1.1').done, true);
});

test('one-file area becomes one issue; multi-file area becomes a parent with file children', () => {
  const p = buildIssuePlan({ planText: PLAN, repo: 'o/r' });
  assert.deepEqual(p.groups.map((g) => [g.id, g.kind, g.decision, g.children.length]), [
    ['issue:A1.F1', 'single', 'create', 0],
    ['issue:A3', 'parent', 'create', 2],
    ['issue:A3.F1', 'child', 'create', 0],
    ['issue:A3.F2', 'child', 'create', 0],
  ]);
  assert.equal(p.summary.openTasks, 4);
  assert.equal(p.summary.doneTasks, 1);
  assert.equal(p.summary.groups, 4);
  assert.match(p.groups[0].body, /A1\.F1\.2/);
  assert.match(p.groups[1].body, /issue:A3\.F1/);
  assert.match(p.skipped[0].reason, /proposed/);
});

test('proposed areas and completed tasks never become publishable issues', () => {
  const p = buildIssuePlan({ planText: PLAN, repo: 'o/r' });
  assert.equal(p.groups.some((g) => g.areaId === 'A2'), false);
  assert.equal(p.groups.flatMap((g) => g.tasks).some((t) => t.id === 'A1.F1.1'), false);
  assert.ok(p.skipped.some((s) => s.id === 'A2' && /proposed/.test(s.reason)));
});

test('missing Done when is a needs-decision, not a create', () => {
  const p = buildIssuePlan({ planText: `### A1 Auth (status: 0/1 tasks done)\n#### A1.F1 src/a.js\n- [ ] A1.F1.1 \`go()\` — do it.\n`, repo: 'o/r' });
  assert.equal(p.groups[0].decision, 'needs-decision');
  assert.match(p.groups[0].reason, /Done when/);
  assert.ok(validateIssuePlan(p).some((x) => /needs a decision|no Done when/.test(x)));
});

test('validateIssuePlan accepts the generated plan and rejects malformed hierarchy', () => {
  const p = buildIssuePlan({ planText: PLAN, repo: 'o/r' });
  assert.deepEqual(validateIssuePlan(p), []);
  const bad = structuredClone(p);
  bad.groups[2].parent = 'issue:missing';
  assert.ok(validateIssuePlan(bad).some((x) => /names another parent|does not exist/.test(x)));
  const dup = structuredClone(p);
  dup.groups.push({ ...dup.groups[0] });
  assert.ok(validateIssuePlan(dup).some((x) => /duplicate group id/.test(x)));
});

test('renderIssuePlan exposes decisions, acceptance and skipped items', () => {
  const out = renderIssuePlan(buildIssuePlan({ planText: PLAN, repo: 'o/r' }));
  assert.match(out, /Create · issue:A1\.F1/);
  assert.match(out, /Reject an expired session|reject an expired session/);
  assert.match(out, /Skipped/);
  assert.match(out, /A2 Search/);
  assert.match(out, /## Not filed/);
  assert.match(out, /A1\.F1\.1 — completed/);
});

test('large Plan Director areas keep their detail in areas/*.md and are still filed', () => {
  const master = `### A1 Auth (goal: G1 · status: 0/1 tasks done)\n\nSee [area detail](areas/A1-auth.md).\n`;
  const areaTexts = [{ path: 'llm-doc/loop/plan/areas/A1-auth.md', text: `#### A1.F1 src/auth.js\n- [ ] A1.F1.1 \`login()\` — reject expired sessions. Done when: an expired session is rejected.\n` }];
  const p = buildIssuePlan({ planText: master, areaTexts, repo: 'o/r' });
  assert.equal(p.groups.length, 1);
  assert.equal(p.groups[0].id, 'issue:A1.F1');
  assert.match(p.groups[0].body, /A1\.F1\.1/);
  assert.deepEqual(validateIssuePlan(p), []);
});

test('an area file may use ## section headings without losing its tasks', () => {
  const p = buildIssuePlan({ planText: `### A1 Auth (status: 0/1 tasks done)\n`, areaTexts: [{ path: 'llm-doc/loop/plan/areas/A1-auth.md', text: `## Files\n#### A1.F1 src/auth.js\n- [ ] A1.F1.1 \`login()\` — reject expired sessions. Done when: an expired session is rejected.\n` }], repo: 'o/r' });
  assert.equal(p.groups.length, 1);
  assert.match(p.groups[0].body, /A1\.F1\.1/);
});

test('a single large file is split by function (and chunked) into parent/children', () => {
  const tasks = Array.from({ length: 10 }, (_, i) => `- [ ] A1.F1.${i + 1} \`fn${i < 5 ? 1 : 2}()\` — change ${i + 1}. Done when: check ${i + 1}.`).join('\n');
  const p = buildIssuePlan({ planText: `### A1 Big (status: 0/10 tasks done)\n#### A1.F1 src/big.js\n${tasks}\n`, repo: 'o/r' });
  assert.equal(p.groups[0].kind, 'parent');
  assert.equal(p.groups[0].children.length, 2);
  assert.equal(p.groups.filter((g) => g.kind === 'child').length, 2);
  assert.deepEqual(validateIssuePlan(p), []);
});

test('meeting plan tasks reuse the issue-plan contract and skip completed work', () => {
  const p = buildIssuePlanFromPlanTasks({
    plan: { id: 'plan1', title: 'Q3 plan' },
    tasks: [
      { id: 't1', title: 'Build API', description: 'Add the endpoint', owner: 'Alice', risk: 'high', files: [{ ref: 'src/api.js', title: 'api.js' }], symbols: [{ symbol_id: 's', title: 'build', kind: 'function', source_file: 'src/api.js', line: 1 }], status: 'planned' },
      { id: 't2', title: 'Finished', status: 'done' },
    ],
    repo: 'o/r',
  });
  assert.equal(p.groups.length, 1);
  assert.equal(p.groups[0].id, 'issue:task:t1');
  assert.equal(p.groups[0].decision, 'create');
  assert.deepEqual(p.groups[0].tasks[0], { id: 't1', fn: 'build', change: 'Add the endpoint', doneWhen: 'Add the endpoint', file: 'src/api.js' });
  assert.match(p.groups[0].body, /Alice/);
  assert.match(p.groups[0].body, /Risk:\*\* high/);
  assert.match(p.groups[0].body, /\*\*Files:\*\* src\/api\.js/);
  assert.match(p.groups[0].body, /\*\*Symbols:\*\* build/);
  assert.deepEqual(p.sourceTasks.map((t) => [t.id, t.state]), [['t1', 'open'], ['t2', 'done']]);
  assert.equal(p.summary.doneTasks, 1);
  assert.deepEqual(validateIssuePlan(p), []);
});
