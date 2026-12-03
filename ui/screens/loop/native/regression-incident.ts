// A Loop run that ended on a failing check (a Regression sweep or a shell step such as `make test`) is a signal for
// Self-Heal, but only when the Loop ran on the app's own source checkout: Self-Heal fixes the app, so a failing test in
// any other project is not its incident. The caller decides that; this builds the report.
import type { LoopRunOutcome } from "./runner.ts";

const OUTPUT_TAIL = 2000;
const CHECK_KINDS: ReadonlySet<string> = new Set(["regressionSweep", "shellCommand"]);

export interface RegressionIncident {
  /** Stable per loop and step, so the same failing check is one incident whose count grows. */
  message: string;
  /** The end of the failing step's output: test tools print the failure last. */
  stack: string;
}

/** The incident for a run a failing check ended, or null (passed, cancelled, halted, errored, or failed elsewhere). */
export function regressionIncident(loopName: string, outcome: LoopRunOutcome): RegressionIncident | null {
  if (outcome.passed || outcome.cancelled || outcome.blocked || outcome.errored) return null;
  const stage = outcome.failedStage;
  if (!stage || !CHECK_KINDS.has(stage.kind)) return null;
  const last = [...outcome.stages].reverse().find((s) => s.stage.id === stage.id && !s.ok);
  return {
    message: `Loop "${loopName}": the check "${stage.name}" failed`,
    stack: (last?.output ?? outcome.statusSummary).slice(-OUTPUT_TAIL),
  };
}
