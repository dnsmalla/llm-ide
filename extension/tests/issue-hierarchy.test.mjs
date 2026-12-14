// Provider-native parent/child issue linking. The provider is always faked; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';

const { parseIssueLink, linkIssue } = await import('../agents/issue-writer.mjs');
const { _setPinnedFetchForTests } = await import('../server/pinned-fetch.mjs');

const json = (status, data) => new Response(JSON.stringify(data), { status });

test('parseIssueLink validates provider, repo and both positive issue numbers', () => {
  assert.deepEqual(parseIssueLink({ provider: 'github', repo: 'o/r', parentNumber: 7, childNumber: 9 }), { provider: 'github', repo: 'o/r', parentNumber: 7, childNumber: 9 });
  assert.equal(parseIssueLink({ provider: 'gitlab', repo: 'g/sub/p', parentNumber: 7, childNumber: 9 }).provider, 'gitlab');
  assert.equal(parseIssueLink({ provider: 'github', repo: 'o/r', parentNumber: 7, childNumber: 7 }).error.details.field, 'childNumber');
  assert.equal(parseIssueLink({ provider: 'github', repo: 'o/r', parentNumber: 0, childNumber: 9 }).error.details.field, 'parentNumber');
  assert.equal(parseIssueLink({ provider: 'github', repo: 'o/r', parentNumber: 7, childNumber: '9' }).error.details.field, 'childNumber');
  assert.equal(parseIssueLink({ provider: 'github', repo: 'x/y/z', parentNumber: 7, childNumber: 9 }).error.details.field, 'repo');
});

test('GitHub resolves the child id, checks existing children and adds the sub-issue', async () => {
  const seen = [];
  _setPinnedFetchForTests(async (url, init) => {
    seen.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null, headers: init.headers });
    if (url === 'https://api.github.com/repos/o/r/issues/9') return json(200, { id: 900, number: 9 });
    if (url === 'https://api.github.com/repos/o/r/issues/7/sub_issues?per_page=100') return json(200, []);
    if (url === 'https://api.github.com/repos/o/r/issues/7/sub_issues') return json(201, { id: 900 });
    return json(404, {});
  });
  try {
    const out = await linkIssue({ provider: 'github', repo: 'o/r', parentNumber: 7, childNumber: 9, token: 'ghp_secret' });
    assert.equal(out.status, 200, JSON.stringify(out));
    assert.equal(out.body.alreadyLinked, false);
    assert.deepEqual(seen.map((c) => [c.method, c.url]), [
      ['GET', 'https://api.github.com/repos/o/r/issues/9'],
      ['GET', 'https://api.github.com/repos/o/r/issues/7/sub_issues?per_page=100'],
      ['POST', 'https://api.github.com/repos/o/r/issues/7/sub_issues'],
    ]);
    assert.deepEqual(seen[2].body, { sub_issue_id: 900 });
    assert.equal(seen[2].headers.Authorization, 'Bearer ghp_secret');
  } finally { _setPinnedFetchForTests(null); }
});

test('GitHub does not add an already-linked child and therefore retries safely', async () => {
  const seen = [];
  _setPinnedFetchForTests(async (url, init) => {
    seen.push({ url, method: init.method ?? 'GET' });
    if (url === 'https://api.github.com/repos/o/r/issues/9') return json(200, { id: 900 });
    if (url === 'https://api.github.com/repos/o/r/issues/7/sub_issues?per_page=100') return json(200, [{ id: 900 }]);
    return json(404, {});
  });
  try {
    const out = await linkIssue({ provider: 'github', repo: 'o/r', parentNumber: 7, childNumber: 9, token: 't' });
    assert.equal(out.status, 200);
    assert.equal(out.body.alreadyLinked, true);
    assert.equal(seen.some((c) => c.method === 'POST'), false);
  } finally { _setPinnedFetchForTests(null); }
});

test('GitLab resolves work-item ids and calls the hierarchy mutation', async () => {
  const seen = [];
  _setPinnedFetchForTests(async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, method: init.method, query: body.query, variables: body.variables, headers: init.headers });
    if (body.query.includes('workItemsByReference')) {
      return json(200, { data: { workItemsByReference: { nodes: [{ id: 'gid://gitlab/WorkItem/7', iid: '7' }, { id: 'gid://gitlab/WorkItem/9', iid: '9' }] } } });
    }
    if (body.query.includes('workItemHierarchyAddChildrenItems')) {
      return json(200, { data: { workItemHierarchyAddChildrenItems: { addedChildren: [{ id: 'gid://gitlab/WorkItem/9' }], errors: [] } } });
    }
    return json(404, {});
  });
  try {
    const out = await linkIssue({ provider: 'gitlab', repo: 'g/sub/p', parentNumber: 7, childNumber: 9, token: 'glpat_secret' });
    assert.equal(out.status, 200, JSON.stringify(out));
    assert.equal(out.body.parentNumber, 7);
    assert.equal(seen[0].url, 'https://gitlab.com/api/graphql');
    assert.equal(seen[0].headers['PRIVATE-TOKEN'], 'glpat_secret');
    assert.deepEqual(seen[0].variables, { path: 'g/sub/p', refs: ['#7', '#9'] });
    assert.deepEqual(seen[1].variables, { id: 'gid://gitlab/WorkItem/7', childrenIds: ['gid://gitlab/WorkItem/9'] });
  } finally { _setPinnedFetchForTests(null); }
});

test('provider refusals stay typed and do not leak provider text', async () => {
  _setPinnedFetchForTests(async () => json(403, { message: 'private provider detail' }));
  try {
    const denied = await linkIssue({ provider: 'github', repo: 'o/r', parentNumber: 7, childNumber: 9, token: 't' });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, 'TOKEN_FORBIDDEN');
    assert.equal(JSON.stringify(denied).includes('private provider detail'), false);
    _setPinnedFetchForTests(async () => json(200, { errors: [{ message: 'nope' }] }));
    const gl = await linkIssue({ provider: 'gitlab', repo: 'g/p', parentNumber: 7, childNumber: 9, token: 't' });
    assert.equal(gl.status, 400);
    assert.equal(gl.body.error.code, 'PROVIDER_REJECTED');
  } finally { _setPinnedFetchForTests(null); }
});

test('verify-only reads the relationship and never adds a missing child', async () => {
  const seen = [];
  _setPinnedFetchForTests(async (url, init) => {
    seen.push({ url, method: init.method ?? 'GET' });
    if (url === 'https://api.github.com/repos/o/r/issues/9') return json(200, { id: 900 });
    if (url === 'https://api.github.com/repos/o/r/issues/7/sub_issues?per_page=100') return json(200, []);
    return json(404, {});
  });
  try {
    const out = await linkIssue({ provider: 'github', repo: 'o/r', parentNumber: 7, childNumber: 9, token: 't', verifyOnly: true });
    assert.equal(out.status, 409);
    assert.equal(out.body.error.code, 'LINK_MISSING');
    assert.equal(seen.some((c) => c.method === 'POST'), false);
  } finally { _setPinnedFetchForTests(null); }
});

test('GitLab reports a missing hierarchy API as unsupported, not as a generic refusal', async () => {
  _setPinnedFetchForTests(async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.query.includes('workItemsByReference')) return json(200, { data: { workItemsByReference: { nodes: [{ id: 'gid://gitlab/WorkItem/7', iid: '7' }, { id: 'gid://gitlab/WorkItem/9', iid: '9' }] } } });
    return json(200, { data: { workItemHierarchyAddChildrenItems: { addedChildren: [], errors: ["Field 'workItemHierarchyAddChildrenItems' doesn't exist on type 'Mutation'"] } } });
  });
  try {
    const out = await linkIssue({ provider: 'gitlab', repo: 'g/p', parentNumber: 7, childNumber: 9, token: 't' });
    assert.equal(out.status, 409);
    assert.equal(out.body.error.code, 'PROVIDER_UNSUPPORTED');
  } finally { _setPinnedFetchForTests(null); }
});
