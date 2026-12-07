// Pure edits on a loop's step list for the Loop page (add a process, move, remove). Every edit returns a new loop and
// keeps `order` equal to the position, so Save and the runner see one consistent list.
import type { LoopDefinition, LoopStage } from "./model.ts";
import { PROCESS_BY_ID, procOf, processOf, type ProcessId } from "./processes.ts";
import { loopRunsInWorktree } from "./worktree-run.ts";

const renumber = (stages: LoopStage[]): LoopStage[] => stages.map((s, i) => ({ ...s, order: i }));
const withStages = (loop: LoopDefinition, stages: LoopStage[]): LoopDefinition => ({ ...loop, config: { ...loop.config, stages: renumber(stages) } });

/** Inserts `stage` at `index` (clamped to the list). */
export function insertStageAt(loop: LoopDefinition, index: number, stage: LoopStage): LoopDefinition {
  const stages = [...loop.config.stages];
  stages.splice(Math.max(0, Math.min(index, stages.length)), 0, stage);
  return withStages(loop, stages);
}

/** Inserts a fresh step of `id` right after the step `afterStageId` (at the end when it is null or unknown). */
export function insertProcess(loop: LoopDefinition, id: ProcessId, afterStageId: string | null, testCommand: string | null): { loop: LoopDefinition; stage: LoopStage } {
  const stage = PROCESS_BY_ID[id].template(testCommand);
  const at = afterStageId === null ? -1 : loop.config.stages.findIndex((s) => s.id === afterStageId);
  return { loop: insertStageAt(loop, at === -1 ? loop.config.stages.length : at + 1, stage), stage };
}

/** Moves a step one place up (-1) or down (+1); unchanged at the ends. */
export function moveStage(loop: LoopDefinition, stageId: string, delta: -1 | 1): LoopDefinition {
  const stages = [...loop.config.stages];
  const i = stages.findIndex((s) => s.id === stageId);
  const j = i + delta;
  if (i === -1 || j < 0 || j >= stages.length) return loop;
  [stages[i], stages[j]] = [stages[j], stages[i]];
  return withStages(loop, stages);
}

export function removeStage(loop: LoopDefinition, stageId: string): LoopDefinition {
  return withStages(loop, loop.config.stages.filter((s) => s.id !== stageId));
}

/** The step to select after `stageId` is removed: the one now at its place, else the last, else none. */
export function selectionAfterRemove(loop: LoopDefinition, stageId: string): string | null {
  const stages = loop.config.stages;
  const i = stages.findIndex((s) => s.id === stageId);
  const rest = stages.filter((s) => s.id !== stageId);
  return (rest[Math.min(Math.max(i, 0), rest.length - 1)] ?? null)?.id ?? null;
}

/** The picker's requirement chips for a process, in a fixed order. */
export function requirementChips(id: ProcessId): string[] {
  const r = PROCESS_BY_ID[id].requires;
  return [r.worktree ? "Worktree" : "", r.writesCode ? "Writes code" : "", r.testCommand ? "Needs test command" : "", r.runOnce || r.unique ? "Runs once" : ""].filter(Boolean);
}

/** "Needs a, b" / "Produces a, b" for a picker row; "" when there is nothing to say. */
export function needsText(id: ProcessId): string {
  const n = PROCESS_BY_ID[id].needs;
  return n.length ? `Needs ${n.map((x) => x.artifact.toLowerCase() + (x.hard ? "" : " (optional)")).join(", ")}` : "";
}
export function producesText(id: ProcessId): string {
  const p = PROCESS_BY_ID[id].produces;
  return p.length ? `Produces ${p.map((x) => x.toLowerCase()).join(", ")}` : "";
}

/** Why "Run stage" must not run this step alone: it may edit the project and the loop has no worktree to roll that back. Null = allowed. */
export function runStageRefusal(loop: LoopDefinition, stage: LoopStage): string | null {
  const p = procOf(stage);
  const r = p ? PROCESS_BY_ID[p].requires : undefined;
  const edits = p === "custom.skill" || r?.worktree === true || r?.writesCode === true;
  // "Run stage" has no worktree of its own (it runs in the project's working tree), so an editing step never runs there.
  if (!edits) return null;
  return loopRunsInWorktree(loop, false)
    ? `“${stage.name}” can edit the project, and Run stage would do that in your working tree. Use ▶ Run: the loop runs it on its own branch.`
    : `“${stage.name}” can edit the project, so it only runs in an isolated worktree. Turn on “Always run in an isolated worktree” for this loop and use ▶ Run.`;
}

/**
 * Re-derives a step's stored process after an edit that changes what the step IS (its test or graph operation, its skill,
 * its check). The derivation is `processOf`, which maps a known catalog skill to its process (so picking
 * skills/refactor-apply on a custom skill step makes it Refactor apply) and anything else to custom.skill. Name and
 * command edits do not call this: renaming a step never changes its identity. Mutates `s`.
 */
export function reprocess(s: LoopStage): void {
  // Re-derives from what the step is now, not from the id it stored before the edit: that id is exactly what the edit may have changed.
  const p = processOf(s);
  if (p) s.process = p; else delete s.process;
}
