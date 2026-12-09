import { test } from "node:test";
import assert from "node:assert/strict";
import * as t from "../native/templates.ts";
import * as e from "../native/environment.ts";
// The product picks `python` on Windows (the usual launcher name there) and `python3` elsewhere.
const PY = (process.platform === "win32" ? "python" : "python3");

test("Loop recipes resolve detected test commands and drop the test stage when none exists", () => {
  const recipe = t.BUILT_IN_TEMPLATES.find((x) => x.id === "test-and-fix");
  const applied = t.applyTemplate(recipe, "npm test");
  assert.deepEqual(applied.stages.map((s) => s.name), ["Regression", "Test"]);
  assert.equal(applied.stages[1].command, "npm test");
  assert.notEqual(applied.stages[0].id, recipe.config.stages[0].id);
  const missing = t.applyTemplate(recipe, null);
  assert.deepEqual(missing.stages.map((s) => s.name), ["Regression"]);
});

test("project environment detection reads manifests without executing anything", async () => {
  const fs = { async read(path) { if (path === "package.json") return { status: "ok", text: '{"scripts":{"test":"vitest"}}' }; throw Object.assign(new Error("missing"), { code: "missing" }); } };
  assert.equal((await e.detectTestCommand(fs)).command, "npm test");
  const swift = { async read(path) { if (path === "Package.swift") return { status: "ok", text: "" }; throw Object.assign(new Error("missing"), { code: "missing" }); } };
  assert.equal((await e.detectTestCommand(swift)).command, "swift test");
  const none = { async read() { throw Object.assign(new Error("missing"), { code: "missing" }); } };
  assert.equal((await e.detectTestCommand(none)).command, null);
  const py = { async read(path) { if (path === "pytest.ini") return { status: "ok", text: "" }; throw Object.assign(new Error("missing"), { code: "missing" }); } };
  assert.equal((await e.detectTestCommand(py)).command, `${PY} -m pytest`, "the same interpreter that runs the code, never a stale pytest launcher");
});

test("custom Loop templates persist, unique-name and delete", () => {
  const map = new Map();
  const storage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
  const cfg = t.BUILT_IN_TEMPLATES[0].config;
  const a = t.saveCustomTemplate("Test & Fix", "mine", cfg, storage);
  assert.equal(a.name, "Test & Fix 2");
  const b = t.saveCustomTemplate("Mine", "", cfg, storage);
  assert.equal(t.loadCustomTemplatesState(storage).templates.length, 2);
  t.deleteCustomTemplate(a.id, storage);
  assert.deepEqual(t.loadCustomTemplatesState(storage).templates.map((x) => x.name), ["Mine"]);
  assert.equal(b.name, "Mine");
});

test("missing Loop config seeds the Mac starter loops with the detected test command", () => {
  const withTest = t.initialProjectStore("npm test");
  assert.deepEqual(withTest.loops.map((l) => l.name), ["Regression", "Test", "Plan", "Main Loop", "Refactoring", "Doc Optimization", "Factory"]);
  assert.equal(withTest.loops[0].isPrimary, true);
  assert.equal(withTest.loops[0].config.stages[1].command, "npm test");
  const noTest = t.initialProjectStore(null);
  assert.equal(noTest.loops.length, 7);
  assert.deepEqual(noTest.loops[0].config.stages.map((s) => s.kind), ["regressionSweep"]);
  assert.ok(noTest.loops.find((l) => l.name === "Plan").config.stages.some((s) => s.kind === "skill"));
});

test("new AI loops get the $10 default cap; a loop without AI stages gets none", () => {
  const store = t.initialProjectStore("python3 -m pytest");
  for (const key of ["refactor", "test"]) {
    assert.equal(store.loops.find((l) => l.defaultKey === key).config.maxCostUsd, 10, `${key} is capped by default`);
  }
  const noAi = t.BUILT_IN_TEMPLATES.find((x) => x.id === "test");
  assert.ok(noAi.config.stages.every((st) => st.kind !== "skill"));
  assert.equal(noAi.config.maxCostUsd, null, "no AI stage, no default cap");
});

test("the Mac loop recipes are available as templates", () => {
  for (const id of ["plan-director", "refactoring", "doc-optimization", "test-growth"]) {
    const t0 = t.BUILT_IN_TEMPLATES.find((x) => x.id === id);
    assert.ok(t0, `${id} missing`);
    assert.ok(t0.config.stages.length > 0, `${id} has no stages`);
  }
});

test("all twelve Mac built-in recipes are present", () => {
  const names = t.BUILT_IN_TEMPLATES.map((x) => x.name);
  for (const n of ["Test & Fix", "Full Verify", "Regression", "Test", "Skill Loop", "Docs Refresh", "Operation App Diagnosis", "System Check", "Plan Director", "Refactoring", "Doc Optimization", "Test Growth"]) assert.ok(names.includes(n), `${n} missing`);
});

function memStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k), map };
}

test("an unreadable recipe store is never overwritten: save and delete refuse, the bytes are backed up, nothing is lost", () => {
  const corrupt = "{not json";
  const storage = memStorage({ "llmide.loopTemplates.v1": corrupt });
  const cfg = t.BUILT_IN_TEMPLATES[0].config;
  assert.equal(t.loadCustomTemplatesState(storage).problem, "unreadable");
  assert.throws(() => t.saveCustomTemplate("Mine", "", cfg, storage), /nothing was saved/);
  assert.throws(() => t.deleteCustomTemplate("x", storage), /nothing was saved/);
  assert.equal(storage.map.get("llmide.loopTemplates.v1"), corrupt);
  assert.equal(storage.map.get(t.CUSTOM_BACKUP_KEY), corrupt);
});

test("entries that fail the shape check are kept as a problem, not silently dropped on the next save", () => {
  const good = { id: "a", name: "Kept", summary: "", config: {} };
  const bad = { id: 7, name: "bad", config: {} };
  const storage = memStorage({ "llmide.loopTemplates.v1": JSON.stringify([good, bad]) });
  const state = t.loadCustomTemplatesState(storage);
  assert.equal(state.problem, "incomplete");
  assert.deepEqual(state.templates.map((x) => x.name), ["Kept"]);
  assert.throws(() => t.saveCustomTemplate("New", "", t.BUILT_IN_TEMPLATES[0].config, storage), /nothing was saved/);
  assert.equal(storage.map.get(t.CUSTOM_BACKUP_KEY), JSON.stringify([good, bad]));
});

test("reset keeps a backup and lets saving work again", () => {
  const storage = memStorage({ "llmide.loopTemplates.v1": "{broken" });
  t.resetCustomTemplates(storage);
  assert.equal(t.loadCustomTemplatesState(storage).problem, null);
  assert.equal(storage.map.get(t.CUSTOM_BACKUP_KEY), "{broken");
  t.saveCustomTemplate("Fresh", "", t.BUILT_IN_TEMPLATES[0].config, storage);
  assert.deepEqual(t.loadCustomTemplatesState(storage).templates.map((x) => x.name), ["Fresh"]);
});

test("a write that does not reach storage throws instead of reading as saved", () => {
  const storage = { getItem: () => null, setItem: () => { throw new Error("quota"); }, removeItem() {} };
  assert.throws(() => t.saveCustomTemplate("Mine", "", t.BUILT_IN_TEMPLATES[0].config, storage), /quota/);
});

test("detectTestCommand reads a run worktree when given a prefix", async () => {
  const prefix = "system/loop-worktrees/run1";
  const fs = { async read(path) { if (path === `${prefix}/Makefile`) return { status: "ok", text: "test:\n\tnpm test\n" }; throw Object.assign(new Error("missing"), { code: "missing" }); } };
  assert.deepEqual(await e.detectTestCommand(fs, prefix), { command: "make test", reason: "Makefile has a test target." });
});

test("detectProjectTestCommand falls back to the first linked clone under code/", async () => {
  const fs = {
    async read(path) {
      if (path === "code/llm-ide/Makefile") return { status: "ok", text: "test:\n\tnpm test\n" };
      throw Object.assign(new Error("missing"), { code: "missing" });
    },
    async list(path) {
      if (path === "code") return { entries: [{ name: "llm-ide", kind: "dir" }, { name: "notes", kind: "file" }] };
      throw Object.assign(new Error("missing"), { code: "missing" });
    },
  };
  assert.deepEqual(await e.detectProjectTestCommand(fs), { command: "make test", reason: "Makefile has a test target.", prefix: "code/llm-ide" });
});

test("Structure verify detection: lint script, then TypeScript, then Ruff; nothing found leaves it off", async () => {
  const files = (map) => ({
    async read(path) { if (path in map) return { status: "ok", text: map[path] }; throw Object.assign(new Error("missing"), { code: "not_found" }); },
    async list(path) { if (path === "code") return { entries: Object.keys(map).filter((k) => k.startsWith("code/")).map((k) => ({ name: k.split("/")[1], kind: "dir" })) }; throw Object.assign(new Error("missing"), { code: "not_found" }); },
  });
  assert.equal((await e.detectStructureCommand(files({ "package.json": '{"scripts":{"lint":"eslint ."}}', "tsconfig.json": "{}" }))).command, "npm run lint");
  assert.equal((await e.detectStructureCommand(files({ "package.json": '{"scripts":{"test":"vitest"}}', "tsconfig.json": "{}" }))).command, "npx tsc --noEmit");
  assert.equal((await e.detectStructureCommand(files({ "ruff.toml": "" }))).command, "ruff check .");
  assert.equal((await e.detectStructureCommand(files({ "pyproject.toml": "[tool.ruff]\nline-length = 100\n" }))).command, "ruff check .");
  assert.equal((await e.detectStructureCommand(files({ "pyproject.toml": "[project]\nname = 'x'\n" }))).command, null, "a pyproject without Ruff is not enough");
  assert.equal((await e.detectStructureCommand(files({}))).command, null);
  assert.equal((await e.detectStructureCommand(files({ "w/tsconfig.json": "{}" }), "w")).command, "npx tsc --noEmit", "reads a run worktree when given a prefix");
  assert.deepEqual(await e.detectProjectStructureCommand(files({ "code/app/package.json": '{"scripts":{"lint":"x"}}' })), { command: "npm run lint", prefix: "code/app" });
  assert.notEqual(e.DETECTED_STRUCTURE, e.DETECTED_TEST);
});

test("pytest runs through the interpreter: python3 on macOS and Linux, python on Windows", async () => {
  const { pytestCommand } = await import("../native/environment.ts");
  assert.equal(pytestCommand("MacIntel"), "python3 -m pytest");
  assert.equal(pytestCommand("Linux x86_64"), "python3 -m pytest");
  assert.equal(pytestCommand("Win32"), "python -m pytest");
});

test("detection picks the install from the lockfile and ignores the npm init placeholder test script", async () => {
  const mk = (pkg, files) => ({ async read(path) { if (path === "package.json") return { status: "ok", text: pkg }; if (files.includes(path)) return { status: "ok", text: "" }; throw Object.assign(new Error("missing"), { code: "missing" }); } });
  const pkg = '{"scripts":{"test":"vitest"}}';
  assert.equal((await e.detectTestCommand(mk(pkg, ["package-lock.json"]))).setup, "npm ci");
  assert.equal((await e.detectTestCommand(mk(pkg, ["pnpm-lock.yaml"]))).setup, "pnpm install --frozen-lockfile");
  assert.equal((await e.detectTestCommand(mk(pkg, ["yarn.lock"]))).setup, "yarn install --frozen-lockfile");
  assert.equal((await e.detectTestCommand(mk(pkg, []))).setup, "npm install --no-audit --no-fund");
  const placeholder = '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}';
  assert.equal((await e.detectTestCommand(mk(placeholder, []))).command, null);
});

test("only built-in loops get the Set up step; a custom loop is left alone", () => {
  const store = t.initialProjectStore("npm test", undefined, "pnpm install --frozen-lockfile");
  const builtin = store.loops.find((l) => l.defaultKey === "test");
  assert.equal(builtin.config.stages.some((s) => s.command === "pnpm install --frozen-lockfile"), true);
  const custom = { ...builtin, defaultKey: null, config: { ...builtin.config, stages: builtin.config.stages.filter((s) => s.command !== "pnpm install --frozen-lockfile") } };
  const again = t.ensureDefaultLoops({ ...store, loops: [...store.loops.filter((l) => l.defaultKey !== "test"), custom] }, "npm test", undefined, "pnpm install --frozen-lockfile");
  assert.equal(again.store.loops.find((l) => l.id === custom.id).config.stages.length, custom.config.stages.length);
});

// A user recipe is stored raw and never passes through the loop decoder, so applying it is the only place an id a newer
// build wrote gets checked; the copy must carry what the step is, not the unknown id.
test("a saved recipe with a process id this build does not know is applied with the derived process", () => {
  const recipe = { id: "newer", name: "Newer", summary: "", config: { stages: [
    { id: "s1", name: "Tests", kind: "shellCommand", command: "npm test", order: 0, enabled: true, process: "from.the.future" },
    { id: "s2", name: "Odd", kind: "futureKind", order: 1, enabled: true, process: "from.the.future" },
  ] } };
  const applied = t.applyTemplate(recipe, "npm test");
  assert.equal(applied.stages[0].process, "shell.test");
  assert.equal(applied.stages[1].process, undefined);
});

// A read that fails for a reason other than "no such file" (permissions, I/O) is a failed check, not an absent file.
test("detection rethrows a failed read instead of reporting no test command", async () => {
  const denied = Object.assign(new Error("permission denied"), { code: "permission_denied" });
  const fs = { async read(path) { if (path === "package.json") throw denied; throw Object.assign(new Error("missing"), { code: "not_found" }); } };
  await assert.rejects(e.detectTestCommand(fs), (err) => err === denied);
  await assert.rejects(e.detectStructureCommand(fs), (err) => err === denied);
});

test("a missing file is an absent file, for every manifest the detection reads", async () => {
  const none = { async read() { throw Object.assign(new Error("no such file"), { code: "not_found" }); }, async list() { throw Object.assign(new Error("no such folder"), { code: "not_found" }); } };
  assert.deepEqual(await e.detectProjectTestCommand(none), { command: null, reason: "No test command could be detected from package.json, Package.swift, Python config or Makefile.", prefix: "" });
  assert.deepEqual(await e.detectProjectStructureCommand(none), { command: null, prefix: "" });
});

test("a malformed package.json is a real 'no commands', not a failed read", async () => {
  const fs = { async read(path) { if (path === "package.json") return { status: "ok", text: "{ not json" }; throw Object.assign(new Error("missing"), { code: "not_found" }); } };
  assert.equal((await e.detectTestCommand(fs)).command, null);
  assert.equal((await e.detectStructureCommand(fs)).command, null);
});

test("a failed listing of code/ rethrows; a missing code/ is no linked clone", async () => {
  const denied = Object.assign(new Error("permission denied"), { code: "permission_denied" });
  const failingList = { async read() { throw Object.assign(new Error("missing"), { code: "not_found" }); }, async list() { throw denied; } };
  await assert.rejects(e.detectProjectTestCommand(failingList), (err) => err === denied);
  await assert.rejects(e.detectProjectStructureCommand(failingList), (err) => err === denied);
});
