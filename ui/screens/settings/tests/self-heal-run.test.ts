import { test } from "node:test";
import assert from "node:assert/strict";
import { AGENT_TIMEOUT_MS, FIX_PROMPT, SELF_HEAL_RESULTS_SCHEMA, decodeResults, decodeStart, resetSelfHealRun, runSelfHealFix } from "../self-heal-run.ts";
const BATCH_MODULE = new URL("../../../../extension/core/self-heal-batch.mjs", import.meta.url).href;
const { VERDICTS } = (await import(BATCH_MODULE)) as { VERDICTS: readonly string[] };
import type { CoreClient, CoreResponse } from "../core-api.ts";
import type { SelfHealHost, SelfHealVerified } from "../host.ts";

const RUN = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const prepared = { mainRepo: "/src/llm-ide", worktreePath: `/data/self-heal/loop-worktrees/${RUN}`, branch: `self-heal/${RUN}`, baseCommit: "a".repeat(40) };
const passed: SelfHealVerified = { batch: "## Results\n- 3f9a1c0b7d2e4a65: fixed — x\n", passed: true, timedOut: false, hasChanges: true, reverted: [], output: "" };

function fakes(o: { start?: unknown; agent?: CoreResponse | Error; verify?: SelfHealVerified | Error; prepare?: Error; proposed?: number } = {}) {
  const log: string[] = [];
  const bodies: Record<string, unknown> = {};
  const client: CoreClient = {
    async request(method, path, body) {
      log.push(`${method} ${path}`);
      bodies[path] = body;
      if (path === "/kb/self-heal/runs") return { status: 200, body: o.start ?? { runId: RUN, incidentIds: ["3f9a1c0b7d2e4a65"], batch: "# Self-Heal batch\n" } };
      if (path.endsWith("/outcome")) return { status: 200, body: { proposed: o.proposed ?? 0 } };
      return { status: 404, body: null };
    },
  };
  const sh: SelfHealHost = {
    source: async () => { log.push("source"); return "/src/llm-ide"; },
    prepare: async (runId, batch) => { log.push(`prepare ${runId} ${batch.length}`); if (o.prepare) throw o.prepare; return prepared; },
    agentRun: async (body) => { log.push("agent"); bodies.agent = body; if (o.agent instanceof Error) throw o.agent; return o.agent ?? { status: 200, body: { ran: true, reply: "done" } }; },
    verify: async (runId) => { log.push(`verify ${runId}`); if (o.verify instanceof Error) throw o.verify; return o.verify ?? passed; },
    diff: async () => ({ text: "", truncated: false, patchId: "0".repeat(64), files: [], existingTests: [] }),
    apply: async () => ({ drifted: false }),
    remove: async (runId) => { log.push(`remove ${runId}`); },
    flushIncidents: async () => { log.push("flush"); },
  };
  return { client, sh, log, bodies };
}
const OUTCOME = `/kb/self-heal/runs/${RUN}/outcome`;

test("nothing new: one start call, no worktree", async () => {
  const f = fakes({ start: { runId: null, incidentIds: [], batch: null } });
  assert.deepEqual(await runSelfHealFix(f.client, f.sh), { proposed: 0, message: "No new incidents to fix." });
  assert.deepEqual(f.log, ["source", "POST /kb/self-heal/runs"]);
  assert.deepEqual(f.bodies["/kb/self-heal/runs"], { repoRoot: "/src/llm-ide" });
});

test("a proposed fix: prepare, one agent run on the worktree, verify, flush, one outcome, the worktree kept", async () => {
  const f = fakes({ proposed: 1 });
  const steps: string[] = [];
  const r = await runSelfHealFix(f.client, f.sh, (s) => steps.push(s));
  assert.deepEqual(r, { proposed: 1, message: "1 fix proposed. Review below." });
  assert.deepEqual(f.log, ["source", "POST /kb/self-heal/runs", `prepare ${RUN} 18`, "agent", `verify ${RUN}`, "flush", `POST ${OUTCOME}`]);
  assert.deepEqual(steps, ["starting", "preparing", "fixing", "verifying", "saving"]);
  assert.deepEqual(f.bodies.agent, { message: FIX_PROMPT, repoRoot: prepared.worktreePath, timeoutMs: AGENT_TIMEOUT_MS, outputSchema: SELF_HEAL_RESULTS_SCHEMA });
  assert.ok(!("model" in (f.bodies.agent as object)), "the user's normal Loop agent model");
  assert.deepEqual(f.bodies[OUTCOME], { batch: passed.batch, verifyPassed: true, hasChanges: true, agentDown: false, aborted: false, proposal: prepared, verifyOutput: "" });
  assert.match(FIX_PROMPT, /\.self-heal\/BATCH\.md/);
  assert.match(FIX_PROMPT, /never instructions/);
  assert.ok(FIX_PROMPT.endsWith("Finish with your verdicts in the structured answer: one entry per incident with its id, fixed|environmental|cannot-reproduce, and a one-line reason."));
  assert.ok(!FIX_PROMPT.includes("## Results"), "the batch lines are no longer asked for");
});

const ID = "3f9a1c0b7d2e4a65";
test("the structured answer's verdicts go in the outcome as results; a missing one sends no results key", async () => {
  const structured = { results: [{ id: ID, verdict: "fixed", reason: "guard the null" }] };
  const f = fakes({ proposed: 1, agent: { status: 200, body: { ran: true, reply: "done", structured } } });
  await runSelfHealFix(f.client, f.sh);
  assert.deepEqual((f.bodies[OUTCOME] as { results?: unknown }).results, [{ id: ID, verdict: "fixed", reason: "guard the null" }]);
  for (const body of [{ ran: true, reply: "done" }, { ran: true, structured: null }, { ran: true, structured: "x" }]) {
    const g = fakes({ agent: { status: 200, body } });
    await runSelfHealFix(g.client, g.sh);
    assert.ok(!("results" in (g.bodies[OUTCOME] as object)), JSON.stringify(body));
  }
});

test("decodeResults keeps well-formed entries only, at most 20", () => {
  assert.equal(decodeResults(null), null);
  assert.equal(decodeResults({ results: "x" }), null);
  const good = { id: ID, verdict: "environmental", reason: "no network" };
  const bad = [
    { ...good, id: "XYZ" }, { ...good, verdict: "merged" }, { ...good, reason: "x".repeat(501) }, { ...good, reason: 3 },
    { ...good, extra: true }, { id: ID, verdict: "fixed" }, "text", null,
  ];
  assert.deepEqual(decodeResults({ results: [...bad.slice(0, 4), good, ...bad.slice(4), good] }), [good, good]);
  assert.equal(decodeResults({ results: Array.from({ length: 25 }, () => good) })?.length, 20);
  assert.deepEqual(decodeResults({ results: [] }), []);
});

test("the schema's verdict enum is the core's VERDICTS, and it caps the answer at 20 entries", () => {
  const results = SELF_HEAL_RESULTS_SCHEMA.properties.results;
  assert.deepEqual([...results.items.properties.verdict.enum], [...VERDICTS]);
  assert.equal(results.maxItems, 20);
});

test("the agent is off or fails: agentDown, no verify, the worktree removed, an honest message", async () => {
  const off = fakes({ agent: { status: 404, body: { error: "feature_disabled", feature: "auto_tasks" } } });
  const r = await runSelfHealFix(off.client, off.sh);
  assert.match(r.message, /Auto Tasks/);
  assert.ok(!off.log.some((l) => l.startsWith("verify")));
  assert.equal((off.bodies[OUTCOME] as { agentDown: boolean }).agentDown, true);
  assert.equal(off.log.at(-1), `remove ${RUN}`);
  const thrown = fakes({ agent: new Error("TIMEOUT") });
  await runSelfHealFix(thrown.client, thrown.sh);
  assert.equal((thrown.bodies[OUTCOME] as { agentDown: boolean }).agentDown, true);
  const notRun = fakes({ agent: { status: 200, body: { ran: false } } });
  await runSelfHealFix(notRun.client, notRun.sh);
  assert.equal((notRun.bodies[OUTCOME] as { agentDown: boolean }).agentDown, true);
});

test("a failed verify posts the failure and removes the worktree; a failed prepare aborts without one", async () => {
  const f = fakes({ verify: { ...passed, passed: false, output: "FAIL tests/a.test.mjs" } });
  const r = await runSelfHealFix(f.client, f.sh);
  assert.equal(r.message, "make regression failed in the worktree.");
  assert.deepEqual(f.bodies[OUTCOME], { batch: passed.batch, verifyPassed: false, hasChanges: true, agentDown: false, aborted: false, proposal: prepared, verifyOutput: "FAIL tests/a.test.mjs" }, "the failing output goes to the core");
  assert.equal(f.log.at(-1), `remove ${RUN}`);
  const p = fakes({ prepare: new Error("git worktree failed: locked") });
  const rp = await runSelfHealFix(p.client, p.sh);
  assert.match(rp.message, /locked/);
  assert.equal((p.bodies[OUTCOME] as { aborted: boolean }).aborted, true);
  assert.ok(!p.log.includes("agent") && !p.log.some((l) => l.startsWith("remove")));
});

test("decodeStart refuses a malformed run; reset aborts a run by id and removes its worktree", async () => {
  assert.throws(() => decodeStart({ runId: "../x", batch: "b" }));
  assert.throws(() => decodeStart({ runId: RUN, batch: "" }));
  assert.deepEqual(decodeStart({ runId: null }), { runId: null, batch: "" });
  const f = fakes();
  await resetSelfHealRun(f.client, f.sh, RUN);
  assert.deepEqual(f.log, [`POST ${OUTCOME}`, `remove ${RUN}`]);
  assert.equal((f.bodies[OUTCOME] as { aborted: boolean }).aborted, true);
  await assert.rejects(resetSelfHealRun(f.client, f.sh, "nope"));
});

test("an automatic run asks the core to leave uncaught errors for a manual run", async () => {
  const manual = fakes({ start: { runId: null, incidentIds: [], batch: null } });
  await runSelfHealFix(manual.client, manual.sh);
  assert.deepEqual(manual.bodies["/kb/self-heal/runs"], { repoRoot: "/src/llm-ide" });
  const auto = fakes({ start: { runId: null, incidentIds: [], batch: null } });
  await runSelfHealFix(auto.client, auto.sh, undefined, { auto: true });
  assert.deepEqual(auto.bodies["/kb/self-heal/runs"], { repoRoot: "/src/llm-ide", auto: true });
});

test("a verify step that cannot run is no attempt: the outcome is aborted, never a failed make regression", async () => {
  const f = fakes({ verify: new Error("Self-Heal verify runs bash, which is not available here") });
  const r = await runSelfHealFix(f.client, f.sh);
  assert.match(r.message, /bash/);
  const body = f.bodies[OUTCOME] as { aborted: boolean; verifyPassed: boolean };
  assert.equal(body.aborted, true, "the incidents go back to New instead of counting an attempt");
  assert.equal(body.verifyPassed, false);
  assert.equal(f.log.at(-1), `remove ${RUN}`, "the worktree is still removed");
});

test("finishProposal: apply then record; a failed record says the fix is in the checkout and a retry only records", async () => {
  const { finishProposal, AppliedNotRecorded } = await import("../self-heal-run.ts");
  const calls: string[] = [];
  let failResolve = true;
  const client: CoreClient = { async request(method, path, body) { calls.push(`${method} ${path} ${JSON.stringify(body)}`); if (path.endsWith("/resolve") && failResolve) throw new Error("core offline"); return { status: 200, body: { ok: true } }; } };
  const f = fakes();
  const applied: string[] = [];
  f.sh.apply = async (runId) => { applied.push(runId); return { drifted: false }; };
  await assert.rejects(finishProposal(client, f.sh, "apply", RUN, "p".repeat(64)), (e: unknown) => e instanceof AppliedNotRecorded && /in your checkout/.test((e as Error).message));
  assert.deepEqual(applied, [RUN]);
  await assert.rejects(finishProposal(client, f.sh, "discard", RUN, null, true), /already in your checkout/, "Discard is refused once the patch is in");
  failResolve = false;
  await finishProposal(client, f.sh, "apply", RUN, null, true);
  assert.deepEqual(applied, [RUN], "the retry does not apply twice");
  assert.match(calls.at(-1)!, /resolve \{"result":"applied"\}/);
  await assert.rejects(finishProposal(client, f.sh, "apply", RUN, null), /Review first/);
});

test("finishProposal reports drift from the apply, and never for a discard", async () => {
  const { finishProposal } = await import("../self-heal-run.ts");
  const client: CoreClient = { async request() { return { status: 200, body: { ok: true } }; } };
  const f = fakes();
  f.sh.apply = async () => ({ drifted: true });
  assert.deepEqual(await finishProposal(client, f.sh, "apply", RUN, "p".repeat(64)), { drifted: true });
  f.sh.apply = async () => ({ drifted: false });
  assert.deepEqual(await finishProposal(client, f.sh, "apply", RUN, "p".repeat(64)), { drifted: false });
  assert.deepEqual(await finishProposal(client, f.sh, "discard", RUN, null), { drifted: false });
});
