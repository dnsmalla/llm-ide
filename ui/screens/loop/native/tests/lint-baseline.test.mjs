import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createStageDeps, runBaselineCheck, isLintFindingsRun } from "../stage-exec.ts";
import { lintOf, lintSpecOf } from "../lint.ts";
import { countLintFindings, lintBaseline, lintExistingNote, newLintFindings } from "../lint-baseline.ts";
import { FACTORY_DEFAULT_KEY, FACTORY_IMPLEMENT_SKILL, FACTORY_TEMPLATE } from "../factory.ts";

// A fake run: `repo.dirty` is the set of uncommitted paths; the host and the core answer from it like git would.
// `lints` maps a stage id to what its plain run returns; a fixer run is answered from `fixTouches` / `fixClears`.
function fakeRun(options = {}) {
  const repo = { dirty: new Set(options.dirty ?? []), lintClean: options.lintClean ?? false, fixClears: options.fixClears ?? true, fixTouches: options.fixTouches ?? ["src/app.py"] };
  const hostCalls = [];
  const coreCalls = [];
  const logs = [];
  const host = async (command, args = {}) => {
    hostCalls.push({ command, args });
    if (command === "loop_changed_paths") return [...repo.dirty];
    if (command === "loop_revert_paths") {
      if (options.revertThrows) throw new Error("untracked directory");
      for (const p of args.paths) repo.dirty.delete(p);
      return null;
    }
    if (command === "loop_worktree_checkpoint") return options.checkpoint ?? "tree-after-baseline";
    if (command === "loop_worktree_diff") return { files: options.implementFiles ?? [] };
    if (command === "loop_run_stage") {
      if (args.fix === true) {
        if (options.fixThrows) throw new Error("host refused the fix");
        for (const p of repo.fixTouches) repo.dirty.add(p);
        if (repo.fixClears) repo.lintClean = true;
        return { exitCode: 1, stdout: "Found 1 error (1 fixed, 0 remaining).", stderr: "", timedOut: false, cancelled: false };
      }
      if (args.stageId === "s-lint") {
        if (options.lintExit !== undefined && !repo.lintClean) return { exitCode: options.lintExit, stdout: "boom", stderr: "", timedOut: false, cancelled: false };
        return repo.lintClean ? { exitCode: 0, stdout: "All checks passed!", stderr: "", timedOut: false, cancelled: false }
          : { exitCode: 1, stdout: "src/app.py:3:1: W293 Blank line contains whitespace\nsrc/app.py:1:1: I001 Import block is un-sorted", stderr: "", timedOut: false, cancelled: false };
      }
      if (args.stageId === "s-lint2") {
        return { exitCode: 1, stdout: "lib/util.py:2:1: F401 unused import", stderr: "", timedOut: false, cancelled: false };
      }
      if (args.stageId === "s-clippy") return { exitCode: 101, stdout: "error[E0432]: unresolved import", stderr: "", timedOut: false, cancelled: false };
      if (args.stageId === "s-test") return { exitCode: options.testExit ?? 0, stdout: options.testExit ? "1 failed" : "ok", stderr: "", timedOut: false, cancelled: false };
    }
    throw new Error(`unexpected host call ${command}`);
  };
  const core = async (path, opts) => { coreCalls.push({ path, body: opts?.body }); return { committed: true }; };
  const ctx = {
    projectRoot: "/p", runId: "run1", runRoot: "/p/system/loop-worktrees/run1", fs: {},
    host, core: { request: core }, log: (line) => logs.push(line),
    approvalToken: async (stage) => `tok-${stage.id}`, isCancelled: () => options.cancelled === true, markCancelled() {},
  };
  return { ctx, repo, hostCalls, coreCalls, logs };
}
const lintStage = { id: "s-lint", name: "Lint", kind: "shellCommand", command: "ruff check .", timeoutSeconds: null };
const lintStage2 = { id: "s-lint2", name: "Lint util", kind: "shellCommand", command: "ruff check lib", timeoutSeconds: null };
const testStage = { id: "s-test", name: "Tests", kind: "shellCommand", command: "pytest -q", timeoutSeconds: null };
const loop = { id: "l1", defaultKey: FACTORY_DEFAULT_KEY, config: { protectedPathPolicy: "revert", extraProtectedGlobs: [] }, scopeGlobs: [] };
const pick = (spec) => (spec === null ? null : { tool: spec.tool, fixable: spec.fixable });

test("lintOf classifies known linters and refuses compound, background or non-lint commands", () => {
  assert.deepEqual(pick(lintOf("ruff check .")), { tool: "ruff check", fixable: true });
  assert.deepEqual(pick(lintOf("uv run ruff check src")), { tool: "ruff check", fixable: true }, "a wrapper prefix is stripped");
  assert.deepEqual(pick(lintOf("ruff format --check .")), { tool: "ruff format", fixable: true });
  assert.equal(lintOf("ruff format ."), null, "a formatter that writes is not a lint check");
  assert.deepEqual(pick(lintOf("flake8 .")), { tool: "flake8", fixable: false }, "lint with no auto-fixer");
  assert.deepEqual(pick(lintOf("cargo fmt --all -- --check")), { tool: "cargo fmt", fixable: true });
  assert.deepEqual(pick(lintOf("prettier --check src")), { tool: "prettier", fixable: true });
  assert.deepEqual(pick(lintOf("golangci-lint run ./...")), { tool: "golangci-lint", fixable: true });
  assert.deepEqual(lintOf("ruff check .").findingsExit, [1]);
  assert.equal(lintOf("ruff check . && pytest"), null, "a compound command is never a linter");
  assert.equal(lintOf("ruff check . | tee out.txt"), null);
  assert.equal(lintOf("ruff check . & pytest"), null, "a background & is never a linter");
  assert.equal(lintOf("pytest -q"), null);
  assert.equal(lintOf(null), null);
  assert.equal(lintSpecOf("ruff check .").match[1], "check");
});

test("JS and Rust classify the same shared cases (lint-parity-cases.json)", () => {
  const cases = JSON.parse(fs.readFileSync(new URL("../lint-parity-cases.json", import.meta.url), "utf8")).cases;
  for (const c of cases) {
    const got = lintOf(c.command);
    if (c.tool === null) assert.equal(got, null, c.command);
    else assert.deepEqual(pick(got), { tool: c.tool, fixable: c.fixable }, c.command);
  }
});

test("a findings exit is lint red; timeout, not-found, signal and cancel are not", () => {
  const exit = [1];
  assert.equal(isLintFindingsRun({ ok: false, output: "", exitCode: 1 }, exit), true);
  assert.equal(isLintFindingsRun({ ok: false, output: "", exitCode: 127 }, exit), false, "not found");
  assert.equal(isLintFindingsRun({ ok: false, output: "", exitCode: 126 }, exit), false, "not executable");
  assert.equal(isLintFindingsRun({ ok: false, output: "", exitCode: null }, exit), false, "signal or crash");
  assert.equal(isLintFindingsRun({ ok: false, output: "", exitCode: 1, timedOut: true }, exit), false, "timeout");
  assert.equal(isLintFindingsRun({ ok: false, output: "", exitCode: 1, cancelled: true }, exit), false, "cancel");
});

const RED = "src/app.py:3:1: W293 Blank line contains whitespace\nsrc/app.py:1:1: I001 Import block is un-sorted";

test("findings are compared by file and message, not line: old ones moved by an edit, a rename or a move are not new", () => {
  assert.equal(countLintFindings(RED + "\nFound 2 errors."), 2);
  assert.equal(countLintFindings("error: something odd\nsecond line"), 2, "unknown format counts the non-blank lines");
  const before = lintBaseline(RED);
  assert.deepEqual(newLintFindings(before, "src/app.py:9:1: W293 Blank line contains whitespace\nsrc/app.py:1:1: I001 Import block is un-sorted"), { fresh: [], existing: 2 });
  assert.deepEqual(newLintFindings(before, RED + "\nsrc/app.py:20:1: W293 Blank line contains whitespace\nsrc/new.py:2:5: F401 unused import"),
    { fresh: ["src/app.py:20:1: W293 Blank line contains whitespace", "src/new.py:2:5: F401 unused import"], existing: 2 }, "a second W293 in the file is new");
  assert.deepEqual(newLintFindings(before, RED.replaceAll("src/app.py", "lib/app.py")), { fresh: [], existing: 2 }, "a renamed file keeps its old findings");
  const two = lintBaseline("a.py:1:1: W293 Blank line contains whitespace\nb.py:1:1: E501 Line too long (120 > 100)");
  assert.deepEqual(newLintFindings(two, "b.py:1:1: E501 Line too long (120 > 100)\nb.py:5:1: W293 Blank line contains whitespace\na.py:9:1: E501 Line too long (101 > 100)").fresh,
    ["b.py:5:1: W293 Blank line contains whitespace", "a.py:9:1: E501 Line too long (101 > 100)"], "a file still in the output lends nothing to another");
  assert.deepEqual(newLintFindings(before, "\u001b[1msrc/app.py\u001b[0m:3:1: W293 Blank line contains whitespace\nsrc/app.py:1:1: I001 Import block is un-sorted"), { fresh: [], existing: 2 }, "colours do not matter");
  assert.equal(lintExistingNote(1), "Lint: 1 existing finding left as it was; only new ones fail the run.");
  assert.equal(lintExistingNote(89), "Lint: 89 existing findings left as they were; only new ones fail the run.");
});

test("TypeScript and ESLint output are read finding by finding; another format line by line", () => {
  const tsc = "src/a.ts(3,1): error TS2304: Cannot find name 'x'.";
  assert.deepEqual(newLintFindings(lintBaseline(tsc), tsc.replace("(3,1)", "(9,4)")), { fresh: [], existing: 1 });
  assert.equal(newLintFindings(lintBaseline(tsc), `${tsc}\nsrc/b.ts(1,1): error TS2304: Cannot find name 'y'.`).fresh.length, 1);
  const stylish = "/r/src/a.js\n  3:1  error  'x' is not defined  no-undef\n\n✖ 1 problem (1 error, 0 warnings)";
  const later = "/r/src/a.js\n  7:1  error  'x' is not defined  no-undef\n\n/r/src/b.js\n  1:1  error  'y' is not defined  no-undef\n\n✖ 2 problems (2 errors, 0 warnings)";
  assert.deepEqual(newLintFindings(lintBaseline(stylish), later).fresh, ["/r/src/b.js: 1:1  error  'y' is not defined  no-undef"], "the agent is told the file");
  const odd = lintBaseline("WARN one thing\nWARN another thing");
  assert.equal(odd.located, false);
  assert.deepEqual(newLintFindings(odd, "WARN another thing\nWARN one thing"), { fresh: [], existing: 2 });
  assert.deepEqual(newLintFindings(odd, "WARN one thing\nWARN a new thing"), { fresh: ["WARN a new thing"], existing: 1 }, "a swapped line is not hidden by the count");
});

test("a lint that fails before the change is recorded, never auto-fixed, committed or handed to the agent", async () => {
  const run = fakeRun();
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
  assert.equal(r.ok, true, "the run carries on");
  assert.equal(run.hostCalls.filter((c) => c.args?.fix === true).length, 0, "no fixer");
  assert.deepEqual(run.coreCalls, [], "no style commit");
  assert.equal(halt.lintBefore.get("s-lint").total, 2);
  assert.ok(run.logs.includes("Lint: 2 existing findings left as they were; only new ones fail the run."));
});

test("after the baseline, a lint stage fails only on findings this run added, and says which", async () => {
  const run = fakeRun();
  const deps = createStageDeps(run.ctx, loop);
  await deps.baselineCheck([lintStage]);
  const same = await deps.runStage(lintStage, []);
  assert.equal(same.ok, true, same.output);
  assert.equal(same.output, "Lint: no new findings (2 existing left as they were).");
  const added = fakeRun();
  const deps2 = createStageDeps(added.ctx, loop);
  await deps2.baselineCheck([lintStage]);
  added.ctx.host = ((host) => async (command, args) => command === "loop_run_stage" && args.stageId === "s-lint"
    ? { exitCode: 1, stdout: RED + "\nsrc/feature.py:4:1: F401 unused import", stderr: "", timedOut: false, cancelled: false } : host(command, args))(added.ctx.host);
  assert.equal((await createStageDeps(added.ctx, loop).runStage(lintStage, [])).ok, false, "without a baseline a red lint is plainly red");
  const judged = await deps2.runStage(lintStage, []);
  assert.equal(judged.ok, false);
  assert.match(judged.output, /^Lint: 1 new finding from this run; fix only these \(the 2 existing ones are not this run's\):\nsrc\/feature\.py:4:1: F401 unused import$/);
});

test("a red test stops the baseline as before", async () => {
  const run = fakeRun({ testExit: 1 });
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage, testStage]);
  assert.equal(r.ok, false);
  assert.equal(r.stage.id, "s-test");
});

test("a lint that exits with a non-findings code (not found) stops the run as a plain failure", async () => {
  const run = fakeRun({ lintExit: 127 });
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
  assert.equal(r.ok, false, "a missing linter is not lint red");
  assert.equal(r.stage.id, "s-lint");
  assert.equal(halt.lintBefore, undefined);
});

test("cargo clippy is an ordinary check: a red exit 101 stops the run as before", async () => {
  const run = fakeRun();
  const clippy = { id: "s-clippy", name: "Clippy", kind: "shellCommand", command: "cargo clippy -- -D warnings", timeoutSeconds: null };
  const r = await runBaselineCheck(run.ctx, loop, { reason: null, isError: false }, [clippy]);
  assert.equal(r.ok, false);
  assert.equal(r.stage.id, "s-clippy");
});

test("the Factory baseline wiring reports the lint line on the card summary", async () => {
  const clean = fakeRun({ lintClean: true });
  const cleanDeps = createStageDeps(clean.ctx, loop);
  assert.equal(await cleanDeps.baselineCheck([lintStage]), null, "a clean baseline returns null");
  assert.equal(cleanDeps.lintSummary(), "", "no lint line when no lint failed");
  const red = fakeRun();
  const deps = createStageDeps(red.ctx, loop);
  assert.equal((await deps.baselineCheck([lintStage])).ok, true);
  assert.equal(deps.lintSummary(), "Lint: 2 existing findings left as they were; only new ones fail the run.");
});

test("the checks an agent runs inside its step judge lint the same way: old findings do not fail them", async () => {
  const { serveChecks } = await import("../stage-exec.ts");
  const run = fakeRun();
  const halt = { reason: null, isError: false };
  await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
  const answers = [];
  let asked = false;
  run.ctx.core = { request: async (path, opts) => {
    if (path === "/kb/loop/checks/next") {
      if (!asked) { asked = true; return { check: { id: "c1" } }; }
      return new Promise((_, reject) => opts.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    }
    if (path === "/kb/loop/checks/result") answers.push(opts.body);
    return {};
  } };
  run.ctx.host = ((host) => async (command, args) => command === "loop_run_stage" && args.stageId === "s-test"
    ? { exitCode: 1, stdout: "1 failed", stderr: "", timedOut: false, cancelled: false } : host(command, args))(run.ctx.host);
  const served = serveChecks(run.ctx, { id: "factory/implement", name: "Implement" }, loop, [lintStage, testStage], "ch", halt);
  for (let i = 0; i < 50 && answers.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
  await served.stop();
  assert.equal(answers.length, 1);
  assert.match(answers[0].output, /Lint: no new findings \(2 existing left as they were\)/);
  assert.match(answers[0].output, /\$ pytest -q\n1 failed/, "the next check still ran after the old lint was accepted");
  assert.equal(answers[0].ok, false, "and its failure is what the agent is told");
});

test("a Factory with a Review step does not review Implement on its own; without one it does", async () => {
  const run = fakeRun();
  const factory = { ...loop, config: { ...loop.config, stages: FACTORY_TEMPLATE.config.stages } };
  const implement = FACTORY_TEMPLATE.config.stages.find((s) => s.id === "factory/implement");
  const testGaps = FACTORY_TEMPLATE.config.stages.find((s) => s.id === "custom/test-gaps-2");
  assert.equal(createStageDeps(run.ctx, factory).reviewsGroup(implement), false);
  assert.equal(createStageDeps(run.ctx, factory).reviewsGroup(testGaps), true, "Test gaps keeps its review");
  const without = (id, change) => ({ ...factory, config: { ...factory.config, stages: factory.config.stages.map((s) => (s.id === id ? { ...s, ...change } : s)) } });
  assert.equal(createStageDeps(run.ctx, without("factory/review", { enabled: false })).reviewsGroup(implement), true);
  assert.equal(createStageDeps(run.ctx, without("factory/review-gate", { enabled: false })).reviewsGroup(implement), true, "no gate: nothing would send the findings back");
  assert.equal(createStageDeps(run.ctx, without("factory/review-gate", { severity: "advisory" })).reviewsGroup(implement), true);
});

test("a planned Factory run whose first Implement changed no code ends at Verify with the agent's reason", async () => {
  const factory = { ...loop, config: { ...loop.config, stages: FACTORY_TEMPLATE.config.stages } };
  const role = (id) => FACTORY_TEMPLATE.config.stages.find((s) => s.id === id);
  const agent = (reply) => async (path) => (path === "/kb/loop/agent-run" ? { ran: true, reply, resultSubtype: "success", changedPaths: [".factory/PLAN.md"], createdPaths: [] } : { committed: true });
  const run = async ({ files = [], sendBack = false, plan = true } = {}) => {
    const r = fakeRun({ implementFiles: files });
    r.ctx.host = ((host) => async (command, args) => (command === "loop_clear_factory_output" ? null : host(command, args)))(r.ctx.host);
    r.ctx.core = { request: agent("No code change. This repo has no GUI or font code.\n\nDetails.\nchanged: none") };
    r.ctx.fs = { read: async () => ({ status: "ok", text: "" }), exists: async () => false, list: async () => ({ entries: [] }), write: async () => ({}) };
    const deps = createStageDeps(r.ctx, factory);
    await deps.baselineCheck([lintStage]);
    if (plan) assert.equal((await deps.runStage({ ...role("factory/plan"), skillId: "skills/writing-plans" }, [])).ok, true);
    assert.equal((await deps.runStage(role("factory/implement"), [], sendBack ? { round: 2, maxRounds: 3, findings: "x", source: "review" } : undefined)).ok, true);
    return deps;
  };
  const verify = role("factory/verify");
  assert.equal(await (await run()).endAfter(verify), "No change needed: No code change. This repo has no GUI or font code.");
  const deps = await run();
  await deps.endAfter(role("factory/review-gate"));
  assert.equal(await deps.endAfter(verify), "No change needed: No code change. This repo has no GUI or font code.", "only Verify can end it");
  assert.equal(await deps.endAfter(verify), false, "once");
  assert.equal(await (await run({ files: ["src/a.py"] })).endAfter(verify), false, "a real change goes on to its checks and review");
  assert.equal(await (await run({ sendBack: true })).endAfter(verify), false, "a round sent back never ends this way");
  assert.equal(await (await run({ plan: false })).endAfter(verify), false, "a run with no Plan (send back, check) never ends this way");
  const extra = { ...factory, config: { ...factory.config, stages: [...factory.config.stages, { ...verify, id: "custom/check-9", name: "Extra check", order: 99, command: "make check" }] } };
  const r = fakeRun();
  r.ctx.host = ((host) => async (command, args) => (command === "loop_clear_factory_output" ? null : host(command, args)))(r.ctx.host);
  r.ctx.core = { request: agent("# Heading only\n\n- **No code change.** Nothing to do here.") };
  r.ctx.fs = { read: async () => ({ status: "ok", text: "" }), exists: async () => false, list: async () => ({ entries: [] }), write: async () => ({}) };
  const plain = createStageDeps(r.ctx, factory);
  await plain.runStage({ ...role("factory/plan"), skillId: "skills/writing-plans" }, []);
  await plain.runStage(role("factory/implement"), []);
  assert.equal(await plain.endAfter(verify), "No change needed: Heading only", "markdown marks are removed");
  const withCheck = createStageDeps(r.ctx, extra);
  await withCheck.runStage({ ...role("factory/plan"), skillId: "skills/writing-plans" }, []);
  await withCheck.runStage(role("factory/implement"), []);
  assert.equal(await withCheck.endAfter(verify), false, "a blocking check after Verify still runs");
});
