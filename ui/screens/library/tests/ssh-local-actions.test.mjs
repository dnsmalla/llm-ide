// SSH server mode: the Library's "Reveal in Finder" actions are not offered (the reveal command is refused there).
import { test } from "node:test";
import assert from "node:assert/strict";
import { projectLocationReveal } from "../local-actions.ts";
import { fileManagerActionFor } from "../../shell/server-path.ts";
import { loadEntry, react, server } from "./helpers.mjs";

const L = await loadEntry();
const h = react().createElement;
const html = (el) => server().renderToStaticMarkup(el);

test("Library reveal: offered outside ssh mode and sends the project-relative path", async () => {
  const sent = [];
  const action = fileManagerActionFor(false, "/Users/me/proj", async (rel) => { sent.push(rel); });
  assert.equal(action?.label, "Reveal in Finder");
  await action.run("llm-doc/notes/a.md");
  assert.deepEqual(sent, ["llm-doc/notes/a.md"]);
});

test("Library reveal: ssh mode copies the absolute server path instead of revealing", async () => {
  const copied = [];
  const action = fileManagerActionFor(true, "/home/me/proj", async () => { throw new Error("must not reveal"); }, (text) => copied.push(text));
  assert.equal(action?.label, "Copy server path");
  await action.run("llm-doc/notes/a.md");
  assert.deepEqual(copied, ["/home/me/proj/llm-doc/notes/a.md"]);
});

test("Library reveal: ssh mode without an open root offers nothing", () => {
  assert.equal(fileManagerActionFor(true, null, async () => undefined), undefined);
});

// The note menu is rendered through the component that draws it, so the check is on the markup a user sees.
const menu = (over = {}) => html(h(L.NoteMenuItems, { rel: "a.md", hidden: false, onOpen() {}, onUnhide() {}, onRemove() {}, onClose() {}, ...over }));

test("note menu: Reveal in Finder is drawn in local mode; ssh mode draws Copy server path", async () => {
  const local = fileManagerActionFor(false, "/proj", async () => undefined);
  const localMenu = menu({ onRevealPath: local.run, revealLabel: local.label });
  assert.match(localMenu, /role="menuitem"[^>]*>Reveal in Finder</);
  const sshAction = fileManagerActionFor(true, "/proj", async () => undefined);
  const ssh = menu({ onRevealPath: sshAction.run, revealLabel: sshAction.label });
  assert.doesNotMatch(ssh, /Reveal in Finder/);
  assert.match(ssh, /role="menuitem"[^>]*>Copy server path</);
  // The other items stay.
  for (const label of ["Open", "Copy relative path", "Remove from List"]) assert.match(ssh, new RegExp(`>${label}<`));
});

test("note menu: a hidden note offers Unhide, and the reveal item follows the same rule", () => {
  const hidden = menu({ hidden: true });
  assert.match(hidden, />Unhide</);
  assert.doesNotMatch(hidden, /Reveal in Finder/, "no handler, no item");
});

test("extension reveal: a location inside the project reveals outside ssh mode; ssh mode copies its server path", () => {
  const root = () => "/Users/me/proj";
  const sent = [];
  const copied = [];
  const local = projectLocationReveal(false, root, (rel) => sent.push(rel), (text) => copied.push(text));
  assert.equal(local.canReveal("/Users/me/proj/src/a.md"), true);
  assert.equal(local.label, undefined, "local mode keeps the Reveal label");
  local.reveal("/Users/me/proj/src/a.md");
  assert.deepEqual(sent, ["src/a.md"]);
  assert.equal(local.canReveal("/etc/passwd"), false);

  const ssh = projectLocationReveal(true, root, (rel) => sent.push(rel), (text) => copied.push(text));
  assert.equal(ssh.label, "Copy server path");
  assert.equal(ssh.canReveal("/Users/me/proj/src/a.md"), true);
  ssh.reveal("/Users/me/proj/src/a.md");
  assert.deepEqual(sent, ["src/a.md"], "ssh mode revealed nothing");
  assert.deepEqual(copied, ["/Users/me/proj/src/a.md"]);
});

// SSH server mode: "Choose folder…" and "Export" act on this computer, so the Library does not offer them.
import { exportFileFor, chooseServerNotesFolder } from "../local-actions.ts";
import { currentServerFolderChooser } from "../../remote-folder/chooser.ts";

test("Library folder choice over ssh: the picker answers a server folder, which is stored; a cancel stores nothing", async () => {
  const stored = [];
  const store = { setServerRoot: async (path) => { stored.push(path); } };
  const chosen = chooseServerNotesFolder(store);
  assert.match(currentServerFolderChooser().title, /notes folder/);
  currentServerFolderChooser().resolve("/srv/notes");
  await chosen;
  assert.deepEqual(stored, ["/srv/notes"]);
  const cancelled = chooseServerNotesFolder(store);
  currentServerFolderChooser().resolve(null);
  await cancelled;
  assert.deepEqual(stored, ["/srv/notes"]);
});

test("Library export: offered outside ssh mode; ssh mode offers none", () => {
  const exportNote = async () => "/x.md";
  assert.equal(exportFileFor(false, exportNote), exportNote);
  assert.equal(exportFileFor(true, exportNote), undefined);
});

test("no-folder card: the Choose folder button is drawn only when a choice is offered", () => {
  const withChoice = html(h(L.NoFolder, { onChoose() {}, error: null, hostAvailable: true }));
  assert.match(withChoice, />Choose folder…</);
  const ssh = html(h(L.NoFolder, { onChoose: undefined, error: null, hostAvailable: true }));
  assert.doesNotMatch(ssh, /Choose folder/);
});

test("no-folder card in ssh mode points at the server project, not this computer", () => {
  // Why: in ssh mode the notes are the open server project's llm-doc; naming this computer would send the user to a folder the app never reads.
  const ssh = html(h(L.NoFolder, { onChoose: undefined, error: null, hostAvailable: true, ssh: true }));
  assert.match(ssh, /Open a project on the server, or choose a notes folder on the server\./);
  assert.match(html(h(L.NoFolder, { onChoose: () => undefined, error: null, hostAvailable: true, ssh: true })), />Choose folder…</);
  assert.doesNotMatch(ssh, /on this computer/);
  const local = html(h(L.NoFolder, { onChoose: undefined, error: null, hostAvailable: true }));
  assert.match(local, /on this computer/);
});
