import { test } from "node:test";
import assert from "node:assert/strict";
import { runController } from "../engine/run.ts";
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
    started: [],
    writes: [],
    saves: [],
    keyEnv: {},
    now: () => new Date("2026-12-08T00:00:00.000Z"),
    keys: [...ids].map(fakeKey),
    world: async () => WORLD,
    async plan(goal, world, problems, remainingUsd) {
      d.planCalls.push({ goal, problems, remainingUsd });
      if (!plans.length) return { plan: null, costUsd: 0, error: "no plan left" };
      const next = plans.shift();
      if (next === null) return { plan: null, costUsd: 0, error: "The planner failed." };
      return { plan: next, costUsd: 0 };
    },
    async startTarget(target) {
      d.started.push(target);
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
  assert.deepEqual(r.steps.map((s) => s.status), ["done", "failed", "notRun"]);
  assert.equal(r.changes.length, 1);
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
