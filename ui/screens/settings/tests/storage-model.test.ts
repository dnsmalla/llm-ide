import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeStorageDisk, offersClear, confirmText } from "../storage-model.ts";

const item = (o: Record<string, unknown>) => ({ id: "a", label: "A", location: "~/a", bytes: 10, kind: "cache", clearable: true, note: "Rebuilt.", ...o });

test("decodes the report and recomputes the total", () => {
  const r = decodeStorageDisk({ totalBytes: 999, items: [item({}), item({ id: "b", bytes: 5, kind: "data", clearable: false })] });
  assert.equal(r?.totalBytes, 15);
  assert.deepEqual(r?.items.map(offersClear), [true, false]);
});

test("rejects wrong shapes", () => {
  assert.equal(decodeStorageDisk(null), null);
  assert.equal(decodeStorageDisk({ items: [item({ kind: "other" })] }), null);
  assert.equal(decodeStorageDisk({ items: [item({ bytes: -1 })] }), null);
});

test("confirm text names the note, size and place", () => {
  assert.equal(confirmText(item({}) as never, (n) => `${n} B`), "Rebuilt. This deletes 10 B from ~/a.");
});

test("developer build output decodes as its own kind and can be cleared", async () => {
  const { decodeStorageDisk, KIND_LABEL, offersClear } = await import("../storage-model.ts");
  const r = decodeStorageDisk({ items: [{ id: "rust-debug-build", label: "Rust build output (debug)", location: "~/llm-ide/desktop/src-tauri/target/debug", bytes: 13e9, kind: "build", clearable: true, note: "Compiled Rust." }] });
  assert.ok(r);
  assert.equal(KIND_LABEL[r.items[0].kind], "Build output");
  assert.equal(offersClear(r.items[0]), true);
  assert.equal(r.totalBytes, 13e9);
});
