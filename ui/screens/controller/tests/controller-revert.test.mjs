import { test } from "node:test";
import assert from "node:assert/strict";
import { revertChanges } from "../engine/revert.ts";

const NOW_ISO = "2026-12-08T03:00:00.000Z";
const now = () => new Date(NOW_ISO);
const WORLD = { loops: [], loopFile: "ok", taskIds: new Set(), validCron: () => true, hostAvailable: true, routing: { tiers: { cheap: { provider: "anthropic", model: "m" } }, features: {} } };

/** A fake world: `store` maps a key id to its stored value. `failWrite` makes that key's write throw; `silent` names
 * a key whose write reports success but stores nothing. Keys with `remove` can be cleared; `plain` cannot. */
function world(initial, opts = {}) {
  const w = { store: { ...initial }, writes: [], removed: [] };
  const makeKey = (id, { removable }) => ({
    id,
    describe: id,
    example: null,
    check: () => null,
    async read(_env, _value) {
      return id in w.store ? w.store[id] : null;
    },
    async write(_env, value) {
      w.writes.push([id, value]);
      if (opts.failWrite === id) throw new Error("disk full");
      if (opts.silent === id) return;
      w.store[id] = value;
    },
    ...(removable
      ? {
          async remove(_env, _value) {
            w.removed.push(id);
            delete w.store[id];
          },
        }
      : {}),
  });
  w.keys = [makeKey("k.a", { removable: true }), makeKey("k.b", { removable: true }), makeKey("k.plain", { removable: false })];
  w.env = {};
  return w;
}

function ch(step, key, before, after) {
  return { step, key, before, after, at: "2026-12-08T01:00:00.000Z" };
}

function rec(changes) {
  return { id: "run-1", projectRoot: "/p", changes };
}

test("puts the before values back, newest change first", async () => {
  const w = world({ "k.a": 2, "k.b": 9 });
  const { record, result } = await revertChanges(rec([ch(1, "k.a", 1, 2), ch(2, "k.b", 8, 9)]), w.keys, w.env, WORLD, now);
  assert.deepEqual(w.writes, [["k.b", 8], ["k.a", 1]]);
  assert.deepEqual(result, { reverted: [2, 1], skipped: [] });
  assert.ok(record.changes.every((c) => c.revertedAt === NOW_ISO));
});

test("a value a person changed later is left alone", async () => {
  const w = world({ "k.a": 7 });
  const { result } = await revertChanges(rec([ch(1, "k.a", 1, 2)]), w.keys, w.env, WORLD, now);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(result.skipped, [{ step: 1, reason: "Changed since the run." }]);
});

test("a value that did not exist before is removed", async () => {
  const w = world({ "k.a": 2 });
  await revertChanges(rec([ch(1, "k.a", null, 2)]), w.keys, w.env, WORLD, now);
  assert.deepEqual(w.removed, ["k.a"]);
});

test("a second revert does nothing, and a key that is gone is skipped", async () => {
  const w = world({ "k.a": 2 });
  const first = await revertChanges(rec([ch(1, "k.a", 1, 2), ch(2, "k.gone", 1, 2)]), w.keys, w.env, WORLD, now);
  assert.deepEqual(first.result.skipped, [{ step: 2, reason: "This key can no longer be set." }]);
  const again = await revertChanges(first.record, w.keys, w.env, WORLD, now);
  assert.deepEqual(again.result.reverted, []);
  assert.deepEqual(again.result.skipped, [
    { step: 2, reason: "This key can no longer be set." },
    { step: 1, reason: "Already reverted." },
  ]);
  assert.equal(w.writes.length, 1);
});

test("one failed write does not stop the others", async () => {
  const w = world({ "k.a": 2, "k.b": 9 }, { failWrite: "k.b" });
  const { result } = await revertChanges(rec([ch(1, "k.a", 1, 2), ch(2, "k.b", 8, 9)]), w.keys, w.env, WORLD, now);
  assert.deepEqual(result.reverted, [1]);
  assert.deepEqual(result.skipped, [{ step: 2, reason: "disk full" }]);
});

test("a write that does not land is reported as not put back", async () => {
  const w = world({ "k.a": 2 }, { silent: "k.a" });
  const { record, result } = await revertChanges(rec([ch(1, "k.a", 1, 2)]), w.keys, w.env, WORLD, now);
  assert.deepEqual(result, { reverted: [], skipped: [{ step: 1, reason: "The old value could not be put back." }] });
  assert.equal(record.changes[0].revertedAt, undefined);
});

test("a null before on a key without remove is skipped with the cannot-clear reason", async () => {
  const w = world({ "k.plain": "x" });
  const { result } = await revertChanges(rec([ch(1, "k.plain", null, "x")]), w.keys, w.env, WORLD, now);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(result.skipped, [
    { step: 1, reason: "The recorded value is not allowed: nothing was stored before, and this key cannot be cleared." },
  ]);
});

test("the input record is not mutated", async () => {
  const w = world({ "k.a": 2 });
  const input = rec([ch(1, "k.a", 1, 2)]);
  const before = JSON.stringify(input);
  const { record } = await revertChanges(input, w.keys, w.env, WORLD, now);
  assert.equal(JSON.stringify(input), before);
  assert.notEqual(record, input);
  assert.equal(input.changes[0].revertedAt, undefined);
  assert.equal(record.changes[0].revertedAt, NOW_ISO);
});

test("a recorded before that names a field after does not is refused, and nothing is written", async () => {
  const w = world({ "k.a": { theme: "dark" } });
  const input = rec([ch(1, "k.a", { theme: "dark", hostApiShell: true }, { theme: "dark" })]);
  const { result } = await revertChanges(input, w.keys, w.env, WORLD, now);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(result.reverted, []);
  assert.ok(result.skipped[0].reason.startsWith("The recorded value is not allowed:"), result.skipped[0].reason);
});

test("a recorded before that the key's check refuses is not written", async () => {
  const w = world({ "k.a": { theme: "dark" } });
  w.keys[0].check = (value) => (value.theme === "light" ? "theme light is refused." : null);
  const { result } = await revertChanges(rec([ch(1, "k.a", { theme: "light" }, { theme: "dark" })]), w.keys, w.env, WORLD, now);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(result.skipped, [{ step: 1, reason: "The recorded value is not allowed: theme light is refused." }]);
});

test("a clean change with object values still reverts", async () => {
  const w = world({ "k.a": { theme: "dark" } });
  const { result } = await revertChanges(rec([ch(1, "k.a", { theme: "light" }, { theme: "dark" })]), w.keys, w.env, WORLD, now);
  assert.deepEqual(w.writes, [["k.a", { theme: "light" }]]);
  assert.deepEqual(result.reverted, [1]);
});

test("a change whose stored value already equals before is reported as reverted, with no write", async () => {
  const w = world({ "k.a": 1 });
  const { record, result } = await revertChanges(rec([ch(1, "k.a", 1, 2)]), w.keys, w.env, WORLD, now);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(result, { reverted: [1], skipped: [] });
  assert.equal(record.changes[0].revertedAt, NOW_ISO);
});
