// Every host command the Loop native screen and the Factory screens call must work in SSH server mode, be an explicit
// Mac-only action, or be proven to sit behind the ssh guard. The lists are read from desktop/src-tauri/src/ssh_parity.rs,
// the one classification.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const NATIVE_DIR = join(HERE, "..");
// Factory runs on the Loop backend, so its screens are scanned too. Auto Tasks and the task registry run Loop stages and
// Factory runs in ssh mode, so they are scanned as well. The Library's notes and folder actions reach the server too. Keys are paths relative to ui/screens, so a file name that
// exists in two folders cannot be mistaken for the other.
const SCREENS_DIR = join(HERE, "../../..");
const SCAN_DIRS = [NATIVE_DIR, join(SCREENS_DIR, "factory"), join(SCREENS_DIR, "autotasks"), join(SCREENS_DIR, "tasks"), join(SCREENS_DIR, "library")];
const PARITY_RS = join(HERE, "../../../../../desktop/src-tauri/src/ssh_parity.rs");

/**
 * Commands the Loop calls only behind an ssh guard. Each entry pins the call sites (`calls`: file and count, so a new
 * call fails the test) and the guard text that must appear within `window` lines above each call (`guards`: `count`
 * located lines in `file`). The guard check is a textual proof, not a control-flow one: it fails when the guard is
 * removed, moved below the call, or the call moves to another file.
 */
const SSH_GUARDED = new Map([
  ["graph_generate", {
    reason: "graph generation is not available in ssh mode yet (Ruling 13); the Graph stage is skipped and Test Map falls back",
    calls: [{ file: "loop/native/stage-exec.ts", count: 2 }],
    guards: [{ file: "loop/native/stage-exec.ts", locate: /ctx\.host\("graph_generate"/, count: 2, guard: /if \(ctx\.serverFiles\)|!ctx\.serverFiles/, window: 12 }],
  }],
  ["pick_folder_redeem", {
    reason: "reached only through pickInputPath, and the \"+\" button that calls it is hidden in ssh mode",
    calls: [{ file: "loop/native/pick-input-path.ts", count: 1 }],
    guards: [
      { file: "loop/native/NativeLoopScreen.tsx", locate: /pickInputPath\(/, count: 1, guard: /\{serverFiles \? null : </, window: 3 },
      // The Factory's run bar has no JSX guard of its own: the picker runs from pickFolder, which returns first in ssh mode.
      { file: "factory/LoopRuns.tsx", locate: /pickInputPath\(/, count: 1, guard: /if \(serverFiles\) return;/, window: 6 },
    ],
  }],
]);

function listBody(rs, name) {
  const m = new RegExp(`pub const ${name}:[^=]*=\\s*&\\[([\\s\\S]*?)\\];`).exec(rs);
  assert.ok(m, `ssh_parity.rs has ${name}`);
  return m[1];
}

const RS = readFileSync(PARITY_RS, "utf8");
const SHARED = new Set([...listBody(RS, "SHARED").matchAll(/"([^"]+)"/g)].map((m) => m[1]));
const MAC_ONLY = new Set([...listBody(RS, "MAC_ONLY").matchAll(/\("([^"]+)",\s*"[^"]*"\)/g)].map((m) => m[1]));
const SSH_NOT_YET = new Set([...listBody(RS, "SSH_NOT_YET").matchAll(/"([^"]+)"/g)].map((m) => m[1]));
const CLASSIFIED = new Set([...SHARED, ...MAC_ONLY, ...SSH_NOT_YET]);

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== "tests" && name !== "node_modules") out.push(...sourceFiles(path));
    } else if (/\.tsx?$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

/** Source text of every scanned file, keyed by its path relative to ui/screens (e.g. `loop/native/stage-exec.ts`). */
const SOURCES = new Map(SCAN_DIRS.flatMap((dir) => sourceFiles(dir)).map((file) => [file.slice(SCREENS_DIR.length + 1), readFileSync(file, "utf8")]));

/**
 * Each host command name the Loop native folder mentions, with its file. Two passes so the scan cannot go vacuous:
 * a call through any receiver (`ctx.host("x"`, `invokeHost<T>("x"`, `invoke("x"`), and any quoted name that is a
 * classified parity command (a command passed around as a string, e.g. a wrapper's argument).
 */
function commandOccurrences() {
  const found = [];
  const callRe = /\b(?:\w+\.)?(?:host|invokeHost|invoke)(?:<[^>]*>)?\(\s*"([a-z0-9_]+)"/g;
  const literalRe = /"([a-z0-9_]+)"/g;
  for (const [file, text] of SOURCES) {
    const lineOf = (index) => text.slice(0, index).split("\n").length;
    for (const m of text.matchAll(callRe)) found.push({ name: m[1], file, line: lineOf(m.index) });
    for (const m of text.matchAll(literalRe)) if (CLASSIFIED.has(m[1])) found.push({ name: m[1], file, line: lineOf(m.index) });
  }
  // A call matches both passes: one occurrence per name, file and line.
  const seen = new Set();
  return found.filter((o) => {
    const key = `${o.name}|${o.file}|${o.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The 1-based line numbers where `re` matches in `text`. */
function linesMatching(text, re) {
  const lines = text.split("\n");
  const hits = [];
  lines.forEach((line, i) => { if (new RegExp(re.source).test(line)) hits.push(i); });
  return { lines, hits };
}

test("parity lists are parsed from ssh_parity.rs", () => {
  assert.ok(SHARED.has("git_status"));
  assert.ok(MAC_ONLY.has("reveal_in_os"));
  assert.ok(SHARED.has("loop_run_stage"));
  assert.ok(SSH_NOT_YET.has("project_open"));
});

test("the scan sees the Loop's known host calls, including ones through a ctx wrapper", () => {
  const found = commandOccurrences();
  assert.ok(found.some((o) => o.name === "loop_worktree_list" && o.file === "loop/native/NativeLoopScreen.tsx"), "a direct invokeHost call");
  assert.ok(found.some((o) => o.name === "graph_generate" && o.file === "loop/native/stage-exec.ts"), "a ctx.host wrapper call");
  assert.ok(found.some((o) => o.name === "pick_folder_redeem" && o.file === "loop/native/pick-input-path.ts"), "a host call in a helper");
});

test("the scan covers the Factory screens: their host calls are found and classified", () => {
  const found = commandOccurrences();
  assert.ok(found.some((o) => o.name === "loop_worktree_list" && o.file === "factory/Board.tsx"), "the Factory board lists worktrees");
  assert.ok(found.some((o) => o.name === "loop_worktree_list" && o.file === "factory/LoopRuns.tsx"), "the run bar's loop board lists worktrees");
  for (const { name, file } of found) if (file.startsWith("factory/")) assert.ok(SHARED.has(name) || MAC_ONLY.has(name), `${name} (${file}) is classified`);
});

test("the scan covers Auto Tasks and the task registry: their host calls are found and classified", () => {
  const found = commandOccurrences();
  assert.ok(found.some((o) => o.name === "loop_changed_paths" && o.file === "tasks/scheduler-host.ts"), "the scheduler's revert guard");
  assert.ok(found.some((o) => o.name === "loop_work_root" && o.file === "tasks/run-registered.ts"), "a registry run's work root");
  for (const { name, file } of found) {
    if (file.startsWith("autotasks/") || file.startsWith("tasks/")) assert.ok(SHARED.has(name) || MAC_ONLY.has(name), `${name} (${file}) is classified`);
  }
});

test("every host command the Loop and Library screens call is SHARED, MAC_ONLY, or proven ssh-guarded", () => {
  const failures = [];
  for (const { name, file } of commandOccurrences()) {
    if (SHARED.has(name) || MAC_ONLY.has(name)) continue;
    if (SSH_GUARDED.has(name)) continue;
    failures.push(`${name} (${file})`);
  }
  assert.deepEqual(failures, [], "each command needs an ssh path, a classification, or a reviewed guard entry");
});

for (const [name, spec] of SSH_GUARDED) {
  test(`ssh guard for ${name}: the call sites are the reviewed ones and each sits behind the ssh check`, () => {
    assert.ok(SSH_NOT_YET.has(name) || MAC_ONLY.has(name), `${name} is still classified as not ssh-ready (${spec.reason})`);
    const occurrences = commandOccurrences().filter((o) => o.name === name);
    for (const call of spec.calls) {
      const n = occurrences.filter((o) => o.file === call.file).length;
      assert.equal(n, call.count, `${name} occurrences in ${call.file}`);
    }
    assert.equal(occurrences.length, spec.calls.reduce((sum, c) => sum + c.count, 0), `${name} is called only from the reviewed files`);
    for (const g of spec.guards) {
      const { lines, hits } = linesMatching(SOURCES.get(g.file), g.locate);
      assert.equal(hits.length, g.count, `${g.file}: ${g.locate} lines`);
      for (const i of hits) {
        const above = lines.slice(Math.max(0, i - g.window), i + 1).join("\n");
        assert.match(above, g.guard, `${g.file}:${i + 1} is not behind the ssh guard within ${g.window} lines`);
      }
    }
  });
}
