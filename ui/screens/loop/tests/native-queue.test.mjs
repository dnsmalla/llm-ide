import { test } from "node:test";
import assert from "node:assert/strict";
import { loadQueue, takeLegacyQueue } from "../native/queue.ts";
import { createStartGate } from "../native/start-gate.ts";

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k), map };
}

test("an old persisted queue is answered once, removed, and never restarted", () => {
  const storage = memoryStorage();
  const key = (root) => `llmide.loopQueue.v1.${root}`;
  storage.setItem(key("/p"), JSON.stringify([{ loopId: "a", scheduled: false, at: "t" }, { loopId: "b", scheduled: true, at: "t", command: "x" }, { loopId: "gone", scheduled: false, at: "t" }]));
  storage.setItem(key("/other"), JSON.stringify([{ loopId: "z", scheduled: false, at: "t" }]));
  const loops = [{ id: "a", name: "Plan" }, { id: "b", name: "Test" }];
  assert.deepEqual(loadQueue("/p", storage).map((x) => x.loopId), ["a", "b", "gone"]);
  const notice = takeLegacyQueue("/p", loops, storage);
  assert.match(notice, /^3 runs queued by an older version were not restarted/);
  assert.match(notice, /“Plan”, “Test”/);
  assert.match(notice, /Start them again with ▶ Run\./);
  assert.deepEqual(loadQueue("/p", storage), [], "the stored queue is gone");
  assert.equal(takeLegacyQueue("/p", loops, storage), null, "answered once");
  assert.deepEqual(loadQueue("/other", storage).map((x) => x.loopId), ["z"], "another project's queue is untouched");
  const one = memoryStorage();
  one.setItem(key("/p"), JSON.stringify([{ loopId: "a", scheduled: false, at: "t" }]));
  assert.match(takeLegacyQueue("/p", loops, one), /^1 run queued by an older version was not restarted \(“Plan”\)\. Start it again/);
  assert.equal(takeLegacyQueue("/p", loops, memoryStorage()), null);
});

test("the start gate lets one start through until it is released", () => {
  const gate = createStartGate();
  assert.equal(gate.held, false);
  assert.equal(gate.tryAcquire(), true);
  assert.equal(gate.held, true);
  assert.equal(gate.tryAcquire(), false, "a second start in the same tick is refused");
  gate.release();
  assert.equal(gate.tryAcquire(), true);
});

test("a Factory start still goes through the gate before its first await, and a blocked one is refused", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../native/NativeLoopScreen.tsx", import.meta.url), "utf8");
  const wrapper = src.slice(src.indexOf("const executeLoop = async"), src.indexOf("const startManaged ="));
  assert.ok(wrapper.indexOf("tryAcquire()") < wrapper.indexOf("await "), "the gate is taken before any await");
  assert.match(wrapper, /finally \{\s*startGateRef\.current\.release\(\)/);
  assert.match(wrapper, /Another run is starting/);
});

test("a non-Factory run goes to the run manager through loopRunItem, and the page keeps no queue of its own", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../native/NativeLoopScreen.tsx", import.meta.url), "utf8");
  const start = src.slice(src.indexOf("const startManaged ="), src.indexOf("const runLoop ="));
  assert.match(start, /startRun\(root, loopRunItem\(target, \{ \.\.\.\(command \? \{ command \} : \{\}\) \}\), "full"\)/);
  assert.match(start, /installRunManagerHost\(\)/, "the host is wired before startRun");
  for (const gone of ["queueRef", "saveQueue", "persistQueue", "enqueueLoop", "waitingRef", "resumeQueue", "llmide-loop-board-notice", "setLiveCard", "runLoopWithDriver\\(\\{\\s*target, runConfig, runDeps, activeRun, oneItem: p"]) {
    assert.equal(new RegExp(gone).test(src), false, `${gone} is gone from the page`);
  }
  assert.match(src, /takePending\("goto-section"\)/, "the Controller's Open loop anchor is consumed");
  assert.doesNotMatch(src, /takePending\("run-loop"\)/, "run-loop still goes to the Board, not this page");
  // the page observes the manager: run log, pause, stop, queue, end event
  assert.match(src, /subscribeLoopRunEvents\(\(e\) =>/);
  assert.match(src, /setRunPaused\(managed\.runId, true\)/);
  assert.match(src, /cancelRun\(r\.runId\)/);
  assert.match(src, /if \(ship\) setShipRun\(\{ info: ship\.info,/, "a held run opens the Ship panel from the end event");
});

