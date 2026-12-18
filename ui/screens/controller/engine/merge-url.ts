// The Controller's merge step names an MR/PR by URL. The core (extension/agents/mr-merge.mjs parseMrUrl) re-parses it and is
// the authority; this is the early check and the comparison key: which provider a URL belongs to, and its canonical form
// (a URL pasted into a goal may carry /files, a query or a fragment that the recorded MR URL does not).
export type MrProvider = "github" | "gitlab";

const GITHUB_PR = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#]|$)/;
const GITLAB_MR = /^https?:\/\/gitlab\.com\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){1,19})\/-\/merge_requests\/(\d+)(?:[/?#]|$)/;

/** The URL cut back to the MR/PR itself, or null when it is not a github.com PR or gitlab.com MR URL. */
export function canonicalMrUrl(url: string): string | null {
  const gh = GITHUB_PR.exec(url);
  if (gh) return `https://github.com/${gh[1]}/pull/${gh[2]}`;
  const gl = GITLAB_MR.exec(url);
  return gl ? `https://gitlab.com/${gl[1]}/-/merge_requests/${gl[2]}` : null;
}

/** The provider of a github.com pull request or gitlab.com merge request URL, or null for anything else. */
export function mrProviderOf(url: string): MrProvider | null {
  const canonical = canonicalMrUrl(url);
  if (canonical === null) return null;
  return canonical.startsWith("https://github.com/") ? "github" : "gitlab";
}

/** True when the goal text itself contains this MR's URL (any tail): a merge step may only merge an MR the person named. */
export function goalNamesMr(goal: string, url: string): boolean {
  const wanted = canonicalMrUrl(url);
  if (wanted === null) return false;
  for (const m of goal.matchAll(/https?:\/\/[^\s<>"'`]+/g)) {
    if (canonicalMrUrl(m[0]) === wanted) return true;
  }
  return false;
}

export const NOT_AN_MR_URL = "The merge target must be the URL of a GitHub pull request or a gitlab.com merge request.";
export const PROVIDER_NAME: Readonly<Record<MrProvider, string>> = { github: "GitHub", gitlab: "GitLab" };
