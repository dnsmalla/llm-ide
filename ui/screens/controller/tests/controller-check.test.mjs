import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPlan, MAX_BODY_CHARS, MAX_TASK_CHARS, MAX_TITLE_CHARS } from "../engine/check.ts";
import { DATA_KEYS } from "../engine/key-table.ts";
import { initialProjectStore } from "../../loop/native/templates.ts";
import { decodeConfig, decodeDefinition, LOOP_SCHEMA_VERSION } from "../../loop/native/model.ts";

const base = initialProjectStore("npm test");
const mk = (defaultKey) => structuredClone(base.loops.find((l) => l.defaultKey === defaultKey));
const factoryLoop = base.loops.find((l) => l.defaultKey === "factory");
const testLoopId = mk("test").id;

/** A skill stage taken from the Factory loop, so it carries no command. */
function skillStage(id) {
  const stage = structuredClone(factoryLoop.config.stages.find((s) => s.kind === "skill"));
  return { ...stage, id, name: "Review docs", command: null };
}

/** A new loop with one skill stage. Its config is the decoder's defaults, as a new loop must keep them. */
function skillOnlyLoop(id) {
  const raw = {
    ...mk("test"),
    id,
    name: id,
    isPrimary: false,
    defaultKey: null,
    runsOnSchedule: false,
    config: { ...decodeConfig({}), stages: [skillStage(`${id}/review`)] },
  };
  return decodeDefinition(JSON.parse(JSON.stringify(raw)), LOOP_SCHEMA_VERSION);
}

function withStage(loop, over) {
  return { ...loop, config: { ...loop.config, stages: [...loop.config.stages, { ...skillStage(`${loop.id}/extra`), order: 99, ...over }] } };
}

function human(loop) {
  return { ...loop, config: { ...loop.config, reviewMode: "human" } };
}

const unapprovedLoop = { ...mk("test"), id: "unapproved", name: "Unapproved" };
const humanLoop = human({ ...mk("test"), id: "humanReview", name: "Human review" });

const world = {
  loops: [...base.loops, unapprovedLoop, humanLoop],
  taskIds: new Set(["review.code"]),
  validCron: (cron) => cron.trim().split(/\s+/).length === 5,
  hostAvailable: true,
  routing: { tiers: { cheap: { provider: "anthropic", model: "m" } }, features: {} },
  loopApproved: new Map([...base.loops, humanLoop].map((l) => [l.id, true])),
  factoryLoop,
};

const plan = (...steps) => ({ summary: "s", steps });
const dataStep = (key, value) => ({ type: "data", title: "d", key, value });
const runLoop = (loopId) => ({ type: "run", title: "t", target: { kind: "loop", loopId } });

test("a clean plan has no problems", () => {
  assert.deepEqual(checkPlan(plan(dataStep("loop.schedule", { cron: "0 2 * * *" }), runLoop(testLoopId)), world, DATA_KEYS), []);
});

test("each bad step is named with its number and reason", () => {
  const p = checkPlan(plan(
    dataStep("vault.apiKey", "sk-x"), dataStep("kb.notes", {}), dataStep("ui.prefs", { nativePlugins: true }),
    runLoop("nope"), runLoop("unapproved"), runLoop("humanReview"), { type: "run", title: "t", target: { kind: "task", taskId: "issues.implement" } },
  ), world, DATA_KEYS);
  assert.deepEqual(p.map((x) => x.step), [1, 2, 3, 4, 5, 6, 7]);
  assert.match(p[0].reason, /never set/);
  assert.match(p[1].reason, /unknown/i);
  assert.match(p[4].reason, /approv/i);
  assert.match(p[5].reason, /person/);
  assert.match(p[6].reason, /issues\.implement/);
});

test("a loop made earlier in the plan can be run later, not before", () => {
  const make = dataStep("loop.definition", skillOnlyLoop("docs2"));
  assert.deepEqual(checkPlan(plan(make, runLoop("docs2")), world, DATA_KEYS), []);
  assert.equal(checkPlan(plan(runLoop("docs2"), make), world, DATA_KEYS)[0].step, 1);
});

test("rewriting an existing loop earlier in the plan does not skip its approval or review rules", () => {
  const renamed = { ...unapprovedLoop, name: "Renamed" };
  const p1 = checkPlan(plan(dataStep("loop.definition", renamed), runLoop("unapproved")), world, DATA_KEYS);
  assert.match(p1.find((x) => x.step === 2)?.reason ?? "", /approv/);
  const p2 = checkPlan(plan(dataStep("loop.definition", unapprovedLoop), runLoop("unapproved")), world, DATA_KEYS);
  assert.match(p2.find((x) => x.step === 2)?.reason ?? "", /approv/);
  const p3 = checkPlan(plan(dataStep("loop.definition", humanLoop), runLoop("humanReview")), world, DATA_KEYS);
  assert.match(p3.find((x) => x.step === 2)?.reason ?? "", /person/);
});

test("a loop made by a step that has a problem does not count", () => {
  const bad = withStage(skillOnlyLoop("bad"), { kind: "shellCommand", command: "rm -rf x" });
  const p = checkPlan(plan(dataStep("loop.definition", bad), runLoop("bad")), world, DATA_KEYS);
  assert.deepEqual(p.map((x) => x.step), [1, 2]);
});

test("a Factory step needs a Factory loop that reviews by itself", () => {
  const f = { type: "run", title: "t", target: { kind: "factory", title: "x", body: "y" } };
  assert.equal(checkPlan(plan(f), { ...world, factoryLoop: null }, DATA_KEYS).length, 1);
  assert.equal(checkPlan(plan(f), { ...world, factoryLoop: human(world.factoryLoop) }, DATA_KEYS).length, 1);
});

test("a Factory step needs the Factory loop approved", () => {
  const f = { type: "run", title: "t", target: { kind: "factory", title: "x", body: "y" } };
  const fi = { type: "run", title: "t", target: { kind: "factoryIssue", issueId: "12" } };
  const unapproved = new Map([...world.loopApproved].filter(([id]) => id !== factoryLoop.id));
  const p = checkPlan(plan(f, fi), { ...world, loopApproved: unapproved }, DATA_KEYS);
  assert.deepEqual(p.map((x) => x.step), [1, 2]);
  assert.match(p[0].reason, /approv/);
  assert.match(p[1].reason, /approv/);
  assert.deepEqual(checkPlan(plan(f, fi), world, DATA_KEYS), []);
});

test("the Factory loop named as a loop target is refused", () => {
  const p = checkPlan(plan(runLoop(factoryLoop.id)), world, DATA_KEYS);
  assert.equal(p.length, 1);
  assert.match(p[0].reason, /Factory/);
});

test("a step title longer than the limit is refused and named", () => {
  const long = { type: "run", title: "t".repeat(MAX_TITLE_CHARS + 1), target: { kind: "task", taskId: "review.code" } };
  const p = checkPlan(plan(long), world, DATA_KEYS);
  assert.equal(p.length, 1);
  assert.match(p[0].reason, /title/);
  assert.match(p[0].reason, /too long/);
});

test("loop task and factory title and body limits are refused and named", () => {
  const task = { type: "run", title: "t", target: { kind: "loop", loopId: testLoopId, task: "x".repeat(MAX_TASK_CHARS + 1) } };
  const factory = (over) => ({ type: "run", title: "t", target: { kind: "factory", title: "x", body: "y", ...over } });
  const titleOver = factory({ title: "x".repeat(MAX_TITLE_CHARS + 1) });
  const bodyOver = factory({ body: "y".repeat(MAX_BODY_CHARS + 1) });
  const p = checkPlan(plan(task, titleOver, bodyOver), world, DATA_KEYS);
  assert.deepEqual(p.map((x) => x.step), [1, 2, 3]);
  assert.match(p[0].reason, /task/);
  assert.match(p[1].reason, /factory title/);
  assert.match(p[2].reason, /body/);
  for (const problem of p) assert.match(problem.reason, /too long/);
});

test("a key whose check throws is a problem with the error's message", () => {
  const fake = {
    id: "fake.key",
    describe: "test key",
    example: null,
    check() { throw new Error("boom"); },
    read: async () => null,
    write: async () => {},
  };
  const p = checkPlan(plan(dataStep("fake.key", 1)), world, [fake]);
  assert.deepEqual(p, [{ step: 1, reason: "boom" }]);
});

test("a loop can be changed only once in a plan", () => {
  const partial = (id, name) => dataStep("loop.definition", { id, name });
  const twice = checkPlan(plan(partial(testLoopId, "A"), partial(testLoopId, "B")), world, DATA_KEYS);
  assert.deepEqual(twice, [{ step: 2, reason: "A loop can be changed only once in a plan." }]);
  assert.deepEqual(checkPlan(plan(partial("unapproved", "A"), partial("humanReview", "B")), world, DATA_KEYS), []);
});

test("a second change to a loop is refused even when the first step had a problem of its own", () => {
  const bad = dataStep("loop.definition", { id: testLoopId, scopeGlobs: ["**"] });
  const p = checkPlan(plan(bad, dataStep("loop.definition", { id: testLoopId, name: "B" })), world, DATA_KEYS);
  assert.match(p.find((x) => x.step === 1)?.reason ?? "", /scopeGlobs/);
  assert.deepEqual(p.find((x) => x.step === 2), { step: 2, reason: "A loop can be changed only once in a plan." });
});
