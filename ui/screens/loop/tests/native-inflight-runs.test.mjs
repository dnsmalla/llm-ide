// A loop run lives only in the window's memory; a quit mid-run must still leave a record (as "interrupted").
import { test } from "node:test";
import assert from "node:assert/strict";
import { noteInflight, clearInflight, takeInterrupted, INTERRUPTED_SUMMARY, INFLIGHT_KEY } from "../native/pending-records.ts";

const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), m }; };
const entry = (id) => ({ id, loopId: "L", loopName: "Refactoring", startedAt: "2026-11-29T00:00:00.000Z", durationSeconds: 0, iterationsUsed: 0, statusCode: "aborted", statusSummary: "", trigger: "manual" });

test("a loop run still noted at launch becomes an interrupted record that keeps its branch; a finished one leaves nothing", () => {
  const s = mem();
  noteInflight(s, { projectRoot: "/p", entry: entry("run-1"), worktree: { runId: "loop-x", branch: "loop/x", baseCommit: "abc", repo: "/p/code/app" } });
  noteInflight(s, { projectRoot: "/p", entry: entry("run-2"), worktree: null });
  clearInflight(s, "run-2"); // ended normally
  const held = takeInterrupted(s, new Date("2026-11-29T01:00:00.000Z"));
  assert.equal(held.length, 1);
  assert.equal(held[0].entry.id, "run-1");
  assert.equal(held[0].entry.statusCode, "aborted");
  assert.equal(held[0].entry.statusSummary, INTERRUPTED_SUMMARY);
  assert.deepEqual(held[0].record.worktree, { runId: "loop-x", branch: "loop/x", baseCommit: "abc", repo: "/p/code/app" });
  assert.equal(held[0].marker, "", "no marker file to remove");
  assert.deepEqual(takeInterrupted(s, new Date()), [], "taken once");
});

test("bad stored data reads as no runs", () => {
  const s = mem();
  s.setItem(INFLIGHT_KEY, "{not json");
  assert.deepEqual(takeInterrupted(s, new Date()), []);
  s.setItem(INFLIGHT_KEY, JSON.stringify([{ projectRoot: "", entry: { id: "x" } }, 5]));
  assert.deepEqual(takeInterrupted(s, new Date()), []);
});
