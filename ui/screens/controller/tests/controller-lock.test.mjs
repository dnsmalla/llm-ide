// The controller lock is wired by source text: the schedulers ask controllerBusy(), and the run manager's own start
// functions never do (the controller itself calls them). Reads sources the way no-duplicate-helpers.test.mjs does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(fileURLToPath(import.meta.url), "../../../../..");

function read(file) {
  return readFileSync(resolve(REPO, file), "utf8");
}

test("every scheduler asks controllerBusy", () => {
  for (const file of ["ui/screens/tasks/scheduler-host.ts", "ui/screens/loop/native/loop-schedule-wiring.ts", "ui/screens/shell/self-heal-auto-host.ts", "ui/screens/loop/native/run-manager-host.ts"]) {
    assert.match(read(file), /controllerBusy\(\)/, file);
  }
});

test("the run manager's own start functions do not ask it", () => {
  assert.doesNotMatch(read("ui/screens/loop/native/run-manager.ts"), /controllerBusy/);
  assert.doesNotMatch(read("ui/screens/tasks/run-registered.ts"), /controllerBusy/);
});

test("the shell passes the lock to every section", () => {
  const shell = read("ui/screens/shell/Shell.tsx");
  assert.match(shell, /subscribeControllerBusy/);
  const calls = shell.match(/sectionInert\([^)]*\)/g) ?? [];
  assert.ok(calls.length > 0, "Shell.tsx must call sectionInert");
  for (const call of calls) assert.equal(call.split(",").length, 4, call);
});
