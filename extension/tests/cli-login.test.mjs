// Saving a forge token also signs glab / gh in (server/cli-login.mjs). The CLI is a fake runner here: the token must
// travel on stdin only, the marker must gate logout, and no failure may leak the token or fail the save.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGrouped } from '../core/process-group.mjs';
import { brewPath, cliLoginMode, cliStatus, gitlabHostOf, installCli, signInCli, signOutCli } from '../server/cli-login.mjs';

// This file injects its own runner, so the step is explicitly on here (the shared test setup sets it off by default).
process.env.LLMIDE_CLI_LOGIN = '1';

const TOKEN = 'glpat-SECRETVALUE0123456789abcdef';
const GH_TOKEN = 'ghp_SECRETVALUE0123456789abcdefghijklmn';
const SINGLE_USER = { allowRemote: false, hub: false };
const SHARED = { allowRemote: true, hub: false };
const HUB = { allowRemote: false, hub: true };

// A CLI that never answers until aborted. The module's timer is unref'd (a real child keeps the loop alive), so this
// fake holds a ref'd timer in the child's place, or the test run ends before the abort fires.
function untilAbort(signal) {
  return new Promise((resolve) => {
    const alive = setTimeout(() => {}, 10_000);
    signal.addEventListener('abort', () => {
      clearTimeout(alive);
      resolve({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', aborted: true });
    });
  });
}

/** An in-memory marker store keyed by user, like kb/cli-login.mjs. */
function memoryStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: (userId) => ({ ...(data.get(userId) ?? {}) }),
    set: (userId, marker) => { data.set(userId, { ...marker }); },
  };
}

/**
 * A fake runner that records every call. `reply` answers login and logout; `statusReply` answers `auth status`
 * (default: not logged in). Either may be a function of the call.
 */
function fakeRun(reply = { code: 0, stdout: '', stderr: '' }, statusReply = { code: 1, stdout: '', stderr: 'not logged in' }) {
  const calls = [];
  const run = async (command, args, opts = {}) => {
    calls.push({ command, args, opts });
    const answer = args.includes('status') ? statusReply : reply;
    if (typeof answer === 'function') return answer({ command, args, opts });
    return answer;
  };
  return { run, calls };
}

const loginCalls = (calls) => calls.filter((c) => c.args.includes('login'));
const logoutCalls = (calls) => calls.filter((c) => c.args.includes('logout'));

test('gitlabHostOf reads the instance host, defaults to gitlab.com and refuses odd input', () => {
  assert.equal(gitlabHostOf(''), 'gitlab.com');
  assert.equal(gitlabHostOf(undefined), 'gitlab.com');
  assert.equal(gitlabHostOf('https://gitlab.example.com/gitlab'), 'gitlab.example.com');
  assert.equal(gitlabHostOf('gitlab.example.com:8443'), 'gitlab.example.com:8443');
  assert.equal(gitlabHostOf('https://-flag-looking'), null);
  assert.equal(gitlabHostOf('not a url at all'), null);
});

test('glab sign-in: the token is on stdin only, never in argv or the environment', async () => {
  const { run, calls } = fakeRun();
  const store = memoryStore();
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN, gitlabBaseUrl: 'https://gitlab.example.com/gitlab' }, { run, store, config: SINGLE_USER });
  const [{ command, args, opts }] = loginCalls(calls);
  assert.equal(command, 'glab');
  assert.deepEqual(args, ['auth', 'login', '--hostname', 'gitlab.example.com', '--stdin', '--git-protocol', 'https']);
  assert.equal(opts.input, `${TOKEN}\n`);
  assert.ok(!calls.some((c) => c.args.some((a) => a.includes(TOKEN))), 'token not in any argv');
  assert.ok(!Object.values(opts.env).some((v) => String(v).includes(TOKEN)), 'token not in env');
  assert.ok(!Object.keys(opts.env).some((k) => k.startsWith('LLMIDE_')), 'no server secrets in the child env');
  assert.ok(!args.includes('--use-keyring'));
  assert.deepEqual(note, { provider: 'gitlab', status: 'signed_in', message: 'Also signed in glab for gitlab.example.com.' });
});

test('glab sign-in records the marker (host only, no token)', async () => {
  const store = memoryStore();
  await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN, gitlabBaseUrl: '' }, { run: fakeRun().run, store, config: SINGLE_USER });
  assert.deepEqual(store.get('u1'), { glab: 'gitlab.com' });
  assert.ok(!JSON.stringify([...store.data.values()]).includes(TOKEN));
});

test('gh sign-in uses --with-token on github.com and never runs setup-git', async () => {
  const { run, calls } = fakeRun();
  const store = memoryStore();
  const note = await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, { run, store, config: SINGLE_USER });
  const [{ command, args, opts }] = loginCalls(calls);
  assert.equal(command, 'gh');
  assert.deepEqual(args, ['auth', 'login', '--hostname', 'github.com', '--with-token']);
  assert.equal(opts.input, `${GH_TOKEN}\n`);
  assert.ok(!calls.some((c) => c.args.includes('setup-git')));
  assert.equal(note.status, 'signed_in');
  assert.deepEqual(store.get('u1'), { gh: 'github.com' });
});

test('a missing CLI is a note, the marker is not set, and nothing throws', async () => {
  const enoent = Object.assign(new Error('spawn glab ENOENT'), { code: 'ENOENT' });
  const store = memoryStore();
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN }, { run: async () => { throw enoent; }, store, config: SINGLE_USER });
  assert.deepEqual(note, { provider: 'gitlab', status: 'not_installed', message: 'glab is not installed here, so only the app uses this token.' });
  assert.deepEqual(store.get('u1'), {});
});

test('a failed sign-in is a note with the exit code only; the token is not in it', async () => {
  const store = memoryStore();
  // The CLI echoes the token back on stderr; the note must not repeat it.
  const { run } = fakeRun({ code: 1, stdout: '', stderr: `error: token ${TOKEN} rejected` });
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN }, { run, store, config: SINGLE_USER });
  assert.equal(note.status, 'failed');
  assert.equal(note.message, 'Could not sign in glab: it exited with code 1.');
  assert.ok(!JSON.stringify(note).includes(TOKEN));
  assert.deepEqual(store.get('u1'), {}, 'no marker after a failed login');
});

test('a sign-in that does not answer in time is a note, and the token stays out of it', async () => {
  const store = memoryStore();
  const hang = ({ opts }) => untilAbort(opts.signal);
  const note = await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, { run: fakeRun(hang).run, store, timeoutMs: 20, config: SINGLE_USER });
  assert.equal(note.status, 'failed');
  assert.match(note.message, /did not answer within 15 s/);
  assert.ok(!JSON.stringify(note).includes(GH_TOKEN));
});

test('a runner that throws something other than ENOENT is a failed note, not an exception', async () => {
  const note = await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, {
    run: async () => { throw new Error(`boom ${GH_TOKEN}`); }, store: memoryStore(), config: SINGLE_USER,
  });
  assert.equal(note.status, 'failed');
  assert.equal(note.message, 'Could not sign in gh: it could not be started.');
});

test('a marker write failure still reports the sign-in, and says the logout will not happen', async () => {
  const store = { get: () => ({}), set: () => { throw new Error('db locked'); } };
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN }, { run: fakeRun().run, store, config: SINGLE_USER });
  assert.equal(note.status, 'signed_in');
  assert.match(note.message, /could not record it/);
});

test('an invalid GitLab URL is refused without running glab', async () => {
  const { run, calls } = fakeRun();
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN, gitlabBaseUrl: 'https://-x' }, { run, store: memoryStore(), config: SINGLE_USER });
  assert.equal(note.status, 'failed');
  assert.equal(calls.length, 0);
});

test('providers this module does not sign in, and empty tokens, do nothing', async () => {
  const { run, calls } = fakeRun();
  assert.equal(await signInCli({ userId: 'u1', provider: 'slack', token: TOKEN }, { run, store: memoryStore(), config: SINGLE_USER }), null);
  assert.equal(await signInCli({ userId: 'u1', provider: 'gitlab', token: '' }, { run, store: memoryStore(), config: SINGLE_USER }), null);
  assert.equal(calls.length, 0);
});

test('LLMIDE_CLI_LOGIN=0 turns the CLI step off entirely', async () => {
  const env = { LLMIDE_CLI_LOGIN: '0' };
  const { run, calls } = fakeRun();
  assert.equal(await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN }, { run, store: memoryStore(), env, config: SINGLE_USER }), null);
  assert.equal(await signOutCli({ userId: 'u1', provider: 'gitlab' }, { run, store: memoryStore({ u1: { glab: 'gitlab.com' } }), env }), null);
  assert.equal(calls.length, 0);
});

// ---- item 1: a shared core never signs the one OS-level CLI in for every member ----

test('cliLoginMode: single-user cores are on, remote and hub cores are shared, the env var overrides', () => {
  assert.equal(cliLoginMode({}, SINGLE_USER), 'on');
  assert.equal(cliLoginMode({}, SHARED), 'shared');
  assert.equal(cliLoginMode({}, HUB), 'shared');
  assert.equal(cliLoginMode({}, { ...SINGLE_USER, accounts: 1 }), 'on', 'one account on a local core');
  assert.equal(cliLoginMode({}, { ...SINGLE_USER, accounts: 2 }), 'shared', 'two accounts share the OS login');
  assert.equal(cliLoginMode({ LLMIDE_CLI_LOGIN: '1' }, SHARED), 'on', 'explicit opt-in');
  assert.equal(cliLoginMode({ LLMIDE_CLI_LOGIN: '0' }, SINGLE_USER), 'off');
});

test('a shared (remote) core does not sign in and says so; nothing runs and nothing is recorded', async () => {
  const { run, calls } = fakeRun();
  const store = memoryStore();
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN }, { run, store, env: {}, config: SHARED });
  assert.deepEqual(note, { provider: 'gitlab', status: 'shared_server', message: "Shared server: gh/glab were not signed in; each user's token stays in the app." });
  assert.equal(calls.length, 0);
  assert.deepEqual(store.get('u1'), {});
  assert.ok(!JSON.stringify(note).includes(TOKEN));
});

test('a hub core also does not sign in, for GitHub too', async () => {
  const { run, calls } = fakeRun();
  const note = await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, { run, store: memoryStore(), env: {}, config: HUB });
  assert.equal(note.status, 'shared_server');
  assert.equal(calls.length, 0);
});

test('LLMIDE_CLI_LOGIN=1 is the explicit opt-in for a shared core', async () => {
  const { run, calls } = fakeRun();
  const store = memoryStore();
  const note = await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, { run, store, env: { LLMIDE_CLI_LOGIN: '1' }, config: SHARED });
  assert.equal(note.status, 'signed_in');
  assert.equal(loginCalls(calls).length, 1);
});

// ---- item 2: a login the user already has is left alone ----

test('an existing login the app did not make is left as is: no login, no marker, a note', async () => {
  const { run, calls } = fakeRun(undefined, { code: 0, stdout: 'Logged in', stderr: '' });
  const store = memoryStore();
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN, gitlabBaseUrl: 'https://gitlab.com' }, { run, store, config: SINGLE_USER });
  assert.deepEqual(note, { provider: 'gitlab', status: 'already_signed_in', message: 'glab was already signed in for gitlab.com; left as is.' });
  assert.equal(loginCalls(calls).length, 0, 'the token is not sent');
  assert.deepEqual(calls.map((c) => c.args), [['auth', 'status', '--hostname', 'gitlab.com']]);
  assert.deepEqual(store.get('u1'), {});
});

test('a revoked or invalid existing login (auth status fails) is signed in again as before', async () => {
  const { run, calls } = fakeRun({ code: 0, stdout: '', stderr: '' }, { code: 1, stdout: '', stderr: 'token is invalid' });
  const store = memoryStore();
  const note = await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, { run, store, config: SINGLE_USER });
  assert.equal(note.status, 'signed_in');
  assert.equal(loginCalls(calls).length, 1);
  assert.deepEqual(store.get('u1'), { gh: 'github.com' });
});

test('an app-made login re-signs in even though auth status is 0 (the app owns it, so the token is refreshed)', async () => {
  const { run, calls } = fakeRun({ code: 0, stdout: '', stderr: '' }, { code: 0, stdout: '', stderr: '' });
  const store = memoryStore({ u1: { glab: 'gitlab.com' } });
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN }, { run, store, config: SINGLE_USER });
  assert.equal(note.status, 'signed_in');
  assert.equal(loginCalls(calls).length, 1);
  assert.equal(calls.filter((c) => c.args.includes('status')).length, 0, 'no status probe for the app\'s own host');
});

// ---- item 3: a host change signs the old host out first (only if the app made that login) ----

test('a new GitLab host signs the old app-made host out first, then signs the new one in', async () => {
  const { run, calls } = fakeRun();
  const store = memoryStore({ u1: { glab: 'old.example.com' } });
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN, gitlabBaseUrl: 'https://new.example.com' }, { run, store, config: SINGLE_USER });
  assert.equal(note.status, 'signed_in');
  assert.deepEqual(calls.map((c) => c.args.slice(0, 3)), [
    ['auth', 'logout', '--hostname'], ['auth', 'status', '--hostname'], ['auth', 'login', '--hostname'],
  ]);
  assert.equal(calls[0].args[3], 'old.example.com');
  assert.equal(calls[2].args[3], 'new.example.com');
  assert.deepEqual(store.get('u1'), { glab: 'new.example.com' });
});

test('if signing the old host out fails, the new host is not signed in and the old marker stays', async () => {
  const { run, calls } = fakeRun(
    (ctx) => (ctx.args.includes('logout') ? { code: 2, stdout: '', stderr: '' } : { code: 0, stdout: '', stderr: '' }),
  );
  const store = memoryStore({ u1: { glab: 'old.example.com' } });
  const note = await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN, gitlabBaseUrl: 'https://new.example.com' }, { run, store, config: SINGLE_USER });
  assert.equal(note.status, 'failed');
  assert.equal(note.message, 'Could not sign out of glab for old.example.com first (it exited with code 2), so glab was not signed in for new.example.com.');
  assert.equal(loginCalls(calls).length, 0);
  assert.deepEqual(store.get('u1'), { glab: 'old.example.com' });
  assert.ok(!JSON.stringify(note).includes(TOKEN));
});

test('a hand-made login is never signed out on a host change (no marker for the old host)', async () => {
  const { run, calls } = fakeRun();
  const store = memoryStore();
  await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN, gitlabBaseUrl: 'https://new.example.com' }, { run, store, config: SINGLE_USER });
  assert.equal(logoutCalls(calls).length, 0);
});

// ---- logout ----

test('logout runs only when the app made the login (marker present)', async () => {
  const { run, calls } = fakeRun();
  const store = memoryStore({ u1: { glab: 'gitlab.example.com' } });
  const note = await signOutCli({ userId: 'u1', provider: 'gitlab' }, { run, store, env: {} });
  assert.deepEqual(calls[0].args, ['auth', 'logout', '--hostname', 'gitlab.example.com']);
  assert.equal(calls[0].command, 'glab');
  assert.equal(note.status, 'signed_out');
  assert.equal(note.message, 'Also signed out of glab for gitlab.example.com.');
  assert.deepEqual(store.get('u1'), {}, 'marker removed after a logout');
});

test('no marker means no logout: a login the user made by hand is never removed', async () => {
  const { run, calls } = fakeRun();
  const store = memoryStore({ u1: { gh: 'github.com' } });
  assert.equal(await signOutCli({ userId: 'u1', provider: 'gitlab' }, { run, store, env: {} }), null);
  assert.equal(await signOutCli({ userId: 'u2', provider: 'github' }, { run, store, env: {} }), null);
  assert.equal(calls.length, 0);
});

test('a failed logout keeps the marker so a later Clear token retries it', async () => {
  const { run } = fakeRun({ code: 2, stdout: '', stderr: '' });
  const store = memoryStore({ u1: { gh: 'github.com' } });
  const note = await signOutCli({ userId: 'u1', provider: 'github' }, { run, store, env: {} });
  assert.equal(note.status, 'failed');
  assert.deepEqual(store.get('u1'), { gh: 'github.com' });
});

test('a logout of a CLI that is gone clears the marker quietly', async () => {
  const store = memoryStore({ u1: { glab: 'gitlab.com' } });
  const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const note = await signOutCli({ userId: 'u1', provider: 'gitlab' }, { run: async () => { throw enoent; }, store, env: {} });
  assert.equal(note, null);
  assert.deepEqual(store.get('u1'), {});
});

test('a logout that is already "not logged in" counts as done', async () => {
  const store = memoryStore({ u1: { gh: 'github.com' } });
  const { run } = fakeRun({ code: 1, stdout: '', stderr: 'not logged in to github.com' });
  const note = await signOutCli({ userId: 'u1', provider: 'github' }, { run, store, env: {} });
  assert.equal(note.status, 'signed_out');
  assert.deepEqual(store.get('u1'), {});
});

// ---- one overall time limit for the whole sign-in (logout + status + login run one after another) ----

test('a status call that outlasts the overall limit stops the sign-in: the login (token) is never sent', async () => {
  const store = memoryStore();
  // The status call hangs until its signal aborts; the overall limit (50 ms) is shorter than the per-call limit.
  const hangUntilAbort = async (ctx) => {
    if (ctx.args.includes('status')) {
      return untilAbort(ctx.opts.signal);
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const { run, calls } = fakeRun(hangUntilAbort, hangUntilAbort);
  // minCallMs 10 keeps the test independent of how early a timer fires: whatever is left after the 50 ms abort
  // (about 0 ms) is below it, so the login is refused without spawning, every time.
  const note = await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, { run, store, totalTimeoutMs: 50, minCallMs: 10, config: SINGLE_USER });
  assert.equal(note.status, 'failed');
  assert.match(note.message, /did not answer within 20 s/);
  assert.equal(loginCalls(calls).length, 0, 'the token is not sent once the overall limit has passed');
  assert.ok(!JSON.stringify(note).includes(GH_TOKEN));
  assert.deepEqual(store.get('u1'), {}, 'no marker after a sign-in that did not finish');
});

test('a login that hangs in the last part of the overall limit names the overall limit, not the per-call one', async () => {
  // Per-call 100 ms, overall 150 ms. The status call takes ~90 ms, so the login gets ~60 ms (below the per-call
  // limit) and hangs until it is cut short. The message must name the overall limit (20 s), not 15 s.
  const slowStatus = ({ opts }) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ code: 1, stdout: '', stderr: 'not logged in' }), 90);
    opts.signal.addEventListener('abort', () => clearTimeout(timer));
  });
  const hangLogin = ({ opts }) => untilAbort(opts.signal);
  const { run, calls } = fakeRun(hangLogin, slowStatus);
  const store = memoryStore();
  const note = await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, {
    run, store, timeoutMs: 100, totalTimeoutMs: 150, minCallMs: 10, config: SINGLE_USER,
  });
  assert.equal(loginCalls(calls).length, 1, 'the login did start: this test is about its message');
  assert.equal(note.status, 'failed');
  assert.match(note.message, /did not answer within 20 s\./);
  assert.doesNotMatch(note.message, /15 s/);
  assert.ok(!JSON.stringify(note).includes(GH_TOKEN));
});

test('a fast sign-in within the overall limit is unchanged: status, then login, then the marker', async () => {
  const { run, calls } = fakeRun();
  const store = memoryStore();
  const note = await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, { run, store, totalTimeoutMs: 5_000, config: SINGLE_USER });
  assert.deepEqual(calls.map((c) => c.args.slice(0, 2)), [['auth', 'status'], ['auth', 'login']]);
  assert.equal(note.status, 'signed_in');
  assert.deepEqual(store.get('u1'), { gh: 'github.com' });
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

test('a sign-out that does not answer names the per-call limit, since sign-out has no separate overall one', async () => {
  const store = memoryStore({ u1: { gh: 'github.com' } });
  const hang = ({ opts }) => untilAbort(opts.signal);
  const note = await signOutCli({ userId: 'u1', provider: 'github' }, { run: fakeRun(hang).run, store, timeoutMs: 20, env: {} });
  assert.equal(note.status, 'failed');
  assert.match(note.message, /did not answer within 15 s/);
  assert.doesNotMatch(note.message, /20 s/);
  assert.deepEqual(store.get('u1'), { gh: 'github.com' }, 'a hung logout keeps the marker for a retry');
});

// ---- the user's custom CLI config folder reaches gh/glab (the app's login must land where the shell reads it) ----

const CONFIG_KEYS = ['GH_CONFIG_DIR', 'GLAB_CONFIG_DIR', 'XDG_CONFIG_HOME'];
const CUSTOM_CONFIG = { GH_CONFIG_DIR: '/custom/gh', GLAB_CONFIG_DIR: '/custom/glab', XDG_CONFIG_HOME: '/custom/xdg' };

test('custom CLI config folders are passed to status and login (gh and glab)', async () => {
  const processEnv = { PATH: '/usr/bin', ...CUSTOM_CONFIG };
  const gh = fakeRun();
  await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, { run: gh.run, store: memoryStore(), processEnv, config: SINGLE_USER });
  assert.deepEqual(gh.calls.map((c) => c.args[0] + ' ' + c.args[1]), ['auth status', 'auth login']);
  for (const call of gh.calls) {
    assert.equal(call.opts.env.GH_CONFIG_DIR, '/custom/gh');
    assert.equal(call.opts.env.XDG_CONFIG_HOME, '/custom/xdg');
    assert.equal(call.opts.env.GLAB_CONFIG_DIR, '/custom/glab');
    assert.equal(call.opts.env.PATH, '/usr/bin', 'the sanitized default is kept');
  }
  const glab = fakeRun();
  await signInCli({ userId: 'u1', provider: 'gitlab', token: TOKEN }, { run: glab.run, store: memoryStore(), processEnv, config: SINGLE_USER });
  assert.ok(glab.calls.length >= 2);
  for (const call of glab.calls) assert.equal(call.opts.env.GLAB_CONFIG_DIR, '/custom/glab');
});

test('logout reads the same custom config folder the login wrote', async () => {
  const { run, calls } = fakeRun();
  await signOutCli({ userId: 'u1', provider: 'github' }, { run, store: memoryStore({ u1: { gh: 'github.com' } }), processEnv: { ...CUSTOM_CONFIG }, env: {} });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.env.GH_CONFIG_DIR, '/custom/gh');
});

test('the CLI token variables are never passed to gh or glab, even when set in the environment', async () => {
  const processEnv = {
    ...CUSTOM_CONFIG,
    GH_TOKEN: GH_TOKEN, GITHUB_TOKEN: GH_TOKEN, GITLAB_TOKEN: TOKEN, GLAB_TOKEN: TOKEN,
  };
  const { run, calls } = fakeRun();
  await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, { run, store: memoryStore(), processEnv, config: SINGLE_USER });
  await signInCli({ userId: 'u2', provider: 'gitlab', token: TOKEN }, { run, store: memoryStore(), processEnv, config: SINGLE_USER });
  assert.ok(calls.length >= 3);
  for (const call of calls) {
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'GLAB_TOKEN']) {
      assert.ok(!(key in call.opts.env), `${key} must not reach the CLI`);
    }
    assert.ok(!Object.values(call.opts.env).some((v) => String(v).includes(GH_TOKEN) || String(v).includes(TOKEN)));
  }
});

test('without the config-folder variables, none of them appear in the CLI environment', async () => {
  const { run, calls } = fakeRun();
  await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, { run, store: memoryStore(), processEnv: { PATH: '/usr/bin' }, config: SINGLE_USER });
  assert.ok(calls.length >= 2);
  for (const call of calls) {
    for (const key of CONFIG_KEYS) assert.ok(!(key in call.opts.env), `${key} must be absent`);
  }
});

test('empty config-folder variables are not copied', async () => {
  const { run, calls } = fakeRun();
  const processEnv = { GH_CONFIG_DIR: '', GLAB_CONFIG_DIR: '', XDG_CONFIG_HOME: '' };
  await signInCli({ userId: 'u1', provider: 'github', token: GH_TOKEN }, { run, store: memoryStore(), processEnv, config: SINGLE_USER });
  for (const call of calls) {
    for (const key of CONFIG_KEYS) assert.ok(!(key in call.opts.env), `${key} must be absent`);
  }
});

// ---- Settings → Repositories "Set up glab" (cliStatus / installCli / brewPath) ----

/** A runner answering by argv: `--version` and `auth status` from the given codes; ENOENT when not installed. */
function cliRunner({ installed = true, signedIn = false, brewCode = 0 } = {}) {
  const calls = [];
  const run = async (tool, args, opts) => {
    calls.push({ tool, args, env: opts.env });
    if (tool.endsWith('/brew')) return { code: brewCode, signal: null, stdout: '', stderr: '', aborted: false };
    if (!installed) throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    if (args[0] === '--version') return { code: 0, signal: null, stdout: 'glab 1.0', stderr: '', aborted: false };
    if (args[0] === 'auth' && args[1] === 'status') return { code: signedIn ? 0 : 1, signal: null, stdout: '', stderr: '', aborted: false };
    return { code: 0, signal: null, stdout: '', stderr: '', aborted: false };
  };
  return { run, calls };
}
const MAC_BREW = { platform: 'darwin', exists: (p) => p === '/opt/homebrew/bin/brew' };
const LINUX = { platform: 'linux', exists: () => true };

test('brewPath: Homebrew only on a Mac, never another installer', () => {
  assert.equal(brewPath(MAC_BREW), '/opt/homebrew/bin/brew');
  assert.equal(brewPath(LINUX), null);
  assert.equal(brewPath({ platform: 'darwin', exists: () => false }), null);
});

test('cliStatus: missing, installed but signed out, signed in for the GitLab host', async () => {
  const missing = await cliStatus({ provider: 'gitlab', gitlabBaseUrl: '' }, { run: cliRunner({ installed: false }).run, brew: MAC_BREW });
  assert.deepEqual({ i: missing.installed, s: missing.signedIn, c: missing.canInstall, h: missing.installHint }, { i: false, s: false, c: true, h: 'brew install glab' });
  const out = cliRunner({ signedIn: false });
  const signedOut = await cliStatus({ provider: 'gitlab', gitlabBaseUrl: 'https://git.example.com' }, { run: out.run, brew: LINUX });
  assert.equal(signedOut.installed, true);
  assert.equal(signedOut.signedIn, false);
  assert.equal(signedOut.canInstall, false);
  assert.match(signedOut.installHint, /gitlab\.com\/gitlab-org\/cli/);
  assert.deepEqual(out.calls[1].args, ['auth', 'status', '--hostname', 'git.example.com']);
  const inn = await cliStatus({ provider: 'github' }, { run: cliRunner({ signedIn: true }).run, brew: LINUX });
  assert.equal(inn.tool, 'gh');
  assert.equal(inn.signedIn, true);
});

test('installCli: brew install <tool> without auto-update, never on Linux, failure is a note', async () => {
  const ok = cliRunner();
  assert.deepEqual(await installCli({ provider: 'gitlab' }, { run: ok.run, brew: MAC_BREW }), { ok: true, message: 'Installed glab with Homebrew.' });
  assert.equal(ok.calls[0].tool, '/opt/homebrew/bin/brew');
  assert.deepEqual(ok.calls[0].args, ['install', 'glab']);
  assert.equal(ok.calls[0].env.HOMEBREW_NO_AUTO_UPDATE, '1');
  const linux = cliRunner();
  const refused = await installCli({ provider: 'gitlab' }, { run: linux.run, brew: LINUX });
  assert.equal(refused.ok, false);
  assert.equal(linux.calls.length, 0);
  const failed = await installCli({ provider: 'github' }, { run: cliRunner({ brewCode: 1 }).run, brew: MAC_BREW });
  assert.deepEqual(failed, { ok: false, message: 'brew install gh failed (exit 1).' });
});

test('savedTokenBase: the host recorded with the token, else the app-made login, else unknown; GitHub needs none', async () => {
  const { savedTokenBase } = await import('../server/cli-login.mjs');
  const store = (host, marker = {}) => ({ getHost: () => host, getMarker: () => marker });
  assert.equal(savedTokenBase('u', 'gitlab', store('git.example.com', { glab: 'gitlab.com' })), 'git.example.com');
  assert.equal(savedTokenBase('u', 'gitlab', store(null, { glab: 'gitlab.com' })), 'gitlab.com');
  assert.equal(savedTokenBase('u', 'gitlab', store(null)), null);
  assert.equal(savedTokenBase('u', 'github', store(null)), '');
});

test('installCli: a second request for the same tool waits for the running install instead of starting brew again', async () => {
  let release;
  const calls = [];
  const run = (tool, args) => { calls.push(args); return new Promise((r) => { release = () => r({ code: 0, signal: null, stdout: '', stderr: '', aborted: false }); }); };
  const first = installCli({ provider: 'gitlab' }, { run, brew: { platform: 'darwin', exists: (p) => p === '/opt/homebrew/bin/brew' } });
  const second = installCli({ provider: 'gitlab' }, { run, brew: { platform: 'darwin', exists: (p) => p === '/opt/homebrew/bin/brew' } });
  await new Promise((r) => setImmediate(r));
  release();
  assert.deepEqual(await first, await second);
  assert.equal(calls.length, 1);
});
