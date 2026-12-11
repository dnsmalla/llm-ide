import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

// Rendering Task bundles its lazy pages, which the shell test helper does not stub, so the rule is checked on source text.
test("a controller run makes the Auto Tasks panel view-only and leaves the Controller panel usable", () => {
  const src = readFileSync(resolve(fileURLToPath(import.meta.url), "../../index.tsx"), "utf8");
  assert.match(src, /useSyncExternalStore\(subscribeControllerBusy, controllerBusy/);
  assert.match(src, /inert=\{!shown \|\| \(locked && id === "autotasks"\)\}/);
});
