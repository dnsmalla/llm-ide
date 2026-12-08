import { test } from "node:test";
import assert from "node:assert/strict";
import { ABORT_GRACE_MS, createLive } from "../engine/live.ts";

/** A fake LiveDeps. `hold` keeps the run pending; `fail` rejects it. `t` is both the fake state and the live API. */
function live(opts = {}) {
  const t = {
    project: "project" in opts ? opts.project : "/p",
    timers: [],
    cleared: [],
    inputs: [],
    busyLog: [],
  };
  let markSettled;
  const finished = new Promise((resolve) => { markSettled = resolve; });
  const deps = {
    activeProject: () => t.project,
    newId: () => "run-1",
    now: () => new Date("2026-12-08T00:00:00.000Z"),
    setTimeout(fn, ms) {
      t.timers.push({ fn, ms });
      return t.timers.length;
    },
    clearTimeout(id) {
      t.cleared.push(id);
    },
    onBusy(busy) {
      t.busyLog.push(busy);
    },
    run(input) {
      t.inputs.push(input);
      if (opts.throwOnce && t.inputs.length === 1) throw new Error("sync");
      const record = { id: input.id, goal: input.goal, status: "passed", changes: [] };
      let outcome;
      if (opts.hold) outcome = new Promise(() => {});
      else if (opts.fail) outcome = Promise.reject(new Error("boom"));
      else outcome = Promise.resolve(record);
      outcome.then(() => markSettled(), () => markSettled());
      return outcome;
    },
  };
  const api = createLive(deps);
  return Object.assign(t, api, {
    settled: () => finished.then(() => new Promise((resolve) => setImmediate(resolve))),
  });
}

test("start refuses without a project, without a goal, and while a run is going", () => {
  assert.deepEqual(live({ project: null }).start("g", {}), { ok: false, reason: "Open a project first." });
  assert.deepEqual(live().start("   ", {}), { ok: false, reason: "Type a goal first." });
  const l = live({ hold: true });
  assert.deepEqual(l.start("g", {}), { ok: true });
  assert.deepEqual(l.start("g2", {}), { ok: false, reason: "A controller run is already going." });
});

test("the time limit aborts with the limit reason, Stop with another", async () => {
  const a = live({ hold: true });
  a.start("g", { minutes: 5 });
  assert.equal(a.timers[0].ms, 5 * 60 * 1000);
  a.timers[0].fn();
  assert.equal(a.inputs[0].signal.reason, "limit");
  const b = live({ hold: true });
  b.start("g", {});
  b.stop();
  assert.ok(b.inputs[0].signal.aborted);
  assert.notEqual(b.inputs[0].signal.reason, "limit");
});

test("a project switch stops the run", () => {
  const l = live({ hold: true });
  l.start("g", {});
  l.project = "/other";
  l.projectChanged();
  assert.ok(l.inputs[0].signal.aborted);
});

test("the timer is cleared and busy is false when the run ends", async () => {
  const l = live();
  l.start("g", {});
  await l.settled();
  assert.equal(l.get().busy, false);
  assert.equal(l.cleared.length, 1);
  assert.equal(l.get().record.status, "passed");
});

test("the goal is trimmed and the input carries the id, project and clamped limits", () => {
  const l = live({ hold: true });
  l.start("  tidy up  ", { minutes: 99999 });
  assert.equal(l.inputs[0].goal, "tidy up");
  assert.equal(l.inputs[0].id, "run-1");
  assert.equal(l.inputs[0].projectRoot, "/p");
  assert.equal(l.inputs[0].limits.minutes, 1440);
  assert.equal(l.inputs[0].limits.usd, 10);
  assert.equal(l.timers[0].ms, 1440 * 60 * 1000);
});

test("onBusy is true at start and false when the run settles", async () => {
  const l = live();
  l.start("g", {});
  assert.deepEqual(l.busyLog, [true]);
  await l.settled();
  assert.deepEqual(l.busyLog, [true, false]);
});

test("a refused start does not touch busy", () => {
  const l = live({ hold: true });
  l.start("g", {});
  l.start("g2", {});
  assert.deepEqual(l.busyLog, [true]);
});

test("a rejected run ends not busy, keeps the last record and clears the timer", async () => {
  const l = live({ fail: true });
  l.start("g", {});
  await l.settled();
  assert.equal(l.get().busy, false);
  assert.equal(l.get().record, null);
  assert.equal(l.cleared.length, 1);
  assert.deepEqual(l.busyLog, [true, false]);
});

test("get returns the same object until something changes", () => {
  const l = live({ hold: true });
  const before = l.get();
  assert.equal(l.get(), before);
  l.start("g", {});
  assert.notEqual(l.get(), before);
});

test("subscribers are told about starts and ends, and can unsubscribe", async () => {
  const l = live();
  let calls = 0;
  const off = l.subscribe(() => { calls += 1; });
  l.start("g", {});
  await l.settled();
  assert.ok(calls >= 2);
  const seen = calls;
  off();
  l.start("g", {});
  await l.settled();
  assert.equal(calls, seen);
});

test("a run that throws before it returns is a refused start, and the next start is accepted", () => {
  const l = live({ throwOnce: true, hold: true });
  assert.deepEqual(l.start("g", {}), { ok: false, reason: "The run could not start." });
  assert.equal(l.get().busy, false);
  assert.equal(l.cleared.length, 1);
  assert.deepEqual(l.busyLog, [true, false]);
  assert.deepEqual(l.start("g", {}), { ok: true });
  assert.equal(l.get().busy, true);
});

test("a subscriber that throws on the first publish refuses the start, and the next start is accepted", () => {
  const l = live({ hold: true });
  let throwsOnce = true;
  l.subscribe(() => {
    if (throwsOnce) {
      throwsOnce = false;
      throw new Error("subscriber");
    }
  });
  assert.deepEqual(l.start("g", {}), { ok: false, reason: "The run could not start." });
  assert.equal(l.get().busy, false);
  assert.equal(l.cleared.length, 1);
  assert.deepEqual(l.busyLog, [true, false]);
  assert.deepEqual(l.start("g", {}), { ok: true });
  assert.equal(l.get().busy, true);
});

test("projectChanged keeps a run whose project is still open", () => {
  const l = live({ hold: true });
  l.start("g", {});
  l.projectChanged();
  assert.equal(l.inputs[0].signal.aborted, false);
});

test("a new start drops the previous run's record until its own first change arrives", async () => {
  const previous = { id: "run-1", goal: "old", status: "passed", changes: [] };
  const fresh = { id: "run-2", goal: "new", status: "planning", changes: [] };
  const onChanges = [];
  let calls = 0;
  const l = createLive({
    activeProject: () => "/p",
    newId: () => "run",
    now: () => new Date(0),
    setTimeout: () => 1,
    clearTimeout() {},
    onBusy() {},
    run(input, onChange) {
      calls += 1;
      onChanges.push(onChange);
      return calls === 1 ? Promise.resolve(previous) : new Promise(() => {});
    },
  });
  assert.deepEqual(l.start("first", {}), { ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(l.get(), { record: previous, busy: false });
  assert.deepEqual(l.start("second", {}), { ok: true });
  assert.deepEqual(l.get(), { record: null, busy: true });
  onChanges[1](fresh);
  assert.equal(l.get().record, fresh);
  assert.equal(l.get().busy, true);
});

test("replaceRecord swaps the held record when no run is going and the id matches", async () => {
  const l = live();
  l.start("g", {});
  await l.settled();
  let calls = 0;
  l.subscribe(() => { calls += 1; });
  const changed = { id: "run-1", goal: "g", status: "passed", changes: [{ revertedAt: "x" }] };
  l.replaceRecord(changed);
  assert.equal(l.get().record, changed);
  assert.equal(l.get().busy, false);
  assert.equal(calls, 1);
});

test("replaceRecord does nothing while a run is going, or for another run's id", async () => {
  const l = live({ hold: true });
  l.start("g", {});
  const before = l.get();
  l.replaceRecord({ id: "run-1", goal: "g", status: "passed", changes: [] });
  assert.equal(l.get(), before);

  const done = live();
  done.start("g", {});
  await done.settled();
  const held = done.get();
  done.replaceRecord({ id: "other", goal: "g", status: "passed", changes: [] });
  assert.equal(done.get(), held);
});

test("a goal over MAX_GOAL_CHARS after trimming is refused and nothing starts; exactly MAX_GOAL_CHARS is accepted", () => {
  const over = live({ hold: true });
  assert.deepEqual(over.start(`${"a".repeat(4000)}b`, {}), { ok: false, reason: "The goal is over 4000 characters." });
  assert.equal(over.get().busy, false);
  assert.deepEqual(over.busyLog, []);
  assert.equal(over.inputs.length, 0);
  assert.deepEqual(over.start(`  ${"a".repeat(4000)}  `, {}), { ok: true });
  assert.equal(over.inputs[0].goal.length, 4000);
});

/** A holder whose runs settle only when the test says so: `runs[i].settle(record)` and `runs[i].onChange(record)`. */
function controlled() {
  const c = { runs: [], timers: [], cleared: [], busyLog: [] };
  c.l = createLive({
    activeProject: () => "/p",
    newId: () => `run-${c.runs.length + 1}`,
    now: () => new Date(0),
    setTimeout(fn, ms) {
      const id = c.timers.length + 1;
      c.timers.push({ fn, ms, id });
      return id;
    },
    clearTimeout(id) {
      c.cleared.push(id);
    },
    onBusy(busy) {
      c.busyLog.push(busy);
    },
    run(input, onChange) {
      let settle;
      const outcome = new Promise((resolve) => { settle = resolve; });
      c.runs.push({ input, onChange, settle });
      return outcome;
    },
  });
  return c;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("a stopped run that does not settle within ABORT_GRACE_MS is abandoned, and a new start is accepted", async () => {
  const c = controlled();
  assert.deepEqual(c.l.start("first", {}), { ok: true });
  c.l.stop();
  assert.ok(c.runs[0].input.signal.aborted);
  const grace = c.timers.find((t) => t.ms === ABORT_GRACE_MS);
  assert.ok(grace, "a grace timer is started on abort");
  grace.fn();
  assert.equal(c.l.get().busy, false);
  assert.deepEqual(c.busyLog, [true, false]);
  assert.deepEqual(c.l.start("second", {}), { ok: true });
  assert.deepEqual(c.busyLog, [true, false, true]);
  assert.equal(c.l.get().busy, true);
});

test("a late onChange or settle from an abandoned run changes nothing of the run after it", async () => {
  const c = controlled();
  c.l.start("first", {});
  c.l.stop();
  c.timers.find((t) => t.ms === ABORT_GRACE_MS).fn();
  c.l.start("second", {});
  const before = c.l.get();
  const late = { id: "run-1", goal: "late", status: "passed", changes: [] };
  c.runs[0].onChange(late);
  assert.equal(c.l.get(), before);
  c.runs[0].settle(late);
  await flush();
  assert.equal(c.l.get(), before);
  assert.equal(c.l.get().busy, true);
  assert.deepEqual(c.busyLog, [true, false, true]);
  const fresh = { id: "run-2", goal: "fresh", status: "running", changes: [] };
  c.runs[1].onChange(fresh);
  assert.equal(c.l.get().record, fresh);
});

test("the abandoned run keeps the last record it published", async () => {
  const c = controlled();
  c.l.start("first", {});
  const seen = { id: "run-1", goal: "first", status: "running", changes: [] };
  c.runs[0].onChange(seen);
  c.l.stop();
  c.timers.find((t) => t.ms === ABORT_GRACE_MS).fn();
  assert.deepEqual(c.l.get(), { record: seen, busy: false });
});

test("a stopped run that settles inside the grace clears the grace timer", async () => {
  const c = controlled();
  c.l.start("g", {});
  c.l.stop();
  const grace = c.timers.find((t) => t.ms === ABORT_GRACE_MS);
  c.runs[0].settle({ id: "run-1", goal: "g", status: "stopped", changes: [] });
  await flush();
  assert.equal(c.l.get().busy, false);
  assert.ok(c.cleared.includes(grace.id), "the grace timer is cleared");
  assert.deepEqual(c.busyLog, [true, false]);
});
