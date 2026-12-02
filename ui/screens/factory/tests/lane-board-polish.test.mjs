// The board polish: one-line lane descriptions, the one-word card result, the Done row below the stage lanes.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundleDir } from "../../../../desktop/scripts/test-outdir.mjs";
import { LANE_DESCRIPTIONS, stageDescription } from "../lane-descriptions.ts";
import { LANE_DONE, LANE_WAITING, buildBoard, buildLanes, stepLane, EMPTY_FACTS } from "../board-model.ts";
import { COLUMNS } from "../columns.ts";
import { WAITING_LANE, discardTarget, doneState, heldState, loopRunCardView, loopRunLanes, loopRunResult } from "../loop-board-run.ts";
import { withTombstones } from "../../loop/native/run-tombstones.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../..");
const req = createRequire(join(REPO, "desktop", "package.json"));

// ---- stageDescription ----

test("stageDescription: the defaultKey wins over the name and the kind", () => {
  assert.equal(stageDescription({ defaultKey: "test", name: "Lint", kind: "shellCommand" }), "Runs the project's tests.");
});

test("stageDescription: a Factory step is found by its built-in id", () => {
  assert.equal(stageDescription({ id: "factory/plan", name: "Plan", kind: "skill" }), "Writes the implementation plan.");
});

test("stageDescription: Lint is found by its exact name", () => {
  assert.equal(stageDescription({ name: "Lint", kind: "shellCommand" }), "Checks code style and auto-fixes what it can.");
  assert.equal(stageDescription({ name: "lint", kind: "unsupported" }), "", "the name match is exact");
});

test("stageDescription: an unmatched step falls back to its kind, and an unknown kind gets no line", () => {
  assert.equal(stageDescription({ name: "My agent step", kind: "skill" }), "An agent step that works on the project.");
  assert.equal(stageDescription({ name: "Zzz", kind: "unsupported" }), "");
});

test("stageDescription: the special lanes carry the exact copy", () => {
  assert.equal(LANE_DESCRIPTIONS.backlog, "Issues and work items waiting to start.");
  assert.equal(LANE_DESCRIPTIONS.waiting, "Runs held for your approval before they ship.");
  assert.equal(LANE_DESCRIPTIONS.done, "Finished runs and their results.");
});

// ---- Factory lanes ----

test("the Factory lanes carry a description: Backlog, each built-in step, a named Lint step, and Done", () => {
  const board = Object.fromEntries(COLUMNS.map((c) => [c, []]));
  const lanes = buildLanes(board, ["Set up", "Plan", "Lint", "Structure verify"]);
  const at = (label) => lanes.find((l) => l.label === label).description;
  assert.equal(at("Backlog"), LANE_DESCRIPTIONS.backlog);
  assert.equal(at("Set up"), "Prepares the worktree and installs dependencies.");
  assert.equal(at("Plan"), "Writes the implementation plan.");
  assert.equal(at("Lint"), "Checks code style and auto-fixes what it can.");
  assert.equal(at("Structure verify"), "", "a custom step with no match gets no line");
  assert.equal(at("Done"), LANE_DESCRIPTIONS.done);
});

// ---- loop lanes ----

test("loopRunLanes: each step lane carries its stage's description; Waiting and Done carry the special copy", () => {
  const all = [{ name: "Plan", off: false, description: "Writes the implementation plan." }, { name: "Apply", off: true, description: "" }];
  const lanes = loopRunLanes(["Plan"], [], all);
  assert.deepEqual(lanes.map((l) => [l.id, l.description]), [
    [stepLane("Plan"), "Writes the implementation plan."],
    [stepLane("Apply"), ""],
    [LANE_DONE, LANE_DESCRIPTIONS.done],
  ]);
  const held = loopRunLanes(["Plan"], [{ key: "x", lane: LANE_WAITING, status: "awaiting review", actions: [], title: "", source: "text", note: null }]);
  assert.equal(held.find((l) => l.id === LANE_WAITING).description, LANE_DESCRIPTIONS.waiting);
  assert.equal(held.find((l) => l.id === LANE_WAITING).label, WAITING_LANE);
});

// ---- the one-word result ----

const NOW = Date.parse("2026-11-27T12:00:00Z");
const entry = (over = {}) => ({ id: "r1", loopId: "L", loopName: "Test", startedAt: "2026-11-27T11:55:00Z", durationSeconds: 42, iterationsUsed: 2, statusCode: "success", statusSummary: "All good.", trigger: "manual", ...over });
const wt = { runId: "test-1", branch: "loop/test", baseCommit: "c0", repo: "r" };
const shipped = { worktree: wt, ship: { provider: "github", url: "https://github.com/a/b/pull/1", commit: "abc", reused: false } };
const STEPS = ["Plan", "Write"];

/** The card a run draws, with its done state read the way the board reads it (the MR status is the given one). */
function cardOf(run, record, held = null, shipStatus = null) {
  const done = doneState(run, record, held, shipStatus);
  return loopRunCardView({ run, record, steps: STEPS, held, done, now: NOW });
}

test("a passed run with no MR reads Passed", () => {
  assert.deepEqual(cardOf(entry({ statusCode: "success" }), { worktree: wt }).result, { word: "Passed", tone: "ok" });
});

test("a held run that shipped reads Shipped, and so does a passed run whose MR is open", () => {
  const heldShipped = { kind: "shipped" };
  const awaiting = entry({ statusCode: "awaiting_review" });
  assert.deepEqual(cardOf(awaiting, shipped, heldShipped).result, { word: "Shipped", tone: "ok" });
  assert.deepEqual(cardOf(entry(), shipped, null, null).result, { word: "Shipped", tone: "ok" });
});

test("an MR closed without merge reads Closed, a merged one Merged", () => {
  assert.deepEqual(cardOf(entry(), shipped, null, { url: "u", state: "closed", ci: "none", ciSummary: null, comments: [] }).result, { word: "Closed", tone: "idle" });
  assert.deepEqual(cardOf(entry(), shipped, null, { url: "u", state: "merged", ci: "none", ciSummary: null, comments: [] }).result, { word: "Merged", tone: "ok" });
});

test("a superseded held run reads Superseded, even though its own MR url is still on the record", () => {
  const superseded = { kind: "superseded" };
  assert.deepEqual(cardOf(entry({ statusCode: "awaiting_review" }), shipped, superseded).result, { word: "Superseded", tone: "idle" });
});

test("a held run awaiting a person reads Waiting, for both held kinds", () => {
  const awaiting = entry({ statusCode: "awaiting_review" });
  assert.deepEqual(cardOf(awaiting, { worktree: wt }, { kind: "waiting", worktreeRunId: "test-1", mergedMr: null }).result, { word: "Waiting", tone: "warn" });
  assert.deepEqual(cardOf(awaiting, { worktree: wt }, { kind: "reviewDiff" }).result, { word: "Waiting", tone: "warn" });
});

test("a stopped run reads its own outcome in one word", () => {
  const cases = [["failed", "Failed", "alert"], ["blocked: secret", "Blocked", "alert"], ["stopped", "Stopped", "alert"], ["aborted", "Cancelled", "idle"]];
  for (const [code, word, tone] of cases) {
    assert.deepEqual(cardOf(entry({ statusCode: code }), null).result, { word, tone }, code);
  }
});

test("a live card has no result, and neither has a run that is still running", () => {
  const liveView = loopRunCardView({ run: entry({ statusCode: "running", statusSummary: "Running now" }), record: null, steps: STEPS, held: null, live: { lane: "Write", note: "Writing" }, now: NOW });
  assert.equal(liveView.result, undefined);
  assert.equal(cardOf(entry({ statusCode: "running" }), null).result, undefined);
  assert.equal(loopRunResult({ statusCode: "awaiting_review" }, null, null), undefined, "a held record that could not be read has no word");
});

// ---- Factory result ----

test("a Factory card in the Done lane shows its own status word; other cards get no result", () => {
  const item = (key, over = {}) => ({ key, source: "issue", id: key.slice(6), title: `Title ${key}`, body: "", repo: null, addedAt: "2026-11-09T00:00:00.000Z", runIds: [], ...over });
  const rec = (runId, over = {}) => ({ runId, mode: "full", statusCode: "success", needsDecision: null, ship: null, endedAt: "2026-11-09T10:00:00.000Z", ...over });
  const items = [item("issue:s", { runIds: ["rs"] }), item("issue:p", { runIds: ["rp"] })];
  const facts = new Map([
    ["issue:s", { ...EMPTY_FACTS, lastRecord: rec("rs", { ship: { provider: "github", url: "https://github.com/a/b/pull/1" } }) }],
    ["issue:p", { ...EMPTY_FACTS, lastRecord: rec("rp", { statusCode: "failed", failingStage: { name: "Verify", error: "x" } }) }],
  ]);
  const lanes = buildLanes(buildBoard(items, facts, Date.now(), { steps: ["Verify"] }), ["Verify"]);
  const done = lanes.find((l) => l.id === LANE_DONE).cards;
  assert.equal(done.length, 1);
  assert.equal(done[0].status, "Shipped");
  assert.deepEqual(done[0].result, { word: "Shipped", tone: "ok" });
  const verify = lanes.find((l) => l.label === "Verify").cards;
  assert.equal(verify[0].result, undefined);
});

// ---- the markup ----

let LaneBoard, h, html;
before(async () => {
  const outfile = join(bundleDir("factory-lane-board"), "entry.mjs");
  await req("esbuild").build({ entryPoints: [join(HERE, "../LaneBoard.tsx")], outfile, bundle: true, format: "esm", platform: "node", packages: "external", jsx: "automatic", logLevel: "silent" });
  ({ LaneBoard } = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`));
  h = req("react").createElement;
  html = (el) => req("react-dom/server").renderToStaticMarkup(el);
});

test("the Done lane is a full-width row after the stage row, and each lane shows its description", () => {
  const card = { key: "c1", title: "A run", source: "text", note: null, lane: LANE_DONE, status: "Passed", actions: [] };
  const lanes = [
    { id: "backlog", label: "Backlog", cards: [], description: LANE_DESCRIPTIONS.backlog },
    { id: stepLane("Plan"), label: "Plan", cards: [], description: "Writes the implementation plan." },
    { id: LANE_DONE, label: "Done", cards: [{ ...card, result: { word: "Passed", tone: "ok" } }], description: LANE_DESCRIPTIONS.done },
  ];
  const out = html(h(LaneBoard, { lanes, shown: {}, onShowMore: () => {}, renderCard: (v) => h("li", { key: v.key, "data-key": v.key }, v.title), label: "Test board", emptyText: "No runs." }));
  assert.match(out, /<div class="fx-board-stack" role="region" aria-label="Test board">/);
  const top = out.slice(out.indexOf('class="fx-board"'), out.indexOf('class="fx-done-row"'));
  assert.match(top, /Plan/, "the stage lane is in the top row");
  assert.doesNotMatch(top, /Done/, "Done is not in the top row");
  assert.ok(out.indexOf('class="fx-done-row"') > out.indexOf('class="fx-board"'), "Done follows the stage row");
  assert.match(out, /<p class="fx-col-desc" title="Writes the implementation plan.">Writes the implementation plan.<\/p>/);
  assert.match(out, /<p class="fx-col-desc" title="Finished runs and their results.">Finished runs and their results.<\/p>/);
  assert.match(out, /data-tour-id="lane-done"/);
  assert.match(out, /data-key="c1"/);
});

test("an empty Done row still renders, with its empty copy", () => {
  const out = html(h(LaneBoard, { lanes: [{ id: LANE_DONE, label: "Done", cards: [], description: LANE_DESCRIPTIONS.done }], shown: {}, onShowMore: () => {}, renderCard: () => null, emptyText: "No runs." }));
  assert.match(out, /class="fx-done-row"/);
  assert.match(out, /<p class="fx-col-empty">No runs\.<\/p>/);
});

// ---- shipped held run, and deleted runs kept for the newest-run rule ----

test("a held shipped run reads Shipped even when its record names no MR url", () => {
  assert.deepEqual(loopRunResult({ statusCode: "awaiting_review" }, { kind: "shipped" }, null), { word: "Shipped", tone: "ok" });
  const run = entry({ statusCode: "awaiting_review" });
  const record = { worktree: wt };
  assert.deepEqual(cardOf(run, record, { kind: "shipped" }).result, { word: "Shipped", tone: "ok" });
});

const OLDER = entry({ id: "old", statusCode: "awaiting_review", startedAt: "2026-11-27T10:00:00Z" });
const DELETED_NEWER = { id: "new", loopId: "L", startedAt: "2026-11-27T11:00:00Z" };

test("an older held run stays superseded while its newer run is only a tombstone, and Discard of its branch stays refused", () => {
  const record = { worktree: wt };
  const info = { runId: "test-1", branch: "loop/test", baseCommit: "c0", repo: "r", path: "/p" };
  const worktrees = { ok: true, list: [info] };
  const fields = { ok: true, worktree: wt };
  // Without the deleted run, the older run is the newest: it is held for approval and may be discarded.
  assert.equal(heldState(OLDER, record, [OLDER]).kind, "waiting");
  assert.equal(discardTarget(OLDER, fields, worktrees, [OLDER], null).kind, "ok");
  // With the deleted newer run counted, it is superseded and its branch is still in use.
  const runs = withTombstones([OLDER], [DELETED_NEWER]);
  assert.equal(heldState(OLDER, record, runs).kind, "superseded");
  assert.equal(discardTarget(OLDER, fields, worktrees, runs, null).kind, "refused");
});

test("a held shipped run reads the MR state: Closed when its MR closed, Merged when merged, Shipped when open", () => {
  const run = entry({ statusCode: "awaiting_review" });
  const held = { kind: "shipped" };
  const status = (state) => ({ url: "u", state, ci: "none", ciSummary: null, comments: [] });
  assert.deepEqual(cardOf(run, shipped, held, status("closed")).result, { word: "Closed", tone: "idle" });
  assert.deepEqual(cardOf(run, shipped, held, status("merged")).result, { word: "Merged", tone: "ok" });
  assert.deepEqual(cardOf(run, shipped, held, status("open")).result, { word: "Shipped", tone: "ok" });
  assert.deepEqual(cardOf(run, { worktree: wt }, held, null).result, { word: "Shipped", tone: "ok" }, "no MR state left: Shipped");
});
