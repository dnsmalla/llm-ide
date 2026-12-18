// Factory Ship (Software Factory Phase A): the one place a Factory run's worktree is
// committed, scanned for secrets, pushed, and turned into a DRAFT PR/MR. Called only by
// POST /kb/loop/ship (routes/loop-agent.mjs) after a user click; the agent never pushes.
//
// `.factory/` (TASK.md, PLAN.md, REVIEW.md, READINESS.md) is the run's own scratch space and
// is never committed; so is the Loop's generated machine data (`system/loop/`, `llm-doc/loop/test/`). Provider calls go to fixed hosts with no redirects, and a provider's
// own answer text never reaches an error message (it can echo token fragments).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fixedHostFetch } from '../server/fixed-host-fetch.mjs';
import { sanitizeLine } from '../core/utils.mjs';
import { scanForSecretsDetailed, scanForSecretsHits } from './github-pr.mjs';
import { sha256Hex } from '../core/values.mjs';
import { readOriginPin } from '../core/git-https-pin.mjs';
import { parseGithubUrl } from './outcome-providers.mjs';
import { parseGitlabMrUrl } from './factory-status.mjs';

const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// `factory/<run id>` (the Factory) or `loop/<loop slug>` (every other Loop: one branch, one worktree and one draft MR per
// loop; the slug is the worktree's folder name). The slug is lowercase letters, digits and inner hyphens (1 to 32), so no
// `..`, space, `refs/` or leading `-` can pass. Mirrored by the host's `loop_worktree::valid_run_branch`.
export const FACTORY_BRANCH_RE = /^(?:factory\/[A-Za-z0-9_-]{1,64}|loop\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?)$/;
const FACTORY_DIR = '.factory';
// `.factory/` is never committed or reviewed: the run's own reports. `system/loop/` and `llm-doc/loop/test/` are
// generated machine data (test map, ledger, prune report), and `llm-doc/loop/runs/` and `llm-doc/regression/` the app's
// own run reports: none is part of the change. `llm-doc/loop/refactor/` stays in.
// The list is mirrored by desktop/src-tauri/src/loop_worktree.rs::EXCLUDES and pinned by schema/factory/staged-patch.json.
export const STAGED_PATCH_EXCLUDES = Object.freeze([
  ':(exclude,icase).factory', ':(exclude,icase,glob)**/.factory/**', ':(exclude)system/loop', ':(exclude)llm-doc/loop/test',
  ':(exclude)llm-doc/loop/runs', ':(exclude)llm-doc/regression',
]);
const PUSH_TIMEOUT_MS = 120_000;
const PROVIDER_TIMEOUT_MS = 15_000;
const MAX_PROVIDER_BYTES = 1024 * 1024;
export const SHIP_LIMITS = Object.freeze({ title: 200, body: 20_000, repo: 200, base: 200 });
const API = Object.freeze({
  github: { name: 'GitHub', host: 'api.github.com', base: 'https://api.github.com', web: 'https://github.com/' },
  gitlab: { name: 'GitLab', host: 'gitlab.com', base: 'https://gitlab.com/api/v4', web: 'https://gitlab.com/' },
});
// Same shapes as routes/issue-writes.mjs REPO_SHAPE.
const REPO_SHAPE = Object.freeze({
  github: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
  gitlab: /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){1,19}$/,
});

function shipError(code, message) {
  return Object.assign(new Error(message), { code });
}

// Copied from github-pr.mjs execGit: an explicit allowlist, never process.env (it carries the
// server's secrets). GIT_TERMINAL_PROMPT=0: a push that needs credentials fails instead of
// waiting for a terminal nobody is watching.
function gitEnv(extra = {}) {
  const env = {
    PATH: process.env.PATH || '',
    HOME: process.env.HOME || '',
    TMPDIR: process.env.TMPDIR || '',
    LANG: process.env.LANG || '',
    ...(process.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {}),
    ...(process.env.GIT_CONFIG_GLOBAL ? { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL } : {}),
    ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
    ...(process.env.GPG_TTY ? { GPG_TTY: process.env.GPG_TTY } : {}),
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
  for (const key of Object.keys(env)) {
    if (!env[key]) delete env[key];
  }
  return env;
}

// Hooks and fsmonitor are OFF for every git call here. The agent can edit files in the worktree, including a
// repo-relative hooks folder (for example `core.hooksPath=.husky`), and a hook would then run agent-written code
// inside the core process at Ship time. `-c` options go before the subcommand.
const SAFE_GIT_CONFIG = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
// The push authenticates with the saved token only: an emptied helper keeps git from reading or writing the user's keychain.
// These pins cannot stop the REPO's own config (a URL-scoped `http.<url>.*` key outranks a plain `-c`), so a repo that
// sets any transport key gets no token at all (repoOverridesTransport); the user's global proxy/CA settings still apply.
const PUSH_GIT_CONFIG = [
  ...SAFE_GIT_CONFIG, '-c', 'credential.helper=', '-c', 'core.askPass=', '-c', 'http.sslVerify=true',
  '-c', 'http.followRedirects=false',
];

/**
 * True when the repository's own config (local or worktree scope, includes resolved) sets a key that could re-route,
 * un-verify or hand off the token-bearing push: any `http.*` (also URL-scoped), `remote.origin.proxy`,
 * `remote.origin.vcs` or `core.askPass`. Also true when the config cannot be read (fail closed).
 */
async function repoOverridesTransport(worktree) {
  const r = await runGit(worktree, ['config', '--show-scope', '--list']);
  if (r.code !== 0) return true;
  return r.stdout.split('\n').some((line) => {
    const tab = line.indexOf('\t');
    if (tab < 0) return false;
    const scope = line.slice(0, tab);
    if (scope !== 'local' && scope !== 'worktree') return false;
    const key = line.slice(tab + 1).split('=')[0].toLowerCase();
    return key.startsWith('http.') || key === 'remote.origin.proxy' || key === 'remote.origin.vcs' || key === 'core.askpass';
  });
}

/**
 * True only when every push URL of origin is exactly `https://<provider host>/<repo>[.git]` (no userinfo, port or other
 * host): only then may the token ride along. An ssh origin runs `core.sshCommand`, which would see the env token.
 */
export function tokenPushUrlsOk(urls, provider, repo) {
  if (!Object.hasOwn(API, provider) || !validShipRepo(provider, repo) || !Array.isArray(urls) || urls.length === 0) return false;
  const host = API[provider].host.replace(/^api\./, '');
  return urls.every((u) => {
    const m = /^https:\/\/([a-z0-9.-]+)\/(.+?)(?:\.git)?$/i.exec(u);
    return m !== null && m[1].toLowerCase() === host && m[2].toLowerCase() === repo.toLowerCase();
  });
}

// Mirrors desktop/workspace-core/src/project/clone.rs auth_config. The header travels in GIT_CONFIG_* env (never argv)
// and is scoped to the provider's own https origin; commitAndPush sends it only after tokenPushUrlsOk.
function pushAuthEnv(provider, token) {
  const secret = typeof token === 'string' ? token.trim() : '';
  if (!secret || !Object.hasOwn(API, provider)) return {};
  const user = provider === 'gitlab' ? 'oauth2' : 'x-access-token';
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.https://${API[provider].host.replace(/^api\./, '')}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}`,
  };
}

const PUSH_AUTH_RE = /could not read username|authentication failed|http basic: access denied|requested url returned error: 40[13]|terminal prompts disabled|invalid username or password|permission to .* denied|denied to /i;
// Only git's, curl's and ssh's OWN error lines are read for an outage. The provider's words (`remote:` lines) and the
// ref lines git prints for a refused branch (`! [rejected] <branch>`, ` * [new]`, `To <url>`) can quote any text, such as
// a branch named after SSL or a hook message that says "timed out", so they are never matched. `error: src refspec`
// is a local mistake about a branch name, not a transport failure, so it is excluded the same way.
// A word inside a single-quoted span is a repo URL or ref name (git quotes both), never the failure itself, so the
// quoted spans are blanked before the transport patterns run: a repo named `certificate-manager` is not an outage.
const TRANSPORT_ERROR_LINE_RE = /^(fatal|error):|^ssh:|unable to access|^curl\b/i;
const REMOTE_OR_REF_LINE_RE = /^remote:|^!\s*\[|^\*\s*\[|^to\s|^error:\s*src refspec\b/i;
// The provider or the path to it is down: DNS, connect, timeout, TLS, or a 5xx from the server.
const UNREACHABLE_LINE_RE = /could not resolve (host|proxy)|name or service not known|temporary failure in name resolution|failed to connect|could not connect|timed out|network is unreachable|no route to host|ssl[ _](connect|read|error)|tls handshake|certificate|requested url returned error: 5\d\d/i;
// A transport that dropped mid-request. It is an outage only when the server did not answer with an HTTP 4xx (for
// example a 413 for a large push) and the remote said nothing.
const DROPPED_TRANSPORT_LINE_RE = /rpc failed|the remote end hung up|early eof|unexpected disconnect/i;
const HTTP_4XX_RE = /(http|returned error:?|status)\s*:?\s*4\d\d\b/i;
const QUOTED_SPAN_RE = /'[^']*'/g;

/**
 * The push failure kind named by git's stderr: `'auth'` (the token was not accepted), `'unreachable'` (the network or
 * the provider's server did not answer) or `null` (anything else, which the caller reports as a refusal). Pure: the
 * stderr is only matched, never returned. Only git's, curl's and ssh's own error lines count (see above).
 *
 * @param {string} stderr Git's stderr from a failed push.
 * @returns {'auth' | 'unreachable' | null}
 */
export function pushFailureKind(stderr) {
  const text = String(stderr ?? '');
  if (PUSH_AUTH_RE.test(text)) return 'auth';
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const transport = lines
    .filter((line) => !REMOTE_OR_REF_LINE_RE.test(line) && TRANSPORT_ERROR_LINE_RE.test(line))
    .map((line) => line.replace(QUOTED_SPAN_RE, "''"));
  if (transport.some((line) => UNREACHABLE_LINE_RE.test(line))) return 'unreachable';
  const remoteSpoke = lines.some((line) => /^remote:/i.test(line));
  const answeredHttp = transport.some((line) => HTTP_4XX_RE.test(line));
  if (!remoteSpoke && !answeredHttp && transport.some((line) => DROPPED_TRANSPORT_LINE_RE.test(line))) return 'unreachable';
  return null;
}

// The host's `git::base_args()` (desktop/src-tauri/src/git.rs) for the one call whose BYTES are hashed into the
// patch id: a config difference (quotepath, an external diff driver, submodule settings, attributes) would change
// those bytes, so the core and the host would compute different ids for the same tree. Mirrored exactly here and
// pinned by schema/factory/staged-patch.json.
const PATCH_SAFE_GIT_CONFIG = Object.freeze([
  '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', '-c', 'core.quotepath=false',
  '-c', 'core.sshCommand=false', '-c', 'diff.external=', '-c', 'credential.helper=', '-c', 'gc.auto=0',
  '-c', 'core.untrackedCache=false', '-c', 'core.attributesFile=/dev/null', '-c', 'submodule.recurse=false',
  '-c', 'protocol.allow=never', '-c', 'status.submoduleSummary=false', '-c', 'maintenance.auto=false',
  '-c', 'diff.ignoreSubmodules=dirty',
]);

/** The `git add` args that stage a worktree (the host's staged_patch starts the same way). */
export function stagedAddArgs() {
  return ['add', '-A', '--', '.', ...STAGED_PATCH_EXCLUDES];
}

/**
 * Stages the worktree with `stagedAddArgs`, as the host's `staged_add_args_for` does. Git refuses the whole `add`
 * when an exclude names a folder the repository ignores (`system/`, `.factory/`); an ignored folder is never staged
 * anyway, so its exclude is left out. Glob excludes never trigger the refusal and always stay.
 */
export async function stageWorktree(worktree) {
  const args = [];
  for (const arg of stagedAddArgs()) {
    const m = /^:\(exclude(?:,icase)?\)(.+)$/.exec(arg);
    if (m && (await runGit(worktree, ['check-ignore', '-q', '--', m[1]], { config: PATCH_SAFE_GIT_CONFIG })).code === 0) continue;
    args.push(arg);
  }
  return runGit(worktree, args, { config: PATCH_SAFE_GIT_CONFIG });
}

/** The `git diff` args whose stdout bytes are hashed into the run's patch id; `{base}` is the run's base commit. */
export function stagedDiffArgs(base, binary = true) {
  return ['diff', '--cached', '--no-ext-diff', '--no-textconv', ...(binary ? ['--binary'] : []), base, '--', '.', ...STAGED_PATCH_EXCLUDES];
}

// Never rejects: callers branch on `code`. stdout is raw, because a `-z` list must keep its bytes.
function runGit(cwd, args, { env = {}, timeoutMs = 60_000, config = SAFE_GIT_CONFIG, raw = false } = {}) {
  return new Promise((resolve) => {
    execFile('git', [...config, ...args], {
      cwd, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: gitEnv(env), encoding: raw ? 'buffer' : 'utf8',
    }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout: raw ? (Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0)) : String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/** True when `repo` is a GitHub `owner/name` or a GitLab project path (no `.`/`..` segment). */
function validShipRepo(provider, repo) {
  if (!Object.hasOwn(REPO_SHAPE, provider) || typeof repo !== 'string' || repo.length > SHIP_LIMITS.repo) return false;
  return REPO_SHAPE[provider].test(repo) && !repo.split('/').some((seg) => seg === '.' || seg === '..');
}

/** True when `url` is on the provider's own web origin (what the UI may open). */
export function isProviderWebUrl(provider, url) {
  return Object.hasOwn(API, provider) && typeof url === 'string' && url.startsWith(API[provider].web);
}

/**
 * True when `root` (already realpath-validated) is `<project>/system/loop-worktrees/<run id>`,
 * is a linked worktree (`.git` is a FILE), and `branch` is `factory/<run id>` or `loop/<slug>` where the slug is that
 * same folder name (the loop's worktree is `loop-worktrees/<slug>`).
 */
export function isFactoryWorktree(root, branch) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) return false;
  const runId = path.basename(root);
  const parent = path.dirname(root);
  if (!RUN_ID_RE.test(runId) || path.basename(parent) !== 'loop-worktrees') return false;
  if (path.basename(path.dirname(parent)) !== 'system' || typeof branch !== 'string' || !FACTORY_BRANCH_RE.test(branch)) return false;
  if (branch !== `factory/${runId}` && branch !== `loop/${runId}`) return false;
  try {
    return fs.lstatSync(path.join(root, '.git')).isFile();
  } catch {
    return false;
  }
}

/**
 * True when the worktree's `origin` is `repo` on the provider's own host (github.com / gitlab.com; https, ssh:// or
 * scp-style `git@host:path`), compared case-insensitively. The push goes to `origin` while the PR/MR goes to the
 * `repo` the webview named, so a mismatch would push to one repository and open a request on another.
 */
export async function originMatchesRepo(worktree, provider, repo) {
  if (!Object.hasOwn(API, provider) || !validShipRepo(provider, repo)) return false;
  // The https pin (see readOriginPin) keeps a user's global rewrite from changing the host this check reads: a rule that
  // sends https://github.com/ to another host would otherwise refuse a repository that is really on github.com.
  const pin = await readOriginPin(worktree, runGit);
  const r = await runGit(worktree, ['remote', 'get-url', '--push', 'origin'], { config: [...SAFE_GIT_CONFIG, ...pin] });
  if (r.code !== 0) return false;
  const m = /^(?:https:\/\/(?:[^@/]+@)?([^/]+)\/|ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/|[^@/\s]+@([^:/]+):)(.+?)(?:\.git)?\/?$/.exec(r.stdout.trim());
  if (!m) return false;
  const host = (m[1] || m[2] || m[3] || '').toLowerCase();
  return host === API[provider].host.replace(/^api\./, '') && m[4].toLowerCase() === repo.toLowerCase();
}

/**
 * The rule name when the PR/MR title or body would carry a secret, else null. Each line is scanned as an added diff
 * line (scanForSecrets only reads those), so the same rules apply as for the pushed diff.
 */
export function scanShipText(title, body) {
  // '+ ' (not '+'): scanForSecrets skips lines starting with '+++', so a text line starting with '++' would
  // otherwise be read as diff metadata and never scanned.
  const added = `${title}\n${body}`.split('\n').map((l) => `+ ${l}`).join('\n');
  return scanForSecretsDetailed(added)?.rule ?? null;
}

/** Inserts a zero-width space after every `@` so the provider does not notify the person or team it names. */
export function neutraliseMentions(text) {
  return String(text ?? '').replaceAll('@', '@\u200b');
}

/**
 * Model-written ship text as the provider should see it: no live @mention, and no line that GitLab would run as a
 * quick action (a line starting with "/", such as /merge or /assign).
 */
export function neutraliseShipText(text) {
  return neutraliseMentions(text).replace(/^([ \t]*)\//gm, '$1\u200b/');
}

/**
 * The commit a run started from: the oldest reflog entry of its branch ("branch: Created from <base>"), exactly as
 * the host's loop_worktree::base_of does. A later Ship commit does not move it. Falls back to HEAD when reflogs are off.
 */
async function baseCommitOf(worktree, branch) {
  // A loop's branch records its base when it is created (the host's `refs/llmide/base/<slug>`); a reflog can be dropped.
  const slug = /^loop\/(.+)$/.exec(branch)?.[1];
  if (slug) {
    const stored = (await runGit(worktree, ['rev-parse', '--verify', '--quiet', `refs/llmide/base/${slug}`])).stdout.trim();
    if (/^[0-9a-f]{40,64}$/.test(stored)) return stored;
  }
  const log = await runGit(worktree, ['reflog', 'show', '--format=%H', `refs/heads/${branch}`]);
  if (log.code === 0) {
    const lines = log.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    const oldest = lines[lines.length - 1];
    if (oldest && /^[0-9a-f]{40,64}$/.test(oldest)) return oldest;
  }
  return (await runGit(worktree, ['rev-parse', 'HEAD'])).stdout.trim();
}

/** The staged patch bytes against `base`, with the exact git arguments the host hashes. Throws `commit_failed`. */
async function stagedPatchBytes(worktree, base) {
  const patch = await runGit(worktree, stagedDiffArgs(base, true), { config: PATCH_SAFE_GIT_CONFIG, raw: true });
  if (patch.code !== 0) throw shipError('commit_failed', 'The staged changes could not be read.');
  return patch.stdout;
}

/**
 * The run's patch id: sha256 of the staged `--binary` patch against its base commit, `.factory/` excluded — the same
 * value the host's `loop_worktree_diff` returns as `patchId`. Stages first (one shared index state), like the host.
 */
export async function stagedPatchId(worktree, base) {
  const add = await stageWorktree(worktree);
  if (add.code !== 0) throw shipError('commit_failed', 'The changes could not be staged.');
  return sha256Hex(await stagedPatchBytes(worktree, base));
}

/** The checked ship body, or `{ error }` naming what is wrong. Pure; a value over a limit is refused. */
export function parseShipBody(raw) {
  const b = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (typeof b.worktree !== 'string' || !b.worktree) return { error: 'worktree is required' };
  if (typeof b.branch !== 'string' || !FACTORY_BRANCH_RE.test(b.branch)) return { error: 'branch must be factory/<run id> or loop/<loop>' };
  if (b.provider !== 'github' && b.provider !== 'gitlab') return { error: 'provider must be github or gitlab' };
  if (!validShipRepo(b.provider, b.repo)) return { error: 'repo must be owner/name (GitHub) or a GitLab project path' };
  if (typeof b.base !== 'string' || !b.base || b.base.length > SHIP_LIMITS.base) return { error: 'base is required' };
  // The reviewed diff's id. It is required: without it Ship cannot prove it pushes what the user read.
  if (typeof b.patchId !== 'string' || !/^[0-9a-f]{64}$/.test(b.patchId)) return { error: 'patchId must be 64 lowercase hex characters' };
  const title = sanitizeLine(typeof b.title === 'string' ? b.title : '', SHIP_LIMITS.title);
  if (!title) return { error: 'title is required' };
  const text = b.body == null ? '' : b.body;
  if (typeof text !== 'string' || text.length > SHIP_LIMITS.body) {
    return { error: `body must be text of at most ${SHIP_LIMITS.body} characters` };
  }
  // The loop's previous draft MR, sent only on the first ship of a branch restarted after that MR merged.
  if (b.mergedMr != null && (typeof b.mergedMr !== 'string' || b.mergedMr.length > 500)) return { error: 'mergedMr must be a URL of at most 500 characters' };
  return { worktree: b.worktree, branch: b.branch, provider: b.provider, repo: b.repo, base: b.base, title, body: text, patchId: b.patchId, allowSecret: b.allowSecret === true, mergedMr: b.mergedMr || null };
}

/**
 * Commit everything in the worktree except `.factory/`, then push the branch to `origin`.
 *
 * Throws `{ code }`: `invalid_worktree` (not on `branch`), `diff_changed` (the staged patch id is not the reviewed
 * `patchId`; nothing is committed and the index is reset), `secret_detected` (the staged diff matched scanForSecrets;
 * nothing is committed and the index is reset), `commit_failed`, `push_auth_failed` (the token was not accepted), `push_unreachable` (the provider could not be reached; nothing was pushed), `push_rejected` (the local commit stays; a re-ship
 * pushes it). With nothing new to commit it pushes the current HEAD again (the re-ship after a failed push). A commit
 * records its patch id in `factory.patchid-<sha>`, so a re-ship of that exact commit is accepted even when the client's
 * id is the one the user reviewed before the commit existed.
 */
// `.env.example` / `.sample` / `.template` are committed on purpose (no values), so they are not secret files.
const SECRET_FILE_NAME_RE = /^(\.env(?!\.(example|sample|template|dist)$)(\..*)?|id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|p12|pfx|key))$/i;
export const isSecretFileName = (name) => SECRET_FILE_NAME_RE.test(name);

export async function commitAndPush({ worktree, branch, message, author = null, patchId, allowSecret = false, leaseSha = null, providerName = 'the provider', provider = null, repo = null, token = null }) {
  if (typeof branch !== 'string' || !FACTORY_BRANCH_RE.test(branch)) {
    throw shipError('invalid_worktree', 'The branch must be factory/<run id> or loop/<loop>.');
  }
  const head = await runGit(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (head.code !== 0 || head.stdout.trim() !== branch) {
    throw shipError('invalid_worktree', 'The worktree is not on its Factory branch.');
  }
  if (typeof patchId !== 'string' || !/^[0-9a-f]{64}$/.test(patchId)) {
    throw shipError('diff_changed', 'The reviewed diff id is missing; read the diff again, then ship.');
  }
  const subject = sanitizeLine(String(message ?? ''), SHIP_LIMITS.title) || `factory: ${branch}`;
  const base = await baseCommitOf(worktree, branch);
  if ((await stageWorktree(worktree)).code !== 0) {
    throw shipError('commit_failed', 'The changes could not be staged.');
  }
  // The one rule this route adds: it must push the diff the user read, not whatever is in the worktree now.
  const current = sha256Hex(await stagedPatchBytes(worktree, base));
  if (current !== patchId) {
    // Re-ship after a commit this route already made (for example a rejected push): if HEAD holds that commit, the
    // tree has not changed since it, and the id recorded for it is the reviewed one, the reviewed diff is what ships.
    const headSha = (await runGit(worktree, ['rev-parse', 'HEAD'])).stdout.trim();
    const recorded = headSha && headSha !== base
      ? (await runGit(worktree, ['config', '--get', `factory.patchid-${headSha}`])).stdout.trim()
      : '';
    const clean = await runGit(worktree, ['diff', '--cached', '--quiet', 'HEAD', '--', '.', ...STAGED_PATCH_EXCLUDES]);
    if (!(recorded === patchId && clean.code === 0)) {
      await runGit(worktree, ['reset', '-q']);
      throw shipError('diff_changed', 'The changes changed since you opened this review. Read the new diff, then ship again.');
    }
  }
  const names = await runGit(worktree, ['diff', '--cached', '--name-only', '--no-renames', '-z', '--', '.', ...STAGED_PATCH_EXCLUDES]);
  // Scan what the push adds (base..index), not only what is new since HEAD: an earlier commit on this branch (the lint fix) is unscanned otherwise.
  const scanNames = await runGit(worktree, ['diff', '--cached', '--name-only', '--no-renames', '-z', base, '--', '.', ...STAGED_PATCH_EXCLUDES]);
  // --text: a binary file's bytes are scanned as text too, so a token inside one is not skipped. --no-textconv: a
  // repo-configured textconv driver must not rewrite (and hide) what the scan sees.
  const diff = await runGit(worktree, ['diff', '--cached', '--text', '--no-textconv', '--unified=0', '--no-color', '--no-ext-diff', base, '--', '.', ...STAGED_PATCH_EXCLUDES]);
  if (names.code !== 0 || scanNames.code !== 0 || diff.code !== 0) {
    // Fail closed: a diff that cannot be read cannot be scanned.
    await runGit(worktree, ['reset', '-q']);
    throw shipError('commit_failed', 'The changes could not be scanned for secrets.');
  }
  // `:(exclude,icase)` covers any case; the `glob` exclude covers `.factory` at any depth. Filter again in JS, the same
  // rules as the host's is_excluded_rel, so a path the pathspec somehow lists is still never committed or scanned.
  const isExcludedPath = (p) => p.split('/').some((seg) => seg.toLowerCase() === FACTORY_DIR)
    || p === 'system/loop' || p.startsWith('system/loop/')
    || p === 'llm-doc/loop/test' || p.startsWith('llm-doc/loop/test/');
  const paths = names.stdout.split('\0').filter((p) => p && !isExcludedPath(p));
  const scanPaths = scanNames.stdout.split('\0').filter((p) => p && !isExcludedPath(p));
  let secretOverride = null;
  {
    const found = scanForSecretsHits(diff.stdout, 20);
    // A secret-looking file NAME ships no matter how its content scans (not gitignored, so it reached the index).
    const nameHit = scanPaths.find((p) => SECRET_FILE_NAME_RE.test(p.split('/').pop()));
    if (nameHit && found.hits.length === 0) { found.hits.push({ rule: 'secret-file-name', file: nameHit, line: 0 }); found.total = 1; }
    const hit = found.hits[0] ?? null;
    if (hit && !allowSecret) {
      await runGit(worktree, ['reset', '-q']);
      // The rules, files and lines only, never the matched text.
      const err = shipError('secret_detected', `The changes appear to contain ${found.total} secret hit(s) (first: ${hit.rule}${hit.file ? ` at ${hit.file}:${hit.line}` : ''}). Remove them, then Ship again.`);
      err.details = { rule: hit.rule, file: hit.file, line: hit.line, hits: found.hits, total: found.total };
      throw err;
    }
    if (hit) secretOverride = { rule: hit.rule, file: hit.file, line: hit.line, hits: found.hits, total: found.total };
  }
  if (paths.length > 0) {
    const signing = await runGit(worktree, ['config', '--bool', '--get', 'commit.gpgsign']);
    const signArgs = signing.stdout.trim() === 'true' ? [] : ['-c', 'commit.gpgsign=false'];
    const env = author?.name && author?.email
      ? { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email }
      : {};
    // A pathspec commit: only these paths, never whatever else is in the index. Literal, so a
    // file name like ":(top)x" is not read as pathspec magic.
    const commit = await runGit(worktree, [...signArgs, '--literal-pathspecs', 'commit', '-q', '--no-verify', '-m', subject, '--', ...paths], { env });
    if (commit.code !== 0) {
      await runGit(worktree, ['reset', '-q']);
      throw shipError('commit_failed', 'git commit failed.');
    }
  }
  const sha = (await runGit(worktree, ['rev-parse', 'HEAD'])).stdout.trim();
  // Remember which diff this commit is, before the push: a rejected push keeps the commit, and its re-ship must
  // recognise the reviewed id instead of refusing it as stale.
  await runGit(worktree, ['config', `factory.patchid-${sha}`, current]);
  // The origin's https pin (see readOriginPin): a repo the user added by path has none, and without it a global SSH
  // rule would send the push to SSH and drop the token. The token check below reads the same URLs the push uses.
  const pin = await readOriginPin(worktree, runGit);
  const pushUrls = token ? await runGit(worktree, ['remote', 'get-url', '--push', '--all', 'origin'], { config: [...SAFE_GIT_CONFIG, ...pin] }) : null;
  const urls = pushUrls && pushUrls.code === 0 ? pushUrls.stdout.split('\n').map((u) => u.trim()).filter(Boolean) : [];
  const auth = tokenPushUrlsOk(urls, provider, repo) && !(await repoOverridesTransport(worktree)) ? pushAuthEnv(provider, token) : {};
  const pushOpts = { timeoutMs: PUSH_TIMEOUT_MS, config: [...PUSH_GIT_CONFIG, ...pin], env: auth };
  let push = await runGit(worktree, ['push', '--no-verify', '-u', 'origin', branch], pushOpts);
  // Every push is fast-forward only, except the first one of a branch restarted after the provider confirmed that its
  // previous MR merged (a squash or rebase merge leaves the old head on the remote, which a fresh branch cannot
  // fast-forward). That retry replaces the remote tip only if it is still exactly the merged head: any other commit
  // there makes the lease fail and nothing is overwritten.
  let leaseTried = false;
  if (push.code !== 0 && typeof leaseSha === 'string' && /^[0-9a-f]{40,64}$/.test(leaseSha)) {
    leaseTried = true;
    push = await runGit(worktree, ['push', '--no-verify', '-u', `--force-with-lease=refs/heads/${branch}:${leaseSha}`, 'origin', `refs/heads/${branch}:refs/heads/${branch}`], pushOpts);
  }
  if (push.code !== 0 && leaseTried) throw shipError('lease_rejected', `The branch on ${providerName} has commits that are not from the merged MR; nothing was overwritten.`);
  // Classified from stderr, which is never put in the message (it can echo a URL or header).
  const failure = push.code !== 0 ? pushFailureKind(push.stderr) : null;
  if (failure === 'auth') {
    throw shipError('push_auth_failed', `${providerName} did not accept the saved token for the push. Save a token with write access (GitLab: api; GitHub: repo contents write) in Settings, then ship again.`);
  }
  if (failure === 'unreachable') {
    // The host is fixed per provider, never taken from git's stderr (it can echo a URL).
    const host = Object.hasOwn(API, provider) ? API[provider].host.replace(/^api\./, '') : 'the provider';
    throw shipError('push_unreachable', `Could not reach ${host} to push. Check the network and try again. No pull or merge request was opened.`);
  }
  if (push.code !== 0) throw shipError('push_rejected', 'The remote refused the push. No pull or merge request was opened.');
  return { commit: sha, pushed: true, ...(secretOverride ? { secretOverride } : {}) };
}

// One provider call: fixed host, no redirects (fixedHostFetch refuses a 3xx), 1 MiB cap.
// Errors are fixed text; the provider's answer is never read on failure.
async function providerJson(provider, url, init) {
  const api = API[provider];
  let res;
  try {
    res = await fixedHostFetch(url, { ...init, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) },
      { hosts: [api.host], maxBytes: MAX_PROVIDER_BYTES });
  } catch {
    throw shipError('provider_error', `${api.name} could not be reached.`);
  }
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* already closed */ }
    throw shipError('provider_error', `${api.name} answered ${res.status}.`);
  }
  try {
    return await res.json();
  } catch {
    throw shipError('provider_error', `${api.name} sent an unreadable answer.`);
  }
}

const githubHeaders = (token) => ({
  Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
  Authorization: `Bearer ${token}`, 'User-Agent': 'llm-ide-desktop',
});
const gitlabHeaders = (token) => ({ 'PRIVATE-TOKEN': token, 'User-Agent': 'llm-ide-desktop' });

/** The open PR (GitHub) / MR (GitLab) whose source branch is `branch`, as its web URL, or null. */
export async function findOpenRequest(provider, repo, branch, token) {
  if (!validShipRepo(provider, repo)) throw shipError('provider_error', 'Invalid repository.');
  let url;
  let headers;
  if (provider === 'github') {
    const owner = repo.split('/')[0];
    url = `${API.github.base}/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`;
    headers = githubHeaders(token);
  } else {
    url = `${API.gitlab.base}/projects/${encodeURIComponent(repo)}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}`;
    headers = gitlabHeaders(token);
  }
  const list = await providerJson(provider, url, { method: 'GET', headers });
  const key = provider === 'github' ? 'html_url' : 'web_url';
  const hit = Array.isArray(list) ? list.find((item) => isProviderWebUrl(provider, item?.[key])) : null;
  return hit ? hit[key] : null;
}

/**
 * The head commit of `mrUrl` when the PROVIDER says that MR is merged, was opened from `branch` of this same
 * repository, and `mrUrl` belongs to `repo`; else null. Never throws: any doubt is "not confirmed". The webview only
 * names the URL; the core asks the provider itself.
 */
export async function mergedHeadOf(provider, repo, branch, mrUrl, token) {
  try {
    if (typeof mrUrl !== 'string' || !validShipRepo(provider, repo)) return null;
    const hex = (v) => (typeof v === 'string' && /^[0-9a-f]{40,64}$/.test(v) ? v : null);
    if (provider === 'github') {
      const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,9})$/.exec(mrUrl);
      if (!m || m[1].toLowerCase() !== repo.toLowerCase()) return null;
      const pr = await providerJson('github', `${API.github.base}/repos/${repo}/pulls/${m[2]}`, { method: 'GET', headers: githubHeaders(token) });
      const sameRepo = String(pr?.head?.repo?.full_name ?? '').toLowerCase() === repo.toLowerCase();
      return pr?.merged === true && pr?.head?.ref === branch && sameRepo ? hex(pr.head.sha) : null;
    }
    const m = /^https:\/\/gitlab\.com\/(.+)\/-\/merge_requests\/(\d{1,9})$/.exec(mrUrl);
    if (!m || m[1].toLowerCase() !== repo.toLowerCase()) return null;
    const mr = await providerJson('gitlab', `${API.gitlab.base}/projects/${encodeURIComponent(repo)}/merge_requests/${m[2]}`, { method: 'GET', headers: gitlabHeaders(token) });
    const sameProject = mr?.source_project_id !== undefined && mr.source_project_id === mr.target_project_id;
    return mr?.state === 'merged' && mr?.source_branch === branch && sameProject ? hex(mr.sha) : null;
  } catch {
    return null;
  }
}

const FETCH_TIMEOUT_MS = 60_000;

/**
 * Fetches `origin/<base>` into the worktree's repository with the user's own git credentials (the desktop host's git
 * has none, by design), so a loop restarted after its MR merged is cut from the real base. Returns the fetched commit.
 * Throws `{ code: 'fetch_failed' }`.
 */
export async function fetchBase(worktree, base) {
  const pin = await readOriginPin(worktree, runGit);
  const r = await runGit(worktree, ['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], { timeoutMs: FETCH_TIMEOUT_MS, config: [...SAFE_GIT_CONFIG, ...pin] });
  if (r.code !== 0) throw shipError('fetch_failed', 'The base branch could not be fetched.');
  const sha = (await runGit(worktree, ['rev-parse', '--verify', `refs/remotes/origin/${base}`])).stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw shipError('fetch_failed', 'The base branch could not be read after the fetch.');
  return sha;
}

/** The checked sync-base body, or `{ error }`. Pure. */
export function parseSyncBody(raw) {
  const b = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (typeof b.worktree !== 'string' || !b.worktree) return { error: 'worktree is required' };
  if (typeof b.branch !== 'string' || !FACTORY_BRANCH_RE.test(b.branch)) return { error: 'branch must be factory/<run id> or loop/<loop>' };
  if (b.provider !== 'github' && b.provider !== 'gitlab') return { error: 'provider must be github or gitlab' };
  if (!validShipRepo(b.provider, b.repo)) return { error: 'repo must be owner/name (GitHub) or a GitLab project path' };
  if (typeof b.base !== 'string' || !b.base || b.base.length > SHIP_LIMITS.base) return { error: 'base is required' };
  return { worktree: b.worktree, branch: b.branch, provider: b.provider, repo: b.repo, base: b.base };
}

/** Open a DRAFT merge request on gitlab.com. */
export async function createDraftMr({ glProject, glToken, title, source, target, body }) {
  if (!validShipRepo('gitlab', glProject)) throw shipError('provider_error', 'Invalid GitLab project path.');
  // `draft: true` plus the "Draft: " title prefix GitLab has always honoured.
  const draftTitle = /^draft:/i.test(title) ? title : `Draft: ${title}`;
  const data = await providerJson('gitlab', `${API.gitlab.base}/projects/${encodeURIComponent(glProject)}/merge_requests`, {
    method: 'POST',
    headers: { ...gitlabHeaders(glToken), 'Content-Type': 'application/json' },
    body: JSON.stringify({ source_branch: source, target_branch: target, title: draftTitle, description: body, draft: true }),
  });
  return { url: data?.web_url, iid: data?.iid };
}

/** `{ provider, repo, id }` of a github.com PR or gitlab.com MR web URL, or null. */
export function requestRef(url) {
  const gh = parseGithubUrl(url);
  if (gh && gh.kind === 'pr') return { provider: 'github', repo: `${gh.owner}/${gh.repo}`, id: gh.number };
  const gl = parseGitlabMrUrl(url);
  return gl ? { provider: 'gitlab', repo: gl.project, id: gl.iid } : null;
}

/**
 * Closes, then comments on, an open PR/MR that a newer one replaces (the Factory re-ran its work on the current base
 * because the old one conflicted). Nothing closes without its successor: both must be open requests of the same
 * repository (the replacement may also have merged already) whose source branches are Loop branches (factory/<run id> or loop/<slug>) of that repository, not a fork, read from the provider just now,
 * so a URL from a tampered project file cannot close someone else's request. The close goes first and the comment is
 * best effort, so a retry after a failed close never piles up comments. The comment names the replacement by a URL
 * rebuilt from its parsed parts, never the caller's text. Throws `{ code: 'invalid_request' }` for URLs that are not two
 * different requests of one repository, and `{ code: 'provider_error' }` when a read or the close fails.
 * @returns {Promise<{ closed: boolean, reason?: 'not_open' | 'replacement_not_open' | 'not_a_loop_branch' }>}
 */
export async function closeSuperseded({ url, supersededBy, token }) {
  const old = requestRef(url);
  const next = requestRef(supersededBy);
  if (!old || !next || old.provider !== next.provider || old.repo.toLowerCase() !== next.repo.toLowerCase() || old.id === next.id) {
    throw shipError('invalid_request', 'Both URLs must be different pull or merge requests of the same repository.');
  }
  const gh = old.provider === 'github';
  const headers = gh ? githubHeaders(token) : gitlabHeaders(token);
  const at = (ref) => (gh ? `${API.github.base}/repos/${ref.repo}/pulls/${ref.id}` : `${API.gitlab.base}/projects/${encodeURIComponent(ref.repo)}/merge_requests/${ref.id}`);
  const read = async (ref) => {
    const d = await providerJson(old.provider, at(ref), { method: 'GET', headers });
    const merged = gh ? d?.merged === true : d?.state === 'merged';
    const open = gh ? d?.state === 'open' && !merged : d?.state === 'opened';
    const branch = gh ? d?.head?.ref : d?.source_branch;
    // The branch must live in the repository itself: a fork's PR can name its branch factory/<anything>.
    const sameRepo = gh
      ? typeof d?.head?.repo?.full_name === 'string' && d.head.repo.full_name.toLowerCase() === String(d?.base?.repo?.full_name ?? '').toLowerCase()
      : Number.isSafeInteger(d?.source_project_id) && d.source_project_id === d?.target_project_id;
    return { open, merged, loopBranch: sameRepo && typeof branch === 'string' && FACTORY_BRANCH_RE.test(branch) };
  };
  const [oldNow, nextNow] = await Promise.all([read(old), read(next)]);
  if (!oldNow.open) return { closed: false, reason: 'not_open' };
  // A replacement that already merged still supersedes the old one; one closed without merging does not.
  if (!nextNow.open && !nextNow.merged) return { closed: false, reason: 'replacement_not_open' };
  if (!oldNow.loopBranch || !nextNow.loopBranch) return { closed: false, reason: 'not_a_loop_branch' };
  const json = { ...headers, 'Content-Type': 'application/json' };
  const nextUrl = gh ? `https://github.com/${next.repo}/pull/${next.id}` : `https://gitlab.com/${next.repo}/-/merge_requests/${next.id}`;
  const note = `Superseded by ${nextUrl}: this one had a merge conflict with its target branch, so the Factory redid the work on the current base.`;
  if (gh) {
    await providerJson('github', at(old), { method: 'PATCH', headers: json, body: JSON.stringify({ state: 'closed' }) });
    await providerJson('github', `${API.github.base}/repos/${old.repo}/issues/${old.id}/comments`, { method: 'POST', headers: json, body: JSON.stringify({ body: note }) }).catch(() => undefined);
  } else {
    await providerJson('gitlab', at(old), { method: 'PUT', headers: json, body: JSON.stringify({ state_event: 'close' }) });
    await providerJson('gitlab', `${at(old)}/notes`, { method: 'POST', headers: json, body: JSON.stringify({ body: note }) }).catch(() => undefined);
  }
  return { closed: true };
}

/** The branch a worktree is on, or '' when git cannot say. */
export async function currentBranch(worktree) {
  const r = await runGit(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() : '';
}

/** The MR body line for a baseline lint auto-fix commit in the run's branch, or '' when the branch has none. */
export async function lintStyleNote(worktree, branch) {
  const log = await runGit(worktree, ['log', '--format=%s', `${await baseCommitOf(worktree, branch)}..HEAD`]);
  const subject = log.code === 0 ? log.stdout.split('\n').find((s) => LINT_COMMIT_SUBJECT_RE.test(s)) : undefined;
  return subject ? `Lint: the Factory auto-fixed lint before its first change, in the separate commit \`${subject}\`.` : '';
}

/** The only subject a lint-fix commit may carry (the baseline writes `style: auto-fix lint (<tool>)`). */
export const LINT_COMMIT_SUBJECT_RE = /^style: auto-fix lint \([A-Za-z0-9 _./+-]{1,40}\)$/;

/**
 * The protected-path globs the lint fix may never commit: the same set the page reverts (DEFAULT_PROTECTED_GLOBS and
 * CI_HOOK_PROTECTED_GLOBS in ui/screens/loop/native/protected.ts). Pinned against that file by
 * tests/factory-lint-commit.test.mjs, so the two lists cannot drift apart. `.factory/` is the run's own reports.
 */
export const LINT_PROTECTED_GLOBS = Object.freeze([
  '**/Tests/**', '**/tests/**', '**/test/**', '**/__tests__/**',
  '**/*Tests.swift', '**/*Test.swift', '**/*.test.mjs', '**/*.test.ts', '**/*.test.js', '**/*.test.tsx',
  '**/*_test.go', '**/test_*.py', '**/*_test.py', '**/*.spec.ts', '**/*.spec.js',
  'Makefile', '**/Makefile', '**/Package.swift', '**/package.json', 'pytest.ini', '**/pytest.ini',
  '**/pyproject.toml', '**/setup.cfg', '.githooks/**', '**/.githooks/**',
  '**/jest.config.*', '**/vitest.config.*', '**/playwright.config.*', '**/conftest.py',
  '.github/workflows/**', '**/.github/workflows/**', '.gitlab-ci.yml', '**/.gitlab-ci.yml',
  '.husky/**', '**/.husky/**', '.circleci/**', '**/.circleci/**', 'lefthook.yml', '**/lefthook.yml',
  '.pre-commit-config.yaml', '**/.pre-commit-config.yaml',
  '**/system/faults.csv', '**/system/faults/**', '**/system/loop-runs/**', '**/system/loop/**', '**/system/loop.json',
  '**/system/self-improvement/**',
  '**/.factory/**',
]);

/**
 * The test-file families among the protected globs (TEST_NAME_GLOBS and TEST_FILE_GLOBS in protected.ts). The lint
 * FIXER may write these in its style commit (see lintFixerBlocked); the AI agent may not. Pinned by the parity test.
 */
export const LINT_TEST_GLOBS = Object.freeze([
  '**/Tests/**', '**/tests/**', '**/test/**', '**/__tests__/**',
  '**/*Tests.swift', '**/*Test.swift', '**/*.test.mjs', '**/*.test.ts', '**/*.test.js', '**/*.test.tsx',
  '**/*_test.go', '**/test_*.py', '**/*_test.py', '**/*.spec.ts', '**/*.spec.js',
]);

/** A glob as a regular expression, with the same `*`, `**` and `?` meaning as protected.ts (`globRe`). */
function lintGlobRe(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { i++; if (glob[i + 1] === '/') { out += '(?:.*/)?'; i++; } else out += '.*'; }
      else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

const lintMatches = (globs, path) => globs.some((glob) => lintGlobRe(glob).test(path) || lintGlobRe(glob.toLowerCase()).test(path.toLowerCase()));

/** True when a repository path is protected at all (case-insensitive, like the page's guard). */
export function isLintProtectedPath(path) {
  return lintMatches(LINT_PROTECTED_GLOBS, path);
}

/**
 * True when a lint fix may NOT write `path`. A protected test file is allowed (the owner's decision, mirrored from
 * isLintFixerTestFile in protected.ts): a fixed formatter cannot weaken a test's assertions the way an agent could, and
 * the change is its own commit. Everything else protected (build and test config, CI and hooks, Loop records, .factory)
 * is blocked, so the fixer's commit can never carry it.
 */
export function lintFixerBlocked(path) {
  // conftest.py in a test folder is test code; one elsewhere is in no test family, so it stays blocked (as in protected.ts).
  const nonTest = LINT_PROTECTED_GLOBS.filter((glob) => !LINT_TEST_GLOBS.includes(glob) && glob !== '**/conftest.py');
  if (!isLintProtectedPath(path)) return false;
  return !(lintMatches(LINT_TEST_GLOBS, path) && !lintMatches(nonTest, path));
}

/** A repository-relative path the lint fix may name: no absolute path, no `..`, no NUL, a sane length. */
function safeRelPath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 1024 && !path.includes('\0') && !path.startsWith('/')
    && !path.split('/').includes('..');
}

/** The checked lint-commit body, or `{ error }`. Pure: the route can make only that one kind of commit, of named files. */
export function parseLintCommitBody(raw) {
  const b = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (typeof b.worktree !== 'string' || !b.worktree) return { error: 'worktree is required' };
  if (typeof b.message !== 'string' || !LINT_COMMIT_SUBJECT_RE.test(b.message)) return { error: 'message must be a "style: auto-fix lint (<tool>)" subject' };
  if (!Array.isArray(b.paths) || b.paths.length > 500 || !b.paths.every(safeRelPath)) return { error: 'paths must be the repository-relative files the fix changed' };
  if (b.paths.some(lintFixerBlocked)) return { error: 'a protected path cannot be part of a lint fix' };
  return { worktree: b.worktree, message: b.message, paths: [...new Set(b.paths)] };
}

/**
 * Commits the lint fix as its own commit in the run's branch, containing ONLY the named paths (the files the fixer
 * changed; a file that was already dirty before the fixer is never named). A protected path is refused here too,
 * whatever the caller says. Nothing is pushed: Ship pushes the branch later as usual.
 */
export async function commitLintFix(worktree, subject, paths) {
  const names = [...new Set(paths)];
  if (names.some((p) => !safeRelPath(p) || lintFixerBlocked(p))) throw shipError('protected_path', 'A protected path cannot be part of a lint fix.');
  if (names.length === 0) return { committed: false, files: 0 };
  const added = await runGit(worktree, ['--literal-pathspecs', 'add', '-A', '--', ...names], { config: PATCH_SAFE_GIT_CONFIG });
  if (added.code !== 0) { await runGit(worktree, ['reset', '-q', '--', ...names]); throw shipError('commit_failed', 'The lint fix could not be staged.'); }
  // -z: a name with a newline or quote comes back verbatim, never quoted by git.
  const listed = await runGit(worktree, ['diff', '--cached', '--name-only', '-z']);
  const staged = listed.stdout.split('\0').filter((p) => p !== '');
  if (listed.code !== 0 || staged.length === 0) { await runGit(worktree, ['reset', '-q', '--', ...names]); return { committed: false, files: 0 }; }
  const signing = await runGit(worktree, ['config', '--bool', '--get', 'commit.gpgsign']);
  const signArgs = signing.stdout.trim() === 'true' ? [] : ['-c', 'commit.gpgsign=false'];
  const commit = await runGit(worktree, [...signArgs, '--literal-pathspecs', 'commit', '-q', '--no-verify', '-m', subject, '--', ...staged]);
  if (commit.code !== 0) { await runGit(worktree, ['reset', '-q', '--', ...staged]); throw shipError('commit_failed', 'git commit failed.'); }
  return { committed: true, files: staged.length };
}
