// delete-file and move-file for the Factory's Implement step, shared by both Loop engines. Without them a task that
// removes or moves a file could never pass: the agent has no shell. They work on one file at a time, only in a Factory
// run's own worktree, and only on a file git holds (or this step wrote), so every removal can be undone and is in the diff.
// This module must never import the Agent SDK (see loop-tools.mjs).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const LOOP_DELETE_TOOL = 'mcp__llmide__delete-file';
export const LOOP_MOVE_TOOL = 'mcp__llmide__move-file';
export const FILE_OP_TOOLS = new Set([LOOP_DELETE_TOOL, LOOP_MOVE_TOOL]);

const IMPLEMENT_SKILL = 'skills/test-driven-development';
const RUN_WORKTREE = /[\\/]system[\\/]loop-worktrees[\\/][^\\/]+$/;
// CI, hook and environment files decide what runs outside this run: never removed or created here, as Ship refuses them too.
const CI_PATH = /(^|\/)(\.github|\.gitlab|\.husky|\.githooks|\.circleci)(\/|$)|(^|\/)(\.gitlab-ci\.yml|lefthook\.ya?ml|\.pre-commit-config\.ya?ml|azure-pipelines\.ya?ml|jenkinsfile|\.gitmodules|\.envrc)$/i;
// NFKC folds lookalikes (the Kelvin sign, the long s) that a case-insensitive disk takes for plain letters.
const isCiPath = (rel) => CI_PATH.test(rel.normalize('NFKC'));

/** True for the one kind of step that gets the tools: Implement (its skill, no reports) in a Factory run's worktree. */
export function fileOpsAllowed({ root, skills, readOnly, planOnly, writeScope, denyWrite }) {
  if (readOnly || planOnly || writeScope || denyWrite !== '.factory') return false;
  if (!Array.isArray(skills) || !skills.includes(IMPLEMENT_SKILL)) return false;
  try {
    const real = fs.realpathSync.native(root);
    // A linked worktree's .git is a file; the user's own checkout has a folder.
    return RUN_WORKTREE.test(real) && fs.lstatSync(path.join(real, '.git')).isFile();
  } catch { return false; }
}

/** `p` relative to the root, whether it is relative or absolute and spells the root as given or as its real path. */
function relOf(root, p) {
  const abs = path.resolve(root, p);
  const base = abs === root || abs.startsWith(root + path.sep) ? root : fs.realpathSync.native(root);
  return path.relative(base, abs).split(path.sep).join('/');
}

/**
 * Why a delete or move may not run, or null. `writeRefusal(path)` is the step's own rule for Write (inside the repo,
 * no secrets, no Loop files, not .factory/), so a path the agent may not write it may not remove either.
 */
export function fileOpRefusal(toolName, input, root, writeRefusal) {
  const move = toolName === LOOP_MOVE_TOOL;
  const paths = move ? [input?.from, input?.to] : [input?.file_path];
  for (const p of paths) {
    if (typeof p !== 'string' || !p.trim()) return `${toolName} needs ${move ? '"from" and "to"' : '"file_path"'}.`;
    const reason = writeRefusal(p);
    if (reason) return reason.replace(/^Write/, toolName);
    if (isCiPath(relOf(root, p))) return `${toolName} refused: ${p} is a CI or hook file.`;
  }
  return null;
}

/** Without GIT_*: an inherited GIT_DIR would ask another repository whether it holds the file. */
const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

/** True when git holds `rel` in HEAD, so a removal can be restored by `git checkout`. */
function inHead(real, rel) {
  try { execFileSync('git', ['cat-file', '-e', `HEAD:${rel}`], { cwd: real, stdio: 'ignore', timeout: 10_000, env: gitEnv() }); return true; }
  catch { return false; }
}

/** The file to remove: a plain file reached through no link, so what git holds and what is removed are the same. */
function removable(root, p, created) {
  const real = fs.realpathSync.native(root);
  const rel = relOf(root, p);
  const abs = path.join(real, rel);
  let stat;
  try { stat = fs.lstatSync(abs); } catch { throw new Error(`${p} does not exist`); }
  if (!stat.isFile()) throw new Error(`${p} is not a plain file; only single files can be deleted or moved`);
  // Also catches another spelling of the name on a case-insensitive disk: git would not know it.
  if (fs.realpathSync.native(abs) !== abs) throw new Error(`${p} is reached through a link or another spelling; use the file's own path`);
  if (!created.has(rel) && !inHead(real, rel)) throw new Error(`${p} is not in git, so it could not be restored; it was left in place`);
  return { abs, rel, real };
}

/**
 * Runs an allowed delete or move and updates the step's `changed` / `created` sets (repo-relative paths).
 * Returns the text for the model; throws an Error the model can act on.
 */
export function runFileOp(toolName, input, root, { changed, created }) {
  const move = toolName === LOOP_MOVE_TOOL;
  const from = removable(root, move ? input.from : input.file_path, created);
  let to = null;
  if (move) {
    to = { rel: relOf(root, input.to) };
    to.abs = path.join(from.real, to.rel);
    // A link or another spelling would land somewhere the rules above did not judge, such as .github behind a link.
    let parent = path.dirname(to.abs);
    while (!fs.existsSync(parent)) parent = path.dirname(parent);
    if (fs.realpathSync.native(parent) !== parent) throw new Error(`${input.to} goes through a link or another spelling of a folder; use the folder's own path`);
    let taken = true;
    try { fs.lstatSync(to.abs); } catch { taken = false; }
    if (taken) throw new Error(`${input.to} already exists; nothing was moved`);
    fs.mkdirSync(path.dirname(to.abs), { recursive: true });
    fs.renameSync(from.abs, to.abs); // keeps the content and the executable bit
  } else fs.unlinkSync(from.abs);
  // A file this step wrote and removed again leaves no change behind, unless git holds it (its removal is still a change).
  if (created.delete(from.rel) && !inHead(from.real, from.rel)) changed.delete(from.rel);
  else changed.add(from.rel);
  if (!to) return `Deleted ${from.rel}.`;
  changed.add(to.rel);
  created.add(to.rel);
  return `Moved ${from.rel} to ${to.rel}. Update the references to its old path.`;
}
