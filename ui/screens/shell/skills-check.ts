// App-open check: are the Central Skills the app's own features need on the core's computer? The core already fills a
// gap from the kit it ships, so anything it still reports missing is repaired here with the same update as Library's
// Update button (local edits in the kit's folder go to a git stash, never lost). What stays missing is shown to the user.

export interface SkillsProblem {
  /** Skill names without the "skills/" prefix. */
  missing: string[];
  /** Why the repair failed, or null when the update worked but did not bring the skills. */
  reason: string | null;
}

type Request = (path: string, opts?: { method: "POST"; body: unknown; timeoutMs: number }) => Promise<unknown>;

/** A core that does not report the field (older than API 188) has nothing to say: no popup. */
function decodeMissing(v: unknown): string[] {
  const list = (v as { missingRequired?: unknown } | null)?.missingRequired;
  return Array.isArray(list) ? list.filter((id): id is string => typeof id === "string").map((id) => id.replace(/^skills\//, "")) : [];
}

/** The problem left after the repair, or null when every needed skill is there. Rejects only when the first read fails. */
export async function checkRequiredSkills(request: Request, onWarning: (text: string) => void = () => undefined): Promise<SkillsProblem | null> {
  const before = decodeMissing(await request("/auth/me/llm-sources"));
  if (before.length === 0) return null;
  let reason: string | null = null;
  try {
    // The core's own git steps take up to 3 minutes.
    const r = await request("/auth/me/llm-sources/update", { method: "POST", body: { id: "builtin" }, timeoutMs: 200_000 });
    const warnings = (r as { warnings?: unknown } | null)?.warnings;
    if (Array.isArray(warnings) && warnings.length > 0) onWarning(`Central Skills was updated. ${warnings.filter((w) => typeof w === "string").join(" ")}`);
  } catch (e) {
    reason = e instanceof Error ? e.message : String(e);
  }
  const missing = await request("/auth/me/llm-sources").then(decodeMissing, () => before);
  return missing.length === 0 ? null : { missing, reason };
}
