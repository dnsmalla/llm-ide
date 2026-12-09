import { test } from "node:test";
import assert from "node:assert/strict";
import * as m from "../native/model.ts";
import * as s from "../native/store.ts";

test("loop.json decodes the current schema with tolerant stage defaults", () => {
  const store = m.decodeProjectStore({ schemaVersion: 2, loops: [{ id: "l", name: "Regression", isPrimary: true, runsOnSchedule: true, config: { stages: [{ name: "Test", kind: "shellCommand", order: 1, command: "npm test" }] } }] });
  assert.equal(store.loops.length, 1);
  assert.equal(store.loops[0].config.stages[0].enabled, true);
  assert.equal(store.loops[0].config.stages[0].severity, "blocking");
  assert.equal(store.loops[0].config.maxIterations, 3, "a stored 10 is clamped to the 3-round maximum");
});

test("legacy bare config becomes one Primary Main Loop and unknown stages survive", () => {
  const store = m.decodeProjectStore({ stages: [{ name: "Custom", kind: "future-thing", order: 0 }] });
  assert.equal(store.loops[0].name, "Main Loop");
  assert.equal(store.loops[0].isPrimary, true);
  assert.equal(store.loops[0].config.stages[0].kind, "unsupported");
  const encoded = JSON.parse(m.encodeProjectStore(store));
  assert.equal(encoded.loops[0].config.stages[0].kind, "future-thing");
});

test("primary/manual-only helpers follow the Mac rules", () => {
  const store = m.decodeProjectStore({ loops: [{ name: "A", isPrimary: false, config: { stages: [] } }, { name: "B", isPrimary: true, config: { stages: [] } }] });
  assert.equal(s.primaryLoop(store).name, "B");
  // A refactoring loop is one with a Refactor Apply step (switched off or not), however it was made.
  const refactor = m.decodeProjectStore({ loops: [{ name: "R", defaultKey: "refactor", config: { stages: [{ name: "x", kind: "skill", skillId: "skills/refactor-apply", enabled: false, order: 0 }] } }] }).loops[0];
  assert.equal(s.isManualOnly(refactor), true);
  const skill = m.decodeProjectStore({ loops: [{ name: "S", config: { stages: [{ name: "x", kind: "skill", skillId: "skills/refactor-apply", enabled: true, order: 0 }] } }] }).loops[0];
  assert.equal(s.isManualOnly(skill), true);
  const writer = m.decodeProjectStore({ loops: [{ name: "W", config: { stages: [{ name: "x", kind: "skill", skillId: "skills/test-gap-writer", enabled: true, order: 0 }] } }] }).loops[0];
  assert.equal(s.isManualOnly(writer), false);
});

function fakeFs(contents, hash = "h1") {
  const calls = [];
  return {
    calls,
    async read(path) { if (contents === null) throw Object.assign(new Error("missing"), { code: "missing" }); return { path, status: "ok", size: contents.length, mtime_ms: 0, hash, text: contents, encoding: "utf-8", bom: false, eol: "lf", read_only: false }; },
    async write(path, text, opts) { calls.push({ path, text, opts }); return { path, size: text.length, mtime_ms: 0, hash: "h2" }; },
  };
}

test("store reads current loop.json and writes with the read hash", async () => {
  const fs = fakeFs(JSON.stringify({ schemaVersion: 2, loops: [{ name: "L", config: { stages: [] } }] }));
  const loaded = await s.loadLoops(fs);
  assert.equal(loaded.kind, "ok");
  const saved = await s.saveLoops(fs, loaded.store, loaded.hash);
  assert.equal(saved.hash, "h2");
  assert.equal(fs.calls[0].opts.expected_hash, "h1");
  assert.match(fs.calls[0].text, /"schemaVersion": 2/);
});

test("store distinguishes missing from corrupt and never overwrites silently", async () => {
  assert.equal((await s.loadLoops(fakeFs(null))).kind, "missing");
  assert.equal((await s.loadLoops(fakeFs("{not json"))).kind, "corrupt");
  assert.equal((await s.loadLoops(fakeFs(JSON.stringify({ nope: true })))).kind, "corrupt");
});

test("isNativeRunnable is the single list of kinds the native runner executes", () => {
  for (const kind of ["shellCommand", "regressionSweep", "skill", "artifactCheck", "codeGraph", "testPrune"]) assert.equal(m.isNativeRunnable({ kind, testOp: null }), true, kind);
  for (const testOp of ["structure", "map", "ledger"]) assert.equal(m.isNativeRunnable({ kind: "testMap", testOp }), true, testOp);
  assert.equal(m.isNativeRunnable({ kind: "testMap", testOp: null }), false);
  for (const kind of ["incidentTriage", "sdkSurfaceDiff", "unsupported"]) assert.equal(m.isNativeRunnable({ kind, testOp: null }), false, kind);
});

test("runOnce defaults to false and round-trips when true", () => {
  const store = m.decodeProjectStore({ schemaVersion: 2, loops: [{ id: "l", name: "F", config: { stages: [
    { id: "a", name: "Plain", kind: "shellCommand", order: 0 },
    { id: "b", name: "Once", kind: "skill", order: 1, runOnce: true },
    { id: "c", name: "Junk", kind: "shellCommand", order: 2, runOnce: "yes" },
  ] } }] });
  const [plain, once, junk] = store.loops[0].config.stages;
  assert.equal(plain.runOnce, false);
  assert.equal(once.runOnce, true);
  assert.equal(junk.runOnce, false, "a non-boolean decodes as false");
  const encoded = JSON.parse(m.encodeProjectStore(store)).loops[0].config.stages;
  assert.equal(encoded[1].runOnce, true);
  assert.equal("runOnce" in encoded[0], false, "false is not written");
  assert.equal("runOnce" in encoded[2], false, "false is not written");
});

test("verdict check survives a decode/encode round trip", () => {
  const check = { verdict: { path: ".factory/READINESS.md", line: "Verdict: ready" } };
  const store = m.decodeProjectStore({ schemaVersion: 2, loops: [{ id: "l", name: "F", config: { stages: [{ id: "g", name: "Intake gate", kind: "artifactCheck", order: 0, check }] } }] });
  const again = m.decodeProjectStore(JSON.parse(m.encodeProjectStore(store)));
  assert.deepEqual(again.loops[0].config.stages[0].check, check);
});

test("stageDelaySeconds defaults to 2, clamps to 0..60, rounds, and ignores non-numbers", () => {
  const seconds = (v) => m.decodeConfig(v === undefined ? {} : { stageDelaySeconds: v }).stageDelaySeconds;
  assert.equal(seconds(undefined), 2);
  assert.equal(seconds("5"), 2, "a string is invalid");
  assert.equal(seconds(Infinity), 2, "a non-finite number is invalid");
  assert.equal(seconds(-4), 0);
  assert.equal(seconds(999), 60);
  assert.equal(seconds(2.6), 3);
});

test("stageDelaySeconds is written only when it differs from the default 2", () => {
  const store = (v) => m.decodeProjectStore({ loops: [{ name: "L", config: { stages: [], stageDelaySeconds: v } }] });
  assert.equal("stageDelaySeconds" in JSON.parse(m.encodeProjectStore(store(2))).loops[0].config, false);
  assert.equal(JSON.parse(m.encodeProjectStore(store(0))).loops[0].config.stageDelaySeconds, 0);
  assert.equal(m.decodeProjectStore(JSON.parse(m.encodeProjectStore(store(0)))).loops[0].config.stageDelaySeconds, 0);
});

test("inputPath decodes a valid folder, normalizes it and drops an invalid one to the whole repository", () => {
  const path = (v) => m.decodeProjectStore({ loops: [{ name: "L", inputPath: v, config: { stages: [] } }] }).loops[0].inputPath;
  assert.equal(path("src/billing"), "src/billing");
  assert.equal(path("./src/"), "src");
  assert.equal(path("/etc"), "");
  assert.equal(path("../x"), "");
  assert.equal(path(42), "");
  assert.equal(path(undefined), "");
});

test("inputPath is written only when non-empty", () => {
  const store = (inputPath) => m.decodeProjectStore({ loops: [{ name: "L", inputPath, config: { stages: [] } }] });
  assert.equal("inputPath" in JSON.parse(m.encodeProjectStore(store(""))).loops[0], false);
  assert.equal(JSON.parse(m.encodeProjectStore(store("src/billing"))).loops[0].inputPath, "src/billing");
  assert.equal(m.decodeProjectStore(JSON.parse(m.encodeProjectStore(store("src/billing")))).loops[0].inputPath, "src/billing");
});

test("reviewAfter is absent unless it is a boolean and round-trips when set", () => {
  const store = m.decodeProjectStore({ schemaVersion: 2, loops: [{ id: "l", name: "R", config: { stages: [
    { id: "a", name: "Plain", kind: "skill", skillId: "skills/factory-intake", order: 0 },
    { id: "b", name: "Yes", kind: "skill", skillId: "skills/factory-intake", order: 1, reviewAfter: "yes" },
    { id: "c", name: "Off", kind: "skill", skillId: "skills/factory-intake", order: 2, reviewAfter: false },
  ] } }] });
  const [plain, junk, off] = store.loops[0].config.stages;
  assert.equal("reviewAfter" in plain, false, "a missing key decodes with no key");
  assert.equal("reviewAfter" in junk, false, "a non-boolean decodes with no key");
  assert.equal(off.reviewAfter, false);
  const encoded = JSON.parse(m.encodeProjectStore(store)).loops[0].config.stages;
  assert.equal(encoded[2].reviewAfter, false, "an explicit false is written");
  assert.equal("reviewAfter" in encoded[0], false, "an absent key is not written");
  assert.equal("reviewAfter" in encoded[1], false, "a dropped non-boolean is not written");
});

test("reviewMode is written only when human and decodes absent otherwise", () => {
  const plain = m.decodeProjectStore({ schemaVersion: 2, loops: [{ id: "l", name: "L", config: { stages: [] } }] }).loops[0];
  assert.equal("reviewMode" in plain.config, false, "a config without the key decodes with no key");
  const encoded = JSON.parse(m.encodeProjectStore({ schemaVersion: 2, loops: [plain] })).loops[0].config;
  assert.equal("reviewMode" in encoded, false, "auto (the default) is not written");

  const human = m.decodeProjectStore({ schemaVersion: 2, loops: [{ id: "l", name: "H", config: { reviewMode: "human", stages: [] } }] }).loops[0];
  assert.equal(human.config.reviewMode, "human");
  const humanOut = JSON.parse(m.encodeProjectStore({ schemaVersion: 2, loops: [human] })).loops[0].config;
  assert.equal(humanOut.reviewMode, "human");

  const bogus = m.decodeProjectStore({ schemaVersion: 2, loops: [{ id: "l", name: "B", config: { reviewMode: "bogus", stages: [] } }] }).loops[0];
  assert.equal("reviewMode" in bogus.config, false, "an unknown value decodes absent");
});

test("promptAddendum and reviewEveryRuns decode, survive encode, and older files decode unchanged", () => {
  const raw = { loops: [{ name: "A", config: { reviewEveryRuns: 7, stages: [{ name: "S", kind: "shellCommand", order: 0, promptAddendum: "Prefer small diffs." }] } }] };
  const loop = m.decodeProjectStore(raw).loops[0];
  assert.equal(loop.config.stages[0].promptAddendum, "Prefer small diffs.");
  assert.equal(loop.config.reviewEveryRuns, 7);
  const again = m.decodeProjectStore(JSON.parse(m.encodeProjectStore(m.decodeProjectStore(raw)))).loops[0];
  assert.equal(again.config.stages[0].promptAddendum, "Prefer small diffs.");
  assert.equal(again.config.reviewEveryRuns, 7);
  const old = m.decodeProjectStore({ loops: [{ name: "A", config: { stages: [{ name: "S", kind: "shellCommand", order: 0 }] } }] }).loops[0];
  assert.equal(old.config.stages[0].promptAddendum, undefined);
  assert.equal(old.config.reviewEveryRuns, undefined);
  const encoded = JSON.parse(m.encodeProjectStore({ schemaVersion: 2, loops: [old] })).loops[0].config;
  assert.equal("reviewEveryRuns" in encoded, false);
  assert.equal("promptAddendum" in encoded.stages[0], false);
});

test("a wrong-typed or empty addendum and cadence are dropped; reviewEveryRunsOf defaults and clamps", () => {
  const loop = m.decodeProjectStore({ loops: [{ name: "A", config: { reviewEveryRuns: "x", stages: [{ name: "S", kind: "shellCommand", order: 0, promptAddendum: 5 }] } }] }).loops[0];
  assert.equal(loop.config.stages[0].promptAddendum, undefined);
  assert.equal(loop.config.reviewEveryRuns, undefined);
  assert.equal(m.reviewEveryRunsOf(loop.config), 5);
  assert.equal(m.reviewEveryRunsOf({ reviewEveryRuns: 0 }), 1);
  assert.equal(m.reviewEveryRunsOf({ reviewEveryRuns: 999 }), 50);
  assert.equal(m.reviewEveryRunsOf({ reviewEveryRuns: 12.7 }), 12);
});

test("the round count is a whole number from 1 to 3 wherever it comes from", async () => {
  const { clampIterations, decodeConfig, MIN_ITERATIONS, MAX_ITERATIONS } = await import("../native/model.ts");
  assert.deepEqual([MIN_ITERATIONS, MAX_ITERATIONS], [1, 3]);
  assert.deepEqual([0, 1, 2, 3, 4, 10, 2.7, -5, Number.NaN, "5", null].map(clampIterations), [1, 1, 2, 3, 3, 3, 2, 1, 3, 3, 3]);
  assert.equal(decodeConfig({ stages: [], maxIterations: 50 }).maxIterations, 3);
  assert.equal(decodeConfig({ stages: [], maxIterations: 0 }).maxIterations, 1);
  assert.equal(decodeConfig({ stages: [] }).maxIterations, 3, "absent reads as the maximum");
});

test("workMode and maxPassesPerRun round-trip, are written only when set, and maxPassesOf defaults and clamps", () => {
  const raw = { loops: [{ name: "A", config: { workMode: "one", maxPassesPerRun: 5, stages: [] } }] };
  const loop = m.decodeProjectStore(raw).loops[0];
  assert.equal(loop.config.workMode, "one");
  assert.equal(loop.config.maxPassesPerRun, 5);
  const again = JSON.parse(m.encodeProjectStore({ schemaVersion: 2, loops: [loop] })).loops[0].config;
  assert.equal(again.workMode, "one");
  assert.equal(again.maxPassesPerRun, 5);
  const plain = m.decodeProjectStore({ loops: [{ name: "B", config: { workMode: "all", maxPassesPerRun: "x", stages: [] } }] }).loops[0];
  assert.equal(plain.config.workMode, undefined);
  assert.equal(plain.config.maxPassesPerRun, undefined);
  const enc = JSON.parse(m.encodeProjectStore({ schemaVersion: 2, loops: [plain] })).loops[0].config;
  assert.equal("workMode" in enc || "maxPassesPerRun" in enc, false);
  assert.equal(m.maxPassesOf(plain.config), 3);
  assert.equal(m.maxPassesOf({ maxPassesPerRun: 0 }), 1);
  assert.equal(m.maxPassesOf({ maxPassesPerRun: 99 }), 10);
  assert.equal(m.maxPassesOf({ maxPassesPerRun: 4.9 }), 4);
});
