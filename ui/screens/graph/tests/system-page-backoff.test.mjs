import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundleDir } from "../../../../desktop/scripts/test-outdir.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../..");
const requireFromDesktop = createRequire(join(REPO, "desktop/package.json"));

// SystemPage.tsx is TSX, which Node cannot strip; bundle it with desktop's esbuild and import the pure helper.
async function loadSystemPage() {
  const { build } = requireFromDesktop("esbuild");
  const outfile = join(bundleDir("graph"), "system-page-backoff.mjs");
  await build({
    entryPoints: [join(HERE, "../SystemPage.tsx")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    packages: "external",
    jsx: "automatic",
    logLevel: "silent",
    loader: { ".css": "text" },
    // Only the pure delay helper is under test: the page's runtime imports (graph-kit, shell, core) are stubbed.
    plugins: [{
      name: "page-runtime-stubs",
      setup(b) {
        b.onResolve({ filter: /^(@dnsmalla\/graph-kit-web|@llmide\/screens\/shell|\.\.\/shell\/runtime)$/ }, (args) => ({ path: args.path, namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "module.exports = {};", loader: "js" }));
      },
    }],
  });
  return import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
}

test("stream reconnect delay: 2 s, doubling, capped at 30 s", async () => {
  const P = await loadSystemPage();
  assert.equal(P.STREAM_RETRY_MIN_MS, 2000);
  assert.equal(P.STREAM_RETRY_MAX_MS, 30000);
  const delays = [];
  let d = P.STREAM_RETRY_MIN_MS;
  for (let i = 0; i < 7; i += 1) {
    delays.push(d);
    d = P.nextStreamRetryDelay(d);
  }
  // A 404 feature_disabled never succeeds, so the loop must back off instead of retrying every 2 s.
  assert.deepEqual(delays, [2000, 4000, 8000, 16000, 30000, 30000, 30000]);
});
