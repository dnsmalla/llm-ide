// Duet sidebar sessions: the presentational list, active row, empty/error states and the New chat control.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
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
  const outfile = join(bundleDir("duet-sessions-view"), "view.mjs");
  await build({ entryPoints: [join(HERE, "../DuetSessionsView.tsx")], outfile, bundle: true, format: "esm", platform: "node", packages: "external", jsx: "automatic", logLevel: "silent" });
  M = await import(pathToFileURL(outfile).href);
});

test("sessions show titles, the active row and the new-chat control", () => {
  const out = html(h(M.DuetSessionsView, {
    sessions: [{ id: "a", title: "Yesterday review" }, { id: "b", title: "Plan the week" }],
    activeId: "b", onSelect() {}, onNew() {},
  }));
  assert.match(out, /aria-label="New Hub Agent chat"/);
  assert.match(out, /Yesterday review/);
  assert.match(out, /Plan the week/);
  assert.match(out, /aria-current="true"[^>]*><span class="lv-session-title">Plan the week/);
});

test("sessions show empty, loading and error notes", () => {
  const base = { sessions: [], activeId: null, onSelect() {}, onNew() {} };
  assert.match(html(h(M.DuetSessionsView, base)), /No sessions yet/);
  assert.match(html(h(M.DuetSessionsView, { ...base, loading: true })), /Loading sessions/);
  assert.match(html(h(M.DuetSessionsView, { ...base, error: "core offline" })), /core offline/);
});

test("the narrow workspace keeps sessions reachable instead of hiding them", () => {
  const css = readFileSync(join(HERE, "../live.css"), "utf8");
  assert.doesNotMatch(css, /\.lv-sessions\{display:none\}/);
  assert.match(css, /\.lv-shell\{[^}]*grid-template-rows:minmax\(0,1fr\)/);
});
