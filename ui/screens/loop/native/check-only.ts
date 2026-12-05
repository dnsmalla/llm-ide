// The one rule for loops that only CHECK: they never open a merge request, whatever their saved setting says.
// Regression repairs faults in the working tree (uncommitted, for the person to review) and Plan writes planning
// documents; neither goes to a merge request, so their finished runs are cleaned up with Done instead of waiting for a merge. They run in the project folder, never in a
// worktree (loopRunsInWorktree), so Plan's output lands in llm-doc/loop/plan directly and Done only clears the card.
import type { LoopDefinition } from "./model.ts";
import { WRITES_CODE, isActiveStage, procOf, type StageIdent } from "./processes.ts";

// Built-in loops keep exactly their old rule: only the keys regression and plan are check-only. A loop without a key
// (made from a template, Duplicate or the catalog) is check-only only when every step is read-only.
const CHECK_ONLY_KEYS: ReadonlySet<string> = new Set(["regression", "plan"]);
// The only skill steps known not to edit the project: the Plan family writes planning documents. Any other skill step
// (including Refactor Plan, Doc Index and custom skills) can edit files, as can a regression sweep (it repairs code).
const READ_ONLY_SKILLS: ReadonlySet<string> = new Set(["plan.index", "plan.director"]);

/**
 * True for a loop that only checks. Built-in: Regression and Plan by key. Key-less: it has steps, and none of them writes
 * code or tests, runs a shell command, sweeps regressions or runs a skill outside the Plan family.
 */
export function isCheckOnlyLoop(loop: Pick<LoopDefinition, "defaultKey"> & { config?: { stages?: readonly StageIdent[] } }): boolean {
  if (loop.defaultKey !== null) return CHECK_ONLY_KEYS.has(loop.defaultKey);
  const on = (loop.config?.stages ?? []).filter(isActiveStage);
  return on.length > 0 && on.every((s) => {
    const p = procOf(s);
    if (p === undefined || WRITES_CODE.has(p) || p === "shell.test" || p === "shell.test-baseline" || p === "check.regression") return false;
    return s.kind !== "skill" || READ_ONLY_SKILLS.has(p);
  });
}

/** Whether a passed run of this loop may open a merge request: its setting, and never for a check-only loop. */
export function opensMergeRequest(loop: Pick<LoopDefinition, "defaultKey" | "config">): boolean {
  return !isCheckOnlyLoop(loop) && loop.config.openMergeRequest;
}

/** Shown next to the disabled "open a merge request" setting. */
export const CHECK_ONLY_REASON = "This loop works in your working tree and never opens a merge request. Any repairs stay uncommitted there for you to review; close finished runs with Done on its board.";
