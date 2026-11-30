// Settings → Paths says WHY the notes folder cannot be read, with the same wording the Library uses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { notesFolderFailure } from "../project-model.ts";
import { SERVER_OUTDATED_TEXT } from "../../../../ui/kit/src/server-outdated.ts";

const REBUILD_HINT = "Press Rebuild missing folders to create it.";

test("no_llm_doc gives the Library reason and points at the Rebuild button", () => {
  const text = notesFolderFailure("no_llm_doc: the project has no llm-doc folder", true);
  assert.ok(text.includes("no llm-doc folder"), text);
  assert.ok(text.endsWith(REBUILD_HINT), text);
  assert.ok(!text.includes(":"), "no raw code text");
});

test("no_root inside a project points at the Rebuild button; outside a project it does not", () => {
  assert.ok(notesFolderFailure("no_root: no notes folder is chosen", true).endsWith(REBUILD_HINT));
  assert.ok(!notesFolderFailure("no_root: no notes folder is chosen", false).includes(REBUILD_HINT));
});

test("server_outdated shows the shared outdated-server sentence", () => {
  assert.equal(notesFolderFailure("server_outdated: The server part is a different version.", true), SERVER_OUTDATED_TEXT);
});

test("an unknown error shows its readable detail with paths redacted", () => {
  const text = notesFolderFailure("weird: the disk said no at /Users/x/notes", true);
  assert.ok(text.includes("the disk said no"), text);
  assert.ok(!text.includes("/Users/"), text);
  assert.ok(!text.includes(REBUILD_HINT));
});

test("a thrown Error with no code keeps its message", () => {
  assert.ok(notesFolderFailure(new Error("The link to the server dropped."), false).includes("The link to the server dropped."));
});
