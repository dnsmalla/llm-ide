import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { REGRESSION_OUTPUT, addRegressionCheck, checkProblem, checkSlug, loadFolder, readCheckDraft, regressionIndexText, updateRegressionCheck, type SiFs } from "../self-improvement-model.ts";
import { parseCheck } from "#loop-core/regression.ts";
import { archiveRoot } from "#loop-core/summary.ts";

/** An in-memory project: files by path, folders implied. `write` with expected_hash null refuses an existing file. */
function memFs(files: Record<string, string> = {}): SiFs & { files: Record<string, string> } {
  const dirs = new Set<string>();
  const list = async (dir: string) => {
    const prefix = `${dir}/`;
    const names = new Map<string, "dir" | "file">();
    for (const p of [...Object.keys(files), ...dirs]) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      names.set(rest.split("/")[0], rest.includes("/") || dirs.has(p) ? "dir" : "file");
    }
    if (names.size === 0 && !dirs.has(dir)) throw new Error("not_found");
    return { path: dir, total: names.size, next_offset: null, skipped: 0, entries: [...names].map(([name, kind]) => ({ name, kind, path: `${prefix}${name}`, symlink: false, hidden: false, ignored: false, size: files[`${prefix}${name}`]?.length ?? 0, mtime_ms: 0 })) };
  };
  return {
    files,
    list: list as SiFs["list"],
    read: (async (p: string) => ({ status: "ok", text: files[p] ?? null, hash: "h" })) as unknown as SiFs["read"],
    async create(p, kind) { if (kind === "dir") dirs.add(p); else files[p] = ""; return p; },
    async write(p, text, opts) {
      if (opts.expected_hash === null && p in files) throw new Error("exists");
      files[p] = text;
      return { path: p, size: text.length, mtime_ms: 0, hash: "h" };
    },
  };
}

test("a check needs a name and a one-line command", () => {
  assert.match(checkProblem({ title: "ab", verify: "x", why: "" }) ?? "", /Name the check/);
  assert.match(checkProblem({ title: "Login works", verify: " ", why: "" }) ?? "", /command/);
  assert.match(checkProblem({ title: "Login works", verify: "a\nrm -rf /", why: "" }) ?? "", /one line/);
  assert.equal(checkProblem({ title: "Login works", verify: "npm test", why: "" }), null);
  assert.equal(checkSlug("Login: keeps the session!"), "login-keeps-the-session");
  assert.equal(checkSlug("!!!"), "check");
});

test("adding a check creates the folder with a manifest, claims it, never overwrites, and the Loop reads it back", async () => {
  const fs = memFs();
  let claims = 0;
  const claim = async () => { claims += 1; };
  const d = { title: "Login works", verify: 'npm test -- "login"', why: "Broke twice in November." };
  const first = await addRegressionCheck(fs, d, claim, new Date("2026-11-29T00:00:00Z"));
  const second = await addRegressionCheck(fs, d, claim);
  assert.equal(first, "system/self-improvement/regressions/login-works.md");
  assert.equal(second, "system/self-improvement/regressions/login-works-2.md");
  assert.ok(fs.files["system/self-improvement/manifest.json"], "a new folder gets a manifest at once");
  assert.ok(claims >= 3, "the core claims the folder before each write and after creating it");
  assert.deepEqual(parseCheck(fs.files[first]), { prompt: "Login works", response: "", verify: 'npm test -- "login"' });
  assert.match(fs.files[first], /Broke twice in November\./);
  const folder = await loadFolder(fs);
  assert.equal(folder.checks.length, 2);
  const index = JSON.parse(fs.files["system/self-improvement/regressions/index.json"]);
  assert.deepEqual({ version: index.version, input: index.input, output: index.output }, {
    version: 1,
    input: "system/self-improvement/regressions",
    output: "llm-doc/regression",
  });
  assert.deepEqual(index.files.map((f: { name: string }) => f.name), ["login-works-2.md", "login-works.md"]);
  assert.deepEqual(folder.files.map((f) => [f.name, f.exists]), [["memory.md", false], ["lessons.json", false], ["changes.jsonl", false], ["self-heal.md", false], ["regressions", true]]);
});

test("a check can be edited without losing its explanation", async () => {
  const fs = memFs();
  const path = await addRegressionCheck(fs, { title: "Login works", verify: "npm test", why: "Broke twice." }, async () => undefined);
  const draft = await readCheckDraft(fs, path);
  assert.deepEqual(draft, { title: "Login works", verify: "npm test", why: "Broke twice." });
  await updateRegressionCheck(fs, path, { ...draft, title: "Login still works", verify: "npm test -- login" });
  assert.deepEqual(parseCheck(fs.files[path]), { prompt: "Login still works", response: "", verify: "npm test -- login" });
  assert.match(fs.files[path], /Broke twice\./);
});

test("a refused check writes nothing", async () => {
  const fs = memFs();
  await assert.rejects(addRegressionCheck(fs, { title: "x", verify: "", why: "" }, async () => undefined), /Name the check/);
  assert.deepEqual(fs.files, {});
});

test("the regression index has one shape and one output folder everywhere it is written", () => {
  // loop-kit decides where a Regression loop's reports go; the index must name the same folder.
  const loop = { config: { stages: [{ enabled: true, kind: "regressionSweep" }] } } as unknown as Parameters<typeof archiveRoot>[0];
  assert.equal(archiveRoot(loop), REGRESSION_OUTPUT);
  // A new project's scaffolded index is byte-identical to the synced one, so opening Settings never rewrites it.
  const rs = readFileSync(new URL("../../../../desktop/workspace-core/src/project/scaffold.rs", import.meta.url), "utf8");
  const literal = /regressions\/index\.json"\), "((?:[^"\\]|\\.)*)"\)/.exec(rs)?.[1];
  assert.ok(literal, "scaffold.rs writes regressions/index.json");
  assert.equal(JSON.parse(`"${literal}"`), regressionIndexText([]));
});
