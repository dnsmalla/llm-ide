// Leftover worktrees: a one-off run (a Factory or issue run, id `YYYYMMDD-HHMMSS-xxxxxx`) that ended early can leave
// its worktree behind, and nothing removed it. The sweep removes only what holds no work: not live, not held for
// Ship, older than a day (auto-resume has had its chance), and empty (`remove_if_empty`: no change, no commit beyond
// its base). A loop's own reusable worktree (`loop/<slug>`) never matches the id shape, so it is never touched.

const ONE_OFF_RUN_ID = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-[0-9a-z]{6}$/;
export const SWEEP_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/** The UTC start time a one-off run id carries, or null for any other id (a loop slug, a malformed id). */
export function runIdStartMs(runId: string): number | null {
  const m = ONE_OFF_RUN_ID.exec(runId);
  if (!m) return null;
  const ms = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
  return Number.isFinite(ms) ? ms : null;
}

export interface SweepDeps {
  worktreeRunIds: () => Promise<Iterable<string>>;
  liveRunIds: () => ReadonlySet<string>;
  heldRunIds: () => ReadonlySet<string>;
  /** `loop_worktree_remove_if_empty`: true when it removed the worktree, false when it kept one that holds work. */
  removeIfEmpty: (runId: string) => Promise<boolean>;
  now: () => number;
}

/** Removes the empty leftovers and returns their run ids. A failure on one worktree never stops the others. */
export async function sweepLeftoverWorktrees(d: SweepDeps): Promise<string[]> {
  const removed: string[] = [];
  const live = d.liveRunIds();
  const held = d.heldRunIds();
  for (const runId of await d.worktreeRunIds()) {
    const started = runIdStartMs(runId);
    if (started === null || d.now() - started < SWEEP_MIN_AGE_MS) continue;
    if (live.has(runId) || held.has(runId)) continue;
    // Re-read just before removing: a run started since the list was taken must not lose its worktree.
    if (d.liveRunIds().has(runId)) continue;
    try {
      if (await d.removeIfEmpty(runId)) removed.push(runId);
    } catch { /* kept: the next sweep tries again */ }
  }
  return removed;
}
