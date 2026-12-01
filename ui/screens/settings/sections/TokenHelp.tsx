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
      "Ship and review: api (it pushes over git and opens merge requests through the GitLab API).",
      "Issues: api.",
    ];
  return (
    <div className="st-stack">
      <span className="st-label">Permissions this token needs</span>
      <ul className="st-hint">{lines.map((l) => <li key={l}>{l}</li>)}</ul>
      <span className="st-hint">Copy the token right after you create it; the provider shows it only once. Set an expiry date.</span>
      <span className="st-hint">{provider === "github"
        ? "Saving the token also signs in gh on this computer's core if gh is installed."
        : "Saving the token also signs in glab on this computer's core if glab is installed."}</span>
    </div>
  );
}

/** The per-feature ✓ / ✗ line and the expiry after Check token. The provider-check note is shown once, not per row. */
export function TokenCheckResult({ provider, facts }: { provider: RepoProvider; facts: TokenFacts }) {
  const rows = featureAccess(provider, facts);
  const expiry = expiryLine(facts.expiresAt);
  const note = rows.find((r) => r.note)?.note;
  const verdicts = rows
    .filter((r) => r.ok !== null)
    .map((r) => (r.ok ? `${r.label} ✓` : `${r.label} ✗ (needs ${r.needs})`));
  const line = [...verdicts, ...(expiry ? [expiry] : [])].join(" · ");
  return (
    <>
      {line ? <p className="st-ok" role="status">{line}</p> : null}
      {note ? <p className="st-hint">{note}</p> : null}
    </>
  );
}

/** One line near the token field in SSH server mode: the token is saved on that server, not on this Mac. */
export function SshTokenNote({ server }: { server: string }) {
  return <span className="st-hint">{`You are connected to ${server}. This token is saved on that server, separately from this Mac.`}</span>;
}
