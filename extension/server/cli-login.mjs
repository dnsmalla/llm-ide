// Signs the command-line tools (`glab`, `gh`) in with the token the user saved in the app, so the chat agent's shell
// commands can reach the forge. It runs on the machine where the CORE runs (this Mac in local mode, the Linux server
// in SSH mode), so it is part of the core, not the desktop host.
//
// Rules this module keeps:
//   - The token goes to the CLI on STDIN only. It never reaches argv, the environment, a log line or a response.
//   - The CLI gets a sanitized environment (no LLMIDE_*, no provider keys) and no shell.
//   - Nothing here changes git configuration: `gh auth setup-git` is never run.
//   - A logout runs only when the app's own marker says the app made that login. A login the user made by hand stays.
//   - A failure is a short note for the UI, never an error: saving the token must not fail because of the CLI.
import { runGrouped, sanitizedEnv } from '../core/process-group.mjs';
import { getCliLoginMarker, setCliLoginMarker } from '../kb/cli-login.mjs';

export const CLI_TIMEOUT_MS = 15_000;
const DEFAULT_GITLAB_HOST = 'gitlab.com';
const GITHUB_HOST = 'github.com';

const defaultStore = { get: getCliLoginMarker, set: setCliLoginMarker };

/**
 * `LLMIDE_CLI_LOGIN=0` turns the CLI step off (the token is still saved). Tests that save tokens set it, so no real
 * `glab` or `gh` runs on the developer's machine. Read per call, not at import, so a test can set it first.
 */
function cliLoginEnabled() {
  return process.env.LLMIDE_CLI_LOGIN !== '0';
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
    const host = gitlabHostOf(gitlabBaseUrl);
    return {
      key: 'glab', tool: 'glab', label: 'glab', host,
      loginArgs: (h) => ['auth', 'login', '--hostname', h, '--stdin', '--git-protocol', 'https'],
      logoutArgs: (h) => ['auth', 'logout', '--hostname', h],
    };
  }
  if (provider === 'github') {
    return {
      key: 'gh', tool: 'gh', label: 'gh', host: GITHUB_HOST,
      loginArgs: (h) => ['auth', 'login', '--hostname', h, '--with-token'],
      logoutArgs: (h) => ['auth', 'logout', '--hostname', h],
    };
  }
  return null;
}

/**
 * @typedef {{ provider: 'gitlab' | 'github', status: 'signed_in' | 'signed_out' | 'not_installed' | 'failed', message: string }} CliLoginNote
 */

const note = (provider, status, message) => ({ provider, status, message });

/**
 * Signs the matching CLI in with `token`, then records that the app did so. Never throws.
 * @param {{ userId: string, provider: string, token: string, gitlabBaseUrl?: unknown }} args
 * @param {{ run?: typeof runGrouped, store?: { get: typeof getCliLoginMarker, set: typeof setCliLoginMarker }, timeoutMs?: number }} [deps]
 * @returns {Promise<CliLoginNote | null>} null for a provider this module does not sign in.
 */
export async function signInCli({ userId, provider, token, gitlabBaseUrl }, deps = {}) {
  if (!cliLoginEnabled()) return null;
  const plan = planFor(provider, gitlabBaseUrl);
  if (!plan || typeof token !== 'string' || token === '') return null;
  if (!plan.host) return note(provider, 'failed', 'Could not sign in glab: the GitLab instance URL is not valid.');
  const run = deps.run ?? runGrouped;
  const store = deps.store ?? defaultStore;
  const timeoutMs = deps.timeoutMs ?? CLI_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  let result;
  try {
    result = await run(plan.tool, plan.loginArgs(plan.host), {
      input: `${token}\n`, signal: controller.signal, env: sanitizedEnv(),
    });
  } catch (err) {
    clearTimeout(timer);
    if (err?.code === 'ENOENT') {
      return note(provider, 'not_installed', `${plan.label} is not installed here, so only the app uses this token.`);
    }
    return note(provider, 'failed', `Could not sign in ${plan.label}: it could not be started.`);
  }
  clearTimeout(timer);
  if (result.aborted) return note(provider, 'failed', `Could not sign in ${plan.label}: it did not answer within 15 s.`);
  if (result.code !== 0) return note(provider, 'failed', `Could not sign in ${plan.label}: it exited with code ${result.code}.`);
  try {
    store.set(userId, { ...store.get(userId), [plan.key]: plan.host });
  } catch {
    return note(provider, 'signed_in', `Signed in ${plan.label} for ${plan.host}, but the app could not record it, so Clear token will not sign it out.`);
  }
  return note(provider, 'signed_in', `Also signed in ${plan.label} for ${plan.host}.`);
}

/**
 * Signs out the CLI only when the app's marker says the app signed it in. Never throws.
 * @param {{ userId: string, provider: string }} args
 * @param {{ run?: typeof runGrouped, store?: { get: typeof getCliLoginMarker, set: typeof setCliLoginMarker }, timeoutMs?: number }} [deps]
 * @returns {Promise<CliLoginNote | null>} null when the app made no login for this provider (nothing to do).
 */
export async function signOutCli({ userId, provider }, deps = {}) {
  if (!cliLoginEnabled()) return null;
  const plan = planFor(provider, undefined);
  if (!plan) return null;
  const run = deps.run ?? runGrouped;
  const store = deps.store ?? defaultStore;
  const timeoutMs = deps.timeoutMs ?? CLI_TIMEOUT_MS;
  let marker;
  try { marker = store.get(userId); } catch { return null; }
  const host = marker?.[plan.key];
  if (!host) return null;
  const forget = () => {
    const rest = { ...marker };
    delete rest[plan.key];
    try { store.set(userId, rest); } catch { /* the next clear retries the marker; the login itself is already handled */ }
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const result = await run(plan.tool, plan.logoutArgs(host), { signal: controller.signal, env: sanitizedEnv() });
    clearTimeout(timer);
    // Exit 1 with "not logged in" means the login is already gone, which is the state a sign-out wants.
    if (result.code === 0 || (result.code === 1 && /not logged in/i.test(result.stderr ?? ''))) {
      forget();
      return note(provider, 'signed_out', `Also signed out of ${plan.label} for ${host}.`);
    }
    return note(provider, 'failed', `Could not sign out of ${plan.label} for ${host}: it exited with code ${result.code}.`);
  } catch (err) {
    clearTimeout(timer);
    if (err?.code === 'ENOENT') { forget(); return null; }
    return note(provider, 'failed', `Could not sign out of ${plan.label} for ${host}: it could not be started.`);
  }
}
