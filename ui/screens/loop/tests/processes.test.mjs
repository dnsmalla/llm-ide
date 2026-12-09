import { test } from "node:test";
import assert from "node:assert/strict";
import { PROCESS_BY_ID, PROCESS_CATALOG, PROCESS_GROUPS, PROCESS_IDS, hasProcess, procOf, processOf, withProcess } from "../native/processes.ts";
import { reprocess } from "../native/compose.ts";
import { checkLoopStructure } from "../native/structure.ts";
import { DEFAULT_LOOP_SPECS } from "../native/defaults.ts";
import { BUILT_IN_TEMPLATES, applyTemplate, initialProjectStore } from "../native/templates.ts";
import { decodeProjectStore, decodeStage, encodeProjectStore } from "../native/model.ts";
import { pickDriver, stepDriverOf } from "../native/loop-drivers.ts";
import { isCheckOnlyLoop } from "../native/check-only.ts";
import { isManualOnly } from "../native/store.ts";
import { loopRunsInWorktree } from "../native/worktree-run.ts";
import { runsOncePerRun } from "../native/runner.ts";
import { followsRegistry, promptRefOf } from "../native/default-stage.ts";
import { guardedPaths } from "../native/factory.ts";
import { splitRefactorPhases } from "../native/refactor-batches.ts";

const specOf = (key) => DEFAULT_LOOP_SPECS.find((l) => l.defaultKey === key);
const idsOf = (key) => specOf(key).config.stages.map((s) => processOf(s));

test("every built-in stage has a process: the ids of each built-in loop", () => {
  assert.deepEqual(idsOf("regression"), ["check.regression", "shell.test"]);
  assert.deepEqual(idsOf("test"), ["test.structure", "test.setup", "test.structure-check", "test.map", "test.write", "shell.test", "test.ledger", "test.map-check", "test.prune"]);
  assert.deepEqual(idsOf("plan"), ["plan.index", "plan.director", "check.plan"]);
  assert.deepEqual(idsOf("refactor"), ["test.structure", "test.setup", "test.structure-check", "graph.snapshot", "test.map", "refactor.plan", "check.refactor-plan", "refactor.test-write", "shell.test-baseline", "refactor.apply", "refactor.conform", "shell.test", "test.ledger", "graph.verify"]);
  assert.deepEqual(idsOf("docs"), ["docs.index", "docs.write", "check.docs"]);
});

test("a built-in loop made by the app stores its process ids on the stages", () => {
  // The Factory's own stages are skipped: its template resolves the test command before the id is read.
  for (const l of initialProjectStore("npm test").loops.filter((x) => x.defaultKey !== "factory")) for (const s of l.config.stages) assert.equal(s.process, processOf(s), `${l.name}/${s.name}`);
});

test("a loop.json from before process ids decodes with them, and keeps them on a round trip; an unknown id never throws", () => {
  const old = { schemaVersion: 2, loops: [{ name: "T", defaultKey: "test", config: { stages: [
    { name: "Map", kind: "testMap", testOp: "map", defaultKey: "test-map" },
    { name: "Check", kind: "testMap", testOp: "map", defaultKey: "test-map-check" },
    { name: "Tests", kind: "shellCommand", command: "npm test", defaultKey: "test" },
    { name: "Custom", kind: "skill", skillId: "skills/mine" },
    { name: "Newer", kind: "shellCommand", command: "x", process: "from.the.future" },
  ] } }] };
  const stages = decodeProjectStore(old).loops[0].config.stages;
  assert.deepEqual(stages.map((s) => s.process), ["test.map", "test.map-check", "shell.test", "custom.skill", "shell.command"]);
  const again = JSON.parse(encodeProjectStore(decodeProjectStore(old))).loops[0].config.stages;
  assert.deepEqual(again.map((s) => s.process), stages.map((s) => s.process));
  assert.equal(decodeStage({ name: "u", kind: "futureKind" }).process, undefined);
});

/** The steps' answers a loop gives, for a built-in loop and for the same loop made from its template. */
function answers(loop) {
  const wt = { alwaysUseWorktree: true };
  const cfg = { ...loop.config, ...wt };
  return {
    drivers: [pickDriver(loop, cfg, true, false), pickDriver(loop, cfg, true, true), pickDriver(loop, cfg, false, false)],
    stepDriver: stepDriverOf(loop),
    checkOnly: isCheckOnlyLoop(loop),
    manualOnly: isManualOnly(loop),
    worktree: loopRunsInWorktree({ ...loop, config: cfg }, false),
    once: loop.config.stages.map((s) => runsOncePerRun(s)),
    follows: loop.config.stages.map((s) => followsRegistry(s) || promptRefOf(s) !== null),
    phases: stepDriverOf(loop) === "refactor" ? splitRefactorPhases(loop.config.stages).planning.map((s) => s.name) : null,
    planEditable: guardedPaths({ ...loop, defaultKey: null }, null, ["llm-doc/loop/test/TEST-PLAN.md"]).length === 0,
  };
}

for (const [templateId, key] of [["test-growth", "test"], ["refactoring", "refactor"], ["plan-director", "plan"], ["doc-optimization", "docs"]]) {
  test(`a loop made from the ${templateId} template answers like the built-in ${key} loop`, () => {
    const built = initialProjectStore("npm test").loops.find((l) => l.defaultKey === key);
    const made = { ...built, defaultKey: null, config: applyTemplate(BUILT_IN_TEMPLATES.find((t) => t.id === templateId), "npm test") };
    assert.ok(made.config.stages.every((s) => s.defaultKey === null && s.isDefault === false), "no key survives the template");
    const a = answers(made);
    const b = answers(built);
    // The built-in loop also holds the install step the app adds ("Set up"), which a template does not; compare the rest.
    const trim = (x, l) => ({ ...x, once: x.once.filter((_, i) => l.config.stages[i].process !== "shell.command"), follows: x.follows.filter((_, i) => l.config.stages[i].process !== "shell.command"), phases: x.phases?.filter((n) => n !== "Set up") ?? null });
    assert.deepEqual(trim(a, made), trim(b, built));
    // The steps keep what they are, so the reply-contract checks and the registry prompt link survive the template.
    for (const s of made.config.stages) if (s.skillId && s.process !== "custom.skill") assert.equal(promptRefOf(s) !== null, true, s.name);
  });
}

test("a template-made Refactoring loop keeps the roadmap check, and a Test Growth loop the plan exemption", () => {
  const refactor = applyTemplate(BUILT_IN_TEMPLATES.find((t) => t.id === "refactoring"), "npm test");
  assert.ok(refactor.stages.some((s) => s.process === "check.refactor-plan"));
  assert.equal(stepDriverOf({ config: refactor }), "refactor");
  const growth = applyTemplate(BUILT_IN_TEMPLATES.find((t) => t.id === "test-growth"), "npm test");
  assert.equal(hasProcess({ config: growth }, "test.write"), true);
  assert.equal(guardedPaths({ defaultKey: null, config: growth }, null, ["llm-doc/loop/test/TEST-PLAN.md"]).length, 0);
  assert.equal(guardedPaths({ defaultKey: null, config: refactor }, null, ["llm-doc/loop/test/TEST-PLAN.md"]).length, 1, "only a loop with Test Write owns the plan");
});

test("a loop that only checks is check-only by its steps; a shell step or a code writer is not", () => {
  const stage = (over) => ({ enabled: true, ...over });
  assert.equal(isCheckOnlyLoop({ defaultKey: null, config: { stages: [stage({ kind: "artifactCheck", process: "check.plan" }), stage({ kind: "skill", skillId: "skills/plan-director" })] } }), true);
  assert.equal(isCheckOnlyLoop({ defaultKey: null, config: { stages: [stage({ kind: "regressionSweep" }), stage({ kind: "shellCommand", command: "make", name: "Build" })] } }), false);
  assert.equal(isCheckOnlyLoop({ defaultKey: null, config: { stages: [stage({ kind: "skill", skillId: "skills/doc-writer" })] } }), false);
  assert.equal(isCheckOnlyLoop({ defaultKey: null, config: { stages: [] } }), false);
  assert.equal(isCheckOnlyLoop({ defaultKey: "regression", config: { stages: [] } }), true, "the built-in Regression loop keeps its key as the extra signal");
});

test("the catalog has one entry per process, every built-in stage maps to one, and every template decodes cleanly", () => {
  assert.deepEqual(PROCESS_CATALOG.map((p) => p.id), [...PROCESS_IDS]);
  for (const p of PROCESS_CATALOG) {
    assert.ok(PROCESS_GROUPS.includes(p.group), p.id);
    assert.ok(p.name && p.description, p.id);
    const need = p.needs.flatMap((n) => n.from);
    for (const id of [...need, ...(p.requires.mustBeFollowedBy ?? [])]) assert.ok(PROCESS_BY_ID[id], `${p.id} names ${id}`);
  }
  for (const spec of DEFAULT_LOOP_SPECS) for (const s of spec.config.stages) assert.ok(PROCESS_BY_ID[processOf(s)], `${spec.name}/${s.name}`);
  for (const p of PROCESS_CATALOG) {
    const t = p.template("npm test");
    const back = decodeStage(JSON.parse(JSON.stringify(t)));
    assert.ok(back, p.id);
    assert.equal(back.process, p.id, "the id survives decode");
    assert.equal(back.isDefault, false);
    assert.equal(back.defaultKey, null);
    assert.notEqual(t.id, p.template("npm test").id, "a fresh id each time");
    assert.notEqual(back.command, "<detected-test-command>", p.id);
  }
  assert.equal(PROCESS_BY_ID["shell.test"].template("make test").command, "make test");
  assert.equal(PROCESS_BY_ID["refactor.apply"].template().skillId, "skills/refactor-apply");
  assert.ok(PROCESS_BY_ID["custom.skill"] && PROCESS_BY_ID["shell.command"], "the generic custom steps are entries");
});

test("a Test or Refactoring copy saved before process ids (no keys) derives the same processes and passes the structure check", async () => {
  const { checkLoopStructure } = await import("../native/structure.ts");
  for (const key of ["test", "refactor"]) {
    const old = { schemaVersion: 2, loops: [{ name: "Copy", defaultKey: null, config: { ...specOf(key).config, stages: specOf(key).config.stages.map(({ process, ...s }) => ({ ...s, defaultKey: null })) } }] };
    const loop = decodeProjectStore(old).loops[0];
    assert.deepEqual(loop.config.stages.map((s) => s.process), idsOf(key), key);
    assert.deepEqual(checkLoopStructure(loop, { testCommand: "npm test", isFactory: false }).errors, [], key);
  }
});

// A Test Write step and the Refactoring writer run the same skill. Only the name tells them apart: a path under a
// `refactor/` folder must not turn a test step into a refactor step (its hard need would then block ▶ Run).
test("a Test Write step aimed at a refactor folder stays test.write; the old Refactoring writer stays refactor.test-write", () => {
  const writer = { kind: "skill", skillId: "skills/test-gap-writer" };
  assert.equal(processOf({ ...writer, name: "Test Write", targetPath: "src/refactor/x" }), "test.write");
  assert.equal(processOf({ ...writer, name: "Test Write", targetPath: "src/refactor/x.test.ts" }), "test.write");
  assert.equal(processOf({ ...writer, name: "Test Write", targetPath: "llm-doc/loop/test/TEST-PLAN.md" }), "test.write");
  assert.equal(processOf({ ...writer, name: "Refactor Test Write", targetPath: "llm-doc/loop/refactor/REFACTOR.md" }), "refactor.test-write");
});

// The derivation must hold for every built-in step once its key and stored process are gone (a copy saved before process
// ids), so the name, skill and kind signals alone have to reproduce each built-in process.
test("every built-in step derives the same process with its key and stored process stripped", () => {
  for (const spec of DEFAULT_LOOP_SPECS) {
    for (const s of spec.config.stages) {
      const bare = { ...s, defaultKey: null, process: undefined };
      assert.equal(processOf(bare), processOf(s), `${spec.name}/${s.name}`);
    }
  }
});

test("re-deriving after a target-only edit keeps a test step a test step", () => {
  const stage = { kind: "skill", skillId: "skills/test-gap-writer", name: "Test Write", targetPath: "src/refactor/a", process: "test.write" };
  stage.targetPath = "src/refactor/b";
  reprocess(stage);
  assert.equal(stage.process, "test.write");
});

// A template or loop written by a newer build can carry a process id this build lacks. Every reader must treat that id
// as absent and derive the process from the step, rather than indexing the catalog with it.
test("an unknown stored process id is ignored: the derived id wins and no reader throws", () => {
  const tests = { name: "Tests", kind: "shellCommand", command: "npm test", process: "from.the.future" };
  assert.equal(procOf(tests), "shell.test");
  assert.equal(withProcess(tests).process, "shell.test");
  assert.equal(withProcess({ name: "Odd", kind: "futureKind", process: "from.the.future" }).process, undefined);
  const apply = { id: "a", name: "Apply", kind: "skill", skillId: "skills/refactor-apply", enabled: true, process: "from.the.future" };
  assert.equal(isManualOnly({ config: { stages: [apply] } }), true, "the derived refactor.apply still makes the loop manual-only");
  const future = { id: "b", name: "Future", kind: "skill", skillId: "skills/future", enabled: true, process: "from.the.future" };
  assert.equal(isManualOnly({ config: { stages: [future] } }), false);
  assert.doesNotThrow(() => checkLoopStructure({ name: "L", config: { stages: [{ ...tests, id: "c", enabled: true }, future] } }, { testCommand: "npm test", isFactory: false }));
});
