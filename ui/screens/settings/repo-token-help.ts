// Pure helpers for the token helper in Settings → Repositories: the "Create a token" link and the feature → permission
// verdicts after Check token. No I/O, so they are tested without the host or the core.

import type { RepoProvider } from "./repo-config.ts";

/** What the core's check-token answer says about a token; every field is optional (see the route contract). */
export type TokenFacts = {
  kind?: "classic" | "fine-grained";
  scopes?: string[];
  expiresAt?: string | null;
};

export type Feature = "clone" | "ship" | "issues";

export type FeatureAccess = {
  feature: Feature;
  label: string;
  /** true granted, false missing, null cannot be decided from the answer. */
  ok: boolean | null;
  /** The permission that is missing, named as the provider names it. */
  needs?: string;
  /** Extra line for the row (fine-grained GitHub tokens). */
  note?: string;
};

const TOKEN_NAME = "LLM-IDE";
const GITLAB_SCOPES = "api,read_repository,write_repository";
const FINE_GRAINED_NOTE = "Fine-grained token — check its repository permissions on GitHub.";

/**
 * The provider's token page with the name and scopes already filled in. GitLab uses the configured instance; only a
 * plain https base is accepted, so a typed URL never becomes a link with credentials, a query or a fragment.
 *
 * @param provider Which provider's token page.
 * @param gitlabBase The configured GitLab base URL (already normalized by the caller).
 * @returns The page URL, or null when the base is not a plain https URL.
 */
export function tokenPageUrl(provider: RepoProvider, gitlabBase: string): string | null {
  if (provider === "github") {
    const params = new URLSearchParams({ description: TOKEN_NAME, scopes: "repo" });
    return `https://github.com/settings/tokens/new?${params.toString()}`;
  }
  let base: URL;
  try {
    base = new URL(gitlabBase);
  } catch {
    return null;
  }
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) return null;
  const path = base.pathname.replace(/\/+$/, "");
  // URLSearchParams would encode the commas of the scope list; GitLab reads both forms, the plain one is easier to check.
  const query = new URLSearchParams({ name: TOKEN_NAME, scopes: GITLAB_SCOPES }).toString().replace(/%2C/g, ",");
  return `${base.origin}${path}/-/user_settings/personal_access_tokens?${query}`;
}

/**
 * Which of the three features the token can do, from the check answer. GitHub classic: `repo` covers all three.
 * GitLab: clone needs read_repository (or api). Ship and issues need api: Ship opens and polls merge requests through
 * the REST API, which write_repository does not allow, and the push itself is covered by api too.
 *
 * @param provider The provider the token belongs to.
 * @param facts What the check answered; an empty object means nothing was stated.
 * @returns One row per feature, in display order.
 */
export function featureAccess(provider: RepoProvider, facts: TokenFacts): FeatureAccess[] {
  const labels: Record<Feature, string> = { clone: "Clone", ship: "Ship and review", issues: "Issues" };
  const features: Feature[] = ["clone", "ship", "issues"];
  if (provider === "github") {
    if (facts.kind === "fine-grained") {
      return features.map((feature) => ({ feature, label: labels[feature], ok: null, note: FINE_GRAINED_NOTE }));
    }
    const hasRepo = Array.isArray(facts.scopes) && facts.scopes.includes("repo");
    if (!Array.isArray(facts.scopes)) return features.map((feature) => ({ feature, label: labels[feature], ok: null }));
    return features.map((feature) => (hasRepo
      ? { feature, label: labels[feature], ok: true }
      : { feature, label: labels[feature], ok: false, needs: "repo" }));
  }
  if (!Array.isArray(facts.scopes)) return features.map((feature) => ({ feature, label: labels[feature], ok: null }));
  const scopes = new Set(facts.scopes);
  const rule: Record<Feature, { any: string[]; needs: string }> = {
    clone: { any: ["read_repository", "api"], needs: "read_repository" },
    ship: { any: ["api"], needs: "api" },
    issues: { any: ["api"], needs: "api" },
  };
  return features.map((feature) => (rule[feature].any.some((s) => scopes.has(s))
    ? { feature, label: labels[feature], ok: true }
    : { feature, label: labels[feature], ok: false, needs: rule[feature].needs }));
}

/**
 * The expiry sentence under the check result. A null value means the provider did not state an expiry (GitHub
 * sends the header only for expiring tokens), which the UI reads as "No expiry".
 *
 * @param expiresAt The ISO timestamp from the check, null when none, undefined when the answer did not say.
 * @returns The sentence, or null when there is nothing to say.
 */
export function expiryLine(expiresAt: string | null | undefined): string | null {
  if (expiresAt === undefined) return null;
  if (expiresAt === null) return "No expiry.";
  return `Expires on ${expiresAt.slice(0, 10)}.`;
}

/**
 * The check result of one provider after its token or its GitLab instance changed: it no longer describes the token
 * that is saved, so it is dropped. The other provider's result is kept.
 *
 * @param facts The check results per provider.
 * @param provider The provider whose result is no longer valid.
 * @returns A new record with that provider's result cleared.
 */
export function forgetFacts(facts: Record<RepoProvider, TokenFacts | null>, provider: RepoProvider): Record<RepoProvider, TokenFacts | null> {
  return { ...facts, [provider]: null };
}

/**
 * The name the SSH note shows: the server's label the user gave it, else its host, else a generic phrase.
 *
 * @param remote The saved remote-server block, when the desktop host has one.
 * @returns The display name, never empty.
 */
export function sshServerName(remote: { label: string; host: string } | null | undefined): string {
  return remote?.label.trim() || remote?.host.trim() || "the SSH server";
}
