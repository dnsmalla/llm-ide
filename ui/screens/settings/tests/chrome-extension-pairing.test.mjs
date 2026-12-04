// Settings → Phone and browser → Chrome extension card: shown in local mode only, the code and its expiry, plain errors.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundleDir } from "../../../../desktop/scripts/test-outdir.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SETTINGS = resolve(HERE, "..");
const REPO = resolve(SETTINGS, "../../..");
const req = createRequire(join(REPO, "desktop", "package.json"));
const { build } = req("esbuild");
const { createElement: h } = req("react");
const { renderToStaticMarkup } = req("react-dom/server");

const fixture = (name) => JSON.parse(readFileSync(join(REPO, "schema/http/fixtures/health-auth", `${name}.json`), "utf8"));
const fake = (res) => ({ calls: [], async request(method, path) { this.calls.push(`${method} ${path}`); return res; } });

let m, ctx, bridge, shellHost;
before(async () => {
  const outdir = bundleDir("settings-chrome-ext");
  await build({
    entryPoints: { card: join(SETTINGS, "sections/ChromeExtensionPairing.tsx"), bridge: join(SETTINGS, "sections/MobileBridge.tsx"), context: join(SETTINGS, "context.tsx"), shellHost: resolve(SETTINGS, "../shell/host.ts") },
    outdir, bundle: true, splitting: true, format: "esm", platform: "node", packages: "external", jsx: "automatic", logLevel: "silent",
    loader: { ".css": "text" },
    alias: { "@llmide/ui-kit/styles.css": resolve(SETTINGS, "../../kit/src/styles/kit.css"), "@llmide/ui-kit": resolve(SETTINGS, "../../kit/src/index.ts"), "@llmide/screens/shell": resolve(SETTINGS, "../shell/index.ts") },
  });
  const load = (n) => import(`${pathToFileURL(join(outdir, n)).href}?t=${Date.now()}`);
  [m, ctx, bridge, shellHost] = await Promise.all([load("card.js"), load("context.js"), load("bridge.js"), load("shellHost.js")]);
});

test("the card mints a code from POST /auth/pair-code and decodes its expiry", async () => {
  const f = fixture("post-auth-pair-code-200");
  const client = fake({ status: 200, body: f.response });
  const p = await m.mintPairCode(client);
  assert.deepEqual(client.calls, ["POST /auth/pair-code"]);
  assert.equal(p.code, "K7QM-4XWD");
  assert.equal(p.expiresAt, Date.parse(f.response.expiresAt));
  assert.throws(() => m.decodePairCode({ code: "nope", expiresAt: "x" }), /BAD_RESPONSE/);
  await assert.rejects(m.mintPairCode(fake({ status: 403, body: { error: { code: "FORBIDDEN" } } })), (e) => e.status === 403);
});

const view = (over) => renderToStaticMarkup(h(m.ChromeExtensionView, { pair: null, now: 0, busy: false, error: null, copied: false, onMint() {}, onCopy() {}, ...over }));

test("the view shows the code, its validity, Copy and the where-to-type sentence; an expired code is not shown", () => {
  assert.match(view({}), /Connect Chrome extension/);
  const pair = { code: "K7QM-4XWD", expiresAt: 1000 };
  const html = view({ pair, now: 0 });
  assert.match(html, /K7QM-4XWD/);
  assert.match(html, /valid for 10 minutes/);
  assert.match(html, /Copy code/);
  assert.ok(html.includes("choose Pair with the desktop app and type this code."));
  const expired = view({ pair, now: 1000 });
  assert.ok(!expired.includes("K7QM-4XWD"));
  assert.match(expired, /expired/);
  assert.match(view({ error: "Something failed." }), /Something failed\./);
});

test("visible in local mode only: hidden in ssh and hub mode", () => {
  assert.equal(m.chromeCardVisible(false, false), true);
  assert.equal(m.chromeCardVisible(true, true), false, "ssh (which is also remote)");
  assert.equal(m.chromeCardVisible(false, true), false, "hub");
  const render = () => renderToStaticMarkup(h(ctx.SettingsEnvProvider, { env: { client: fake({}), host: {} } }, h(m.default)));
  assert.match(render(), /Connect Chrome extension/);
  shellHost.setRemoteModeProvider(() => true);
  try { assert.equal(render(), "", "hub: nothing"); } finally { shellHost.setRemoteModeProvider(() => false); }
  shellHost.setRemoteModeProvider(() => true);
  shellHost.setSshModeProvider(() => true);
  try {
    assert.equal(render(), "", "ssh: nothing");
    const group = renderToStaticMarkup(h(ctx.SettingsEnvProvider, { env: { client: fake({}), host: {} } }, h(bridge.default)));
    assert.ok(!group.includes("Connect Chrome extension"));
  } finally { shellHost.setRemoteModeProvider(() => false); shellHost.setSshModeProvider(() => false); }
});
