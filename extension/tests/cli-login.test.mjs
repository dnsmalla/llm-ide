// Saving a forge token also signs glab / gh in (server/cli-login.mjs). The CLI is a fake runner here: the token must
// travel on stdin only, the marker must gate logout, and no failure may leak the token or fail the save.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGrouped } from '../core/process-group.mjs';
import { gitlabHostOf, signInCli, signOutCli } from '../server/cli-login.mjs';

const TOKEN = 'glpat-SECRETVALUE0123456789abcdef';
const GH_TOKEN = 'ghp_SECRETVALUE0123456789abcdefghijklmn';

/** An in-memory marker store keyed by user, like kb/cli-login.mjs. */
function memoryStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: (userId) => ({ ...(data.get(userId) ?? {}) }),
    set: (userId, marker) => { data.set(userId, { ...marker }); },
  };
}

/** A fake runner that records every call and answers with `reply` (an object, or a function of the call). */
function fakeRun(reply = { code: 0, stdout: '', stderr: '' }) {
  const calls = [];
  const run = async (command, args, opts = {}) => {
    calls.push({ command, args, opts });
    if (typeof reply === 'function') return reply({ command, args, opts });
    return reply;
  };
  return { run, calls };
}

test('gitlabHostOf reads the instance host, defaults to gitlab.com and refuses odd input', () => {
  assert.equal(gitlabHostOf(''), 'gitlab.com');
  assert.equal(gitlabHostOf(undefined), 'gitlab.com');
  assert.equal(gitlabHostOf('https://gitlab.example.com/gitlab'), 'gitlab.example.com');
  assert.equal(gitlabHostOf('gitlab.example.com:8443'), 'gitlab.example.com:8443');
  assert.equal(gitlabHostOf('https://-flag-looking'), null);
  assert.equal(gitlabHostOf('not a url at all'), null);
});

test('glab sign-in: the token is on stdin only, never in argv or the environment', async () => {
  const { run, calls } = fakeRun({ code: 0, stdout: '', stderr: '' });
  const store = memoryStore();
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN, gitlabBaseUrl: 'https://gitlab.example.com/gitlab' }, { run, store });
  assert.equal(calls.length, 1);
  const [{ command, args, opts }] = calls;
  assert.equal(command, 'glab');
  assert.deepEqual(args, ['auth', 'login', '--hostname', 'gitlab.example.com', '--stdin', '--git-protocol', 'https']);
  assert.equal(opts.input, `${TOKEN}\n`);
  assert.ok(!args.some((a) => a.includes(TOKEN)), 'token not in argv');
  assert.ok(!Object.values(opts.env).some((v) => String(v).includes(TOKEN)), 'token not in env');
  assert.ok(!Object.keys(opts.env).some((k) => k.startsWith('LLMIDE_')), 'no server secrets in the child env');
  assert.ok(!args.includes('--use-keyring'));
  assert.deepEqual(note, { provider: 'gitlab', status: 'signed_in', message: 'Also signed in glab for gitlab.example.com.' });
});

test('glab sign-in records the marker (host only, no token)', async () => {
  const store = memoryStore();
  await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN, gitlabBaseUrl: '' }, { run: fakeRun().run, store });
  assert.deepEqual(store.get('u1'), { glab: 'gitlab.com' });
  assert.ok(!JSON.stringify([...store.data.values()]).includes(TOKEN));
});

test('gh sign-in uses --with-token on github.com and never touches git config', async () => {
  const { run, calls } = fakeRun();
  const store = memoryStore();
  const note = await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, { run, store });
  const [{ command, args, opts }] = calls;
  assert.equal(command, 'gh');
  assert.deepEqual(args, ['auth', 'login', '--hostname', 'github.com', '--with-token']);
  assert.equal(opts.input, `${GH_TOKEN}\n`);
  assert.ok(!args.includes('setup-git'));
  assert.equal(calls.length, 1, 'no setup-git call');
  assert.equal(note.status, 'signed_in');
  assert.deepEqual(store.get('u1'), { gh: 'github.com' });
});

test('a missing CLI is a note, the marker is not set, and nothing throws', async () => {
  const enoent = Object.assign(new Error('spawn glab ENOENT'), { code: 'ENOENT' });
  const store = memoryStore();
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN }, { run: async () => { throw enoent; }, store });
  assert.deepEqual(note, { provider: 'gitlab', status: 'not_installed', message: 'glab is not installed here, so only the app uses this token.' });
  assert.deepEqual(store.get('u1'), {});
});

test('a failed sign-in is a note with the exit code only; the token is not in it', async () => {
  const store = memoryStore();
  // The CLI echoes the token back on stderr; the note must not repeat it.
  const { run } = fakeRun({ code: 1, stdout: '', stderr: `error: token ${TOKEN} rejected` });
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN }, { run, store });
  assert.equal(note.status, 'failed');
  assert.equal(note.message, 'Could not sign in glab: it exited with code 1.');
  assert.ok(!JSON.stringify(note).includes(TOKEN));
  assert.deepEqual(store.get('u1'), {}, 'no marker after a failed login');
});

test('a sign-in that does not answer in time is a note, and the token stays out of it', async () => {
  const store = memoryStore();
  const hang = ({ opts }) => new Promise((resolve) => {
    opts.signal.addEventListener('abort', () => resolve({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', aborted: true }));
  });
  const note = await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, { run: fakeRun(hang).run, store, timeoutMs: 20 });
  assert.equal(note.status, 'failed');
  assert.match(note.message, /did not answer within 15 s/);
  assert.ok(!JSON.stringify(note).includes(GH_TOKEN));
});

test('a runner that throws something other than ENOENT is a failed note, not an exception', async () => {
  const note = await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, {
    run: async () => { throw new Error(`boom ${GH_TOKEN}`); }, store: memoryStore(),
  });
  assert.equal(note.status, 'failed');
  assert.equal(note.message, 'Could not sign in gh: it could not be started.');
});

test('a marker write failure still reports the sign-in, and says the logout will not happen', async () => {
  const store = { get: () => ({}), set: () => { throw new Error('db locked'); } };
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN }, { run: fakeRun().run, store });
  assert.equal(note.status, 'signed_in');
  assert.match(note.message, /could not record it/);
});

test('an invalid GitLab URL is refused without running glab', async () => {
  const { run, calls } = fakeRun();
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN, gitlabBaseUrl: 'https://-x' }, { run, store: memoryStore() });
  assert.equal(note.status, 'failed');
  assert.equal(calls.length, 0);
});

test('providers this module does not sign in, and empty tokens, do nothing', async () => {
  const { run, calls } = fakeRun();
  assert.equal(await signInCli({ userId: 'u1', provider: 'slack', token: TOKEN }, { run, store: memoryStore() }), null);
  assert.equal(await signInCli({ userId: 'u1', provider: 'gitlab', token: '' }, { run, store: memoryStore() }), null);
  assert.equal(calls.length, 0);
});

test('LLMIDE_CLI_LOGIN=0 turns the CLI step off entirely', async () => {
  const prior = process.env.LLMIDE_CLI_LOGIN;
  process.env.LLMIDE_CLI_LOGIN = '0';
  try {
    const { run, calls } = fakeRun();
    assert.equal(await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN }, { run, store: memoryStore() }), null);
    assert.equal(await signOutCli({ userId: 'u1', provider: 'gitlab' }, { run, store: memoryStore({ u1: { glab: 'gitlab.com' } }) }), null);
    assert.equal(calls.length, 0);
  } finally {
    if (prior === undefined) delete process.env.LLMIDE_CLI_LOGIN; else process.env.LLMIDE_CLI_LOGIN = prior;
  }
});

test('logout runs only when the app made the login (marker present)', async () => {
  const { run, calls } = fakeRun();
  const store = memoryStore({ u1: { glab: 'gitlab.example.com' } });
  const note = await signOutCli({ userId: 'u1', provider: 'gitlab' }, { run, store });
  assert.deepEqual(calls[0].args, ['auth', 'logout', '--hostname', 'gitlab.example.com']);
  assert.equal(calls[0].command, 'glab');
  assert.equal(note.status, 'signed_out');
  assert.equal(note.message, 'Also signed out of glab for gitlab.example.com.');
  assert.deepEqual(store.get('u1'), {}, 'marker removed after a logout');
});

test('no marker means no logout: a login the user made by hand is never removed', async () => {
  const { run, calls } = fakeRun();
  const store = memoryStore({ u1: { gh: 'github.com' } });
  assert.equal(await signOutCli({ userId: 'u1', provider: 'gitlab' }, { run, store }), null);
  assert.equal(await signOutCli({ userId: 'u2', provider: 'github' }, { run, store }), null);
  assert.equal(calls.length, 0);
});

test('a failed logout keeps the marker so a later Clear token retries it', async () => {
  const { run } = fakeRun({ code: 2, stdout: '', stderr: '' });
  const store = memoryStore({ u1: { gh: 'github.com' } });
  const note = await signOutCli({ userId: 'u1', provider: 'github' }, { run, store });
  assert.equal(note.status, 'failed');
  assert.deepEqual(store.get('u1'), { gh: 'github.com' });
});

test('a logout of a CLI that is gone clears the marker quietly', async () => {
  const store = memoryStore({ u1: { glab: 'gitlab.com' } });
  const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const note = await signOutCli({ userId: 'u1', provider: 'gitlab' }, { run: async () => { throw enoent; }, store });
  assert.equal(note, null);
  assert.deepEqual(store.get('u1'), {});
});

test('runGrouped passes input to stdin and closes it, so the child reads it and exits', async () => {
  const result = await runGrouped(process.execPath, ['-e', 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write(d.trim()))'], {
    input: 'abc-123\n', env: { PATH: process.env.PATH ?? '' },
  });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, 'abc-123');
});

test('runGrouped without input gives the child no stdin', async () => {
  const result = await runGrouped(process.execPath, ['-e', 'process.stdout.write(process.stdin.isTTY ? "tty" : "pipe-or-null")'], {
    env: { PATH: process.env.PATH ?? '' },
  });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, 'pipe-or-null');
});
