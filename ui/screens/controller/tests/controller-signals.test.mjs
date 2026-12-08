import { test } from "node:test";
import assert from "node:assert/strict";
import {
  controllerBusy,
  noteControllerRunFinished,
  onControllerRunFinished,
  setControllerBusy,
  subscribeControllerBusy,
} from "../engine/signals.ts";

const RUN = { statusCode: "passed", statusSummary: "ok", costUsd: 0.5 };

test("a listener that throws does not stop the next listener", () => {
  const heard = [];
  const offBad = onControllerRunFinished(() => { throw new Error("listener failure"); });
  const offGood = onControllerRunFinished((runId, run) => heard.push([runId, run]));
  noteControllerRunFinished("run-1", RUN);
  offBad();
  offGood();
  assert.deepEqual(heard, [["run-1", RUN]]);
});

test("an unsubscribed listener is not called", () => {
  const heard = [];
  const off = onControllerRunFinished((runId) => heard.push(runId));
  off();
  noteControllerRunFinished("run-2", RUN);
  assert.deepEqual(heard, []);
});

test("controllerBusy follows setControllerBusy", () => {
  assert.equal(controllerBusy(), false);
  setControllerBusy(true);
  assert.equal(controllerBusy(), true);
  setControllerBusy(false);
  assert.equal(controllerBusy(), false);
});

test("a busy listener hears only real changes, and not after unsubscribe", () => {
  setControllerBusy(false);
  let calls = 0;
  const off = subscribeControllerBusy(() => { calls += 1; });
  setControllerBusy(false);
  assert.equal(calls, 0);
  setControllerBusy(true);
  assert.equal(calls, 1);
  setControllerBusy(true);
  assert.equal(calls, 1);
  off();
  setControllerBusy(false);
  assert.equal(calls, 1);
});

test("a busy listener that throws does not stop the next one", () => {
  setControllerBusy(false);
  let heard = 0;
  const offBad = subscribeControllerBusy(() => { throw new Error("listener failure"); });
  const offGood = subscribeControllerBusy(() => { heard += 1; });
  setControllerBusy(true);
  offBad();
  offGood();
  setControllerBusy(false);
  assert.equal(heard, 1);
});
