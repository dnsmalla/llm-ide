// The Installed overview renders: a card per kind (a list not read yet says so), the active view's "How this works"
// line, and an empty list's sentence with its action.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { bundleDir } from "../../../../../desktop/scripts/test-outdir.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../../..");
const requireFromDesktop = createRequire(join(REPO, "desktop", "package.json"));
const P = "/auth/me/extensions";

let X;
let h;
let html;
before(async () => {
  const { build } = requireFromDesktop("esbuild");
  const outfile = join(bundleDir("extensions-overview"), "entry.mjs");
  await build({ entryPoints: [join(HERE, "entry.ts")], outfile, bundle: true, format: "esm", platform: "node", packages: "external", alias: { "@llmide/ui-kit": join(REPO, "ui/kit/src/index.ts") }, jsx: "automatic", logLevel: "silent" });
  X = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
  h = requireFromDesktop("react").createElement;
  html = (el) => requireFromDesktop("react-dom/server").renderToStaticMarkup(el);
});

const plugin = (name) => ({ name, displayName: name, version: "1.0.0", enabled: true, format: "claude", description: "", skillCount: 0, hookCount: 0, mcpServerCount: 0, origin: null, commands: [], subagents: [], unsupportedComponents: [], pendingComponents: [], sdkReadable: true, nativePluginsOn: true, nativeDelivery: false, executableKinds: [], hookNotes: [], hooksTrusted: false, trustOutdated: false, trustOutdatedKinds: [] });
const fixture = (dir, n) => JSON.parse(readFileSync(join(REPO, "schema/http/fixtures", dir, `${n}.json`), "utf8")).response;
function core(plugins) {
  const routes = {
    [`GET ${P}/installed`]: () => ({ corrupt: false, items: [] }),
    [`GET ${P}/active`]: () => fixture("extensions", "get-auth-me-extensions-active-200"),
    "GET /auth/me/plugins": () => ({ plugins }),
    "GET /auth/me/llm-sources": () => fixture("health-auth", "get-auth-me-llm-sources-200"),
    "GET /auth/me/mcp-plugins": () => fixture("health-auth", "get-auth-me-mcp-plugins-200"),
  };
  return { async request(method, path) { const r = routes[`${method} ${path.split("?")[0]}`]; return r ? { status: 200, body: r() } : { status: 404, body: { error: { code: "NOT_FOUND", message: "x" } } }; } };
}
async function screen({ plugins = [plugin("runner"), plugin("other")], loadLegacy = true } = {}) {
  const c = core(plugins);
  const model = new X.ExtensionsModel(X.createExtensionsApi(c));
  await model.init();
  const api = X.createLegacyApi(c);
  const legacy = Object.fromEntries(["plugins", "mcp-plugins", "llm-sources"].map((k) => [k, new X.LegacyModel(api, k)]));
  if (loadLegacy) for (const m of Object.values(legacy)) await m.load();
  return { model, legacy };
}

test("overview: one card per kind with its counts; the catalog is selected and says how it works", async () => {
  const { model, legacy } = await screen();
  const out = html(h(X.ExtensionsView, { model, legacy }));
  assert.equal((out.match(/class="ext-card"/g) ?? []).length, 4);
  assert.match(out, /id="ext-view-catalog"[^>]*aria-selected="true"/);
  assert.match(out, /<p class="lib-muted ext-how">Installs start switched off\./);
  assert.match(out, /id="ext-view-plugins"[\s\S]*?2 installed · 2 switched on/);
});

test("overview: a list not read yet says so instead of showing counts", async () => {
  const { model, legacy } = await screen({ loadLegacy: false });
  const out = html(h(X.ExtensionsView, { model, legacy }));
  assert.equal((out.match(/Not loaded yet/g) ?? []).length, 3);
});

test("overview: the selected kind's own 'How this works' line follows the deep link", async () => {
  const { model, legacy } = await screen();
  const out = html(h(X.ExtensionsView, { model, legacy, request: { id: "mcp-plugins", n: 1 } }));
  assert.match(out, /id="ext-view-mcp-plugins"[^>]*aria-selected="true"/);
  assert.match(out, /<p class="lib-muted ext-how">A server runs only after you consent to it and switch it on\./);
});

test("an empty list gives a sentence and the action that adds one", async () => {
  const { legacy } = await screen({ plugins: [] });
  const out = html(h(X.LegacyView, { model: legacy.plugins }));
  assert.match(out, /No plugins are installed\./);
  assert.match(out, /<button type="button" class="lib-btn">Import from Claude Code…<\/button>/);
});
