import { test } from "node:test";
import assert from "node:assert/strict";
import { regressionIncident } from "../native/regression-incident.ts";
import type { LoopRunOutcome } from "../native/runner.ts";
import type { LoopStage } from "../native/model.ts";

const stage = (kind: string, name = "Tests"): LoopStage => ({ id: "s1", name, kind } as unknown as LoopStage);
const outcome = (over: Partial<LoopRunOutcome>): LoopRunOutcome => ({ passed: false, iterationsUsed: 1, stages: [], iterations: [], failedStage: null, statusSummary: "tests failed", ...over });

test("a run ended by a failing check becomes one incident with the end of that step's output", () => {
  const s = stage("shellCommand");
  const long = `${"x".repeat(3000)}\nnot ok 7 - extension/tests/a.test.mjs`;
  const inc = regressionIncident("Regression", outcome({ failedStage: s, stages: [{ stage: s, ok: true, output: "earlier pass" }, { stage: s, ok: false, output: long }] }));
  assert.equal(inc?.message, 'Loop "Regression": the check "Tests" failed');
  assert.equal(inc?.stack.length, 2000);
  assert.ok(inc?.stack.endsWith("not ok 7 - extension/tests/a.test.mjs"));
  assert.equal(regressionIncident("Regression", outcome({ failedStage: stage("regressionSweep") }))?.stack, "tests failed", "no output: the summary");
});

test("a pass, a cancel, a halt, an agent error and a failed non-check step are not incidents", () => {
  const s = stage("shellCommand");
  assert.equal(regressionIncident("L", outcome({ passed: true, failedStage: null })), null);
  for (const flag of ["cancelled", "blocked", "errored"] as const) assert.equal(regressionIncident("L", outcome({ failedStage: s, [flag]: true })), null, flag);
  assert.equal(regressionIncident("L", outcome({ failedStage: stage("skill") })), null);
  assert.equal(regressionIncident("L", outcome({ failedStage: null })), null);
});
