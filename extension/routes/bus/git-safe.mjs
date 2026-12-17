// `git` run inside a registered project for a bus task. The repository's own config and attributes are NOT trusted:
// a cloned repo can set `core.fsmonitor`, a textconv driver, `diff.external` or `core.hooksPath` and have `git status`,
// `git diff` or `git show` execute a program the moment we look at it. So every call here
//   - overrides those settings on the command line (a `-c` beats the repo config),
//   - blanks every filter driver the repository config defines (clean, smudge, process),
//   - passes --no-ext-diff and --no-textconv wherever a diff is produced,
//   - ignores the user's and the system's git config (GIT_CONFIG_GLOBAL/SYSTEM=/dev/null, GIT_CONFIG_NOSYSTEM=1),
//   - never prompts, never takes optional locks, never pages,
//   - runs in the directory the caller already resolved with realpath and checked (callers pass that, never the raw path).
// Still read-only by construction: only ls-files, diff --check, show and status are used.
import { execFile } from 'node:child_process';
import { minimalCliEnv } from '../../providers/providers.mjs';

export const GIT_HARDENING_ARGS = Object.freeze([
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'protocol.allow=never',
  '-c', 'diff.external=',
  '-c', 'core.pager=cat',
  '--no-optional-locks',
]);

export const gitEnv = () => minimalCliEnv({
  GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_EXTERNAL_DIFF: '',
});

// A driver name becomes part of a `-c` key: a character that could split or redirect that key is refused.
const FILTER_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

/** Pure: the `-c` argv that blanks every filter driver named in NUL-separated config keys; throws GIT_UNSAFE_CONFIG on a bad name. */
export function filterOverridesFor(configKeys) {
  const names = new Set();
  for (const key of String(configKeys || '').split('\0')) {
    const m = /^filter\.(.+)\.[A-Za-z]+$/.exec(key.trim());
    if (m) names.add(m[1]);
  }
  const out = [];
  for (const name of names) {
    if (!FILTER_NAME_RE.test(name)) throw Object.assign(new Error('the repository config defines a filter driver with an unsafe name'), { code: 'GIT_UNSAFE_CONFIG' });
    out.push('-c', `filter.${name}.clean=`, '-c', `filter.${name}.smudge=`, '-c', `filter.${name}.process=`, '-c', `filter.${name}.required=false`);
  }
  return out;
}

/** The repository's filter config key names, NUL-separated; empty when none or not a repository. */
function readFilterKeys(cwd) {
  return new Promise((resolve, reject) => {
    execFile('git', [...GIT_HARDENING_ARGS, 'config', '--name-only', '-z', '--get-regexp', '^filter\\.'],
      { cwd, env: gitEnv(), timeout: 5000, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (err, stdout) => {
        // Only these mean "nothing to blank": exit 1 (no filter keys), exit 128 (not a repository) and a missing folder or git.
        // Anything else (a timeout, output past maxBuffer) fails closed: an unread config could still name a filter that would run.
        const harmless = !err || err.code === 1 || err.code === 128 || err.code === 'ENOENT';
        if (!harmless) reject(Object.assign(new Error('the repository config could not be read'), { code: 'GIT_CONFIG_UNREADABLE' }));
        else resolve(err ? '' : String(stdout || ''));
      });
  });
}

/** argv for `git <args>` with the hardening prefix and the filter overrides; diff-producing subcommands also get --no-ext-diff --no-textconv. */
function gitArgv(args, overrides = []) {
  const [sub, ...rest] = args;
  const diffy = sub === 'show' || sub === 'diff' || sub === 'log';
  return [...GIT_HARDENING_ARGS, ...overrides, sub, ...(diffy ? ['--no-ext-diff', '--no-textconv'] : []), ...rest];
}

/** `spawn` is the runner's grouped spawn. Returns `{ code, stdout }`; throws whatever spawn throws, or when the repo config is unsafe. */
export async function runGit(spawn, cwd, args) {
  // An attribute could otherwise make git run a program from the repository's own config, so drivers are blanked first.
  const overrides = filterOverridesFor(await readFilterKeys(cwd));
  return spawn('git', gitArgv(args, overrides), { cwd, env: gitEnv() });
}
