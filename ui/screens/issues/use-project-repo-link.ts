import { useEffect, useState } from "react";
import { syncProjectRepos } from "../settings/project-repo-link.ts";

const NONE: readonly string[] = [];

/**
 * Links the checkouts already inside the open project (see project-repo-link.ts) when the screen opens or the project
 * changes. Returns the found repository paths, for projectRepoChoices and the screen's re-read dependencies.
 */
export function useProjectRepoLink(active: boolean, projectRoot: string | null): readonly string[] {
  // Tagged with its project, so a switch never shows the previous project's checkouts while the new read runs.
  const [found, setFound] = useState<{ root: string; repos: readonly string[] } | null>(null);
  useEffect(() => {
    if (!active || !projectRoot) return;
    let live = true;
    void syncProjectRepos(projectRoot).then((repos) => {
      if (live) setFound({ root: projectRoot, repos: repos.map((r) => r.repo) });
    });
    return () => {
      live = false;
    };
  }, [active, projectRoot]);
  return found !== null && found.root === projectRoot ? found.repos : NONE;
}
