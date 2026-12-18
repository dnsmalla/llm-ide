// The Controller's merge step names an MR/PR by URL. The core (extension/agents/mr-merge.mjs parseMrUrl) re-parses it, so
// this is only the early check: which provider the URL belongs to, for the Settings switch and the plan check.
export type MrProvider = "github" | "gitlab";

const GITHUB_PR = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+(?:[/?#]|$)/;
const GITLAB_MR = /^https?:\/\/gitlab\.com\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){1,19}\/-\/merge_requests\/\d+(?:[/?#]|$)/;

/** The provider of a github.com pull request or gitlab.com merge request URL, or null for anything else. */
export function mrProviderOf(url: string): MrProvider | null {
  if (GITHUB_PR.test(url)) return "github";
  return GITLAB_MR.test(url) ? "gitlab" : null;
}

export const NOT_AN_MR_URL = "The merge target must be the URL of a GitHub pull request or a gitlab.com merge request.";
export const PROVIDER_NAME: Readonly<Record<MrProvider, string>> = { github: "GitHub", gitlab: "GitLab" };
