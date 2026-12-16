// The Installed overview: one card per kind, with its counts, problems and updates from the same caches the lists use.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { LegacyState } from "../legacy.ts";
import { catalogSource, legacySource, overviewCards, VIEW_INFO, type OverviewSource } from "../presentation.ts";

const row = (enabled: boolean, id = "x") => ({ id, name: id, enabled });
const src = (over: Partial<OverviewSource> = {}): OverviewSource => ({ loaded: true, rows: [row(true, "a"), row(false, "b"), row(true, "c")], problems: 0, updates: 0, ...over });

test("overview cards follow VIEW_INFO order and only the views that have a source", () => {
  const cards = overviewCards({ "llm-sources": src(), catalog: src(), plugins: src() });
  assert.deepEqual(cards.map((c) => c.id), ["catalog", "plugins", "llm-sources"]);
  assert.equal(VIEW_INFO.length, 4);
});

test("each card counts installed and switched-on rows", () => {
  const [c] = overviewCards({ catalog: src() });
  assert.equal(c!.title, "Catalog");
  assert.equal(c!.installed, 3);
  assert.equal(c!.on, 2);
  assert.match(c!.blurb, /installed from the catalog/);
});

test("a list not read yet is marked not loaded and shows no counts, problems or updates", () => {
  const [c] = overviewCards({ plugins: src({ loaded: false, problems: 2, updates: 1 }) });
  assert.equal(c!.loaded, false);
  assert.deepEqual([c!.installed, c!.on, c!.problems, c!.updates], [0, 0, 0, 0]);
});

test("problems and updates are carried through for a loaded card", () => {
  const [c] = overviewCards({ "mcp-plugins": src({ problems: 1, updates: 2 }) });
  assert.equal(c!.problems, 1);
  assert.equal(c!.updates, 2);
});

test("catalog source: problems from the health cache, updates from items with a newer commit", () => {
  const pin = "a".repeat(40);
  const items = [
    { enabled: true, pinnedCommit: pin, update: { latest: "b".repeat(40), checkedAt: "t" } },
    { enabled: false, pinnedCommit: pin, update: { latest: pin, checkedAt: "t" } },
  ];
  const s = catalogSource({ loaded: true, items: items as never, health: { "catalog:a": { status: "problem" }, "catalog:b": { status: "ok" } } as never });
  assert.deepEqual([s.problems, s.updates, s.rows.length], [1, 1, 2]);
});

test("legacy source: updates per kind come from that kind's update cache", () => {
  const base = { loaded: true, health: {}, rows: [{ id: "p1", name: "pa", enabled: true }, { id: "p2", name: "pb", enabled: false }] };
  const plugins = legacySource("plugins", { ...base, pluginUpdates: { pa: { name: "pa" } }, mcpVersions: {}, sourceUpdates: {} } as unknown as LegacyState);
  assert.equal(plugins.updates, 1);
  const mcp = legacySource("mcp-plugins", { ...base, pluginUpdates: {}, mcpVersions: { p1: { id: "p1", status: "update-available" }, p2: { id: "p2", status: "up-to-date" } }, sourceUpdates: {} } as unknown as LegacyState);
  assert.equal(mcp.updates, 1);
  const kits = legacySource("llm-sources", { ...base, pluginUpdates: {}, mcpVersions: {}, sourceUpdates: { p2: { id: "p2", status: "update-available" } } } as unknown as LegacyState);
  assert.equal(kits.updates, 1);
  assert.equal(kits.problems, 0);
});
