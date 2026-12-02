import { test } from "node:test";
import assert from "node:assert/strict";
import { runTask } from "../runner.ts";

const FAULT = "---\nstatus: fixed\nprompt: what is 2+2?\nresponse: 4\nverify: npm test\n---\n";

function fakeFs() {
  return {
    async list(path) {
      return { entries: path === "system/faults" ? [{ name: "a.md", path: "system/faults/a.md", kind: "file" }] : [] };
    },
    async read(path) {
      return path === "system/faults/a.md" ? { status: "ok", text: FAULT, hash: "h" } : { status: "missing", text: null, hash: null };
    },
  };
}

test("Regression runs the Loop regression stage and never the agent", async () => {
  const coreCalls = [];
  const hostCalls = [];
  const result = await runTask("regression", {
    projectRoot: "/p",
    core: { request: async (path) => { coreCalls.push(path); throw new Error("the agent must not run"); } },
    host: async (command) => {
      hostCalls.push(command);
      if (command === "loop_work_root") return "/p";
      if (command === "loop_run_fault_verify") return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      return null;
    },
    fs: fakeFs(),
    log: () => {},
    approvalToken: async () => "token",
    changedPaths: async () => [],
    revert: async () => {},
    actions: {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.runner, "shell");
  assert.deepEqual(coreCalls, []);
  assert.ok(hostCalls.includes("loop_run_fault_verify"));
  assert.match(result.output, /verify passed/);
});

// A fault-verify result that did not run to completion (timeout, cancel) or a verify that exited non-zero: the task's
// regression sweep must fail in the first case without writing the fault, and must not write on a cancel.
function writableFs(writes) {
  return {
    ...fakeFs(),
    async write(path, text) { writes.push({ path, text }); },
  };
}

function runWithVerify(verifyResult, writes) {
  return runTask("regression", {
    projectRoot: "/p",
    core: { request: async () => { throw new Error("the agent must not run"); } },
    host: async (command) => {
      if (command === "loop_work_root") return "/p";
      if (command === "loop_run_fault_verify") return verifyResult;
      return null;
    },
    fs: writableFs(writes),
    log: () => {},
    approvalToken: async () => "token",
    changedPaths: async () => [],
    revert: async () => {},
    actions: {},
  });
}

test("a timed-out fault verify fails the task but reopens nothing", async () => {
  const writes = [];
  const result = await runWithVerify({ exitCode: null, stdout: "", stderr: "", timedOut: true }, writes);
  assert.equal(result.ok, false);
  assert.match(result.output, /could not verify \(timed out/);
  assert.deepEqual(writes, []);
});

test("a cancelled fault verify fails the task as cancelled and reopens nothing", async () => {
  const writes = [];
  const result = await runWithVerify({ exitCode: null, stdout: "", stderr: "", timedOut: false, cancelled: true }, writes);
  assert.equal(result.ok, false);
  assert.deepEqual(writes, []);
});

test("a fault verify that exits non-zero reopens the fault", async () => {
  const writes = [];
  const result = await runWithVerify({ exitCode: 1, stdout: "", stderr: "x.md:3: boom", timedOut: false }, writes);
  assert.equal(result.ok, false);
  assert.deepEqual(writes.map((w) => w.path), ["system/faults/a.md"]);
  assert.match(writes[0].text, /^status: open$/m);
});
