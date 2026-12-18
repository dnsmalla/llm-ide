// Watches the open project's shipped Factory cards from the app's background, not the board: a person closing an MR
// or commenting on it restarts that card from the first step even when the Factory screen was never opened.
import type { FsApi } from "../explorer/fs";
import { repoPrefixFor } from "#loop-core/worktree-run.ts";
import type { LiveRun } from "#loop-core/run-manager.ts";
import { assembleFacts, autoConflict, autoRework, latestRecords, shipRequestsFor, type WorktreeInfo } from "./board-model.ts";
import type { ShipStatus } from "./columns.ts";
import { attachRun, readItems } from "./items.ts";
import { rework, type StartRunFn } from "./send-back.ts";

export interface MrWatchDeps {
  projectRoot(): string | null;
  fs(root: string): Pick<FsApi, "read" | "write" | "create" | "list">;
  worktrees(): Promise<ReadonlyMap<string, Pick<WorktreeInfo, "runId" | "worktree">>>;
  live(): readonly Pick<LiveRun, "runId" | "itemKey" | "projectRoot">[];
  /** POST /kb/loop/ship-status for these MRs; url → status, or "error". */
  shipStatus(requests: { url: string; since: string }[]): Promise<ReadonlyMap<string, ShipStatus | "error">>;
  readCounts(): Record<string, number>;
  writeCounts(counts: Record<string, number>): void;
  /** Conflict redo state per card: how many redos started, and the old MR to close once the new one is open. */
  readFixes(): Record<string, ConflictFix>;
  writeFixes(fixes: Record<string, ConflictFix>): void;
  /** POST /kb/loop/close-superseded: "closed", "kept" (the core answered that it will never close it), or "retry". */
  closeSuperseded(oldUrl: string, newUrl: string): Promise<"closed" | "kept" | "retry">;
  /** Stops a run (run-manager cancelRun). */
  cancel(runId: string): void;
  start: StartRunFn;
  notice(message: string): void;
}

export interface ConflictFix { n: number; old: string | null }

// One restart per run record, process-wide: a later check of the same MR state must not start it again.
const restarted = new Set<string>();
const conflictStarted = new Set<string>();

/** One check of the open project's MRs. Returns how many cards restarted. Never throws. */
export async function watchMrsOnce(d: MrWatchDeps): Promise<number> {
  const root = d.projectRoot();
  if (!root) return 0;
  try {
    const fs = d.fs(root);
    const items = await readItems(fs);
    const records = await latestRecords(fs, new Set(items.flatMap((i) => i.runIds.slice(-1))));
    const requests = shipRequestsFor(items, records);
    if (requests.length === 0) return 0;
    const [worktrees, ship] = await Promise.all([d.worktrees(), d.shipStatus(requests)]);
    const interrupted = new Set<string>();
    for (const [runId, wt] of worktrees) {
      const r = await fs.read(`${repoPrefixFor(root, wt.worktree)}/.factory/RUN.json`).catch(() => null);
      if (r?.status === "ok") interrupted.add(runId);
    }
    const counts = d.readCounts();
    const fixes = d.readFixes();
    let fixesChanged = false;
    let changed = false;
    let n = 0;
    for (const item of items) {
      const f = assembleFacts(item, { projectRoot: root, live: d.live() as LiveRun[], records, worktrees: worktrees as ReadonlyMap<string, unknown>, interrupted, ship, lastKnown: new Map() });
      // Keyed by project too: the same issue can be a card in two projects.
      const countKey = `${root}\u0000${item.key}`;
      // A redo opened its own MR (even one that merged since): the old conflicting one can go. It closes only after the
      // new one exists, so a redo that failed leaves the old MR alone. Any answer from the core ends the attempt.
      const fix = fixes[countKey];
      const newUrl = f.lastRecord?.ship?.url;
      const closing = fix?.old && newUrl && newUrl !== fix.old ? await d.closeSuperseded(fix.old, newUrl).catch(() => "retry" as const) : "retry";
      if (fix && closing !== "retry") {
        fixes[countKey] = { n: fix.n, old: null };
        fixesChanged = true;
        if (closing === "closed") d.notice(`"${item.title}" was redone on the current base; the old merge-conflicted MR is closed.`);
      }
      if (f.ship?.state === "merged" && fixes[countKey] && !fixes[countKey].old) { delete fixes[countKey]; fixesChanged = true; }
      if (f.ship?.state === "merged" && counts[countKey]) { delete counts[countKey]; changed = true; continue; }
      if (autoConflict(f, fixes[countKey]?.n ?? 0) && f.lastRecord?.ship) {
        const key = `${root}\u0000${item.key}\u0000${f.lastRecord.entry?.id ?? ""}`;
        if (!conflictStarted.has(key)) {
          conflictStarted.add(key);
          let runId: string | null = null;
          try { runId = d.start(root, item, "full"); } catch { conflictStarted.delete(key); }
          // A run the card does not list would never close the old MR and would be started again after a restart.
          // The key stays taken, so a card whose list cannot be written is not started and cancelled again every check.
          if (runId && !(await attachRun(fs, item.key, runId).then(() => true, () => false))) {
            d.cancel(runId);
            runId = null;
          }
          if (runId) {
            fixes[countKey] = { n: (fixes[countKey]?.n ?? 0) + 1, old: f.lastRecord.ship.url };
            // Written now, not at the end: a quit before the loop finishes must not lose the old MR to close.
            d.writeFixes(fixes);
            fixesChanged = true;
            d.notice(`The MR for "${item.title}" has a merge conflict: it is redone from the current base, and the old MR closes once the new one is open.`);
            n += 1;
            continue;
          }
        }
      }
      const reason = autoRework(f, counts[countKey] ?? 0);
      const once = `${root}\u0000${item.key}\u0000${f.lastRecord?.entry?.id ?? ""}`;
      if (!reason || !f.ship || restarted.has(once)) continue;
      restarted.add(once);
      // A failed restart (project switched, feedback not writable) is retried at the next check; other cards go on.
      try {
        await rework({ fs, start: d.start, projectRoot: root }, item, f.ship, reason);
      } catch {
        restarted.delete(once);
        continue;
      }
      counts[countKey] = (counts[countKey] ?? 0) + 1;
      changed = true;
      d.notice(`${reason === "closed" ? "The MR was closed" : "The MR got comments"}: "${item.title}" starts again from the first step.`);
      n += 1;
    }
    if (changed) d.writeCounts(counts);
    if (fixesChanged) d.writeFixes(fixes);
    return n;
  } catch {
    return 0;
  }
}

const REWORKS_KEY = "llmide.factory.reworks";

/** Automatic MR restarts per card, kept across app restarts so the limit holds. Unreadable storage reads as none. */
export function readReworkCounts(): Record<string, number> {
  try {
    const raw: unknown = JSON.parse(globalThis.localStorage?.getItem(REWORKS_KEY) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1])));
  } catch { return {}; }
}

export function writeReworkCounts(counts: Record<string, number>): void {
  try { globalThis.localStorage?.setItem(REWORKS_KEY, JSON.stringify(counts)); } catch { /* the once-per-record guard still holds */ }
}

const FIXES_KEY = "llmide.factory.conflict-fixes";

/** Conflict redos per card, kept across app restarts so the limit and the pending close hold. Unreadable storage reads as none. */
export function readConflictFixes(): Record<string, ConflictFix> {
  try {
    const raw: unknown = JSON.parse(globalThis.localStorage?.getItem(FIXES_KEY) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, ConflictFix> = {};
    for (const [k, v] of Object.entries(raw)) {
      const row = v as { n?: unknown; old?: unknown } | null;
      if (row && typeof row.n === "number" && Number.isFinite(row.n)) out[k] = { n: row.n, old: typeof row.old === "string" ? row.old : null };
    }
    return out;
  } catch { return {}; }
}

export function writeConflictFixes(fixes: Record<string, ConflictFix>): void {
  try { globalThis.localStorage?.setItem(FIXES_KEY, JSON.stringify(fixes)); } catch { /* the once-per-record guard still holds */ }
}

export function _resetMrWatchForTests(): void { restarted.clear(); conflictStarted.clear(); }
