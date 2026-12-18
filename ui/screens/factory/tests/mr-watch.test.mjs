import { test } from "node:test";
import assert from "node:assert/strict";
import { _resetMrWatchForTests, watchMrsOnce } from "../mr-watch.ts";
import { memFs } from "./mem-fs.mjs";

const URL9 = "https://gitlab.com/g/p/-/merge_requests/9";
const item = { key: "issue:2", source: "issue", id: "2", title: "Colorful buttons", body: "", repo: "g/p", provider: "gitlab", addedAt: "2026-11-12T00:00:00.000Z", runIds: ["r1"] };
const record = { statusCode: "success", factoryMode: "full", endedAt: "2026-11-12T10:00:00.000Z", worktree: { runId: "r1", branch: "factory/r1", baseCommit: "abc", repo: "/p/code/p" }, ship: { provider: "gitlab", url: URL9, commit: "c1", reused: false } };

function project() {
  return memFs({
    "system/factory/items.json": JSON.stringify({ schemaVersion: 1, items: [item] }),
    "system/loop-runs/index-2026-11.jsonl": JSON.stringify({ id: "e1", startedAt: "2026-11-12T09:00:00.000Z", factoryRunId: "r1" }) + "\n",
    "system/loop-runs/2026-11/e1.json": JSON.stringify(record),
  });
}

function deps(fs, status, over = {}) {
  _resetMrWatchForTests();
  const started = [];
  const notices = [];
  const counts = {};
  const asked = [];
  const fixes = {};
  const closed = [];
  const cancelled = [];
  return {
    started, notices, counts, asked, fixes, closed, cancelled,
    d: {
      projectRoot: () => "/p",
      fs: () => fs,
      worktrees: async () => new Map([["r1", { runId: "r1", worktree: "/p/system/loop-worktrees/r1" }]]),
      live: () => [],
      shipStatus: async (reqs) => { asked.push(reqs); return new Map([[URL9, status]]); },
      readCounts: () => counts,
      writeCounts: (c) => { Object.assign(counts, c); },
      readFixes: () => fixes,
      writeFixes: (f) => { Object.assign(fixes, f); },
      closeSuperseded: async (oldUrl, newUrl) => { closed.push([oldUrl, newUrl]); return "closed"; },
      cancel: (runId) => cancelled.push(runId),
      start: (root, it, mode, opts) => { started.push({ root, key: it.key, mode, runId: opts?.runId }); return opts?.runId ?? "new"; },
      notice: (m) => notices.push(m),
      ...over,
    },
  };
}

const open = (comments) => ({ url: URL9, state: "open", ci: "none", ciSummary: null, comments });

test("a person's MR comment restarts the card from the first step, with the feedback written, even with the board closed", async () => {
  const fs = project();
  const w = deps(fs, open([{ author: "dinesh", body: "Use the brand colours", at: "2026-11-12T11:00:00Z" }]));
  assert.equal(await watchMrsOnce(w.d), 1);
  assert.deepEqual(w.started, [{ root: "/p", key: "issue:2", mode: "rework", runId: "r1" }]);
  assert.deepEqual(w.asked[0], [{ url: URL9, since: "2026-11-12T10:00:00.000Z" }], "comments only since the run ended");
  assert.match(fs.files.get("system/loop-worktrees/r1/.factory/FEEDBACK.md"), /Use the brand colours/);
  assert.equal(Object.values(w.counts)[0], 1);
  assert.match(w.notices[0], /Colorful buttons/);
  assert.equal(await watchMrsOnce(w.d), 0, "the same record never restarts twice");
});

test("no restart for bot comments, a live run, an interrupted run, the limit, or a merged MR (which resets the count)", async () => {
  const bot = deps(project(), open([{ author: "sonar[bot]", body: "ok", at: "2026-11-12T11:00:00Z", bot: true }]));
  assert.equal(await watchMrsOnce(bot.d), 0);
  const live = deps(project(), open([{ author: "d", body: "x", at: "2026-11-12T11:00:00Z" }]), { live: () => [{ runId: "r1", itemKey: "issue:2", projectRoot: "/p" }] });
  assert.equal(await watchMrsOnce(live.d), 0);
  const fs = project();
  fs.put("system/loop-worktrees/r1/.factory/RUN.json", "{}");
  const interrupted = deps(fs, { ...open([]), state: "closed" });
  assert.equal(await watchMrsOnce(interrupted.d), 0);
  const capped = deps(project(), { ...open([]), state: "closed" });
  capped.counts["/p\u0000issue:2"] = 3;
  assert.equal(await watchMrsOnce(capped.d), 0);
  const merged = deps(project(), { ...open([]), state: "merged" });
  merged.counts["/p\u0000issue:2"] = 2;
  assert.equal(await watchMrsOnce(merged.d), 0);
  assert.equal(merged.counts["/p\u0000issue:2"], undefined);
  for (const w of [bot, live, interrupted, capped, merged]) assert.equal(w.started.length, 0);
});

test("a restart that fails is retried at the next check and is not counted", async () => {
  let fail = true;
  const w = deps(project(), { ...open([]), state: "closed" }, { start: (root, it, mode, opts) => { if (fail) throw new Error("project switched"); w.started.push({ mode }); return opts.runId; } });
  assert.equal(await watchMrsOnce(w.d), 0);
  assert.equal(Object.keys(w.counts).length, 0);
  fail = false;
  assert.equal(await watchMrsOnce(w.d), 1);
  assert.deepEqual(w.started, [{ mode: "rework" }]);
});

test("no project, no shipped card or an unreachable status does nothing and never throws", async () => {
  assert.equal(await watchMrsOnce(deps(project(), open([]), { projectRoot: () => null }).d), 0);
  assert.equal(await watchMrsOnce(deps(memFs(), open([])).d), 0);
  assert.equal(await watchMrsOnce(deps(project(), open([]), { shipStatus: async () => { throw new Error("offline"); } }).d), 0);
  assert.equal(await watchMrsOnce(deps(project(), "error").d), 0);
});

const KEY = "/p\u0000issue:2";
const conflicting = (comments = []) => ({ ...open(comments), mergeable: "no" });

test("a conflicting MR is redone by a fresh full run on the card, remembering the old MR to close", async () => {
  const fs = project();
  const w = deps(fs, conflicting());
  assert.equal(await watchMrsOnce(w.d), 1);
  assert.deepEqual(w.started, [{ root: "/p", key: "issue:2", mode: "full", runId: undefined }]);
  assert.deepEqual(w.fixes[KEY], { n: 1, old: URL9 });
  assert.match(w.notices[0], /merge conflict/);
  assert.match(fs.files.get("system/factory/items.json"), /"new"/, "the new run is attached to the card");
  assert.equal(await watchMrsOnce(w.d), 0, "the same record never restarts twice");
  assert.equal(w.closed.length, 0, "nothing closes before the new MR exists");
});

test("the conflict redo is saved before the next card is checked, so a quit then still closes the old MR", async () => {
  const other = { ...item, key: "issue:3", id: "3", title: "Other card", runIds: [] };
  const fs = memFs({
    "system/factory/items.json": JSON.stringify({ schemaVersion: 1, items: [item, other] }),
    "system/loop-runs/index-2026-11.jsonl": JSON.stringify({ id: "e1", startedAt: "2026-11-12T09:00:00.000Z", factoryRunId: "r1" }) + "\n",
    "system/loop-runs/2026-11/e1.json": JSON.stringify(record),
  });
  const w = deps(fs, conflicting());
  const log = [];
  w.d.writeFixes = (f) => { log.push(["writeFixes", JSON.stringify(f)]); Object.assign(w.fixes, f); };
  w.d.live = () => { log.push(["live"]); return []; };
  await watchMrsOnce(w.d);
  const firstWrite = log.findIndex((e) => e[0] === "writeFixes");
  const liveIndexes = log.flatMap((e, i) => (e[0] === "live" ? [i] : []));
  assert.notEqual(firstWrite, -1, "the redo is written");
  assert.ok(liveIndexes.length >= 2, "the second card is checked");
  assert.ok(firstWrite < liveIndexes[1], "written before the second card is checked");
  assert.deepEqual(JSON.parse(log[firstWrite][1]), { [KEY]: { n: 1, old: URL9 } });
});

test("a person's comment goes to rework; no conflict redo for a live run, an unknown mergeable or the limit; a bot comment does not stop one", async () => {
  const human = deps(project(), conflicting([{ author: "dinesh", body: "wait", at: "2026-11-12T11:00:00Z" }]));
  assert.equal(await watchMrsOnce(human.d), 1, "a person's comment goes to the existing rework, not a conflict redo");
  assert.equal(human.started[0].mode, "rework");
  const live = deps(project(), conflicting(), { live: () => [{ runId: "r1", itemKey: "issue:2", projectRoot: "/p" }] });
  assert.equal(await watchMrsOnce(live.d), 0);
  const unknown = deps(project(), { ...open([]), mergeable: "unknown" });
  assert.equal(await watchMrsOnce(unknown.d), 0);
  const capped = deps(project(), conflicting());
  capped.fixes[KEY] = { n: 2, old: null };
  assert.equal(await watchMrsOnce(capped.d), 0);
  const bot = deps(project(), conflicting([{ author: "sonar[bot]", body: "ok", at: "2026-11-12T11:00:00Z", bot: true }]));
  assert.equal(await watchMrsOnce(bot.d), 1, "a bot comment does not keep a conflict from being redone");
  assert.equal(bot.started[0].mode, "full");
});

test("the old MR closes only once the redo's own MR exists, and a failed close is retried", async () => {
  const URL10 = "https://gitlab.com/g/p/-/merge_requests/10";
  const fs = memFs({
    "system/factory/items.json": JSON.stringify({ schemaVersion: 1, items: [{ ...item, runIds: ["r1", "r2"] }] }),
    "system/loop-runs/index-2026-11.jsonl": [{ id: "e1", startedAt: "2026-11-12T09:00:00.000Z", factoryRunId: "r1" }, { id: "e2", startedAt: "2026-11-12T12:00:00.000Z", factoryRunId: "r2" }].map((l) => JSON.stringify(l)).join("\n") + "\n",
    "system/loop-runs/2026-11/e1.json": JSON.stringify(record),
    "system/loop-runs/2026-11/e2.json": JSON.stringify({ ...record, worktree: { ...record.worktree, runId: "r2", branch: "factory/r2" }, endedAt: "2026-11-12T13:00:00.000Z", ship: { provider: "gitlab", url: URL10 } }),
  });
  const w = deps(fs, null, { shipStatus: async () => new Map([[URL10, { url: URL10, state: "open", ci: "none", ciSummary: null, mergeable: "yes", comments: [] }]]) });
  w.fixes[KEY] = { n: 1, old: URL9 };
  let ok = false;
  w.d.closeSuperseded = async (a, b) => { w.closed.push([a, b]); return ok ? "closed" : "retry"; };
  await watchMrsOnce(w.d);
  assert.deepEqual(w.closed, [[URL9, URL10]]);
  assert.deepEqual(w.fixes[KEY], { n: 1, old: URL9 }, "a failed close keeps the old MR pending");
  ok = true;
  await watchMrsOnce(w.d);
  assert.equal(w.closed.length, 2);
  assert.deepEqual(w.fixes[KEY], { n: 1, old: null });
  assert.match(w.notices.at(-1), /old merge-conflicted MR is closed/);
});

function twoRuns(second) {
  return memFs({
    "system/factory/items.json": JSON.stringify({ schemaVersion: 1, items: [{ ...item, runIds: ["r1", "r2"] }] }),
    "system/loop-runs/index-2026-11.jsonl": [{ id: "e1", startedAt: "2026-11-12T09:00:00.000Z", factoryRunId: "r1" }, { id: "e2", startedAt: "2026-11-12T12:00:00.000Z", factoryRunId: "r2" }].map((l) => JSON.stringify(l)).join("\n") + "\n",
    "system/loop-runs/2026-11/e1.json": JSON.stringify(record),
    "system/loop-runs/2026-11/e2.json": JSON.stringify({ ...record, worktree: { ...record.worktree, runId: "r2", branch: "factory/r2" }, ...second }),
  });
}

test("a redo that failed (no MR of its own) never closes the old one and does not start again", async () => {
  const w = deps(twoRuns({ statusCode: "failed", ship: null }), conflicting());
  w.fixes[KEY] = { n: 1, old: URL9 };
  assert.equal(await watchMrsOnce(w.d), 0);
  assert.equal(w.closed.length, 0);
  assert.equal(w.started.length, 0);
  assert.deepEqual(w.fixes[KEY], { n: 1, old: URL9 }, "kept, so a later successful run still closes it");
});

test("a redo whose MR already merged still closes the old one, and the merged card forgets its redo count", async () => {
  const URL10 = "https://gitlab.com/g/p/-/merge_requests/10";
  const w = deps(twoRuns({ endedAt: "2026-11-12T13:00:00.000Z", ship: { provider: "gitlab", url: URL10 } }), null, { shipStatus: async () => new Map([[URL10, { url: URL10, state: "merged", ci: "none", ciSummary: null, mergeable: "unknown", comments: [] }]]) });
  w.fixes[KEY] = { n: 1, old: URL9 };
  await watchMrsOnce(w.d);
  assert.deepEqual(w.closed, [[URL9, URL10]]);
  assert.equal(w.fixes[KEY], undefined);
});

test("a redo the card cannot list is cancelled and not counted, so nothing is left running unseen", async () => {
  const fs = project();
  const failing = { ...fs, write: async () => { throw new Error("project switched"); }, create: async () => { throw new Error("project switched"); } };
  const w = deps(failing, conflicting());
  assert.equal(await watchMrsOnce(w.d), 0);
  assert.equal(w.started.length, 1);
  assert.deepEqual(w.cancelled, ["new"]);
  assert.equal(w.fixes[KEY], undefined);
  await watchMrsOnce(w.d);
  assert.equal(w.started.length, 1, "not started and cancelled again on every check");
});

test("a close the core refuses for good ends the attempt quietly", async () => {
  const URL10 = "https://gitlab.com/g/p/-/merge_requests/10";
  const w = deps(twoRuns({ endedAt: "2026-11-12T13:00:00.000Z", ship: { provider: "gitlab", url: URL10 } }), null, { shipStatus: async () => new Map([[URL10, { url: URL10, state: "open", ci: "none", ciSummary: null, mergeable: "yes", comments: [] }]]) });
  w.fixes[KEY] = { n: 1, old: URL9 };
  w.d.closeSuperseded = async () => "kept";
  await watchMrsOnce(w.d);
  assert.deepEqual(w.fixes[KEY], { n: 1, old: null });
  assert.equal(w.notices.length, 0, "no notice claims a close that did not happen");
});
