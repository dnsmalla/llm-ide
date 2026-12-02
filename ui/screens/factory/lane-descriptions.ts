// The one-line description under each lane title on the Factory and Loop boards. A step is described by its stage's
// defaultKey, then its built-in id, then its exact name, then its kind, so a renamed step keeps its description when its
// key or kind is still known. A step nothing matches gets no description line at all, rather than a guess.

/** The fields a lane description is looked up by; a Factory step has no kind of its own, so it passes "". */
export interface StageLike { id?: string; defaultKey?: string | null; name: string; kind: string }

/** The special lanes: Backlog, Waiting for you, Done. Keyed by the lane id. */
export const LANE_DESCRIPTIONS: Readonly<Record<"backlog" | "waiting" | "done", string>> = {
  backlog: "Issues and work items waiting to start.",
  waiting: "Runs held for your approval before they ship.",
  done: "Finished runs and their results.",
};

/** Keys are a stage's defaultKey or its built-in id; one row can cover several keys. */
const KEYED_ROWS: readonly (readonly [readonly string[], string])[] = [
  [["regression"], "Re-runs every saved check to catch anything that broke again."],
  [["regression-test", "test", "refactor-test"], "Runs the project's tests."],
  [["test-structure", "refactor-structure"], "Finds where the tests live and how they run."],
  [["test-setup", "refactor-setup"], "Creates a minimal test layout when none exists."],
  [["test-structure-check", "refactor-structure-check"], "Confirms the test layout is in place."],
  [["test-map", "refactor-test-map"], "Maps which functions have tests and which do not."],
  [["test-write"], "Writes tests for the next untested step of the plan."],
  [["refactor-test-write"], "Adds tests for the code the next batch will change."],
  [["test-ledger", "refactor-ledger"], "Records which tests pass and which fail."],
  [["test-map-check"], "Re-checks the test map after the new tests."],
  [["test-prune"], "Removes duplicate and dead tests."],
  [["plan-structure-index"], "Refreshes the index of plans, folders and files."],
  [["plan-director"], "Merges every plan into one master plan."],
  [["plan-check"], "Checks that the master plan is complete and valid."],
  [["refactor-graph"], "Builds the graph of modules and their imports."],
  [["refactor-plan"], "Writes the batched refactor plan."],
  [["refactor-plan-check"], "Checks that the refactor plan is valid."],
  [["refactor-test-baseline"], "Runs the tests before any change, as the baseline."],
  [["refactor-apply"], "Applies the next refactor batch."],
  [["refactor-conform"], "Fixes any coding-rule break the batch introduced."],
  [["refactor-graph-check"], "Confirms the code graph is still sound."],
  [["doc-index"], "Maps code areas to documentation pages."],
  [["doc-writer"], "Writes or updates each documentation page."],
  [["doc-check"], "Checks that every doc citation points at real code."],
  [["factory/setup"], "Prepares the worktree and installs dependencies."],
  [["factory/intake"], "Checks the work item against the code and specs."],
  [["factory/intake-gate"], "Stops when the item needs a decision first."],
  [["factory/plan"], "Writes the implementation plan."],
  [["factory/implement"], "Makes the code change."],
  [["factory/verify"], "Runs the checks and tests on the change."],
  [["factory/review"], "Reviews the change against the task and the plan."],
  [["factory/review-gate"], "Stops when the review asks for changes."],
];

const BY_KEY: ReadonlyMap<string, string> = new Map(
  KEYED_ROWS.flatMap(([keys, text]) => keys.map((key) => [key, text] as const)),
);

/** Steps matched by their exact name (a step with no key, like the user's own "Lint" shell step). */
const BY_NAME: ReadonlyMap<string, string> = new Map([["Lint", "Checks code style and auto-fixes what it can."]]);

const BY_KIND: ReadonlyMap<string, string> = new Map([
  ["shellCommand", "Runs a command and checks that it succeeds."],
  ["skill", "An agent step that works on the project."],
  ["artifactCheck", "Checks the file the previous step wrote."],
  ["testMap", "Checks the project's tests."],
  ["testPrune", "Removes duplicate and dead tests."],
  ["regressionSweep", "Re-runs every saved check."],
  ["codeGraph", "Builds the graph of modules and their imports."],
  ["incidentTriage", "Sorts new incidents."],
  ["sdkSurfaceDiff", "Compares the SDK's public surface."],
]);

/** The description of a process step, or "" when nothing matches (the lane then shows no description line). */
export function stageDescription(stage: StageLike): string {
  for (const key of [stage.defaultKey, stage.id]) {
    const hit = key ? BY_KEY.get(key) : undefined;
    if (hit !== undefined) return hit;
  }
  return BY_NAME.get(stage.name) ?? BY_KIND.get(stage.kind) ?? "";
}
