import { test } from "node:test";
import assert from "node:assert/strict";
import { createStageDeps, runBaselineCheck } from "../stage-exec.ts";
import { lintOf, lintSpecOf } from "../lint.ts";
import { countLintFindings, lintCommitSubject, lintFixedNote, lintLeftNote, lintLeftSection } from "../lint-baseline.ts";
import { FACTORY_DEFAULT_KEY } from "../factory.ts";

// A fake run: `repo.dirty` is the set of uncommitted paths; the host and the core answer from it like git would.
function fakeRun(options = {}) {
  const repo = { dirty: new Set(options.dirty ?? []), lintClean: options.lintClean ?? false, fixClears: options.fixClears ?? true, fixTouches: options.fixTouches ?? ["src/app.py"] };
  const hostCalls = [];
  const coreCalls = [];
  const logs = [];
  const host = async (command, args = {}) => {
    hostCalls.push({ command, args });
    if (command === "loop_changed_paths") return [...repo.dirty];
    if (command === "loop_revert_paths") { for (const p of args.paths) repo.dirty.delete(p); return null; }
    if (command === "loop_run_stage") {
      if (args.fix === true) {
        if (options.fixThrows) throw new Error("host refused the fix");
        for (const p of repo.fixTouches) repo.dirty.add(p);
        if (repo.fixClears) repo.lintClean = true;
        return { exitCode: 1, stdout: "Found 1 error (1 fixed, 0 remaining).", stderr: "", timedOut: false };
      }
      if (args.stageId === "s-lint") {
        return repo.lintClean ? { exitCode: 0, stdout: "All checks passed!", stderr: "", timedOut: false }
          : { exitCode: 1, stdout: "src/app.py:3:1: W293 Blank line contains whitespace\nsrc/app.py:1:1: I001 Import block is un-sorted", stderr: "", timedOut: false };
      }
      if (args.stageId === "s-test") return { exitCode: options.testExit ?? 0, stdout: options.testExit ? "1 failed" : "ok", stderr: "", timedOut: false };
    }
    throw new Error(`unexpected host call ${command}`);
  };
  const core = async (path, opts) => { coreCalls.push({ path, body: opts?.body }); return { committed: true }; };
  const ctx = {
    projectRoot: "/p", runId: "run1", runRoot: "/p/system/loop-worktrees/run1", fs: {},
    host, core: { request: core }, log: (line) => logs.push(line),
    approvalToken: async (stage) => `tok-${stage.id}`, isCancelled: () => false, markCancelled() {},
  };
  return { ctx, repo, hostCalls, coreCalls, logs };
}
const lintStage = { id: "s-lint", name: "Lint", kind: "shellCommand", command: "ruff check .", timeoutSeconds: null };
const testStage = { id: "s-test", name: "Tests", kind: "shellCommand", command: "pytest -q", timeoutSeconds: null };
const loop = { id: "l1", defaultKey: FACTORY_DEFAULT_KEY, config: { protectedPathPolicy: "revert", extraProtectedGlobs: [] }, scopeGlobs: [] };

test("lintOf classifies known linters and refuses compound or non-lint commands", () => {
  assert.deepEqual(lintOf("ruff check ."), { tool: "ruff check", fixable: true });
  assert.deepEqual(lintOf("uv run ruff check src"), { tool: "ruff check", fixable: true }, "a wrapper prefix is stripped");
  assert.deepEqual(lintOf("ruff format --check ."), { tool: "ruff format", fixable: true });
  assert.deepEqual(lintOf("ruff format ."), null, "a formatter that writes is not a lint check");
  assert.deepEqual(lintOf("flake8 ."), { tool: "flake8", fixable: false }, "lint with no auto-fixer");
  assert.deepEqual(lintOf("cargo fmt --all -- --check"), { tool: "cargo fmt", fixable: true });
  assert.deepEqual(lintOf("prettier --check src"), { tool: "prettier", fixable: true });
  assert.deepEqual(lintOf("golangci-lint run ./..."), { tool: "golangci-lint", fixable: true });
  assert.equal(lintOf("ruff check . && pytest"), null, "a compound command is never a linter");
  assert.equal(lintOf("ruff check . | tee out.txt"), null);
  assert.equal(lintOf("pytest -q"), null);
  assert.equal(lintOf(null), null);
  assert.equal(lintSpecOf("ruff check .").match[1], "check");
});

test("the trail and card wording and the Implement instruction", () => {
  assert.equal(lintCommitSubject("ruff check"), "style: auto-fix lint (ruff check)");
  assert.equal(lintFixedNote("ruff check", 1), "Lint auto-fixed before the change (ruff check, 1 file).");
  assert.equal(lintFixedNote("ruff check", 3), "Lint auto-fixed before the change (ruff check, 3 files).");
  assert.equal(lintLeftNote(1), "Lint: 1 finding left for the agent.");
  assert.equal(lintLeftNote(4), "Lint: 4 findings left for the agent.");
  assert.equal(countLintFindings("src/app.py:3:1: W293 x\nsrc/app.py:1:1: I001 y\nFound 2 errors."), 2);
  assert.equal(countLintFindings("error: something odd\nsecond line"), 2, "unknown format counts the non-blank lines");
  const section = lintLeftSection("x".repeat(9_000));
  assert.match(section, /fix ONLY these remaining lint findings/);
  assert.ok(section.length < 4_400, "the output is capped");
});

test("lint-only red: the fixer runs under the approval, the fix is committed, and the lint is re-run green", async () => {
  const run = fakeRun();
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
  assert.equal(r.ok, true, "the run carries on");
  assert.equal(halt.lintLeft, undefined, "nothing left for the agent");
  const fix = run.hostCalls.find((c) => c.command === "loop_run_stage" && c.args.fix === true);
  assert.deepEqual([fix.args.stageId, fix.args.approvalToken], ["s-lint", "tok-s-lint"], "the fixer carries the lint stage's own approval");
  assert.deepEqual(run.coreCalls, [{ path: "/kb/loop/lint-commit", body: { worktree: "/p/system/loop-worktrees/run1", message: "style: auto-fix lint (ruff check)" } }]);
  assert.ok(run.logs.includes("Lint auto-fixed before the change (ruff check, 1 file)."));
});

test("lint still red after the fix: the findings are kept for the first Implement step, and nothing is committed without files", async () => {
  const run = fakeRun({ fixClears: false, fixTouches: [] });
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
  assert.equal(r.ok, true);
  assert.match(halt.lintLeft, /W293 Blank line/);
  assert.deepEqual(run.coreCalls, [], "no changed files, so no commit");
  assert.ok(run.logs.includes("Lint: 2 findings left for the agent."));
});

test("a red test stops the baseline as before, and no fixer runs", async () => {
  const run = fakeRun({ testExit: 1 });
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage, testStage]);
  assert.equal(r.ok, false);
  assert.equal(r.stage.id, "s-test");
  assert.equal(run.hostCalls.filter((c) => c.args?.fix === true).length, 0, "a test failure never reaches the fixer");
  assert.equal(halt.lintLeft, undefined);
});

test("a fixer that touches a protected test file has that file reverted before the commit", async () => {
  const run = fakeRun({ fixTouches: ["src/app.py", "tests/test_app.py"] });
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
  assert.equal(r.ok, true, JSON.stringify(r));
  const revert = run.hostCalls.find((c) => c.command === "loop_revert_paths");
  assert.ok(revert && revert.args.paths.includes("tests/test_app.py"), "the protected file is reverted");
  assert.equal(run.repo.dirty.has("tests/test_app.py"), false);
  assert.equal(run.coreCalls.length, 1, "the commit still happens for the non-protected fix");
});

test("a fixer that cannot run is not a pass: the lint goes to the agent and the run is not stopped", async () => {
  const run = fakeRun({ fixThrows: true });
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
  assert.equal(r.ok, true);
  assert.match(halt.lintLeft, /W293/);
  assert.ok(run.logs.some((line) => line.startsWith("lint fix did not run:")));
});

test("the Factory baseline wiring reports the lint line on the card summary", async () => {
  const clean = fakeRun({ lintClean: true });
  const cleanDeps = createStageDeps(clean.ctx, loop);
  assert.equal(typeof cleanDeps.baselineCheck, "function");
  assert.equal(await cleanDeps.baselineCheck([lintStage]), null, "a clean baseline returns null");
  assert.equal(cleanDeps.lintSummary(), "", "no lint line when no lint failed");

  const red = fakeRun();
  const deps = createStageDeps(red.ctx, loop);
  assert.equal((await deps.baselineCheck([lintStage])).ok, true);
  assert.equal(deps.lintSummary(), "Lint auto-fixed before the change (ruff check, 1 file).");
});

test("the lint left by the baseline goes into the first Implement prompt only, and is cleared after it", async () => {
  const { runOneStage } = await import("../stage-exec.ts");
  const { FACTORY_IMPLEMENT_SKILL } = await import("../factory.ts");
  const prompts = [];
  const implement = { id: "factory/implement", name: "Implement", kind: "skill", skillId: FACTORY_IMPLEMENT_SKILL, runOnce: true, allowsRepair: true, targetPath: ".factory/PLAN.md", enabled: true, timeoutSeconds: null };
  const run = fakeRun();
  const agentCore = async (path, opts) => {
    if (path !== "/kb/loop/agent-run") return { committed: true };
    prompts.push(opts.body.message);
    return { ran: true, reply: "implemented", resultSubtype: "success", changedPaths: [], createdPaths: [] };
  };
  const ctx = { ...run.ctx, core: { request: agentCore }, fs: { read: async () => ({ status: "ok", text: "" }), exists: async () => false } };
  const halt = { reason: null, isError: false, lintLeft: "src/app.py:3:1: W293 Blank line contains whitespace" };
  const first = await runOneStage(ctx, implement, loop, [], halt);
  assert.equal(first.ok, true, first.output);
  assert.match(prompts[0], /fix ONLY these remaining lint findings/, "the first Implement step is told the lint findings");
  assert.match(prompts[0], /W293 Blank line contains whitespace/);
  assert.equal(halt.lintLeft, undefined, "cleared after the first Implement step");
  await runOneStage(ctx, implement, loop, [], halt);
  assert.doesNotMatch(prompts[1], /fix ONLY these remaining lint findings/, "a later Implement step is not told again");
});
