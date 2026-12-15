// The Duet section's tabs (LiveTabs.tsx): Meeting capture records a meeting, Agent meeting is the status meeting, Hub Agent is the Hub surface.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundleDir } from "../../../../desktop/scripts/test-outdir.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../..");
const req = createRequire(join(REPO, "desktop/package.json"));
const h = req("react").createElement;
const html = req("react-dom/server").renderToStaticMarkup;
let M;
before(async () => {
  const { build } = req("esbuild");
  const outfile = join(bundleDir("live-tabs"), "tabs.mjs");
  await build({ entryPoints: [join(HERE, "../LiveTabs.tsx")], outfile, bundle: true, format: "esm", platform: "node", packages: "external", jsx: "automatic", logLevel: "silent" });
  M = await import(pathToFileURL(outfile).href);
});

const online = () => h("p", null, "capture screen");

test("Meeting capture is the first tab; Agent meeting is not mounted until it is opened", () => {
  let calls = 0;
  const out = html(h(M.LiveTabs, { online: online(), agent: () => { calls += 1; return h("p", null, "agent body"); } }));
  assert.match(out, /role="tablist"/);
  assert.match(out, /id="lv-tab-online"[^>]*aria-selected="true"/);
  assert.match(out, /id="lv-tab-agent"[^>]*aria-selected="false"/);
  assert.match(out, /capture screen/);
  assert.doesNotMatch(out, /agent body/);
  assert.equal(calls, 0);
  assert.match(out, /id="lv-panel-agent"[^>]*hidden/);
  assert.doesNotMatch(out, /id="lv-panel-online"[^>]*hidden/);
});

test("opening Agent keeps the Online panel mounted and hidden, so a capture keeps running", () => {
  const seen = [];
  const out = html(h(M.LiveTabs, { initialTab: "agent", online: online(), agent: (visible) => { seen.push(visible); return h("p", null, "agent meeting"); } }));
  assert.match(out, /id="lv-tab-agent"[^>]*aria-selected="true"/);
  assert.match(out, /id="lv-tab-online"[^>]*aria-selected="false"/);
  assert.match(out, /id="lv-panel-online"[^>]*hidden[^>]*>.*capture screen/s);
  assert.match(out, /agent meeting/);
  assert.deepEqual(seen, [true]);
  assert.doesNotMatch(out, /id="lv-panel-agent"[^>]*hidden/);
});

test("Hub is a third tab and mounts only when opened", () => {
  const out = html(h(M.LiveTabs, { online: online(), hub: () => h("p", null, "hub agent") }));
  assert.match(out, /id="lv-tab-hub"[^>]*aria-selected="false"/);
  assert.match(out, /id="lv-panel-hub"[^>]*hidden/);
  assert.doesNotMatch(out, /hub agent/);
  const open = html(h(M.LiveTabs, { online: online(), initialTab: "hub", hub: () => h("p", null, "hub agent") }));
  assert.match(open, /id="lv-tab-hub"[^>]*aria-selected="true"/);
  assert.match(open, /id="lv-tab-online"[^>]*aria-selected="false"/);
  assert.match(open, /hub agent/);
});

test("Hub works without Online (SSH server mode)", () => {
  const out = html(h(M.LiveTabs, { agent: null, hub: () => h("p", null, "hub agent") }));
  assert.doesNotMatch(out, /lv-tab-online/);
  assert.match(out, /id="lv-tab-hub"[^>]*aria-selected="true"/);
  assert.match(out, /hub agent/);
});

test("without the agent meeting there is no Agent tab and Online is shown", () => {
  const out = html(h(M.LiveTabs, { initialTab: "agent", online: online(), agent: null }));
  assert.doesNotMatch(out, /lv-tab-agent|lv-panel-agent/);
  assert.match(out, /id="lv-tab-online"[^>]*aria-selected="true"/);
  assert.doesNotMatch(out, /id="lv-panel-online"[^>]*hidden/);
  assert.match(out, /capture screen/);
});

test("the Duet workspace uses a vertical sidebar with the mode tabs", () => {
  const out = html(h(M.LiveTabs, {
    online: online(),
    agent: () => h("p", null, "agent body"),
    hub: () => h("p", null, "hub body"),
    sessions: () => h("p", { className: "session-test" }, "recent session"),
  }));
  assert.match(out, /class="lv-section lv-shell"/);
  assert.match(out, /class="lv-sidebar"/);
  assert.match(out, /aria-orientation="vertical"/);
  assert.match(out, /class="lv-duet-title">Duet</);
  assert.match(out, /class="session-test">recent session/);
  assert.doesNotMatch(out, /class="lv-duet-head"/, "the old masthead is gone");
});

test("the sessions slot is only shown when Hub Agent is available", () => {
  const out = html(h(M.LiveTabs, { online: online(), sessions: () => h("p", null, "recent session") }));
  assert.doesNotMatch(out, /recent session/);
});
