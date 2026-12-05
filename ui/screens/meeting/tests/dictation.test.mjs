import { test } from "node:test";
import assert from "node:assert/strict";
import { createDictation } from "../dictation.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A host whose start and stop finish when the test says so, and a record of what the button showed. */
function rig({ startFails = null, stopFails = null } = {}) {
  const log = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const host = {
    available: true,
    start: () => { log.push("start"); return gate.then(() => { if (startFails) throw startFails; }); },
    stop: () => { log.push("stop"); return stopFails ? Promise.reject(stopFails) : Promise.resolve(); },
  };
  const events = { focus: () => log.push("focus"), onListening: (on) => log.push(on ? "listening" : "idle"), onError: (m) => { if (m !== null) log.push(`error: ${m}`); } };
  return { log, release, mic: createDictation(host, events) };
}

test("the button puts the focus in the message box, then starts Dictation; a second press stops it", async () => {
  const r = rig();
  r.mic.toggle();
  assert.deepEqual(r.log, ["focus", "listening", "start"], "the focus first: Dictation writes where the focus is");
  r.release();
  await tick();
  r.mic.toggle();
  await tick();
  assert.deepEqual(r.log.slice(3), ["idle", "stop"]);
});

test("a stop pressed while the start is still pending follows it, so Dictation is not left running", async () => {
  const r = rig();
  r.mic.toggle();
  r.mic.toggle();
  assert.deepEqual(r.log, ["focus", "listening", "start", "idle"], "the stop waits for the start");
  r.release();
  await tick();
  assert.deepEqual(r.log.slice(4), ["stop"]);
});

test("Dictation that cannot start clears the button and says where to turn it on", async () => {
  const r = rig({ startFails: "Dictation is turned off." });
  r.mic.toggle();
  r.release();
  await tick();
  assert.deepEqual(r.log.slice(3), ["idle", "error: Dictation is turned off. Check System Settings → Keyboard → Dictation."]);
  const plain = rig({ startFails: new Error("") });
  plain.mic.toggle();
  plain.release();
  await tick();
  assert.match(plain.log.at(-1), /^error: Dictation could not start\. Check System Settings/);
});

test("stop does nothing when Dictation is not running; when macOS ends it, only the button is cleared", async () => {
  const r = rig();
  r.mic.stop();
  r.mic.ended();
  assert.deepEqual(r.log, []);
  r.mic.toggle();
  r.release();
  await tick();
  r.mic.ended();
  assert.deepEqual(r.log.slice(3), ["idle"], "the host is not asked to stop what already ended");
  r.mic.stop();
  assert.deepEqual(r.log.slice(3), ["idle"]);
  const failing = rig({ stopFails: "busy" });
  failing.mic.toggle();
  failing.release();
  await tick();
  failing.mic.stop();
  await tick();
  assert.deepEqual(failing.log.slice(3), ["idle", "stop", "error: busy"]);
});
