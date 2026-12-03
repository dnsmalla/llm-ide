import { test } from "node:test";
import assert from "node:assert/strict";
import { runIdStartMs, sweepLeftoverWorktrees, SWEEP_MIN_AGE_MS } from "../native/worktree-sweep.ts";

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

test("a one-off run id carries its UTC start; a loop slug carries none", () => {
  assert.equal(runIdStartMs("20261201-083000-abc123"), Date.UTC(2026, 11, 1, 8, 30, 0));
  assert.equal(runIdStartMs("regression"), null);
  assert.equal(runIdStartMs("20261201-083000-ABC123"), null);
});

test("only old, idle, unheld, empty one-off worktrees are removed", async () => {
  const asked: string[] = [];
  const removed = await sweepLeftoverWorktrees({
    worktreeRunIds: async () => [
      "20261130-100000-aaaaaa", // old, idle, empty: removed
      "20261130-100000-bbbbbb", // old but holds work: kept by remove_if_empty
      "20261130-100000-cccccc", // live
      "20261130-100000-dddddd", // held for Ship
      "20261203-110000-eeeeee", // younger than a day (auto-resume's window)
      "regression",             // a loop's reusable worktree
      "20261130-100000-ffffff", // the host refuses: kept, the sweep goes on
    ],
    liveRunIds: () => new Set(["20261130-100000-cccccc"]),
    heldRunIds: () => new Set(["20261130-100000-dddddd"]),
    removeIfEmpty: async (id) => {
      asked.push(id);
      if (id.endsWith("ffffff")) throw new Error("busy");
      return id.endsWith("aaaaaa");
    },
    now: () => NOW,
  });
  assert.deepEqual(removed, ["20261130-100000-aaaaaa"]);
  assert.deepEqual(asked, ["20261130-100000-aaaaaa", "20261130-100000-bbbbbb", "20261130-100000-ffffff"]);
  assert.ok(NOW - Date.UTC(2026, 11, 3, 11, 0, 0) < SWEEP_MIN_AGE_MS);
});

test("a run that went live after the list was read keeps its worktree", async () => {
  let calls = 0;
  const removed = await sweepLeftoverWorktrees({
    worktreeRunIds: async () => ["20261130-100000-aaaaaa"],
    liveRunIds: () => (++calls > 1 ? new Set(["20261130-100000-aaaaaa"]) : new Set<string>()),
    heldRunIds: () => new Set(),
    removeIfEmpty: async () => { throw new Error("must not be asked"); },
    now: () => NOW,
  });
  assert.deepEqual(removed, []);
});
