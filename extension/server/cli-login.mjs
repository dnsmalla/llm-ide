// Signs the command-line tools (`glab`, `gh`) in with the token the user saved in the app, so the chat agent's shell
// commands can reach the forge. It runs on the machine where the CORE runs (this Mac in local mode, the Linux server
// in SSH mode), so it is part of the core, not the desktop host.
//
// Rules this module keeps:
//   - The token goes to the CLI on STDIN only. It never reaches argv, the environment, a log line or a response.
//   - The CLI gets a sanitized environment (no LLMIDE_*, no provider keys) and no shell.
//   - Nothing here changes git configuration: `gh auth setup-git` is never run.
//   - A logout runs only when the app's own marker says the app made that login. A login the user made by hand stays.
//   - A login the user already has (`auth status` exits 0, no marker) is left alone.
//   - A shared core (remote, hub, or a local core with two or more accounts: one OS login for the CLI) never signs
//     in, unless the operator sets LLMIDE_CLI_LOGIN=1; otherwise one member's token would reach every member's agent.
//   - A failure is a short note for the UI, never an error: saving the token must not fail because of the CLI.
import fs from 'node:fs';
import { runGrouped, sanitizedEnv } from '../core/process-group.mjs';
import { config as serverConfig } from '../core/config.mjs';
import { countAccounts, getCliLoginMarker, getGitlabTokenHost, setCliLoginMarker, setGitlabTokenHost } from '../kb/cli-login.mjs';

// Limit for one CLI call.
export const CLI_TIMEOUT_MS = 15_000;
// Limit for the whole sign-in or sign-out. The calls run one after another (logout, status, login), so per-call limits
// alone let a hung gh/glab hold the token save for ~50 s. Every call gets only what is left of this. A hung call can
// last up to ~2 s longer than its limit (runGrouped's kill grace before SIGKILL).
export const CLI_TOTAL_TIMEOUT_MS = 20_000;
// A call is started only when at least this much of the overall limit is left. A login started with a few ms left
// would have the token on stdin and be killed almost at once, so it is not started at all.
export const MIN_CALL_MS = 1_000;
const DEFAULT_GITLAB_HOST = 'gitlab.com';
const GITHUB_HOST = 'github.com';
// The limits the user is told about. Injected timeouts in tests are shorter, but the messages name the real limits.
const TIMEOUT_TEXT = `${Math.round(CLI_TIMEOUT_MS / 1000)} s`;
const TOTAL_TIMEOUT_TEXT = `${Math.round(CLI_TOTAL_TIMEOUT_MS / 1000)} s`;
const SHARED_NOTE = "Shared server: gh/glab were not signed in; each user's token stays in the app.";

const defaultStore = { get: getCliLoginMarker, set: setCliLoginMarker };

/**
 * 'off': LLMIDE_CLI_LOGIN=0. 'on': LLMIDE_CLI_LOGIN=1 (explicit opt-in, also on a shared core), or a single-user core.
 * 'shared': a remote or hub core, or a local core with two or more accounts (the CLI login would be shared by all of them).
 * Read per call, so a test can set the variable first.
 * @param {Record<string, string | undefined>} [env]
 * @param {{ allowRemote?: boolean, hub?: boolean, accounts?: number }} [cfg] accounts: real accounts on the core (absent = one).
 * @returns {'off' | 'on' | 'shared'}
 */
export function cliLoginMode(env = process.env, cfg = serverConfig) {
  const flag = env.LLMIDE_CLI_LOGIN;
  if (flag === '0') return 'off';
  if (flag === '1') return 'on';
  return cfg.allowRemote || cfg.hub || (cfg.accounts ?? 1) > 1 ? 'shared' : 'on';
}

/**
 * Host of the GitLab instance the token belongs to. The UI sends the saved instance URL; an empty value means gitlab.com.
 * @param {unknown} raw
 * @returns {string | null} the host[:port], or null when the URL cannot be read as a host.
 */
export function gitlabHostOf(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return DEFAULT_GITLAB_HOST;
  try {
    const host = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`).host;
    // A host the CLI receives as an argument must not look like a flag or carry anything but name characters.
    return /^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$/i.test(host) ? host : null;
  } catch {
    return null;
  }
}

/** The per-provider commands. `key` is the marker field, `label` the tool name shown to the user. */
function planFor(provider, gitlabBaseUrl) {
  if (provider === 'gitlab') {
    return {
      key: 'glab', tool: 'glab', label: 'glab', host: gitlabHostOf(gitlabBaseUrl),
      loginArgs: (h) => ['auth', 'login', '--hostname', h, '--stdin', '--git-protocol', 'https'],
      logoutArgs: (h) => ['auth', 'logout', '--hostname', h],
      statusArgs: (h) => ['auth', 'status', '--hostname', h],
    };
  }
  if (provider === 'github') {
    return {
      key: 'gh', tool: 'gh', label: 'gh', host: GITHUB_HOST,
      loginArgs: (h) => ['auth', 'login', '--hostname', h, '--with-token'],
      logoutArgs: (h) => ['auth', 'logout', '--hostname', h],
      statusArgs: (h) => ['auth', 'status', '--hostname', h],
    };
  }
  return null;
}

/**
 * @typedef {{ provider: 'gitlab' | 'github', status: 'signed_in' | 'signed_out' | 'not_installed' | 'failed' | 'already_signed_in' | 'shared_server', message: string }} CliLoginNote
 */

const note = (provider, status, message) => ({ provider, status, message });

/**
 * One deadline shared by the sequential CLI calls of a single sign-in or sign-out. Each call asks for its limit:
 * the per-call limit, or what is left of the overall one when that is shorter. `text` is the limit the user is told
 * about: when what is left is the shorter limit, the message names the overall one, not the per-call one.
 * `usable` is false when less than `minMs` is left, and the call must then not start.
 * @returns {() => { ms: number, text: string, usable: boolean }}
 */
function makeBudget(timeoutMs, totalMs, minMs) {
  const deadline = Date.now() + totalMs;
  return () => {
    const left = deadline - Date.now();
    const ms = Math.min(timeoutMs, left);
    // Sign-out's budget has no separate overall limit (totalMs === timeoutMs), so it always names the per-call one.
    const text = totalMs > timeoutMs && left < timeoutMs ? TOTAL_TIMEOUT_TEXT : TIMEOUT_TEXT;
    return { ms, text, usable: ms >= minMs };
  };
}

// Where the CLIs keep their login. A user with a custom config folder sets one of these in the shell; the chat agent
// and the user's own `gh`/`glab` read it, so the app's sign-in must read and write the same folder. They are NOT in
// the shared SAFE_ENV_KEYS allowlist (every runGrouped caller would get them), so they are added here only.
// Tokens are deliberately absent: the token goes on stdin, never through the environment.
const CLI_CONFIG_KEYS = ['GH_CONFIG_DIR', 'GLAB_CONFIG_DIR', 'XDG_CONFIG_HOME'];

/**
 * The environment for one gh/glab call: the sanitized default plus the CLI config-folder keys the user has set.
 * @param {Record<string, string | undefined>} source the environment the keys are copied from
 * @returns {Record<string, string>}
 */
function cliChildEnv(source) {
  const env = sanitizedEnv(source);
  for (const key of CLI_CONFIG_KEYS) {
    if (typeof source[key] === 'string' && source[key] !== '') env[key] = source[key];
  }
  return env;
}

/** Runs one CLI call with the given environment and a time limit. Never throws: { result } or { error }. */
async function runCli(run, tool, args, { input, timeoutMs, env }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const opts = { signal: controller.signal, env };
    if (input !== undefined) opts.input = input;
    return { result: await run(tool, args, opts) };
  } catch (error) {
    return { error };
  } finally {
    clearTimeout(timer);
  }
}

function readMarker(store, userId) {
  try { return store.get(userId) ?? {}; } catch { return {}; }
}

function forgetMarker(store, userId, key) {
  try {
    const rest = { ...store.get(userId) };
    delete rest[key];
    store.set(userId, rest);
  } catch { /* the next clear retries; the login itself is already handled */ }
}

/**
 * Signs one host out and drops the marker when that succeeds. `ok: false` carries a short reason for the note.
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
async function logoutRecorded({ run, store, userId, plan, host, budget, env }) {
  const { ms, text, usable } = budget();
  if (!usable) return { ok: false, reason: `it did not answer within ${text}` };
  const { result, error } = await runCli(run, plan.tool, plan.logoutArgs(host), { timeoutMs: ms, env });
  if (error?.code === 'ENOENT') { forgetMarker(store, userId, plan.key); return { ok: true, gone: true }; }
  if (error) return { ok: false, reason: 'it could not be started' };
  if (result.aborted) return { ok: false, reason: `it did not answer within ${text}` };
  // Exit 1 with "not logged in" means the login is already gone, which is the state a sign-out wants.
  if (result.code === 0 || (result.code === 1 && /not logged in/i.test(result.stderr ?? ''))) {
    forgetMarker(store, userId, plan.key);
    return { ok: true };
  }
  return { ok: false, reason: `it exited with code ${result.code}` };
}

/**
 * Signs the matching CLI in with `token`, then records that the app did so. Never throws.
 * A login the CLI already has (`auth status` exits 0) and the app did not make is left alone. A login the app made
 * for another host is signed out first.
 * @param {{ userId: string, provider: string, token: string, gitlabBaseUrl?: unknown }} args
 * @param {{ run?: typeof runGrouped, store?: { get: typeof getCliLoginMarker, set: typeof setCliLoginMarker }, timeoutMs?: number, totalTimeoutMs?: number, minCallMs?: number, env?: Record<string, string | undefined>, processEnv?: Record<string, string | undefined>, config?: { allowRemote?: boolean, hub?: boolean } }} [deps]
 *   minCallMs: the least time left for a call to start (default MIN_CALL_MS, or timeoutMs when that is smaller).
 *   env: only the LLMIDE_CLI_LOGIN mode switch. processEnv: where the CLI config-folder keys are copied from (default process.env).
 * @returns {Promise<CliLoginNote | null>} null for a provider this module does not sign in, or when the step is off.
 */
export async function signInCli({ userId, provider, token, gitlabBaseUrl }, deps = {}) {
  const mode = cliLoginMode(deps.env ?? process.env, deps.config ?? { ...serverConfig, accounts: countAccounts() });
  if (mode === 'off') return null;
  const plan = planFor(provider, gitlabBaseUrl);
  if (!plan || typeof token !== 'string' || token === '') return null;
  if (mode === 'shared') return note(provider, 'shared_server', SHARED_NOTE);
  if (!plan.host) return note(provider, 'failed', 'Could not sign in glab: the GitLab instance URL is not valid.');
  const run = deps.run ?? runGrouped;
  const env = cliChildEnv(deps.processEnv ?? process.env);
  const store = deps.store ?? defaultStore;
  const timeoutMs = deps.timeoutMs ?? CLI_TIMEOUT_MS;
  const budget = makeBudget(timeoutMs, deps.totalTimeoutMs ?? CLI_TOTAL_TIMEOUT_MS, deps.minCallMs ?? Math.min(MIN_CALL_MS, timeoutMs));
  const outOfTime = () => note(provider, 'failed', `Could not sign in ${plan.label}: it did not answer within ${TOTAL_TIMEOUT_TEXT}.`);
  const host = plan.host;
  const previous = readMarker(store, userId)[plan.key];

  if (previous && previous !== host) {
    const out = await logoutRecorded({ run, store, userId, plan, host: previous, budget, env });
    if (!out.ok) {
      return note(provider, 'failed', `Could not sign out of ${plan.label} for ${previous} first (${out.reason}), so ${plan.label} was not signed in for ${host}.`);
    }
  }

  if (previous !== host) {
    const left = budget();
    if (!left.usable) return outOfTime();
    const status = await runCli(run, plan.tool, plan.statusArgs(host), { timeoutMs: left.ms, env });
    if (status.error?.code === 'ENOENT') {
      return note(provider, 'not_installed', `${plan.label} is not installed here, so only the app uses this token.`);
    }
    // Exit 0: the user (or an earlier app run that lost its marker) is signed in already. Leave that login alone.
    if (status.result && !status.result.aborted && status.result.code === 0) {
      return note(provider, 'already_signed_in', `${plan.label} was already signed in for ${host}; left as is.`);
    }
  }

  // The login carries the token, so it is the call that must not start with too little of the overall limit left:
  // a login cut to a few ms would have the token on stdin and be killed almost at once.
  const left = budget();
  if (!left.usable) return outOfTime();
  const login = await runCli(run, plan.tool, plan.loginArgs(host), { input: `${token}\n`, timeoutMs: left.ms, env });
  if (login.error) {
    if (login.error.code === 'ENOENT') {
      return note(provider, 'not_installed', `${plan.label} is not installed here, so only the app uses this token.`);
    }
    return note(provider, 'failed', `Could not sign in ${plan.label}: it could not be started.`);
  }
  if (login.result.aborted) return note(provider, 'failed', `Could not sign in ${plan.label}: it did not answer within ${left.text}.`);
  if (login.result.code !== 0) return note(provider, 'failed', `Could not sign in ${plan.label}: it exited with code ${login.result.code}.`);
  try {
    store.set(userId, { ...store.get(userId), [plan.key]: host });
  } catch {
    return note(provider, 'signed_in', `Signed in ${plan.label} for ${host}, but the app could not record it, so Clear token will not sign it out.`);
  }
  return note(provider, 'signed_in', `Also signed in ${plan.label} for ${host}.`);
}

/**
 * Signs out the CLI only when the app's marker says the app signed it in. Never throws.
 * @param {{ userId: string, provider: string }} args
 * @param {{ run?: typeof runGrouped, store?: { get: typeof getCliLoginMarker, set: typeof setCliLoginMarker }, timeoutMs?: number, env?: Record<string, string | undefined>, processEnv?: Record<string, string | undefined> }} [deps]
 *   processEnv: where the CLI config-folder keys are copied from (default process.env); the logout must read the same folder the login wrote.
 * @returns {Promise<CliLoginNote | null>} null when the app made no login for this provider (nothing to do).
 */
export async function signOutCli({ userId, provider }, deps = {}) {
  if (cliLoginMode(deps.env ?? process.env, { allowRemote: false, hub: false }) === 'off') return null;
  const plan = planFor(provider, undefined);
  if (!plan) return null;
  const run = deps.run ?? runGrouped;
  const env = cliChildEnv(deps.processEnv ?? process.env);
  const store = deps.store ?? defaultStore;
  const timeoutMs = deps.timeoutMs ?? CLI_TIMEOUT_MS;
  const host = readMarker(store, userId)[plan.key];
  if (!host) return null;
  // Sign-out is a single CLI call, so its per-call limit already bounds it; no overall limit is added.
  const budget = makeBudget(timeoutMs, timeoutMs, Math.min(MIN_CALL_MS, timeoutMs));
  const out = await logoutRecorded({ run, store, userId, plan, host, budget, env });
  if (out.ok && out.gone) return null;
  if (out.ok) return note(provider, 'signed_out', `Also signed out of ${plan.label} for ${host}.`);
  return note(provider, 'failed', `Could not sign out of ${plan.label} for ${host}: ${out.reason}.`);
}

// ---- Settings → Repositories "Set up glab / gh" ------------------------------------------------------------------
// The button shows whether the CLI exists and is signed in where the core runs, installs it with Homebrew on a Mac
// (owner decision 2026-12-15: Homebrew only; elsewhere the user gets the install command), then signs it in with the
// token already saved in the vault through signInCli above (stdin only, same rules).

// A cold `brew install` (formula download, dependencies) can take minutes.
export const INSTALL_TIMEOUT_MS = 10 * 60_000;
const BREW_PATHS = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'];
const INSTALL_DOCS = { glab: 'https://gitlab.com/gitlab-org/cli#installation', gh: 'https://cli.github.com' };

/** Homebrew's absolute path on a Mac, else null (no other installer is run). */
export function brewPath({ platform = process.platform, exists = fs.existsSync } = {}) {
  if (platform !== 'darwin') return null;
  return BREW_PATHS.find((p) => exists(p)) ?? null;
}

/**
 * Whether the CLI for `provider` is installed and signed in for its host, where the core runs. Never throws.
 * @returns {Promise<{ tool: string, host: string | null, installed: boolean, signedIn: boolean, canInstall: boolean, installHint: string } | null>}
 */
export async function cliStatus({ provider, gitlabBaseUrl }, deps = {}) {
  const plan = planFor(provider, gitlabBaseUrl);
  if (!plan) return null;
  const run = deps.run ?? runGrouped;
  const env = cliChildEnv(deps.processEnv ?? process.env);
  const timeoutMs = deps.timeoutMs ?? CLI_TIMEOUT_MS;
  const canInstall = brewPath(deps.brew) !== null;
  const installHint = canInstall
    ? `brew install ${plan.tool}`
    : `Install ${plan.label} where the core runs (${INSTALL_DOCS[plan.tool]}), then press the button again.`;
  const base = { tool: plan.label, host: plan.host, canInstall, installHint };
  const version = await runCli(run, plan.tool, ['--version'], { timeoutMs, env });
  const installed = !version.error && !version.result.aborted && version.result.code === 0;
  if (!installed || !plan.host) return { ...base, installed, signedIn: false };
  const status = await runCli(run, plan.tool, plan.statusArgs(plan.host), { timeoutMs, env });
  return { ...base, installed, signedIn: !status.error && !status.result.aborted && status.result.code === 0 };
}

/**
 * `brew install <tool>` on a Mac. Never throws.
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
// One install per tool at a time: a double click or a retried request waits for the running brew instead of starting
// a second one against Homebrew's lock.
const installing = new Map();

export function installCli({ provider }, deps = {}) {
  const plan = planFor(provider, undefined);
  if (!plan) return Promise.resolve({ ok: false, message: 'Unknown provider.' });
  const running = installing.get(plan.tool);
  if (running) return running;
  const job = runInstall(plan, deps).finally(() => installing.delete(plan.tool));
  installing.set(plan.tool, job);
  return job;
}

async function runInstall(plan, deps) {
  const brew = brewPath(deps.brew);
  if (!brew) return { ok: false, message: `Homebrew was not found, so ${plan.label} was not installed. Install it from ${INSTALL_DOCS[plan.tool]}.` };
  const run = deps.run ?? runGrouped;
  // No auto-update: installing one formula must not upgrade every other package of the user's Homebrew.
  const env = { ...cliChildEnv(deps.processEnv ?? process.env), HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_UPGRADE: '1' };
  const out = await runCli(run, brew, ['install', plan.tool], { timeoutMs: deps.installTimeoutMs ?? INSTALL_TIMEOUT_MS, env });
  if (out.error) return { ok: false, message: `Could not start Homebrew to install ${plan.label}.` };
  if (out.result.aborted) return { ok: false, message: `Installing ${plan.label} took longer than ${Math.round((deps.installTimeoutMs ?? INSTALL_TIMEOUT_MS) / 60_000)} minutes and was stopped.` };
  if (out.result.code !== 0) return { ok: false, message: `brew install ${plan.tool} failed (exit ${out.result.code}).` };
  return { ok: true, message: `Installed ${plan.label} with Homebrew.` };
}

/** The sign-in mode of this core for the Settings button: only 'on' may install or sign in. */
export function cliSetupMode(env = process.env) {
  return cliLoginMode(env, { ...serverConfig, accounts: countAccounts() });
}

/**
 * The GitLab base the saved token belongs to, for the Settings button: recorded at token save, else the host the app
 * already signed glab in for. null: unknown (a token saved by an older build), and the button must not guess.
 * GitHub is always github.com.
 */
export function savedTokenBase(userId, provider, store = { getHost: getGitlabTokenHost, getMarker: getCliLoginMarker }) {
  if (provider === 'github') return '';
  try { return store.getHost(userId) ?? store.getMarker(userId).glab ?? null; } catch { return null; }
}

/** Records the token's GitLab host on save, forgets it on clear. Never throws (the save must not fail on it). */
export function rememberGitlabTokenHost(userId, gitlabBaseUrl, saved) {
  try { setGitlabTokenHost(userId, saved ? gitlabHostOf(gitlabBaseUrl) : null); } catch { /* best effort */ }
}
