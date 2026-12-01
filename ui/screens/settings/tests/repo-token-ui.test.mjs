// The token helper on Settings → Repositories: the ✓ / ✗ result line, the permission table, the Create-token button and
// the SSH note. Rendered to static markup, like the other settings card tests.
import { test, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join, resolve, dirname } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SETTINGS = resolve(HERE, "..");
const REPO = resolve(SETTINGS, "../../..");
const req = createRequire(join(REPO, "desktop", "package.json"));
const { build } = req("esbuild");
const { createElement: h } = req("react");
const { renderToStaticMarkup } = req("react-dom/server");
import { bundleDir } from "../../../../desktop/scripts/test-outdir.mjs";

let m;
before(async () => {
  const outdir = bundleDir("settings-repo-token-ui");
  await build({
    entryPoints: {
      repositories: join(SETTINGS, "sections/RepositoriesSection.tsx"),
      tokenHelp: join(SETTINGS, "sections/TokenHelp.tsx"),
      repoConfig: join(SETTINGS, "repo-config.ts"),
      context: join(SETTINGS, "context.tsx"),
      shellHost: join(REPO, "ui/screens/shell/host.ts"),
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
  m = {};
  for (const k of ["repositories", "tokenHelp", "repoConfig", "context", "shellHost"]) m[k] = await import(pathToFileURL(join(outdir, `${k}.js`)).href + t);
});

const realStorage = globalThis.localStorage;
afterEach(() => {
  globalThis.localStorage = realStorage;
  m.shellHost.setSshModeProvider(() => false);
});

const env = () => ({ client: {}, host: { projectPaths: async () => ({}) } });
const renderSection = (ssh) => {
  const data = new Map();
  globalThis.localStorage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) };
  m.shellHost.setSshModeProvider(() => ssh);
  return renderToStaticMarkup(h(m.context.SettingsEnvProvider, { env: env() }, h(m.repositories.default)));
};

test("the result line names each feature with ✓ or ✗ and the missing permission, then the expiry", () => {
  const out = renderToStaticMarkup(h(m.tokenHelp.TokenCheckResult, {
    provider: "gitlab",
    facts: { scopes: ["read_repository"], expiresAt: "2026-06-30T00:00:00.000Z" },
  }));
  assert.ok(out.includes("Clone ✓ · Ship and review ✗ (needs api) · Issues ✗ (needs api) · Expires on 2026-06-30."), out);
});

test("a fine-grained GitHub token gets the provider-check note instead of ✓ / ✗", () => {
  const out = renderToStaticMarkup(h(m.tokenHelp.TokenCheckResult, { provider: "github", facts: { kind: "fine-grained", expiresAt: null } }));
  assert.ok(out.includes("Fine-grained token — check its repository permissions on GitHub."), out);
  assert.ok(out.includes("No expiry."), out);
  assert.ok(!out.includes("✓"), out);
});

test("the permission table names the GitLab scopes and the GitHub classic repo scope", () => {
  const gitlab = renderToStaticMarkup(h(m.tokenHelp.TokenPermissionsBox, { provider: "gitlab" }));
  for (const word of ["read_repository", "Ship and review: api", "Copy the token right after you create it"]) assert.ok(gitlab.includes(word), word);
  assert.ok(!gitlab.includes("write_repository"), "Ship needs api; write_repository is not listed as a Ship scope");
  const github = renderToStaticMarkup(h(m.tokenHelp.TokenPermissionsBox, { provider: "github" }));
  assert.ok(github.includes("repo scope"), github);
});

test("a fine-grained token shows its provider-check note once, not once per feature", () => {
  const out = renderToStaticMarkup(h(m.tokenHelp.TokenCheckResult, { provider: "github", facts: { kind: "fine-grained" } }));
  assert.equal(out.split("Fine-grained token — check its repository permissions on GitHub.").length - 1, 1, out);
});

test("the SSH note names the real server and falls back only without a name", () => {
  const named = renderToStaticMarkup(h(m.tokenHelp.SshTokenNote, { server: "Lab box" }));
  assert.ok(named.includes("You are connected to Lab box. This token is saved on that server, separately from this Mac."), named);
  const generic = renderToStaticMarkup(h(m.tokenHelp.SshTokenNote, { server: "the SSH server" }));
  assert.ok(generic.includes("You are connected to the SSH server."), generic);
});

test("changing the GitLab instance URL forgets the GitLab check result", () => {
  const src = readFileSync(join(SETTINGS, "sections/RepositoriesSection.tsx"), "utf8");
  const at = src.indexOf("value={cfg.gitlabBaseUrl}");
  const inputProps = src.slice(at, src.indexOf("onBlur=", at));
  assert.ok(at > 0 && inputProps.includes('forgetFacts(f, "gitlab")'), "the instance URL input clears the GitLab result");
});

test("the section offers Create a token and, in ssh mode, the one-line server note", () => {
  const ssh = renderSection(true);
  assert.ok(ssh.includes("Create a token"), "button");
  assert.ok(ssh.includes("You are connected to the SSH server. This token is saved on that server, separately from this Mac."), "ssh note");
  const local = renderSection(false);
  assert.ok(local.includes("Create a token"), "button in local mode too");
  assert.ok(!local.includes("separately from this Mac"), "no ssh note locally");
});
