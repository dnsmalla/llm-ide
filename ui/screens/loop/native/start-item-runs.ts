// Starts one run per item for a claimed command. Kept apart from run-manager-host.ts so node tests can load it
// without the shell's imports.

export interface StartItemRunsResult { runIds: string[]; notStarted: string[] }


/**
 * Starts a run for each item in order and attaches it to its board card (best-effort).
 * A throw before the first run started propagates, so the caller fails the whole command. A throw after a run
 * started stops here and returns the runs so far: that run is live, and the claim must keep tracking it (progress,
 * cancel, final finish). The rest are returned by key as `notStarted` for the caller to report.
 */
export async function startItemRuns<T extends { key: string }>(
  items: readonly T[],
  startOne: (item: T) => string,
  attachOne: (item: T, runId: string) => Promise<unknown>,
): Promise<StartItemRunsResult> {
  const runIds: string[] = [];
  for (const [index, item] of items.entries()) {
    let runId: string;
    try {
      runId = startOne(item);
    } catch (error) {
      if (runIds.length === 0) throw error;
      return { runIds, notStarted: items.slice(index).map((rest) => rest.key) };
    }
    await attachOne(item, runId).catch(() => undefined);
    runIds.push(runId);
  }
  return { runIds, notStarted: [] };
}
