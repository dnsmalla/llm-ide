import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPlan, MAX_AGENT_PROMPT_CHARS, MAX_BODY_CHARS, MAX_TASK_CHARS, MAX_TITLE_CHARS } from "../engine/check.ts";
import { DATA_KEYS } from "../engine/key-table.ts";
import { initialProjectStore } from "#loop-core/templates.ts";
import { decodeConfig, decodeDefinition, LOOP_SCHEMA_VERSION } from "#loop-core/model.ts";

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
  loopFile: "ok",
  routing: { tiers: { cheap: { provider: "anthropic", model: "m" } }, features: {} },
  loopApproved: new Map([...base.loops, humanLoop].map((l) => [l.id, true])),
  factoryLoop,
};

const plan = (...steps) => ({ summary: "s", steps });
const dataStep = (key, value) => ({ type: "data", title: "d", key, value });
const runLoop = (loopId) => ({ type: "run", title: "t", target: { kind: "loop", loopId } });

test("a clean plan has no problems", () => {
  assert.deepEqual(checkPlan(plan(runLoop(testLoopId)), world, DATA_KEYS), []);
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

test("a loop made earlier in the plan cannot be run in the same plan: it is held for review", () => {
  const make = dataStep("loop.definition", skillOnlyLoop("docs2"));
  const held = checkPlan(plan(make, runLoop("docs2")), world, DATA_KEYS);
  assert.deepEqual(held.map((x) => [x.step, x.loopId]), [[2, "docs2"]]);
  assert.match(held[0].reason, /held for review; run it after approving it on the Loop page/);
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
  const p = checkPlan(plan(f), { ...world, loopApproved: unapproved }, DATA_KEYS);
  assert.deepEqual(p.map((x) => x.step), [1]);
  assert.match(p[0].reason, /approv/);
  assert.deepEqual(checkPlan(plan(f), world, DATA_KEYS), []);
  // A factoryIssue step is refused whatever the approval: issue runs start from the Factory board.
  assert.deepEqual(checkPlan(plan(fi), world, DATA_KEYS), [{ step: 1, reason: "Issue runs are started from the Factory board." }]);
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

test("an approval fault is named in the problem, and the problem names its loop", () => {
  const approval = (fault) => ({ ...world, loopApproved: new Map([[testLoopId, false]]), loopApprovalFault: new Map([[testLoopId, fault]]) });
  const expired = checkPlan(plan(runLoop(testLoopId)), approval("expired"), DATA_KEYS);
  assert.match(expired[0].reason, /approval expired/);
  assert.equal(expired[0].loopId, testLoopId);
  assert.equal(expired[0].approval, true);
  assert.match(checkPlan(plan(runLoop(testLoopId)), approval("error"), DATA_KEYS)[0].reason, /approval could not be read/);
  assert.match(checkPlan(plan(runLoop(testLoopId)), approval("never"), DATA_KEYS)[0].reason, /not approved/);
});

test("a loop.definition step is refused while the loop file is missing or unreadable", () => {
  const make = dataStep("loop.definition", skillOnlyLoop("docs3"));
  assert.match(checkPlan(plan(make), { ...world, loopFile: "missing" }, DATA_KEYS)[0].reason, /does not exist yet/);
  assert.match(checkPlan(plan(make), { ...world, loopFile: "corrupt" }, DATA_KEYS)[0].reason, /cannot be read/);
  assert.deepEqual(checkPlan(plan(make), { ...world, loopFile: "ok" }, DATA_KEYS), []);
});

test("routing.tiers is refused from a plan, whatever the model id", () => {
  const table = { tiers: { cheap: { provider: "anthropic", model: "m" } }, features: {} };
  assert.deepEqual(checkPlan(plan(dataStep("routing.tiers", table)), world, DATA_KEYS), [{ step: 1, reason: "Model routing is changed in Settings" }]);
});

test("an input path that is not a folder inside the project is refused", () => {
  const at = (inputPath) => ({ type: "run", title: "t", target: { kind: "loop", loopId: testLoopId, inputPath } });
  const reason = "The input path must be a folder inside the project.";
  for (const bad of ["/etc", "~/notes", "C:\\notes", "docs/../../x", "docs\\x", "docs\u0001x"]) {
    assert.deepEqual(checkPlan(plan(at(bad)), world, DATA_KEYS).map((p) => p.reason), [reason], JSON.stringify(bad));
  }
  assert.deepEqual(checkPlan(plan(at("docs/notes")), world, DATA_KEYS), []);
});

test("a factoryIssue step is refused with the Factory board reason", () => {
  const fi = { type: "run", title: "t", target: { kind: "factoryIssue", issueId: "12" } };
  assert.deepEqual(checkPlan(plan(fi), world, DATA_KEYS), [{ step: 1, reason: "Issue runs are started from the Factory board." }]);
});

const agentStep = (prompt) => ({ type: "run", title: "Circle", target: { kind: "agent", prompt } });

test("an agent step may run with a prompt of up to 4000 characters", () => {
  assert.deepEqual(checkPlan(plan(agentStep("Make a 3D circle in Blender.")), world, DATA_KEYS), []);
  assert.deepEqual(checkPlan(plan(agentStep("x".repeat(MAX_AGENT_PROMPT_CHARS))), world, DATA_KEYS), []);
});
test("an agent step with an empty prompt or one over 4000 characters is refused", () => {
  const [empty] = checkPlan(plan(agentStep("   ")), world, DATA_KEYS);
  assert.deepEqual(empty, { step: 1, reason: "The agent prompt is empty." });
  const [long] = checkPlan(plan(agentStep("x".repeat(MAX_AGENT_PROMPT_CHARS + 1))), world, DATA_KEYS);
  assert.equal(long.step, 1);
  assert.match(long.reason, /the agent prompt is too long: over 4000 characters/);
});

/** A loop with every stage switched off: the Loop screen's start rules refuse it (it has no enabled steps). */
const noStepsLoop = { ...mk("test"), id: "noSteps", name: "No steps", config: { ...mk("test").config, stages: mk("test").config.stages.map((s) => ({ ...s, enabled: false })) } };
const worldWith = (loop) => ({ ...world, loops: [...world.loops, loop], loopApproved: new Map([...world.loopApproved, [loop.id, true]]) });

test("a loop the Loop screen's start rules refuse is refused at check time, with that rule's reason", () => {
  const [problem] = checkPlan(plan(runLoop("noSteps")), worldWith(noStepsLoop), DATA_KEYS);
  assert.equal(problem.step, 1);
  assert.match(problem.reason, /has no enabled steps/);
  assert.equal(problem.loopId, "noSteps");
});

test("a one-item loop is refused without a task, and runs with one", () => {
  const oneItem = { ...mk("test"), id: "oneItem", name: "One item", config: { ...mk("test").config, workMode: "one" } };
  const w = worldWith(oneItem);
  assert.match(checkPlan(plan(runLoop("oneItem")), w, DATA_KEYS)[0].reason, /no task was given/);
  const withTask = { type: "run", title: "t", target: { kind: "loop", loopId: "oneItem", task: "Check the build" } };
  assert.deepEqual(checkPlan(plan(withTask), w, DATA_KEYS), []);
});

test("a task on a loop with no AI step is refused before anything runs", () => {
  const sweep = { ...mk("regression"), id: "sweep", name: "Sweep" };
  const w = worldWith(sweep);
  const withTask = { type: "run", title: "t", target: { kind: "loop", loopId: "sweep", task: "Make a 3D image" } };
  assert.match(checkPlan(plan(withTask), w, DATA_KEYS)[0].reason, /has no AI step, so it cannot do a task/);
  assert.deepEqual(checkPlan(plan(runLoop("sweep")), w, DATA_KEYS), []);
});

const mergeStep = (url) => ({ type: "run", title: "Merge", target: { kind: "merge", url } });
const GH_MR = "https://github.com/o/r/pull/5";
const GL_MR = "https://gitlab.com/g/sub/p/-/merge_requests/3";

test("merge: refused while Merge MR/PR is off for the URL's provider, or unknown", () => {
  const off = { github: false, gitlab: false };
  const reason = (w, url) => checkPlan(plan(mergeStep(url)), w, DATA_KEYS)[0]?.reason;
  assert.match(reason({ ...world, mergeAllowed: off }, GH_MR), /Merge MR \/ PR is off in Settings/);
  assert.match(reason(world, GH_MR), /Merge MR \/ PR is off in Settings/, "a world that says nothing means off");
  assert.match(reason({ ...world, mergeAllowed: { github: true, gitlab: false } }, GL_MR), /Merge MR \/ PR is off in Settings/, "per provider");
});

test("merge: allowed when the URL's provider is on, and only a GitHub or GitLab MR/PR URL is accepted", () => {
  const on = { ...world, mergeAllowed: { github: true, gitlab: true } };
  assert.deepEqual(checkPlan(plan(mergeStep(GH_MR)), on, DATA_KEYS), []);
  assert.deepEqual(checkPlan(plan(mergeStep(GL_MR)), on, DATA_KEYS), []);
  for (const bad of ["https://github.com/o/r/issues/5", "https://example.com/o/r/pull/5", "not a url", "https://gitlab.internal.example/g/p/-/merge_requests/3"]) {
    assert.match(checkPlan(plan(mergeStep(bad)), on, DATA_KEYS)[0]?.reason ?? "", /GitHub pull request or a gitlab\.com merge request/, bad);
  }
});
