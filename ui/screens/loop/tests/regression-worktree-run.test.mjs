import { test } from "node:test";
import assert from "node:assert/strict";
import { runOneStage } from "../native/stage-exec.ts";

// A Regression step in a worktree run: the fault reports come from the PROJECT, and only the verify command is sent
// with the run id, so the host runs it in the run's worktree.

const FAULT_TEXT = "---\nstatus: fixed\nprompt: p\nresponse: r\nverify: printf ok\n---\nnotes\n";
const stage = { id: "r1", name: "Regression", kind: "regressionSweep", enabled: true, severity: "blocking", order: 0, timeoutSeconds: null };
const target = { id: "l1", name: "Loop", config: { stages: [stage] } };

function fakeCtx(runId, hostCalls, listed) {
  const ok = { exitCode: 0, stdout: "", stderr: "", timedOut: false, cancelled: false };
  return {
    projectRoot: "/p",
    runId,
    runRoot: runId ? `/p/system/loop-worktrees/${runId}` : "/p",
    fs: {
      list: async (path) => {
        listed.push(path);
        if (path !== "system/faults") throw new Error("not found");
        return { entries: [{ name: "f.md", path: "system/faults/f.md", kind: "file" }] };
      },
      read: async () => ({ status: "ok", text: FAULT_TEXT }),
    },
    host: async (command, args) => {
      hostCalls.push({ command, args });
      return ok;
    },
    core: { request: async () => ({}) },
    log: () => {},
    approvalToken: async () => "tok-1",
    isCancelled: () => false,
    markCancelled: () => {},
  };
}

test("a worktree run's Regression step passes its run id to the fault verify host call", async () => {
  const hostCalls = [];
  const listed = [];
  const result = await runOneStage(fakeCtx("run-1", hostCalls, listed), stage, target, [], { reason: null, isError: false });
  assert.equal(result.ok, true, result.output);
  const verify = hostCalls.find((c) => c.command === "loop_run_fault_verify");
  assert.ok(verify, "the fault verify runs through the host");
  assert.deepEqual(verify.args, { rel: "system/faults/f.md", approvalToken: "tok-1", timeoutSecs: null, runId: "run-1" });
  assert.ok(listed.includes("system/faults"), "the fault reports are read from the project");
  assert.ok(listed.every((p) => !p.includes("loop-worktrees")), "no fault folder inside the worktree is read");
});

test("a main-tree Regression step keeps the legacy host call with no run id", async () => {
  const hostCalls = [];
  const listed = [];
  const result = await runOneStage(fakeCtx(null, hostCalls, listed), stage, target, [], { reason: null, isError: false });
  assert.equal(result.ok, true, result.output);
  const verify = hostCalls.find((c) => c.command === "loop_run_fault_verify");
  assert.deepEqual(verify.args, { rel: "system/faults/f.md", approvalToken: "tok-1", timeoutSecs: null });
});
