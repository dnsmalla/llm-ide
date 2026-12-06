// SSH server mode phone pairing: the SSH pairing CoreClient (one host command, injected invoke), its error mapping, the
// SSH error sentences, and the Phone and browser group's SSH render (switch off: the note; the pairing card with ssh).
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
const DESKTOP = join(REPO, "desktop");
const req = createRequire(join(DESKTOP, "package.json"));
const { build } = req("esbuild");
const { createElement: h } = req("react");
const { renderToStaticMarkup } = req("react-dom/server");

const reply = (name) => {
  const j = JSON.parse(readFileSync(join(REPO, "schema/http/fixtures/host-api", `${name}.json`), "utf8"));
  return { status: j.status, body: j.response };
};
/** What the host command answers: {status, body} with the body as text. */
const answer = (name) => { const r = reply(name); return { status: r.status, body: JSON.stringify(r.body) }; };

let card;
let bridge;
let context;
let shellHost;
let client;
let errors;
let core;

before(async () => {
  const outdir = bundleDir("settings-ssh-phone-talk");
  await build({
    entryPoints: {
      card: join(SETTINGS, "sections/HostApiPairing.tsx"),
      bridge: join(SETTINGS, "sections/MobileBridge.tsx"),
      context: join(SETTINGS, "context.tsx"),
      shellHost: resolve(SETTINGS, "../shell/host.ts"),
      client: join(SETTINGS, "ssh-pairing-client.ts"),
      errors: join(SETTINGS, "errors.ts"),
      core: join(SETTINGS, "core-api.ts"),
    },
    outdir, bundle: true, splitting: true, format: "esm", platform: "node", packages: "external", jsx: "automatic", logLevel: "silent",
    loader: { ".css": "text" },
    alias: { "@llmide/ui-kit/styles.css": resolve(SETTINGS, "../../kit/src/styles/kit.css"), "@llmide/ui-kit": resolve(SETTINGS, "../../kit/src/index.ts"), "@llmide/screens/shell": resolve(SETTINGS, "../shell/index.ts") },
  });
  const load = (name) => import(`${pathToFileURL(join(outdir, `${name}.js`)).href}?t=${Date.now()}`);
  card = await load("card");
  bridge = await load("bridge");
  context = await load("context");
  shellHost = await load("shellHost");
  client = await load("client");
  errors = await load("errors");
  core = await load("core");
});

/** A fake host command: records each call, answers from `respond(command, args)`. */
const fakeInvoke = (respond) => {
  const calls = [];
  const invoke = async (command, args) => { calls.push({ command, args }); return respond(command, args); };
  return { calls, invoke };
};
const sshClient = (invoke) => client.sshPairingClient({ invoke });

test("one host command carries only the method and the path; a 2xx answer decodes to the pin", async () => {
  const { calls, invoke } = fakeInvoke(() => answer("post-host-api-pin-200-tls"));
  const pin = await card.mintPin(sshClient(invoke));
  assert.equal(pin.pin.length, 6);
  assert.deepEqual(calls, [{ command: "ssh_host_api_request", args: { method: "POST", path: "/host-api/pin" } }]);
});

test("an HTTP refusal from the server core passes through as the same ApiError call() raises from HTTP", async () => {
  const { invoke } = fakeInvoke(() => ({ status: 403, body: JSON.stringify({ error: { code: "HOST_PROOF_REQUIRED", message: "x" } }) }));
  await assert.rejects(core.call(sshClient(invoke), "GET", "/host-api/devices"), (e) => e.code === "HOST_PROOF_REQUIRED" && e.status === 403);
});

test("a non-JSON answer reads as no body: a 2xx is BAD_RESPONSE from the decoder, a refusal is HTTP_<status>", async () => {
  const ok = fakeInvoke(() => ({ status: 200, body: "<html>" }));
  await assert.rejects(card.mintPin(sshClient(ok.invoke)), (e) => e.code === "BAD_RESPONSE");
  const refused = fakeInvoke(() => ({ status: 502, body: "not json" }));
  await assert.rejects(core.call(sshClient(refused.invoke), "POST", "/host-api/pin"), (e) => e.code === "HTTP_502" && e.status === 502);
});

test("a malformed host answer is BAD_RESPONSE, never a guessed status", async () => {
  const { invoke } = fakeInvoke(() => ({ status: "200", body: "{}" }));
  await assert.rejects(core.call(sshClient(invoke), "GET", "/host-api/devices"), (e) => e.code === "BAD_RESPONSE");
});

test("a host rejection keeps its code as UPPER_CASE; unreachable and any uncoded failure read as UNREACHABLE", async () => {
  const cases = [["unreachable", "UNREACHABLE"], ["owner_session_unavailable", "OWNER_SESSION_UNAVAILABLE"], ["bad_core_response", "BAD_CORE_RESPONSE"]];
  for (const [host, ui] of cases) {
    const { invoke } = fakeInvoke(() => { throw Object.assign(new Error("msg"), { code: host }); });
    await assert.rejects(core.call(sshClient(invoke), "POST", "/host-api/pin"), (e) => e.code === ui, host);
  }
  const bare = fakeInvoke(() => { throw new Error("boom"); });
  await assert.rejects(core.call(sshClient(bare.invoke), "POST", "/host-api/pin"), (e) => e.code === "UNREACHABLE");
});

test("an aborted signal rejects with ABORTED before the host is called, and after it", async () => {
  const before = new AbortController();
  before.abort();
  const pre = fakeInvoke(() => answer("get-host-api-devices-200"));
  await assert.rejects(sshClient(pre.invoke).request("GET", "/host-api/devices", undefined, before.signal), (e) => e.code === "ABORTED");
  assert.equal(pre.calls.length, 0);
  const during = new AbortController();
  const mid = fakeInvoke(async () => { during.abort(); return answer("get-host-api-devices-200"); });
  await assert.rejects(sshClient(mid.invoke).request("GET", "/host-api/devices", undefined, during.signal), (e) => e.code === "ABORTED");
});

test("no bound session: the host refuses no_session and the pairing screen reads NO_SESSION", async () => {
  const { invoke } = fakeInvoke(() => { throw Object.assign(new Error("Sign in first."), { code: "no_session" }); });
  await assert.rejects(core.call(sshClient(invoke), "GET", "/host-api/devices"), (e) => e.code === "NO_SESSION");
});

test("the SSH error sentences name the fix; the same codes on this computer keep the generic text", () => {
  const e = (code) => new core.ApiError(0, code);
  assert.equal(errors.describeSshPairingError(e("HOST_API_UNAVAILABLE")), "The phone listener is not running on the server. Is Tailscale running there? Restart the server core after starting it.");
  assert.equal(errors.describeSshPairingError(e("HOST_API_DISABLED")), "Phone Talk is on, but the server core started before it was turned on. Restart the server core.");
  assert.equal(errors.describeSshPairingError(e("OWNER_SESSION_UNAVAILABLE")), "The server's sign-in key could not be read. Reconnect to the server.");
  assert.equal(errors.describeSshPairingError(e("NOT_FOUND")), errors.describeError(e("NOT_FOUND")));
  // Every code the host command rejects with gets a sentence that names the fix, never the catch-all.
  for (const code of ["NO_SESSION", "NOT_SSH", "UNREACHABLE", "BAD_CORE_RESPONSE", "IO", "BAD_REQUEST", "OWNER_SESSION_UNAVAILABLE"]) {
    assert.notEqual(errors.describeSshPairingError(e(code)), "Something went wrong. Try again.", code);
  }
  assert.notEqual(errors.describeError(e("HOST_API_UNAVAILABLE")), errors.describeSshPairingError(e("HOST_API_UNAVAILABLE")));
});

const env = (prefs) => ({ client: { request: async () => ({ status: 404, body: null }) }, host: { getExtraPrefs: async () => prefs, setExtraPrefs: async () => {} } });
const render = (el, e) => renderToStaticMarkup(h(context.SettingsEnvProvider, { env: e }, el));

test("SSH mode while the stored pref is still loading: the switch is disabled with its hint, and no note or pairing card", () => {
  // Server-side render runs no effects, so this is the state before the pref loads. The loaded Off/On states are not
  // covered here: the settings tests have no DOM.
  shellHost.setSshModeProvider(() => true);
  let html;
  try { html = render(h(bridge.default), env({ sshPhoneTalk: false })); } finally { shellHost.setSshModeProvider(() => false); }
  assert.match(html, /role="switch"[^>]*disabled/);
  assert.match(html, /Phone Talk over Tailscale/);
  assert.ok(html.includes(bridge.SSH_PHONE_TALK_HINT.replaceAll("'", "&#x27;")));
  assert.ok(!html.includes(bridge.SSH_UNAVAILABLE_NOTE.replaceAll("'", "&#x27;")));
  assert.doesNotMatch(html, /pairing QR|Live Chat pairing|Paired devices/);
});

test("SSH mode card with ssh: no local capability switches, and a checking line (not the listener-off text) until the device list loads", () => {
  const fake = { request: async () => ({ status: 404, body: null }) };
  const html = render(h(card.default, { client: fake, ssh: true }), env({ hostApiTls: true }));
  assert.doesNotMatch(html, /Serve the pairing listener|Host API settings|Turn on/);
  assert.ok(html.includes(card.SSH_CHECKING_TEXT.replaceAll("'", "&#x27;")));
  assert.ok(!html.includes(errors.SSH_LISTENER_OFF_TEXT), "a load in flight is not a listener that is off");
  assert.doesNotMatch(html, /Open Server/);
});

test("the SSH off note tells the user that a paired phone keeps access until the core restarts, and how to revoke now", () => {
  // The loaded Off state is not rendered (static render runs no effects), so the sentence is pinned as the constant.
  assert.equal(bridge.SSH_OFF_RESTART_NOTE, "A phone that is already paired keeps access until the server core restarts: use Server → Stop server, then Connect. To remove a phone now, turn this back on and press Revoke.");
});

test("the Phone and browser group keeps its local rendering: the tabs and no Phone Talk switch", () => {
  const html = render(h(bridge.default), env({}));
  assert.match(html, /role="tab"[^>]*>Online</);
  assert.match(html, /role="tab"[^>]*>Offline</);
  assert.doesNotMatch(html, /Phone Talk over Tailscale/);
});
