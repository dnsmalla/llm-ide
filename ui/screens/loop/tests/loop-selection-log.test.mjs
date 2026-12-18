import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const screen = readFileSync(new URL("../native/NativeLoopScreen.tsx", import.meta.url), "utf8");

function functionBody(name) {
  const start = screen.indexOf(name);
  assert.notEqual(start, -1, `the Loop page has ${name}`);
  const end = screen.indexOf("\n  };", start);
  assert.notEqual(end, -1, `${name} closes`);
  return screen.slice(start, end);
}

const selectLoopBody = () => functionBody("const selectLoop = (l: LoopDefinition) => {");

test("selecting a loop shows that loop's latest run instead of the previous loop's log", () => {
  const body = selectLoopBody();
  assert.match(body, /const latest = runs\.find\(\(r\) => r\.loopId === l\.id\)/);
  assert.match(body, /void openRun\(latest\)/);
});

test("selecting a loop with no run clears the previous log and notice", () => {
  const body = selectLoopBody();
  assert.match(body, /setRunLog\(\[\]\)/);
  assert.match(body, /setNotice\(null\)/);
  assert.match(body, /setSelectedRun\(null\)/);
});

test("selecting a loop while a run is active keeps that run's live log", () => {
  const body = selectLoopBody();
  assert.match(body, /runningRef\.current \|\| runningStageRef\.current \|\| startingRef\.current \|\| startGateRef\.current\.held \|\| managedActive !== null/);
});

test("Run stage closes an auto-opened past run so the new live log is visible", () => {
  const body = functionBody("const runSelectedStage = async () => {");
  assert.match(body, /setSelectedRun\(null\)/);
  assert.match(body, /setRunRecord\(null\)/);
});

test("starting a managed run closes an auto-opened past run", () => {
  const body = functionBody("const startManaged = (target: LoopDefinition, command: string | undefined) => {");
  assert.match(body, /setSelectedRun\(null\)/);
  assert.match(body, /setRunRecord\(null\)/);
});

test("a queued managed run becoming active closes an auto-opened past run", () => {
  const start = screen.indexOf("const run = managedActive;");
  const end = screen.indexOf("}, [managedActive]);", start);
  assert.notEqual(end, -1, "the managed-run mirror effect closes");
  const body = screen.slice(start, end);
  assert.match(body, /setSelectedRun\(null\)/);
  assert.match(body, /setRunRecord\(null\)/);
});

test("the first load and a programmatic loop choice open the selected loop's latest run", () => {
  const start = screen.indexOf("const loopLogSeenRef");
  assert.notEqual(start, -1, "the Loop page applies the selected log");
  const end = screen.indexOf("}, [runsLoaded, selectedLoopId, runs, managedActive, openRun]);", start);
  assert.notEqual(end, -1, "the selection effect closes");
  const body = screen.slice(start, end);
  assert.match(body, /loopLogSeenRef\.current === selectedLoopId/);
  assert.match(body, /const latest = runs\.find\(\(r\) => r\.loopId === selectedLoopId\)/);
  assert.match(body, /void openRun\(latest\)/);
  assert.doesNotMatch(body, /setNotice\(null\)/, "a programmatic selection keeps its own page notice");
});

test("the live-log Copy/Clear controls are not shown for a past run", () => {
  const start = screen.indexOf('<aside className="loop-log"');
  const end = screen.indexOf("{selectedRun ? (", start);
  assert.notEqual(end, -1, "the run-log panel switches between live and past");
  const header = screen.slice(start, end);
  assert.match(header, /\{selectedRun === null \? <>[\s\S]*?Copy<\/button>[\s\S]*?Clear<\/button><\/> : null\}/);
});

test("the Controller loop jump clears the stale run notice", () => {
  const start = screen.indexOf("if (requestedLoopId === null");
  assert.notEqual(start, -1, "the Loop page handles requested loops");
  const end = screen.indexOf("}, [store, requestedLoopId]);", start);
  assert.notEqual(end, -1, "the requested-loop effect closes");
  const body = screen.slice(start, end);
  assert.match(body, /setNotice\(null\)/);
});
