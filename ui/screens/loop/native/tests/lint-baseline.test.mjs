import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createStageDeps, runBaselineCheck, isLintFindingsRun } from "../stage-exec.ts";
import { lintOf, lintSpecOf } from "../lint.ts";
import { countLintFindings, lintCommitSubject, lintFixedNote, lintLeftNote, lintLeftSection } from "../lint-baseline.ts";
import { FACTORY_DEFAULT_KEY, FACTORY_IMPLEMENT_SKILL } from "../factory.ts";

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

test("lint-only red: the fixer runs under the approval, the fix is committed with only its files, and the lint is re-run green", async () => {
  const run = fakeRun();
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
  assert.equal(r.ok, true, "the run carries on");
  assert.equal(halt.lintLeft, undefined, "nothing left for the agent");
  const fix = run.hostCalls.find((c) => c.command === "loop_run_stage" && c.args.fix === true);
  assert.deepEqual([fix.args.stageId, fix.args.approvalToken], ["s-lint", "tok-s-lint"], "the fixer carries the lint stage's own approval");
  assert.deepEqual(run.coreCalls, [{ path: "/kb/loop/lint-commit", body: { worktree: "/p/system/loop-worktrees/run1", message: "style: auto-fix lint (ruff check)", paths: ["src/app.py"] } }]);
  assert.ok(run.logs.includes("Lint auto-fixed before the change (ruff check, 1 file)."));
});

test("a file that was already dirty before the fixer is never named in the commit", async () => {
  const run = fakeRun({ dirty: ["notes/user.md"], fixTouches: ["src/app.py", "notes/user.md"] });
  const halt = { reason: null, isError: false };
  await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
  assert.deepEqual(run.coreCalls[0].body.paths, ["src/app.py"], "the user's own dirty file is not the fix's");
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

test("a lint that exits with a non-findings code (not found) stops the run as a plain failure, with no fixer", async () => {
  const run = fakeRun({ lintExit: 127 });
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
  assert.equal(r.ok, false, "a missing linter is not lint red");
  assert.equal(r.stage.id, "s-lint");
  assert.equal(run.hostCalls.filter((c) => c.args?.fix === true).length, 0);
});

test("a cancelled run starts no fixer", async () => {
  const run = fakeRun({ cancelled: true });
  const halt = { reason: null, isError: false };
  await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
  assert.equal(run.hostCalls.filter((c) => c.args?.fix === true).length, 0, "no fixer after a cancel");
});

for (const policy of ["off", "warn", "revert"]) {
  test(`a fixer's protected build-config write is reverted and the run stopped under protectedPathPolicy=${policy}`, async () => {
    const run = fakeRun({ fixTouches: ["src/app.py", "pyproject.toml"] });
    const halt = { reason: null, isError: false };
    const r = await runBaselineCheck(run.ctx, { ...loop, config: { ...loop.config, protectedPathPolicy: policy } }, halt, [lintStage]);
    assert.equal(r.ok, false, "the run stops");
    assert.equal(r.reason, "protected");
    assert.equal(r.summary, "the lint fixer touched a protected file (pyproject.toml); the run stopped");
    const revert = run.hostCalls.find((c) => c.command === "loop_revert_paths");
    assert.deepEqual(revert.args.paths, ["pyproject.toml"], "the protected file is reverted even when the policy would not");
    assert.deepEqual(revert.args.created, ["pyproject.toml"], "the fixer's own new file is removed by the revert");
    assert.equal(run.repo.dirty.has("pyproject.toml"), false);
    assert.equal(run.coreCalls.length, 0, "nothing is committed when a protected file was touched");
  });
}

test("with several lint stages, every fixer runs first and then every lint is re-checked", async () => {
  const run = fakeRun({ fixTouches: ["src/app.py"] });
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage, lintStage2]);
  assert.equal(r.ok, true);
  const order = run.hostCalls.filter((c) => c.command === "loop_run_stage").map((c) => (c.args.fix ? `fix:${c.args.stageId}` : `check:${c.args.stageId}`));
  assert.deepEqual(order.slice(0, 2), ["check:s-lint", "check:s-lint2"], "the baseline runs first");
  assert.equal(order.indexOf("fix:s-lint") > order.indexOf("check:s-lint2"), true, "fixers run after the baseline checks");
  const afterFix = order.slice(order.indexOf("fix:s-lint") + 1);
  assert.ok(afterFix.indexOf("check:s-lint") >= 0 && afterFix.indexOf("check:s-lint2") >= 0, "every lint is re-checked after the fixers");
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
  assert.equal(await cleanDeps.baselineCheck([lintStage]), null, "a clean baseline returns null");
  assert.equal(cleanDeps.lintSummary(), "", "no lint line when no lint failed");

  const red = fakeRun();
  const deps = createStageDeps(red.ctx, loop);
  assert.equal((await deps.baselineCheck([lintStage])).ok, true);
  assert.equal(deps.lintSummary(), "Lint auto-fixed before the change (ruff check, 1 file).");
});

test("an Implement that changes nothing after the style commit is no code change (today's no-change outcome)", async () => {
  const run = fakeRun({ implementFiles: [] });
  const deps = createStageDeps(run.ctx, loop);
  await deps.baselineCheck([lintStage]);
  assert.equal(await deps.codeChanged(), false, "the lint fix's own commit is not the Implement's change");
  const changed = fakeRun({ implementFiles: ["src/feature.py"] });
  const deps2 = createStageDeps(changed.ctx, loop);
  await deps2.baselineCheck([lintStage]);
  assert.equal(await deps2.codeChanged(), true, "a real Implement change counts");
});

test("the Implement step's prompt carries the lint section on the first Implement only", async () => {
  const { runOneStage } = await import("../stage-exec.ts");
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

test("the card headline for a protected lint fix is not the failed-Verify wording", async () => {
  const { loopbackTitle } = await import("../../../factory/board-model.ts");
  assert.equal(loopbackTitle({ rounds: 1, maxRounds: 3, reason: "protected", findings: "" }), "The lint fixer touched a protected file; the run stopped");
  assert.notEqual(loopbackTitle({ rounds: 1, maxRounds: 3, reason: "protected", findings: "" }), loopbackTitle({ rounds: 1, maxRounds: 3, reason: "baseline", findings: "" }));
});

test("a protected file the revert cannot undo stops the run (it is never left behind)", async () => {
  const run = fakeRun({ fixTouches: ["pyproject.toml"], revertThrows: true });
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
  assert.equal(r.ok, false, "the run stops, not carries on with the file in place");
  assert.equal(r.reason, "protected");
  assert.match(r.summary, /could not be reverted \(untracked directory\); the run stopped/);
});

test("cargo clippy is an ordinary check: a red exit 101 stops the run as before, and no fixer runs", async () => {
  const run = fakeRun();
  const halt = { reason: null, isError: false };
  const clippy = { id: "s-clippy", name: "Clippy", kind: "shellCommand", command: "cargo clippy -- -D warnings", timeoutSeconds: null };
  const r = await runBaselineCheck(run.ctx, loop, halt, [clippy]);
  assert.equal(r.ok, false);
  assert.equal(r.stage.id, "s-clippy");
  assert.equal(run.hostCalls.filter((c) => c.args?.fix === true).length, 0, "a compile error is never auto-fixed");
});

test("the lint fixer may write a test file: it is committed in the style commit and the run carries on", async () => {
  const run = fakeRun({ fixTouches: ["src/app.py", "tests/test_app.py"] });
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
  assert.equal(r.ok, true, "not a stop");
  assert.equal(r.reason, undefined);
  assert.equal(run.hostCalls.filter((c) => c.command === "loop_revert_paths").length, 0, "a test file is not reverted");
  assert.deepEqual(run.coreCalls[0].body.paths.sort(), ["src/app.py", "tests/test_app.py"], "the test file is in the style commit");
  assert.equal(halt.lintLeft, undefined, "the lint is green after the fix");
});

test("a CI workflow or a build config the fixer touched is reverted and the run stopped, never committed", async () => {
  for (const file of [".github/workflows/x.yml", "pyproject.toml", ".githooks/pre-commit", "system/loop.json"]) {
    const run = fakeRun({ fixTouches: ["src/app.py", file] });
    const halt = { reason: null, isError: false };
    const r = await runBaselineCheck(run.ctx, loop, halt, [lintStage]);
    assert.equal(r.ok, false, `${file} stops the run`);
    assert.equal(r.reason, "protected");
    assert.deepEqual(run.hostCalls.find((c) => c.command === "loop_revert_paths").args.paths, [file]);
    assert.equal(run.coreCalls.length, 0, `${file} is never committed`);
  }
});

test("a user glob that covers a test file keeps the fixer off it", async () => {
  const run = fakeRun({ fixTouches: ["tests/test_app.py"] });
  const halt = { reason: null, isError: false };
  const r = await runBaselineCheck(run.ctx, { ...loop, config: { ...loop.config, extraProtectedGlobs: ["tests/**"] } }, halt, [lintStage]);
  assert.equal(r.ok, false, "the user's own protection wins");
  assert.equal(r.reason, "protected");
});

