// Whether a project has a linked repository for the Auto Tasks gate. Pure: node tests import it, so it imports only types.
import type { RepoConfig } from "../settings/repo-config.ts";

/** The refusal in ssh mode: the clone must be in the server folder, because the task runs there, not on this Mac. */
export const NO_SSH_REPO_REASON = "No repository is cloned inside this server folder. Clone it into the server project first (see Clone a repository on the server), then link it.";

/**
 * The clone folder as a path inside the project: "" for the project root itself, the relative folder, or null when the
 * clone lies outside the project. Shared with the Factory's repo lookup, so both judge a clone the same way.
 */
export function clonePathInProject(clonePath: string, projectRoot: string): string | null {
  const clone = clonePath.trim().replace(/\/+$/, "");
  const base = projectRoot.replace(/\/+$/, "");
  if (clone === base) return "";
  return clone.startsWith(`${base}/`) ? clone.slice(base.length + 1) : null;
}

/**
 * Whether the project counts as having a linked repository. On this Mac any active saved repository with a clone does.
 * In ssh mode the clone is on the server, so only an active clone inside the server project folder counts: a clone that
 * exists only on this Mac cannot be used by a task that runs there.
 */
export function hasLinkedRepoFor(saved: RepoConfig["saved"], projectRoot: string | null, ssh: boolean): boolean {
  const active = [...saved.github, ...saved.gitlab].filter((r) => r.active && r.clonePath.trim() !== "");
  if (!ssh) return active.length > 0;
  if (projectRoot === null) return false;
  return active.some((r) => clonePathInProject(r.clonePath, projectRoot) !== null);
}
