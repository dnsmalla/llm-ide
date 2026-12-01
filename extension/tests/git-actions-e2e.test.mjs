// End-to-end tests of the Git actions the core runs for the app, against real git, fully offline.
//
// The owner's global config is modelled in a temporary HOME: `url."git@github.com:".insteadOf` and `pushInsteadOf`
// rewrite github.com https URLs to SSH. Every network path is closed on purpose: the proxy is a local port nothing
// listens on, and GIT_SSH_COMMAND is a recorder that never connects. A test that would have reached github.com over
// SSH or https therefore fails, and the recorder shows which transport git picked. No real token is used; the token
// below is a fake value that must never appear in an error message, a returned value or a recorded argv.
process.env.NODE_ENV = 'test'; // enables the pinned-fetch test seam used by the PR test below

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// The owner's rewrite plus `[http] proxy` pointing at the closed port. Ship's git runs with an allowlisted environment
// (agents/factory-ship.mjs gitEnv does not pass HTTPS_PROXY), so the proxy must come from the config git reads from HOME.
// Without it an https push would reach github.com for real whenever the machine has a network.
function ownerConfig(proxy) {
  return `[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n\tpushInsteadOf = https://github.com/\n[http]\n\tproxy = ${proxy}\n`;
}
const FAKE_TOKEN = 'ghp_FAKE_TOKEN_FOR_TESTS_ONLY_0123456789';
const ENV_KEYS = ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_SSH_COMMAND', 'RECORD_FILE', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy'];

// One fresh sandbox per test: a home with the owner's config, a recorder for ssh, and a closed proxy.
// A loopback port that is closed by the time a test uses it: bound, read, then closed. Any https attempt through it fails
// at once with a connection refused, and nothing leaves the machine.
async function closedProxy() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}

async function sandbox(t, name) {
  const closed = await closedProxy();
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `llmide-git-e2e-${name}-`)));
  t.after(() => { fs.rmSync(base, { recursive: true, force: true }); restoreEnv(); });
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(home, '.config'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gitconfig'), ownerConfig(closed) + '[user]\n\tname = Tester\n\temail = tester@example.com\n');
  const recorder = path.join(base, 'ssh-recorder.sh');
  const recordFile = path.join(base, 'ssh-calls.txt');
  fs.writeFileSync(recorder, `#!/bin/sh\necho "$@" >> "${recordFile}"\nexit 1\n`, { mode: 0o755 });
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  savedEnv = saved;
  Object.assign(process.env, {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GIT_SSH_COMMAND: recorder,
    RECORD_FILE: recordFile,
    HTTPS_PROXY: closed, https_proxy: closed, HTTP_PROXY: closed, http_proxy: closed,
    ALL_PROXY: closed, all_proxy: closed, NO_PROXY: '', no_proxy: '',
  });
  delete process.env.GIT_CONFIG_GLOBAL;
  return { base, home, recordFile, closed };
}

let savedEnv = null;
function restoreEnv() {
  if (!savedEnv) return;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  savedEnv = null;
}

// git for test setup: the owner's global config is never read, so the fixtures are plain.
const SETUP_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
// `owner: true` runs git with the owner's config (HOME) visible, for the control that proves the rewrite is live.
function git(cwd, args, { owner = false } = {}) {
  const env = owner ? { ...process.env } : { ...process.env, ...SETUP_ENV };
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function repo(dir, files = { 'README.md': 'hello\n' }) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), body);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-qm', 'first']);
  return dir;
}

const recorded = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

// The origin URL as the repository stores it (not the rewritten form `git remote get-url` prints).
const rawOrigin = (dir) => git(dir, ['config', '--get', 'remote.origin.url']);

test('git push from the host keeps an https origin on https under the owner rewrite and never reaches SSH', async (t) => {
  const { base, recordFile } = await sandbox(t, 'pin');
  const local = repo(path.join(base, 'local'));
  git(local, ['remote', 'add', 'origin', 'https://github.com/o/app.git']);
  git(local, ['commit', '--allow-empty', '-qm', 'second']);
  const { gitPush } = await import('../routes/host-api/git-push.mjs');

  await assert.rejects(() => gitPush(local), (e) => {
    assert.equal(e.code, 'push_failed');
    assert.ok(!String(e.message).includes(FAKE_TOKEN));
    return true;
  });
  assert.equal(recorded(recordFile), '', 'the owner SSH rewrite must not send the push to SSH');
  assert.equal(rawOrigin(local), 'https://github.com/o/app.git', 'origin config is untouched');
});

test('control: without the pin the owner rewrite does send the same push to SSH', async (t) => {
  const { base, recordFile } = await sandbox(t, 'control');
  const local = repo(path.join(base, 'local'));
  git(local, ['remote', 'add', 'origin', 'https://github.com/o/app.git']);
  git(local, ['commit', '--allow-empty', '-qm', 'second']);

  // The same push with no `-c` pin. The recorder must be called, which proves the rewrite is live in this harness.
  assert.throws(() => git(local, ['push', 'origin', 'HEAD'], { owner: true }));
  assert.match(recorded(recordFile), /github\.com/, 'git picked the SSH transport without the pin');
});

test('git push from the host succeeds to a local remote under the owner config', async (t) => {
  const { base } = await sandbox(t, 'push-ok');
  const bare = path.join(base, 'remote.git');
  git(base, ['init', '-q', '--bare', bare]);
  const local = repo(path.join(base, 'local'));
  git(local, ['remote', 'add', 'origin', bare]);
  git(local, ['push', '-q', '-u', 'origin', 'HEAD']);
  git(local, ['commit', '--allow-empty', '-qm', 'two']);
  const { gitPush } = await import('../routes/host-api/git-push.mjs');

  const out = await gitPush(local);
  assert.equal(out.ok, true);
  assert.equal(git(bare, ['log', '-1', '--format=%s', 'main']), 'two');
});

test('gitStatus lists modified and untracked files under the owner config', async (t) => {
  const { base } = await sandbox(t, 'status');
  const local = repo(path.join(base, 'local'));
  fs.writeFileSync(path.join(local, 'README.md'), 'changed\n');
  fs.writeFileSync(path.join(local, 'new.txt'), 'new\n');
  const { gitStatus } = await import('../routes/host-api/git-read.mjs');

  const st = await gitStatus(local);
  assert.equal(st.branch, 'main');
  assert.equal(st.clean, false);
  assert.equal(st.entries.find((e) => e.path === 'README.md')?.status, 'M', 'the modified file is listed as M');
  assert.ok(st.entries.some((e) => e.path === 'new.txt' && e.status === '??'));
});

test('gitCommit commits only the named paths and leaves other staged files staged', async (t) => {
  const { base } = await sandbox(t, 'commit');
  const local = repo(path.join(base, 'local'));
  fs.writeFileSync(path.join(local, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(local, 'b.txt'), 'b\n');
  git(local, ['add', 'b.txt']);
  const { gitCommit } = await import('../routes/host-api/git-commit.mjs');

  const out = await gitCommit(local, { message: 'add a', paths: ['a.txt'] });
  assert.match(out.commit, /^[0-9a-f]{4,}$/);
  assert.equal(git(local, ['log', '-1', '--format=%s']), 'add a');
  assert.deepEqual(git(local, ['show', '--name-only', '--format=', 'HEAD']).split('\n'), ['a.txt']);
  assert.match(git(local, ['status', '--porcelain']), /^A {2}b\.txt$/m, 'b.txt stays staged, not committed');
});

test('gitCommit refuses a denied path, a traversal and a nothing-to-commit repeat, and commits nothing', async (t) => {
  const { base } = await sandbox(t, 'commit-refuse');
  const local = repo(path.join(base, 'local'));
  fs.writeFileSync(path.join(local, '.env'), 'TOKEN=x\n');
  fs.writeFileSync(path.join(local, 'ok.txt'), 'ok\n');
  const { gitCommit } = await import('../routes/host-api/git-commit.mjs');
  const headBefore = git(local, ['rev-parse', 'HEAD']);

  await assert.rejects(() => gitCommit(local, { message: 'env', paths: ['.env'] }), (e) => e.code === 'invalid');
  await assert.rejects(() => gitCommit(local, { message: 'up', paths: ['../x'] }), (e) => e.code === 'invalid');
  assert.equal(git(local, ['rev-parse', 'HEAD']), headBefore, 'no commit after the refusals');

  await gitCommit(local, { message: 'ok', paths: ['ok.txt'] });
  await assert.rejects(() => gitCommit(local, { message: 'again', paths: ['ok.txt'] }), (e) => e.code === 'nothing_to_commit');
});

test('Ship commits and pushes a factory branch to a local origin under the owner config', async (t) => {
  const { base } = await sandbox(t, 'ship-ok');
  const bare = path.join(base, 'remote.git');
  git(base, ['init', '-q', '--bare', bare]);
  const wt = repo(path.join(base, 'wt'));
  git(wt, ['remote', 'add', 'origin', bare]);
  git(wt, ['switch', '-q', '-c', 'factory/run1']);
  fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature\n');
  const { commitAndPush, stagedPatchId } = await import('../agents/factory-ship.mjs');
  const base0 = git(wt, ['rev-parse', 'HEAD']);
  const patchId = await stagedPatchId(wt, base0);

  await commitAndPush({ worktree: wt, branch: 'factory/run1', message: 'add feature', patchId });
  assert.equal(git(bare, ['log', '-1', '--format=%s', 'factory/run1']), 'add feature');
});

test('Ship push to an https origin with a token fails at the network, never reaches SSH, and never echoes the token', async (t) => {
  const { base, recordFile } = await sandbox(t, 'ship-https');
  const wt = repo(path.join(base, 'wt'));
  git(wt, ['remote', 'add', 'origin', 'https://github.com/g/p.git']);
  git(wt, ['switch', '-q', '-c', 'factory/run2']);
  fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature\n');
  const { commitAndPush, stagedPatchId } = await import('../agents/factory-ship.mjs');
  const patchId = await stagedPatchId(wt, git(wt, ['rev-parse', 'HEAD']));

  await assert.rejects(
    () => commitAndPush({ worktree: wt, branch: 'factory/run2', message: 'add feature', patchId, provider: 'github', repo: 'g/p', token: FAKE_TOKEN }),
    (e) => {
      assert.equal(e.code, 'push_unreachable', `a closed network is an unreachable provider, got ${e.code}`);
      assert.ok(!String(e.message).includes(FAKE_TOKEN), 'the token must not be in the returned message');
      assert.ok(!JSON.stringify(e).includes(FAKE_TOKEN), 'the token must not be in the error object');
      return true;
    },
  );
  assert.equal(recorded(recordFile), '', 'the https origin must not be rewritten to SSH');
  assert.equal(rawOrigin(wt), 'https://github.com/g/p.git');
});

test('createDraftPr sends a draft PR to api.github.com with the token only in the Authorization header', async (t) => {
  sandbox(t, 'pr');
  const { _setPinnedFetchForTests } = await import('../server/pinned-fetch.mjs');
  const seen = [];
  _setPinnedFetchForTests(async (url, init) => {
    seen.push({ url: String(url), init });
    return new Response(JSON.stringify({ html_url: 'https://github.com/g/p/pull/7', number: 7 }), { status: 201 });
  });
  t.after(() => _setPinnedFetchForTests(null));
  const { createDraftPr } = await import('../agents/github-pr.mjs');

  const pr = await createDraftPr({ ghRepo: 'g/p', ghToken: FAKE_TOKEN, title: 't', head: 'factory/run3', base: 'main', body: 'b' });
  assert.equal(pr.html_url, 'https://github.com/g/p/pull/7');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://api.github.com/repos/g/p/pulls');
  assert.equal(seen[0].init.headers.Authorization, `Bearer ${FAKE_TOKEN}`);
  assert.equal(JSON.parse(seen[0].init.body).draft, true);
  assert.ok(!seen[0].url.includes(FAKE_TOKEN) && !seen[0].init.body.includes(FAKE_TOKEN), 'the token is not in the URL or body');
});

// The network failure of a Ship push is reported as unreachable, never as a remote refusal. The closed proxy makes git
// print curl's "Failed to connect" line (the bug this guards: it used to fall through to push_rejected).
test('a Ship push that fails at the network is reported as unreachable, not as a remote refusal', async (t) => {
  const { base } = await sandbox(t, 'ship-net');
  const wt = repo(path.join(base, 'wt'));
  git(wt, ['remote', 'add', 'origin', 'https://github.com/g/p.git']);
  git(wt, ['switch', '-q', '-c', 'factory/run4']);
  fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature\n');
  const { commitAndPush, stagedPatchId } = await import('../agents/factory-ship.mjs');
  const patchId = await stagedPatchId(wt, git(wt, ['rev-parse', 'HEAD']));

  await assert.rejects(
    () => commitAndPush({ worktree: wt, branch: 'factory/run4', message: 'add feature', patchId, provider: 'github', repo: 'g/p', token: FAKE_TOKEN }),
    (e) => {
      assert.equal(e.code, 'push_unreachable');
      assert.equal(e.message, 'Could not reach github.com to push. Check the network and try again. No pull or merge request was opened.');
      assert.doesNotMatch(e.message, /remote refused/);
      return true;
    },
  );
});

// One stderr sample per pattern family of pushFailureKind. The samples are git/curl/ssh wordings; the classifier must
// name each family, must not call a token rejection a network failure, and must leave a plain refusal alone.
test('pushFailureKind classifies each network family as unreachable and a token rejection as auth', async () => {
  const { pushFailureKind } = await import('../agents/factory-ship.mjs');
  const unreachable = [
    'fatal: unable to access \'https://github.com/g/p.git/\': Could not resolve host: github.com',
    'fatal: unable to access \'https://github.com/g/p.git/\': Failed to connect to github.com port 443: Connection refused',
    'fatal: unable to access \'https://github.com/g/p.git/\': Connection timed out after 30001 milliseconds',
    'fatal: unable to access \'https://github.com/g/p.git/\': Operation timed out',
    'ssh: connect to host github.com port 22: Network is unreachable',
    'ssh: connect to host github.com port 22: No route to host',
    'fatal: unable to access \'https://github.com/g/p.git/\': SSL connect error',
    'error: RPC failed; curl 56 OpenSSL SSL_read: unexpected eof while reading',
    'fatal: early EOF',
    'fatal: the remote end hung up unexpectedly',
    'error: RPC failed; HTTP 503 curl 22 The requested URL returned error: 503',
  ];
  for (const stderr of unreachable) assert.equal(pushFailureKind(stderr), 'unreachable', stderr);
  assert.equal(pushFailureKind('remote: Authentication failed for https://github.com/g/p.git/'), 'auth');
  assert.equal(pushFailureKind('fatal: unable to access \'https://github.com/g/p.git/\': The requested URL returned error: 403'), 'auth', 'a 403 is a token problem, not an outage');
  assert.equal(pushFailureKind('! [remote rejected] main -> main (protected branch hook declined)'), null, 'a refusal stays a refusal');
  assert.equal(pushFailureKind(''), null);
});

// Negatives: a refusal whose text happens to contain a network word stays a refusal, and an HTTP 4xx is never an outage.
test('pushFailureKind leaves refusals and HTTP 4xx answers alone even when their text names a network word', async () => {
  const { pushFailureKind } = await import('../agents/factory-ship.mjs');
  const refusals = [
    ' ! [rejected]        fix-ssl-config -> fix-ssl-config (non-fast-forward)\nerror: failed to push some refs to \'https://github.com/g/p.git\'',
    'remote: error: GH013: pre-receive hook declined: the check timed out\n! [remote rejected] main -> main (pre-receive hook declined)\nerror: failed to push some refs to \'https://github.com/g/p.git\'',
    'error: RPC failed; HTTP 413 curl 22 The requested URL returned error: 413',
    'error: RPC failed; HTTP 413 curl 22 The requested URL returned error: 413\nremote: the pack is too large',
  ];
  assert.equal(pushFailureKind(refusals[0]), null, 'a branch named after SSL is a ref line, not an outage');
  assert.equal(pushFailureKind(refusals[1]), null, 'a remote hook that says timed out is the remote speaking');
  assert.equal(pushFailureKind(refusals[2]), null, 'HTTP 413 is an answer from the server, not an outage');
  assert.equal(pushFailureKind(refusals[3]), null, 'a remote line makes a dropped transport a refusal');
});

// The origin check reads the push URL through the https pin. Under a user rule that rewrites github.com https to another
// host, the unpinned URL names that host (the bug this guards); the pinned one still names github.com, so Ship matches.
test('originMatchesRepo reads the pinned origin, so a global rewrite to another host does not refuse Ship', async (t) => {
  const { base, home, closed } = await sandbox(t, 'origin-check');
  fs.writeFileSync(path.join(home, '.gitconfig'), `[url "ssh://git@ghe.example.test/"]\n\tinsteadOf = https://github.com/\n\tpushInsteadOf = https://github.com/\n[http]\n\tproxy = ${closed}\n`);
  const wt = repo(path.join(base, 'wt'));
  git(wt, ['remote', 'add', 'origin', 'https://github.com/o/app.git']);
  assert.equal(git(wt, ['remote', 'get-url', '--push', 'origin'], { owner: true }), 'ssh://git@ghe.example.test/o/app.git', 'the user rule rewrites the push URL');
  const { originMatchesRepo } = await import('../agents/factory-ship.mjs');

  assert.equal(await originMatchesRepo(wt, 'github', 'o/app'), true);
  assert.equal(await originMatchesRepo(wt, 'github', 'o/other'), false, 'a different repository is still refused');
});

// A quoted repo URL or ref name can contain a network word (a repo called certificate-manager, a host named ssl_error).
// git's own rejection lines must still classify as a refusal (null), not as an outage.
test('pushFailureKind does not read a network word in a quoted URL or ref name as an outage', async () => {
  const { pushFailureKind } = await import('../agents/factory-ship.mjs');
  assert.equal(pushFailureKind('To https://github.com/org/certificate-manager.git\n ! [rejected]        main -> main (non-fast-forward)\nerror: failed to push some refs to \'https://github.com/org/certificate-manager.git\''), null);
  assert.equal(pushFailureKind('error: failed to push some refs to \'https://gitlab.com/o/ssl_error.git\''), null);
  assert.equal(pushFailureKind('error: src refspec certificate-fix does not match any\nerror: failed to push some refs to \'https://github.com/o/r.git\''), null);
});
