import { test } from "node:test";
import assert from "node:assert/strict";
import { decodePlan, MAX_PLAN_STEPS, PLAN_SCHEMA } from "../native/controller/plan.ts";

const data = { type: "data", title: "t", key: "loop.schedule", value: { cron: "0 2 * * *" } };
const run = { type: "run", title: "t", target: { kind: "loop", loopId: "regression" } };

test("decodes a plan of both step types", () => {
  assert.deepEqual(decodePlan({ summary: "s", steps: [data, run] }), { summary: "s", steps: [data, run] });
});
test("rejects what is not a plan", () => {
  for (const bad of [null, {}, { summary: "s" }, { summary: "s", steps: [{ type: "shell", title: "t" }] },
    { summary: "s", steps: [{ type: "run", title: "t", target: { kind: "loop" } }] },
    { summary: "s", steps: [{ type: "data", title: "t", key: "", value: 1 }] },
    { summary: "s", steps: Array(MAX_PLAN_STEPS + 1).fill(data) }]) assert.equal(decodePlan(bad), null);
});
test("drops fields the plan type does not have", () => {
  const p = decodePlan({ summary: "s", steps: [{ ...run, approve: true, target: { ...run.target, token: "x" } }] });
  assert.deepEqual(p.steps[0], run);
});
test("the schema fits the agent-run limit", () => {
  assert.equal(PLAN_SCHEMA.type, "object");
  assert.ok(JSON.stringify(PLAN_SCHEMA).length <= 16384);
});
