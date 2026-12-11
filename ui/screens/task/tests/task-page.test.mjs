import { test } from "node:test";
import assert from "node:assert/strict";
import { readTaskPage, storeTaskPage } from "../page.ts";

test("task page defaults to Auto Tasks and remembers Controller", () => {
  const map = new Map();
  const storage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
  assert.equal(readTaskPage(storage), "autotasks");
  storeTaskPage("controller", storage);
  assert.equal(readTaskPage(storage), "controller");
  storeTaskPage("autotasks", storage);
  assert.equal(readTaskPage(storage), "autotasks");
});

test("storing a page tells a Task section that is already mounted", () => {
  const seen = [];
  const prev = globalThis.dispatchEvent;
  globalThis.dispatchEvent = (e) => { seen.push([e.type, e.detail]); return true; };
  try {
    storeTaskPage("autotasks", { setItem() {} });
  } finally {
    globalThis.dispatchEvent = prev;
  }
  assert.deepEqual(seen, [["llmide:task-page", "autotasks"]]);
});
