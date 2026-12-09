import { test } from "node:test";
import assert from "node:assert/strict";
import { checkLoopStructure } from "../native/structure.ts";
import { PROCESS_BY_ID } from "../native/processes.ts";
import { BUILT_IN_TEMPLATES, applyTemplate, initialProjectStore } from "../native/templates.ts";
import { insertProcess, moveStage, removeStage, selectionAfterRemove } from "../native/compose.ts";

const ENV = { testCommand: "npm test", isFactory: false };
const mk = (...ids) => ({
  id: "L", name: "L", isPrimary: false, goal: null, acceptanceCriteria: null, scopeGlobs: [], inputPath: "", defaultKey: null, runsOnSchedule: false,
  config: { alwaysUseWorktree: true, stages: ids.map((id, i) => ({ ...PROCESS_BY_ID[id].template("npm test"), order: i })) },
});
const errs = (l, env = ENV) => checkLoopStructure(l, env).errors;
const has = (issues, re) => issues.find((i) => re.test(i.text));

test("every built-in default loop and template has zero errors (warnings are listed, not hidden)", () => {
  const warned = [];
  for (const loop of initialProjectStore("npm test").loops) {
    if (loop.config.stages.length === 0) continue; // the empty Main Loop: "no enabled step" is its own refusal
    const r = checkLoopStructure(loop, { testCommand: "npm test", isFactory: loop.defaultKey === "factory" });
    assert.deepEqual(r.errors.map((e) => e.text), [], loop.name);
    for (const w of r.warnings) warned.push(`${loop.name}: ${w.text}`);
  }
  for (const t of BUILT_IN_TEMPLATES) {
    const loop = { ...mk(), name: t.name, config: applyTemplate(t, "npm test") };
    const r = checkLoopStructure(loop, { testCommand: "npm test", isFactory: t.id === "factory" });
    // The blank "Skill Loop" starter has no skill yet; picking one is the first thing a person does, and ▶ Run says so until then.
    // "Docs Refresh" ships a skill step with no skill id (a real template defect: such a step is refused at run time too); reported, not hidden.
    const expected = t.name === "Skill Loop" ? ["“Apply skill” has no skill chosen. Pick the skill it runs."] : t.name === "Docs Refresh" ? ["“Write docs” has no skill chosen. Pick the skill it runs."] : [];
    assert.deepEqual(r.errors.map((e) => e.text), expected, t.name);
    for (const w of r.warnings) warned.push(`${t.name}: ${w.text}`);
  }
  console.log("built-in warnings:", warned);
});

test("the Factory has no issues here", () => assert.deepEqual(checkLoopStructure(mk(), { ...ENV, isFactory: true }), { errors: [], warnings: [] }));
test("an empty loop is an error", () => assert.ok(has(errs(mk()), /no enabled step/)));

test("a hard need without an earlier producer is an error; the fix inserts the producer before", () => {
  const l = mk("graph.verify");
  const e = has(errs(l), /graph snapshot/i);
  assert.ok(e);
  const fixed = e.fix.apply(l);
  assert.deepEqual(fixed.config.stages.map((s) => s.process), ["graph.snapshot", "graph.verify"]);
  assert.deepEqual(fixed.config.stages.map((s) => s.order), [0, 1]);
  assert.equal(has(errs(fixed), /graph snapshot/i), undefined);
  // a producer AFTER the step does not count
  assert.ok(has(errs(mk("graph.verify", "graph.snapshot")), /graph snapshot/i));
  // a turned-off producer does not count
  const off = mk("graph.snapshot", "graph.verify"); off.config.stages[0].enabled = false;
  assert.ok(has(errs(off), /graph snapshot/i));
});

test("a check without its producer is an error, never a vacuous pass", () => {
  for (const id of ["check.plan", "check.docs", "check.refactor-plan"]) assert.ok(errs(mk(id)).some((e) => e.stepId), id);
});

test("a step that changes code needs a later blocking test step; the fix adds it after", () => {
  const l = mk("refactor.plan", "refactor.apply");
  const e = has(errs(l), /nothing would check/);
  assert.ok(e);
  const fixed = e.fix.apply(l);
  assert.deepEqual(fixed.config.stages.map((s) => s.process), ["refactor.plan", "refactor.apply", "shell.test"]);
  assert.equal(has(errs(fixed), /nothing would check/), undefined);
  const advisory = structuredClone(fixed); advisory.config.stages[2].severity = "advisory";
  assert.ok(has(errs(advisory), /nothing would check/));
});

test("a worktree-only step in a loop without a worktree is an error; the fix turns it on", () => {
  const l = mk("refactor.plan", "refactor.apply", "shell.test"); l.config.alwaysUseWorktree = false;
  const e = has(errs(l), /isolated worktree/);
  assert.ok(e);
  assert.equal(has(errs(e.fix.apply(l)), /isolated worktree/), undefined);
});

test("a test command is required, with no auto-fix, unless a test step carries one", () => {
  const l = mk("shell.test"); l.config.stages[0].command = "";
  const none = { testCommand: null, isFactory: false };
  const e = has(errs(l, none), /test command/);
  assert.ok(e); assert.equal(e.fix, undefined);
  // a project that HAS a detected command does not make the loop's own empty step run: it is still an error, with a fix
  const withEnv = has(errs(l, ENV), /no test command/);
  assert.ok(withEnv);
  assert.match(withEnv.fix.label, /Use detected command: npm test/);
  assert.equal(errs(withEnv.fix.apply(l), ENV).length, 0);
  // while detection is still running, a loop with no test step at all does not flash the rule
  const noStep = mk("test.ledger");
  assert.equal(has(errs(noStep, { testCommand: null, isFactory: false, commandPending: true }), /needs a test command/), undefined);
  l.config.stages[0].command = "make test";
  assert.equal(has(errs(l, none), /test command/), undefined);
});

test("a unique process twice is an error; the fix removes the later one", () => {
  const l = mk("refactor.plan", "refactor.plan");
  const e = has(errs(l), /second Refactor plan/);
  assert.ok(e);
  const fixed = e.fix.apply(l);
  assert.equal(fixed.config.stages.length, 1);
  assert.equal(fixed.config.stages[0].id, l.config.stages[0].id);
  assert.equal(has(errs(fixed), /second/), undefined);
});

test("Test setup needs Test structure before and a structure check after", () => {
  const l = mk("test.setup");
  assert.ok(has(errs(l), /test structure/i));
  const e1 = has(errs(l), /needs test structure/i);
  const e2 = has(errs(l), /nothing would check/);
  assert.ok(e1 && e2);
  let fixed = e1.fix.apply(l);
  fixed = has(errs(fixed), /nothing would check/).fix.apply(fixed);
  assert.deepEqual(fixed.config.stages.map((s) => s.process), ["test.structure", "test.setup", "test.structure-check"]);
  assert.deepEqual(errs(fixed), []);
});

test("a non-runnable kind is an error", () => {
  const l = mk("shell.test"); l.config.stages[0].kind = "incidentTriage";
  assert.ok(has(errs(l), /cannot run yet/));
});

test("a soft need is a warning, and a loop with no blocking step warns", () => {
  const l = mk("refactor.plan");
  const r = checkLoopStructure(l, ENV);
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => /graph snapshot/i.test(w.text)));
  assert.equal(has(checkLoopStructure(l, ENV).errors, /snapshot/), undefined);
  const adv = mk("plan.index"); adv.config.stages[0].severity = "advisory";
  assert.ok(checkLoopStructure(adv, ENV).warnings.some((w) => /blocking gate/.test(w.text)));
});

test("insert, move, remove keep order consistent", () => {
  let l = mk("graph.snapshot", "shell.test");
  const a = insertProcess(l, "plan.index", l.config.stages[0].id, "npm test");
  assert.deepEqual(a.loop.config.stages.map((s) => s.process), ["graph.snapshot", "plan.index", "shell.test"]);
  assert.equal(insertProcess(l, "plan.index", null, null).loop.config.stages[2].process, "plan.index");
  l = moveStage(a.loop, a.stage.id, -1);
  assert.deepEqual(l.config.stages.map((s) => s.process), ["plan.index", "graph.snapshot", "shell.test"]);
  assert.equal(moveStage(l, l.config.stages[0].id, -1), l);
  assert.equal(moveStage(l, l.config.stages[2].id, 1), l);
  const r = removeStage(l, l.config.stages[1].id);
  assert.deepEqual(r.config.stages.map((s) => [s.process, s.order]), [["plan.index", 0], ["shell.test", 1]]);
  assert.equal(selectionAfterRemove(l, l.config.stages[2].id), l.config.stages[1].id);
  const one = mk("shell.test");
  assert.equal(selectionAfterRemove(one, one.config.stages[0].id), null);
});

test("a loop made from a custom template keeps its process ids", () => {
  const t = BUILT_IN_TEMPLATES.find((x) => x.id !== "factory" && x.config.stages.length > 1);
  const copy = applyTemplate({ ...t, config: applyTemplate(t, "npm test") }, "npm test");
  assert.ok(copy.stages.every((s) => s.process));
});

test("empty runnable steps are errors: command, skill, file check", () => {
  const cmd = mk("shell.command"); cmd.config.stages[0].command = "  ";
  assert.ok(has(errs(cmd), /has no command/));
  const skill = mk("custom.skill"); skill.config.stages[0].skillId = null;
  assert.ok(has(errs(skill), /no skill chosen/));
  const chk = mk("check.artifact");
  assert.ok(has(errs(chk), /checks nothing/));
  chk.config.stages[0].check = { requiredPaths: ["README.md"] };
  assert.equal(has(errs(chk), /checks nothing/), undefined);
});

test("check.docs and check.plan need the steps that really produce what their rules check", () => {
  const docs = mk("docs.index", "check.docs");
  assert.ok(has(errs(docs), /docs from an earlier step/i));
  const plan = mk("plan.index", "check.plan");
  assert.ok(has(errs(plan), /master plan/i));
  assert.deepEqual(errs(mk("plan.index", "plan.director", "check.plan")), []);
});

import { guardedPaths } from "../native/factory.ts";
import { isCheckOnlyLoop } from "../native/check-only.ts";
import { runStageRefusal, reprocess } from "../native/compose.ts";
import { evaluateArtifact } from "../native/artifact.ts";
import { PROCESS_BY_ID as P } from "../native/processes.ts";

test("Test setup is exempt only for NEW test-named files and pytest.ini, never conftest, __init__ or CI paths", () => {
  const l = mk("test.structure", "test.setup", "test.structure-check");
  const setup = l.config.stages[1];
  const paths = ["tests/test_a.py", "pytest.ini", "tests/conftest.py", "tests/__init__.py", ".github/workflows/ci.yml", "package.json"];
  const judged = guardedPaths(l, setup, paths, paths.slice(0, 5));
  assert.deepEqual(judged, ["tests/conftest.py", "tests/__init__.py", ".github/workflows/ci.yml", "package.json"]);
  assert.deepEqual(guardedPaths(l, setup, ["tests/test_a.py"], []), ["tests/test_a.py"]);
});

test("check-only: a key-less loop with a skill or regression step is not check-only; the Plan family and built-ins keep their rule", () => {
  assert.equal(isCheckOnlyLoop(mk("refactor.plan")), false);
  assert.equal(isCheckOnlyLoop(mk("docs.index")), false);
  assert.equal(isCheckOnlyLoop(mk("check.regression")), false);
  assert.equal(isCheckOnlyLoop(mk("custom.skill")), false);
  assert.equal(isCheckOnlyLoop(mk("plan.index", "plan.director", "check.plan")), true);
  assert.equal(isCheckOnlyLoop(mk("graph.snapshot", "check.artifact")), true);
  assert.equal(isCheckOnlyLoop({ ...mk("refactor.plan"), defaultKey: "plan" }), true);
  assert.equal(isCheckOnlyLoop({ ...mk("plan.index"), defaultKey: "docs" }), false);
  assert.equal(isCheckOnlyLoop({ ...mk("shell.test"), defaultKey: "regression" }), true);
});

test("Run stage refuses a step that can edit the project, with or without a worktree", () => {
  const l = mk("refactor.plan", "refactor.apply", "shell.test"); l.config.alwaysUseWorktree = false;
  assert.match(runStageRefusal(l, l.config.stages[1]), /isolated worktree/);
  const custom = mk("custom.skill"); custom.config.alwaysUseWorktree = false;
  assert.ok(runStageRefusal(custom, custom.config.stages[0]));
  assert.equal(runStageRefusal(l, l.config.stages[2]), null);
  // Run stage itself never runs in a worktree, so the worktree setting does not lift the refusal; ▶ Run does.
  l.config.alwaysUseWorktree = true;
  assert.match(runStageRefusal(l, l.config.stages[1]), /Use ▶ Run/);
  assert.equal(runStageRefusal(l, l.config.stages[2]), null, "a command step still runs alone");
});

test("editing what a step is re-derives its process", () => {
  const s = P["custom.skill"].template(null);
  s.skillId = "skills/refactor-apply"; reprocess(s);
  assert.equal(s.process, "refactor.apply");
  s.skillId = "skills/something-else"; reprocess(s);
  assert.equal(s.process, "custom.skill");
  const t = P["test.map"].template(null);
  t.testOp = "ledger"; reprocess(t);
  assert.equal(t.process, "test.ledger");
  const g = P["graph.snapshot"].template(null);
  g.graphOp = "verify"; reprocess(g);
  assert.equal(g.process, "graph.verify");
});

test("an artifact rule whose step the loop does not have fails instead of passing", async () => {
  const fs = { async read() { throw new Error("x"); }, async list() { return { entries: [] }; } };
  const check = { outputRules: [{ stage: "doc-writer", shape: "file", maxLines: 10 }] };
  const r = await evaluateArtifact(fs, check, [], { repoPrefix: "", projectPrefix: "" });
  assert.equal(r.passed, false);
  assert.match(r.failures[0], /doc-writer/);
});
