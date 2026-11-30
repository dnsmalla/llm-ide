// ssh mode: the notes folder chosen on the server can be changed and cleared. The project's own llm-doc is not "cleared".
import { test } from "node:test";
import assert from "node:assert/strict";
import { changeFolderFor, clearFolderFor } from "../local-actions.ts";
import { loadEntry, react, server } from "./helpers.mjs";

const L = await loadEntry();
const h = react().createElement;
const html = (el) => server().renderToStaticMarkup(el);

const chosen = { name: "notes", root: "/srv/notes" };
const projectDefault = { name: "llm-doc", root: "/home/me/proj/llm-doc", project: true };

test("Clear folder: offered in ssh mode only for a folder chosen on the server", () => {
  const clear = () => undefined;
  assert.equal(clearFolderFor(true, chosen, clear), clear);
  assert.equal(clearFolderFor(true, projectDefault, clear), null, "the project's llm-doc is not a chosen folder");
  assert.equal(clearFolderFor(true, null, clear), null, "nothing is set");
  assert.equal(clearFolderFor(false, chosen, clear), null, "local mode clears through its own chooser");
});

test("LibraryNav draws Clear folder only when it is given a handler", async () => {
  const host = new L.FakeHost();
  host.root = chosen;
  const store = new L.LibraryStore({ host, now: () => Date.parse("2026-10-31T00:00:00Z") });
  await store.init();
  await L.settle(store);
  const base = { state: store.getSnapshot(), extensionId: null, extensions: [], onSection() {}, onExtension() {}, onRefresh() {}, onChangeFolder: null, rebuild: null, onRebuild: null, onCancelRebuild() {} };
  assert.match(html(h(L.LibraryNav, { ...base, onClearFolder: () => undefined })), />Clear folder</);
  assert.doesNotMatch(html(h(L.LibraryNav, base)), />Clear folder</);
});

test("Change notes folder: hidden while a project is open, in ssh mode as on this computer; offered otherwise", () => {
  const choose = () => undefined;
  assert.equal(changeFolderFor(true, choose), null, "project open: its llm-doc is the notes folder");
  assert.equal(changeFolderFor(false, choose), choose, "no project: the chosen folder can be changed");
  assert.equal(changeFolderFor(false, null), null, "no chooser, nothing to offer");
});
