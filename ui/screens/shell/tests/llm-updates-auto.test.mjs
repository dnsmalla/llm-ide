// The LLM updates background job: one round (scan, list, evaluate new models one at a time) and the daily schedule.
// Fake deps: a fake clock (sleep advances it, nothing waits) and recorded timers the test fires by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./helpers.mjs";

const { runLlmUpdatesRound, startLlmUpdatesAuto, FIRST_MS, EVERY_MS, RETRY_MS, MAX_EVAL_MS, POLL_MS } = await load("llm-updates-auto.ts");

const row = (id, kind = "model", status = "new") => ({
  id, kind, subject: id.slice(id.indexOf(":") + 1), installed: null, detail: null, status, eval: null, detectedAt: 1, decidedAt: null,
});

// opts.polls: GET reads a row needs before it leaves `evaluating` (Infinity: never). opts.evalFail: id -> error code.
function fake(rows, opts = {}) {
  let clock = 0;
  const calls = [];
  const timers = [];
  const state = { rows: rows.map((r) => ({ ...r })), pending: new Map() };
  const tickPending = () => {
    for (const [id, left] of [...state.pending]) {
      const next = left - 1;
      const r = state.rows.find((x) => x.id === id);
      if (next <= 0) { r.status = "proposed"; state.pending.delete(id); } else state.pending.set(id, next);
    }
  };
  const d = {
    calls,
    timers,
    state,
    clock: () => clock,
    ready: () => opts.ready ?? true,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    after: (ms, fn) => {
      const t = { ms, fn, cancelled: false };
      timers.push(t);
      return () => { t.cancelled = true; };
    },
    request: async (method, path) => {
      calls.push(`${method} ${path}`);
      if (path === "/kb/llm-updates/scan") {
        if (opts.scanFails) throw new Error("network down");
        return { created: [], errors: {} };
      }
      if (method === "GET") {
        tickPending();
        return { updates: state.rows };
      }
      const m = /^\/kb\/llm-updates\/(.+)\/evaluate$/.exec(path);
      if (m) {
        const id = decodeURIComponent(m[1]);
        if (opts.evalFail?.[id]) throw Object.assign(new Error(opts.evalFail[id]), { code: opts.evalFail[id] });
        state.rows.find((r) => r.id === id).status = "evaluating";
        state.pending.set(id, opts.polls ?? 1);
        return { id, status: "evaluating" };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
  return d;
}

const evaluations = (d) => d.calls.filter((c) => c.startsWith("POST") && c.endsWith("/evaluate"));
const flush = () => new Promise((r) => setImmediate(r));

test("a round scans, then evaluates the new models one at a time, in list order", async () => {
  const d = fake([row("model:claude-a-1"), row("sdk:0.3.293", "sdk"), row("model:claude-b-1", "model", "proposed"), row("model:claude-c-1"), row("model:claude-d-1", "model", "failed")]);
  assert.equal(await runLlmUpdatesRound(d), "done");
  assert.deepEqual(d.calls.slice(0, 2), ["POST /kb/llm-updates/scan", "GET /kb/llm-updates"]);
  assert.deepEqual(evaluations(d), ["POST /kb/llm-updates/model%3Aclaude-a-1/evaluate", "POST /kb/llm-updates/model%3Aclaude-c-1/evaluate"]);
  // Each evaluation is awaited (a poll follows it) before the next one starts.
  const i = d.calls.indexOf(evaluations(d)[1]);
  assert.ok(d.calls.slice(0, i).filter((c) => c === "GET /kb/llm-updates").length >= 2);
  assert.equal(d.state.rows.find((r) => r.id === "model:claude-c-1").status, "proposed");
  assert.equal(d.state.rows.find((r) => r.id === "sdk:0.3.293").status, "new", "an SDK release is never evaluated or accepted");
});

test("EVAL_UNAVAILABLE stops the round: no other model is tried", async () => {
  const d = fake([row("model:claude-a-1"), row("model:claude-c-1")], { evalFail: { "model:claude-a-1": "EVAL_UNAVAILABLE" } });
  assert.equal(await runLlmUpdatesRound(d), "EVAL_UNAVAILABLE");
  assert.equal(evaluations(d).length, 1);
});

test("EVAL_BUSY stops the round: no other model is tried", async () => {
  const d = fake([row("model:claude-a-1"), row("model:claude-c-1")], { evalFail: { "model:claude-a-1": "EVAL_BUSY" } });
  assert.equal(await runLlmUpdatesRound(d), "EVAL_BUSY");
  assert.equal(evaluations(d).length, 1);
});

test("NOT_EVALUABLE skips only that model", async () => {
  const d = fake([row("model:claude-a-1"), row("model:claude-c-1")], { evalFail: { "model:claude-a-1": "NOT_EVALUABLE" } });
  assert.equal(await runLlmUpdatesRound(d), "done");
  assert.equal(evaluations(d).length, 2);
  assert.equal(d.state.rows.find((r) => r.id === "model:claude-c-1").status, "proposed");
});

test("a scan error does not stop the round", async () => {
  const d = fake([row("model:claude-a-1")], { scanFails: true });
  assert.equal(await runLlmUpdatesRound(d), "done");
  assert.equal(evaluations(d).length, 1);
});

test("a poll that never ends gives up after 70 minutes and moves on", async () => {
  const d = fake([row("model:claude-a-1"), row("model:claude-c-1")], { polls: Infinity });
  assert.equal(await runLlmUpdatesRound(d), "done");
  // Each wait ends at its own 70-minute limit, so the second model starts only after the first gave up.
  assert.equal(d.clock(), 2 * MAX_EVAL_MS);
  assert.equal(evaluations(d).length, 2);
  assert.equal(d.calls.filter((c) => c === "GET /kb/llm-updates").length, 1 + 2 * (MAX_EVAL_MS / POLL_MS));
});

test("a list that cannot be read ends the round without throwing", async () => {
  const d = fake([]);
  d.request = async () => { throw new Error("down"); };
  assert.equal(await runLlmUpdatesRound(d), "list-failed");
});

test("nothing runs without a spawned, signed-in core", async () => {
  const d = fake([row("model:claude-a-1")], { ready: false });
  assert.equal(await runLlmUpdatesRound(d), "not-ready");
  assert.deepEqual(d.calls, []);
  const stop = startLlmUpdatesAuto(d);
  await d.timers[0].fn();
  await flush();
  assert.deepEqual(d.calls, [], "the timer fired but made no request");
  assert.equal(d.timers[1].ms, RETRY_MS, "looks again later, not a day later");
  stop();
});

test("the first round runs after a minute, then every 24 hours; stop cancels the pending check", async () => {
  const d = fake([row("model:claude-a-1")]);
  const stop = startLlmUpdatesAuto(d);
  assert.equal(d.timers.length, 1);
  assert.equal(d.timers[0].ms, FIRST_MS);
  d.timers[0].fn();
  await flush();
  assert.equal(evaluations(d).length, 1);
  assert.equal(d.timers[1].ms, EVERY_MS);
  stop();
  assert.equal(d.timers[1].cancelled, true);
});

test("the timer never throws out, even when a round fails", async () => {
  const d = fake([]);
  d.request = async () => { throw new Error("down"); };
  const stop = startLlmUpdatesAuto(d);
  d.timers[0].fn();
  await flush();
  assert.equal(d.timers.length, 2, "the next check is still scheduled");
  assert.equal(d.timers[1].ms, EVERY_MS);
  stop();
});
