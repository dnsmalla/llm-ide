import test from "node:test";
import assert from "node:assert/strict";
import { NO_SELECTION, prune, selectAll, toggleRow } from "../bulk-select.ts";

const order = ["a", "b", "c", "d", "e"];
test("click toggles one row and sets the anchor", () => {
  const s1 = toggleRow(NO_SELECTION, "b", false, order);
  assert.deepEqual([...s1.selected], ["b"]);
  assert.equal(s1.anchor, "b");
  assert.deepEqual([...toggleRow(s1, "b", false, order).selected], []);
});
test("shift-click selects the range from the anchor, either direction", () => {
  const s1 = toggleRow(NO_SELECTION, "b", false, order);
  assert.deepEqual([...toggleRow(s1, "d", true, order).selected].sort(), ["b", "c", "d"]);
  const s2 = toggleRow(toggleRow(NO_SELECTION, "d", false, order), "a", true, order);
  assert.deepEqual([...s2.selected].sort(), ["a", "b", "c", "d"]);
});
test("shift-click with no anchor behaves as a plain click", () => {
  assert.deepEqual([...toggleRow(NO_SELECTION, "c", true, order).selected], ["c"]);
});
test("select all and prune", () => {
  const all = selectAll(order);
  assert.equal(all.selected.size, 5);
  assert.deepEqual([...prune(all, ["a", "b"]).selected].sort(), ["a", "b"]);
  assert.equal(prune(all, order), all);
});
