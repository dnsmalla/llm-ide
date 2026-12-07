import { test } from "node:test";
import assert from "node:assert/strict";
import { scrollToReveal, windowRange } from "../../../kit/src/windowing.ts";
import { sectionRanges } from "../windowing.ts";

test("windowRange renders only the viewport plus overscan, with exact padding", () => {
  const w = windowRange({ total: 50_000, rowHeight: 40, scrollTop: 400_000, viewportHeight: 800, overscan: 8 });
  assert.equal(w.start, 10_000 - 8);
  assert.equal(w.end, 10_000 + 20 + 8);
  assert.ok(w.end - w.start <= 40, "a 50k list renders ~36 rows");
  assert.equal(w.padTop + (w.end - w.start) * 40 + w.padBottom, w.totalHeight);
});

test("windowRange edges: empty, top, bottom, bad numbers", () => {
  assert.deepEqual(windowRange({ total: 0, rowHeight: 40, scrollTop: 0, viewportHeight: 800 }), { start: 0, end: 0, padTop: 0, padBottom: 0, totalHeight: 0 });
  const top = windowRange({ total: 100, rowHeight: 10, scrollTop: -50, viewportHeight: 100, overscan: 2 });
  assert.equal(top.start, 0);
  const bottom = windowRange({ total: 100, rowHeight: 10, scrollTop: 99_999, viewportHeight: 100, overscan: 2 });
  assert.equal(bottom.end, 100);
  assert.ok(bottom.start <= bottom.end);
  const nan = windowRange({ total: 10, rowHeight: 0, scrollTop: NaN, viewportHeight: NaN });
  assert.ok(nan.start >= 0 && nan.end <= 10);
});

test("sections are split into consecutive ranges", () => {
  assert.deepEqual(sectionRanges(5, 2), [{ start: 0, end: 2 }, { start: 2, end: 4 }, { start: 4, end: 5 }]);
  assert.deepEqual(sectionRanges(0, 10), []);
});

test("scrollToReveal returns the nearest scroll offset, or null when the row is already visible", () => {
  assert.equal(scrollToReveal(0, 24, 100, 480), 0);
  assert.equal(scrollToReveal(50, 22, 0, 400), 50 * 22 + 22 - 400);
  assert.equal(scrollToReveal(2, 22, 0, 400), null);
  assert.equal(scrollToReveal(-1, 22, 0, 400), null);
});
