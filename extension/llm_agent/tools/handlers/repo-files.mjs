// Read-only repo file access for the global Code Assistant agent: `list-files`
// and `read-file`. Lets the agent find and read files in the project the user
// has open (the Explorer's workspace root) and in their indexed repos — the
// thing the chat could NOT do before (it only had KB + GitLab + web), which is
// why "find the README and review it" failed.
//
// SECURITY MODEL (read-only, scoped, traversal-proof):
//   - Readable roots = the DB repo allow-list (trusted; never client) ∪ the
//     open workspace root (client-supplied but validated: must be an existing
//     directory, not `..`-laden, and not a "too broad" root like / or $HOME).
//   - Every read/list resolves through realpath and must land INSIDE a root —
//     a `..` segment or a symlink pointing outside is rejected.
//   - A denylist drops secrets even inside an allowed root (.env, .ssh, *.pem,
//     id_rsa, …) so they can't be slurped into a prompt.
//   - Size/count caps bound the payload.
// Writes are NOT offered here — they keep going through the attach + confirm
// flow. This module never throws into the caller; failures return {error}.

import { openSync, readSync, closeSync, readdirSync, statSync, realpathSync } from 'node:fs';
import { join, isAbsolute, resolve, sep, basename } from 'node:path';
import { expandTilde } from '../../../graphkit/memory.mjs';
import { getDb } from '../../../kb/db.mjs';
import { filteredRepoAllowlist } from '../../../kb/projects.mjs';
import { isTooBroadRoot } from '../../../core/broad-root.mjs';

const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';
const MAX_READ_BYTES = 200_000;
const MAX_LIST_FILES = 400;

// Directories never walked / descended into.
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.build', 'DerivedData', 'dist', 'build',
  '.next', 'Pods', 'vendor', '.venv', '.svn', '.hg', '.idea', '.gradle',
]);
// Path SEGMENTS whose presence denies the whole path (secret stores).
const DENY_SEGMENTS = new Set(['.git', '.ssh', '.aws', '.gnupg', '.docker', '.kube', '.azure']);
// Multi-segment secret stores (CLI token files), matched on segment boundaries.
// `github cli` is gh's folder on Windows (%AppData%\GitHub CLI); paths are compared lower-cased.
const DENY_SUBPATHS = ['.config/gh', '.config/glab-cli', '.config/gcloud', 'gh/hosts.yml', 'glab-cli/config.yml', 'github cli']
  .map((p) => sep + p.split('/').join(sep) + sep);
// NOTE: package-registry and git tokens live in these files in plain text; the Loop and chat must never read them.
const DENY_BASENAMES = new Set([
  '.npmrc', '.netrc', 'id_rsa', 'id_ed25519', 'id_dsa', '.pgpass', '.bash_history', '.zsh_history',
  '.git-credentials', '.pypirc', 'credentials.json', 'credentials.toml',
  'terraform.tfstate', 'terraform.tfstate.backup',
]);
const DENY_EXT = new Set(['.pem', '.key', '.p12', '.pfx', '.keystore', '.p8']);

function canon(p) { try { return realpathSync.native(p); } catch { return null; } }
function cmp(p) { return CASE_INSENSITIVE ? p.toLowerCase() : p; }

// True if `child` is the same as, or nested inside, `root` (both canonical).
function isWithin(child, root) {
  const c = cmp(child);
  const r = cmp(root);
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

// Case-insensitive on purpose: macOS and Windows open `~/.AWS/ID_RSA` as the
// same file as `~/.aws/id_rsa`, and on Linux a file that merely LOOKS like a
// secret store is a harmless refusal.
export function isDeniedPath(absPath) {
  const lower = absPath.toLowerCase();
  if (lower.split(sep).some((s) => DENY_SEGMENTS.has(s))) return true;
  if (DENY_SUBPATHS.some((sp) => (lower + sep).includes(sp))) return true;
  const base = basename(lower);
  if (DENY_BASENAMES.has(base)) return true;
  if (base === '.env' || base.startsWith('.env.')) return true; // .env, .env.local, …
  const dot = base.lastIndexOf('.');
  if (dot >= 0 && DENY_EXT.has(base.slice(dot))) return true;
  return false;
}

// Refuse roots so broad that "read within" would mean "read most of the disk".
// Exported: the v2 engine applies the same bar to the SDK's cwd (which the
// SDK grants read access to) — one breadth rule, never two.
export { isTooBroadRoot };

// Canonical, real, deduped roots the agent may read within.
export function buildReadableRoots({ userId, workspaceRoot } = {}) {
  const out = [];
  const seen = new Set();
  const add = (p, { allowBroad = false } = {}) => {
    if (!p) return;
    const real = canon(p);
    if (!real) return;
    try { if (!statSync(real).isDirectory()) return; } catch { return; }
    if (!allowBroad && isTooBroadRoot(real)) return;
    const key = cmp(real);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(real);
  };
  // DB allow-list (indexed repos) — trusted source, read from the DB, never the
  // client. allowBroad: these were deliberately registered, so honor them as-is.
  // R-034 #2: on a hub the list is first scoped to the caller's project grants, so
  // another project's folder can never be added as a broad read root.
  try {
    if (userId) for (const p of filteredRepoAllowlist(getDb(), userId)) add(resolve(expandTilde(p)), { allowBroad: true });
  } catch { /* DB hiccup — still allow the validated workspace root below */ }
  // Open workspace folder — client-supplied. The user explicitly opened it, but
  // it's not DB-trusted, so validate hard: absolute, no `..`, not too broad.
  if (typeof workspaceRoot === 'string' && workspaceRoot) {
    const exp = expandTilde(workspaceRoot);
    if (isAbsolute(exp) && !exp.split(/[/\\]/).includes('..')) add(resolve(exp));
  }
  return out;
}

// Resolve a requested path to a real, allowed, non-denied absolute path of the
// given kind ('file' | 'dir'), or null. Absolute requests must fall inside a
// root; relative requests are tried against each root in turn.
function resolveWithin(requested, roots, kind) {
  if (typeof requested !== 'string' || !requested || !roots?.length) return null;
  const exp = expandTilde(requested);
  if (exp.split(/[/\\]/).includes('..')) return null; // fail fast on traversal
  const candidates = isAbsolute(exp) ? [exp] : roots.map((r) => join(r, exp));
  for (const cand of candidates) {
    const real = canon(cand);
    if (!real) continue;
    if (isDeniedPath(real)) continue;
    let ok = false;
    try { ok = kind === 'dir' ? statSync(real).isDirectory() : statSync(real).isFile(); } catch { ok = false; }
    if (!ok) continue;
    if (roots.some((r) => isWithin(real, r))) return real;
  }
  return null;
}

// The DB-trusted subset of the readable roots: indexed repos the user
// deliberately registered, canonical. The open workspace is NOT here — it is
// client-supplied and merely opened, which grants reads but not the right to
// execute the repo's own scripts unprompted (run-bash's test-runner tier).
export function buildTrustedRoots(userId) {
  const out = [];
  if (!userId) return out;
  let paths;
  // R-034 #2: the same hub project scoping as the read roots (writes/Bash trust follow it).
  try { paths = filteredRepoAllowlist(getDb(), userId); } catch { return out; }
  for (const p of paths) {
    const real = canon(resolve(expandTilde(p)));
    if (!real) continue;
    try { if (!statSync(real).isDirectory()) continue; } catch { continue; }
    // Defence for rows stored before registration refused broad roots.
    if (isTooBroadRoot(real)) continue;
    out.push(real);
  }
  return out;
}

// True when `p` (symlinks resolved here; a path that does not exist is never
// inside anything) is at or below one of `roots` (already canonical).
export function isWithinRoots(p, roots) {
  if (!Array.isArray(roots) || roots.length === 0) return false;
  const real = canon(p);
  if (!real) return false;
  return roots.some((r) => isWithin(real, r));
}

export function resolveReadablePath(requested, roots) { return resolveWithin(requested, roots, 'file'); }

// Handler: list files under the readable roots (optionally scoped to a subdir,
// optionally filtered by a substring). Returns repo-relative paths.
export function handleListFiles(args, { roots } = {}) {
  if (!roots?.length) {
    return { error: 'No readable workspace — open a project folder or index a repo first.', files: [] };
  }
  let scanRoots = roots;
  if (typeof args?.subdir === 'string' && args.subdir.trim()) {
    const dir = resolveWithin(args.subdir, roots, 'dir');
    if (!dir) return { error: `Subdirectory not allowed or not found: ${args.subdir}`, files: [] };
    scanRoots = [dir];
  }
  const q = typeof args?.query === 'string' ? args.query.toLowerCase() : '';
  const files = [];
  let truncated = false;
  outer: for (const root of scanRoots) {
    const rootReal = canon(root);
    if (!rootReal) continue;
    const stack = [rootReal];
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name) && !DENY_SEGMENTS.has(e.name)) stack.push(full);
          continue;
        }
        if (!e.isFile() || isDeniedPath(full)) continue;
        const rel = full.slice(rootReal.length + 1);
        if (q && !rel.toLowerCase().includes(q)) continue;
        files.push(rel);
        if (files.length >= MAX_LIST_FILES) { truncated = true; break outer; }
      }
    }
  }
  files.sort();
  return { files, truncated };
}

// Handler: read one file's text content from within the readable roots.
export function handleReadFile(args, { roots } = {}) {
  if (!args?.path) return { error: 'Missing path argument' };
  const real = resolveReadablePath(args.path, roots);
  if (!real) {
    return { error: `Not allowed or not found: ${args.path}. Readable scope is the open workspace and your indexed repos (no secrets, no traversal).` };
  }
  let buf; let size;
  try {
    size = statSync(real).size;
    // Read at most one byte past the cap: enough to know it was truncated, without buffering a huge file.
    const fd = openSync(real, 'r');
    try {
      buf = Buffer.alloc(Math.min(size, MAX_READ_BYTES + 1));
      buf = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0));
    } finally { closeSync(fd); }
  } catch (e) { return { error: `Couldn't read ${args.path}: ${e.message}` }; }
  // Binary guard: ≥1% NUL in the first 4K.
  const probe = buf.subarray(0, 4096);
  let nul = 0;
  for (const b of probe) if (b === 0) nul++;
  if (probe.length && nul * 100 >= probe.length) return { error: `${args.path} looks binary — not returned.` };
  let content = buf.toString('utf8');
  let truncated = false;
  if (size > MAX_READ_BYTES) { content = buf.subarray(0, MAX_READ_BYTES).toString('utf8'); truncated = true; }
  return { path: args.path, content, truncated, bytes: size };
}
