import { test } from "node:test";
import assert from "node:assert/strict";
import {
  controllerBusy,
  noteControllerRunFinished,
  onControllerRunFinished,
  setControllerBusy,
} from "../native/controller/signals.ts";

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
