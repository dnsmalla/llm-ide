// The Graph stage and Test Map generate the graph through the host command in both modes. In ssh mode the host runs the
// same generation on the server (the helper's Graph job), so nothing is skipped and the map reads the server's graph.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createStageDeps } from "../stage-exec.ts";
import { runNativeLoop } from "../runner.ts";

const stage = (over = {}) => ({
  id: "g1", name: "Code graph", kind: "codeGraph", command: null, order: 0, skillId: null, targetPath: null, outputPath: null, prompt: null,
  isDefault: true, enabled: true, defaultKey: "code-graph", severity: "blocking", timeoutSeconds: null, detectedCommand: null,
  check: null, testOp: null, graphOp: "snapshot", allowsRepair: false, defaultRevision: null, disabledByDetection: null, raw: null, ...over,
});
const testMapStage = () => stage({ id: "tm", name: "Test Map", kind: "testMap", defaultKey: "test-map", graphOp: null, testOp: "map" });
const loop = (s) => ({ id: "L", name: "Test", isPrimary: false, goal: null, acceptanceCriteria: null, scopeGlobs: [], defaultKey: "test", runsOnSchedule: false, inputPath: null, config: { stages: [s], maxIterations: 1, consecutiveFailureStop: 2, wallClockBudgetSeconds: null, pauseTimeoutSeconds: 0, maxRepairsPerStage: 1, repairModel: null, protectedPathPolicy: "revert", writeSummaryNote: false, extraProtectedGlobs: [], useWorktreesForConcurrentRuns: false, alwaysUseWorktree: true, openMergeRequest: true, refactorBatchesPerRun: null } });

/** A context whose host records every command. `graphFails` makes graph_generate throw, as a failed server run does. */
function world(serverFiles, { graphFails = false } = {}) {
  const hostCalls = [];
  const logs = [];
  const fs = {
    async read() { const e = new Error("nf"); e.code = "not_found"; throw e; },
    async list() { return { entries: [] }; },
    async write() { return { hash: "h" }; },
    async stat() { const e = new Error("nf"); e.code = "not_found"; throw e; },
  };
  const ctx = {
    serverFiles, projectRoot: "/p", runId: null, runRoot: "/p", fs,
    host: async (command) => {
      hostCalls.push(command);
      if (command === "graph_generate" && graphFails) throw new Error("boom");
      return null;
    },
    core: { async request() { return {}; } }, log: (line) => logs.push(line),
    approvalToken: async () => "t", isCancelled: () => false, markCancelled() {},
  };
  return { ctx, hostCalls, logs };
}

test("ssh: the Graph stage generates on the server through graph_generate and is not skipped", async () => {
  const { ctx, hostCalls } = world(true);
  const s = stage();
  const r = await createStageDeps(ctx, loop(s)).runStage(s, []);
  assert.equal(r.skipped, undefined, "an ssh graph stage is not skipped");
  assert.ok(hostCalls.includes("graph_generate"), "the ssh stage calls the host command");
});

test("local: the Graph stage still calls graph_generate", async () => {
  const { ctx, hostCalls } = world(false);
  const s = stage();
  const r = await createStageDeps(ctx, loop(s)).runStage(s, []);
  assert.equal(r.skipped, undefined, "a local graph stage is not skipped");
  assert.ok(hostCalls.includes("graph_generate"), "the local stage calls the host command");
});

test("ssh: Test Map refreshes the server's graph through graph_generate and logs no fallback", async () => {
  const { ctx, hostCalls, logs } = world(true);
  const s = testMapStage();
  const r = await createStageDeps(ctx, loop(s)).runStage(s, []);
  assert.ok(hostCalls.includes("graph_generate"), "the ssh Test Map calls the host command");
  assert.equal(logs.some((line) => line.startsWith("graph not refreshed")), false, "a successful refresh logs no fallback");
  assert.equal(typeof r.ok, "boolean", "Test Map still produces its own result");
});

test("ssh: Test Map falls back to the last graph and logs why when graph_generate fails", async () => {
  const { ctx, logs } = world(true, { graphFails: true });
  const s = testMapStage();
  const r = await createStageDeps(ctx, loop(s)).runStage(s, []);
  assert.ok(logs.some((line) => line === "graph not refreshed: boom; the map uses the last graph or file matching"), "the failure is logged as the reason");
  assert.equal(typeof r.ok, "boolean", "Test Map still produces its own result");
});

test("ssh: the Graph stage reports a result instead of being skipped", async () => {
  const { ctx, hostCalls } = world(true);
  const s = stage();
  const events = [];
  await runNativeLoop(loop(s).config, { ...createStageDeps(ctx, loop(s)), log() {}, onProgress: (e) => events.push(e) });
  assert.deepEqual(events.filter((e) => e.type === "stage-skipped"), [], "no graph stage is skipped in ssh mode");
  assert.equal(events.filter((e) => e.type === "stage-result").length, 1, "the graph stage has a pass or fail result");
  assert.ok(hostCalls.includes("graph_generate"));
});
