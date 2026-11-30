// The token helper's presentational parts for Settings → Repositories: the permission table and the per-feature
// result after Check token. Kept apart from the section so they can be rendered and tested on their own.

import type { RepoProvider } from "../repo-config.ts";
import { expiryLine, featureAccess, type TokenFacts } from "../repo-token-help.ts";

/** The permission table shown next to the token field: which feature needs which permission. */
export function TokenPermissionsBox({ provider }: { provider: RepoProvider }) {
  const lines = provider === "github"
    ? [
      "Classic token: the repo scope covers clone, ship and issues.",
      "Fine-grained token: Repository access = the repos you use; Contents, Pull requests and Issues = Read and write.",
    ]
    : [
      "Clone: read_repository (api also works).",
      "Ship and review: write_repository (api also works).",
      "Issues: api.",
    ];
  return (
    <div className="st-stack">
      <span className="st-label">Permissions this token needs</span>
      <ul className="st-hint">{lines.map((l) => <li key={l}>{l}</li>)}</ul>
      <span className="st-hint">Copy the token right after you create it; the provider shows it only once. Set an expiry date.</span>
    </div>
  );
}

/** The per-feature ✓ / ✗ line and the expiry after Check token. */
export function TokenCheckResult({ provider, facts }: { provider: RepoProvider; facts: TokenFacts }) {
  const rows = featureAccess(provider, facts);
  const expiry = expiryLine(facts.expiresAt);
  const text = rows.map((r) => {
    if (r.ok === null) return `${r.label}: ${r.note ?? "not stated"}`;
    return r.ok ? `${r.label} ✓` : `${r.label} ✗ (needs ${r.needs})`;
  });
  return (
    <p className="st-ok" role="status">
      {text.join(" · ")}
      {expiry ? ` · ${expiry}` : ""}
    </p>
  );
}
