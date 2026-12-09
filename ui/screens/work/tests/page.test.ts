import test from "node:test";
import assert from "node:assert/strict";
import { readWorkPage, storeWorkPage } from "../page.ts";

function storage(initial: Record<string, string> = {}): Storage {
  const m = new Map(Object.entries(initial));
  return {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => { m.delete(k); },
    setItem: (k, v) => { m.set(k, v); },
  } as Storage;
}

test("Work page: Issues is the default, Gantt round-trips, unknown values fall back", () => {
  const s = storage();
  assert.equal(readWorkPage(s), "issues");
  storeWorkPage("gantt", s);
  assert.equal(readWorkPage(s), "gantt");
  storeWorkPage("issues", s);
  assert.equal(readWorkPage(s), "issues");
  s.setItem("llmide.work.page", "bogus");
  assert.equal(readWorkPage(s), "issues");
  assert.doesNotThrow(() => storeWorkPage("gantt", { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); } } as unknown as Storage));
});
