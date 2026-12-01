/**
 * The project's linked code clones (`code/<name>`) and the GitHub or GitLab repository each one points at.
 *
 * Why: a new project is a git repo at its root with no remote, and the real clone sits under `code/`. The chat agent
 * runs in the project root, so without this it cannot tell which repository `gh`/`glab` should use.
 *
 * Safety: a symlink counts only when it resolves inside the project, `.git` must be a real directory of that clone,
 * and `.git/config` must be a regular file. The origin is read from that file directly, with no git process, so a
 * request never waits on git. Only the `owner/repo` slug leaves this module: userinfo, tokens, ports and the raw URL
 * are never returned.
 */

import fs from 'node:fs';
import path from 'node:path';

const MAX_LINKED = 5;
// NOTE: caps the config reads per refresh, so a code/ folder with many clones cannot make a turn read without bound.
const MAX_CANDIDATES = 20;
// NOTE: a clone config is a few hundred bytes; a larger file is not a config this module should parse.
const MAX_CONFIG_BYTES = 64 * 1024;
const CACHE_MAX = 200;
const HOST_PROVIDERS = new Map([['github.com', 'GitHub'], ['gitlab.com', 'GitLab']]);
const GITLAB_MAX_SEGMENTS = 20;
// SEGMENT_RE on the clone name and on each slug segment is the prompt-injection defence: the names reach the system
// prompt, so no space, newline, heading marker or quote can get through. NOTE: graphkit/paths.mjs codeChildNames is a
// similar lister, but it sits in L3 and core cannot import it, so the two are kept in step by hand.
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

/**
 * Splits config text into logical lines: a trailing backslash joins the next line, as git does.
 *
 * @param {string} text Whole config file.
 * @returns {string[]} Logical lines, untrimmed.
 */
function logicalLines(text) {
  const out = [];
  let pending = '';
  for (const line of text.split(/\r?\n/)) {
    if (line.endsWith('\\')) {
      pending += line.slice(0, -1);
      continue;
    }
    out.push(pending + line);
    pending = '';
  }
  if (pending) out.push(pending);
  return out;
}

/**
 * The value of a git config entry: quotes group text, a backslash escapes, and an unquoted `#` or `;` starts a
 * comment. Surrounding whitespace is trimmed.
 *
 * @param {string} raw Text after the `=`.
 * @returns {string} The decoded value.
 */
function parseConfigValue(raw) {
  let out = '';
  let quoted = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      i += 1;
      out += { n: '\n', t: '\t', b: '\b' }[next] ?? next;
    } else if (ch === '"') {
      quoted = !quoted;
    } else if (!quoted && (ch === '#' || ch === ';')) {
      break;
    } else {
      out += ch;
    }
  }
  return out.trim();
}

/**
 * The `remote.origin.url` value from a clone's `.git/config` text, read by hand.
 *
 * Section and key names are case-insensitive, the subsection (`"origin"`) is case-sensitive, and the last `url` in
 * the origin section wins, as in git. Any `[include]` or `[includeIf]` section makes the whole file count as having
 * no origin: includes are not followed, since that would read files outside the clone.
 *
 * @param {string} text Contents of `.git/config`.
 * @returns {string} The origin URL, or an empty string when there is none.
 */
export function originUrlFromConfig(text) {
  if (typeof text !== 'string') return '';
  let inOrigin = false;
  let origin = '';
  for (const line of logicalLines(text)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] === '#' || trimmed[0] === ';') continue;
    const header = /^\[([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(trimmed);
    if (header) {
      const section = header[1].toLowerCase();
      if (section === 'include' || section === 'includeif') return '';
      const subsection = header[2] === undefined ? null : header[2].replace(/\\(.)/g, '$1');
      inOrigin = section === 'remote' && subsection === 'origin';
      continue;
    }
    const entry = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=(.*))?$/.exec(trimmed);
    if (inOrigin && entry && entry[1].toLowerCase() === 'url') origin = parseConfigValue(entry[2] ?? '');
  }
  return origin;
}

function realPathOrNull(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

/**
 * The raw origin URL of one clone, from its own `.git/config`. A symlink, a non-file, an oversized file or any read
 * error gives `''`.
 *
 * @param {string} clonePath Real path of the clone folder.
 * @returns {string} The origin URL, or an empty string.
 */
export function readOriginUrl(clonePath) {
  const configFile = path.join(clonePath, '.git', 'config');
  try {
    const stat = fs.lstatSync(configFile);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return '';
    return originUrlFromConfig(fs.readFileSync(configFile, 'utf8'));
  } catch {
    return '';
  }
}

function mtimeOf(file) {
  try {
    return fs.lstatSync(file).mtimeMs;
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
export function listLinkedClones(root, { originUrlOf = readOriginUrl } = {}) {
  const rootReal = typeof root === 'string' && root ? realPathOrNull(root) : null;
  if (!rootReal) return [];
  return linkedFrom(codeCloneDirs(rootReal), originUrlOf);
}

/**
 * The same list as `listLinkedClones`, reused while nothing that decides it has changed: the `code/` folder's mtime
 * and each candidate clone's `.git/config` mtime. A turn therefore costs a few stat calls and no config read.
 *
 * @param {string} root Project root folder (absolute).
 * @param {{ originUrlOf?: (clonePath: string) => string }} [options] Origin reader; injectable for tests.
 * @returns {{ path: string, provider: string, slug: string }[]} As `listLinkedClones`.
 */
export function linkedClonesCached(root, { originUrlOf = readOriginUrl } = {}) {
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
