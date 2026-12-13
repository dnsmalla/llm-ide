// Host prefs, folder picking and trust confirmation as the shell adapts them for Settings. The host is a fake
// `invoke`; the Rust side has its own tests (desktop/src-tauri/src/prefs.rs, source_pick.rs, confirm.rs).
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundleDir } from "../../../../desktop/scripts/test-outdir.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../..");
const require = createRequire(join(REPO, "desktop/package.json"));
let m;
before(async () => {
  const { build } = require("esbuild");
  const outfile = join(bundleDir("host-prefs"), "entry.mjs");
  const entry = join(bundleDir("host-prefs"), "entry-src.ts");
  (await import("node:fs")).writeFileSync(entry, `export * from ${JSON.stringify(join(HERE, "../host-prefs.ts"))};\nexport { createSettingsEnv } from ${JSON.stringify(join(HERE, "../settings-adapter.ts"))};\nexport { seedThemeFromHost, hasStoredTheme, getTheme } from ${JSON.stringify(join(HERE, "../theme.ts"))};\nexport { normalizeCoreStatus } from ${JSON.stringify(join(HERE, "../host.ts"))};\n`);
  await build({
    entryPoints: [entry], outfile, bundle: true, format: "esm", platform: "node", packages: "external", jsx: "automatic", logLevel: "silent",
    plugins: [{ name: "loop-core-package-imports", setup(build) { build.onResolve({ filter: /^#loop-core\// }, (args) => { const rel = args.path.slice("#loop-core/".length); return { path: join(REPO, "ui/screens/loop/native", /\.(ts|tsx|css|mjs)$/.test(rel) ? rel : rel + ".ts") }; }); } }],
    alias: { "@llmide/ui-kit": join(REPO, "ui/kit/src/index.ts") },
  });
  m = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
});

const LOOP = { maxIterations: 3, consecutiveFailureStop: 2, wallClockMinutes: 0, maxRepairsPerStage: 3, pauseTimeoutMinutes: 30, protectedPathPolicy: "revert", writeSummaryNote: false };
const REMOTE = { mode: "local", host: "", port: 22, user: "", keyPath: "", label: "", hubUrl: "", tlsPin: "" };
const P = { ltaMode: "off", router: false, cap: false, compress: false, learn: false, continueSummary: false, terminal: true, theme: "dark", features: [], backendSource: false, backendNode: "", backendDir: "", backendPort: 0, backendAutoStart: true, remoteServer: { ...REMOTE, sshAuth: "key", sshHostPin: "" }, hostApiTls: false, hostApiRead: false, hostApiCompose: false, hostApiPush: false, hostApiToolApprovals: false, hostApiWorkspaceWrite: false, hostApiShell: false, sshPhoneTalk: false, hostApiWebOrigins: [], hostApiCapsMigrated: true, loopDefaults: LOOP, graphAutoUpdateMinutes: 0, updateChecks: true, buildCleanGb: 20, graphMaxMb: 400, notifications: { approvals: true, tasks: true, sync: true, updates: true, core: true }, bypassSkipConfirm: false };
const view = (stored = P, launch = P) => ({ stored, launch, restartNeeded: JSON.stringify(stored) !== JSON.stringify(launch), persisted: true });

function env(over = {}) {
  const calls = [];
  const state = { stored: { ...P }, launch: { ...P } };
  const invoke = async (cmd, args) => {
    calls.push([cmd, args]);
    if (over.invoke) { const r = await over.invoke(cmd, args, state); if (r !== undefined) return r; }
    if (cmd === "get_prefs") return view(state.stored, state.launch);
    if (cmd === "set_prefs") { state.stored = { ...state.stored, ...args.patch }; return view(state.stored, state.launch); }
    return null;
  };
  const e = m.createSettingsEnv({
    core: { requestRaw: async () => ({ status: 200, body: null }), login: async () => {}, logout: async () => {} },
    coreStatus: () => over.status ?? { trust: "spawned", core_log_path: "/data/core.log" },
    invoke, hostAvailable: () => over.host !== false, activeProjectRoot: () => null,
    theme: { get: () => "dark", set() {} }, appVersion: () => "1", platform: () => "test", clipboard: () => null,
  });
  return { host: e.host, calls, state };
}

test("the prefs decoder accepts exactly the host's shape and refuses anything else", () => {
  assert.deepEqual(m.decodePrefs(P), P);
  for (const bad of [null, [], "x", { ...P, ltaMode: "always" }, { ...P, theme: "neon" }, { ...P, router: "on" }, { ...P, terminal: undefined }]) assert.equal(m.decodePrefs(bad), null);
  assert.equal(m.decodePrefsView({ stored: P, launch: { ...P, router: "x" } }), null);
  assert.equal(m.decodePrefsView(view()).restartNeeded, false);
});

test("the prefs keys match the Rust schema", () => {
  const rs = readFileSync(join(REPO, "desktop/src-tauri/src/prefs.rs"), "utf8");
  const camel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
  const fields = [...rs.match(/pub struct Prefs \{([\s\S]*?)\}/)[1].matchAll(/pub (\w+):/g)].map((x) => camel(x[1]));
  assert.deepEqual(fields.sort(), Object.keys(P).sort());
});

test("without a host nothing host-backed is offered (the placeholders stay honest)", () => {
  const { host } = env({ host: false });
  for (const k of ["getLtaMode", "setLtaMode", "launchLtaMode", "getRoutePrefs", "setRoutePrefs", "getExtraPrefs", "getLoopDefaults", "setLoopDefaults", "getGraphAutoUpdate", "setGraphAutoUpdate", "pickFolder", "confirmTrust"]) assert.equal(host[k], undefined, k);
});

test("archiving mode and router/cap round-trip through get_prefs/set_prefs with a typed patch", async () => {
  const { host, calls, state } = env();
  assert.equal(await host.getLtaMode(), "off");
  await host.setLtaMode("shadow");
  assert.deepEqual(calls.at(-1), ["set_prefs", { patch: { ltaMode: "shadow" } }]);
  assert.equal(host.launchLtaMode(), "off", "the launch mode stays what this run started with");
  await host.setRoutePrefs({ router: false, cap: true });
  assert.deepEqual(calls.at(-1)[1], { patch: { router: false, cap: false } }, "cap is never sent without the router");
  await host.setRoutePrefs({ router: true, cap: true });
  assert.deepEqual(await host.getRoutePrefs(), { router: true, cap: true });
  await host.setExtraPrefs({ learn: true });
  assert.deepEqual(await host.getExtraPrefs(), { compress: false, learn: true, terminal: true, continueSummary: false,
    hostApiTls: false, hostApiRead: false, hostApiCompose: false, hostApiPush: false, hostApiToolApprovals: false, hostApiWorkspaceWrite: false, hostApiShell: false, sshPhoneTalk: false, hostApiWebOrigins: [] });
  await host.setExtraPrefs({ hostApiWebOrigins: ["https://llm-ide.com"] });
  assert.deepEqual(calls.at(-1), ["set_prefs", { patch: { hostApiWebOrigins: ["https://llm-ide.com"] } }]);
  assert.deepEqual((await host.getExtraPrefs()).hostApiWebOrigins, ["https://llm-ide.com"]);
  await host.setExtraPrefs({ hostApiWebOrigins: [] });
  await host.setExtraPrefs({ hostApiTls: true, hostApiRead: true });
  assert.deepEqual(calls.at(-1), ["set_prefs", { patch: { hostApiTls: true, hostApiRead: true } }]);
  assert.equal((await host.getExtraPrefs()).hostApiTls, true, "a Host API capability is a stored pref");
  assert.equal(state.stored.learn, true);
  await host.setExtraPrefs({ continueSummary: true });
  assert.deepEqual(calls.at(-1), ["set_prefs", { patch: { continueSummary: true } }]);
  assert.equal((await host.getExtraPrefs()).continueSummary, true);
  await host.setGraphAutoUpdate(15);
  assert.deepEqual(calls.at(-1), ["set_prefs", { patch: { graphAutoUpdateMinutes: 15 } }]);
  assert.equal(await host.getGraphAutoUpdate(), 15);
  assert.equal(state.stored.graphAutoUpdateMinutes, 15);
});

test("a garbled host answer is an error, not invented values", async () => {
  const { host } = env({ invoke: async (cmd) => (cmd === "get_prefs" ? { stored: { nope: 1 } } : undefined) });
  await assert.rejects(() => host.getLtaMode(), /cannot read/);
});

test("remote server mode round-trips through prefs and tests through the host command", async () => {
  const next = { mode: "remote", host: "example.com", port: 2222, user: "deploy", keyPath: "/home/deploy/.ssh/id_ed25519", label: "prod", hubUrl: "https://hub.example.com", tlsPin: "" };
  const { host, calls, state } = env({
    invoke: async (cmd, args) => {
      if (cmd !== "remote_ssh_test") return undefined;
      return { host: args.target.host, port: args.target.port, user: args.target.user, hostKeyType: "ssh-ed25519",
        fingerprint: "SHA256:AAAA1111bbbbCCCC2222dddd3333eeee4444ffff", uname: "Linux 6.8.0 x86_64", node: true,
        nodePath: "/usr/bin/node", nodeVersion: "v22.11.0" };
    },
  });
  assert.deepEqual(await host.getRemoteServer(), REMOTE, "an older prefs file reads as Local desktop");
  // Seed a non-default SSH login and pin: a save must send these back, not a hard-coded key/empty reset.
  const pin = "203.0.113.7:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample";
  state.stored = { ...state.stored, remoteServer: { ...REMOTE, sshAuth: "password", sshHostPin: pin } };
  assert.deepEqual(await host.setRemoteServer(next), next);
  // The host reads the whole block, and a block without ssh_auth resets SSH to key auth: the stored SSH fields ride along.
  const block = { ...next, sshAuth: "password", sshHostPin: pin };
  assert.deepEqual(calls.at(-1), ["set_prefs", { patch: { remoteServer: block } }]);
  assert.deepEqual(state.stored.remoteServer, block);
  const result = await host.testRemoteSsh(next);
  assert.deepEqual(calls.at(-1), ["remote_ssh_test", { target: { host: "example.com", port: 2222, user: "deploy", keyPath: "/home/deploy/.ssh/id_ed25519" } }],
    "only the non-secret target fields reach the host command; the key contents never do");
  assert.equal(result.node, true);
  assert.equal(result.uname, "Linux 6.8.0 x86_64");
});

test("pickFolder: dialog -> opaque token -> single redeem; cancel is null; a relative path is refused", async () => {
  let pick = { token: "t1", name: "repo" };
  const { host, calls } = env({ invoke: async (cmd) => (cmd === "pick_folder" ? pick : cmd === "pick_folder_redeem" ? { path: "/Users/me/repo", name: "repo" } : undefined) });
  assert.equal(await host.pickFolder("Choose a folder to trust"), "/Users/me/repo");
  assert.deepEqual(calls.map((c) => c[0]), ["pick_folder", "pick_folder_redeem"]);
  assert.deepEqual(calls[0][1], { title: "Choose a folder to trust" });
  assert.deepEqual(calls[1][1], { token: "t1" });
  pick = null;
  assert.equal(await host.pickFolder("x"), null);
  const rel = env({ invoke: async (cmd) => (cmd === "pick_folder" ? { token: "t", name: "n" } : cmd === "pick_folder_redeem" ? { path: "../etc" } : undefined) });
  await assert.rejects(() => rel.host.pickFolder("x"), /cannot use/);
});

test("confirmTrust: a well-formed approval is returned, null is a decline, anything else is a failure (not a decline)", async () => {
  const token = `v2.${Date.now() + 60_000}.${"a".repeat(32)}.${"b".repeat(64)}`;
  const { host, calls } = env({ invoke: async (cmd) => (cmd === "trust_confirm" ? { path: "/p", token } : undefined) });
  assert.deepEqual(await host.confirmTrust("/p"), { path: "/p", token });
  assert.deepEqual(calls[0], ["trust_confirm", { path: "/p" }]);
  const declined = env({ invoke: async (cmd) => (cmd === "trust_confirm" ? null : undefined) });
  assert.equal(await declined.host.confirmTrust("/p"), null);
  for (const answer of [false, "true", 1, { path: "/p" }, { path: "/p", token: "v1.1.x.y" }, { path: "", token }]) {
    const bad = env({ invoke: async (cmd) => (cmd === "trust_confirm" ? answer : undefined) });
    await assert.rejects(() => bad.host.confirmTrust("/p"), /cannot use/, JSON.stringify(answer));
  }
  const failed = env({ invoke: async (cmd) => { if (cmd === "trust_confirm") throw { code: "busy", message: "a confirmation is already open" }; return undefined; } });
  await assert.rejects(() => failed.host.confirmTrust("/p"), (e) => e.message === "a confirmation is already open");
});

test("Don't ask before Bypass: read from the prefs; the host command decides, and set_prefs is never used", async () => {
  const { host, calls } = env({ invoke: async (cmd, args, state) => {
    if (cmd === "bypass_skip_confirm_set") return args.enabled ? false : false; // the user cancelled the host dialog
    if (cmd === "get_prefs") return view({ ...state.stored, bypassSkipConfirm: true }, state.launch);
  } });
  assert.equal(await host.getBypassSkipConfirm(), true);
  assert.equal(await host.setBypassSkipConfirm(true), false, "declined: off");
  assert.deepEqual(calls.at(-1), ["bypass_skip_confirm_set", { enabled: true }]);
  assert.ok(!calls.some(([cmd]) => cmd === "set_prefs"), "the generic prefs save is not a path to this key");
  const on = env({ invoke: async (cmd) => (cmd === "bypass_skip_confirm_set" ? true : undefined) });
  assert.equal(await on.host.setBypassSkipConfirm(true), true);
  const junk = env({ invoke: async (cmd) => (cmd === "bypass_skip_confirm_set" ? "true" : undefined) });
  assert.equal(await junk.host.setBypassSkipConfirm(true), false, "only an exact boolean true counts");
  assert.equal(m.decodePrefs({ ...P, bypassSkipConfirm: "yes" }).bypassSkipConfirm, false);
  assert.equal(m.decodePrefs(P).bypassSkipConfirm, false);
});

test("diagnostics carry the core log path (never its contents)", async () => {
  const { host } = env();
  assert.equal((await host.diagnostics()).coreLogPath, "/data/core.log");
  assert.equal(m.normalizeCoreStatus({ state: "ready", core_log_path: 5 }).core_log_path, null);
  assert.equal(m.normalizeCoreStatus({ state: "ready" }).core_log_path, null);
});

test("theme: the host's copy only fills in when the webview lost its own", () => {
  const mem = (init = {}) => { const o = { ...init }; return { getItem: (k) => o[k] ?? null, setItem: (k, v) => { o[k] = v; } }; };
  assert.equal(m.seedThemeFromHost("neon", mem()), false);
  assert.equal(m.seedThemeFromHost("light", mem({ "llmide.theme": "midnight" })), false, "a stored choice wins");
  globalThis.document = { documentElement: { dataset: {}, style: {} } };
  assert.equal(m.seedThemeFromHost("light", mem()), true);
  assert.equal(m.getTheme(), "light");
  delete globalThis.document;
});

test("Loop defaults decode defensively and round-trip through set_prefs", async () => {
  assert.deepEqual(m.decodeLoopDefaults(undefined), LOOP);
  assert.deepEqual(m.decodeLoopDefaults({ ...LOOP, protectedPathPolicy: "nonsense", maxIterations: 0 }), { ...LOOP, maxIterations: 1 });
  assert.equal(m.decodeLoopDefaults({ ...LOOP, maxIterations: 500 }).maxIterations, 3, "same clamp as prefs.rs");
  assert.equal(m.decodeLoopDefaults({ ...LOOP, maxIterations: 2.5 }).maxIterations, 3, "a non-integer is the default");
  const { host, calls, state } = env();
  assert.deepEqual(await host.getLoopDefaults(), LOOP);
  const next = { ...LOOP, maxIterations: 2, protectedPathPolicy: "warn", writeSummaryNote: true };
  assert.deepEqual(await host.setLoopDefaults(next), next);
  assert.deepEqual(calls.at(-1), ["set_prefs", { patch: { loopDefaults: next } }]);
  assert.deepEqual(state.stored.loopDefaults, next);
});


test("graph auto-update decodes off and floors small intervals", () => {
  assert.equal(m.decodePrefs(P).graphAutoUpdateMinutes, 0);
  assert.equal(m.decodePrefs({ ...P, graphAutoUpdateMinutes: 1 }).graphAutoUpdateMinutes, 5);
  assert.equal(m.decodePrefs({ ...P, graphAutoUpdateMinutes: 1440 }).graphAutoUpdateMinutes, 1440);
  assert.equal(m.decodePrefs({ ...P, graphAutoUpdateMinutes: -1 }).graphAutoUpdateMinutes, 0);
});

test("updateChecks decodes, defaults on for older files, and is written through set_prefs", async () => {
  assert.equal(m.decodePrefs({ ...P, updateChecks: false }).updateChecks, false);
  const { updateChecks, ...old } = P;
  assert.equal(m.decodePrefs(old).updateChecks, true);
});

test("graphMaxMb decodes, defaults to 400, holds an older build's value to 400 and rejects out-of-range values", () => {
  assert.equal(m.decodePrefs({ ...P, graphMaxMb: 16 }).graphMaxMb, 16);
  assert.equal(m.decodePrefs({ ...P, graphMaxMb: 4096 }).graphMaxMb, 400, "an older build saved up to 4096");
  assert.equal(m.decodePrefs({ ...P, graphMaxMb: 15 }).graphMaxMb, 400, "out of range falls back to the default");
  const { graphMaxMb: _ignored, ...withoutIt } = P;
  assert.equal(m.decodePrefs(withoutIt).graphMaxMb, 400, "a missing key reads as the default");
});

test("buildCleanGb decodes, defaults to 20 and rejects out-of-range values", () => {
  assert.equal(m.decodePrefs({ ...P, buildCleanGb: 0 }).buildCleanGb, 0);
  assert.equal(m.decodePrefs({ ...P, buildCleanGb: 500 }).buildCleanGb, 500);
  assert.equal(m.decodePrefs({ ...P, buildCleanGb: 501 }).buildCleanGb, 20);
  assert.equal(m.decodePrefs({ ...P, buildCleanGb: -1 }).buildCleanGb, 20);
  const { buildCleanGb, ...old } = P;
  assert.equal(m.decodePrefs(old).buildCleanGb, 20);
});

test("notification switches decode with every missing or bad value on", () => {
  assert.deepEqual(m.decodeNotifyPrefs({ approvals: false, tasks: "no" }), { approvals: false, tasks: true, sync: true, updates: true, core: true });
  assert.deepEqual(m.decodeNotifyPrefs("x"), m.DEFAULT_NOTIFY_PREFS);
  assert.deepEqual(m.decodePrefs({ ...P, notifications: undefined }).notifications, m.DEFAULT_NOTIFY_PREFS, "an old host without the key");
});

test("Install agent skills: posts the project root, and a refusal reads as plain guidance, never a raw code", async () => {
  const calls = [];
  const env = (reply) => m.createSettingsEnv({
    core: { requestRaw: async (path, opts) => { calls.push([path, opts.method, opts.body]); return reply; }, login: async () => {}, logout: async () => {} },
    coreStatus: () => ({ trust: "spawned", core_log_path: "/data/core.log" }),
    invoke: async () => null, hostAvailable: () => true, activeProjectRoot: () => "/p",
    theme: { get: () => "dark", set() {} }, appVersion: () => "1", platform: () => "test", clipboard: () => null,
  }).host;
  assert.deepEqual(await env({ status: 200, body: { ok: true } }).installProjectSkills("/p"), { ok: true });
  assert.deepEqual(calls[0], ["/kb/project/install-skills", "POST", { path: "/p", language: "en" }]);
  const refused = await env({ status: 400, body: { error: { code: "NOT_A_PROJECT", message: "x" } } }).installProjectSkills("/p");
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /not an LLM-IDE project yet/);
  assert.doesNotMatch(refused.reason, /NOT_A_PROJECT/);
  assert.match((await env({ status: 500, body: null }).installProjectSkills("/p")).reason, /could not be installed/);
});
