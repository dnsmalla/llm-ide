// Graph generation is not available in ssh server mode yet (Ruling 13): the Graph stage is skipped with a visible reason,
// and Test Map goes straight to its fallback. Both must never call graph_generate in ssh mode.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createStageDeps, GRAPH_REFRESH_SKIPPED_IN_SSH, GRAPH_UNAVAILABLE_IN_SSH } from "../stage-exec.ts";
import { runNativeLoop } from "../runner.ts";

const stage = (over = {}) => ({
  id: "g1", name: "Code graph", kind: "codeGraph", command: null, order: 0, skillId: null, targetPath: null, outputPath: null, prompt: null,
  isDefault: true, enabled: true, defaultKey: "code-graph", severity: "blocking", timeoutSeconds: null, detectedCommand: null,
  check: null, testOp: null, graphOp: "snapshot", allowsRepair: false, defaultRevision: null, disabledByDetection: null, raw: null, ...over,
});
const testMapStage = () => stage({ id: "tm", name: "Test Map", kind: "testMap", defaultKey: "test-map", graphOp: null, testOp: "map" });
const loop = (s) => ({ id: "L", name: "Test", isPrimary: false, goal: null, acceptanceCriteria: null, scopeGlobs: [], defaultKey: "test", runsOnSchedule: false, inputPath: null, config: { stages: [s], maxIterations: 1, consecutiveFailureStop: 2, wallClockBudgetSeconds: null, pauseTimeoutSeconds: 0, maxRepairsPerStage: 1, repairModel: null, protectedPathPolicy: "revert", writeSummaryNote: false, extraProtectedGlobs: [], useWorktreesForConcurrentRuns: false, alwaysUseWorktree: true, openMergeRequest: true, refactorBatchesPerRun: null } });

/** A context whose host records every command; the fs has no files and accepts writes. */
function world(serverFiles) {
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
    host: async (command) => { hostCalls.push(command); return null; },
    core: { async request() { return {}; } }, log: (line) => logs.push(line),
    approvalToken: async () => "t", isCancelled: () => false, markCancelled() {},
  };
  return { ctx, hostCalls, logs };
}

test("ssh: the Graph stage is skipped with the visible reason, never calls graph_generate, and does not fail", async () => {
  const { ctx, hostCalls } = world(true);
  const s = stage();
  const r = await createStageDeps(ctx, loop(s)).runStage(s, []);
  assert.equal(r.ok, true, "a skipped graph stage does not fail the run");
  assert.equal(r.skipped, GRAPH_UNAVAILABLE_IN_SSH);
  assert.equal(r.output, GRAPH_UNAVAILABLE_IN_SSH);
  assert.deepEqual(hostCalls.filter((c) => c === "graph_generate"), [], "no graph_generate call in ssh mode");
});

test("local: the Graph stage still calls graph_generate (the guard is ssh-only)", async () => {
  const { ctx, hostCalls } = world(false);
  const s = stage();
  const r = await createStageDeps(ctx, loop(s)).runStage(s, []);
  assert.equal(r.skipped, undefined, "a local graph stage is not skipped");
  assert.ok(hostCalls.includes("graph_generate"), "the local stage calls the host command");
});

test("ssh: Test Map goes straight to its fallback and never calls graph_generate", async () => {
  const { ctx, hostCalls, logs } = world(true);
  const s = testMapStage();
  const r = await createStageDeps(ctx, loop(s)).runStage(s, []);
  assert.deepEqual(hostCalls.filter((c) => c === "graph_generate"), [], "no graph_generate call in ssh mode");
  assert.ok(logs.includes(GRAPH_REFRESH_SKIPPED_IN_SSH), "the fallback is logged as the reason");
  assert.equal(typeof r.ok, "boolean", "Test Map still produces its own result");
});

test("local: Test Map refreshes the graph through graph_generate", async () => {
  const { ctx, hostCalls } = world(false);
  const s = testMapStage();
  await createStageDeps(ctx, loop(s)).runStage(s, []);
  assert.ok(hostCalls.includes("graph_generate"), "the local Test Map calls the host command");
});

test("ssh: a skipped Graph stage is reported as skipped (not a result) and the run still passes", async () => {
  const { ctx, hostCalls } = world(true);
  const s = stage();
  const config = loop(s).config;
  const events = [];
  const out = await runNativeLoop(config, { ...createStageDeps(ctx, loop(s)), log() {}, onProgress: (e) => events.push(e) });
  assert.equal(out.passed, true, "a skipped stage does not fail the loop");
  assert.deepEqual(events.filter((e) => e.type === "stage-skipped").map((e) => e.stage.id), ["g1"]);
  assert.deepEqual(events.filter((e) => e.type === "stage-result"), [], "a skipped stage has no pass or fail result");
  assert.deepEqual(hostCalls.filter((c) => c === "graph_generate"), []);
});
