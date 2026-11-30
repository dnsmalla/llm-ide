// The "choose a server folder" request: one open request at a time, answered by the mounted picker.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { load } from "../../shell/tests/helpers.mjs";

let c;
before(async () => {
  c = await load("../remote-folder/chooser.ts");
});

test("a request resolves with the folder the mounted picker answers, and clears itself", async () => {
  const pending = c.chooseServerFolder({ title: "Choose the notes folder" });
  const req = c.currentServerFolderChooser();
  assert.equal(req.title, "Choose the notes folder");
  req.resolve("/home/dev/notes");
  assert.equal(await pending, "/home/dev/notes");
  assert.equal(c.currentServerFolderChooser(), null);
});

test("cancelling resolves null", async () => {
  const pending = c.chooseServerFolder({ title: "t" });
  c.currentServerFolderChooser().resolve(null);
  assert.equal(await pending, null);
});

test("a newer request replaces the open one, which resolves null", async () => {
  const first = c.chooseServerFolder({ title: "first" });
  const second = c.chooseServerFolder({ title: "second" });
  assert.equal(await first, null);
  assert.equal(c.currentServerFolderChooser().title, "second");
  c.currentServerFolderChooser().resolve("/x");
  assert.equal(await second, "/x");
});

test("subscribers hear each request and its end", async () => {
  const seen = [];
  const off = c.subscribeServerFolderChooser((req) => seen.push(req === null ? null : req.title));
  const pending = c.chooseServerFolder({ title: "t" });
  c.currentServerFolderChooser().resolve("/y");
  await pending;
  off();
  assert.deepEqual(seen, ["t", null]);
});
