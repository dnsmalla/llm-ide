// Renders the `## Repositories` section: the project's linked code clones
// (`code/<name>`) and their GitHub/GitLab slugs. The chat agent runs in the
// project root, which may be a git repo with no remote, so this tells it
// where gh/glab commands belong. Returns '' when no clone qualifies.

import os from 'node:os';
import path from 'node:path';
import { linkedClonesCached } from '../../../core/code-clones.mjs';

const HINT = 'For GitHub/GitLab commands (gh, glab, git fetch/push) run them in that folder '
  + '(or pass the repo, e.g. `glab issue list -R <group/project>`); the project folder itself has no remote.';

function projectRootOf(workspaceRoot) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot) return null;
  const expanded = workspaceRoot === '~' || workspaceRoot.startsWith('~/')
    ? path.join(os.homedir(), workspaceRoot.slice(1))
    : workspaceRoot;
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
