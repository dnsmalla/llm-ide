// Doc Gen's SSH output folder is chosen in the server folder picker, not typed: the typed path field is gone.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadEntry, react, server } from "./helpers.mjs";

let E, h, html, currentServerFolderChooser;
before(async () => {
  E = await loadEntry();
  // The same bundle as the screen, so the request the screen opens is the one this test answers.
  ({ currentServerFolderChooser } = E);
  h = react().createElement;
  html = (el) => server().renderToStaticMarkup(el);
});

test("the Doc Gen server folder control is one button, with no typed path field", () => {
  const markup = html(h(E.ServerFolderPick, { onChoose: async () => undefined }));
  assert.match(markup, />Choose server folder…</);
  assert.doesNotMatch(markup, /<input/);
  assert.doesNotMatch(markup, /Full path on the server/);
});

test("a chosen server folder is stored through the given setter", async () => {
  const stored = [];
  const picked = E.pickServerOutputFolder(async (path) => { stored.push(path); });
  const request = currentServerFolderChooser();
  assert.ok(request, "the picker is asked for a folder");
  assert.match(request.title, /output folder/);
  request.resolve("/srv/reports");
  await picked;
  assert.deepEqual(stored, ["/srv/reports"]);
});

test("cancelling the picker stores nothing", async () => {
  const stored = [];
  const picked = E.pickServerOutputFolder(async (path) => { stored.push(path); });
  currentServerFolderChooser().resolve(null);
  await picked;
  assert.deepEqual(stored, []);
});
