// The Refactoring loop's several-batches-per-run driver: the shared step driver (step-driver.ts) with the refactor recipe.
// Batches depend on each other, so one blocked batch ends the run.
import type { LoopEngineConfig, LoopStage } from "./model.ts";
import type { ProcessId } from "./processes.ts";
import type { LoopRunOutcome, RunnerDeps } from "./runner.ts";
import { nextTodo, runSteps, splitPhases, type StepDriverOpts, type StepRecipe } from "./step-driver.ts";

export type RefactorBatchOpts = StepDriverOpts;

export const REFACTOR_RECIPE: StepRecipe = {
  prefix: "R",
  planning: new Set<ProcessId>(["test.structure", "test.setup", "test.structure-check", "graph.snapshot", "test.map", "refactor.plan", "check.refactor-plan"]),
  steps: new Set<ProcessId>(["refactor.test-write", "shell.test-baseline", "refactor.apply", "refactor.conform", "shell.test", "test.ledger", "graph.verify"]),
  applyProcess: "refactor.apply",
  baselineProcesses: ["shell.test-baseline", "shell.test"],
  baselineStageProcess: "shell.test-baseline",
  limitOf: (c) => c.refactorBatchesPerRun,
  noun: "batch", nouns: "batches", doneWord: "applied", blockById: false, blockedStreak: 0,
  // A whole-repository plan holds one area at a time: when its batches are used up the planner opens the next area.
  replanWhenDone: true,
};

/** Splits the stages into the planning phase and the batch phase by process (see `splitPhases`). */
export const splitRefactorPhases = (stages: readonly LoopStage[]) => splitPhases(REFACTOR_RECIPE, stages);

/** The first `(status: todo)` batch in the plan, or null. */
export const nextTodoBatch = (plan: string | null) => nextTodo(REFACTOR_RECIPE, plan);

export const runRefactorBatches = (config: LoopEngineConfig, deps: RunnerDeps, opts: RefactorBatchOpts): Promise<LoopRunOutcome> => runSteps(REFACTOR_RECIPE, config, deps, opts);
