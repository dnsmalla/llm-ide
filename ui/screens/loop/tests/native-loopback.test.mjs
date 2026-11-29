import { test } from "node:test";
import assert from "node:assert/strict";
import * as lb from "../native/loopback.ts";
import { runStatusCode } from "../native/runner.ts";

const st = (id, over = {}) => ({ id, name: id, kind: "shellCommand", order: 0, enabled: true, severity: "blocking", allowsRepair: true, runOnce: false, skillId: null, ...over });
const sk = (id, skillId, over = {}) => st(id, { kind: "skill", skillId, ...over });
const ids = (list) => list.map((s) => s.id);

test("loopbackGroups: Factory shape", () => {
  const groups = lb.loopbackGroups([
    st("setup", { runOnce: true }), sk("plan", "skills/writing-plans"), sk("impl", "skills/test-driven-development"),
    st("sv"), st("v"), sk("tg", "skills/test-gap-writer", { severity: "advisory" }), sk("dr", "skills/doc-writer"),
    sk("rv", "skills/factory-review"), st("gate", { kind: "artifactCheck" }),
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(ids(groups[0].codeStages), ["impl"]);
  assert.deepEqual(groups[0].verifyIds, ["sv", "v"]);
  assert.equal(groups[0].closerId, "v");
});

test("loopbackGroups: Refactoring shape", () => {
  const groups = lb.loopbackGroups([
    sk("tw", "skills/test-gap-writer"), st("tb"), sk("apply", "skills/refactor-apply"), sk("conform", "skills/refactor-conform"),
    st("t"), st("ledger", { kind: "testMap" }),
  ]);
  assert.equal(groups.length, 2);
  assert.deepEqual(ids(groups[0].codeStages), ["tw"]);
  assert.equal(groups[0].closerId, "tb");
  assert.deepEqual(ids(groups[1].codeStages), ["apply", "conform"]);
  assert.equal(groups[1].closerId, "t");
});

test("loopbackGroups: not verifies", () => {
  const code = sk("impl", "skills/test-driven-development");
  assert.equal(lb.loopbackGroups([code, st("a", { severity: "advisory" })]).length, 0);
  assert.equal(lb.loopbackGroups([code, st("o", { runOnce: true })]).length, 0);
  assert.equal(lb.loopbackGroups([code, st("g", { kind: "artifactCheck" })]).length, 0);
  assert.equal(lb.isCodeWritingStage(sk("x", "skills/test-driven-development", { reviewAfter: false })), false);
  assert.equal(lb.isCodeWritingStage(st("s", { reviewAfter: true })), false);
  assert.equal(lb.loopbackGroups([sk("x", "skills/test-driven-development", { reviewAfter: false }), st("v")]).length, 0);
});

test("groupOfVerify / groupOfCode", () => {
  const groups = lb.loopbackGroups([sk("plan", "skills/writing-plans"), sk("impl", "skills/test-driven-development"), st("sv"), st("v")]);
  assert.equal(lb.groupOfVerify(groups, "sv"), groups[0]);
  assert.equal(lb.groupOfVerify(groups, "v"), groups[0]);
  assert.equal(lb.groupOfCode(groups, "impl"), groups[0]);
  assert.equal(lb.groupOfCode(groups, "plan"), null);
  assert.equal(lb.groupOfVerify(groups, "plan"), null);
});

test("findingsText", () => {
  const entries = [{ round: 1, source: "tests", text: "boom" }, { round: 2, source: "review", text: "fix x" }];
  assert.equal(lb.findingsText(entries), "Round 1 (tests)\nboom\n\nRound 2 (review)\nfix x");
  const cut = lb.findingsText(entries, 30);
  assert.ok(cut.startsWith("…") && cut.endsWith("fix x") && cut.length <= 30);
});

test("stoppedSummary and failureSignature", () => {
  assert.equal(lb.stoppedSummary(3, "tests"), "Stopped after 3 rounds: tests still failing");
  assert.equal(lb.stoppedSummary(1, "review"), "Stopped after 1 round: review still requests changes");
  assert.equal(lb.stoppedSummary(2, "tests", true), "Stopped after 2 rounds: tests still failing (no change since the previous round)");
  assert.equal(lb.failureSignature("tests", "  boom "), "tests:boom");
  assert.equal(lb.failureSignature("tests", "ran 3 in 12ms at 10:41:07"), lb.failureSignature("tests", "ran 4 in 15ms at 10:42:09"));
  const head = "setup ".repeat(400);
  assert.notEqual(lb.failureSignature("tests", `${head}FAIL a`), lb.failureSignature("tests", `${head}FAIL b`));
  assert.equal(lb.failureSignature("tests", `${head}took 12 ms`), lb.failureSignature("tests", `${head}took 345 ms`));
});

test("loopbackRecord and loopbackLogLine", () => {
  assert.deepEqual(lb.loopbackRecord(undefined), {});
  const rec = lb.loopbackRecord({ rounds: 3, maxRounds: 3, reason: "tests", findings: "x".repeat(5000), stopped: true });
  assert.equal(rec.loopback.findings.length, 4000);
  assert.match(lb.loopbackLogLine({ rounds: 3, maxRounds: 3, reason: "tests", findings: "", stopped: true }), /3 of 3/);
});

test("runStatusCode with stoppedAtLimit", () => {
  assert.equal(runStatusCode({ passed: false, stoppedAtLimit: true }), "stopped.limit");
  assert.equal(runStatusCode({ passed: false, stoppedAtLimit: true, cancelled: true }), "aborted");
  assert.equal(runStatusCode({ passed: false, stoppedAtLimit: true, awaitingReview: true }), "awaiting_review");
  assert.equal(runStatusCode({ passed: false }), "failed");
});

test("headAndTail keeps the end of long output, where a test run prints what failed", async () => {
  const { headAndTail } = await import("../native/loopback.ts");
  assert.equal(headAndTail("short", 100), "short");
  const out = `$ pytest\n${"collecting noise\n".repeat(5000)}FAILED tests/test_tax.py::test_jp - assert 0.12 == 0.1\n1 failed, 40 passed`;
  const cut = headAndTail(out, 12_000);
  assert.ok(cut.startsWith("$ pytest\n"), "the command stays");
  assert.ok(cut.endsWith("FAILED tests/test_tax.py::test_jp - assert 0.12 == 0.1\n1 failed, 40 passed"), "the failure and summary stay");
  assert.match(cut, /… \[\d+ characters of output omitted here; the end of the output follows\] …/);
  assert.ok(cut.length < 12_200);
});

test("changesCode: only the loop's own folders are not a change to the project", () => {
  assert.equal(lb.changesCode(null), null);
  assert.equal(lb.changesCode([]), false);
  assert.equal(lb.changesCode([".factory/PLAN.md", "./.factory/RUN.json", "src/.Factory/x", "system/loop/a.json", "llm-doc/loop/test/t.md", "llm-doc/loop/runs/r.md"]), false);
  assert.equal(lb.changesCode(["system/app.py"]), true, "a project's own system/ folder is code");
  assert.equal(lb.changesCode(["llm-doc/loop/refactor/plan.md"]), true, "refactor notes are a real change, as in the host rule");
  assert.equal(lb.changesCode(["system/loopback.py"]), true, "whole segments only");
  assert.equal(lb.changesCode([".factory/PLAN.md", "smart_input/tests/test_data_cleaning.py"]), true);
  assert.equal(lb.changesCode(["systematic.py"]), true, "a name that only starts like a bookkeeping folder is code");
  assert.match(lb.unchangedSummary(), /changed no code and the tests fail/);
});
