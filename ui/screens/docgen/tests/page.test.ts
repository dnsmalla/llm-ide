import test from "node:test";
import assert from "node:assert/strict";
import { readDocGenPage, storeDocGenPage } from "../page.ts";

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

test("Doc Gen page: Doc Gen is the default, Visual round-trips, unknown values fall back", () => {
  const s = storage();
  assert.equal(readDocGenPage(s), "doc");
  storeDocGenPage("visual", s);
  assert.equal(readDocGenPage(s), "visual");
  storeDocGenPage("doc", s);
  assert.equal(readDocGenPage(s), "doc");
  s.setItem("llmide.docgen.page", "bogus");
  assert.equal(readDocGenPage(s), "doc");
  assert.doesNotThrow(() => storeDocGenPage("visual", { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); } } as unknown as Storage));
});
