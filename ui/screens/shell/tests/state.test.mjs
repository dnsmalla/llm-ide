import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./helpers.mjs";

const host = await load("host.ts");
const { createStatusStore, nextDelay, statusEqual } = await load("status-store.ts");
const { deriveStatusView } = await load("status-view.ts");
const nav = await load("sections.ts");

const status = (o = {}) => host.normalizeCoreStatus({ url: "http://127.0.0.1:3456", state: "ready", trust: "spawned", ...o });
const state = (o = {}, extra = {}) => ({ status: status(o), pollError: null, everReady: false, ...extra });

test("normalizeCoreStatus fills additive fields and fails closed on unknown state", () => {
  const s = host.normalizeCoreStatus({ url: "http://127.0.0.1:1", state: "ready" });
  assert.deepEqual([s.restarts, s.restart_in_ms, s.fatal, s.claude, s.trust], [0, null, false, "unknown", "pending"]);
  assert.equal(host.normalizeCoreStatus({ state: "exploded" }).state, "failed");
  assert.equal(host.normalizeCoreStatus(null).state, "failed");
});

test("host: browser fallback and injected bridge", async () => {
  host.setHostBridge(null);
  assert.equal(host.host.isAvailable(), false);
  assert.equal((await host.host.coreStatus()).url, host.DEV_CORE_URL);
  assert.deepEqual(await host.host.projectRecent(), []);
  assert.equal(await host.host.projectOpen(), null);
  await assert.rejects(host.invokeHost("x"), host.HostUnavailableError);
  const calls = [];
  host.setHostBridge({ invoke: async (c, a) => (calls.push([c, a]), c === "core_status" ? { state: "starting", url: "http://127.0.0.1:2" } : { name: "p", root: "/r" }) });
  assert.equal((await host.host.coreStatus()).state, "starting");
  await host.host.projectOpenRecent(2);
  assert.deepEqual(calls[1], ["project_open_recent", { index: 2 }]);
  await assert.rejects(host.host.projectOpenRecent(-1), RangeError);
  await assert.rejects(host.host.projectOpenRecent(1.5), RangeError);
  host.setHostBridge(null);
});

test("status view: every core state maps to a visible, non-blank state", () => {
  assert.deepEqual(
    ["starting", "ready", "restarting", "failed"].map((st) => deriveStatusView(state({ state: st })).down),
    [true, false, true, true],
  );
  const none = deriveStatusView({ status: null, pollError: null, everReady: false });
  assert.equal(none.label, "Starting core…");
  assert.equal(deriveStatusView({ status: null, pollError: "ipc dead", everReady: false }).level, "error");
  const r = deriveStatusView(state({ state: "restarting", restart_in_ms: 2400, restarts: 2 }));
  assert.match(r.label, /Restarting core in 3 s/);
  const f = deriveStatusView(state({ state: "failed", fatal: true, error: "boom" }));
  assert.ok(f.fatal && f.level === "error" && f.detail === "boom" && f.label === "Core crashed repeatedly");
  assert.equal(deriveStatusView(state({ state: "failed" })).fatal, false);
});

test("status view: claude missing notice and unverified adopted core", () => {
  const v = deriveStatusView(state({ claude: "missing", claude_notice: "Install Claude Code" }));
  assert.equal(v.claudeNotice, "Install Claude Code");
  assert.equal(deriveStatusView(state({ claude: "found" })).claudeNotice, null);
  assert.ok(deriveStatusView(state({ claude: "missing" })).claudeNotice.length > 0);
  const a = deriveStatusView(state({ adopted: true, trust: "adopted_unverified", notice: "external" }));
  assert.equal(a.level, "warn");
  assert.equal(a.trustNotice, "external");
  assert.equal(a.down, false);
  assert.equal(deriveStatusView(state({}, { pollError: "x" })).down, true);
});

test("status store: notifies only on real change; everReady sticks; polling cadence", async () => {
  let n = 0;
  const seq = [status({ state: "starting" }), status({ state: "starting" }), status({ state: "ready" }), status({ state: "ready" }), status({ state: "restarting" })];
  const timers = [];
  const store = createStatusStore({
    fetchStatus: async () => seq[Math.min(n++, seq.length - 1)],
    setTimer: (fn, ms) => (timers.push(ms), fn, 1),
    clearTimer: () => {},
    isHidden: () => false,
  });
  let notifications = 0;
  store.subscribe(() => notifications++);
  await store.refreshNow();
  await store.refreshNow(); // identical -> no notification
  assert.equal(notifications, 1);
  const first = store.getSnapshot().status;
  await store.refreshNow();
  assert.equal(store.getSnapshot().everReady, true);
  await store.refreshNow();
  assert.equal(notifications, 2);
  await store.refreshNow();
  assert.equal(store.getSnapshot().status.state, "restarting");
  assert.equal(store.getSnapshot().everReady, true, "stays true across a restart");
  assert.notEqual(first, store.getSnapshot().status);
  assert.equal(nextDelay(state({ state: "ready" }), { fast: 1, slow: 4, hidden: 15 }, false), 4);
  assert.equal(nextDelay(state({ state: "ready" }), { fast: 1, slow: 4, hidden: 15 }, true), 15);
  assert.equal(nextDelay(state({ state: "restarting" }), { fast: 1, slow: 4, hidden: 15 }, true), 1);
  assert.equal(nextDelay(state({}, { pollError: "e" }), { fast: 1, slow: 4, hidden: 15 }, false), 1);
  assert.ok(statusEqual(status(), status()));
});

test("status store: a failing host call is reported, then recovers; start/stop are idempotent", async () => {
  let fail = true;
  const store = createStatusStore({ fetchStatus: async () => { if (fail) throw new Error("ipc down"); return status(); }, setTimer: () => 1, clearTimer: () => {} });
  await store.refreshNow();
  assert.equal(store.getSnapshot().pollError, "ipc down");
  fail = false;
  await store.refreshNow();
  assert.equal(store.getSnapshot().pollError, null);
  store.start();
  store.start();
  store.stop();
  store.stop();
});

test("status store: stop then start while a poll is in flight leaves exactly one loop", async () => {
  let release;
  let calls = 0;
  const pending = [];
  const store = createStatusStore({
    fetchStatus: () => { calls += 1; return new Promise((resolve) => { release = () => resolve(status()); }); },
    setTimer: (fn) => { pending.push(fn); return pending.length; },
    clearTimer: () => {},
  });
  store.start();
  store.stop();
  store.start();
  release();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(pending.length, 1, "only the current generation schedules the next poll");
  assert.equal(calls, 1, "the in-flight poll is shared, not repeated");
  store.stop();
});

test("navigation: select keeps visited sections, ignores disabled/unknown, steps wrap", () => {
  let s = nav.initialNav(null);
  assert.deepEqual([s.active, s.visited], ["welcome", ["welcome"]], "nothing known: the Welcome page");
  s = nav.navReducer(s, { type: "select", id: "library" });
  s = nav.navReducer(s, { type: "select", id: "chat" });
  assert.deepEqual([s.active, s.visited], ["chat", ["welcome", "library", "chat"]]);
  const before = s;
  for (const id of ["loop", "autotasks"]) {
    const next = nav.navReducer(s, { type: "select", id });
    assert.equal(next.active, id, `${id} is a real screen now`);
  }
  assert.equal(nav.navReducer(s, { type: "select", id: "nope" }), before);
  assert.equal(nav.navReducer(s, { type: "select", id: "chat" }), before, "same section: same object (no re-render)");
  const back = nav.navReducer(nav.initialNav("welcome"), { type: "step", delta: -1 });
  assert.equal(back.active, "settings", "wraps to the last selectable item (Settings)");
  assert.equal(nav.initialNav("issues").active, "issues");
});

test("section registry: toolbar sections first in the Mac's order; Settings last", () => {
  const labels = nav.visibleSectionsFor("local").map((d) => d.label);
  assert.deepEqual(labels, ["Home", "Explorer", "Graph", "Auto Tasks", "Factory", "Issues", "Gantt", "Loop", "Controller", "Doc Gen", "Visual", "Library", "Live", "Chat", "Settings"]);
  for (const id of ["autotasks", "loop"]) assert.equal(nav.SECTIONS.find((d) => d.id === id).enabled, true, `${id} is a real screen now`);
  assert.equal(nav.SECTIONS.find((d) => d.id === "issues").enabled, true, "Issues is a real screen now");
  assert.equal(nav.SECTIONS.find((d) => d.id === "conflicts").enabled, true, "Factory is a real screen now");
  assert.equal(nav.SECTIONS.find((d) => d.id === "gantt").enabled, true, "Gantt is a real screen now");
});

test("navigation: shortcuts and nav keys", () => {
  const k = (key, o = {}) => ({ key, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, ...o });
  assert.equal(nav.sectionForShortcut(k("2")), "explorer");
  assert.equal(nav.sectionForShortcut(k("2", { ctrlKey: false, metaKey: true })), "explorer");
  assert.equal(nav.sectionForShortcut(k("9")), null);
  assert.equal(nav.sectionForShortcut(k("2", { ctrlKey: false })), null);
  assert.equal(nav.sectionForShortcut(k("2", { shiftKey: true })), null);
});
