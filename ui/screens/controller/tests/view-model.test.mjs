import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_LIMITS, newRecord } from "../engine/record.ts";
import { changeText, goalBriefOf, moneyText, pastOf, revertSummary, shownRecord, stepNav, viewOf } from "../view-model.ts";

const LIMITS = DEFAULT_LIMITS;
const STEP_ROW = (status, runId = null, note = "") => ({ status, note, runId, costUsd: null });

const PLAN_STEPS = [
  { type: "data", title: "Set the theme", key: "ui.prefs", value: { theme: "dark" } },
  { type: "data", title: "Pick the theme", key: "desktop.prefs", value: { theme: "dark" } },
  { type: "run", title: "Run the loop", target: { kind: "loop", loopId: "daily" } },
  { type: "data", title: "Tune routing", key: "routing.tiers", value: {} },
  { type: "data", title: "Tidy", key: "ui.prefs", value: {} },
];

function runningRecord() {
  const record = newRecord(
    { id: "run-1", goal: "Set the Loop schedule\nand more", projectRoot: "/p", limits: LIMITS },
    new Date("2026-12-08T01:00:00Z"),
  );
  record.status = "running";
  record.plan = { summary: "Two changes", steps: PLAN_STEPS };
  record.steps = [
    STEP_ROW("done"),
    STEP_ROW("done"),
    STEP_ROW("running", "run-abc", "started"),
    STEP_ROW("pending"),
    STEP_ROW("pending"),
  ];
  record.changes = [
    { step: 1, key: "ui.prefs", before: null, after: { theme: "dark" }, at: "2026-12-08T01:05:00Z" },
  ];
  record.costUsd = 0.84;
  record.log = ["plan accepted"];
  return record;
}

function refusedRecord() {
  const record = newRecord(
    { id: "run-2", goal: "Store the key", projectRoot: "/p", limits: LIMITS },
    new Date("2026-12-08T01:00:00Z"),
  );
  record.status = "refused";
  record.endedAt = "2026-12-08T01:00:05Z";
  record.problems = [{ step: 1, reason: "vault.apiKey is never set by the controller." }];
  return record;
}

test("a running record reads as the sketch does", () => {
  const v = viewOf(runningRecord(), true, new Date("2026-12-08T01:12:00Z"));
  assert.equal(v.statusLine, "running · step 3 of 5 · 12 min · $0.84");
  assert.deepEqual(v.steps.map((s) => s.state), ["done", "done", "running", "pending", "pending"]);
  assert.equal(v.canStop, true);
  assert.equal(v.canRevert, false);
});

test("a record left running with no live run is interrupted and can be reverted", () => {
  const v = viewOf(runningRecord(), false, new Date("2026-12-09T00:00:00Z"));
  assert.equal(v.interrupted, true);
  assert.match(v.statusLine, /^interrupted/);
  assert.equal(v.canStop, false);
  assert.equal(v.canRevert, true);
});

test("a refused run lists its problems and has nothing to revert", () => {
  const v = viewOf(refusedRecord(), false, new Date());
  assert.deepEqual(v.problems, [{ text: "Step 1: vault.apiKey is never set by the controller.", loopId: null }]);
  assert.equal(v.canRevert, false);
});

test("change text is short and names nothing as (none)", () => {
  assert.equal(changeText(null, { cron: "0 2 * * *" }), '(none) → {"cron":"0 2 * * *"}');
  assert.ok(changeText({ a: "x".repeat(500) }, 1).length <= 60 + 4 + 1);
});

test("a planning run reads as planning with minutes and cost, and has no step count", () => {
  const record = newRecord(
    { id: "run-3", goal: "g", projectRoot: "/p", limits: LIMITS },
    new Date("2026-12-08T01:00:00Z"),
  );
  record.costUsd = 0.1;
  const v = viewOf(record, true, new Date("2026-12-08T01:04:30Z"));
  assert.equal(v.statusLine, "planning · 4 min · $0.10");
  assert.equal(v.canStop, true);
});

test("a finished run reads as status, done steps, minutes and summary", () => {
  const record = runningRecord();
  record.status = "passed";
  record.steps = record.steps.map((s) => ({ ...s, status: "done" }));
  record.endedAt = "2026-12-08T01:20:00Z";
  record.costUsd = 1.5;
  record.summary = "Schedule set";
  const v = viewOf(record, false, new Date("2026-12-09T00:00:00Z"));
  assert.equal(v.statusLine, "passed · 5 of 5 steps · 20 min · $1.50 · Schedule set");
  assert.equal(v.interrupted, false);
});

test("run steps use the plan title and show a specific target; data steps use their key", () => {
  const record = runningRecord();
  record.plan.steps = [
    { type: "run", title: "Loop step", target: { kind: "loop", loopId: "daily" } },
    { type: "run", title: "Factory step", target: { kind: "factory", title: "Fix tests", body: "b" } },
    { type: "run", title: "Issue step", target: { kind: "factoryIssue", issueId: "42" } },
    { type: "run", title: "Task step", target: { kind: "task", taskId: "review.code" } },
    { type: "data", title: "Theme", key: "ui.prefs", value: null },
  ];
  record.steps[0].note = "queued";
  const v = viewOf(record, true, new Date("2026-12-08T01:12:00Z"));
  assert.deepEqual(v.steps.map((s) => s.label), [
    "Loop step",
    "Factory step",
    "Issue step",
    "Task step",
    "ui.prefs",
  ]);
  assert.equal(v.steps[0].detail, "Loop daily — queued");
  assert.equal(v.steps[1].detail, "Factory: Fix tests");
  assert.equal(v.steps[2].detail, "Factory issue 42 — started");
  assert.equal(v.steps[3].detail, "Auto Task review.code");
  assert.equal(v.steps[0].target?.kind, "loop");
  assert.equal(v.steps[4].target, null);
  assert.equal(v.steps[2].runId, "run-abc");
});

test("plan problems for step 0 read as Plan", () => {
  const record = refusedRecord();
  record.problems = [{ step: 0, reason: "The plan is empty." }];
  assert.deepEqual(viewOf(record, false, new Date()).problems, [{ text: "Plan: The plan is empty.", loopId: null }]);
});

test("busy with a finished record shows that record as live, not as starting", () => {
  const finished = refusedRecord();
  const v = shownRecord({ record: finished, busy: true }, null, "/p");
  assert.deepEqual(v, { record: finished, live: true, starting: false });
});

test("busy with no record yet is starting", () => {
  assert.deepEqual(shownRecord({ record: null, busy: true }, null, "/p"), { record: null, live: true, starting: true });
});

test("busy with a running record shows that record as live, ignoring a picked one", () => {
  const running = runningRecord();
  const picked = refusedRecord();
  assert.deepEqual(shownRecord({ record: running, busy: true }, picked, "/p"), { record: running, live: true, starting: false });
});

test("not busy with a record of another project shows nothing", () => {
  const record = refusedRecord();
  assert.deepEqual(shownRecord({ record, busy: false }, null, "/other"), { record: null, live: false, starting: false });
});

test("not busy with a picked record of this project shows the picked one", () => {
  const picked = refusedRecord();
  const last = runningRecord();
  assert.deepEqual(shownRecord({ record: last, busy: false }, picked, "/p"), { record: picked, live: false, starting: false });
  assert.deepEqual(shownRecord({ record: last, busy: false }, null, "/p"), { record: last, live: false, starting: false });
});

test("revertSummary names the count, with the singular for one", () => {
  assert.equal(revertSummary({ reverted: [2, 1], skipped: [] }), "Reverted 2 changes.");
  assert.equal(revertSummary({ reverted: [1], skipped: [] }), "Reverted 1 change.");
});

test("revertSummary says nothing was reverted when none was", () => {
  assert.equal(revertSummary({ reverted: [], skipped: [] }), "Nothing was reverted.");
});

test("revertSummary lists each skipped step with its reason", () => {
  const summary = revertSummary({
    reverted: [1],
    skipped: [
      { step: 3, reason: "Changed since the run." },
      { step: 2, reason: "Already reverted." },
    ],
  });
  assert.equal(summary, "Reverted 1 change. Skipped: step 3: Changed since the run.; step 2: Already reverted.");
});

test("revertSummary does not double a full stop from a reason", () => {
  const summary = revertSummary({ reverted: [], skipped: [{ step: 4, reason: "The old value could not be put back." }] });
  assert.equal(summary, "Nothing was reverted. Skipped: step 4: The old value could not be put back.");
});

test("change text of a value that cannot be serialised reads (cannot be shown)", () => {
  const cyclic = { name: "loop" };
  cyclic.self = cyclic;
  assert.equal(changeText(cyclic, 1), "(cannot be shown) → 1");
  assert.equal(changeText(1, cyclic), "1 → (cannot be shown)");
});

test("change text of a deeply nested value does not throw and is cut like any other", () => {
  let deep = [];
  for (let i = 0; i < 20000; i += 1) deep = [deep];
  const text = changeText(deep, null);
  assert.ok(text.endsWith(" → (none)"));
  assert.ok(text.length <= 60 + " → (none)".length);
});

test("pastOf keeps only the records of the open project, in their order", () => {
  const mine = (id) => ({ ...newRecord({ id, goal: "g", projectRoot: "/mine", limits: DEFAULT_LIMITS }, new Date(0)) });
  const theirs = { ...mine("x"), projectRoot: "/other" };
  const list = [mine("a"), theirs, mine("b")];
  assert.deepEqual(pastOf(list, "/mine").map((r) => r.id), ["a", "b"]);
  assert.deepEqual(pastOf(list, "/other").map((r) => r.id), ["x"]);
  assert.deepEqual(pastOf(list, null), []);
});

test("goalBriefOf takes the last closed goal block and nothing else", () => {
  const reply = [
    "Here is what I understood.",
    "```ts",
    "const x = 1;",
    "```",
    "```goal",
    "Goal: first draft",
    "```",
    "Changed after your answer:",
    "````goal",
    "Goal: run the nightly loop at 02:00",
    "Done when: the schedule reads 02:00",
    "````",
    "Press **Use this goal** or tell me what to change.",
  ].join("\n");
  assert.equal(goalBriefOf(reply, 4000), "Goal: run the nightly loop at 02:00\nDone when: the schedule reads 02:00");
  assert.equal(goalBriefOf("no brief here", 4000), null);
  assert.equal(goalBriefOf("```goal\n   \n```", 4000), null, "an empty brief is no goal");
  assert.equal(goalBriefOf("```goal\nGoal: cut off mid", 4000), null, "an unclosed brief is no goal");
  assert.equal(goalBriefOf("~~~GOAL\nGoal: tilde\n~~~", 4000), "Goal: tilde");
  assert.equal(goalBriefOf("```goal\nabcdef\n```", 3), "abc", "cut to the Controller's goal limit");
});

test("a plan step navigates to its loop or Factory card, not only a section", () => {
  assert.deepEqual(stepNav({ kind: "loop", loopId: "daily" }), { section: "loop", anchor: "loop:daily" });
  assert.deepEqual(stepNav({ kind: "factoryIssue", issueId: "42" }), { section: "conflicts", anchor: "item:issue:42" });
  assert.deepEqual(stepNav({ kind: "factory", title: "t", body: "b" }), { section: "conflicts" });
  assert.equal(stepNav({ kind: "task", taskId: "review.code" }), null);
  assert.equal(stepNav(null), null);
});

test("a spend under a cent shows three decimals; a larger one two", () => {
  assert.equal(moneyText(0.004), "$0.004");
  assert.equal(moneyText(0), "$0.00");
  assert.equal(moneyText(0.5), "$0.50");
  const small = { ...refusedRecord(), costUsd: 0.004 };
  assert.match(viewOf(small, false, new Date()).statusLine, /\$0\.004/);
});

test("a problem that names a loop carries its id, so the screen can open that loop", () => {
  const record = refusedRecord();
  record.problems = [{ step: 2, reason: "loop \"x\" has no valid host approval", loopId: "loop-x", approval: true }];
  assert.deepEqual(viewOf(record, false, new Date()).problems, [{ text: "Step 2: loop \"x\" has no valid host approval", loopId: "loop-x" }]);
});

test("an agent step opens its chat, not a Loop or the Factory, and reads as an agent step in Chat", async () => {
  const { stepOpensChat, stepNav, viewOf } = await import("../view-model.ts");
  const agent = { kind: "agent", prompt: "Make a circle." };
  assert.equal(stepOpensChat(agent), true);
  assert.equal(stepOpensChat({ kind: "loop", loopId: "x" }), false);
  assert.equal(stepOpensChat(null), false);
  assert.equal(stepNav(agent), null);
  const record = {
    id: "r", goal: "g", projectRoot: "/p", startedAt: "2026-12-11T00:00:00.000Z", endedAt: "2026-12-11T00:01:00.000Z",
    status: "passed", summary: "", plan: { summary: "s", steps: [{ type: "run", title: "Circle", target: agent }] },
    problems: [], steps: [{ status: "done", note: "Done.", runId: "chat1", costUsd: 0.1 }], changes: [], costUsd: 0.1,
    limits: { minutes: 120, usd: 10 }, log: [],
  };
  const row = viewOf(record, false, new Date("2026-12-11T00:02:00.000Z")).steps[0];
  assert.equal(row.detail, "Agent step in Chat — Done.");
  assert.equal(row.runId, "chat1");
});

test("merge: a merge step reads as a merge of its URL, opens neither a Loop nor a chat, and waits for a person", async () => {
  const { stepOpensChat, stepNav, viewOf } = await import("../view-model.ts");
  const merge = { kind: "merge", url: "https://github.com/o/r/pull/5" };
  assert.equal(stepOpensChat(merge), false);
  assert.equal(stepNav(merge), null);
  const record = {
    id: "r", goal: "g", projectRoot: "/p", startedAt: "2026-12-11T00:00:00.000Z", endedAt: null,
    status: "running", summary: "", plan: { summary: "s", steps: [{ type: "run", title: "", target: merge }] },
    problems: [], steps: [{ status: "running", note: "Waiting for your approval.", runId: null, costUsd: null }], changes: [], costUsd: 0,
    limits: { minutes: 120, usd: 10 }, log: [],
  };
  const row = viewOf(record, true, new Date("2026-12-11T00:02:00.000Z")).steps[0];
  assert.equal(row.label, "Merge https://github.com/o/r/pull/5");
  assert.equal(row.detail, "Merge https://github.com/o/r/pull/5 — Waiting for your approval.");
});

test("merge: only a merge step waits for a person", async () => {
  const { stepWaitsForPerson } = await import("../view-model.ts");
  assert.equal(stepWaitsForPerson({ kind: "merge", url: "https://github.com/o/r/pull/5" }), true);
  for (const target of [{ kind: "loop", loopId: "x" }, { kind: "factory", title: "t", body: "b" }, { kind: "task", taskId: "t" }, { kind: "agent", prompt: "p" }, null]) {
    assert.equal(stepWaitsForPerson(target), false);
  }
});

test("merge: the approval shows the title, the branches, a short commit, the CI state and the URL", async () => {
  const { mergeApprovalLines } = await import("../view-model.ts");
  const facts = { url: "https://github.com/o/r/pull/5", title: "Add thing", source: "factory/r1", target: "main", head: "a".repeat(40), ci: "success" };
  assert.deepEqual(mergeApprovalLines(facts), { title: "Add thing", branches: "factory/r1 → main", commit: "aaaaaaa", ci: "CI passed", url: facts.url });
  assert.equal(mergeApprovalLines({ ...facts, title: "  " }).title, "(no title)");
  const ci = (state) => mergeApprovalLines({ ...facts, ci: state }).ci;
  assert.deepEqual(["pending", "failed", "none", "unknown"].map(ci), ["CI still running", "CI failed", "no CI", "CI state unknown"]);
});
