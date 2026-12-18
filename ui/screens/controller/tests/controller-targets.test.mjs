import { test } from "node:test";
import assert from "node:assert/strict";
import { createStartTarget, GONE_GRACE_MS } from "../engine/targets.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function world(over = {}) {
  const w = {
    started: [],
    cancelled: [],
    calls: [],
    liveIds: over.liveIds ?? [],
    runListeners: new Set(),
    finishedListeners: new Set(),
    eventListeners: new Set(),
    timers: [],
    notice: "notice" in over ? over.notice : null,
    approved: over.approved ?? true,
    emit: (e) => { for (const l of [...w.eventListeners]) l(e); },
    finish: (runId, run) => { for (const l of [...w.finishedListeners]) l(runId, run); },
    change: () => { for (const l of [...w.runListeners]) l(); },
    fire: () => {
      const t = w.timers.find((x) => !x.cleared && !x.fired);
      if (!t) throw new Error("no pending timer");
      t.fired = true;
      t.fn();
    },
    pendingTimers: () => w.timers.filter((x) => !x.cleared && !x.fired),
    listeners: () => w.runListeners.size + w.finishedListeners.size + w.eventListeners.size + w.pendingTimers().length,
  };
  const started = (id) => { if (id && !w.liveIds.includes(id)) w.liveIds.push(id); };
  let timerId = 0;
  const deps = {
    projectRoot: "/p",
    loops: async () => over.loops ?? [{ id: "test", name: "Test loop" }],
    factoryApproved: async () => { w.calls.push("factoryApproved"); return w.approved; },
    liveRunIds: () => [...w.liveIds],
    subscribeRuns: (l) => { w.runListeners.add(l); return () => w.runListeners.delete(l); },
    takeRunNotice: () => { const n = w.notice; w.notice = null; return n; },
    startRun: over.startRun ?? ((projectRoot, item) => {
      w.calls.push("startRun");
      w.started.push({ projectRoot, item });
      const id = over.runId ?? "r1";
      started(id);
      return id;
    }),
    cancelRun: (runId) => { w.cancelled.push(runId); },
    subscribeLoopRunEvents: (l) => { w.eventListeners.add(l); return () => w.eventListeners.delete(l); },
    onRunFinished: (l) => { w.finishedListeners.add(l); return () => w.finishedListeners.delete(l); },
    startIssueRuns: async (projectRoot, ids) => {
      w.calls.push("startIssueRuns");
      const r = over.issues ?? { runIds: ["r1"], missing: [] };
      r.runIds.forEach(started);
      return r;
    },
    startTextRun: async (projectRoot, title, body) => {
      w.calls.push("startTextRun");
      if (typeof over.text === "function") return over.text(w);
      const r = over.text ?? { runId: "r1" };
      started(r.runId);
      return r;
    },
    runTask: async () => over.task ?? { ok: true, summary: "done" },
    setTimeout: (fn, ms) => {
      const t = { id: ++timerId, fn, ms, cleared: false, fired: false };
      w.timers.push(t);
      return t.id;
    },
    clearTimeout: (id) => { const t = w.timers.find((x) => x.id === id); if (t) t.cleared = true; },
  };
  w.deps = deps;
  w.start = createStartTarget(deps);
  return w;
}

test("a loop run is started as scheduled and the step ends with the run", async () => {
  const w = world();
  const p = w.start({ kind: "loop", loopId: "test", task: "fix a" }, new AbortController().signal);
  await tick();
  assert.equal(w.started[0].item.loop.scheduled, true);
  assert.equal(w.started[0].item.loop.command, "fix a");
  w.finish("r1", { statusCode: "success", statusSummary: "The loop passed.", costUsd: 0.4 });
  assert.deepEqual(await p, { ok: true, note: "The loop passed.", runId: "r1", costUsd: 0.4 });
  assert.equal(w.listeners(), 0);
});

test("a loop run without a task or input folder starts with neither key", async () => {
  const w = world();
  const p = w.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
  await tick();
  assert.equal("command" in w.started[0].item.loop, false);
  assert.equal("inputPath" in w.started[0].item.loop, false);
  w.finish("r1", { statusCode: "success", statusSummary: "ok", costUsd: null });
  await p;
});

test("a run that did not pass fails the step", async () => {
  for (const code of ["failed", "error", "aborted", "awaiting_review", "blocked.repair_out_of_scope"]) {
    const w = world();
    const p = w.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
    await tick();
    w.finish("r1", { statusCode: code, statusSummary: "x", costUsd: null });
    assert.equal((await p).ok, false, code);
  }
});

test("no-change: a run Plan ended with nothing to do passes the step and carries its summary", async () => {
  const w = world();
  const p = w.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
  await tick();
  w.finish("r1", { statusCode: "no_change", statusSummary: "nothing to do: Already fixed.", costUsd: 0.1 });
  assert.deepEqual(await p, { ok: true, note: "nothing to do: Already fixed.", runId: "r1", costUsd: 0.1 });
});

test("a held run says a person has to look at it", async () => {
  const w = world();
  const p = w.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
  await tick();
  w.finish("r1", { statusCode: "awaiting_review", statusSummary: "Held.", costUsd: null });
  assert.equal((await p).note, "The run is held for a person.");
});

test("a refused start fails the step with the reason", async () => {
  const w = world();
  const p = w.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
  await tick();
  w.emit({ type: "finished", runId: "r1", loopId: "test", projectRoot: "/p", notice: "Approve this loop's commands on the Loop page first.", log: [], refused: true, manualShip: null });
  assert.deepEqual(await p, { ok: false, note: "Approve this loop's commands on the Loop page first.", runId: "r1", costUsd: null });
  assert.equal(w.listeners(), 0);
});

test("a loop that is gone fails without starting anything", async () => {
  const w = world();
  assert.deepEqual(await w.start({ kind: "loop", loopId: "gone" }, new AbortController().signal), { ok: false, note: "That loop no longer exists.", runId: null, costUsd: null });
  assert.deepEqual(w.started, []);
});

test("Stop cancels the started run", async () => {
  const w = world();
  const ac = new AbortController();
  const p = w.start({ kind: "loop", loopId: "test" }, ac.signal);
  await tick();
  ac.abort("stop");
  assert.deepEqual(w.cancelled, ["r1"]);
  assert.deepEqual(await p, { ok: false, note: "Stopped.", runId: "r1", costUsd: null });
  assert.equal(w.listeners(), 0);
});

test("a missing issue and an unstarted text item fail the step", async () => {
  assert.equal((await world({ issues: { runIds: [], missing: ["i9"] } }).start({ kind: "factoryIssue", issueId: "i9" }, new AbortController().signal)).ok, false);
  assert.equal((await world({ text: { runId: null, reason: "No Factory loop." } }).start({ kind: "factory", title: "t", body: "b" }, new AbortController().signal)).note, "No Factory loop.");
});

test("a task step is the task's own answer", async () => {
  assert.deepEqual(await world({ task: { ok: false, summary: "No repository.", code: "NO_REPO" } }).start({ kind: "task", taskId: "review.code" }, new AbortController().signal), { ok: false, note: "No repository.", runId: null, costUsd: null });
});

test("a loop that already has a run going is not waited for and never cancelled", async () => {
  const w = world({ liveIds: ["r1"] });
  const ac = new AbortController();
  assert.deepEqual(await w.start({ kind: "loop", loopId: "test" }, ac.signal), { ok: false, note: "That work already has a run going.", runId: null, costUsd: null });
  ac.abort();
  assert.deepEqual(w.cancelled, []);
  assert.equal(w.listeners(), 0);
});

test("a Factory issue already running is not waited for and never cancelled", async () => {
  const w = world({ liveIds: ["r1"] });
  const ac = new AbortController();
  assert.deepEqual(await w.start({ kind: "factoryIssue", issueId: "i1" }, ac.signal), { ok: false, note: "That work already has a run going.", runId: null, costUsd: null });
  ac.abort();
  assert.deepEqual(w.cancelled, []);
  assert.equal(w.listeners(), 0);
});

test("a run that leaves the live list with no notice fails after the grace period", async () => {
  const w = world({ notice: "The worktree no longer exists." });
  const p = w.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
  await tick();
  w.liveIds.length = 0;
  w.change();
  assert.equal(w.pendingTimers().length, 1);
  assert.equal(w.pendingTimers()[0].ms, GONE_GRACE_MS);
  w.fire();
  assert.deepEqual(await p, { ok: false, note: "The worktree no longer exists.", runId: "r1", costUsd: null });
  assert.equal(w.listeners(), 0);
});

test("a gone run with no notice says the run did not start", async () => {
  const w = world({ notice: null });
  const p = w.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
  await tick();
  w.liveIds.length = 0;
  w.change();
  w.fire();
  assert.equal((await p).note, "The run did not start.");
  assert.equal(w.listeners(), 0);
});

test("a finished notice during the grace period wins and clears the timer", async () => {
  const w = world();
  const p = w.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
  await tick();
  w.liveIds.length = 0;
  w.change();
  w.finish("r1", { statusCode: "success", statusSummary: "The loop passed.", costUsd: 1 });
  assert.deepEqual(await p, { ok: true, note: "The loop passed.", runId: "r1", costUsd: 1 });
  assert.equal(w.pendingTimers().length, 0);
  assert.equal(w.listeners(), 0);
});

test("a finished run whose id arrives after its finish still counts", async () => {
  const w = world({ text: (world) => { world.finish("r1", { statusCode: "success", statusSummary: "Done.", costUsd: null }); return { runId: "r1" }; } });
  const outcome = await w.start({ kind: "factory", title: "t", body: "b" }, new AbortController().signal);
  assert.deepEqual(outcome, { ok: true, note: "Done.", runId: "r1", costUsd: null });
  assert.equal(w.listeners(), 0);
});

test("a Factory run is not started when its commands are not approved", async () => {
  const w = world({ approved: false });
  assert.deepEqual(await w.start({ kind: "factory", title: "t", body: "b" }, new AbortController().signal), { ok: false, note: "The Factory's commands are not approved. Approve them once on the Loop page.", runId: null, costUsd: null });
  assert.deepEqual(w.calls, ["factoryApproved"]);
  assert.equal(w.listeners(), 0);
});

test("a Factory issue run is started and ends with its run", async () => {
  const w = world();
  const p = w.start({ kind: "factoryIssue", issueId: "i1" }, new AbortController().signal);
  await tick();
  w.finish("r1", { statusCode: "failed", statusSummary: "Tests failed.", costUsd: 0.2 });
  assert.deepEqual(await p, { ok: false, note: "Tests failed.", runId: "r1", costUsd: 0.2 });
  assert.equal(w.listeners(), 0);
});

test("a stop during a Factory start cancels the run once it is known", async () => {
  const ac = new AbortController();
  const w = world({ text: () => { ac.abort(); return { runId: "r1" }; } });
  const outcome = await w.start({ kind: "factory", title: "t", body: "b" }, ac.signal);
  assert.deepEqual(w.cancelled, ["r1"]);
  assert.deepEqual(outcome, { ok: false, note: "Stopped.", runId: "r1", costUsd: null });
  assert.equal(w.listeners(), 0);
});

test("an already aborted signal starts nothing", async () => {
  const w = world();
  const ac = new AbortController();
  ac.abort();
  assert.deepEqual(await w.start({ kind: "loop", loopId: "test" }, ac.signal), { ok: false, note: "Stopped.", runId: null, costUsd: null });
  assert.deepEqual(w.started, []);
  assert.equal(w.listeners(), 0);
});

test("a starter that throws fails the step with its message and leaves no listener", async () => {
  const w = world({ startRun: () => { throw new Error("boom"); } });
  assert.deepEqual(await w.start({ kind: "loop", loopId: "test" }, new AbortController().signal), { ok: false, note: "boom", runId: null, costUsd: null });
  assert.equal(w.listeners(), 0);
});

test("a task that throws fails the step", async () => {
  const w = world({ task: undefined });
  w.deps.runTask = async () => { throw new Error("task crashed"); };
  const w2 = createStartTarget(w.deps);
  assert.deepEqual(await w2({ kind: "task", taskId: "x" }, new AbortController().signal), { ok: false, note: "task crashed", runId: null, costUsd: null });
});

const erroredEnd = (notice) => ({ type: "finished", runId: "r1", loopId: "test", projectRoot: "/p", notice, log: [], refused: false, manualShip: null });

test("a loop run that threw after it started fails with the error text when the grace ends", async () => {
  const w = world();
  const p = w.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
  await tick();
  w.emit(erroredEnd("The stage runner threw: boom"));
  assert.equal(w.pendingTimers().length, 1);
  w.fire();
  assert.deepEqual(await p, { ok: false, note: "The stage runner threw: boom", runId: "r1", costUsd: null });
  assert.equal(w.listeners(), 0);
});

test("a finished notice after a thrown run's error text still wins and clears the timer", async () => {
  const w = world();
  const p = w.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
  await tick();
  w.emit(erroredEnd("The stage runner threw: boom"));
  w.finish("r1", { statusCode: "success", statusSummary: "The loop passed.", costUsd: 0.1 });
  assert.deepEqual(await p, { ok: true, note: "The loop passed.", runId: "r1", costUsd: 0.1 });
  assert.equal(w.pendingTimers().length, 0);
  assert.equal(w.listeners(), 0);
});

test("a thrown run with no notice falls back to the run manager's reason, then to the default", async () => {
  const w = world({ notice: "The worktree is gone." });
  const p = w.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
  await tick();
  w.emit(erroredEnd(null));
  w.fire();
  assert.equal((await p).note, "The worktree is gone.");

  const w2 = world({ notice: null });
  const p2 = w2.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
  await tick();
  w2.emit(erroredEnd(null));
  w2.fire();
  assert.equal((await p2).note, "The run did not start.");
  assert.equal(w2.listeners(), 0);
});

test("a thrown run whose error arrives before its id is returned still fails with the error text", async () => {
  const w = world({ text: (world) => { world.emit(erroredEnd("The stage runner threw: early")); return { runId: "r1" }; } });
  const p = w.start({ kind: "factory", title: "t", body: "b" }, new AbortController().signal);
  await tick();
  w.fire();
  assert.deepEqual(await p, { ok: false, note: "The stage runner threw: early", runId: "r1", costUsd: null });
  assert.equal(w.listeners(), 0);
});

test("an Auto Task step carries the spend of the run it made", async () => {
  assert.deepEqual(await world({ task: { ok: true, summary: "done", costUsd: 0.25 } }).start({ kind: "task", taskId: "review.code" }, new AbortController().signal), { ok: true, note: "done", runId: null, costUsd: 0.25 });
});

test("merge: a merge target never falls through to the free-text Factory path", async () => {
  const w = world();
  const ac = new AbortController();
  // Aborted after a tick, so a step that wrongly started a run and waits for it ends here instead of hanging the test.
  const p = w.start({ kind: "merge", url: "https://github.com/o/r/pull/5" }, ac.signal);
  await tick();
  ac.abort();
  const out = await p;
  assert.equal(out.ok, false);
  assert.equal(w.calls.includes("startTextRun"), false, "no Factory run is started for a merge step");
  assert.equal(w.calls.includes("startRun"), false);
});
