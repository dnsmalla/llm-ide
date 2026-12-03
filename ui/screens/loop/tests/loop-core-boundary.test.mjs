// Guard the Loop core (ui/screens/loop/native/**/*.ts, tests excluded) against new dependencies on the rest of the desktop UI.
// Core files are pure logic; app glue lives in *-host.ts / *-wiring.ts files on purpose. Allowed imports:
// anything inside native/ itself, ui/kit, generated task data (ui/screens/tasks/*.generated.ts), type-only, and bare packages.
// Any other import must be in BASELINE, and the baseline may only shrink.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(fileURLToPath(import.meta.url), "../../../../..");
const NATIVE = join(REPO, "ui/screens/loop/native");
const NATIVE_DIR = NATIVE + sep;
const KIT_DIR = join(REPO, "ui/kit") + sep;
const GENERATED_DIR = join(REPO, "ui/screens/tasks") + sep;

/** Core files are .ts files under native/ (any depth, tests/ and dot-folders skipped), except these suffixes. */
const NOT_CORE_SUFFIXES = [".tsx", ".d.ts", ".generated.ts", "-host.ts", "-wiring.ts"];

// Imports from Loop core files into app code that existed when this guard was added (2026-12-03, LLM skeleton plan P0).
// This list may only shrink: move app glue into a *-host.ts or *-wiring.ts file, or inject it, then delete the entry. Never add one.
const BASELINE = {
  "approvals.ts": ["../../shell/host.ts"],
  "default-stage.ts": ["../../chat/approvals/digest.ts"],
  "factory.ts": ["../../settings/repo-config.ts", "../../tasks/repo-link.ts"],
  "improve/changes-log.ts": ["../../../chat/approvals/redact.ts"],
  "issue-trail.ts": ["../../explorer/scm/model.ts"],
  "loop-branch.ts": ["../../factory/board-model.ts"],
  "pick-input-path.ts": ["../../shell/host", "../../shell/host-prefs"],
  "ship-model.ts": ["../../settings/repo-config.ts"],
  "stage-exec.ts": ["../../autotasks/native/model.ts"],
};

/** Whether a module specifier is allowed from a file in `fileDir` (type-only imports are checked by the caller). */
function allowedSpec(fileDir, spec) {
  if (spec.startsWith("./")) return true;
  if (!spec.startsWith(".") && !spec.startsWith("/")) return true; // bare package
  const abs = resolve(fileDir, spec);
  if (abs.startsWith(NATIVE_DIR) || abs.startsWith(KIT_DIR)) return true; // the Loop core itself, or the shared kit
  return abs.startsWith(GENERATED_DIR) && abs.endsWith(".generated.ts");
}

/** Classify one import/export-from/bare-import statement. Returns { spec, typeOnly, allowed }. */
export function classify(fileDir, statement) {
  const m = /^\s*(?:import|export)\s+(type\s+)?[^;'"]*?\bfrom\s*["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/.exec(statement);
  if (!m) throw new Error(`not an import statement: ${statement}`);
  const spec = m[2] ?? m[3];
  const typeOnly = Boolean(m[1]);
  return { spec, typeOnly, allowed: typeOnly || allowedSpec(fileDir, spec) };
}

const STATEMENT_RE = /^[ \t]*(?:import|export)\s[^;'"]*?\bfrom\s*["'][^"']+["']|^[ \t]*import\s+["'][^"']+["']/gm;
// A dynamic import or require is a run-time dependency too; it is judged like a value import.
const DYNAMIC_RE = /\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g;

/** Import statements of one core file (a path relative to native/), in source order (comments removed first). */
function scan(file) {
  const dir = dirname(join(NATIVE, file));
  const src = readFileSync(join(NATIVE, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
  const statics = [...src.matchAll(STATEMENT_RE)].map((m) => classify(dir, m[0]));
  const dynamics = [...src.matchAll(DYNAMIC_RE)].map((m) => ({ spec: m[1], typeOnly: false, allowed: allowedSpec(dir, m[1]) }));
  return [...statics, ...dynamics];
}

/** Every core file under `dir`, as paths relative to native/ with forward slashes. */
function coreFilesUnder(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "tests" && !e.name.startsWith(".")) out.push(...coreFilesUnder(path));
    } else if (e.isFile() && e.name.endsWith(".ts") && !NOT_CORE_SUFFIXES.some((s) => e.name.endsWith(s))) {
      out.push(relative(NATIVE, path).split(sep).join("/"));
    }
  }
  return out;
}

const coreFiles = coreFilesUnder(NATIVE).sort();

test("the scan finds the core files", () => {
  assert.ok(coreFiles.length >= 20, `only ${coreFiles.length} core files found`);
  for (const name of ["runner.ts", "model.ts", "stage-exec.ts"]) {
    assert.ok(coreFiles.includes(name), `${name} should be a core file`);
  }
  assert.ok(!coreFiles.includes("run-manager-host.ts"), "run-manager-host.ts is app glue, not a core file");
  assert.ok(coreFiles.includes("improve/changes-log.ts"), "subfolders of native/ are core too");
});

test("no core file imports app code beyond the baseline", () => {
  const collected = [];
  for (const file of coreFiles) {
    for (const c of scan(file)) {
      if (!c.allowed && !(BASELINE[file] ?? []).includes(c.spec)) collected.push(`${file}: ${c.spec}`);
    }
  }
  assert.deepEqual(
    collected,
    [],
    `new forbidden import(s) in Loop core: ${collected.join(", ")}. Inject the dependency or move the code to a -host.ts/-wiring.ts file.`,
  );
});

test("the baseline holds only live entries", () => {
  const stale = [];
  for (const [file, specs] of Object.entries(BASELINE)) {
    if (!coreFiles.includes(file)) {
      stale.push(`${file} (not a core file)`);
      continue;
    }
    const live = scan(file).filter((c) => !c.allowed).map((c) => c.spec);
    for (const spec of specs) {
      if (!live.includes(spec)) stale.push(`${file}: ${spec}`);
    }
  }
  assert.deepEqual(stale, [], `remove the stale baseline entry: the import is gone (${stale.join(", ")})`);
});

test("the allowed rules are exercised", () => {
  assert.ok(
    coreFiles.some((file) => scan(file).some((c) => c.spec.startsWith("./"))),
    "expected at least one core file with a same-folder ./ import",
  );
  assert.ok(
    coreFiles.some((file) => scan(file).some((c) => !c.typeOnly && c.spec.startsWith("../") && resolve(dirname(join(NATIVE, file)), c.spec).startsWith(KIT_DIR))),
    "expected at least one core file importing from ui/kit",
  );
  const sample = classify(NATIVE, 'import type { FsApi } from "../../explorer/fs";');
  assert.deepEqual(sample, { spec: "../../explorer/fs", typeOnly: true, allowed: true });
  assert.deepEqual([..."const m = await import(\"../../shell/host\");".matchAll(DYNAMIC_RE)].map((m) => allowedSpec(NATIVE, m[1])), [false], "a dynamic import of app code is caught");
});
