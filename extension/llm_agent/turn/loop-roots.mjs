// SDK-free security checks for a Loop agent's roots (ADR 0026). The Claude
// engine and the provider adapter share these; importing this module must never
// load the Agent SDK.
import fs from 'node:fs';
import path from 'node:path';
import { samePath } from '../tools/handlers/find-code.mjs';
import { buildTrustedRoots, isTooBroadRoot, isWithinRoots } from '../tools/handlers/repo-files.mjs';

// Worktree parents the Mac's LoopWorktreeManager creates (sibling layout, and
// the split project layout's `<project>/system/loop-worktrees`).
const WORKTREE_SEGMENTS = new Set(['.llmide-loop-worktrees', 'loop-worktrees']);

/**
 * Validate a client-supplied Loop repo root against what the user may write.
 *
 * Accepted:
 *   1. an existing directory at or below a root on the user's repo
 *      allow-list (`user_repos`, DB-trusted — never the client), or
 *   2. a linked git worktree of such a root, living under a Loop worktree
 *      directory (`.llmide-loop-worktrees/` or `loop-worktrees/`): its `.git`
 *      FILE must point into `<allowed root>/.git/worktrees/<name>`, and that
 *      entry's own `gitdir` back-reference must point at this directory — the
 *      pairing git itself maintains, so a stray `.git` file cannot claim a
 *      repo it does not belong to.
 *
 * Refused: non-string, relative, `..`-laden, missing, not a directory, too
 * broad (/, $HOME, /Users…), or outside both of the above. Symlinks are
 * resolved first, so a link inside an allowed repo that points elsewhere is
 * judged by where it lands.
 *
 * @returns {{ ok: true, root: string } | { ok: false, reason: string }}
 */
export function validateLoopRepoRoot(userId, repoRoot, { trustedRoots = buildTrustedRoots } = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot) return { ok: false, reason: 'repoRoot is required' };
  if (!path.isAbsolute(repoRoot)) return { ok: false, reason: 'repoRoot must be an absolute path' };
  if (repoRoot.split(/[/\\]/).includes('..')) return { ok: false, reason: 'repoRoot must not contain ".."' };
  let real;
  try { real = fs.realpathSync.native(repoRoot); } catch { return { ok: false, reason: 'repoRoot does not exist' }; }
  try {
    if (!fs.statSync(real).isDirectory()) return { ok: false, reason: 'repoRoot is not a directory' };
  } catch { return { ok: false, reason: 'repoRoot does not exist' }; }
  if (isTooBroadRoot(real)) return { ok: false, reason: 'repoRoot is too broad' };

  let trusted = [];
  try { trusted = trustedRoots(userId) || []; } catch { trusted = []; }
  if (isWithinRoots(real, trusted)) return { ok: true, root: real };
  if (isLoopWorktreeOf(real, trusted)) return { ok: true, root: real };
  return { ok: false, reason: 'repoRoot is not in your repo allow-list' };
}

function isLoopWorktreeOf(real, trusted) {
  if (!trusted.length) return false;
  if (!real.split(path.sep).some((s) => WORKTREE_SEGMENTS.has(s))) return false;
  const dotGit = path.join(real, '.git');
  let gitFile;
  try {
    if (!fs.lstatSync(dotGit).isFile()) return false;
    gitFile = fs.readFileSync(dotGit, 'utf8');
  } catch { return false; }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(gitFile);
  if (!m) return false;
  const entry = path.isAbsolute(m[1]) ? m[1] : path.resolve(real, m[1]);
  // The entry must be `<trusted>/.git/worktrees/<name>` — exactly one level
  // under a trusted repo's worktrees directory.
  const worktreesDirs = trusted.map((t) => path.join(t, '.git', 'worktrees'));
  let entryReal;
  try { entryReal = fs.realpathSync.native(entry); } catch { return false; }
  const parentOk = worktreesDirs.some((dir) => {
    let dirReal;
    try { dirReal = fs.realpathSync.native(dir); } catch { return false; }
    return samePath(path.dirname(entryReal), dirReal);
  });
  if (!parentOk) return false;
  // Git's back-reference: <entry>/gitdir names this worktree's `.git` file.
  let back;
  try { back = fs.readFileSync(path.join(entryReal, 'gitdir'), 'utf8').trim(); } catch { return false; }
  if (!back) return false;
  const backAbs = path.isAbsolute(back) ? back : path.resolve(entryReal, back);
  let backReal;
  try { backReal = fs.realpathSync.native(backAbs); } catch { return false; }
  return samePath(backReal, fs.realpathSync.native(dotGit));
}

// A project's notes directory. In the split project layout it sits at
// `<project>/llm-doc` while the run's git root is `<project>/code/<repo>` (or
// a Loop worktree under `<project>/system/loop-worktrees/`), so a Plan/Docs
// skill stage confined to the git root alone could not read or write a plan.
export const MAX_LOOP_EXTRA_ROOTS = 4;
const EXTRA_ROOT_NAME = 'llm-doc';
const EXTRA_ROOT_MAX_DEPTH = 3;

/**
 * Validate the extra roots a Loop run may also read and edit. Each must be an
 * existing directory named `llm-doc` whose parent is an LLM-IDE project
 * (`system/project.json` exists) AND whose parent is `repoRoot` itself or an
 * ancestor of it at most 3 levels up. Symlinks are resolved first.
 * `repoRoot` must already be the validated (real) root.
 *
 * @returns {{ ok: true, roots: string[] } | { ok: false, reason: string }}
 */
export function validateLoopExtraRoots(extraRoots, repoRoot) {
  if (extraRoots == null) return { ok: true, roots: [] };
  if (!Array.isArray(extraRoots)) return { ok: false, reason: 'extraRoots must be an array of absolute paths' };
  if (extraRoots.length > MAX_LOOP_EXTRA_ROOTS) {
    return { ok: false, reason: `extraRoots may name at most ${MAX_LOOP_EXTRA_ROOTS} directories` };
  }
  const roots = [];
  for (const raw of extraRoots) {
    const label = String(raw);
    if (typeof raw !== 'string' || !path.isAbsolute(raw) || raw.split(/[/\\]/).includes('..')) {
      return { ok: false, reason: `extra root ${label} must be an absolute path without ".."` };
    }
    let real;
    try { real = fs.realpathSync.native(raw); } catch { return { ok: false, reason: `extra root ${label} does not exist` }; }
    try {
      if (!fs.statSync(real).isDirectory()) return { ok: false, reason: `extra root ${label} is not a directory` };
    } catch { return { ok: false, reason: `extra root ${label} does not exist` }; }
    if (path.basename(real) !== EXTRA_ROOT_NAME) {
      return { ok: false, reason: `extra root ${label} is not a project ${EXTRA_ROOT_NAME} directory` };
    }
    const project = path.dirname(real);
    if (!fs.existsSync(path.join(project, 'system', 'project.json'))) {
      return { ok: false, reason: `extra root ${label} is not inside an LLM-IDE project` };
    }
    const rel = path.relative(project, repoRoot);
    const depth = rel === '' ? 0 : rel.split(path.sep).length;
    if (rel.startsWith('..') || path.isAbsolute(rel) || depth > EXTRA_ROOT_MAX_DEPTH) {
      return { ok: false, reason: `extra root ${label} does not belong to the project of ${repoRoot}` };
    }
    if (!roots.includes(real)) roots.push(real);
  }
  return { ok: true, roots };
}
