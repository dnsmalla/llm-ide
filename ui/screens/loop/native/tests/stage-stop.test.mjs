// Pins the Stop fixes in NativeLoopScreen.tsx by reading its source text (the component is not mounted in tests).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, "..", "NativeLoopScreen.tsx"), "utf8");

/** Returns the text from `startMarker` up to (not including) the next line starting with `endMarker`. */
function bodyBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `missing ${endMarker} after ${startMarker}`);
  return source.slice(start, end);
}

const stageBody = bodyBetween("const runSelectedStage = async () => {", "\n  const save = async");
const startBody = bodyBetween("const startManaged = ", "\n  const runLoop = ");

test("a Stop from an earlier run does not cancel the next Run stage", () => {
  const reset = stageBody.indexOf("cancelledRef.current = false");
  assert.notEqual(reset, -1);
  assert.ok(reset < stageBody.indexOf("stageContext("), "reset must come before the stage context is built");
});

test("Stop aborts a single Run stage through a fresh abort signal", () => {
  const controller = stageBody.indexOf("runAbortRef.current = new AbortController()");
  assert.notEqual(controller, -1);
  assert.ok(controller < stageBody.indexOf("stageContext("), "the signal must exist before the stage context reads it");
  assert.ok(stageBody.indexOf("runAbortRef.current = null") > stageBody.indexOf("finally"), "the signal must be cleared in finally");
});

test("starting a loop run closes only this loop's open Review panel before the run starts", () => {
  const close = startBody.indexOf("cur.entry.loopId === target.id ? null : cur");
  assert.notEqual(close, -1);
  assert.ok(close < startBody.indexOf("startRun("), "the old Review panel must close before the new run starts");
});

test("a stage whose approval outlived the start of another run does not touch that run's cancel state", () => {
  const guard = stageBody.indexOf("if (runningRef.current || startingRef.current)");
  assert.notEqual(guard, -1);
  assert.ok(guard < stageBody.indexOf("cancelledRef.current = false"), "the run-in-progress guard must come before the cancel reset");
});

const factoryBody = bodyBetween("const executeFactoryGated = async", "\n  const executeLoop = ");
const executeBody = bodyBetween("const executeLoop = async", "\n  /** Hands a non-Factory loop");
const stopBody = bodyBetween("const stopRun = () => {", "\n  // Pause holds");

test("Stop is offered while a Factory run is being prepared", () => {
  assert.ok(source.includes("busy || starting || queued > 0 ? <button type=\"button\" className=\"loop-btn\" onClick={stopRun}>"));
});

test("Stop during preparation keeps the run from beginning", () => {
  const check = factoryBody.indexOf("if (stopStartRef.current)");
  const begin = factoryBody.indexOf("runningRef.current = true");
  assert.notEqual(check, -1, "missing the stop check");
  assert.notEqual(begin, -1, "missing runningRef.current = true");
  assert.ok(check < begin, "the stop check must come before the run is marked running");
  assert.ok(!factoryBody.slice(check, begin).includes("await"), "no await may sit between the stop check and runningRef.current = true");
  assert.ok(factoryBody.indexOf("RUN.json") > begin, "the marker write must come after runningRef.current = true");
});

test("stopRun marks a run that is still being prepared", () => {
  assert.ok(stopBody.includes("startGateRef.current.held && !runningRef.current"));
  assert.ok(stopBody.includes("stopStartRef.current = true"));
});

test("a new start forgets an earlier Stop", () => {
  const reset = executeBody.indexOf("stopStartRef.current = false");
  assert.notEqual(reset, -1);
  assert.ok(reset < executeBody.indexOf("await executeFactoryGated("), "the reset must come before the start");
});
