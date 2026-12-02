// The card's top row: a finished card shows its one-word result in place of the status pill, never both.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundleDir } from "../../../../desktop/scripts/test-outdir.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../..");
const req = createRequire(join(REPO, "desktop", "package.json"));
let h, html, Card;

before(async () => {
  const outfile = join(bundleDir("factory-card-result"), "entry.mjs");
  await req("esbuild").build({ entryPoints: [join(HERE, "../Card.tsx")], outfile, bundle: true, format: "esm", platform: "node", packages: "external", jsx: "automatic", logLevel: "silent" });
  ({ Card } = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`));
  h = req("react").createElement;
  html = (el) => req("react-dom/server").renderToStaticMarkup(el);
});

const view = (over = {}) => ({ key: "c1", title: "A run", source: "text", note: null, lane: "done", status: "passed", actions: [], ...over });
const render = (v) => html(h(Card, { view: v, selected: false, onOpen: () => {}, onAction: () => {} }));

test("a card with a result shows only the result pill, in the status's place", () => {
  const out = render(view({ status: "passed", result: { word: "Passed", tone: "ok" }, note: "Done." }));
  assert.match(out, /<div class="fx-card-top"><span class="fx-result" data-tone="ok">Passed<\/span><span class="fx-note">Done\.<\/span>/);
  assert.doesNotMatch(out, /fx-status/, "no status pill next to the result");
  assert.doesNotMatch(out, />passed</, "the status word is not shown");
  assert.match(out, /<li class="fx-card" data-key="c1" data-selected="false" data-tone="ok"/, "the status tone stays on the card");
});

test("a card without a result renders its status pill as before", () => {
  const out = render(view({ status: "Working", lane: "backlog" }));
  assert.match(out, /<span class="fx-status">Working<\/span>/);
  assert.doesNotMatch(out, /fx-result/);
});
