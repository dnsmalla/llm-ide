// Factory PR/MR status (agents/factory-status.mjs) and POST /kb/loop/ship-status (routes/loop-agent.mjs).
// The provider is always faked through _setPinnedFetchForTests; no network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DB = path.join(HERE, '_factory-status-test.db');
process.env.LLMIDE_DB_PATH = DB;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ok */ } }

const { parseGitlabMrUrl, pollRequest, MAX_SHIP_STATUS_REQUESTS } = await import('../agents/factory-status.mjs');
const { closeSuperseded } = await import('../agents/factory-ship.mjs');
const { handleLoopAgentRoutes } = await import('../routes/loop-agent.mjs');
const { _setPinnedFetchForTests } = await import('../server/pinned-fetch.mjs');
const { getDb, closeDb } = await import('../kb/db.mjs');
const { registerUser } = await import('../server/users.mjs');
const { setSecret } = await import('../server/vault.mjs');

after(() => {
  _setPinnedFetchForTests(null);
  closeDb();
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ok */ } }
});

const SHA = 'a'.repeat(40);
const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
/** Answers by origin + pathname (the query string is ignored); an unknown URL is a 404. */
function fakeProvider(routes) {
  const seen = [];
  _setPinnedFetchForTests(async (url, init = {}) => {
    seen.push({ url: String(url), headers: init.headers || {} });
    const u = new URL(String(url));
    const answer = routes[u.origin + u.pathname];
    return answer ? answer(u) : json(404, { message: 'Not Found' });
  });
  return seen;
}

const userId = registerUser(getDb(), { email: 'factory-status@example.com', password: 'CorrectHorseBattery', displayName: 't' }).id;
setSecret(getDb(), userId, 'github.token', 'ghp_vault_token_1234567890');

function post(body) {
  const chunks = [Buffer.from(JSON.stringify(body))];
  const r = {
    method: 'POST', url: '/kb/loop/ship-status', user: { id: userId },
    headers: { 'user-agent': 'factory-status-test' }, socket: { remoteAddress: '127.0.0.1' },
    on(ev, cb) { if (ev === 'data') chunks.forEach(cb); else if (ev === 'end') cb(); return r; },
  };
  return r;
}
function res() {
  return {
    statusCode: 200, headers: {}, body: '',
    writeHead(c, h) { this.statusCode = c; Object.assign(this.headers, h || {}); },
    setHeader(k, v) { this.headers[k] = v; },
    write(c) { this.body += c; },
    end(c) { if (c) this.body += c; },
  };
}
async function callRoute(body) {
  const out = res();
  const handled = await handleLoopAgentRoutes(post(body), out, { userId });
  return { handled, status: out.statusCode, body: JSON.parse(out.body), raw: out.body };
}

test('github: merged PR with failing check returns merged and failed', async () => {
  const base = 'https://api.github.com/repos/o/r';
  const seen = fakeProvider({
    [`${base}/pulls/8`]: () => json(200, { state: 'closed', merged: true, head: { sha: SHA } }),
    [`${base}/commits/${SHA}/check-runs`]: () => json(200, { total_count: 2, check_runs: [
      { name: 'build', status: 'completed', conclusion: 'success' },
      { name: 'test', status: 'completed', conclusion: 'failure' },
    ] }),
    [`${base}/commits/${SHA}/status`]: () => json(200, { state: 'pending', total_count: 0, statuses: [] }),
    [`${base}/issues/8/comments`]: () => json(200, [
      { user: { login: 'alice' }, body: 'please rename', created_at: '2026-11-03T09:00:00Z' },
      { user: { login: 'bob' }, body: 'old', created_at: '2026-10-01T00:00:00Z' },
      { user: { login: 'sonarcloud[bot]', type: 'Bot' }, body: 'Quality gate passed', created_at: '2026-11-03T10:00:00Z' },
    ]),
    [`${base}/pulls/8/comments`]: () => json(200, [
      { user: { login: 'carol' }, body: 'nit: typo', created_at: '2026-11-02T08:00:00Z', path: 'a.js' },
    ]),
  });
  try {
    const url = 'https://github.com/o/r/pull/8';
    const out = await pollRequest(url, { since: '2026-11-01T00:00:00Z', creds: { github: { token: 'ghp_test_token_1234567890' } } });
    assert.deepEqual(out, {
      url, state: 'merged', ci: 'failed', ciSummary: 'Failed checks: test', mergeable: 'unknown',
      comments: [
        { author: 'carol', body: 'nit: typo', at: '2026-11-02T08:00:00Z', bot: false },
        { author: 'alice', body: 'please rename', at: '2026-11-03T09:00:00Z', bot: false },
        { author: 'sonarcloud[bot]', body: 'Quality gate passed', at: '2026-11-03T10:00:00Z', bot: true },
      ],
    });
    assert.equal(seen.length, 6);
    assert.ok(seen.every((s) => s.url.startsWith('https://api.github.com/repos/o/r/')), 'fixed host only');
    assert.ok(seen.every((s) => s.headers.Authorization === 'Bearer ghp_test_token_1234567890'));
  } finally { _setPinnedFetchForTests(null); }
});

test('gitlab: open MR with failed pipeline and one new note since returns one comment', async () => {
  const base = 'https://gitlab.com/api/v4/projects/g%2Fsub%2Fp';
  const seen = fakeProvider({
    [`${base}/merge_requests/5`]: () => json(200, { state: 'opened', head_pipeline: { id: 77, status: 'failed' } }),
    [`${base}/pipelines/77/jobs`]: () => json(200, [{ name: 'unit', stage: 'test' }]),
    [`${base}/merge_requests/5/notes`]: () => json(200, [
      { body: 'added 1 commit', author: { username: 'bot' }, created_at: '2026-11-02T11:00:00Z', system: true },
      { body: 'new review note', author: { username: 'rev' }, created_at: '2026-11-02T10:00:00Z', system: false },
      { body: 'coverage 81%', author: { username: 'project_123_bot', bot: true }, created_at: '2026-11-02T10:30:00Z', system: false },
      { body: 'old note', author: { username: 'rev' }, created_at: '2026-10-30T10:00:00Z', system: false },
    ]),
  });
  try {
    const url = 'https://gitlab.com/g/sub/p/-/merge_requests/5';
    const out = await pollRequest(url, { since: '2026-11-01T00:00:00Z', creds: { gitlab: { token: 'glpat_test_token_12345' } } });
    assert.deepEqual(out, {
      url, state: 'open', ci: 'failed', ciSummary: 'Failed jobs: unit', mergeable: 'unknown',
      comments: [{ author: 'rev', body: 'new review note', at: '2026-11-02T10:00:00Z', bot: false }, { author: 'project_123_bot', body: 'coverage 81%', at: '2026-11-02T10:30:00Z', bot: true }],
    });
    assert.ok(seen.every((s) => s.url.startsWith(`${base}/`)), 'gitlab.com with the encoded project path only');
    assert.ok(seen.every((s) => s.headers['PRIVATE-TOKEN'] === 'glpat_test_token_12345'));
  } finally { _setPinnedFetchForTests(null); }
});

test('comments are the newest 20 and each body is cut at 4000 characters', async () => {
  const base = 'https://gitlab.com/api/v4/projects/g%2Fp';
  const notes = Array.from({ length: 25 }, (_, i) => ({
    body: String(i).padEnd(5000, 'x'), author: { username: 'u' },
    created_at: new Date(Date.UTC(2026, 10, 1, i)).toISOString(), system: false,
  }));
  fakeProvider({
    [`${base}/merge_requests/1`]: () => json(200, { state: 'merged', head_pipeline: null }),
    [`${base}/merge_requests/1/notes`]: () => json(200, notes),
  });
  try {
    const out = await pollRequest('https://gitlab.com/g/p/-/merge_requests/1', { since: null });
    assert.equal(out.state, 'merged');
    assert.equal(out.ci, 'none');
    assert.equal(out.ciSummary, null);
    assert.equal(out.comments.length, 20);
    assert.ok(out.comments[0].body.startsWith('5x'), 'the 5 oldest are dropped');
    assert.ok(out.comments.every((c) => c.body.length === 4000));
  } finally { _setPinnedFetchForTests(null); }
});

test('github: mergeable is read from the PR itself, with no extra request', async () => {
  const base = 'https://api.github.com/repos/o/r';
  const answer = (extra) => () => json(200, { state: 'open', merged: false, head: { sha: SHA }, ...extra });
  const fixed = {
    [`${base}/commits/${SHA}/check-runs`]: () => json(200, { check_runs: [] }),
    [`${base}/commits/${SHA}/status`]: () => json(200, { statuses: [] }),
    [`${base}/issues/8/comments`]: () => json(200, []),
    [`${base}/pulls/8/comments`]: () => json(200, []),
    [`${base}/pulls/8/commits`]: () => json(200, []),
  };
  const cases = [
    [{ mergeable: true }, 'yes'],
    [{ mergeable: false, mergeable_state: 'dirty' }, 'no'],
    [{ mergeable: false }, 'no'],
    [{ mergeable: null }, 'unknown'],
    [{}, 'unknown'],
  ];
  for (const [extra, want] of cases) {
    const seen = fakeProvider({ [`${base}/pulls/8`]: answer(extra), ...fixed });
    try {
      const out = await pollRequest('https://github.com/o/r/pull/8');
      assert.equal(out.mergeable, want, JSON.stringify(extra));
      assert.equal(seen.length, 6, 'mergeable costs no extra request');
    } finally { _setPinnedFetchForTests(null); }
  }
  // A merged PR often still answers mergeable: null; that must never read as a conflict.
  const merged = fakeProvider({ [`${base}/pulls/8`]: () => json(200, { state: 'closed', merged: true, head: { sha: SHA }, mergeable: null }), ...fixed });
  try {
    assert.equal((await pollRequest('https://github.com/o/r/pull/8')).mergeable, 'unknown');
  } finally { _setPinnedFetchForTests(null); merged.length = 0; }
});

test('gitlab: mergeable prefers detailed_merge_status over the legacy merge_status', async () => {
  const base = 'https://gitlab.com/api/v4/projects/g%2Fp';
  const answer = (extra) => () => json(200, { state: 'opened', head_pipeline: null, ...extra });
  const notes = { [`${base}/merge_requests/5/notes`]: () => json(200, []) };
  const cases = [
    [{ detailed_merge_status: 'conflict', merge_status: 'can_be_merged' }, 'no', 'the newer field wins'],
    [{ detailed_merge_status: 'mergeable' }, 'yes'],
    [{ detailed_merge_status: 'ci_still_running' }, 'unknown'],
    [{ detailed_merge_status: 'need_rebase', merge_status: 'cannot_be_merged' }, 'unknown', 'a rebase-only MR is not a conflict'],
    [{ merge_status: 'cannot_be_merged' }, 'no', 'the legacy field alone'],
    [{ merge_status: 'can_be_merged' }, 'yes'],
    [{}, 'unknown'],
  ];
  for (const [extra, want, label] of cases) {
    fakeProvider({ [`${base}/merge_requests/5`]: answer(extra), ...notes });
    try {
      assert.equal((await pollRequest('https://gitlab.com/g/p/-/merge_requests/5')).mergeable, want, label ?? JSON.stringify(extra));
    } finally { _setPinnedFetchForTests(null); }
  }
  fakeProvider({ [`${base}/merge_requests/5`]: () => json(200, { state: 'merged', detailed_merge_status: 'conflict' }), ...notes });
  try {
    assert.equal((await pollRequest('https://gitlab.com/g/p/-/merge_requests/5')).mergeable, 'unknown', 'a merged MR is never read as conflicted');
  } finally { _setPinnedFetchForTests(null); }
});

/** A provider fake that records every write, and answers a request's GET from `states` (by path). */
function writableProvider(states, { failWrite = null } = {}) {
  const calls = [];
  _setPinnedFetchForTests(async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method || 'GET';
    if (method !== 'GET') {
      calls.push({ method, path: u.pathname, body: JSON.parse(init.body) });
      return failWrite && failWrite.test(`${method} ${u.pathname}`) ? json(500, {}) : json(200, {});
    }
    const key = u.origin + u.pathname;
    return key in states ? json(200, states[key]) : json(404, {});
  });
  return calls;
}
const GH8 = 'https://api.github.com/repos/o/r/pulls/8';
const GH9 = 'https://api.github.com/repos/o/r/pulls/9';
const REPO = { full_name: 'o/r' };
const ghPr = (over = {}) => ({ state: 'open', merged: false, head: { sha: SHA, ref: 'factory/run1', repo: REPO }, base: { repo: REPO }, ...over });
const ghArgs = { url: 'https://github.com/o/r/pull/8', supersededBy: 'https://github.com/o/r/pull/9', token: 't' };

test('closeSuperseded: closes an open GitHub PR, then comments with a rebuilt link to its open replacement', async () => {
  const calls = writableProvider({ [GH8]: ghPr(), [GH9]: ghPr({ head: { sha: SHA, ref: 'factory/run2', repo: REPO } }) });
  try {
    assert.deepEqual(await closeSuperseded({ ...ghArgs, supersededBy: 'https://github.com/o/r/pull/9#\n/assign @x' }), { closed: true });
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['PATCH /repos/o/r/pulls/8', 'POST /repos/o/r/issues/8/comments']);
    assert.deepEqual(calls[0].body, { state: 'closed' });
    assert.match(calls[1].body.body, /^Superseded by https:\/\/github\.com\/o\/r\/pull\/9: /);
    assert.doesNotMatch(calls[1].body.body, /assign|@|\n/, 'nothing after the parsed URL reaches the comment');
  } finally { _setPinnedFetchForTests(null); }
});

test('closeSuperseded: GitLab closes with state_event, then adds a note', async () => {
  const mr = (b) => ({ state: 'opened', source_branch: b, source_project_id: 7, target_project_id: 7 });
  const calls = writableProvider({
    'https://gitlab.com/api/v4/projects/g%2Fp/merge_requests/5': mr('factory/a1'),
    'https://gitlab.com/api/v4/projects/g%2Fp/merge_requests/6': mr('factory/a2'),
  });
  try {
    assert.deepEqual(await closeSuperseded({ url: 'https://gitlab.com/g/p/-/merge_requests/5', supersededBy: 'https://gitlab.com/g/p/-/merge_requests/6', token: 't' }), { closed: true });
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['PUT /api/v4/projects/g%2Fp/merge_requests/5', 'POST /api/v4/projects/g%2Fp/merge_requests/5/notes']);
    assert.deepEqual(calls[0].body, { state_event: 'close' });
  } finally { _setPinnedFetchForTests(null); }
});

test('closeSuperseded: a replacement that already merged still supersedes; a failed comment does not undo the close', async () => {
  const calls = writableProvider({ [GH8]: ghPr(), [GH9]: ghPr({ state: 'closed', merged: true }) }, { failWrite: /comments$/ });
  try {
    assert.deepEqual(await closeSuperseded(ghArgs), { closed: true });
    assert.equal(calls.length, 2);
  } finally { _setPinnedFetchForTests(null); }
});

test('closeSuperseded: a failed close throws and posts no comment, so a retry never piles comments up', async () => {
  const calls = writableProvider({ [GH8]: ghPr(), [GH9]: ghPr() }, { failWrite: /^PATCH/ });
  try {
    await assert.rejects(closeSuperseded(ghArgs), (e) => e.code === 'provider_error');
    assert.deepEqual(calls.map((c) => c.method), ['PATCH']);
  } finally { _setPinnedFetchForTests(null); }
});

test('closeSuperseded: nothing is written when either is not open, the replacement was closed unmerged, or a branch is not a Loop branch', async () => {
  const cases = [
    [{ [GH8]: ghPr({ state: 'closed', merged: true }), [GH9]: ghPr() }, 'not_open'],
    [{ [GH8]: ghPr(), [GH9]: ghPr({ state: 'closed' }) }, 'replacement_not_open'],
    [{ [GH8]: ghPr({ head: { sha: SHA, ref: 'feature/someone-else', repo: REPO } }), [GH9]: ghPr() }, 'not_a_loop_branch'],
    [{ [GH8]: ghPr(), [GH9]: ghPr({ head: { sha: SHA, ref: 'main', repo: REPO } }) }, 'not_a_loop_branch'],
    [{ [GH8]: ghPr({ head: { sha: SHA, ref: 'factory/x', repo: { full_name: 'fork/r' } } }), [GH9]: ghPr() }, 'not_a_loop_branch'],
  ];
  for (const [states, reason] of cases) {
    const calls = writableProvider(states);
    try {
      assert.deepEqual(await closeSuperseded(ghArgs), { closed: false, reason });
      assert.equal(calls.length, 0, reason);
    } finally { _setPinnedFetchForTests(null); }
  }
});

test('closeSuperseded: refuses two URLs that are not different requests of one repository', async () => {
  const bad = [
    ['https://github.com/o/r/pull/8', 'https://github.com/o/r/pull/8'],
    ['https://github.com/o/r/pull/8', 'https://github.com/o/other/pull/9'],
    ['https://github.com/o/r/pull/8', 'https://gitlab.com/g/p/-/merge_requests/9'],
    ['https://github.com/o/r/issues/8', 'https://github.com/o/r/pull/9'],
    ['https://evil.example/o/r/pull/8', 'https://github.com/o/r/pull/9'],
    ['http://gitlab.com/g/p/-/merge_requests/1', 'https://github.com/o/r/pull/9'],
  ];
  for (const [url, supersededBy] of bad) {
    await assert.rejects(closeSuperseded({ url, supersededBy, token: 't' }), (e) => e.code === 'invalid_request', url + ' ' + supersededBy);
  }
});

test('401 from provider returns unauthorized without echoing the token', async () => {
  const seen = fakeProvider({
    'https://api.github.com/repos/o/r/pulls/8': () => json(401, { message: 'Bad credentials ghp_vault_token_1234567890' }),
  });
  try {
    const url = 'https://github.com/o/r/pull/8';
    const r = await callRoute({ requests: [{ url, since: null }] });
    assert.equal(r.handled, true);
    assert.equal(r.status, 200, r.raw);
    assert.deepEqual(r.body, { results: [{ url, error: 'unauthorized' }] });
    assert.equal(seen[0].headers.Authorization, 'Bearer ghp_vault_token_1234567890', 'the vault token is used');
    assert.equal(r.raw.includes('ghp_vault'), false, 'the token never reaches the answer');
    assert.equal(r.raw.includes('Bad credentials'), false, 'provider text never reaches the answer');
  } finally { _setPinnedFetchForTests(null); }
});

test('non gitlab.com MR URL returns unsupported_url', async () => {
  assert.deepEqual(parseGitlabMrUrl('https://gitlab.com/g/sub/p/-/merge_requests/5'), { project: 'g/sub/p', iid: 5 });
  assert.equal(parseGitlabMrUrl('https://gitlab.example.com/g/p/-/merge_requests/1'), null);
  assert.equal(parseGitlabMrUrl('https://gitlab.com.evil.example/g/p/-/merge_requests/1'), null);
  assert.equal(parseGitlabMrUrl('https://gitlab.com/g/../p/-/merge_requests/1'), null);
  assert.equal(parseGitlabMrUrl('https://gitlab.com/p/-/merge_requests/1'), null, 'a project path has at least 2 segments');
  const seen = fakeProvider({});
  try {
    await assert.rejects(pollRequest('https://github.com/o/r/issues/7'), { code: 'unsupported_url' });
    await assert.rejects(pollRequest('https://github.com/../r/pull/1'), { code: 'unsupported_url' });
    const self = 'https://gitlab.example.com/g/p/-/merge_requests/1';
    const r = await callRoute({ requests: [{ url: self, since: '2026-11-01T00:00:00Z' }, { url: 'https://github.com/o/r/issues/7', since: null }] });
    assert.equal(r.status, 200, r.raw);
    assert.deepEqual(r.body, { results: [{ url: self, error: 'unsupported_url' }, { url: 'https://github.com/o/r/issues/7', error: 'unsupported_url' }] });
    assert.equal(seen.length, 0, 'no provider call for an unsupported URL');
  } finally { _setPinnedFetchForTests(null); }
});

test('more than 20 requests is rejected with 400', async () => {
  assert.equal(MAX_SHIP_STATUS_REQUESTS, 20);
  const seen = fakeProvider({});
  try {
    const many = (n) => Array.from({ length: n }, (_, i) => ({ url: `https://github.com/o/r/pull/${i + 1}`, since: null }));
    const r = await callRoute({ requests: many(21) });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'VALIDATION_FAILED');
    assert.equal(seen.length, 0);
    const ok = await callRoute({ requests: many(20) });
    assert.equal(ok.status, 200, ok.raw);
    assert.equal(ok.body.results.length, 20);
    assert.ok(ok.body.results.every((x) => x.error === 'provider_error'), 'the fake answers 404 → provider_error');
    const bad = await callRoute({ requests: [{ url: 'https://github.com/o/r/pull/1', since: 'yesterday' }] });
    assert.equal(bad.status, 400, 'since must be an ISO date or null');
  } finally { _setPinnedFetchForTests(null); }
});

test('github: commits are listed oldest to newest, sha only', async () => {
  const base = 'https://api.github.com/repos/o/r';
  const SHA2 = 'b'.repeat(40);
  fakeProvider({
    [`${base}/pulls/8`]: () => json(200, { state: 'open', merged: false, head: { sha: SHA2 } }),
    [`${base}/commits/${SHA2}/check-runs`]: () => json(200, { check_runs: [] }),
    [`${base}/commits/${SHA2}/status`]: () => json(200, { statuses: [] }),
    [`${base}/issues/8/comments`]: () => json(200, []),
    [`${base}/pulls/8/comments`]: () => json(200, []),
    [`${base}/pulls/8/commits`]: () => json(200, [{ sha: SHA, commit: { message: 'secret text' } }, { sha: SHA2 }, { nosha: 1 }]),
  });
  try {
    const out = await pollRequest('https://github.com/o/r/pull/8');
    assert.deepEqual(out.commits, [{ sha: SHA }, { sha: SHA2 }]);
  } finally { _setPinnedFetchForTests(null); }
});

test('gitlab: commits (returned newest first) are reversed to oldest to newest', async () => {
  const base = 'https://gitlab.com/api/v4/projects/g%2Fp';
  const SHA2 = 'b'.repeat(40);
  fakeProvider({
    [`${base}/merge_requests/3`]: () => json(200, { state: 'opened', head_pipeline: null }),
    [`${base}/merge_requests/3/notes`]: () => json(200, []),
    [`${base}/merge_requests/3/commits`]: () => json(200, [{ id: SHA2 }, { id: SHA }]),
  });
  try {
    const out = await pollRequest('https://gitlab.com/g/p/-/merge_requests/3');
    assert.deepEqual(out.commits, [{ sha: SHA }, { sha: SHA2 }]);
  } finally { _setPinnedFetchForTests(null); }
});

test('a failing commit list is omitted and does not fail the status', async () => {
  const base = 'https://gitlab.com/api/v4/projects/g%2Fp';
  fakeProvider({
    [`${base}/merge_requests/3`]: () => json(200, { state: 'opened', head_pipeline: null }),
    [`${base}/merge_requests/3/notes`]: () => json(200, []),
    [`${base}/merge_requests/3/commits`]: () => json(500, {}),
  });
  try {
    const out = await pollRequest('https://gitlab.com/g/p/-/merge_requests/3');
    assert.equal(out.state, 'open');
    assert.equal('commits' in out, false);
  } finally { _setPinnedFetchForTests(null); }
});

test('github: a SHA-256 head commit (64 hex) is read for CI like a SHA-1 one', async () => {
  const base = 'https://api.github.com/repos/o/r';
  const SHA256 = 'b'.repeat(64);
  fakeProvider({
    [`${base}/pulls/9`]: () => json(200, { state: 'open', merged: false, head: { sha: SHA256 } }),
    [`${base}/commits/${SHA256}/check-runs`]: () => json(200, { total_count: 1, check_runs: [{ name: 'build', status: 'completed', conclusion: 'success' }] }),
    [`${base}/commits/${SHA256}/status`]: () => json(200, { state: 'success', total_count: 0, statuses: [] }),
    [`${base}/issues/9/comments`]: () => json(200, []),
    [`${base}/pulls/9/comments`]: () => json(200, []),
  });
  const out = await pollRequest('https://github.com/o/r/pull/9', { creds: { github: { token: 'ghp_test_token_1234567890' } } });
  assert.equal(out.ci, 'success', 'the checks of a 64-hex head are read, not skipped');
});
