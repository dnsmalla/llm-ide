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
