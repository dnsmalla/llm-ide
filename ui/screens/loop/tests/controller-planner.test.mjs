import { test } from "node:test";
import assert from "node:assert/strict";
import { planOnce, plannerMessage, PLANNER_TIMEOUT_MS } from "../native/controller/planner.ts";
import { PLAN_SCHEMA, MAX_GOAL_CHARS } from "../native/controller/plan.ts";
import { DATA_KEYS } from "../native/controller/key-table.ts";
import { initialProjectStore } from "../native/templates.ts";
import { PROMPTS } from "../../tasks/prompts.generated.ts";

const base = initialProjectStore("npm test");
const factoryLoop = base.loops.find((l) => l.defaultKey === "factory");
const testLoop = { ...structuredClone(base.loops.find((l) => l.defaultKey === "test")), id: "testLoop", name: "Tests" };
const humanLoop = {
  ...structuredClone(base.loops.find((l) => l.defaultKey === "test")),
  id: "humanLoop",
  name: "Human checks",
  config: { ...structuredClone(testLoop.config), reviewMode: "human" },
};

const world = {
  loops: [factoryLoop, testLoop, humanLoop],
  taskIds: new Set(["review.code"]),
  validCron: (cron) => cron.trim().split(/\s+/).length === 5,
  hostAvailable: true,
  loopApproved: new Map([[factoryLoop.id, true], [testLoop.id, true], [humanLoop.id, false]]),
  factoryLoop,
};

/** A fake core client that records each request and answers with `reply`, or throws it when it is an Error. */
function fakeCore(reply) {
  const core = {
    calls: [],
    request: async (path, opts) => {
      core.calls.push({ path, opts });
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  return core;
}

function input(over = {}) {
  return {
    goal: "night checks",
    world,
    keys: DATA_KEYS,
    current: {},
    problems: [],
    repoRoot: "/repo",
    remainingUsd: 2,
    signal: new AbortController().signal,
    ...over,
  };
}

test("the request is read-only, schema-bound and capped", async () => {
  const core = fakeCore({ structured: { summary: "s", steps: [] }, usage: { costUsd: 0.2 }, ran: true });
  const r = await planOnce(input({ remainingUsd: 3 }), core);
  const body = core.calls[0].opts.body;
  assert.equal(core.calls[0].path, "/kb/loop/agent-run");
  assert.equal(core.calls[0].opts.method, "POST");
  assert.ok(core.calls[0].opts.timeoutMs >= PLANNER_TIMEOUT_MS, "the transport waits as long as the agent may run");
  assert.equal(body.readOnly, true);
  assert.equal(body.role, "plan");
  assert.deepEqual(body.outputSchema, PLAN_SCHEMA);
  assert.equal(body.remainingRunUsd, 3);
  assert.equal(body.timeoutMs, PLANNER_TIMEOUT_MS);
  assert.equal(body.repoRoot, "/repo");
  assert.equal(body.skills, undefined);
  assert.equal(body.model, undefined);
  assert.equal(body.provider, undefined);
  assert.deepEqual(r, { plan: { summary: "s", steps: [] }, costUsd: 0.2 });
});

test("an answer that is not a plan is null with a reason", async () => {
  const r = await planOnce(input(), fakeCore({ structured: { steps: "no" }, usage: { costUsd: 0.1 } }));
  assert.equal(r.plan, null);
  assert.equal(r.costUsd, 0.1);
  assert.equal(r.error, "The planner did not return a plan.");
});

test("a failed call is a reply, not a throw", async () => {
  const r = await planOnce(input(), fakeCore(new Error("link lost")));
  assert.equal(r.plan, null);
  assert.equal(r.costUsd, 0);
  assert.match(r.error, /link lost/);
});

test("no core call is made when the cost limit is reached", async () => {
  const core = fakeCore({ structured: { summary: "s", steps: [] } });
  for (const remainingUsd of [0, -1, Number.NaN]) {
    const r = await planOnce(input({ remainingUsd }), core);
    assert.deepEqual(r, { plan: null, costUsd: 0, error: "The cost limit is reached." });
  }
  assert.equal(core.calls.length, 0);
});

test("the message carries the goal, the lists and the last problems", () => {
  const m = plannerMessage(input({
    current: { "loop.schedule": { cron: "" } },
    problems: [{ step: 2, reason: "vault.apiKey is never set by the controller." }],
  }));
  for (const part of ["night checks", "loop.schedule", "routing.tiers", "review.code", "step 2", "never set"]) {
    assert.ok(m.includes(part), part);
  }
  assert.ok(m.startsWith(PROMPTS["controller.plan"]), "the prompt frame comes first");
});

test("the message lists each loop with its approval and review mode, and never lists the Factory loop as a loop", () => {
  const lines = plannerMessage(input()).split("\n");
  const loopLine = (id) => lines.find((line) => line.startsWith(`- ${id} (`));
  assert.match(loopLine(testLoop.id), /approved$/);
  assert.ok(loopLine(testLoop.id).includes("approved") && !loopLine(testLoop.id).includes("not approved"));
  assert.match(loopLine(humanLoop.id), /not approved, human review$/);
  assert.equal(loopLine(factoryLoop.id), undefined, "the Factory loop is not in the loop list");
  assert.ok(lines.some((line) => line.includes("Factory loop") && line.includes("approved")));
});

test("a goal longer than the cap is cut", () => {
  const m = plannerMessage(input({ goal: "x".repeat(10000) }));
  assert.ok(m.includes("x".repeat(MAX_GOAL_CHARS)));
  assert.ok(!m.includes("x".repeat(MAX_GOAL_CHARS + 1)));
});

test("a problem for the whole plan is listed as plan, not as a step", () => {
  const m = plannerMessage(input({ problems: [{ step: 0, reason: "too many steps." }] }));
  assert.ok(m.includes("plan: too many steps."));
});
