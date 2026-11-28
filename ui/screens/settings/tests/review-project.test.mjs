import test from "node:test";
import assert from "node:assert/strict";
import { fileManagerLabel, folderNote, MEMORY_TEXT } from "../project-model.ts";
import { REMOTE_GROUP_HIDDEN } from "../groups.ts";
import { TOOL_PERMISSIONS_TEXT } from "../app-model.ts";

test("file manager label follows the platform", () => {
  assert.equal(fileManagerLabel("MacIntel"), "Show in Finder");
  assert.equal(fileManagerLabel("Win32"), "Show in File Explorer");
  assert.equal(fileManagerLabel("Linux x86_64"), "Show in file manager");
  assert.equal(fileManagerLabel(""), "Show in file manager");
});

test("trust group stays visible in remote mode; folder notes are plain words", () => {
  assert.equal(REMOTE_GROUP_HIDDEN.includes("trust"), false);
  assert.match(folderNote("system") ?? "", /Managed by the app/);
  assert.equal(MEMORY_TEXT.graph, "Code graph");
  assert.equal(TOOL_PERMISSIONS_TEXT.legacyTitle, "Older approvals");
});
