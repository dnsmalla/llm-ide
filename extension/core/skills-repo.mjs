// Locates the central skills repo (dnsmalla/agent-kit) on disk. Pure path
// resolution — no DB, no network — so it lives in core: the skill library
// (llm_agent/skills), the LLM-sources registry (llm-sources/registry.mjs),
// and project skill installation (kb/install-project-skills.mjs) all need it,
// and none of them may import each other (it used to live in the skill
// library, which made registry.mjs ↔ skill-library.mjs a real import cycle).

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

// extension/core/ → up two = repo root (llm-ide/).
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

export function resolveCentralSkillsRepo() {
  return resolveCentralSkillsRepoFrom({ repoRoot: REPO_ROOT, home: homedir(), skillsRepo: process.env.SKILLS_REPO });
}

/**
 * The first kit folder of: $SKILLS_REPO, the source checkout's .skills submodule, ~/skills, ~/Desktop/skills, the
 * sync-skills cache, and last the copy a bundled core ships (stage-core 1c). The bundled copy is a plain folder (no
 * .git): it cannot be updated, so a live clone the user keeps must win over it; it is only the fallback that makes
 * a fresh machine or SSH server work at all.
 */
export function resolveCentralSkillsRepoFrom({ repoRoot, home, skillsRepo }) {
  const own = join(repoRoot, '.skills');
  const isCheckout = existsSync(join(own, '.git'));
  const candidates = [];
  if (skillsRepo) candidates.push(skillsRepo);
  if (isCheckout) candidates.push(own);
  candidates.push(join(home, 'skills'));
  candidates.push(join(home, 'Desktop', 'skills'));
  candidates.push(join(home, '.cache', 'dnsmalla-skills'));
  if (!isCheckout) candidates.push(own);
  for (const c of candidates) {
    try {
      if (existsSync(join(c, 'registry.yaml')) || existsSync(join(c, 'agent-tools'))) return c;
    } catch { /* skip */ }
  }
  return null;
}

/**
 * The kit a bundled core ships (<root>/.skills, a plain folder), or null in a source checkout or a build without it.
 * It backs up a user's clone that wins the resolution above but is too old to hold a skill the app needs.
 */
export function bundledSkillsRepo(repoRoot = REPO_ROOT) {
  const own = join(repoRoot, '.skills');
  return !existsSync(join(own, '.git')) && existsSync(join(own, 'registry.yaml')) ? own : null;
}
