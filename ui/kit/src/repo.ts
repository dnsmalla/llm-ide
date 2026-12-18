// The repository model the desktop screens and the Loop core share: provider and saved-repository types, the owner/repo
// key a URL reduces to, and which clone folders a repository can run from. Pure: node tests import it directly.

export type RepoProvider = "gitlab" | "github";

export type RepoOp =
  | "sync" | "push" | "createBranch" | "autoCommit"
  | "createIssue" | "editIssue" | "commentIssue" | "closeIssue" | "createPR" | "mergePR";

export const DEFAULT_GITLAB_BASE = "https://gitlab.com";

export interface SavedRepo {
  id: string;
  displayName: string;
  url: string;
  /** The Mac's clone path. Local mode only: a server clone never writes it (see applyCloneResult). */
  clonePath: string;
  /** Absolute clone paths made on SSH servers, oldest first, at most MAX_SERVER_CLONES. */
  serverClonePaths: string[];
  active: boolean;
}

export interface RepoConfig {
  /** The primary provider when both tokens are saved; null = no preference. */
  primary: RepoProvider | null;
  gitlabBaseUrl: string;
  operations: Record<RepoProvider, RepoOp[]>;
  saved: Record<RepoProvider, SavedRepo[]>;
}

/** The `owner/repo` a URL or slug names; null when there is no owner and repo pair to import from. */
export function repoSlugOf(raw: string): string | null {
  const m = /^(?:https?:\/\/[^/]+\/)?([^/]+)\/([^/?#]+?)(?:\.git)?\/?$/i.exec(raw.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The full path a URL or shorthand names (`owner/repo`, or a GitLab `group/sub/project`); null when there are fewer than two segments. */
export function repoPathOf(raw: string): string | null {
  const m = /^(?:https?:\/\/[^/]+\/)?([^?#]+?)(?:\.git)?\/?(?:[?#].*)?$/i.exec(raw.trim());
  const segs = m ? m[1]!.split("/") : [];
  return segs.length >= 2 && segs.length <= 20 && segs.every((x) => x !== "") ? segs.join("/") : null;
}

/** The key issues are imported and matched under: GitLab keeps its full nested-group path, GitHub is owner/repo. */
export function repoKeyOf(provider: RepoProvider, raw: string): string | null {
  return provider === "gitlab" ? repoPathOf(raw) : repoSlugOf(raw);
}

/** The refusal in ssh mode: the clone must be in the server folder, because the task runs there, not on this Mac. */
export const NO_SSH_REPO_REASON = "No repository is cloned inside this server folder. In Settings → Repositories, press Clone on the repository while connected to this server; it is then linked here.";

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
 * The clone paths a repository can be used from on this host: the server clones in ssh mode, the Mac clone locally.
 * Ssh mode never reads `clonePath`, because that is the Mac's folder and a task in ssh mode runs on the server.
 */
export function clonePathsFor(r: SavedRepo, ssh: boolean): string[] {
  if (ssh) return r.serverClonePaths;
  const local = r.clonePath.trim();
  return local === "" ? [] : [local];
}

/**
 * The project-relative folder of the first clone of `r` that lies inside `projectRoot` (see clonePathsFor); null when
 * none does. Both the Auto Tasks gate and the Factory's repo lookup use it, so they judge a clone the same way.
 */
export function linkedFolderOf(r: SavedRepo, ssh: boolean, projectRoot: string): string | null {
  for (const path of clonePathsFor(r, ssh)) {
    const folder = clonePathInProject(path, projectRoot);
    if (folder !== null) return folder;
  }
  return null;
}

/**
 * Whether the project counts as having a linked repository. On this Mac any active saved repository with a clone does.
 * In ssh mode the clone is on the server, so only an active clone inside the server project folder counts: a clone that
 * exists only on this Mac cannot be used by a task that runs there.
 */
export function hasLinkedRepoFor(saved: RepoConfig["saved"], projectRoot: string | null, ssh: boolean): boolean {
  const active = [...saved.github, ...saved.gitlab].filter((r) => r.active);
  if (!ssh) return active.some((r) => clonePathsFor(r, false).length > 0);
  if (projectRoot === null) return false;
  return active.some((r) => linkedFolderOf(r, true, projectRoot) !== null);
}
