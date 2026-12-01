/**
 * The project's linked code clones (`code/<name>`) and the GitHub or GitLab repository each one points at.
 *
 * Why: a new project is a git repo at its root with no remote, and the real clone sits under `code/`. The chat agent
 * runs in the project root, so without this it cannot tell which repository `gh`/`glab` should use.
 *
 * Safety: a symlink counts only when it resolves inside the project, `.git` must be a real directory of that clone,
 * and git is pointed at that `.git` explicitly (no upward discovery into the project root's repository). Only the
 * `owner/repo` slug leaves this module: userinfo, tokens, ports and the raw URL are never returned.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_LINKED = 5;
// NOTE: caps the git calls per refresh, so a code/ folder full of non-GitHub or non-GitLab clones cannot spawn git without bound.
const MAX_CANDIDATES = 20;
const GIT_TIMEOUT_MS = 1500;
const CACHE_MAX = 200;
const HOST_PROVIDERS = new Map([['github.com', 'GitHub'], ['gitlab.com', 'GitLab']]);
const GITLAB_MAX_SEGMENTS = 20;
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const UNSAFE_RE = /[\s\u0000-\u001f\u007f]/;
const HTTPS_OR_SSH_RE = /^(?:https|ssh):\/\/(?:[^@/]+@)?([^/:?#]+)(?::\d+)?\/([^?#]*)$/i;
const SCP_RE = /^(?:[^@/:]+@)?([^/:?#]+):([^?#:]*)$/;

const cache = new Map();

/**
 * Reduces a git remote URL to its provider and `owner/repo` slug, for github.com and gitlab.com only.
 *
 * Pre: `url` is the raw `remote.origin.url` value (it may carry userinfo; the result never does).
 * Post: `{ provider: 'GitHub' | 'GitLab', slug }` for an https, ssh or scp-style URL on those hosts with well-formed
 * path segments (GitHub: 2; GitLab: 2 to 20, for nested groups); otherwise `null`. Plain http, other hosts, whitespace,
 * control characters and `..` segments give `null`.
 *
 * @param {unknown} url Raw origin URL.
 * @returns {{ provider: string, slug: string } | null} Provider label and slug, or null.
 */
export function parseRemoteSlug(url) {
  if (typeof url !== 'string' || url.length > 500 || UNSAFE_RE.test(url)) return null;
  const parts = HTTPS_OR_SSH_RE.exec(url) ?? SCP_RE.exec(url);
  if (!parts) return null;
  const provider = HOST_PROVIDERS.get(parts[1].toLowerCase());
  if (!provider) return null;
  const segments = parts[2].replace(/\/+$/, '').replace(/\.git$/i, '').split('/');
  const maxSegments = provider === 'GitHub' ? 2 : GITLAB_MAX_SEGMENTS;
  if (segments.length < 2 || segments.length > maxSegments) return null;
  if (!segments.every((segment) => SEGMENT_RE.test(segment))) return null;
  return { provider, slug: segments.join('/') };
}

/** Git's environment without any `GIT_*` redirect (GIT_DIR, GIT_CONFIG_GLOBAL, ...), and never a credential prompt. */
function safeGitEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  return { ...env, GIT_TERMINAL_PROMPT: '0' };
}

/**
 * The raw `remote.origin.url` of one clone, read from its own `.git` directory. Any failure gives `''`.
 *
 * @param {string} clonePath Real path of the clone folder.
 * @returns {string} The origin URL, or an empty string.
 */
function defaultOriginUrl(clonePath) {
  try {
    return execFileSync('git', ['--git-dir', path.join(clonePath, '.git'), 'config', '--get', 'remote.origin.url'], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 16 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: safeGitEnv(),
    }).trim();
  } catch {
    return '';
  }
}

function realPathOrNull(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 'none';
  }
}

/**
 * The clone folders under `<root>/code`, sorted, each with a real `.git` directory. A symlink is kept only when it
 * resolves inside the project.
 *
 * @param {string} rootReal Real path of the project root.
 * @returns {{ name: string, dir: string, configFile: string }[]} Candidate clones.
 */
function codeCloneDirs(rootReal) {
  const codeDir = path.join(rootReal, 'code');
  try {
    if (!fs.lstatSync(codeDir).isDirectory()) return [];
  } catch {
    return [];
  }
  let names = [];
  try {
    names = fs.readdirSync(codeDir).sort();
  } catch {
    return [];
  }
  const clones = [];
  for (const name of names) {
    if (name.startsWith('.') || !SEGMENT_RE.test(name)) continue;
    const real = realPathOrNull(path.join(codeDir, name));
    if (!real || !(real.startsWith(`${rootReal}${path.sep}`))) continue;
    try {
      if (!fs.statSync(real).isDirectory() || !fs.lstatSync(path.join(real, '.git')).isDirectory()) continue;
    } catch {
      continue;
    }
    clones.push({ name, dir: real, configFile: path.join(real, '.git', 'config') });
    if (clones.length >= MAX_CANDIDATES) break;
  }
  return clones;
}

function linkedFrom(clones, originUrlOf) {
  const linked = [];
  for (const clone of clones) {
    const parsed = parseRemoteSlug(originUrlOf(clone.dir));
    if (parsed) linked.push({ path: `code/${clone.name}`, ...parsed });
    if (linked.length >= MAX_LINKED) break;
  }
  return linked;
}

/**
 * The linked clones of a project, uncached. Use `linkedClonesCached` on the per-turn path.
 *
 * @param {string} root Project root folder (absolute).
 * @param {{ originUrlOf?: (clonePath: string) => string }} [options] Origin reader; injectable for tests.
 * @returns {{ path: string, provider: string, slug: string }[]} At most 5 entries; empty when none qualify.
 */
export function listLinkedClones(root, { originUrlOf = defaultOriginUrl } = {}) {
  const rootReal = typeof root === 'string' && root ? realPathOrNull(root) : null;
  if (!rootReal) return [];
  return linkedFrom(codeCloneDirs(rootReal), originUrlOf);
}

/**
 * The same list as `listLinkedClones`, reused while nothing that decides it has changed: the `code/` folder's mtime
 * and each candidate clone's `.git/config` mtime. A turn therefore costs a few stat calls, not a git process per clone.
 *
 * @param {string} root Project root folder (absolute).
 * @param {{ originUrlOf?: (clonePath: string) => string }} [options] Origin reader; injectable for tests.
 * @returns {{ path: string, provider: string, slug: string }[]} As `listLinkedClones`.
 */
export function linkedClonesCached(root, { originUrlOf = defaultOriginUrl } = {}) {
  const rootReal = typeof root === 'string' && root ? realPathOrNull(root) : null;
  if (!rootReal) return [];
  const clones = codeCloneDirs(rootReal);
  const stamp = [mtimeOf(path.join(rootReal, 'code')), ...clones.map((c) => `${c.name}:${mtimeOf(c.configFile)}`)].join('|');
  const hit = cache.get(rootReal);
  if (hit && hit.stamp === stamp) return hit.value;
  const value = linkedFrom(clones, originUrlOf);
  cache.delete(rootReal);
  cache.set(rootReal, { stamp, value });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return value;
}

/** Test-only: forget every cached project. */
export function __resetLinkedClonesCacheForTest() {
  cache.clear();
}
