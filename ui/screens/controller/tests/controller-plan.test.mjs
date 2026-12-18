import { test } from "node:test";
import assert from "node:assert/strict";
import { decodePlan, MAX_PLAN_STEPS, PLAN_SCHEMA } from "../engine/plan.ts";

const data = { type: "data", title: "t", key: "ui.prefs", value: { theme: "dark" } };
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

test("decodes an agent step and keeps its prompt; the check, not the decoder, refuses an empty or long one", () => {
  const agent = { type: "run", title: "Circle", target: { kind: "agent", prompt: "Make a 3D circle in Blender." } };
  assert.deepEqual(decodePlan({ summary: "s", steps: [agent] }), { summary: "s", steps: [agent] });
  const empty = { type: "run", title: "t", target: { kind: "agent", prompt: "" } };
  assert.deepEqual(decodePlan({ summary: "s", steps: [empty] }).steps[0], empty);
  assert.equal(decodePlan({ summary: "s", steps: [{ type: "run", title: "t", target: { kind: "agent" } }] }), null);
});
test("the agent kind is in the plan schema", () => {
  const target = PLAN_SCHEMA.properties.steps.items.properties.target;
  assert.ok(target.properties.kind.enum.includes("agent"));
  assert.equal(target.properties.prompt.type, "string");
});

const mergeTarget = (url) => ({ type: "run", title: "m", target: { kind: "merge", url } });

test("merge: decodes a merge step with an MR/PR url", () => {
  const step = mergeTarget("https://github.com/o/r/pull/5");
  assert.deepEqual(decodePlan({ summary: "s", steps: [step] }), { summary: "s", steps: [step] });
});

test("merge: a merge target without a non-empty string url is not a plan", () => {
  for (const target of [{ kind: "merge" }, { kind: "merge", url: "" }, { kind: "merge", url: 5 }]) {
    assert.equal(decodePlan({ summary: "s", steps: [{ type: "run", title: "t", target }] }), null);
  }
});

test("merge: the plan schema offers the merge kind and a url field", () => {
  const target = PLAN_SCHEMA.properties.steps.items.properties.target;
  assert.ok(target.properties.kind.enum.includes("merge"));
  assert.deepEqual(target.properties.url, { type: "string" });
  assert.ok(JSON.stringify(PLAN_SCHEMA).length <= 16384);
});
