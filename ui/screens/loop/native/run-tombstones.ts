// Runs whose journal history was deleted (a Done or a Discard on a board). Their entries are gone from the journal, but the
// newest-run rule still counts them: without them, deleting the newest run would make an older run of its loop the newest
// again, so its Approve would come back and its Discard would remove the branch a later run's open MR still uses.
// One list for every loop, kept per viewer in localStorage: both the Loop page and the board read it, so it lives here.
import type { LoopRunIndexEntry } from "./history.ts";

export interface RunTombstone { id: string; loopId: string; startedAt: string }

/** One key for every loop: a per-viewer memory, not state shared between viewers. */
export const TOMBSTONE_KEY = "llmide.loopDeletedRuns";
export const TOMBSTONE_MAX = 200;

const isTombstone = (v: unknown): v is RunTombstone => typeof v === "object" && v !== null && typeof (v as RunTombstone).id === "string" && typeof (v as RunTombstone).loopId === "string" && typeof (v as RunTombstone).startedAt === "string";

/** The remembered tombstones of every loop, oldest first. A storage failure or a bad entry just means fewer of them. */
export function loadRunTombstones(storage: Pick<Storage, "getItem"> | null): RunTombstone[] {
  try {
    const raw = storage?.getItem(TOMBSTONE_KEY);
    if (!raw) return [];
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter(isTombstone).slice(-TOMBSTONE_MAX) : [];
  } catch { return []; }
}

/** Per-viewer memory only: a storage failure means deleted runs are forgotten after a reload. */
export function saveRunTombstones(tombstones: readonly RunTombstone[], storage: Pick<Storage, "setItem"> | null): void {
  try { storage?.setItem(TOMBSTONE_KEY, JSON.stringify(tombstones.slice(-TOMBSTONE_MAX))); } catch { /* private mode */ }
}

/** The list with this run added (once, newest last), capped overall to the newest TOMBSTONE_MAX. */
export function addRunTombstone(tombstones: readonly RunTombstone[], run: Pick<RunTombstone, "id" | "loopId" | "startedAt">): RunTombstone[] {
  if (tombstones.some((t) => t.id === run.id)) return [...tombstones];
  return [...tombstones, { id: run.id, loopId: run.loopId, startedAt: run.startedAt }].slice(-TOMBSTONE_MAX);
}

/** The tombstones of one loop, for the newest-run rule of that loop. */
export const tombstonesOfLoop = (tombstones: readonly RunTombstone[], loopId: string): RunTombstone[] => tombstones.filter((t) => t.loopId === loopId);

/** The runs plus the tombstones, each run once: the list the newest-run rule reads (runs first, then the deleted). */
export function withTombstones<T extends Pick<LoopRunIndexEntry, "id" | "loopId" | "startedAt">>(runs: readonly T[], tombstones: readonly RunTombstone[]): Pick<LoopRunIndexEntry, "id" | "loopId" | "startedAt">[] {
  const seen = new Set(runs.map((r) => r.id));
  return [...runs, ...tombstones.filter((t) => !seen.has(t.id))];
}
