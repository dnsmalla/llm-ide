// The app-side follow-up for the Issue Generation starter. The plan stages remain ordinary Loop stages; once a run
// passes, this starts the core's idempotent native `issues.generate` task with the saved repository linked to that
// run's project (not whichever repository is globally active). It never
// gives the Loop agent a network path: the task uses the same vault token and board checks as Plan -> Issues.

export interface IssueGenerationTarget { provider: "github" | "gitlab"; repo: string }
export interface IssueGenerationLoop { defaultKey?: string | null; config?: { issuePreview?: boolean } }
export interface IssueGenerationResult { ok?: boolean; summary?: string; code?: string; result?: { created?: number; updated?: number; linked?: number; verified?: number; fallback?: number; deferred?: number; preview?: boolean } }
export interface IssueGenerationDeps {
  loadLoop(loopId: string): Promise<IssueGenerationLoop | null>;
  target(): IssueGenerationTarget | null;
  projectId(root: string): Promise<string>;
  request(path: string, opts: { method: "POST"; body: unknown; timeoutMs: number }): Promise<IssueGenerationResult>;
  notice(text: string): void;
}

/** Parse the optional loop-level target "provider:repo"; null for blank or malformed. */
export function parseIssueTarget(raw: unknown): IssueGenerationTarget | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return null;
  const m = /^(github|gitlab):(.+)$/.exec(text);
  const repo = m?.[2]?.trim() ?? "";
  return m && repo ? { provider: m[1] as "github" | "gitlab", repo } : null;
}

/** The starter's `defaultKey` is the stable identity; renaming the loop keeps its issue-generation behavior. */
export function isIssueGenerationLoop(loop: IssueGenerationLoop | null): boolean {
  return loop?.defaultKey === "issue-generation";
}

/**
 * Run the issue task for a Loop that has reached its stages. A null result means "not an Issue Generation loop".
 * This is used by the run-manager's pre-record gate, so an issue refusal fails the Loop record itself.
 */
export async function runIssueGenerationForLoop(
  info: { projectRoot: string; loop: IssueGenerationLoop | null },
  deps: Pick<IssueGenerationDeps, "target" | "projectId" | "request">,
): Promise<IssueGenerationResult | null> {
  if (!isIssueGenerationLoop(info.loop)) return null;
  const target = deps.target();
  if (!target) return { ok: false, code: "NO_REPOSITORY", summary: "make a saved repository active in Settings → Repositories first." };
  const projectId = await deps.projectId(info.projectRoot);
  return deps.request("/kb/tasks/issues.generate/run", {
    method: "POST",
    body: { projectId, args: { provider: target.provider, repo: target.repo, ...(info.loop?.config?.issuePreview ? { mode: "preview" } : {}) } },
    // The registry task allows 1800 s; a shorter client timeout would report a failure while the task kept filing.
    timeoutMs: 1_800_000,
  });
}

/**
 * Called once when a Loop run reaches `success` outside the run-manager gate. Kept for callers that report a loop
 * result after the fact; the run manager now uses runIssueGenerationForLoop before it writes the record.
 */
export async function generateIssuesForFinishedLoop(
  info: { projectRoot: string; itemKey: string; statusCode: string; item: { loop?: { loopId?: string } } },
  deps: IssueGenerationDeps,
): Promise<void> {
  if (info.statusCode !== "success") return;
  const loopId = info.item?.loop?.loopId ?? (info.itemKey.startsWith("loop:") ? info.itemKey.slice("loop:".length) : "");
  if (!loopId) return;
  try {
    const loop = await deps.loadLoop(loopId);
    const result = await runIssueGenerationForLoop({ projectRoot: info.projectRoot, loop }, deps);
    if (!result) return;
    if (result.ok === false) {
      deps.notice(`Issue Generation failed: ${result.summary ?? result.code ?? "the native task refused the run."}`);
      return;
    }
    if (result.result?.preview || result.result?.created || result.result?.updated || result.result?.linked || result.result?.fallback) {
      deps.notice(`Issue Generation: ${result.summary ?? "filed the accepted plan groups."}`);
    }
  } catch (err) {
    deps.notice(`Issue Generation could not run: ${err instanceof Error ? err.message : "unknown error"}`);
  }
}
