import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./helpers.mjs";

const { createBusProofStore } = await load("bus-proof.ts");
const PROOF = "d4".repeat(32);
const status = (o = {}) => ({ state: "ready", trust: "spawned", url: "http://127.0.0.1:1", restarts: 0, pid: 1, ...o });
const tick = () => new Promise((r) => setTimeout(r, 5));

function make(initial, { reply = PROOF } = {}) {
  let st = initial;
  const ls = new Set();
  const calls = [];
  const store = createBusProofStore({
    invoke: async (cmd) => { calls.push(cmd); if (reply instanceof Error) throw reply; return reply; },
    getStatus: () => st,
    subscribeStatus: (l) => { ls.add(l); return () => ls.delete(l); },
    isHost: () => true,
  });
  return { store, calls, set: (s) => { st = s; for (const l of [...ls]) l(); } };
}

test("fetches the proof once for a spawned, ready core and serves it from memory", async () => {
  const { store, calls } = make(status());
  await tick();
  assert.equal(store.get("/kb/x"), PROOF);
  assert.deepEqual(calls, ["host_bus_proof"]);
});

test("never serves the proof for an adopted, pending or failed core, and drops it when trust is lost", async () => {
  const m = make(status());
  await tick();
  assert.equal(m.store.get("/kb/x"), PROOF);
  for (const s of [status({ trust: "adopted_unverified" }), status({ trust: "pending" }), status({ state: "restarting" }), null]) {
    m.set(s);
    assert.equal(m.store.get("/kb/x"), null);
  }
  const adopted = make(status({ trust: "adopted_unverified" }));
  await tick();
  assert.equal(adopted.calls.length, 0, "never even asked");
});

test("a malformed reply, a null reply or a host error yields no proof", async () => {
  for (const reply of ["nope", null, 5, new Error("denied")]) {
    const m = make(status(), { reply });
    await tick();
    assert.equal(m.store.get("/kb/x"), null);
  }
});

test("over SSH: only a connected, verified forward, and only to run the agent meeting or an Auto Task", async () => {
  // The real SSH status shape: state "ssh" (never "ready"), trust "ssh_forward", link + url.
  const ssh = (o = {}) => ({ mode: "ssh", state: "ssh", trust: "ssh_forward", link: "connected", url: "http://127.0.0.1:3500", restarts: 0, pid: null, ...o });
  const m = make(ssh());
  await tick();
  assert.deepEqual(m.calls, ["host_bus_proof"]);
  assert.equal(m.store.get("/kb/tasks/meeting.repo_status/run"), PROOF);
  assert.equal(m.store.get("/kb/tasks/meeting%2Erepo_status/run"), PROOF, "decoded like the core decodes it");
  // Tasks outside the allowlist (issues.implement runs through the desktop; Loop stages run only inside a Loop): closed.
  for (const p of ["/kb/tasks/plan.status/run", "/kb/tasks/review.code/run", "/kb/tasks/issues.from_notes/run"]) assert.equal(m.store.get(p), PROOF, `Auto Task ${p}`);
  for (const p of ["/kb/tasks/issues.implement/run", "/kb/tasks/loop.plan/run", "/kb/tasks/%E0/run",
    "/kb/issues/create", "/kb/loop/ship", "/host-api/pin", "/kb/self-heal/runs", "/kb/bus/claim", "/kb/tasks", "/kb/tasks/meeting.repo_status/run/extra"]) {
    assert.equal(m.store.get(p), null, p);
  }
  m.set(ssh({ link: "reconnecting" }));
  assert.equal(m.store.get("/kb/tasks/meeting.repo_status/run"), null, "a reconnecting forward's port may be someone else's");
  const hub = make({ ...ssh(), mode: "remote", state: "remote", trust: "remote_pinned" });
  await tick();
  assert.equal(hub.calls.length, 0, "a hub was never given this Mac's key");
});
