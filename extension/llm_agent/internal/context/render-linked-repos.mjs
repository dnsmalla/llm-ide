// Renders the `## Repositories` section: the project's linked code clones
// (`code/<name>`) and their GitHub/GitLab slugs, so gh/glab commands can name
// the right repository. The chat agent runs in the project root. Returns ''
// when no clone qualifies.

import path from 'node:path';
import { expandHome } from '../../../core/home-path.mjs';
import { linkedClonesCached } from '../../../core/code-clones.mjs';

const HINT = 'For GitHub/GitLab commands (gh, glab, git fetch or push) run them in that folder, '
  + 'or pass the repository (e.g. `glab issue list -R <group/project>`).';

function projectRootOf(workspaceRoot) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot) return null;
  const expanded = expandHome(workspaceRoot);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : null;
}

export function renderLinkedRepos(agentContext) {
  const root = projectRootOf(agentContext?.workspaceRoot);
  if (!root) return '';
  const clones = linkedClonesCached(root);
  if (clones.length === 0) return '';
  const lines = ['## Repositories'];
  for (const clone of clones) lines.push(`- ${clone.path}: ${clone.provider}, ${clone.slug}`);
  lines.push(HINT);
  return lines.join('\n');
}
