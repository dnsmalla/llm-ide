// Factory Ship: agents/factory-ship.mjs (commit, secret scan, push, PR/MR lookup and create)
// and POST /kb/loop/ship (routes/loop-agent.mjs).
//
// Hermetic: scratch DB, a temp project with a bare `origin`, a Factory worktree under
// <project>/system/loop-worktrees/<run id>, an EMPTY global git config (the user's signing,
// hooksPath and identity never apply), and a fake provider transport (_setPinnedFetchForTests).
// No network, no real token.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.LLMIDE_HOST_APPROVAL_KEY = 'c'.repeat(64);
process.env.NODE_ENV = 'test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDb = path.join(__dirname, '_factory-ship-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }

const SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ship-')));
after(() => { try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch { /* ok */ } });
const EMPTY_GITCONFIG = path.join(SANDBOX, 'empty.gitconfig');
fs.writeFileSync(EMPTY_GITCONFIG, '');
process.env.GIT_CONFIG_GLOBAL = EMPTY_GITCONFIG;

const { registerUser } = await import('../server/users.mjs');
const { getDb, addUserRepo } = await import('../kb/db.mjs');
const { grant } = await import('./helpers/grant.mjs');
const { setSecret } = await import('../server/vault.mjs');
const { _setPinnedFetchForTests } = await import('../server/pinned-fetch.mjs');
const { busHostProof } = await import('../core/host-approval.mjs');
const { commitAndPush, commitLintFix, createDraftMr, findOpenRequest, originMatchesRepo, neutraliseMentions, neutraliseShipText, STAGED_PATCH_EXCLUDES, stagedAddArgs, stageWorktree, stagedDiffArgs, stagedPatchId, tokenPushUrlsOk } = await import('../agents/factory-ship.mjs');
const { handleLoopAgentRoutes } = await import('../routes/loop-agent.mjs');

function git(args, cwd) {
  // Never inherit a hook's GIT_DIR/GIT_WORK_TREE: they would point these commands at the real repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|NAMESPACE)$/.test(k)));
  return execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();
}

// <project>/code/repo with a bare origin; the Factory worktree <project>/system/loop-worktrees/run1.
const REMOTE = path.join(SANDBOX, 'remote.git');
const PROJECT = path.join(SANDBOX, 'proj');
const REPO = path.join(PROJECT, 'code', 'repo');
const WT = path.join(PROJECT, 'system', 'loop-worktrees', 'run1');
const BRANCH = 'factory/run1';
git(['init', '-q', '--bare', REMOTE], SANDBOX);
fs.mkdirSync(path.join(REPO, 'src'), { recursive: true });
fs.writeFileSync(path.join(REPO, 'src', 'a.txt'), 'a\n');
git(['init', '-q', '-b', 'main'], REPO);
git(['config', 'user.name', 'Factory Test'], REPO);
git(['config', 'user.email', 'factory@example.com'], REPO);
git(['add', '.'], REPO);
git(['commit', '-q', '-m', 'init'], REPO);
git(['remote', 'add', 'origin', REMOTE], REPO);
git(['push', '-q', 'origin', 'main'], REPO);
fs.mkdirSync(path.dirname(WT), { recursive: true });
git(['worktree', 'add', '-q', '-b', BRANCH, WT, 'HEAD'], REPO);
const remoteHead = (ref) => git(['--git-dir', REMOTE, 'rev-parse', ref], SANDBOX);
// The run's base: the commit the worktree was cut from (HEAD moves after the first Ship).
const BASE = git(['rev-parse', 'HEAD'], WT);

const user = registerUser(getDb(), { email: 'factory-ship@example.com', password: 'CorrectHorseBattery', displayName: 't' });
grant(getDb(), user.id, { teamRole: 'owner', maxMode: 'execute', usdCapMonth: 0 });
addUserRepo(user.id, REPO);
const GH_TOKEN = 'ghp_test_value_123456';
const GL_TOKEN = 'glpat_test_value_12345';
setSecret(getDb(), user.id, 'github.token', GH_TOKEN);
setSecret(getDb(), user.id, 'gitlab.token', GL_TOKEN);

const PROOF = busHostProof();
function makeReq(body, { proof = PROOF, url = '/kb/loop/ship' } = {}) {
  const chunks = [Buffer.from(JSON.stringify(body))];
  const req = {
    method: 'POST', url, user,
    headers: proof ? { 'x-llmide-host-nonce': proof } : {},
    on(event, cb) {
      if (event === 'data') chunks.forEach((c) => cb(c));
      else if (event === 'end') cb();
      return req;
    },
  };
  return req;
}
function makeRes() {
  return {
    on() { return this; },
    statusCode: 200, headers: {}, _body: '', headersSent: false,
    writeHead(code, headers) { this.statusCode = code; this.headersSent = true; Object.assign(this.headers, headers || {}); },
    write(chunk) { this._body += chunk; },
    end(chunk) { if (chunk) this._body += chunk; this.ended = true; },
  };
}
// The temp repo's origin is a local bare folder, so the origin-vs-repo check is stubbed for most tests; the
// tests named "origin" pass `{ deps: {} }` to run the real check.
const STUB_ORIGIN = { originMatchesRepo: async () => true };
async function ship(body, opts) {
  const withId = !opts?.rawBody && body.patchId === undefined
    ? { ...body, patchId: body.worktree === WT ? await stagedPatchId(WT, BASE) : '0'.repeat(64) }
    : body;
  const res = makeRes();
  const handled = await handleLoopAgentRoutes(makeReq(withId, opts), res, { userId: user.id }, opts?.deps ?? STUB_ORIGIN);
  assert.equal(handled, true);
  return { status: res.statusCode, body: JSON.parse(res._body), raw: res._body };
}
function fakeProvider(answer) {
  const seen = [];
  _setPinnedFetchForTests(async (url, init) => {
    seen.push({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    return answer(String(url), init);
  });
  return seen;
}
const json = (status, data) => new Response(JSON.stringify(data), { status });
const shipBody = (over = {}) => ({
  worktree: WT, branch: BRANCH, provider: 'github', repo: 'o/r', base: 'main', title: 'Fix the widget', body: 'Closes #12', ...over,
});

test('ship commits worktree changes excluding .factory and pushes the branch', async () => {
  fs.mkdirSync(path.join(WT, '.factory'), { recursive: true });
  fs.writeFileSync(path.join(WT, '.factory', 'TASK.md'), '# task\n');
  fs.writeFileSync(path.join(WT, 'src', 'b.txt'), 'b\n');
  const before = git(['rev-parse', 'HEAD'], WT);
  const patchId = await stagedPatchId(WT, BASE);
  const out = await commitAndPush({ worktree: WT, branch: BRANCH, message: 'Add b', author: { name: 'Ship Bot', email: 'ship@example.com' }, patchId });
  assert.equal(out.pushed, true);
  assert.notEqual(out.commit, before);
  assert.equal(out.commit, git(['rev-parse', 'HEAD'], WT));
  assert.equal(remoteHead(`refs/heads/${BRANCH}`), out.commit, 'the branch reached origin');
  assert.deepEqual(git(['show', '--name-only', '--format=', out.commit], WT).split('\n').filter(Boolean), ['src/b.txt']);
  assert.equal(git(['log', '-1', '--format=%s|%an', out.commit], WT), 'Add b|Ship Bot');
  assert.equal(fs.existsSync(path.join(WT, '.factory', 'TASK.md')), true, '.factory stays on disk');
  assert.match(git(['status', '--porcelain'], WT), /\?\? \.factory\//, '.factory stays untracked');
  assert.equal(git(['rev-parse', '--abbrev-ref', `${BRANCH}@{upstream}`], WT), `origin/${BRANCH}`, 'push -u set the upstream');
  assert.equal(git(['config', '--get', `factory.patchid-${out.commit}`], WT), patchId, 'the shipped diff id is recorded for that commit');
});

test('staged patch git args match the shared host fixture', () => {
  const fx = JSON.parse(fs.readFileSync(new URL('../../schema/factory/staged-patch.json', import.meta.url), 'utf8'));
  assert.deepEqual(stagedAddArgs(), fx.add);
  const want = fx.diff.map((a) => (a === '{base}' ? 'BASE' : a));
  assert.deepEqual(stagedDiffArgs('BASE', true), want);
  assert.deepEqual(stagedDiffArgs('BASE', false), want.filter((a) => a !== '--binary'));
});

test('ship refuses a file edited after the review with 409 diff_changed and commits nothing', async () => {
  const file = path.join(WT, 'src', 'reviewed.txt');
  fs.writeFileSync(file, 'the reviewed change\n');
  const reviewed = await stagedPatchId(WT, BASE);
  fs.writeFileSync(file, 'edited after the review\n');
  const before = git(['rev-parse', 'HEAD'], WT);
  const remoteBefore = remoteHead(`refs/heads/${BRANCH}`);
  const seen = fakeProvider(() => json(201, {}));
  try {
    const r = await ship(shipBody({ patchId: reviewed }));
    assert.equal(r.status, 409, r.raw);
    assert.equal(r.body.error.code, 'diff_changed');
    assert.equal(r.raw.includes('edited after the review'), false, 'the diff text is never echoed');
    assert.equal(git(['rev-parse', 'HEAD'], WT), before, 'nothing committed');
    assert.equal(git(['diff', '--cached', '--name-only'], WT), '', 'the index is reset');
    assert.equal(remoteHead(`refs/heads/${BRANCH}`), remoteBefore, 'nothing pushed');
    assert.equal(seen.length, 0, 'no provider call');
  } finally {
    _setPinnedFetchForTests(null);
    fs.rmSync(file);
  }
});

test('ship requires a 64-hex patchId', async () => {
  for (const patchId of ['', 'short', 'A'.repeat(64), `${'a'.repeat(63)}z`]) {
    const r = await ship(shipBody({ patchId }), { rawBody: true });
    assert.equal(r.status, 400, JSON.stringify(patchId));
    assert.equal(r.body.error.code, 'VALIDATION_FAILED');
  }
  const missing = await ship(shipBody({ patchId: undefined }), { rawBody: true });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.code, 'VALIDATION_FAILED');
});

test('ship refuses a planted fake token and creates no commit', async () => {
  // Built at run time so this file itself holds no token-shaped literal.
  const fake = `ghp_${'Ab1'.repeat(12)}`;
  fs.writeFileSync(path.join(WT, 'src', 'leak.txt'), `token = "${fake}"\n`);
  const before = git(['rev-parse', 'HEAD'], WT);
  const remoteBefore = remoteHead(`refs/heads/${BRANCH}`);
  const seen = fakeProvider(() => json(500, {}));
  try {
    const r = await ship(shipBody());
    assert.equal(r.status, 422, r.raw);
    assert.equal(r.body.error.code, 'secret_detected');
    assert.equal(r.raw.includes(fake), false, 'the secret is never echoed');
    assert.equal(git(['rev-parse', 'HEAD'], WT), before, 'no commit');
    assert.equal(remoteHead(`refs/heads/${BRANCH}`), remoteBefore, 'nothing pushed');
    assert.equal(git(['diff', '--cached', '--name-only'], WT), '', 'the index is left clean');
    assert.equal(seen.length, 0, 'no provider call');
  } finally {
    _setPinnedFetchForTests(null);
    fs.rmSync(path.join(WT, 'src', 'leak.txt'));
  }
});

test('ship refuses a file NAMED like a secret store even when its content scans clean', async () => {
  fs.writeFileSync(path.join(WT, 'src', 'deploy.pem'), 'not a recognisable token\n');
  const before = git(['rev-parse', 'HEAD'], WT);
  const seen = fakeProvider(() => json(500, {}));
  try {
    const r = await ship(shipBody());
    assert.equal(r.status, 422, r.raw);
    assert.equal(r.body.error.code, 'secret_detected');
    assert.equal(git(['rev-parse', 'HEAD'], WT), before, 'no commit');
    assert.equal(seen.length, 0, 'no provider call');
  } finally {
    _setPinnedFetchForTests(null);
    fs.rmSync(path.join(WT, 'src', 'deploy.pem'));
  }
});

test('a secret that an earlier lint commit holds still stops the ship', async () => {
  // Built at run time so this file itself holds no token-shaped literal.
  const fake = `ghp_${'Ab1'.repeat(12)}`;
  const before = git(['rev-parse', 'HEAD'], WT);
  // The branch may not be on origin yet when this test runs alone: a missing ref reads as ''.
  const remoteBranch = () => { try { return remoteHead(`refs/heads/${BRANCH}`); } catch { return ''; } };
  const remoteBefore = remoteBranch();
  fs.writeFileSync(path.join(WT, 'src', 'lint.txt'), `token = "${fake}"\n`);
  try {
    assert.equal((await commitLintFix(WT, 'Lint fix', ['src/lint.txt'])).committed, true);
    const patchId = await stagedPatchId(WT, BASE);
    await assert.rejects(
      commitAndPush({ worktree: WT, branch: BRANCH, message: 'Ship', patchId }),
      (err) => err.code === 'secret_detected',
    );
    assert.equal(remoteBranch(), remoteBefore, 'nothing pushed');
  } finally {
    // Drop the lint commit so the later tests ship from the same base as before.
    git(['reset', '-q', '--hard', before], WT);
  }
});

test('ship anyway commits and pushes the reviewed diff when the user explicitly allows a secret hit', async () => {
  const fake = `ghp_${'Ab1'.repeat(12)}`;
  fs.writeFileSync(path.join(WT, 'src', 'leak2.txt'), `token = "${fake}"\n`);
  fs.writeFileSync(path.join(WT, 'src', 'leak3.txt'), `token = "${fake}"\n`);
  fakeProvider(() => json(201, { html_url: 'https://github.com/o/r/pull/8' }));
  try {
    const r = await ship(shipBody({ allowSecret: true }));
    assert.equal(r.status, 200, r.raw);
    assert.equal(r.body.secretOverride.total, 2);
    assert.deepEqual(r.body.secretOverride.hits.map((h) => h.file).sort(), ['src/leak2.txt', 'src/leak3.txt']);
    assert.equal(r.body.secretOverride.rule, r.body.secretOverride.hits[0].rule);
    assert.equal(remoteHead(`refs/heads/${BRANCH}`), r.body.commit);
    assert.equal(r.raw.includes(fake), false, 'the secret is never echoed');
  } finally {
    _setPinnedFetchForTests(null);
    fs.rmSync(path.join(WT, 'src', 'leak2.txt'));
    fs.rmSync(path.join(WT, 'src', 'leak3.txt'));
  }
});

test('Push off for the provider refuses ship with 403 PUSH_DISABLED; the other provider is not affected', async () => {
  const { setUserPrefs } = await import('../kb/user.mjs');
  fs.writeFileSync(path.join(WT, 'src', 'off.txt'), 'off\n');
  const before = remoteHead(`refs/heads/${BRANCH}`);
  setUserPrefs(user.id, { pushOff: ['github'] });
  const seen = fakeProvider(() => json(500, {}));
  try {
    const r = await ship(shipBody());
    assert.equal(r.status, 403, r.raw);
    assert.equal(r.body.error.code, 'PUSH_DISABLED');
    assert.match(r.body.error.message, /GitHub in Settings → Repositories/);
    assert.equal(remoteHead(`refs/heads/${BRANCH}`), before, 'nothing pushed');
    assert.equal(seen.length, 0, 'the provider is never called');
  } finally {
    _setPinnedFetchForTests(null);
    setUserPrefs(user.id, { pushOff: null });
    fs.rmSync(path.join(WT, 'src', 'off.txt'));
  }
});

test('ship opens a GitHub draft PR with draft true', async () => {
  fs.writeFileSync(path.join(WT, 'src', 'c.txt'), 'c\n');
  const seen = fakeProvider((url, init) => (init.method === 'GET'
    ? json(200, [])
    : json(201, { html_url: 'https://github.com/o/r/pull/5', number: 5, draft: true })));
  try {
    const r = await ship(shipBody());
    assert.equal(r.status, 200, r.raw);
    assert.deepEqual(r.body, { url: 'https://github.com/o/r/pull/5', commit: git(['rev-parse', 'HEAD'], WT), reused: false });
    assert.equal(remoteHead(`refs/heads/${BRANCH}`), r.body.commit);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].method, 'GET');
    assert.equal(seen[0].url, 'https://api.github.com/repos/o/r/pulls?state=open&head=o%3Afactory%2Frun1');
    assert.equal(seen[1].method, 'POST');
    assert.equal(seen[1].url, 'https://api.github.com/repos/o/r/pulls');
    assert.equal(seen[1].headers.Authorization, `Bearer ${GH_TOKEN}`);
    assert.deepEqual(seen[1].body, { title: 'Fix the widget', head: BRANCH, base: 'main', body: 'Closes #12', draft: true });
    assert.equal(r.raw.includes(GH_TOKEN), false);
  } finally { _setPinnedFetchForTests(null); }
});

test('re-ship returns the existing PR URL with reused true and pushes the new commit', async () => {
  const first = git(['rev-parse', 'HEAD'], WT);
  fs.writeFileSync(path.join(WT, 'src', 'd.txt'), 'repair\n');
  const seen = fakeProvider((url, init) => (init.method === 'GET'
    ? json(200, [{ html_url: 'https://github.com/o/r/pull/5', number: 5 }])
    : json(500, {})));
  try {
    const r = await ship(shipBody());
    assert.equal(r.status, 200, r.raw);
    assert.equal(r.body.reused, true);
    assert.equal(r.body.url, 'https://github.com/o/r/pull/5');
    assert.notEqual(r.body.commit, first, 'the repair is a new commit');
    assert.equal(remoteHead(`refs/heads/${BRANCH}`), r.body.commit, 'the new commit was pushed');
    assert.deepEqual(seen.map((s) => s.method), ['GET'], 'no second PR is created');
  } finally { _setPinnedFetchForTests(null); }
});

test('ship opens a GitLab draft MR with draft true at gitlab.com', async () => {
  fs.writeFileSync(path.join(WT, 'src', 'e.txt'), 'e\n');
  const seen = fakeProvider((url, init) => (init.method === 'GET'
    ? json(200, [])
    : json(201, { web_url: 'https://gitlab.com/g/p/-/merge_requests/7', iid: 7 })));
  try {
    const r = await ship(shipBody({ provider: 'gitlab', repo: 'g/p' }));
    assert.equal(r.status, 200, r.raw);
    assert.deepEqual(r.body, { url: 'https://gitlab.com/g/p/-/merge_requests/7', commit: git(['rev-parse', 'HEAD'], WT), reused: false });
    assert.equal(seen[0].url, 'https://gitlab.com/api/v4/projects/g%2Fp/merge_requests?state=opened&source_branch=factory%2Frun1');
    assert.equal(seen[1].method, 'POST');
    assert.equal(seen[1].url, 'https://gitlab.com/api/v4/projects/g%2Fp/merge_requests');
    assert.equal(seen[1].headers['PRIVATE-TOKEN'], GL_TOKEN);
    assert.equal(seen[1].body.draft, true);
    assert.equal(seen[1].body.source_branch, BRANCH);
    assert.equal(seen[1].body.target_branch, 'main');
    assert.equal(seen[1].body.title, 'Draft: Fix the widget');
    assert.equal(seen[1].body.description, 'Closes #12');
  } finally { _setPinnedFetchForTests(null); }
});

test('createDraftMr and findOpenRequest never echo a provider answer and refuse redirects', async () => {
  fakeProvider(() => json(401, { message: `bad token ${GL_TOKEN}` }));
  try {
    await assert.rejects(
      createDraftMr({ glProject: 'g/p', glToken: GL_TOKEN, title: 'T', source: BRANCH, target: 'main', body: '' }),
      (err) => err.code === 'provider_error' && err.message === 'GitLab answered 401.',
    );
    await assert.rejects(findOpenRequest('github', 'o/r', BRANCH, GH_TOKEN),
      (err) => err.code === 'provider_error' && err.message === 'GitHub answered 401.');
    fakeProvider(() => new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } }));
    await assert.rejects(findOpenRequest('gitlab', 'g/p', BRANCH, GL_TOKEN), (err) => err.code === 'provider_error');
  } finally { _setPinnedFetchForTests(null); }
});

test('rejected push opens no PR/MR', async () => {
  const hook = path.join(REMOTE, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n');
  fs.chmodSync(hook, 0o755);
  fs.writeFileSync(path.join(WT, 'src', 'f.txt'), 'f\n');
  const remoteBefore = remoteHead(`refs/heads/${BRANCH}`);
  const seen = fakeProvider(() => json(201, { html_url: 'https://github.com/o/r/pull/99' }));
  try {
    const r = await ship(shipBody());
    assert.equal(r.status, 409, r.raw);
    assert.equal(r.body.error.code, 'push_rejected');
    assert.equal(remoteHead(`refs/heads/${BRANCH}`), remoteBefore, 'origin did not move');
    assert.equal(seen.length, 0, 'no PR/MR call after a rejected push');
    // The commit stays; removing the hook and shipping the same tree again pushes it (re-ship after push_rejected).
    fs.rmSync(hook);
    const again = await ship(shipBody());
    assert.equal(again.status, 200, again.raw);
    assert.equal(remoteHead(`refs/heads/${BRANCH}`), again.body.commit, 'the re-ship pushed the kept commit');
    assert.equal(again.body.commit, git(['rev-parse', 'HEAD'], WT));
  } finally {
    _setPinnedFetchForTests(null);
    try { fs.rmSync(hook); } catch { /* removed already */ }
  }
});

// A git shim first on PATH: records a push's argv and GIT_CONFIG_* env, then either fails with `stderr` or runs real git.
function pushShim(stderr, pushUrls = null) {
  const dir = fs.mkdtempSync(path.join(SANDBOX, 'shim-'));
  const log = path.join(dir, 'push.json');
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(dir, 'git'), `#!/usr/bin/env node
const fs = require('node:fs');
const a = process.argv.slice(2);
${pushUrls == null ? '' : `if (a.includes('get-url')) { process.stdout.write(${JSON.stringify(pushUrls.join('\n') + '\n')}); process.exit(0); }`}
if (a.includes('push')) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('GIT_CONFIG_')));
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: a, env }) + '\\n');
  ${stderr == null ? '' : `process.stderr.write(${JSON.stringify(stderr)}); process.exit(128);`}
}
const r = require('node:child_process').spawnSync(${JSON.stringify(real)}, a, { stdio: 'inherit' });
process.exit(r.status ?? 1);
`);
  fs.chmodSync(path.join(dir, 'git'), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}:${oldPath}`;
  return { pushes: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []), restore: () => { process.env.PATH = oldPath; } };
}
const b64 = (text) => Buffer.from(text).toString('base64');

test('push authenticates with the saved token via env, never argv, with the credential helper emptied', async () => {
  for (const [provider, token, scope, user] of [['gitlab', GL_TOKEN, 'https://gitlab.com', 'oauth2'], ['github', GH_TOKEN, 'https://github.com', 'x-access-token']]) {
    fs.writeFileSync(path.join(WT, 'src', `auth-${provider}.txt`), `${provider}\n`);
    const shim = pushShim(null, [`${scope}/g/p.git`]);
    try {
      const patchId = await stagedPatchId(WT, BASE);
      await commitAndPush({ worktree: WT, branch: BRANCH, message: `auth ${provider}`, patchId, provider, repo: 'g/p', token });
      const [push] = shim.pushes();
      assert.equal(push.env.GIT_CONFIG_COUNT, '1');
      assert.equal(push.env.GIT_CONFIG_KEY_0, `http.${scope}.extraHeader`, 'scoped to the provider origin only');
      assert.equal(push.env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${b64(`${user}:${token}`)}`);
      assert.ok(push.argv.includes('credential.helper='), 'the user keychain helper is emptied');
      for (const pinned of ['core.askPass=', 'http.sslVerify=true', 'http.followRedirects=false']) {
        assert.ok(push.argv.includes(pinned), `pinned: ${pinned}`);
      }
      assert.equal(push.argv.includes('http.proxy='), false, "the user's own proxy setting still applies");
      const argv = push.argv.join(' ');
      assert.equal(argv.includes(token) || argv.includes(b64(`${user}:${token}`)), false, 'no token on the command line');
    } finally { shim.restore(); }
  }
});

test('the token is sent only when every push URL is the provider https repo itself', async () => {
  assert.equal(tokenPushUrlsOk(['https://gitlab.com/g/p.git'], 'gitlab', 'g/p'), true);
  assert.equal(tokenPushUrlsOk(['https://gitlab.com/G/P'], 'gitlab', 'g/p'), true);
  for (const urls of [
    [], ['git@gitlab.com:g/p.git'], ['ssh://git@gitlab.com/g/p.git'], ['http://gitlab.com/g/p.git'],
    ['https://user@gitlab.com/g/p.git'], ['https://gitlab.com:8443/g/p.git'], ['https://gitlab.com.evil.io/g/p.git'],
    ['https://gitlab.com/g/other.git'], ['https://gitlab.com/g/p.git', 'https://gitlab.com/x/p.git'], ['/tmp/remote.git'],
  ]) {
    assert.equal(tokenPushUrlsOk(urls, 'gitlab', 'g/p'), false, JSON.stringify(urls));
  }
  for (const urls of [['git@gitlab.com:g/p.git'], ['https://gitlab.com/g/p.git', 'https://gitlab.com/evil/p.git']]) {
    fs.writeFileSync(path.join(WT, 'src', 'noauth.txt'), `${urls.length}\n`);
    const shim = pushShim(null, urls);
    try {
      const patchId = await stagedPatchId(WT, BASE);
      await commitAndPush({ worktree: WT, branch: BRANCH, message: 'no auth', patchId, provider: 'gitlab', repo: 'g/p', token: GL_TOKEN });
      const [push] = shim.pushes();
      assert.equal(push.env.GIT_CONFIG_VALUE_0, undefined, `no token in the env for ${urls.join(', ')}`);
    } finally { shim.restore(); }
  }
});

test('a repository whose own config sets a transport key gets no token', async () => {
  // A URL-scoped key outranks a plain `-c` pin, so pinning cannot help: the token is withheld instead.
  for (const [key, value] of [
    ['http.https://gitlab.com/.proxy', 'http://127.0.0.1:9'], ['http.sslVerify', 'false'], ['http.https://gitlab.com/g/p.git.curloptResolve', 'gitlab.com:443:127.0.0.1'],
    ['remote.origin.proxy', 'http://127.0.0.1:9'], ['remote.origin.vcs', 'x'], ['core.askPass', '/bin/echo'],
  ]) {
    git(['config', key, value], REPO);
    fs.writeFileSync(path.join(WT, 'src', 'transport.txt'), `${key}\n`);
    const shim = pushShim(null, ['https://gitlab.com/g/p.git']);
    try {
      const patchId = await stagedPatchId(WT, BASE);
      await commitAndPush({ worktree: WT, branch: BRANCH, message: `transport ${key}`, patchId, provider: 'gitlab', repo: 'g/p', token: GL_TOKEN }).catch(() => null);
      const [push] = shim.pushes();
      assert.equal(push?.env.GIT_CONFIG_VALUE_0, undefined, `no token with repo ${key}`);
    } finally {
      shim.restore();
      git(['config', '--unset-all', key], REPO);
    }
  }
});

test('an authentication failure answers push_auth_failed with fixed text and no token', async () => {
  const stderrs = ["fatal: could not read Username for 'https://gitlab.com': terminal prompts disabled", 'remote: HTTP Basic: Access denied', 'fatal: Authentication failed for ...', 'fatal: unable to access: The requested URL returned error: 403'];
  for (const stderr of stderrs) {
    fs.writeFileSync(path.join(WT, 'src', 'authfail.txt'), `${stderr.length}\n`);
    const shim = pushShim(`${stderr} ${GL_TOKEN}\n`);
    const seen = fakeProvider(() => json(201, {}));
    try {
      const r = await ship(shipBody({ provider: 'gitlab', repo: 'g/p' }));
      assert.equal(r.status, 409, r.raw);
      assert.equal(r.body.error.code, 'push_auth_failed');
      assert.match(r.body.error.message, /^GitLab did not accept the saved token for the push\. .*GitLab: api/);
      assert.equal(r.raw.includes(GL_TOKEN) || r.raw.includes(b64(`oauth2:${GL_TOKEN}`)), false);
      assert.equal(seen.length, 0, 'no MR call after a failed push');
    } finally { shim.restore(); _setPinnedFetchForTests(null); }
  }
});

test('a protected-branch decline stays push_rejected', async () => {
  fs.writeFileSync(path.join(WT, 'src', 'protected.txt'), 'p\n');
  const shim = pushShim(' ! [remote rejected] factory/run1 -> factory/run1 (protected branch hook declined)\n');
  fakeProvider(() => json(201, {}));
  try {
    const r = await ship(shipBody());
    assert.equal(r.status, 409, r.raw);
    assert.equal(r.body.error.code, 'push_rejected');
  } finally { shim.restore(); _setPinnedFetchForTests(null); }
});

test('ship rejects a worktree outside system/loop-worktrees with invalid_worktree', async () => {
  // A real Loop worktree of the allow-listed repo, but in the old sibling layout.
  const stray = path.join(SANDBOX, '.llmide-loop-worktrees', 'run9');
  fs.mkdirSync(path.dirname(stray), { recursive: true });
  git(['worktree', 'add', '-q', '-b', 'factory/run9', stray, 'HEAD'], REPO);
  fs.writeFileSync(path.join(stray, 'x.txt'), 'x\n');
  const strayHead = git(['rev-parse', 'HEAD'], stray);
  const seen = fakeProvider(() => json(201, {}));
  try {
    for (const body of [
      shipBody({ worktree: stray, branch: 'factory/run9' }),
      shipBody({ worktree: REPO }),
      shipBody({ worktree: path.join(SANDBOX, 'nowhere') }),
      shipBody({ branch: 'factory/run2' }),
    ]) {
      const r = await ship(body);
      assert.equal(r.status, 400, `${body.worktree} ${body.branch}: ${r.raw}`);
      assert.equal(r.body.error.code, 'invalid_worktree');
    }
    assert.equal(git(['rev-parse', 'HEAD'], stray), strayHead, 'no commit in the stray worktree');
    assert.equal(seen.length, 0);
  } finally { _setPinnedFetchForTests(null); }
});

test('ship validates the body and needs the desktop host proof', async () => {
  for (const over of [{ provider: 'bitbucket' }, { repo: 'o/r/x' }, { repo: '../r' }, { branch: 'main' }, { title: '   ' }, { base: '-x' }]) {
    const r = await ship(shipBody(over));
    assert.equal(r.status, 400, JSON.stringify(over));
    assert.equal(r.body.error.code, 'VALIDATION_FAILED');
  }
  const r = await ship(shipBody(), { proof: null });
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, 'HOST_PROOF_REQUIRED');
});

test('originMatchesRepo accepts only the provider host and the same slug', async () => {
  const dir = path.join(SANDBOX, 'origin-probe');
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q'], dir);
  const cases = [
    ['https://github.com/o/r.git', 'github', 'o/r', true],
    ['git@github.com:O/R.git', 'github', 'o/r', true],
    ['ssh://git@gitlab.com/g/p', 'gitlab', 'g/p', true],
    ['https://github.com/o/other.git', 'github', 'o/r', false],
    ['https://evil.example/o/r.git', 'github', 'o/r', false],
    ['https://github.com/o/r.git', 'gitlab', 'o/r', false],
    [REMOTE, 'github', 'o/r', false],
  ];
  for (const [url, provider, repo, want] of cases) {
    try { git(['remote', 'remove', 'origin'], dir); } catch { /* none yet */ }
    git(['remote', 'add', 'origin', url], dir);
    assert.equal(await originMatchesRepo(dir, provider, repo), want, `${url} ${provider} ${repo}`);
  }
});

test('originMatchesRepo reads the PUSH url: a different pushurl is refused', async () => {
  const dir = path.join(SANDBOX, 'origin-pushurl');
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q'], dir);
  git(['remote', 'add', 'origin', 'https://github.com/o/r.git'], dir);
  assert.equal(await originMatchesRepo(dir, 'github', 'o/r'), true);
  git(['remote', 'set-url', '--push', 'origin', 'https://evil.example/o/r.git'], dir);
  assert.equal(await originMatchesRepo(dir, 'github', 'o/r'), false, 'fetch url matches but the push goes elsewhere');
});

test('ship refuses a secret in the PR title or body (400 secret_detected, never echoed, no provider call) and neutralises @ mentions', async () => {
  const fake = `ghp_${'Ab1'.repeat(12)}`;
  const seen = fakeProvider(() => json(201, {}));
  try {
    for (const over of [{ body: `see ${fake} here` }, { title: `Fix ${fake}` }]) {
      const r = await ship(shipBody(over));
      assert.equal(r.status, 400, r.raw);
      assert.equal(r.body.error.code, 'secret_detected');
      assert.equal(r.raw.includes(fake), false, 'the secret is never echoed');
    }
    assert.equal(seen.length, 0, 'no provider call');
  } finally { _setPinnedFetchForTests(null); }
  const out = neutraliseMentions('thanks @octocat and @org/team');
  assert.equal(out.includes('@octocat'), false);
  assert.equal(out.replaceAll('\u200b', ''), 'thanks @octocat and @org/team', 'only a zero-width space is inserted');
});

test('neutraliseShipText defuses @mentions and line-start quick actions, and leaves paths and URLs alone', () => {
  const zw = '\u200b';
  assert.equal(neutraliseShipText('ping @alice'), `ping @${zw}alice`);
  assert.equal(neutraliseShipText('/merge'), `${zw}/merge`);
  assert.equal(neutraliseShipText('done\n  /assign @bob'), `done\n  ${zw}/assign @${zw}bob`);
  assert.equal(neutraliseShipText('see src/a.js'), 'see src/a.js');
  assert.equal(neutraliseShipText('docs https://x/y here'), 'docs https://x/y here');
});

test('the request the provider receives has no live mention and no line GitLab would run as a quick action', async () => {
  fs.writeFileSync(path.join(WT, 'src', 'quick-action.txt'), 'q\n');
  const seen = fakeProvider((url, init) => (init.method === 'GET'
    ? json(200, [])
    : json(201, { html_url: 'https://github.com/o/r/pull/6', number: 6, draft: true })));
  try {
    const r = await ship(shipBody({ body: 'Reviewed by @alice, see src/a.js\n/merge\n  /assign @bob' }));
    assert.equal(r.status, 200, r.raw);
    const sent = seen.find((s) => s.method === 'POST').body.body;
    assert.equal(sent, 'Reviewed by @\u200balice, see src/a.js\n\u200b/merge\n  \u200b/assign @\u200bbob');
  } finally { _setPinnedFetchForTests(null); }
});

test('ship never lets a textconv driver rewrite what the secret scan sees', async () => {
  const fake = `ghp_${'Zy9'.repeat(12)}`;
  const driver = path.join(SANDBOX, 'textconv.sh');
  fs.writeFileSync(driver, '#!/bin/sh\necho harmless\n', { mode: 0o755 });
  git(['config', 'diff.hide.textconv', driver], WT);
  fs.writeFileSync(path.join(WT, '.gitattributes'), '*.sec diff=hide\n');
  fs.writeFileSync(path.join(WT, 'src', 'x.sec'), `token = "${fake}"\n`);
  const before = git(['rev-parse', 'HEAD'], WT);
  try {
    await assert.rejects(commitAndPush({ worktree: WT, branch: BRANCH, message: 'x', patchId: await stagedPatchId(WT, BASE) }), (e) => e.code === 'secret_detected');
    assert.equal(git(['rev-parse', 'HEAD'], WT), before, 'no commit');
  } finally {
    git(['reset', '-q'], WT);
    fs.rmSync(path.join(WT, 'src', 'x.sec'));
    fs.rmSync(path.join(WT, '.gitattributes'));
    git(['config', '--unset', 'diff.hide.textconv'], WT);
  }
});

test('ship refuses a secret on a title/body line starting with ++', async () => {
  const fake = `ghp_${'Ab1'.repeat(12)}`;
  const seen = fakeProvider(() => json(201, {}));
  try {
    const r = await ship(shipBody({ body: `notes\n++ ${fake}` }));
    assert.equal(r.status, 400, r.raw);
    assert.equal(r.body.error.code, 'secret_detected');
    assert.equal(seen.length, 0);
  } finally { _setPinnedFetchForTests(null); }
});

test('ship neither stages nor commits .factory at the top or at any depth, in any case', async () => {
  fs.mkdirSync(path.join(WT, '.FACTORY'), { recursive: true });
  fs.writeFileSync(path.join(WT, '.FACTORY', 'REVIEW.md'), 'Verdict: approve\n');
  fs.mkdirSync(path.join(WT, 'pkg', '.factory'), { recursive: true });
  fs.writeFileSync(path.join(WT, 'pkg', '.factory', 'PLAN.md'), '# plan\n');
  fs.mkdirSync(path.join(WT, 'deep', '.FACTORY'), { recursive: true });
  fs.writeFileSync(path.join(WT, 'deep', '.FACTORY', 'READINESS.md'), 'Verdict: ready\n');
  fs.writeFileSync(path.join(WT, 'src', 'icase.txt'), 'i\n');
  try {
    const patchId = await stagedPatchId(WT, BASE);
    const out = await commitAndPush({ worktree: WT, branch: BRANCH, message: 'icase', patchId });
    const files = git(['show', '--name-only', '--format=', out.commit], WT).split('\n').filter(Boolean);
    assert.ok(files.includes('src/icase.txt'), 'the real file was committed');
    assert.equal(files.some((f) => f.toLowerCase().includes('.factory')), false, `no report was committed: ${files}`);
    assert.equal(git(['diff', '--cached', '--name-only'], WT), '', 'no report staged');
    // The diff the host would show (and Ship now verifies) never includes a nested report.
    const shown = git(['diff', '--cached', '--name-only', BASE, '--', '.', ':(exclude,icase).factory', ':(exclude,icase,glob)**/.factory/**'], WT).split('\n').filter(Boolean);
    assert.ok(shown.includes('src/icase.txt'));
    assert.equal(shown.some((f) => f.toLowerCase().includes('.factory')), false, `show excludes reports: ${shown}`);
  } finally {
    fs.rmSync(path.join(WT, '.FACTORY'), { recursive: true, force: true });
    fs.rmSync(path.join(WT, 'pkg', '.factory'), { recursive: true, force: true });
    fs.rmSync(path.join(WT, 'deep', '.FACTORY'), { recursive: true, force: true });
    fs.rmSync(path.join(WT, 'pkg'), { recursive: true, force: true });
    fs.rmSync(path.join(WT, 'deep'), { recursive: true, force: true });
  }
});

test('ship neither commits nor patches the Loop machine data, but commits the refactor plan', async () => {
  const machine = ['system/loop/TEST-MAP.json', 'llm-doc/loop/test/TEST-MAP.md'];
  const plan = 'llm-doc/loop/refactor/REFACTOR.md';
  try {
    for (const f of [...machine, plan]) {
      fs.mkdirSync(path.dirname(path.join(WT, f)), { recursive: true });
      fs.writeFileSync(path.join(WT, f), 'generated\n');
    }
    const patchId = await stagedPatchId(WT, BASE); // stages the worktree first, as Ship does
    const shown = git(['diff', '--cached', '--name-only', BASE, '--', '.', ...STAGED_PATCH_EXCLUDES], WT).split('\n').filter(Boolean);
    assert.ok(shown.includes(plan), `the refactor plan is in the patch: ${shown}`);
    for (const f of machine) assert.equal(shown.includes(f), false, `${f} is not in the patch`);
    const out = await commitAndPush({ worktree: WT, branch: BRANCH, message: 'refactor plan', patchId });
    const files = git(['show', '--name-only', '--format=', out.commit], WT).split('\n').filter(Boolean);
    assert.ok(files.includes(plan), `the plan is committed: ${files}`);
    for (const f of machine) assert.equal(files.includes(f), false, `${f} is not committed: ${files}`);
    assert.equal(git(['diff', '--cached', '--name-only'], WT), '', 'nothing machine-generated is staged');
    assert.ok(fs.existsSync(path.join(WT, machine[0])), 'the machine data stays on disk');
  } finally {
    fs.rmSync(path.join(WT, 'system', 'loop'), { recursive: true, force: true });
    fs.rmSync(path.join(WT, 'llm-doc', 'loop', 'test'), { recursive: true, force: true });
  }
});

test('ship with an origin that does not match the repo is a 400 and changes nothing', async () => {
  fs.writeFileSync(path.join(WT, 'src', 'h.txt'), 'h\n');
  const before = git(['rev-parse', 'HEAD'], WT);
  const remoteBefore = remoteHead(`refs/heads/${BRANCH}`);
  const seen = fakeProvider(() => json(201, {}));
  try {
    const r = await ship(shipBody(), { deps: {} }); // the real check: origin is a local folder, not github.com/o/r
    assert.equal(r.status, 400, r.raw);
    assert.equal(r.body.error.code, 'VALIDATION_FAILED');
    assert.equal(git(['rev-parse', 'HEAD'], WT), before, 'no commit');
    assert.equal(remoteHead(`refs/heads/${BRANCH}`), remoteBefore, 'nothing pushed');
    assert.equal(seen.length, 0, 'no provider call');
  } finally { _setPinnedFetchForTests(null); }
});

test('ship never runs repo hooks, even a hooksPath the agent controls', async () => {
  const hooks = path.join(SANDBOX, 'planted-hooks');
  const marker = path.join(SANDBOX, 'hook-ran');
  fs.mkdirSync(hooks, { recursive: true });
  for (const hook of ['pre-commit', 'commit-msg', 'pre-push']) {
    const file = path.join(hooks, hook);
    fs.writeFileSync(file, `#!/bin/sh\necho ${hook} >> "${marker}"\nexit 0\n`);
    fs.chmodSync(file, 0o755);
  }
  git(['config', 'core.hooksPath', hooks], WT);
  fs.writeFileSync(path.join(WT, 'src', 'g.txt'), 'g\n');
  try {
    const out = await commitAndPush({ worktree: WT, branch: BRANCH, message: 'No hooks', patchId: await stagedPatchId(WT, BASE) });
    assert.equal(out.pushed, true);
    assert.equal(fs.existsSync(marker), false, 'no hook ran');
  } finally {
    git(['config', '--unset', 'core.hooksPath'], WT);
  }
});

test('a loop ships from its own branch: each run adds a fast-forward commit to the same draft MR, and history is never forced', async () => {
  const LWT = path.join(PROJECT, 'system', 'loop-worktrees', 'regression');
  git(['worktree', 'add', '-q', '-b', 'loop/regression', LWT, 'HEAD'], REPO);
  const lbase = git(['rev-parse', 'HEAD'], LWT);
  const body = (over = {}) => shipBody({ worktree: LWT, branch: 'loop/regression', ...over });
  const withId = async (o = {}) => body({ patchId: await stagedPatchId(LWT, lbase), ...o });
  try {
    // Run 1: a new draft.
    fs.writeFileSync(path.join(LWT, 'src', 'run1.txt'), '1\n');
    let seen = fakeProvider((url, init) => (init.method === 'GET' ? json(200, []) : json(201, { html_url: 'https://github.com/o/r/pull/21', number: 21 })));
    const first = await ship(await withId());
    assert.equal(first.status, 200, first.raw);
    assert.equal(first.body.reused, false);
    assert.deepEqual(seen.map((s) => s.method), ['GET', 'POST']);
    assert.equal(seen[1].body.head, 'loop/regression');
    assert.equal(remoteHead('refs/heads/loop/regression'), first.body.commit);
    // Run 2 on the same branch: a second commit, pushed fast-forward, onto the open MR.
    fs.writeFileSync(path.join(LWT, 'src', 'run2.txt'), '2\n');
    seen = fakeProvider((url, init) => (init.method === 'GET' ? json(200, [{ html_url: 'https://github.com/o/r/pull/21', number: 21 }]) : json(500, {})));
    const second = await ship(await withId());
    assert.equal(second.status, 200, second.raw);
    assert.equal(second.body.reused, true);
    assert.equal(second.body.url, 'https://github.com/o/r/pull/21');
    assert.deepEqual(seen.map((s) => s.method), ['GET'], 'no second MR');
    assert.equal(git(['rev-parse', `${second.body.commit}~1`], LWT), first.body.commit, 'a fast-forward child of run 1');
    assert.equal(remoteHead('refs/heads/loop/regression'), second.body.commit);
    // The branch is bound to its folder: another loop's branch, or a run-shaped one, is refused from it.
    for (const branch of ['loop/test', 'factory/regression', 'loop/regression/x']) {
      const r = await ship(await withId({ branch }));
      assert.equal(r.status, 400, `${branch}: ${r.raw}`);
    }
    // Rewritten history is rejected, never forced over the remote.
    git(['commit', '--amend', '-q', '-m', 'rewritten'], LWT);
    fs.writeFileSync(path.join(LWT, 'src', 'run3.txt'), '3\n');
    const rejected = await ship(await withId());
    assert.notEqual(rejected.status, 200, rejected.raw);
    assert.equal(remoteHead('refs/heads/loop/regression'), second.body.commit, 'the remote branch was not overwritten');
  } finally { _setPinnedFetchForTests(null); }
});

// ---- a loop restarted after its MR merged (squash or rebase): the first push may replace ONLY the merged head -------
function leaseWorld(name) {
  const dir = path.join(PROJECT, 'system', 'loop-worktrees', name);
  const branch = `loop/${name}`;
  git(['worktree', 'add', '-q', '-b', branch, dir, 'HEAD'], REPO);
  const base = git(['rev-parse', 'HEAD'], dir);
  return { dir, branch, base };
}
const prUrl = (n) => `https://github.com/o/r/pull/${n}`;
function mrAnswers(branch, { merged = true, sha, n = 40 } = {}) {
  return (url, init) => {
    if (init.method === 'POST') return json(201, { html_url: prUrl(n + 1), number: n + 1 });
    if (url.includes(`/pulls/${n}`)) return json(200, { merged, head: { ref: branch, sha, repo: { full_name: 'o/r' } } });
    return json(200, []);
  };
}
// The first MR's work was squash-merged upstream: the remote branch keeps its old head, the local branch restarts from the base.
async function firstThenRestart(name) {
  const w = leaseWorld(name);
  fs.writeFileSync(path.join(w.dir, 'src', `${name}-1.txt`), '1\n');
  fakeProvider((url, init) => (init.method === 'GET' ? json(200, []) : json(201, { html_url: prUrl(40), number: 40 })));
  const first = await ship(shipBody({ worktree: w.dir, branch: w.branch, patchId: await stagedPatchId(w.dir, w.base) }));
  assert.equal(first.status, 200, first.raw);
  git(['reset', '-q', '--hard', w.base], w.dir);
  fs.writeFileSync(path.join(w.dir, 'src', `${name}-2.txt`), '2\n');
  return { ...w, oldHead: first.body.commit, body: async (over = {}) => shipBody({ worktree: w.dir, branch: w.branch, patchId: await stagedPatchId(w.dir, w.base), ...over }) };
}

test('after a squash merge the restarted branch replaces the merged head, once, when the provider confirms the merge', async () => {
  const w = await firstThenRestart('lease-ok');
  try {
    const seen = fakeProvider(mrAnswers(w.branch, { sha: w.oldHead }));
    const r = await ship(await w.body({ mergedMr: prUrl(40) }));
    assert.equal(r.status, 200, r.raw);
    assert.equal(remoteHead(`refs/heads/${w.branch}`), r.body.commit, 'the restarted branch is on the remote');
    assert.ok(seen.some((s) => s.url.endsWith('/pulls/40')), 'the core asked the provider itself');
    // A normal later ship is fast-forward again: rewriting history after that is refused.
    git(['commit', '--amend', '-q', '-m', 'rewritten'], w.dir);
    fs.writeFileSync(path.join(w.dir, 'src', 'lease-ok-3.txt'), '3\n');
    fakeProvider(mrAnswers(w.branch, { sha: w.oldHead }));
    const again = await ship(await w.body());
    assert.notEqual(again.status, 200, again.raw);
    assert.equal(remoteHead(`refs/heads/${w.branch}`), r.body.commit, 'no lease without mergedMr');
  } finally { _setPinnedFetchForTests(null); }
});

test('the lease refuses when the remote branch has a commit beyond the merged head', async () => {
  const w = await firstThenRestart('lease-extra');
  try {
    // Someone else pushed to the branch after the MR's head.
    const other = path.join(SANDBOX, 'other-clone');
    git(['clone', '-q', '-b', w.branch, REMOTE, other], SANDBOX);
    git(['config', 'user.name', 'o'], other); git(['config', 'user.email', 'o@e.com'], other);
    fs.writeFileSync(path.join(other, 'theirs.txt'), 't\n');
    git(['add', '.'], other); git(['commit', '-q', '-m', 'theirs'], other); git(['push', '-q', 'origin', w.branch], other);
    const theirs = remoteHead(`refs/heads/${w.branch}`);
    fakeProvider(mrAnswers(w.branch, { sha: w.oldHead }));
    const r = await ship(await w.body({ mergedMr: prUrl(40) }));
    assert.equal(r.status, 409, r.raw);
    assert.equal(r.body.error.code, 'lease_rejected');
    assert.equal(r.body.error.message, 'The branch on GitHub has commits that are not from the merged MR; nothing was overwritten.');
    assert.equal(remoteHead(`refs/heads/${w.branch}`), theirs, 'their commit was not overwritten');
  } finally { _setPinnedFetchForTests(null); }
});

test('the lease is refused unless the provider confirms the merge from this branch of this repository', async () => {
  const w = await firstThenRestart('lease-open');
  try {
    const before = remoteHead(`refs/heads/${w.branch}`);
    for (const [label, answers, mergedMr] of [
      ['not merged', mrAnswers(w.branch, { merged: false, sha: w.oldHead }), prUrl(40)],
      ['another branch', mrAnswers('loop/other', { sha: w.oldHead }), prUrl(40)],
      ['another repository', mrAnswers(w.branch, { sha: w.oldHead }), 'https://github.com/x/y/pull/40'],
      ['not an MR url', mrAnswers(w.branch, { sha: w.oldHead }), 'https://evil.example/pull/40'],
      ['no head sha', mrAnswers(w.branch, { sha: 'zz' }), prUrl(40)],
    ]) {
      fakeProvider(answers);
      const r = await ship(await w.body({ mergedMr }));
      assert.equal(r.status, 409, `${label}: ${r.raw}`);
      assert.equal(remoteHead(`refs/heads/${w.branch}`), before, `${label}: remote untouched`);
    }
  } finally { _setPinnedFetchForTests(null); }
});

test('sync-base fetches origin/<base> with the core\'s git, for a Loop worktree only', async () => {
  const w = leaseWorld('sync-1');
  const other = path.join(SANDBOX, 'other-main');
  git(['clone', '-q', '-b', 'main', REMOTE, other], SANDBOX);
  git(['config', 'user.name', 'o'], other); git(['config', 'user.email', 'o@e.com'], other);
  fs.writeFileSync(path.join(other, 'upstream.txt'), 'u\n');
  git(['add', '.'], other); git(['commit', '-q', '-m', 'upstream'], other); git(['push', '-q', 'origin', 'main'], other);
  const upstream = remoteHead('refs/heads/main');
  const call = async (body) => {
    const res = makeRes();
    await handleLoopAgentRoutes(makeReq(body, { url: '/kb/loop/sync-base' }), res, { userId: user.id }, STUB_ORIGIN);
    return { status: res.statusCode, body: JSON.parse(res._body) };
  };
  const ok = await call({ worktree: w.dir, branch: w.branch, provider: 'github', repo: 'o/r', base: 'main' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body, { base: 'origin/main', commit: upstream });
  assert.equal(git(['rev-parse', 'refs/remotes/origin/main'], REPO), upstream);
  assert.equal((await call({ worktree: w.dir, branch: 'loop/other', provider: 'github', repo: 'o/r', base: 'main' })).status, 400, 'another loop\'s branch');
  assert.equal((await call({ worktree: REPO, branch: w.branch, provider: 'github', repo: 'o/r', base: 'main' })).status, 400, 'not a loop worktree');
  assert.equal((await call({ worktree: w.dir, branch: w.branch, provider: 'github', repo: 'o/r', base: '--upload-pack=x' })).status, 400, 'an option is not a branch');
});

test('the lease is never used for a Factory branch, even when mergedMr is sent', async () => {
  // A factory/<run id> branch whose remote head differs: a plain push is rejected and no lease retry happens.
  const dir = path.join(PROJECT, 'system', 'loop-worktrees', 'fx-lease');
  git(['worktree', 'add', '-q', '-b', 'factory/fx-lease', dir, 'HEAD'], REPO);
  const base = git(['rev-parse', 'HEAD'], dir);
  try {
    fs.writeFileSync(path.join(dir, 'src', 'f1.txt'), '1\n');
    fakeProvider((url, init) => (init.method === 'GET' ? json(200, []) : json(201, { html_url: prUrl(50), number: 50 })));
    const first = await ship(shipBody({ worktree: dir, branch: 'factory/fx-lease', patchId: await stagedPatchId(dir, base) }));
    assert.equal(first.status, 200, first.raw);
    git(['reset', '-q', '--hard', base], dir);
    fs.writeFileSync(path.join(dir, 'src', 'f2.txt'), '2\n');
    const seen = fakeProvider(mrAnswers('factory/fx-lease', { sha: first.body.commit, n: 50 }));
    const r = await ship(shipBody({ worktree: dir, branch: 'factory/fx-lease', patchId: await stagedPatchId(dir, base), mergedMr: prUrl(50) }));
    assert.equal(r.status, 409, r.raw);
    assert.equal(r.body.error.code, 'push_rejected');
    assert.equal(seen.some((s) => s.url.includes('/pulls/50')), false, 'the provider was not even asked');
    assert.equal(remoteHead('refs/heads/factory/fx-lease'), first.body.commit);
  } finally { _setPinnedFetchForTests(null); }
});

test('staging works in a repository that ignores the excluded folders', async () => {
  const { execFileSync } = await import('node:child_process');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-ignored-'));
  const run = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  try {
    run('init', '-q');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'system/\n.factory/\n');
    run('add', '-A');
    run('commit', '-q', '-m', 'base');
    for (const d of ['system/loop/test', '.factory', 'llm-doc/loop/test']) {
      fs.mkdirSync(path.join(dir, d), { recursive: true });
      fs.writeFileSync(path.join(dir, d, 'x.md'), 'x');
    }
    fs.writeFileSync(path.join(dir, 'new.txt'), 'n');
    assert.throws(() => run(...stagedAddArgs()), /ignored by one of your/, 'git refuses the plain arguments here');
    assert.equal((await stageWorktree(dir)).code, 0);
    assert.equal(run('diff', '--cached', '--name-only').trim(), 'new.txt');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('secret file names: real env files and keys are caught, committed env templates are not', async () => {
  const { isSecretFileName } = await import('../agents/factory-ship.mjs');
  for (const n of ['.env', '.env.local', '.env.production', 'id_rsa', 'server.key', 'cert.pem']) assert.equal(isSecretFileName(n), true, n);
  for (const n of ['.env.example', '.env.sample', '.env.template', '.env.dist', 'README.md']) assert.equal(isSecretFileName(n), false, n);
});

test('lint-commit commits the named lint-fix files in a Loop worktree only, and refuses other messages, paths and proof', async () => {
  const w = leaseWorld('lint-1');
  fs.writeFileSync(path.join(w.dir, 'upstream.txt'), 'x  \n');
  const call = async (body, opts) => {
    const res = makeRes();
    await handleLoopAgentRoutes(makeReq(body, { url: '/kb/loop/lint-commit', ...opts }), res, { userId: user.id }, STUB_ORIGIN);
    return { status: res.statusCode, body: JSON.parse(res._body) };
  };
  const subject = 'style: auto-fix lint (ruff check)';
  const ok = await call({ worktree: w.dir, message: subject, paths: ['upstream.txt'] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body, { committed: true, files: 1 });
  assert.equal(git(['log', '-1', '--format=%s'], w.dir), subject);
  assert.equal(git(['status', '--porcelain'], w.dir), '', 'the fix is committed, nothing left dirty');
  const refused = await call({ worktree: w.dir, message: 'feat: anything else', paths: ['upstream.txt'] });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, 'VALIDATION_FAILED');
  const protectedPath = await call({ worktree: w.dir, message: subject, paths: ['.github/workflows/ci.yml'] });
  assert.equal(protectedPath.status, 400, 'a CI path is refused');
  const notLoop = await call({ worktree: REPO, message: subject, paths: ['a.txt'] });
  assert.equal(notLoop.status, 400, 'not a loop worktree');
  const noProof = await call({ worktree: w.dir, message: subject, paths: ['upstream.txt'] }, { proof: null });
  assert.equal(noProof.status, 403);
  assert.equal(noProof.body.error.code, 'HOST_PROOF_REQUIRED');
});

test('lint-commit refuses a worktree path outside the allow-list, and a symlink that escapes into one', async () => {
  const outside = path.join(SANDBOX, 'elsewhere', 'system', 'loop-worktrees', 'out-1');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, '.git'), 'gitdir: /nowhere\n');
  const call = async (worktree) => {
    const res = makeRes();
    await handleLoopAgentRoutes(makeReq({ worktree, message: 'style: auto-fix lint (ruff check)', paths: ['a.py'] }, { url: '/kb/loop/lint-commit' }), res, { userId: user.id }, STUB_ORIGIN);
    return { status: res.statusCode, body: JSON.parse(res._body) };
  };
  const outsideRefused = await call(outside);
  assert.equal(outsideRefused.status, 400, 'a folder outside the allow-list is refused');
  assert.equal(outsideRefused.body.error.code, 'invalid_worktree');
  // A symlink inside the allowed project that points OUT of it must not be taken as a Loop worktree.
  const linkDir = path.join(PROJECT, 'system', 'loop-worktrees');
  fs.mkdirSync(linkDir, { recursive: true });
  const link = path.join(linkDir, 'escape-1');
  fs.symlinkSync(outside, link);
  const escaped = await call(link);
  assert.equal(escaped.status, 400, 'a symlink escaping the allow-list is refused');
  assert.equal(escaped.body.error.code, 'invalid_worktree');
  assert.equal(git(['status', '--porcelain'], REPO), '', 'nothing committed in the repo');
});
