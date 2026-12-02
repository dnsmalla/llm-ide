// Deleted-run tombstones, shared by the board and the Loop page: storage round trip, the overall cap, the per-loop filter,
// and that the Loop page's Discard refuses an older run once its newer run is only a tombstone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { branchDiscardRefusal } from "../loop-branch.ts";
import { TOMBSTONE_KEY, TOMBSTONE_MAX, addRunTombstone, loadRunTombstones, saveRunTombstones, tombstonesOfLoop, withTombstones } from "../run-tombstones.ts";

const memStorage = () => {
  const data = new Map();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
};
const run = (id, loopId = "L", startedAt = "2026-11-27T10:00:00Z") => ({ id, loopId, startedAt });

test("tombstones round-trip through one storage key, newest last", () => {
  const storage = memStorage();
  saveRunTombstones([run("a"), run("b", "M")], storage);
  assert.deepEqual([...storage.data.keys()], [TOMBSTONE_KEY]);
  assert.deepEqual(loadRunTombstones(storage).map((t) => t.id), ["a", "b"]);
});

test("the list is capped overall at the newest 200, whichever loop they belong to", () => {
  let list = [];
  for (let i = 0; i < TOMBSTONE_MAX + 5; i++) list = addRunTombstone(list, run(`r${i}`, i % 2 ? "L" : "M"));
  assert.equal(list.length, TOMBSTONE_MAX);
  assert.equal(list[0].id, "r5");
  assert.equal(list.at(-1).id, `r${TOMBSTONE_MAX + 4}`);
  const storage = memStorage();
  saveRunTombstones([...list, run("extra")], storage);
  assert.equal(loadRunTombstones(storage).length, TOMBSTONE_MAX);
});

test("a run is added once", () => {
  const once = addRunTombstone([], run("a"));
  assert.equal(addRunTombstone(once, run("a")).length, 1);
});

test("tombstonesOfLoop keeps only one loop's entries", () => {
  const all = [run("a", "L"), run("b", "M"), run("c", "L")];
  assert.deepEqual(tombstonesOfLoop(all, "L").map((t) => t.id), ["a", "c"]);
  assert.deepEqual(tombstonesOfLoop(all, "Z"), []);
});

test("bad, missing or unreadable storage gives an empty list and never throws", () => {
  const storage = memStorage();
  storage.data.set(TOMBSTONE_KEY, "{not json");
  assert.deepEqual(loadRunTombstones(storage), []);
  storage.data.set(TOMBSTONE_KEY, JSON.stringify([run("a"), { id: 3 }, null]));
  assert.deepEqual(loadRunTombstones(storage).map((t) => t.id), ["a"]);
  assert.deepEqual(loadRunTombstones(null), []);
  assert.doesNotThrow(() => saveRunTombstones([run("a")], { setItem: () => { throw new Error("quota"); } }));
});

test("the Loop page refuses Discard of an older run while its newer run is only a tombstone, and allows it otherwise", () => {
  const info = { runId: "slug-1", branch: "loop/slug" };
  const older = run("old", "L", "2026-11-27T10:00:00Z");
  const newerDeleted = run("new", "L", "2026-11-27T11:00:00Z");
  assert.equal(branchDiscardRefusal(info, [older], older, null), null, "the older run is the newest in the journal");
  const withDeleted = withTombstones([older], tombstonesOfLoop([newerDeleted], "L"));
  assert.match(branchDiscardRefusal(info, withDeleted, older, null) ?? "", /one branch for all its runs/);
  // Another loop's tombstone does not count for this loop.
  const otherLoop = withTombstones([older], tombstonesOfLoop([run("x", "M", "2026-11-27T12:00:00Z")], "L"));
  assert.equal(branchDiscardRefusal(info, otherLoop, older, null), null);
});

test("the Loop page's Discard check reads this loop's tombstones at click time", () => {
  const src = readFileSync(new URL("../NativeLoopScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /withTombstones\(runs, tombstonesOfLoop\(loadRunTombstones\(deletedRunsStorage\(\)\), entry\.loopId\)\)/);
  assert.match(src, /branchDiscardRefusal\(info, newestRuns, entry,/);
});
