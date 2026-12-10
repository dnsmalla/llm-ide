import { test } from "node:test";
import assert from "node:assert/strict";
import { neverSetReason, sameValue } from "../engine/data-keys.ts";
import { defaultRevertRefusal } from "../engine/revert.ts";
import { DESKTOP_PREFS, ROUTING_TIERS, UI_PREFS } from "../engine/keys-settings.ts";
import { DEFAULT_LOOP_DEFAULTS, DEFAULT_NOTIFY_PREFS, DEFAULT_REMOTE_SERVER, decodeLoopDefaults } from "../../shell/host-prefs.ts";

// The routing table stored now: every provider a plan may move a tier to must already be in use here.
const storedRouting = { tiers: { cheap: { provider: "anthropic", model: "m" } }, features: { review: "cheap" } };
const world = { loops: [], taskIds: new Set(), validCron: () => true, hostAvailable: true, routing: storedRouting };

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
test("desktop.prefs allows only theme and notifications", () => {
  assert.equal(DESKTOP_PREFS.check({ theme: "dark" }, world), null);
  assert.equal(DESKTOP_PREFS.check({ notifications: { ...DEFAULT_NOTIFY_PREFS, approvals: false } }, world), null);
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
const validTable = { tiers: { cheap: { provider: "anthropic", model: "m" } }, features: { review: "cheap" } };
test("routing.tiers check accepts the valid table", () => {
  assert.equal(ROUTING_TIERS.check(validTable, world), null);
});
test("routing.tiers check refuses an empty table", () => {
  assert.match(ROUTING_TIERS.check({ tiers: {}, features: {} }, world), /empty/);
});
test("routing.tiers check refuses an unknown tier name", () => {
  const v = { tiers: { bogus: { provider: "anthropic", model: "m" } }, features: {} };
  assert.match(ROUTING_TIERS.check(v, world), /bogus/);
});
test("routing.tiers check refuses a feature whose tier is missing", () => {
  assert.match(ROUTING_TIERS.check({ ...validTable, features: { review: "strong" } }, world), /review/);
});
test("routing.tiers check refuses a tier moved to a provider no current tier uses", () => {
  const moved = { tiers: { cheap: { provider: "openai", model: "m" } }, features: { review: "cheap" } };
  assert.match(ROUTING_TIERS.check(moved, world), /provider/);
  assert.match(ROUTING_TIERS.check(moved, world), /openai/);
});
test("routing.tiers check allows a provider that a current tier already uses", () => {
  const current = { tiers: { cheap: { provider: "anthropic", model: "m" }, strong: { provider: "openai", model: "m" } }, features: {} };
  const value = { tiers: { cheap: { provider: "openai", model: "m" }, strong: { provider: "openai", model: "m" } }, features: {} };
  assert.equal(ROUTING_TIERS.check(value, { ...world, routing: current }), null);
});
test("routing.tiers check refuses a value that drops a current tier", () => {
  const current = { tiers: { cheap: { provider: "anthropic", model: "m" }, strong: { provider: "anthropic", model: "m" } }, features: {} };
  assert.match(ROUTING_TIERS.check(validTable, { ...world, routing: current }), /cannot be removed/);
  assert.match(ROUTING_TIERS.check(validTable, { ...world, routing: current }), /strong/);
});
test("routing.tiers check refuses everything when the stored routing could not be read", () => {
  assert.match(ROUTING_TIERS.check(validTable, { ...world, routing: null }), /could not be read/);
});
test("routing.tiers check allows a model-only change to a current tier", () => {
  const value = { tiers: { cheap: { provider: "anthropic", model: "other-model" } }, features: { review: "cheap" } };
  assert.equal(ROUTING_TIERS.check(value, world), null);
});
test("routing.tiers write throws when the server dropped an entry", async () => {
  const e = env({ "POST /kb/routing-tiers": { success: true, dropped: [{ entry: "tiers.x", reason: "unknown_tier" }] } });
  await assert.rejects(ROUTING_TIERS.write(e, validTable), /tiers\.x/);
});
test("ui.prefs write sends only the named fields in one PUT", async () => {
  const e = env({ "PUT /auth/me/prefs": { prefs: { language: "ja", bilingual: false, nativePlugins: true } } });
  await UI_PREFS.write(e, { language: "ja" });
  assert.equal(e.calls.length, 1);
  assert.deepEqual(e.calls[0], { path: "/auth/me/prefs", method: "PUT", body: { language: "ja" } });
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

test("ui.prefs revert allows an unset field put back as null, and names an outside field", () => {
  assert.equal(UI_PREFS.revertRefusal({ language: null }, { language: "ja" }, world), null);
  assert.match(UI_PREFS.revertRefusal({ language: null, nativePlugins: true }, { language: "ja" }, world), /nativePlugins/);
  assert.match(UI_PREFS.revertRefusal({ language: "xx" }, { language: "ja" }, world), /language/);
});

test("routing.tiers revert allows the empty table, and any other table through the default rule", () => {
  assert.equal(ROUTING_TIERS.revertRefusal({ tiers: {}, features: {} }, validTable, world), null);
  assert.equal(ROUTING_TIERS.revertRefusal(validTable, { tiers: {}, features: {} }, world), null);
  assert.match(ROUTING_TIERS.revertRefusal({ tiers: { bogus: { provider: "anthropic", model: "m" } }, features: {} }, validTable, world), /bogus/);
});

test("desktop.prefs revert uses the default rule: its own fields only, and the same names", () => {
  assert.equal(defaultRevertRefusal(DESKTOP_PREFS, { theme: "light" }, { theme: "dark" }, world), null);
  assert.match(defaultRevertRefusal(DESKTOP_PREFS, { theme: "light", hostApiShell: true }, { theme: "dark" }, world), /same fields/);
});

test("desktop.prefs check refuses a notification switch that is not a boolean", () => {
  assert.match(DESKTOP_PREFS.check({ notifications: { approvals: "yes" } }, world), /approvals/);
  assert.match(DESKTOP_PREFS.check({ notifications: { bogus: true } }, world), /bogus/);
  assert.match(DESKTOP_PREFS.check({ notifications: { approvals: false, core: true } }, world), /missing: tasks, sync, updates/);
});

test("desktop.prefs refuses loopDefaults, even a valid object: a plan cannot change the guards of later loops", () => {
  assert.match(DESKTOP_PREFS.check({ loopDefaults: decodeLoopDefaults({}) }, world), /loopDefaults/);
  assert.match(DESKTOP_PREFS.check({ loopDefaults: { ...decodeLoopDefaults({}), protectedPathPolicy: "off" } }, world), /loopDefaults/);
  assert.match(DESKTOP_PREFS.check({ loopDefaults: { ...decodeLoopDefaults({}), wallClockMinutes: 0 } }, world), /loopDefaults/);
});

test("the desktop.prefs example and a theme change pass check", () => {
  assert.equal(DESKTOP_PREFS.check(DESKTOP_PREFS.example, world), null);
  assert.equal(DESKTOP_PREFS.check({ theme: "dark" }, world), null);
});

test("desktop.prefs check validates every present field, not only the first", () => {
  const validNotify = { approvals: false, tasks: true, sync: true, updates: true, core: true };
  assert.match(DESKTOP_PREFS.check({ notifications: { approvals: "yes" }, theme: "dark" }, world), /notifications/);
  assert.equal(DESKTOP_PREFS.check({ theme: "dark", notifications: validNotify }, world), null);
  assert.match(DESKTOP_PREFS.check({ theme: "neon", notifications: validNotify }, world), /theme/);
});
