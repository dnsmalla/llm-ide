import { test } from "node:test";
import assert from "node:assert/strict";
import { loopIdFromAnchor } from "../native/loop-anchor.ts";

test("loop anchors name one bounded loop id and ignore every other request", () => {
  assert.equal(loopIdFromAnchor("loop:daily"), "daily");
  assert.equal(loopIdFromAnchor("loop:a:b"), "a:b");
  assert.equal(loopIdFromAnchor("item:issue:42"), null);
  assert.equal(loopIdFromAnchor("loop:"), null);
  assert.equal(loopIdFromAnchor("loop:" + "x".repeat(201)), null);
  assert.equal(loopIdFromAnchor(undefined), null);
});
