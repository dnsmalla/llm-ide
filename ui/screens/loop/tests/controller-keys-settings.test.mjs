import { test } from "node:test";
import assert from "node:assert/strict";
import { neverSetReason, sameValue } from "../native/controller/data-keys.ts";
import { DESKTOP_PREFS, ROUTING_TIERS, UI_PREFS } from "../native/controller/keys-settings.ts";
import { DEFAULT_LOOP_DEFAULTS, DEFAULT_NOTIFY_PREFS, DEFAULT_REMOTE_SERVER } from "../../shell/host-prefs.ts";

const world = { loops: [], taskIds: new Set(), validCron: () => true, hostAvailable: true };

/** A full HostPrefs value the real decoder accepts, with overrides. */
function hostPrefs(over = {}) {
  return {
    ltaMode: "off", router: false, cap: false, compress: false, learn: false, continueSummary: false,
    terminal: false, theme: "dark", features: [], backendSource: false, backendNode: "", backendDir: "",
    backendPort: 0, backendAutoStart: true, remoteServer: { ...DEFAULT_REMOTE_SERVER },
    hostApiTls: false, hostApiRead: false, hostApiCompose: false, hostApiPush: false, hostApiToolApprovals: false,
    hostApiWorkspaceWrite: false, hostApiShell: false, sshPhoneTalk: false, hostApiWebOrigins: [],
    hostApiCapsMigrated: false, loopDefaults: { ...DEFAULT_LOOP_DEFAULTS }, graphAutoUpdateMinutes: 0,
    updateChecks: true, buildCleanGb: 20, notifications: { ...DEFAULT_NOTIFY_PREFS }, bypassSkipConfirm: false,
    ...over,
  };
}

/** A fake KeyEnv: `answers` maps "METHOD /path" (core) or a command name (host) to the reply. */
function env(answers = {}) {
  const e = {
    projectRoot: "/project",
    fs: { read: async () => "", write: async () => {} },
    storage: { getItem: () => null, setItem: () => {} },
    hostAvailable: true,
    calls: [],
    hostCalls: [],
    core: {
      request: async (path, opts = {}) => {
        const method = opts.method ?? "GET";
        e.calls.push({ path, method, body: opts.body });
        const key = `${method} ${path}`;
        if (!(key in answers)) throw new Error(`no answer for ${key}`);
        return answers[key];
      },
    },
    host: async (command, args) => {
      e.hostCalls.push({ command, args });
      if (!(command in answers)) throw new Error(`no answer for ${command}`);
      return answers[command];
    },
  };
  return e;
}

test("ui.prefs allows only language and bilingual", () => {
  assert.equal(UI_PREFS.check({ language: "ja" }, world), null);
  assert.match(UI_PREFS.check({ nativePlugins: true }, world), /nativePlugins/);
  assert.match(UI_PREFS.check({}, world), /empty/);
});
test("desktop.prefs allows only theme, notifications, loopDefaults", () => {
  assert.equal(DESKTOP_PREFS.check({ theme: "dark" }, world), null);
  for (const k of ["hostApiTls", "hostApiShell", "hostApiWorkspaceWrite", "features", "remoteServer", "backend", "bypassSkipConfirm"])
    assert.match(DESKTOP_PREFS.check({ [k]: true }, world), new RegExp(k));
  assert.match(DESKTOP_PREFS.check({ theme: "dark" }, { ...world, hostAvailable: false }), /desktop app/);
});
test("routing.tiers writes the POST body and reads the same shape back", async () => {
  const e = env({
    "GET /kb/routing-tiers": { tiers: { cheap: { provider: "anthropic", model: "m" } }, features: { review: "cheap" }, status: {}, featureStatus: {} },
    "POST /kb/routing-tiers": { success: true, dropped: [] },
  });
  const v = { tiers: { cheap: { provider: "anthropic", model: "m" } }, features: { review: "cheap" } };
  await ROUTING_TIERS.write(e, v);
  assert.deepEqual(e.calls[0], { path: "/kb/routing-tiers", method: "POST", body: v });
  assert.ok(sameValue(await ROUTING_TIERS.read(e, v), v));
});
test("desktop.prefs reads only the fields the value names", async () => {
  const e = env({ get_prefs: { stored: hostPrefs({ theme: "light", hostApiTls: true }), launch: hostPrefs(), restartNeeded: false, persisted: true } });
  assert.deepEqual(await DESKTOP_PREFS.read(e, { theme: "dark" }), { theme: "light" });
});
test("sameValue ignores key order", () => {
  assert.ok(sameValue({ a: 1, b: [1, { c: 2, d: 3 }] }, { b: [1, { d: 3, c: 2 }], a: 1 }));
  assert.ok(!sameValue({ a: 1 }, { a: 1, b: undefined, c: 2 }));
});
test("no never-set name is a key id", () => {
  for (const k of [ROUTING_TIERS, UI_PREFS, DESKTOP_PREFS]) assert.equal(neverSetReason(k.id), null);
  for (const k of ["secrets.apiKey", "vault.x", "trust.workspace", "permission.rules", "usage.limits", "features", "team.members", "mcp.servers", "plugin.state", "hostApi.tls"])
    assert.ok(neverSetReason(k));
});
