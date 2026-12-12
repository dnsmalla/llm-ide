// The one-time notice for the removed Loop schedule. Detection is pure; dismissing removes the old per-project cron
// and remembers the dismissal, so a system/loop.json that still has runsOnSchedule: true cannot bring it back.
export const SCHEDULE_REMOVED_TEXT = "Loop schedules were removed. Loops no longer run on a timer: start them with ▶ Run, from a board, or with the Controller.";
const cronKey = (root: string) => `llmide.loopSchedule.v1.${root}`;
const doneKey = (root: string) => `llmide.loopSchedule.removedNotice.v1.${root}`;

/** True when this project once had a Loop schedule (a saved cron or a loop marked to run on it) and the notice was not dismissed. */
export function scheduleRemovedNotice(storage: Pick<Storage, "getItem"> | null, root: string, loops: readonly { runsOnSchedule?: boolean }[]): boolean {
  try {
    if (storage?.getItem(doneKey(root))) return false;
    const raw = storage?.getItem(cronKey(root));
    const cron = raw ? (JSON.parse(raw) as { cron?: unknown } | null)?.cron : "";
    return (typeof cron === "string" && cron.trim() !== "") || loops.some((l) => l.runsOnSchedule === true);
  } catch {
    return loops.some((l) => l.runsOnSchedule === true);
  }
}

/** Removes the old cron and remembers the dismissal for this project. A blocked storage just shows the notice again. */
export function dismissScheduleRemovedNotice(storage: Pick<Storage, "setItem" | "removeItem"> | null, root: string): void {
  try {
    storage?.removeItem(cronKey(root));
    storage?.setItem(doneKey(root), "1");
  } catch { /* private mode */ }
}
