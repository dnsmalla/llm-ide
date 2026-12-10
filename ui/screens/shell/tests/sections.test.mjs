import { test } from "node:test";
import assert from "node:assert/strict";
import { visibleSectionsFor, isSelectableFor, REMOTE_SECTIONS, LOCAL_ONLY_NOTICE, localOnlyNotice } from "../sections.ts";

test("remote mode lists only the screens that work over a hub", () => {
  assert.deepEqual(visibleSectionsFor("remote").map((s) => s.id), ["welcome", "work", "library", "chat", "settings"]);
  assert.equal(isSelectableFor("explorer", "remote"), false);
  assert.equal(isSelectableFor("chat", "remote"), true);
  assert.equal(isSelectableFor("explorer", "local"), true);
  assert.match(LOCAL_ONLY_NOTICE, /local computer/);
  assert.deepEqual(REMOTE_SECTIONS, ["welcome", "work", "library", "chat", "settings"]);
});

import { navReducer, initialNav, sectionForShortcut, selectableSections } from "../sections.ts";

const key = (n) => ({ key: String(n), ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });

test("connected to a hub, a local-only section cannot be selected", () => {
  const remote = { ...initialNav("chat"), mode: "remote" };
  assert.equal(navReducer(remote, { type: "select", id: "explorer" }), remote, "reducer refuses Explorer");
  assert.equal(navReducer(remote, { type: "select", id: "library" }).active, "library", "a hub section still works");
  assert.equal(navReducer(initialNav("chat"), { type: "select", id: "explorer" }).active, "explorer", "local mode is unchanged");
  const stepped = navReducer(remote, { type: "step", delta: 1 });
  assert.ok(isSelectableFor(stepped.active, "remote"), "stepping skips local-only sections");
  assert.ok(selectableSections("remote").every((s) => isSelectableFor(s.id, "remote")));
});

test("a local-only section restored before the hub connected falls back when the mode turns remote", () => {
  const next = navReducer(initialNav("explorer"), { type: "mode", mode: "remote" });
  assert.equal(next.mode, "remote");
  assert.equal(next.active, "welcome");
  const same = initialNav("chat");
  assert.equal(navReducer(same, { type: "mode", mode: "local" }), same);
});

test("the Cmd+N shortcut only resolves to sections the mode can show", () => {
  const local = selectableSections("local").filter((s) => s.shortcut != null && !isSelectableFor(s.id, "remote"));
  assert.ok(local.length > 0);
  for (const s of local) {
    assert.equal(sectionForShortcut(key(s.shortcut), "local"), s.id);
    assert.equal(sectionForShortcut(key(s.shortcut), "remote"), null);
  }
});

test("sections: ssh mode lists the hub screens plus the Explorer, Loop, Factory, Auto Tasks, Graph, Doc Gen and Live (agent meeting only), which run on the server", () => {
  assert.deepEqual(visibleSectionsFor("ssh").map((s) => s.id), ["welcome", "explorer", "graph", "task", "conflicts", "work", "loop", "docgen", "library", "live", "chat", "settings"]);
  assert.equal(isSelectableFor("live", "ssh"), true, "Live is listed for its Agent tab; capture stays local-only");
  assert.equal(isSelectableFor("docgen", "ssh"), true);
  assert.equal(isSelectableFor("visual", "ssh"), false, "Visual is a page of Doc Gen now");
  assert.equal(initialNav("visual").active, "docgen", "old Visual links open Doc Gen");
  assert.equal(initialNav("issues").active, "work", "old Issues links open Work");
  assert.equal(initialNav("gantt").active, "work", "old Gantt links open Work");
  assert.equal(isSelectableFor("graph", "ssh"), true);
  assert.equal(isSelectableFor("chat", "ssh"), true);
  assert.equal(isSelectableFor("explorer", "ssh"), true);
  // A hub has no server folder to browse: its list is unchanged.
  assert.equal(isSelectableFor("explorer", "remote"), false);
  assert.deepEqual(visibleSectionsFor("remote").map((s) => s.id), ["welcome", "work", "library", "chat", "settings"]);
});

test("old Auto Tasks and Controller links open their Task pages", () => {
  assert.equal(initialNav("autotasks").active, "task");
  assert.equal(initialNav("controller").active, "task");
});

test("ssh lists loop, Factory, Auto Tasks and graph; a hub has no server folder to scan for graph", () => {
  assert.equal(isSelectableFor("loop", "ssh"), true);
  assert.equal(isSelectableFor("conflicts", "ssh"), true, "Factory runs on the server through the Loop backend");
  assert.equal(isSelectableFor("task", "ssh"), true, "Task runs Auto Tasks and Controller on the server core");
  assert.equal(isSelectableFor("autotasks", "ssh"), false, "Auto Tasks is a page of Task now");
  assert.equal(isSelectableFor("graph", "ssh"), true, "Graph is generated on the server by the helper");
  assert.equal(isSelectableFor("graph", "remote"), false, "a hub has no server folder to scan");
});

test("the local-only notice names a hub in hub mode and an SSH server in ssh mode", () => {
  assert.equal(localOnlyNotice("remote"), "This screen reads files or runs processes on the local computer. It is unavailable when the app is connected to a hub.");
  assert.equal(localOnlyNotice("remote"), LOCAL_ONLY_NOTICE);
  assert.equal(localOnlyNotice("ssh"), "This screen reads files or runs processes on the local computer. It is unavailable when the app is connected to an SSH server.");
});

test("a stored id of the removed Remote screen falls back to Home", async () => {
  const { initialNav, isSelectable, DEFAULT_SECTION } = await import("../sections.ts");
  assert.equal(isSelectable("remote"), false);
  assert.equal(initialNav("remote").active, DEFAULT_SECTION);
});

test("mount adds a section to visited without activating it", () => {
  const start = initialNav("chat");
  const next = navReducer(start, { type: "mount", id: "loop" });
  assert.equal(next.active, "chat");
  assert.deepEqual(next.visited, ["chat", "loop"]);
  assert.equal(navReducer(next, { type: "mount", id: "loop" }), next, "already visited is a no-op");
  const remote = { ...initialNav("chat"), mode: "remote" };
  assert.equal(navReducer(remote, { type: "mount", id: "explorer" }), remote, "not selectable in this mode");
});
