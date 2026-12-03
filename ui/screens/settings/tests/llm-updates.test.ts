import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TEXT_TIERS, canEvaluate, decodeEval, decodeScan, decodeUpdate, decodeUpdates, evalSummary, isDecided, shouldAutoEvaluate, stderrText, STATUS_TEXT, type LlmEval, type LlmUpdate } from "../llm-updates-model.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const fx = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(HERE, "../../../../schema/http/fixtures/llm-updates", name), "utf8")) as Record<string, unknown>;

const side = (over: Record<string, unknown> = {}) => ({ model: "claude-sonnet-5-5", passRate: 1, meanScore: 0.9, medianMs: 1200, tokens: 5000, estimatedUsd: 0.21, ...over });
const done = (over: Record<string, unknown> = {}) => ({
  set: "small",
  baseline: side(),
  candidate: side({ model: "claude-haiku-5-5", estimatedUsd: 0.01 }),
  verdict: "same",
  sameCaseSet: true,
  changed: [],
  finishedAt: "2026-12-03T00:00:00.000Z",
  ...over,
});

test("decodeUpdates reads the real GET fixture", () => {
  const list = decodeUpdates(fx("get-kb-llm-updates-200.json").response);
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], {
    id: "model:claude-lyra-5-3", kind: "model", subject: "claude-lyra-5-3", installed: null, status: "dismissed",
    eval: null, detectedAt: 1796302244134, decidedAt: 1796302244135,
  });
  assert.equal(list[1].kind, "sdk");
  assert.equal(list[1].installed, "0.3.283");
  assert.equal(list[1].status, "new");
  assert.equal(list[1].decidedAt, null);
});

test("decodeUpdate reads the accepted fixtures of decide", () => {
  const model = decodeUpdate((fx("post-kb-llm-updates-id-decide-200-model.json").response as { update: unknown }).update);
  assert.equal(model?.status, "accepted");
  const sdk = decodeUpdate((fx("post-kb-llm-updates-id-decide-200-sdk.json").response as { update: unknown }).update);
  assert.equal(sdk?.kind, "sdk");
  assert.equal(sdk?.subject, "0.3.290");
});

test("decodeUpdates drops malformed rows and keeps the good ones", () => {
  const good = fx("get-kb-llm-updates-200.json").response as { updates: unknown[] };
  const bad = [
    null,
    "row",
    [],
    { ...good.updates[0] as object, id: "bogus" },
    { ...good.updates[0] as object, id: "model:" + "x".repeat(200) },
    { ...good.updates[0] as object, kind: "video" },
    { ...good.updates[0] as object, status: "approved" },
    { ...good.updates[0] as object, subject: "" },
    { ...good.updates[0] as object, subject: 7 },
  ];
  const out = decodeUpdates({ updates: [...bad, ...good.updates, ...bad] });
  assert.deepEqual(out.map((u) => u.id), ["model:claude-lyra-5-3", "sdk:0.3.293"]);
});

test("decodeUpdates caps the list at 200 and tolerates a wrong shape", () => {
  const row = (i: number) => ({ id: `model:claude-x-${i}`, kind: "model", subject: `claude-x-${i}`, status: "new", eval: null, detectedAt: i, decidedAt: null });
  assert.equal(decodeUpdates({ updates: Array.from({ length: 250 }, (_, i) => row(i)) }).length, 200);
  assert.deepEqual(decodeUpdates(null), []);
  assert.deepEqual(decodeUpdates({ updates: "nope" }), []);
});

test("decodeUpdate gives null for a negative or fractional time and keeps the row", () => {
  const u = decodeUpdate({ id: "sdk:1.2.0", kind: "sdk", subject: "1.2.0", status: "new", eval: null, detectedAt: -5, decidedAt: 1.5 });
  assert.equal(u?.detectedAt, null);
  assert.equal(u?.decidedAt, null);
});

test("subject text is cleaned: control and bidi characters are removed", () => {
  const u = decodeUpdate({ id: "model:claude-x-1", kind: "model", subject: "claude-x‮-1\n", status: "new" });
  assert.equal(u?.subject, "claude-x-1");
});

test("decodeScan reads the scan fixtures", () => {
  assert.deepEqual(decodeScan(fx("post-kb-llm-updates-scan-200-created.json").response), { created: 1, errors: [] });
  assert.deepEqual(decodeScan(fx("post-kb-llm-updates-scan-200-errors.json").response), { created: 1, errors: ["the model list"] });
  assert.deepEqual(decodeScan(fx("post-kb-llm-updates-scan-200.json").response), { created: 0, errors: [] });
  assert.deepEqual(decodeScan({ created: [], errors: { sdk: "x", models: 3 } }), { created: 0, errors: ["the Agent SDK registry"] });
  assert.deepEqual(decodeScan(undefined), { created: 0, errors: [] });
});

test("decodeEval keeps a finished comparison and drops junk changed rows", () => {
  const e = decodeEval(done({ changed: [{ id: "case-1", change: "worse" }, { change: "x" }, "no", { id: "case-2", change: "better" }] })) as Extract<LlmEval, { baseline: unknown }>;
  assert.equal(e.verdict, "same");
  assert.deepEqual(e.changed, [{ id: "case-1", change: "worse" }, { id: "case-2", change: "better" }]);
  assert.equal(e.candidate.model, "claude-haiku-5-5");
});

test("decodeEval reads a failure and nulls and unknown verdicts", () => {
  assert.deepEqual(decodeEval({ error: "the eval timed out", stderrTail: "boom" }), { error: "the eval timed out", stderrTail: "boom" });
  assert.deepEqual(decodeEval({ error: "x" }), { error: "x", stderrTail: null });
  assert.equal(decodeEval(null), null);
  assert.equal(decodeEval({ baseline: {} }), null, "no candidate: not readable");
  const e = decodeEval(done({ verdict: "maybe" })) as { verdict: unknown };
  assert.equal(e.verdict, null);
});

test("evalSummary: the plain sentence for a finished comparison", () => {
  assert.equal(
    evalSummary(decodeEval(done()) as LlmEval),
    "claude-haiku-5-5 passed 100% vs claude-sonnet-5-5 passed 100%; est. $0.01 vs $0.21; same quality.",
  );
});

test("evalSummary: better, worse, different case sets and nulls", () => {
  const s = (over: Record<string, unknown>) => evalSummary(decodeEval(done(over)) as LlmEval);
  assert.match(s({ verdict: "better" }) ?? "", /; better quality\.$/);
  assert.match(s({ verdict: "worse", candidate: side({ model: "claude-haiku-5-5", passRate: 0.6, estimatedUsd: 0.01 }) }) ?? "", /claude-haiku-5-5 passed 60%.*; lower quality\.$/);
  assert.match(s({ sameCaseSet: false }) ?? "", /different case sets\.$/);
  // No pass rate: no percentage is invented; no cost: the cost clause is left out.
  const nulls = s({ verdict: null, candidate: side({ model: null, passRate: null, estimatedUsd: null }), baseline: side({ estimatedUsd: null }) });
  assert.equal(nulls, "The candidate vs claude-sonnet-5-5 passed 100%.");
});

test("evalSummary: a failed evaluation and no evaluation", () => {
  assert.equal(evalSummary({ error: "the eval exited with code 1", stderrTail: null }), "The evaluation failed: the eval exited with code 1.");
  assert.equal(evalSummary(null), null);
});

test("statusText covers every status, and the tiers are the three text tiers", () => {
  assert.deepEqual(Object.keys(STATUS_TEXT).sort(), ["accepted", "dismissed", "evaluating", "failed", "new", "proposed"]);
  assert.deepEqual([...TEXT_TIERS], ["strong", "standard", "cheap"]);
});

test("shouldAutoEvaluate is a new model only", () => {
  const u = (kind: LlmUpdate["kind"], status: LlmUpdate["status"]) => ({ kind, status });
  assert.equal(shouldAutoEvaluate(u("model", "new")), true);
  assert.equal(shouldAutoEvaluate(u("sdk", "new")), false);
  for (const s of ["evaluating", "proposed", "failed", "accepted", "dismissed"] as const) assert.equal(shouldAutoEvaluate(u("model", s)), false, s);
});

test("stderrText keeps newlines and tabs, drops control characters, keeps the last 2000 characters", () => {
  assert.equal(stderrText("a\tb\nc\u0000d\u001b[31m\u007f\r\n"), "a\tb\ncd[31m\r\n");
  assert.equal(stderrText("   \n\u0007 "), null, "nothing left: null");
  assert.equal(stderrText(7), null);
  assert.equal(stderrText("x".repeat(2500) + "END")?.length, 2000);
  assert.ok(stderrText("x".repeat(2500) + "END")?.endsWith("END"));
});

test("canEvaluate offers a model that is new or failed, and isDecided is accepted or dismissed", () => {
  assert.equal(canEvaluate({ kind: "model", status: "failed" }), true);
  assert.equal(canEvaluate({ kind: "sdk", status: "new" }), false);
  assert.equal(isDecided({ status: "accepted" }), true);
  assert.equal(isDecided({ status: "proposed" }), false);
});
