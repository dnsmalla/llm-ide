// Links the git checkouts already inside the open project to the saved repository list, so an existing repository
// (cloned by hand, or by an earlier version of the app) works in Issues, Gantt and the Loop without "Clone into this
// project". The host reads each checkout's origin (`git_project_repos`, local or on the SSH server); this module only
// records what it found, the same way a finished clone is recorded (applyCloneResult). Nothing is cloned or deleted.
import { inRemoteMode, inSshMode, invokeHost, isHostAvailable } from "../shell/host.ts";
import { isRecord } from "../../kit/src/decode.ts";
import { DEFAULT_GITLAB_BASE, linkedFolderOf, repoKeyOf, type RepoConfig, type RepoProvider } from "../../kit/src/repo.ts";
import { addSavedRepo, applyCloneResult, readRepoConfig, updateSavedRepo, writeRepoConfig } from "./repo-config.ts";

export interface FoundRepo {
  path: string;
  host: string;
  repo: string;
}

function hostOf(base: string): string | null {
  try {
    return new URL(/^https?:\/\//i.test(base) ? base : `https://${base}`).host.toLowerCase();
  } catch {
    return null;
  }
}

/** github.com is GitHub; gitlab.com or the saved GitLab instance's host is GitLab; any other host is not linked. */
function providerOf(host: string, gitlabBaseUrl: string): RepoProvider | null {
  if (host === "github.com") return "github";
  if (host === "gitlab.com" || host === hostOf(gitlabBaseUrl.trim() || DEFAULT_GITLAB_BASE)) return "gitlab";
  return null;
}

/**
 * The config with every found checkout linked to `projectRoot`: an unknown repository is added, a known one gets the
 * found path recorded unless it already has a clone inside this project. Returns `c` itself when nothing changed.
 * Pure, so node tests it.
 */
export function linkFoundRepos(c: RepoConfig, found: readonly FoundRepo[], projectRoot: string, ssh: boolean): RepoConfig {
  let n = c;
  for (const f of found) {
    const provider = providerOf(f.host, n.gitlabBaseUrl);
    if (!provider) continue;
    // shortcut: a GitLab instance served under a path prefix (/gitlab) gets a URL without it; fine for issue keys.
    const url = `https://${f.host}/${f.repo}`;
    const key = repoKeyOf(provider, url)?.toLowerCase();
    if (!key) continue;
    let row = n.saved[provider].find((r) => repoKeyOf(provider, r.url)?.toLowerCase() === key);
    if (!row) {
      const before = n.saved[provider].length;
      n = addSavedRepo(n, provider);
      if (n.saved[provider].length === before) continue; // the saved list is full
      n = updateSavedRepo(n, provider, n.saved[provider][before]!.id, { url });
      row = n.saved[provider][before]!;
    }
    if (linkedFolderOf(row, ssh, projectRoot) !== null) continue;
    // Local mode keeps ONE clone path: one recorded for another project is left alone (the open project still counts
    // through the found list, see projectRepoChoices), so switching projects never moves it back and forth.
    if (!ssh && row.clonePath.trim() !== "") continue;
    n = applyCloneResult(n, provider, row.id, f.path, ssh);
  }
  return n;
}

function decodeFound(raw: unknown): FoundRepo[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRecord).flatMap((r) =>
    typeof r.path === "string" && typeof r.host === "string" && typeof r.repo === "string" ? [{ path: r.path, host: r.host, repo: r.repo }] : []);
}

/** Reads the open project's checkouts from the host and saves the links. Returns what was found; never throws. */
export async function syncProjectRepos(projectRoot: string): Promise<FoundRepo[]> {
  if (!isHostAvailable() || inRemoteMode()) return [];
  try {
    const found = decodeFound(await invokeHost<unknown>("git_project_repos"));
    const before = readRepoConfig();
    const after = linkFoundRepos(before, found, projectRoot, inSshMode());
    if (after !== before) writeRepoConfig(after);
    return found;
  } catch {
    return [];
  }
}
