process.env.TZ = "UTC";
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadBundle, react, server } from "./write-helpers.mjs";

let L;
let h;
let html;
before(async () => {
  L = await loadBundle("library-sources", "sources-entry.ts");
  h = react().createElement;
  html = (el) => server().renderToStaticMarkup(el);
});

const mkEnv = () => {
  const host = new L.FakeHost();
  return { core: { call: async () => ({ status: 200, body: {} }) }, write: new L.FakeWriteHost(host), storage: null, openExternal: async () => {}, pickFolder: null, now: () => 0 };
};
const count = (s, re) => (s.match(re) ?? []).length;

test("connection entries: seven panes with stable ids (all rows while the added set is unknown), and the nav shows them under Connectors", async () => {
  const env = mkEnv();
  const list = L.sourceConnections(env);
  assert.deepEqual(list.map((x) => x.label), ["Email", "Google", "Slack", "Box", "Miro", "Repositories", "Add a connector"]);
  assert.equal(new Set(list.map((x) => x.id)).size, 7);
  assert.ok(list.every((x) => typeof x.render === "function"));
  const host = new L.FakeHost();
  host.add("source/meetings/2026/10/a.md", L.meetingText(1));
  const store = new L.LibraryStore({ host });
  await store.init();
  await L.settle(store);
  const out = html(h(L.LibraryScreen, { store, host, connections: list }));
  assert.match(out, /<h3 class="lib-nav-group"[^>]*>[\s\S]*?Connectors[\s\S]*?<\/h3>/);
  for (const label of ["Email", "Google", "Slack", "Box", "Miro", "Repositories"]) assert.match(out, new RegExp(`<button[^>]*class="lib-nav-item"[^>]*><span class="lib-nav-label">${label}</span>`));
  // The catalog is not a row: the group's ＋ opens it.
  assert.ok(!/class="lib-nav-item"[^>]*><span class="lib-nav-label">Add a connector<\/span>/.test(out));
  assert.match(out, /aria-label="Add a connector"/);
  const none = html(h(L.LibraryScreen, { store, host }));
  assert.ok(!/Connectors[\s\S]*?<\/h3>/.test(none));
});

test("email pane: labelled region and fields, secret input is write-only, both auth routes explained", () => {
  const out = html(h(L.EmailPane, { env: mkEnv() }));
  assert.match(out, /role="region" aria-label="Email source"/);
  for (const label of ["IMAP server", "Port", "User name", "Mailbox", "Days to look back on each fetch"]) assert.match(out, new RegExp(`<span>${label}</span>`), label);
  assert.match(out, /<input id="secret-email\.imapPassword" type="password" autoComplete="off" spellCheck="false"/);
  assert.ok(!/<input[^>]*type="password"[^>]*value="[^"]/.test(out), "a secret input never has a value attribute");
  assert.match(out, /Your normal account password does not work/);
  assert.match(out, /forward-only/);
  assert.match(out, /saved as note files in your notes folder/);
  assert.ok(!out.includes("Sign in with Google"), "the legacy full-mailbox Google sign-in is gone from the Email pane");
  assert.ok(!out.includes("<legend>Sign in with</legend>"));
  assert.match(out, /Google connection in this list is the safer route/);
  assert.match(out, /Not set up/);
  assert.match(out, /<button[^>]*disabled=""[^>]*>Fetch new mail<\/button>/, "cannot fetch before settings are saved");
  assert.match(out, /<button[^>]*disabled=""[^>]*>Save<\/button>/, "cannot save an empty secret");
  assert.ok(!out.includes("Disconnect…"), "nothing to disconnect before setup");
  assert.match(out, /imap\.gmail\.com/);
});

test("email pane: settings saved with the old Google sign-in are shown as app-password settings with a plain warning; no Google OAuth control", () => {
  const stored = { getItem: () => JSON.stringify({ email: { host: "imap.gmail.com", port: 993, secure: true, user: "me@example.com", mailbox: "INBOX", authMethod: "google", lookbackDays: 7 } }), setItem() {} };
  const out = html(h(L.EmailPane, { env: { ...mkEnv(), storage: stored } }));
  assert.match(out, /old Google sign-in, which is no longer offered here/);
  assert.ok(!out.includes("Use my own Google client"));
  assert.ok(!out.includes(">Sign in with Google<"));
  assert.match(out, /<input id="secret-email\.imapPassword" type="password"/);
  assert.match(out, /<button[^>]*disabled=""[^>]*>Fetch new mail<\/button>/, "must save again before fetching");
});

test("slack, box, repos, connectors panes: regions, honest patterns, disabled-until-valid actions", () => {
  const env = mkEnv();
  const slack = html(h(L.SlackPane, { env }));
  assert.match(slack, /aria-label="Slack source"/);
  assert.match(slack, />Connect Slack<\/button>/);
  assert.match(slack, /xoxb-/);
  assert.match(slack, /No channels chosen\./);
  assert.match(slack, /<button[^>]*disabled=""[^>]*>Fetch new messages<\/button>/);
  assert.match(slack, /<input id="secret-slack\.botToken" type="password"/);
  const box = html(h(L.BoxPane, { env }));
  assert.match(box, /aria-label="Box source"/);
  assert.match(box, /No note files are created/);
  assert.match(box, /Stopping here stops waiting/);
  assert.match(box, /<input id="secret-box\.clientSecret" type="password"/);
  assert.match(box, /<legend>The app acts for<\/legend>/);
  assert.match(box, /<button[^>]*disabled=""[^>]*>Index folder now<\/button>/);
  const repos = html(h(L.ReposPane, { env }));
  assert.match(repos, /aria-label="Repositories source"/);
  assert.match(repos, /only possible inside the desktop app/);
  assert.match(repos, /GitHub token saved in Settings/);
  const withPick = html(h(L.ReposPane, { env: { ...env, pickFolder: async () => null } }));
  assert.match(withPick, />Add a repository…<\/button>/);
  const cats = html(h(L.ConnectorsPane, { env }));
  assert.match(cats, /aria-label="Connector catalog"/);
  assert.match(cats, /does not give it access to anything/);
  assert.match(cats, /<h2>Add a connector<\/h2>/);
});

test("secret field: saved state shows a badge and no value; replace wording; problems are announced", () => {
  const env = mkEnv();
  const saved = html(h(L.SecretField, { env, label: "App password", secretKey: "email.imapPassword", kind: "email", saved: true, onSaved() {} }));
  assert.match(saved, /Saved in vault/);
  assert.match(saved, /placeholder="Saved\. Type to replace\."/);
  assert.match(saved, />Replace<\/button>/);
  assert.ok(!/value="[^"]/.test(saved));
  const fresh = html(h(L.SecretField, { env, label: "App password", secretKey: "email.imapPassword", kind: "email", saved: false, onSaved() {}, onTest: async () => "ok" }));
  assert.match(fresh, />Save<\/button>/);
  assert.match(fresh, /Test without saving/);
  assert.match(fresh, /<label for="secret-email\.imapPassword">/);
});

test("confirm dialog: names the consequence, cancel is the default focus", () => {
  const out = html(h(L.ConfirmDialog, { title: "Disconnect Box?", message: "Content already indexed stays in the search index.", confirmLabel: "Disconnect", onConfirm() {}, onClose() {}, busy: false }));
  assert.match(out, /role="alertdialog"/);
  assert.match(out, /data-autofocus="true"[^>]*>Cancel/);
  assert.match(out, /already indexed stays/);
});

test("created hook: notes created by a fetch reach the list store without a rescan", async () => {
  const host = new L.FakeHost();
  const write = new L.FakeWriteHost(host);
  const store = new L.LibraryStore({ host });
  await store.init();
  await L.settle(store);
  const listed = host.calls.list;
  const wrapped = L.withCreatedHook(write, (saved, text) => store.noteWritten(saved, text));
  await wrapped.create("source/emails/2026/10/a.md", "---\ntitle: Hi\nplatform: email\n---\nbody\n");
  assert.equal(store.getSnapshot().records.length, 1);
  assert.equal(store.getSnapshot().records[0].sourceId, "email");
  assert.equal(host.calls.list, listed);
  await assert.rejects(wrapped.create("source/emails/2026/10/a.md", "x"));
  assert.equal(store.getSnapshot().records.length, 1, "a refused create changes nothing");
});

test("catalog lists only connectors not yet added; Miro's own pane has the MCP buttons", () => {
  const row = (id, selected) => ({ id, name: id, description: "", authKind: "x", docsUrl: null, pipelineReady: true, selected });
  const out = html(h(L.ConnectorsPane, { env: mkEnv(), initialCatalog: [row("gdrive", false), row("box", true)] }));
  assert.match(out, /aria-label="gdrive"[\s\S]*>Add to Library</);
  assert.ok(!/aria-label="box"|Remove from Library/.test(out), "an added connector is not offered again");
  const all = html(h(L.ConnectorsPane, { env: mkEnv(), initialCatalog: [row("box", true)] }));
  assert.match(all, /Every connector is already in your Library/);
  assert.match(all, /aria-label="Tools for chat"[\s\S]*ComfyUI[\s\S]*Blender/, "chat tools are offered in the same window");
  const miro = html(h(L.MiroPane, { env: mkEnv() }));
  assert.match(miro, />Connect<[\s\S]*Test connection[\s\S]*Sign out…[\s\S]*Fetch now/);
});

test("connection rows follow what was added; added rows carry Remove from Library", () => {
  const labels = (added) => L.sourceConnections(mkEnv(), added).map((x) => x.label);
  assert.deepEqual(labels(new Set()), ["Email", "Repositories", "Add a connector"]);
  assert.deepEqual(labels(new Set(["gcal", "box"])), ["Email", "Google", "Box", "Repositories", "Add a connector"]);
  assert.deepEqual(labels(new Set(["slack", "miro"])), ["Email", "Slack", "Miro", "Repositories", "Add a connector"]);
  const box = L.sourceConnections(mkEnv(), new Set(["box"])).find((x) => x.label === "Box");
  assert.match(html(box.render()), />Remove from Library…<\/button>/);
  const email = L.sourceConnections(mkEnv(), new Set()).find((x) => x.label === "Email");
  assert.ok(!/Remove from Library/.test(html(email.render())), "Email is always there");
});
