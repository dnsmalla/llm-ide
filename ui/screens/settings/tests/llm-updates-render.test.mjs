// Server-render tests for one LLM updates row: the accessible names, text escaped and shown as text, the failure
// details, the decided rows, and the SDK rules (typed confirm instead of a direct Accept, no tier select, and no
// Accept when this backend cannot install the SDK). Bundled with esbuild next to desktop/node_modules, as in
// components.test.mjs, so `react` resolves to one copy.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundleDir } from "../../../../desktop/scripts/test-outdir.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SETTINGS = resolve(HERE, "..");
const REPO = resolve(SETTINGS, "../../..");
const DESKTOP = join(REPO, "desktop");
const req = createRequire(join(DESKTOP, "package.json"));
const { build } = req("esbuild");
const { createElement: h } = req("react");
const { renderToStaticMarkup } = req("react-dom/server");

const fx = (name) => JSON.parse(readFileSync(join(REPO, "schema/http/fixtures/llm-updates", name), "utf8"));
// The markup escapes ' and &; the text checks compare the unescaped form.
const text = (out) => out.replaceAll("&#x27;", "'").replaceAll("&amp;", "&");

let m;
before(async () => {
  const outdir = bundleDir("llm-updates");
  await build({
    entryPoints: {
      section: join(SETTINGS, "sections/LlmUpdatesSection.tsx"),
      model: join(SETTINGS, "llm-updates-model.ts"),
    },
    outdir,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    packages: "external",
    jsx: "automatic",
    logLevel: "silent",
    loader: { ".css": "empty" },
    alias: {
      "@llmide/ui-kit/styles.css": join(REPO, "ui/kit/src/styles/kit.css"),
      "@llmide/ui-kit": join(REPO, "ui/kit/src/index.ts"),
      "@llmide/screens/shell": join(REPO, "ui/screens/shell/index.ts"),
    },
  });
  const t = `?t=${Date.now()}`;
  m = {
    section: await import(pathToFileURL(join(outdir, "section.js")).href + t),
    model: await import(pathToFileURL(join(outdir, "model.js")).href + t),
  };
});

const modelRow = (over = {}) => m.model.decodeUpdate({
  id: "model:claude-x-1", kind: "model", subject: "claude-x-1", detail: null, status: "proposed", eval: null, detectedAt: null, decidedAt: null, ...over,
});
const sdkRow = () => m.model.decodeUpdates(fx("get-kb-llm-updates-200.json").response)[1];
const failedEval = { error: "the eval exited with code 1", stderrTail: "first line\nsecond line\u0007 last" };

function render(u, extra = {}) {
  return renderToStaticMarkup(h(m.section.UpdateRow, {
    u,
    busy: false,
    unavailable: false,
    tier: "standard",
    sdkCanUpdate: true,
    onTier() {},
    onAccept() {},
    onDismiss() {},
    onEvaluate() {},
    ...extra,
  }));
}

test("a failed evaluation shows the stderr tail in a collapsed details element, control characters removed", () => {
  const out = render(modelRow({ status: "failed", eval: failedEval }));
  assert.match(out, /<details><summary>Details<\/summary><pre class="st-pre">first line\nsecond line last<\/pre><\/details>/);
  assert.ok(!/<details[^>]* open/.test(out), "collapsed by default");
});

test("a subject with markup is escaped, in the text and in the accessible names", () => {
  const out = render(modelRow({ subject: "<script>alert(1)</script>" }));
  assert.ok(!out.includes("<script>"), "no raw script tag in the markup");
  assert.ok(out.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(out.includes('aria-label="Accept &lt;script&gt;alert(1)&lt;/script&gt;"'));
});

test("a decided row has no Accept, Dismiss, Evaluate or tier select", () => {
  for (const status of ["accepted", "dismissed"]) {
    const out = render(modelRow({ status, decidedAt: 1796302244135 }));
    assert.ok(!out.includes("<button"), `${status}: no buttons`);
    assert.ok(!out.includes("<select"), `${status}: no select`);
  }
});

test("an SDK row has no tier select, and its Accept is named after the release", () => {
  const out = render(sdkRow());
  assert.ok(!out.includes("<select"));
  assert.ok(out.includes('aria-label="Accept 0.3.293"'));
  assert.ok(out.includes('aria-label="Dismiss 0.3.293"'));
});

test("a model row names its select, Accept and Dismiss after the subject, and shows the tier hint", () => {
  const out = text(render(modelRow()));
  assert.ok(out.includes('aria-label="Routing tier for claude-x-1"'));
  assert.ok(out.includes('aria-label="Accept claude-x-1"'));
  assert.ok(out.includes('aria-label="Dismiss claude-x-1"'));
  assert.ok(out.includes("Accepting replaces this tier's current model."));
});

test("a failed model row names its Evaluate button after the subject", () => {
  const out = render(modelRow({ status: "failed", eval: failedEval }));
  assert.ok(out.includes('aria-label="Evaluate claude-x-1"'));
});

test("an SDK row on a backend that cannot install the SDK shows the Server & Backend sentence instead of Accept", () => {
  const out = text(render(sdkRow(), { sdkCanUpdate: false }));
  assert.ok(out.includes("Update the SDK under Server & Backend."));
  assert.ok(!out.includes('aria-label="Accept 0.3.293"'));
  assert.ok(out.includes('aria-label="Dismiss 0.3.293"'), "Dismiss stays available");
});

test("an SDK row with the status not read yet still offers Accept", () => {
  assert.ok(render(sdkRow(), { sdkCanUpdate: null }).includes('aria-label="Accept 0.3.293"'));
});
