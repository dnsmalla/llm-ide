import { test } from "node:test";
import assert from "node:assert/strict";
import { createMergeApprovals, MERGE_APPROVAL_MS } from "../engine/merge-approval.ts";

const FACTS = { url: "https://github.com/o/r/pull/5", title: "Add thing", source: "factory/r1", target: "main", head: "a".repeat(40), ci: "success" };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length - 1; },
    clearTimeout: (id) => { timers[id].cleared = true; },
    fire: (id) => { if (!timers[id].cleared) timers[id].fn(); },
  };
}

test("an approval is pending until the person answers; Merge and Don't merge resolve it", async () => {
  const t = fakeTimers();
  const a = createMergeApprovals(t);
  assert.equal(a.pending(), null);
  const asked = a.approval.ask(FACTS, new AbortController().signal);
  assert.deepEqual(a.pending(), FACTS);
  a.answer("merge");
  assert.equal(await asked, "merge");
  assert.equal(a.pending(), null);
  const second = a.approval.ask(FACTS, new AbortController().signal);
  a.answer("decline");
  assert.equal(await second, "decline");
});

test("an approval nobody answers expires after 15 minutes", async () => {
  const t = fakeTimers();
  const a = createMergeApprovals(t);
  const asked = a.approval.ask(FACTS, new AbortController().signal);
  assert.equal(t.timers[0].ms, MERGE_APPROVAL_MS);
  assert.equal(MERGE_APPROVAL_MS, 15 * 60 * 1000);
  t.fire(0);
  assert.equal(await asked, "expired");
  assert.equal(a.pending(), null);
});

test("Stop while waiting resolves it as stopped and leaves no timer or pending fact behind", async () => {
  const t = fakeTimers();
  const a = createMergeApprovals(t);
  const ac = new AbortController();
  const asked = a.approval.ask(FACTS, ac.signal);
  ac.abort();
  assert.equal(await asked, "stopped");
  assert.equal(a.pending(), null);
  assert.equal(t.timers[0].cleared, true);
  assert.equal(await a.approval.ask(FACTS, ac.signal), "stopped", "an already-aborted run is never asked");
  assert.equal(a.pending(), null);
});

test("an answer after the approval ended, or with nothing pending, does nothing; the first answer wins", async () => {
  const t = fakeTimers();
  const a = createMergeApprovals(t);
  a.answer("merge");
  const asked = a.approval.ask(FACTS, new AbortController().signal);
  a.answer("decline");
  a.answer("merge");
  assert.equal(await asked, "decline");
});

test("subscribers hear every change, and unsubscribing stops them", async () => {
  const t = fakeTimers();
  const a = createMergeApprovals(t);
  let heard = 0;
  const off = a.subscribe(() => { heard += 1; });
  const asked = a.approval.ask(FACTS, new AbortController().signal);
  assert.equal(heard, 1);
  a.answer("merge");
  await asked;
  assert.equal(heard, 2);
  off();
  const again = a.approval.ask(FACTS, new AbortController().signal);
  a.answer("merge");
  await again;
  assert.equal(heard, 2);
  await tick();
});

test("onAsk hears each new approval once, with its facts, and never an answer or an expiry", async () => {
  const t = fakeTimers();
  const asked = [];
  const a = createMergeApprovals({ ...t, onAsk: (facts) => asked.push(facts) });
  const first = a.approval.ask(FACTS, new AbortController().signal);
  assert.deepEqual(asked, [FACTS]);
  a.answer("merge");
  await first;
  const second = a.approval.ask(FACTS, new AbortController().signal);
  t.fire(1);
  await second;
  assert.equal(asked.length, 2);
});
