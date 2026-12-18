import { test } from "node:test";
import assert from "node:assert/strict";
import { runController } from "../engine/run.ts";
import { decodeRecord } from "../engine/record.ts";
import { initialProjectStore } from "#loop-core/templates.ts";
import { MAX_CHANGE_VALUE_CHARS, MAX_LOG_LINES } from "../engine/record.ts";

const base = initialProjectStore("npm test");
const testLoopId = base.loops.find((l) => l.defaultKey === "test").id;
const WORLD = {
  loops: base.loops,
  taskIds: new Set(["review.code"]),
  validCron: (cron) => cron.trim().split(/\s+/).length === 5,
  hostAvailable: true,
  loopFile: "ok",
  routing: { tiers: { cheap: { provider: "anthropic", model: "m" } }, features: {} },
  loopApproved: new Map(base.loops.map((l) => [l.id, true])),
  factoryLoop: base.loops.find((l) => l.defaultKey === "factory") ?? null,
};

const plan = (...steps) => ({ summary: "s", steps });
const dataStep = (key, value) => ({ type: "data", title: "d", key, value });
const runLoop = (loopId) => ({ type: "run", title: "t", target: { kind: "loop", loopId } });
const input = (over = {}) => ({
  id: "run-1",
  goal: "tidy the project",
  projectRoot: "/p",
  limits: { minutes: 120, usd: 10 },
  signal: new AbortController().signal,
  ...over,
});

/** Fake ControllerDeps. `plans` are ControllerPlan objects (null = a planner that gave no plan), `outcomes` the
 * startTarget replies (default ok). Each `k.*` key in a plan is a fake over `stored`; `writes` logs every write
 * call, and a write to an id in `dropWrites` does not store. */
function deps(opts = {}) {
  const stored = new Map(Object.entries(opts.stored ?? {}));
  const dropWrites = new Set(opts.dropWrites ?? []);
  const normals = opts.normal ?? {};
  const plans = [...(opts.plans ?? [])];
  const outcomes = [...(opts.outcomes ?? [])];
  const verdicts = [...(opts.verdicts ?? [])];
  const ids = new Set([
    ...stored.keys(),
    ...plans.filter(Boolean).flatMap((p) => p.steps.filter((s) => s.type === "data").map((s) => s.key)),
  ]);
  let saveNumber = 0;
  function fakeKey(id) {
    return {
      id,
      describe: id,
      example: 1,
      check: () => null,
      ...(normals[id] ? { normal: normals[id] } : {}),
      read: async () => (stored.has(id) ? stored.get(id) : null),
      write: async (_env, value) => {
        d.writes.push([id, value]);
        if (!dropWrites.has(id)) stored.set(id, value);
      },
    };
  }
  const d = {
    planCalls: [],
    verifyCalls: [],
    contexts: [],
    started: [],
    writes: [],
    saves: [],
    keyEnv: {},
    now: () => new Date("2026-12-08T00:00:00.000Z"),
    keys: [...ids].map(fakeKey),
    world: async () => WORLD,
    async plan(goal, world, problems, remainingUsd, signal, again) {
      d.planCalls.push({ goal, problems, remainingUsd, again });
      if (!plans.length) return { plan: null, costUsd: 0, error: "no plan left" };
      const next = plans.shift();
      if (next === null) return { plan: null, costUsd: 0, error: "The planner failed." };
      return { plan: next, costUsd: 0 };
    },
    async verify(goal, summary, steps, remainingUsd) {
      d.verifyCalls.push({ goal, summary, steps, remainingUsd });
      return verdicts.shift() ?? { verdict: { met: true, reason: "Looks right." }, costUsd: 0 };
    },
    async startTarget(target, signal, step) {
      d.started.push(target);
      d.contexts.push(step);
      if (opts.onStart) opts.onStart();
      return outcomes.shift() ?? { ok: true, note: "" };
    },
    async save(record) {
      saveNumber += 1;
      if (saveNumber === opts.failSaveAt) throw new Error("disk full");
      d.saves.push(record);
    },
    onChange() {},
  };
  return d;
}

test("a key's canonical form is what is written and compared", async () => {
  // A fake key whose normal() upper-cases a string, whose write stores what it is given.
  const d = deps({ plans: [plan(dataStep("k.norm", "abc"))], normal: { "k.norm": (v) => String(v).toUpperCase() } });
  const r = await runController(input(), d);
  assert.equal(r.status, "passed");
  assert.deepEqual(d.writes, [["k.norm", "ABC"]]);
  assert.equal(r.changes[0].after, "ABC");
  assert.equal(r.plan.steps[0].value, "abc");
});

test("runs the steps in order and records each change", async () => {
  const d = deps({ plans: [plan(dataStep("k.a", 1), runLoop(testLoopId), dataStep("k.b", 2))] });
  const r = await runController(input(), d);
  assert.equal(r.status, "passed");
  assert.deepEqual(r.steps.map((s) => s.status), ["done", "done", "done"]);
  assert.deepEqual(r.changes.map((c) => [c.step, c.key, c.before, c.after]), [[1, "k.a", null, 1], [3, "k.b", null, 2]]);
  assert.equal(d.saves.length, 7, "start, plan, each change saved before its write (2), after step 1, after step 2, end");
  assert.equal(d.saves.at(-1).status, "passed");
  assert.ok(d.saves.at(-1).endedAt);
  assert.ok(r.log.length >= 7);
});

test("an invalid plan gets one more try, then the run is refused and nothing is written", async () => {
  const bad = plan(dataStep("vault.apiKey", "x"));
  const d = deps({ plans: [bad, bad] });
  const r = await runController(input(), d);
  assert.equal(r.status, "refused");
  assert.equal(d.planCalls.length, 2);
  assert.equal(d.planCalls[1].problems.length, 1);
  assert.deepEqual(d.writes, []);
  assert.deepEqual(d.started, []);
  assert.equal(d.saves.length, 2, "saved at the start and at the end");
  assert.equal(d.saves.at(-1).status, "refused");
});

test("the second try can fix the plan", async () => {
  const r = await runController(input(), deps({ plans: [plan(dataStep("vault.apiKey", "x")), plan(dataStep("k.a", 1))] }));
  assert.equal(r.status, "passed");
});

test("a plan with no steps ends as nothing to run, not as a refusal", async () => {
  assert.equal((await runController(input(), deps({ plans: [plan()] }))).status, "nothing");
});

test("a planner that gives no plan refuses the run with its error", async () => {
  const d = deps({ plans: [null] });
  const r = await runController(input(), d);
  assert.equal(r.status, "refused");
  assert.equal(r.summary, "The planner failed.");
  assert.equal(r.plan, null);
  assert.equal(d.planCalls.length, 1);
});

test("the first failed step ends the run", async () => {
  const d = deps({ plans: [plan(dataStep("k.a", 1), runLoop(testLoopId), dataStep("k.b", 2))], outcomes: [{ ok: false, note: "The loop failed." }] });
  const r = await runController(input(), d);
  assert.equal(r.status, "failed");
  assert.equal(r.summary, "Step 2 failed: The loop failed.");
  assert.deepEqual(r.steps.map((s) => s.status), ["done", "failed", "notRun"]);
  assert.equal(r.changes.length, 1);
  assert.equal(d.planCalls.length, 2, "the planner was asked once more, and had no plan");
});

test("a write that does not read back is put back and fails the step", async () => {
  const d = deps({ plans: [plan(dataStep("k.drop", 5))], dropWrites: ["k.drop"], stored: { "k.drop": 1 } });
  const r = await runController(input(), d);
  assert.equal(r.steps[0].status, "failed");
  assert.deepEqual(r.changes, []);
  assert.deepEqual(d.writes.at(-1), ["k.drop", 1]);
});

test("a value too large to record for Revert is never written", async () => {
  const d = deps({ plans: [plan(dataStep("k.big", "x".repeat(MAX_CHANGE_VALUE_CHARS + 1)))], stored: { "k.big": 1 } });
  const r = await runController(input(), d);
  assert.equal(r.steps[0].status, "failed");
  assert.deepEqual(r.changes, []);
  assert.equal(d.writes.length, 0);
});

test("a write that stores and then throws is put back, and the step fails with the error's message", async () => {
  const stored = new Map([["k.t", 1]]);
  const key = {
    id: "k.t",
    describe: "t",
    example: 1,
    check: () => null,
    read: async () => (stored.has("k.t") ? stored.get("k.t") : null),
    write: async (_env, value) => {
      stored.set("k.t", value);
      if (value === 5) throw new Error("disk went away");
    },
  };
  const d = { ...deps({ plans: [plan(dataStep("k.t", 5))] }), keys: [key] };
  const r = await runController(input(), d);
  assert.equal(stored.get("k.t"), 1);
  assert.equal(r.steps[0].status, "failed");
  assert.equal(r.steps[0].note, "disk went away");
  assert.deepEqual(r.changes, []);
});

test("a failed put-back is appended to the note and the log, never thrown", async () => {
  const stored = new Map([["k.t", 1]]);
  const key = {
    id: "k.t",
    describe: "t",
    example: 1,
    check: () => null,
    read: async () => (stored.has("k.t") ? stored.get("k.t") : null),
    write: async (_env, value) => {
      stored.set("k.t", value);
      throw new Error(value === 5 ? "disk went away" : "cannot restore");
    },
  };
  const d = { ...deps({ plans: [plan(dataStep("k.t", 5))] }), keys: [key] };
  const r = await runController(input(), d);
  assert.equal(r.status, "failed");
  assert.equal(r.steps[0].status, "failed");
  assert.match(r.steps[0].note, /disk went away/);
  assert.match(r.steps[0].note, /cannot restore/);
  assert.ok(r.log.some((line) => line.includes("cannot restore")));
  assert.deepEqual(r.changes, []);
});

test("Stop ends the run where it is", async () => {
  const ac = new AbortController();
  const d = deps({ plans: [plan(runLoop(testLoopId), dataStep("k.a", 1))], onStart: () => ac.abort("stop") });
  const r = await runController(input({ signal: ac.signal }), d);
  assert.equal(r.status, "stopped");
  assert.equal(r.steps[1].status, "notRun");
});

test("the time limit and the cost limit end the run as limit", async () => {
  const ac = new AbortController();
  const timed = await runController(input({ signal: ac.signal }), deps({ plans: [plan(runLoop(testLoopId), dataStep("k.a", 1))], onStart: () => ac.abort("limit") }));
  assert.equal(timed.status, "limit");
  const cost = await runController(input({ limits: { minutes: 60, usd: 1 } }), deps({ plans: [plan(runLoop(testLoopId), dataStep("k.a", 1))], outcomes: [{ ok: true, note: "", costUsd: 1.5 }] }));
  assert.equal(cost.status, "limit");
  assert.equal(cost.steps[1].status, "notRun");
});

test("a record that cannot be saved ends the run", async () => {
  const d = deps({ plans: [plan(dataStep("k.a", 1), dataStep("k.b", 2))], failSaveAt: 4 });
  const r = await runController(input(), d);
  assert.equal(r.status, "failed");
  assert.deepEqual(d.writes.map((w) => w[0]), ["k.a"]);
  assert.ok(r.log.includes("The record could not be saved: disk full"), "the save failure is in the log");
});

test("a change is saved in the record before it is written; if that save fails nothing is written", async () => {
  const ok = deps({ plans: [plan(dataStep("k.a", 1))] });
  await runController(input(), ok);
  assert.deepEqual(ok.saves[2].changes.map((c) => [c.key, c.after]), [["k.a", 1]], "listed for Revert before the write");
  const d = deps({ plans: [plan(dataStep("k.a", 1))], failSaveAt: 3 });
  const r = await runController(input(), d);
  assert.equal(r.status, "failed");
  assert.deepEqual(d.writes, []);
  assert.deepEqual(r.changes, []);
});

test("a step that fails while the run is stopped ends the run as stopped", async () => {
  const ac = new AbortController();
  const d = deps({
    plans: [plan(runLoop(testLoopId), dataStep("k.a", 1))],
    onStart: () => ac.abort("stop"),
    outcomes: [{ ok: false, note: "Stopped." }],
  });
  const r = await runController(input({ signal: ac.signal }), d);
  assert.equal(r.status, "stopped");
  assert.equal(r.steps[0].status, "failed");
  assert.equal(r.steps[1].status, "notRun");
});

test("a step that fails while the run is limited ends the run as limit", async () => {
  const ac = new AbortController();
  const d = deps({
    plans: [plan(runLoop(testLoopId), dataStep("k.a", 1))],
    onStart: () => ac.abort("limit"),
    outcomes: [{ ok: false, note: "Stopped." }],
  });
  const r = await runController(input({ signal: ac.signal }), d);
  assert.equal(r.status, "limit");
  assert.equal(r.steps[0].status, "failed");
  assert.equal(r.steps[1].status, "notRun");
});

test("a step that throws while the run is stopped ends the run as stopped", async () => {
  const ac = new AbortController();
  const d = deps({ plans: [plan(runLoop(testLoopId), dataStep("k.a", 1))] });
  d.startTarget = async () => {
    ac.abort("stop");
    throw new Error("AbortError");
  };
  const r = await runController(input({ signal: ac.signal }), d);
  assert.equal(r.status, "stopped");
  assert.equal(r.steps[0].status, "failed");
});

test("a planner that aborts the run and gives no plan ends it as stopped, with no step run", async () => {
  const ac = new AbortController();
  const d = deps({ plans: [plan(runLoop(testLoopId))] });
  d.plan = async () => {
    ac.abort("stop");
    return { plan: null, costUsd: 0, error: "aborted" };
  };
  const r = await runController(input({ signal: ac.signal }), d);
  assert.equal(r.status, "stopped");
  assert.deepEqual(d.started, []);
});

test("a planner that aborts the run and throws ends it as stopped", async () => {
  const ac = new AbortController();
  const d = deps({ plans: [plan(runLoop(testLoopId))] });
  d.plan = async () => {
    ac.abort("stop");
    throw new Error("aborted");
  };
  const r = await runController(input({ signal: ac.signal }), d);
  assert.equal(r.status, "stopped");
});

test("the last record given to onChange is the final one", async () => {
  const d = deps({ plans: [plan(dataStep("k.a", 1))] });
  let last = null;
  d.onChange = (record) => {
    last = record;
  };
  const r = await runController(input(), d);
  assert.equal(last.status, "passed");
  assert.ok(last.endedAt);
  assert.equal(last.endedAt, r.endedAt);
});

test("the planner is told the budget left, less the cost of its earlier reply", async () => {
  const d = deps({ plans: [plan(dataStep("vault.apiKey", "x")), plan(dataStep("k.a", 1))] });
  const planOnce = d.plan;
  d.plan = async (...args) => ({ ...(await planOnce(...args)), costUsd: 0.25 });
  await runController(input(), d);
  assert.equal(d.planCalls[0].remainingUsd, 10);
  assert.equal(d.planCalls[1].remainingUsd, 10 - 0.25);
});

test("the log keeps only the newest MAX_LOG_LINES lines", async () => {
  const steps = Array.from({ length: 260 }, () => runLoop(testLoopId));
  const r = await runController(input(), deps({ plans: [plan(...steps)] }));
  assert.equal(r.status, "passed");
  assert.equal(r.log.length, MAX_LOG_LINES);
  assert.equal(r.log.at(-1), "All 260 steps finished.");
});

test("changing the records given to save or onChange does not change the returned record", async () => {
  const d = deps({ plans: [plan(dataStep("k.a", 1))] });
  const tamper = (record) => {
    record.status = "stopped";
    record.log.push("tampered");
    record.changes.push({});
  };
  d.save = async (record) => tamper(record);
  d.onChange = tamper;
  const r = await runController(input(), d);
  assert.equal(r.status, "passed");
  assert.ok(!r.log.includes("tampered"));
  assert.equal(r.changes.length, 1);
});

test("a changed value whose put-back also fails is listed as a change so it can be reverted", async () => {
  const stored = new Map([["k.t", 1]]);
  const key = {
    id: "k.t",
    describe: "t",
    example: 1,
    check: () => null,
    read: async () => (stored.has("k.t") ? stored.get("k.t") : null),
    write: async (_env, value) => {
      if (value === 1) throw new Error("cannot restore");
      stored.set("k.t", value);
      throw new Error("disk went away");
    },
  };
  const d = { ...deps({ plans: [plan(dataStep("k.t", 5))] }), keys: [key] };
  const r = await runController(input(), d);
  assert.equal(r.steps[0].status, "failed");
  assert.match(r.steps[0].note, /could not be put back/);
  assert.equal(r.changes.length, 1);
  assert.equal(r.changes[0].before, 1);
  assert.equal(r.changes[0].after, stored.get("k.t"));
});

test("a value with nothing before it and no remove is listed as a change when its write lands and throws", async () => {
  const stored = new Map();
  const key = {
    id: "k.n",
    describe: "n",
    example: 1,
    check: () => null,
    read: async () => (stored.has("k.n") ? stored.get("k.n") : null),
    write: async (_env, value) => {
      stored.set("k.n", value);
      throw new Error("disk went away");
    },
  };
  const d = { ...deps({ plans: [plan(dataStep("k.n", 5))] }), keys: [key] };
  const r = await runController(input(), d);
  assert.equal(r.steps[0].status, "failed");
  assert.equal(r.changes.length, 1);
  assert.equal(r.changes[0].before, null);
  assert.equal(r.changes[0].after, 5);
});

test("a refusal is summarised by the first problem, and an earlier try's problems do not outlive a later try", async () => {
  const bad = plan(dataStep("vault.apiKey", "x"));
  const r = await runController(input(), deps({ plans: [bad, bad] }));
  assert.equal(r.summary, "Step 1: vault.apiKey is never set by the controller.");
  const d = deps({ plans: [bad, plan()] });
  const later = await runController(input(), d);
  assert.equal(later.status, "nothing");
  assert.deepEqual(later.problems, []);
});

test("a refusal only for a loop's approval names the loop to approve", async () => {
  const loop = base.loops.find((l) => l.id === testLoopId);
  const d = deps({ plans: [plan(runLoop(testLoopId)), plan(runLoop(testLoopId))] });
  d.world = async () => ({ ...WORLD, loopApproved: new Map([[testLoopId, false]]), loopApprovalFault: new Map([[testLoopId, "never"]]) });
  const r = await runController(input(), d);
  assert.equal(r.status, "refused");
  assert.equal(r.summary, `Approve the loop "${loop.name}" on the Loop page, then run again.`);
  assert.equal(r.problems[0].loopId, testLoopId);
  assert.equal(r.problems[0].approval, true);
});

test("a planning call that spends the cost limit ends the run as limit, not refused", async () => {
  const d = deps({});
  d.plan = async () => ({ plan: null, costUsd: 1.5, error: "The cost limit is reached." });
  const r = await runController(input({ limits: { minutes: 60, usd: 1 } }), d);
  assert.equal(r.status, "limit");
  assert.equal(r.summary, "The cost limit was reached.");
  assert.equal(r.costUsd, 1.5);
});

test("the record is saved before the planner is asked, and a failed first save ends the run without planning", async () => {
  const d = deps({ plans: [plan(dataStep("k.a", 1))], failSaveAt: 1 });
  const r = await runController(input(), d);
  assert.equal(r.status, "failed");
  assert.deepEqual(d.planCalls, []);
  assert.ok(r.log.includes("The record could not be saved: disk full"));
});

test("an agent step gets its title, and its progress shows on the step while it runs", async () => {
  const agent = { type: "run", title: "Circle", target: { kind: "agent", prompt: "Make a 3D circle." } };
  const d = deps({ plans: [plan(agent)] });
  const snapshots = [];
  d.onChange = (record) => snapshots.push(structuredClone(record));
  d.startTarget = async (target, signal, step) => {
    assert.equal(step.title, "Circle");
    step.progress({ runId: "chat1", note: "Running in Chat" });
    return { ok: true, note: "The circle is in the scene.", runId: "chat1", costUsd: 0.2 };
  };
  const r = await runController(input(), d);
  assert.equal(r.status, "passed");
  assert.ok(snapshots.some((s) => s.steps[0]?.status === "running" && s.steps[0].runId === "chat1" && s.steps[0].note === "Running in Chat"));
  assert.equal(r.steps[0].runId, "chat1");
  assert.equal(r.steps[0].costUsd, 0.2);
  assert.equal(r.costUsd, 0.2);
});

const agentStep = (prompt = "Do it.") => ({ type: "run", title: "Agent", target: { kind: "agent", prompt } });
const notMet = (reason) => ({ verdict: { met: false, reason }, costUsd: 0 });

test("an agent step's result and the goal reach the next agent step; a data step with no note reads as done", async () => {
  const d = deps({ plans: [plan(agentStep("one"), dataStep("k.a", 1), agentStep("two"))], outcomes: [{ ok: true, note: "n1", result: "R1" }, { ok: true, note: "" }, { ok: true, note: "n3" }] });
  await runController(input(), d);
  assert.equal(d.contexts[0].goal, "tidy the project");
  assert.deepEqual(d.contexts[0].earlier, []);
  assert.deepEqual(d.contexts[1].earlier.map((s) => [s.number, s.status, s.result]), [[1, "done", "R1"], [2, "done", "done"]]);
});

test("the goal check runs only when a step of the plan was an agent step", async () => {
  const none = deps({ plans: [plan(runLoop(testLoopId), dataStep("k.a", 1))] });
  assert.equal((await runController(input(), none)).status, "passed");
  assert.equal(none.verifyCalls.length, 0);
  const some = deps({ plans: [plan(runLoop(testLoopId), agentStep())] });
  await runController(input(), some);
  assert.equal(some.verifyCalls.length, 1);
  assert.deepEqual(some.verifyCalls[0].steps.map((s) => s.title), ["t", "Agent"]);
  assert.equal(some.verifyCalls[0].summary, "s");
});

test("a goal that is met passes the run with the reason, and the check's cost is counted", async () => {
  const d = deps({ plans: [plan(agentStep())], outcomes: [{ ok: true, note: "", costUsd: 1 }], verdicts: [{ verdict: { met: true, reason: "The file exists." }, costUsd: 0.5 }] });
  const r = await runController(input(), d);
  assert.equal(r.status, "passed");
  assert.equal(r.summary, "All 1 steps finished. Goal check: The file exists.");
  assert.equal(r.costUsd, 1.5);
  assert.equal(d.verifyCalls[0].remainingUsd, 9, "the check is told what is left of the cost limit");
  assert.ok(r.log.includes("Checking whether the goal was reached."));
  assert.ok(r.log.includes("Goal check: met. The file exists."));
  assert.equal(d.saves.at(-2).steps[0].status, "done", "the steps are on disk before the check");
});

test("a check that could not run never fails the run and never re-plans", async () => {
  for (const reply of [{ verdict: null, costUsd: 0.1, error: "link lost" }, null]) {
    const d = deps({ plans: [plan(agentStep())], verdicts: [reply ?? { verdict: null, costUsd: 0 }] });
    if (reply === null) d.verify = async () => { throw new Error("boom"); };
    const r = await runController(input(), d);
    assert.equal(r.status, "passed");
    assert.match(r.summary, /^All 1 steps finished\. The goal check did not run: (link lost|boom)$/);
    assert.equal(d.planCalls.length, 1);
    assert.ok(r.log.some((line) => line.startsWith("The goal check did not run")));
  }
});

test("a goal that is not met is a failure: it is re-planned once, and a second 'not met' ends the run as failed", async () => {
  const d = deps({ plans: [plan(agentStep("a")), plan(agentStep("b"))], verdicts: [notMet("first gap"), notMet("second gap")] });
  const r = await runController(input(), d);
  assert.equal(r.status, "failed");
  assert.equal(r.summary, "The goal check did not pass: second gap");
  assert.equal(d.planCalls.length, 2);
  assert.equal(d.planCalls[1].again.failure, "The goal check did not pass: first gap");
  assert.equal(d.verifyCalls.length, 2);
  assert.equal(r.steps.length, 2);
});

test("a goal that is not met with no usable new plan ends as failed with the check's summary", async () => {
  const r = await runController(input(), deps({ plans: [plan(agentStep())], verdicts: [notMet("gap")] }));
  assert.equal(r.status, "failed");
  assert.equal(r.summary, "The goal check did not pass: gap");
});

test("a failed step is re-planned once: the new steps are appended and run, and the record still decodes", async () => {
  const d = deps({ plans: [plan(runLoop(testLoopId), runLoop(testLoopId), runLoop(testLoopId)), { summary: "fixed", steps: [dataStep("k.b", 2), agentStep("after")] }], outcomes: [{ ok: true, note: "fine" }, { ok: false, note: "boom" }] });
  const r = await runController(input(), d);
  assert.equal(r.status, "passed");
  assert.deepEqual(r.steps.map((s) => s.status), ["done", "failed", "notRun", "done", "done"]);
  assert.equal(r.plan.steps.length, 5);
  assert.equal(r.plan.summary, "fixed");
  assert.equal(r.summary, "The new plan finished (2 steps). Goal check: Looks right.");
  assert.equal(d.planCalls.length, 2);
  const { again } = d.planCalls[1];
  assert.equal(again.failure, "Step 2 failed: boom");
  assert.equal(again.room, 17);
  assert.deepEqual(again.steps.map((s) => [s.number, s.status, s.result]), [[1, "done", "fine"], [2, "failed", "boom"], [3, "notRun", ""]]);
  assert.deepEqual(d.contexts.at(-1).earlier.map((s) => s.status), ["done", "failed", "notRun", "done"], "results from before the re-plan reach the new agent step");
  assert.ok(r.log.includes("New plan accepted: 2 more steps."));
  assert.notEqual(decodeRecord(JSON.parse(JSON.stringify(d.saves.at(-1)))), null);
  assert.equal(d.planCalls[0].again, undefined);
});

test("a re-plan that fails the check twice, has no steps, is a planner failure or has no room ends as failed with the original summary", async () => {
  const bad = plan(dataStep("vault.apiKey", "x"));
  const failing = (second) => deps({ plans: [plan(runLoop(testLoopId)), ...second], outcomes: [{ ok: false, note: "boom" }] });
  for (const second of [[bad, bad], [plan()], [null]]) {
    const d = failing(second);
    const r = await runController(input(), d);
    assert.equal(r.status, "failed", JSON.stringify(second));
    assert.equal(r.summary, "Step 1 failed: boom");
    assert.deepEqual(d.started.length, 1, "no step of the refused plan ran");
    assert.deepEqual(r.problems, []);
    assert.ok(r.log.some((line) => line.startsWith("No new plan:")));
  }
  const full = deps({ plans: [plan(...Array.from({ length: 20 }, () => runLoop(testLoopId)))], outcomes: [{ ok: false, note: "boom" }] });
  const r = await runController(input(), full);
  assert.equal(r.status, "failed");
  assert.equal(full.planCalls.length, 1, "no room, no call");
  const tooMany = deps({ plans: [plan(runLoop(testLoopId), runLoop(testLoopId))], outcomes: [{ ok: false, note: "boom" }] });
  const first = tooMany.plan;
  tooMany.plan = async (...args) => {
    if (!args[5]) return first(...args);
    tooMany.planCalls.push({ problems: args[2] });
    return { plan: plan(...Array.from({ length: 19 }, () => runLoop(testLoopId))), costUsd: 0 };
  };
  const over = await runController(input(), tooMany);
  assert.equal(over.status, "failed");
  assert.match(tooMany.planCalls.at(-1).problems[0].reason, /at most 18 steps/);
});

test("a second failure after a re-plan ends the run as failed, with no third plan", async () => {
  const d = deps({ plans: [plan(runLoop(testLoopId)), plan(runLoop(testLoopId), runLoop(testLoopId))], outcomes: [{ ok: false, note: "one" }, { ok: false, note: "two" }] });
  const r = await runController(input(), d);
  assert.equal(r.status, "failed");
  assert.equal(r.summary, "Step 2 failed: two");
  assert.deepEqual(r.steps.map((s) => s.status), ["failed", "failed", "notRun"]);
  assert.equal(d.planCalls.length, 2);
});

test("a Stop or the time limit during a re-plan ends the run by that rule", async () => {
  for (const [reason, status] of [["stop", "stopped"], ["limit", "limit"]]) {
    const ac = new AbortController();
    const d = deps({ plans: [plan(runLoop(testLoopId), runLoop(testLoopId)), plan(runLoop(testLoopId))], outcomes: [{ ok: false, note: "boom" }] });
    const second = d.plan;
    d.plan = async (...args) => {
      if (args[5]) ac.abort(reason);
      return second(...args);
    };
    const r = await runController(input({ signal: ac.signal }), d);
    assert.equal(r.status, status);
    assert.equal(d.started.length, 1, "no step of the new plan ran");
  }
});

test("the cost limit reached by a re-plan call ends the run as the failure it already has", async () => {
  const d = deps({ plans: [plan(runLoop(testLoopId))], outcomes: [{ ok: false, note: "boom" }] });
  const first = d.plan;
  d.plan = async (...args) => (args[5] ? { plan: null, costUsd: 11, error: "The cost limit is reached." } : first(...args));
  const r = await runController(input(), d);
  assert.equal(r.status, "failed", "a re-plan that finds no budget is a planning failure, not a limit");
  assert.equal(r.summary, "Step 1 failed: boom");
  assert.equal(r.costUsd, 11);
});

test("a Stop or the time limit during the goal check ends the run by that rule", async () => {
  for (const [reason, status] of [["stop", "stopped"], ["limit", "limit"]]) {
    const ac = new AbortController();
    const d = deps({ plans: [plan(agentStep())] });
    d.verify = async () => {
      ac.abort(reason);
      return { verdict: { met: true, reason: "ok" }, costUsd: 0 };
    };
    const r = await runController(input({ signal: ac.signal }), d);
    assert.equal(r.status, status);
    assert.deepEqual(r.steps.map((s) => s.status), ["done"]);
  }
});

test("a goal check with no budget left did not run, and the run still passes", async () => {
  const d = deps({ plans: [plan(agentStep())], outcomes: [{ ok: true, note: "", costUsd: 10 }] });
  d.verify = async (goal, summary, steps, remainingUsd) => ({ verdict: null, costUsd: 0, error: remainingUsd > 0 ? "?" : "The cost limit is reached." });
  const r = await runController(input(), d);
  assert.equal(r.status, "passed");
  assert.match(r.summary, /did not run: The cost limit is reached\.$/);
});

const done = (r) => r.steps.every((st) => ["done", "failed", "notRun"].includes(st.status));

test("a re-plan cannot change a loop an earlier step of the run already changed", async () => {
  const made = dataStep("loop.definition", { id: "N" });
  const retry = dataStep("loop.definition", { id: "N", goal: "again" });
  const d = deps({ plans: [plan(made, agentStep()), plan(retry), plan(retry)], verdicts: [notMet("N has the wrong goal")] });
  const seen = [];
  d.onChange = (record) => seen.push(structuredClone(record.problems));
  const r = await runController(input(), d);
  assert.equal(r.status, "failed");
  assert.equal(r.summary, "The goal check did not pass: N has the wrong goal");
  assert.deepEqual(d.writes.map((w) => w[0]), ["loop.definition"], "the loop was written once");
  assert.equal(d.planCalls[2].problems[0].step, 1, "the planner is told plan-relative step numbers");
  assert.match(d.planCalls[2].problems[0].reason, /only once in a run/);
  assert.ok(seen.some((p) => p[0]?.step === 3), "the screen shows the problem beside the new plan's place after the old steps");
});

test("a re-plan hears each earlier step's short note, and the goal check hears the full result", async () => {
  const d = deps({ plans: [plan(agentStep(), runLoop(testLoopId))], outcomes: [{ ok: true, note: "short", result: "LONG RESULT" }, { ok: false, note: "boom" }] });
  await runController(input(), d);
  assert.equal(d.planCalls[1].again.steps[0].result, "short");
  const g = deps({ plans: [plan(agentStep())], outcomes: [{ ok: true, note: "short", result: "LONG RESULT" }] });
  await runController(input(), g);
  assert.equal(g.verifyCalls[0].steps[0].result, "LONG RESULT");
});

test("a step's result is never saved in the record", async () => {
  const d = deps({ plans: [plan(agentStep(), agentStep())], outcomes: [{ ok: true, note: "n", result: "SECRET-RESULT" }, { ok: true, note: "n" }] });
  const r = await runController(input(), d);
  assert.equal(JSON.stringify([r, ...d.saves]).includes("SECRET-RESULT"), false);
});

test("a re-plan whose retry finds no budget ends as the failure it already has", async () => {
  const bad = plan(dataStep("vault.apiKey", "x"));
  const d = deps({ plans: [plan(runLoop(testLoopId)), bad], outcomes: [{ ok: false, note: "boom" }] });
  const first = d.plan;
  d.plan = async (...args) => (d.planCalls.length === 2 ? (d.planCalls.push({}), { plan: null, costUsd: 11, error: "The cost limit is reached." }) : first(...args));
  const r = await runController(input(), d);
  assert.equal(r.status, "failed");
  assert.equal(r.summary, "Step 1 failed: boom");
});

test("the goal check runs when the plan had an agent step of any status, and again after a re-plan without one", async () => {
  const failedAgent = deps({ plans: [plan(agentStep()), plan(runLoop(testLoopId))], outcomes: [{ ok: false, note: "boom" }, { ok: true, note: "" }] });
  assert.equal((await runController(input(), failedAgent)).status, "passed");
  assert.equal(failedAgent.verifyCalls.length, 1, "a failed agent step still means the check runs");
  const again = deps({ plans: [plan(agentStep()), plan(runLoop(testLoopId))], verdicts: [notMet("gap")] });
  const r = await runController(input(), again);
  assert.equal(again.verifyCalls.length, 2);
  assert.equal(r.status, "passed");
  assert.equal(r.summary, "The new plan finished (1 steps). Goal check: Looks right.");
});

test("a failed goal check call still has its cost counted", async () => {
  const r = await runController(input(), deps({ plans: [plan(agentStep())], verdicts: [{ verdict: null, costUsd: 0.4, error: "boom" }] }));
  assert.equal(r.status, "passed");
  assert.equal(r.costUsd, 0.4);
});

test("a re-plan is checked against a fresh world, and its data steps are written with that world", async () => {
  let worlds = 0;
  const seen = [];
  const d = deps({ plans: [plan(runLoop(testLoopId)), plan(dataStep("k.n", "abc"))], outcomes: [{ ok: false, note: "boom" }], normal: { "k.n": (v, world) => (seen.push(world.n), v) } });
  d.world = async () => ({ ...WORLD, n: ++worlds });
  const r = await runController(input(), d);
  assert.equal(r.status, "passed");
  assert.equal(worlds, 2, "one read for the first plan, one for the re-plan");
  assert.deepEqual([...new Set(seen)], [2]);
});

test("a re-plan with exactly one step of room left may add one step", async () => {
  const d = deps({ plans: [plan(...Array.from({ length: 19 }, () => runLoop(testLoopId))), plan(dataStep("k.a", 1))], outcomes: [{ ok: false, note: "boom" }] });
  const r = await runController(input(), d);
  assert.equal(d.planCalls[1].again.room, 1);
  assert.equal(r.plan.steps.length, 20);
  assert.equal(r.status, "passed");
  assert.notEqual(decodeRecord(JSON.parse(JSON.stringify(d.saves.at(-1)))), null);
});

test("a re-plan whose world or planner call throws ends as the original failure; a stop still ends as stopped", async () => {
  for (const which of ["world", "plan"]) {
    const d = deps({ plans: [plan(runLoop(testLoopId))], outcomes: [{ ok: false, note: "boom" }] });
    const original = d[which];
    let calls = 0;
    d[which] = async (...args) => {
      if (++calls > 1 || which === "plan") { if (which === "world" || args[5]) throw new Error("link lost"); }
      return original(...args);
    };
    const r = await runController(input(), d);
    assert.equal(r.status, "failed", which);
    assert.equal(r.summary, "Step 1 failed: boom", which);
    assert.ok(done(r));
  }
  const ac = new AbortController();
  const d = deps({ plans: [plan(runLoop(testLoopId))], outcomes: [{ ok: false, note: "boom" }] });
  const original = d.plan;
  d.plan = async (...args) => {
    if (args[5]) { ac.abort("stop"); throw new Error("aborted"); }
    return original(...args);
  };
  assert.equal((await runController(input({ signal: ac.signal }), d)).status, "stopped");
});

test("a save that fails before the goal check, before a re-plan call or while the new plan is accepted ends the run as failed", async () => {
  const cases = [
    [plan(agentStep()), 3, "before the check"],
    [plan(runLoop(testLoopId), runLoop(testLoopId)), 3, "before the re-plan call"],
    [plan(runLoop(testLoopId), runLoop(testLoopId)), 4, "accepting the new plan"],
  ];
  for (const [first, failSaveAt, name] of cases) {
    const d = deps({ plans: [first, plan(dataStep("k.a", 1))], outcomes: [{ ok: false, note: "boom" }], failSaveAt, verdicts: [] });
    const r = await runController(input(), d);
    assert.equal(r.status, "failed", name);
    assert.equal(r.summary, "The record could not be saved.", name);
    assert.ok(done(r), name);
    assert.deepEqual(d.writes, [], name);
  }
});

const mergeStepOf = (url = "https://github.com/o/r/pull/5") => ({ type: "run", title: "Merge", target: { kind: "merge", url } });
/** The fake deps with Settings → Repositories → Merge MR / PR switched on, as the plan check needs it. */
const withMergeOn = (d) => { d.world = async () => ({ ...WORLD, mergeAllowed: { github: true, gitlab: true } }); return d; };

test("merge: a declined step ends the run as stopped, the planner is asked only once, and no later step runs", async () => {
  const d = withMergeOn(deps({
    plans: [plan(mergeStepOf(), runLoop(testLoopId)), { summary: "another way", steps: [dataStep("k.x", 1)] }],
    outcomes: [{ ok: false, declined: true, note: "You declined the merge. Nothing was merged." }],
  }));
  const r = await runController(input(), d);
  assert.equal(r.status, "stopped");
  assert.match(r.summary, /declined the merge/);
  assert.equal(d.planCalls.length, 1, "a decline is a decision: no new plan is asked for");
  assert.equal(d.started.length, 1, "the step after it never runs");
  assert.deepEqual(r.steps.map((s) => s.status), ["failed", "notRun"]);
});

test("merge: a merge that failed without being declined is re-planned like any other failure", async () => {
  const d = withMergeOn(deps({
    plans: [plan(mergeStepOf()), { summary: "retry", steps: [dataStep("k.x", 1)] }],
    outcomes: [{ ok: false, note: "The MR changed after you approved it; run the merge again." }],
  }));
  const r = await runController(input(), d);
  assert.equal(d.planCalls.length, 2);
  assert.notEqual(r.status, "stopped");
});

test("merge: Stop wins over a decline: a run stopped while a step is declined ends as the stop", async () => {
  const ac = new AbortController();
  const d = withMergeOn(deps({ plans: [plan(mergeStepOf())], outcomes: [{ ok: false, declined: true, note: "x" }], onStart: () => ac.abort() }));
  const r = await runController({ ...input(), signal: ac.signal }, d);
  assert.equal(r.status, "stopped");
  assert.equal(d.planCalls.length, 1);
});
