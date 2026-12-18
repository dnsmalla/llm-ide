import { test } from "node:test";
import assert from "node:assert/strict";
import { createStartTarget } from "../engine/targets.ts";

const URL_GH = "https://github.com/o/r/pull/5";
const FACTS = { url: URL_GH, title: "Add thing", source: "factory/r1", target: "main", head: "a".repeat(40), ci: "success" };

/** createStartTarget with only the merge dependencies: nothing else is read by a merge step. */
function harness(over = {}) {
  const calls = [];
  const notes = [];
  const deps = {
    projectRoot: "/p",
    mergeAllowed: () => over.allowed ?? { github: true, gitlab: true },
    isFactoryMr: async (url) => { calls.push(["isFactoryMr", url]); return over.recorded ?? true; },
    readMrFacts: async (url) => { calls.push(["read", url]); return over.read ?? { facts: FACTS, open: true, draft: false }; },
    mergeMr: async (url, head) => { calls.push(["merge", url, head]); return over.merged ?? { ok: true }; },
    mergeApproval: { ask: async (facts) => { calls.push(["ask", facts]); over.onAsk?.(); return over.answer ?? "merge"; } },
  };
  const step = { title: "Merge", goal: over.goal ?? `Merge ${URL_GH} please`, earlier: [], budgetUsd: 1, progress: (patch) => notes.push(patch.note) };
  const run = (target = { kind: "merge", url: URL_GH }, signal = new AbortController().signal) => createStartTarget(deps)(target, signal, step);
  return { run, calls, notes };
}
const names = (calls) => calls.map(([name]) => name);

test("merge: a URL that is not a GitHub PR or gitlab.com MR fails before anything is read", async () => {
  const h = harness();
  const out = await h.run({ kind: "merge", url: "https://github.com/o/r/issues/5" });
  assert.equal(out.ok, false);
  assert.match(out.note, /GitHub pull request or a gitlab\.com merge request/);
  assert.deepEqual(h.calls, []);
});

test("merge: off in Settings for that provider fails before anything is read, and the other provider's switch does not help", async () => {
  const h = harness({ allowed: { github: false, gitlab: true } });
  const out = await h.run();
  assert.equal(out.ok, false);
  assert.match(out.note, /Merge MR \/ PR is off in Settings → Repositories for GitHub/);
  assert.deepEqual(h.calls, []);
});

test("merge: an MR no Factory run of this project recorded is refused before any approval", async () => {
  const h = harness({ recorded: false });
  const out = await h.run();
  assert.equal(out.ok, false);
  assert.match(out.note, /not opened by a Factory run of this project/);
  assert.deepEqual(names(h.calls), ["isFactoryMr"]);
});

test("merge: a closed or merged MR, a draft, and an unreadable MR fail with their own notes and never ask", async () => {
  const closed = harness({ read: { facts: FACTS, open: false, draft: false } });
  assert.match((await closed.run()).note, /already closed or merged/);
  const draft = harness({ read: { facts: FACTS, open: true, draft: true } });
  const out = await draft.run();
  assert.equal(out.ok, false);
  assert.match(out.note, /mark it ready for review/);
  const unreadable = harness({ read: { error: "GitHub answered 403." } });
  assert.equal((await unreadable.run()).note, "GitHub answered 403.");
  for (const h of [closed, draft, unreadable]) assert.equal(names(h.calls).includes("ask"), false);
  for (const h of [closed, draft, unreadable]) assert.equal(names(h.calls).includes("merge"), false);
});

test("merge: approved, it shows the facts, waits, then merges exactly the commit that was shown", async () => {
  const h = harness();
  const out = await h.run();
  assert.equal(out.ok, true);
  assert.equal(out.note, "Merged.");
  assert.equal(out.declined, undefined);
  assert.deepEqual(names(h.calls), ["isFactoryMr", "read", "ask", "merge"]);
  assert.deepEqual(h.calls[2][1], FACTS);
  assert.deepEqual(h.calls[3], ["merge", URL_GH, FACTS.head]);
  assert.deepEqual(h.notes, ["Waiting for your approval.", "Merging…"]);
});

test("merge: declined or expired is a declined outcome and nothing is merged", async () => {
  const declined = harness({ answer: "decline" });
  const d = await declined.run();
  assert.deepEqual([d.ok, d.declined], [false, true]);
  assert.match(d.note, /declined the merge/);
  const expired = harness({ answer: "expired" });
  const e = await expired.run();
  assert.deepEqual([e.ok, e.declined], [false, true]);
  assert.match(e.note, /15 minutes/);
  for (const h of [declined, expired]) assert.equal(names(h.calls).includes("merge"), false);
});

test("merge: Stop while waiting is a plain stop, not a declined merge, and nothing is merged", async () => {
  const h = harness({ answer: "stopped" });
  const out = await h.run();
  assert.equal(out.ok, false);
  assert.equal(out.declined, undefined);
  assert.equal(out.note, "Stopped.");
  assert.equal(names(h.calls).includes("merge"), false);
});

test("merge: a merge the provider refuses (the head moved, a check is missing) is a failure with the core's note, not a decline", async () => {
  const h = harness({ merged: { ok: false, note: "The MR changed after you approved it; run the merge again." } });
  const out = await h.run();
  assert.equal(out.ok, false);
  assert.equal(out.declined, undefined);
  assert.equal(out.note, "The MR changed after you approved it; run the merge again.");
});

test("merge: a run already stopped never reads or asks", async () => {
  const h = harness();
  const ac = new AbortController();
  ac.abort();
  const out = await h.run({ kind: "merge", url: URL_GH }, ac.signal);
  assert.equal(out.ok, false);
  assert.deepEqual(h.calls, []);
});

test("merge: an MR the goal does not name is refused before anything is read, whatever the planner wrote", async () => {
  const h = harness({ goal: "Tidy the project" });
  const out = await h.run();
  assert.equal(out.ok, false);
  assert.match(out.note, /goal does not name this MR/);
  assert.deepEqual(h.calls, []);
  const other = harness({ goal: "Merge https://github.com/o/r/pull/6" });
  assert.match((await other.run()).note, /goal does not name this MR/, "another MR in the goal does not count");
  const tail = harness({ goal: `Merge ${URL_GH}/files#diff.` });
  assert.equal((await tail.run()).ok, true, "the same MR with a tail in the goal counts");
});

test("merge: Stop that lands right after the Merge click wins: nothing is merged", async () => {
  const ac = new AbortController();
  const h = harness({ onAsk: () => ac.abort() });
  const out = await h.run({ kind: "merge", url: URL_GH }, ac.signal);
  assert.equal(out.ok, false);
  assert.equal(out.note, "Stopped.");
  assert.equal(names(h.calls).includes("merge"), false);
});

test("merge: a Settings switch turned off while the approval waited stops the merge", async () => {
  let reads = 0;
  const h = harness();
  const out = await createStartTarget({
    ...{ projectRoot: "/p", isFactoryMr: async () => true, readMrFacts: async () => ({ facts: FACTS, open: true, draft: false }), mergeApproval: { ask: async () => "merge" } },
    mergeAllowed: () => { reads += 1; return { github: reads === 1, gitlab: false }; },
    mergeMr: async () => { h.calls.push(["merge"]); return { ok: true }; },
  })({ kind: "merge", url: URL_GH }, new AbortController().signal, { title: "Merge", goal: `Merge ${URL_GH}`, earlier: [], budgetUsd: 1, progress: () => {} });
  assert.equal(out.ok, false);
  assert.match(out.note, /Merge MR \/ PR is off/);
  assert.equal(h.calls.length, 0, "nothing merged");
});
