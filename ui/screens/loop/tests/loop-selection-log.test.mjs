import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const screen = readFileSync(new URL("../native/NativeLoopScreen.tsx", import.meta.url), "utf8");

function selectLoopBody() {
  const start = screen.indexOf("const selectLoop = (l: LoopDefinition) => {");
  assert.notEqual(start, -1, "the Loop page has a loop selector");
  const end = screen.indexOf("\n  };", start);
  assert.notEqual(end, -1, "the loop selector closes");
  return screen.slice(start, end);
}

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
