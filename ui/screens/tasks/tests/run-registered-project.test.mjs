// A scheduled run is bound to the project it started in: once another project is open it makes no host or file call
// that could act on that project's relative paths, and it ends as refused with a reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "../../shell/tests/helpers.mjs";

const { runRegisteredTask, setHostBridge } = await load("../tasks/tests/run-registered-entry.ts");

const ROOT = "/Users/u/proj";
const OTHER = "/Users/u/other";
const NO_CORE = { request: async () => { throw new Error("no core in this test"); } };

/** Records every host command; `answer` returns the reply for each. */
function hostSpy(answer) {
  const calls = [];
  setHostBridge({ async invoke(command, args) { calls.push(command); return answer(command, args); } });
  return calls;
}

/** A file API that records each call and answers "not found" (so the Regression loop is simply absent). */
function fsSpy() {
  const calls = [];
  const fs = {};
  for (const method of ["list", "read", "readRange", "write", "create", "rename", "copy", "remove", "gitStatus"]) {
    fs[method] = async () => {
      calls.push(method);
      throw Object.assign(new Error("not found"), { code: "not_found" });
    };
  }
  return { fs, calls };
}

function scheduledInput(fs, activeProject) {
  return { projectRoot: ROOT, promptOverride: null, scheduled: true, core: NO_CORE, fs, log: () => {}, activeProject };
}

test("a scheduled run whose project is no longer open makes no host or file call", async () => {
  const calls = hostSpy(() => { throw new Error("no host call expected"); });
  const { fs, calls: fsCalls } = fsSpy();
  const outcome = await runRegisteredTask("loop.regression", scheduledInput(fs, () => OTHER));
  assert.equal(outcome.code, "PROJECT_CHANGED");
  assert.equal(outcome.summary, "the project changed before this task ran");
  assert.deepEqual(calls, []);
  assert.deepEqual(fsCalls, []);
});

test("a switch while the run starts stops it before the Regression loop is read", async () => {
  let active = ROOT;
  const calls = hostSpy((command) => {
    if (command !== "loop_work_root") throw new Error(`unexpected ${command}`);
    active = OTHER; // the user switches project while the host answers
    return ROOT;
  });
  const { fs, calls: fsCalls } = fsSpy();
  const outcome = await runRegisteredTask("loop.regression", scheduledInput(fs, () => active));
  assert.equal(outcome.code, "PROJECT_CHANGED");
  assert.deepEqual(calls, ["loop_work_root"]);
  assert.deepEqual(fsCalls, [], "the loop file of the old project is not read in the new one");
});

test("with the project still open the run proceeds as before (no loop: refused, not project-changed)", async () => {
  const calls = hostSpy((command) => {
    if (command !== "loop_work_root") throw new Error(`unexpected ${command}`);
    return ROOT;
  });
  const { fs } = fsSpy();
  const outcome = await runRegisteredTask("loop.regression", scheduledInput(fs, () => ROOT));
  assert.equal(outcome.code, "NO_REGRESSION_LOOP");
  assert.deepEqual(calls, ["loop_work_root"]);
});

test("a store root spelled with a trailing slash and Windows separators is the same project as the scheduled root", async () => {
  const calls = hostSpy((command) => {
    if (command !== "loop_work_root") throw new Error(`unexpected ${command}`);
    return "C:/proj";
  });
  const { fs } = fsSpy();
  const outcome = await runRegisteredTask("loop.regression", { ...scheduledInput(fs, () => "C:\\proj\\"), projectRoot: "C:/proj" });
  assert.equal(outcome.code, "NO_REGRESSION_LOOP", "the run proceeds: the roots name one project");
  assert.deepEqual(calls, ["loop_work_root"]);
});
