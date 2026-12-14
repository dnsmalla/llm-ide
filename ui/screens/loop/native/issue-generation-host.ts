// The app-side follow-up for the Issue Generation starter. The plan stages remain ordinary Loop stages; once a run
// passes, this starts the core's idempotent native `issues.generate` task with the saved repository linked to that
// run's project (not whichever repository is globally active). It never
// gives the Loop agent a network path: the task uses the same vault token and board checks as Plan -> Issues.

export interface IssueGenerationTarget { provider: "github" | "gitlab"; repo: string }
export interface IssueGenerationLoop { defaultKey?: string | null }
export interface IssueGenerationResult { ok?: boolean; summary?: string; code?: string; result?: { created?: number; linked?: number; verified?: number; deferred?: number } }
export interface IssueGenerationDeps {
  loadLoop(loopId: string): Promise<IssueGenerationLoop | null>;
  target(): IssueGenerationTarget | null;
  projectId(root: string): Promise<string>;
  request(path: string, opts: { method: "POST"; body: unknown; timeoutMs: number }): Promise<IssueGenerationResult>;
  notice(text: string): void;
}

/** The starter's `defaultKey` is the stable identity; renaming the loop keeps its issue-generation behavior. */
export function isIssueGenerationLoop(loop: IssueGenerationLoop | null): boolean {
  return loop?.defaultKey === "issue-generation";
}

/**
 * Called once when a Loop run reaches `success`. A refusal is a notice, not a silent success: the task's own run
 * record keeps the typed failure, while the plan's passing run stays honest about what it did.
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
    if (!isIssueGenerationLoop(loop)) return;
    const target = deps.target();
    if (!target) {
      deps.notice("Issue Generation: make a saved repository active in Settings → Repositories first.");
      return;
    }
    const projectId = await deps.projectId(info.projectRoot);
    const result = await deps.request("/kb/tasks/issues.generate/run", {
      method: "POST",
      body: { projectId, args: { provider: target.provider, repo: target.repo } },
      // The registry task allows 1800 s; a shorter client timeout would report a failure while the task kept filing.
      timeoutMs: 1_800_000,
    });
    if (result?.ok === false) {
      deps.notice(`Issue Generation failed: ${result.summary ?? result.code ?? "the native task refused the run."}`);
      return;
    }
    if (result?.result?.created || result?.result?.linked) {
      deps.notice(`Issue Generation: ${result.summary ?? "filed the accepted plan groups."}`);
    }
  } catch (err) {
    deps.notice(`Issue Generation could not run: ${err instanceof Error ? err.message : "unknown error"}`);
  }
}
