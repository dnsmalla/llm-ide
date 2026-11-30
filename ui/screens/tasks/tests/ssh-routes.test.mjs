// Every task route that runsOverSsh allows must reach only host commands that work over SSH. The lists come from
// desktop/src-tauri/src/ssh_parity.rs, the one classification, read the same way as the Loop's ssh-parity test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TASKS } from "../registry.generated.ts";
import { runsOverSsh } from "../model.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCREENS = join(HERE, "../..");
const PARITY_RS = join(HERE, "../../../../desktop/src-tauri/src/ssh_parity.rs");

/** The files each allowed route reaches, reviewed by hand. A new allowed route must be added here with its files. */
const COMMON = ["tasks/runner.ts", "tasks/run-registered.ts", "tasks/scheduler-host.ts", "tasks/repo-link.ts", "settings/repo-config.ts"];
const ROUTE_FILES = new Map([
  ["shell", [...COMMON, "loop/native/stage-exec.ts"]],
  ["agent", COMMON],
  ["core-route", COMMON],
  ["desktop-action:factory.start", [...COMMON, "loop/native/run-manager-host.ts"]],
  ["desktop-action:factory.ship-review", [...COMMON, "tasks/ship-review.ts"]],
]);

/**
 * Host commands a reviewed route may name although they are SSH_NOT_YET. Each one is behind the ssh guard in its file
 * and no route in ROUTE_FILES reaches its call: the Loop's Graph stage is the only caller.
 */
const GUARDED_NOT_REACHED = new Map([
  ["graph_generate", { file: "loop/native/stage-exec.ts", why: "behind `if (ctx.serverFiles)`; only the Graph stage calls it, the Regression shell stage never does" }],
]);

function listBody(rs, name) {
  const m = new RegExp(`pub const ${name}:[^=]*=\\s*&\\[([\\s\\S]*?)\\];`).exec(rs);
  if (!m) throw new Error(`ssh_parity.rs has ${name}`);
  return m[1];
}

const RS = readFileSync(PARITY_RS, "utf8");
const SHARED = new Set([...listBody(RS, "SHARED").matchAll(/"([^"]+)"/g)].map((m) => m[1]));
const MAC_ONLY = new Set([...listBody(RS, "MAC_ONLY").matchAll(/\("([^"]+)",\s*"[^"]*"\)/g)].map((m) => m[1]));
const SSH_NOT_YET = new Set([...listBody(RS, "SSH_NOT_YET").matchAll(/"([^"]+)"/g)].map((m) => m[1]));
const CLASSIFIED = new Set([...SHARED, ...MAC_ONLY, ...SSH_NOT_YET]);

/** Host command names a source file calls, direct calls and quoted names of classified commands. */
function hostCalls(file) {
  const text = readFileSync(join(SCREENS, file), "utf8");
  const names = new Set();
  for (const m of text.matchAll(/\b(?:\w+\.)?(?:host|invokeHost|invoke)(?:<[^>]*>)?\(\s*"([a-z0-9_]+)"/g)) names.add(m[1]);
  for (const m of text.matchAll(/"([a-z0-9_]+)"/g)) if (CLASSIFIED.has(m[1])) names.add(m[1]);
  return names;
}

function allowedRouteKeys() {
  const keys = new Set();
  for (const t of TASKS) {
    if (!t.requiresLocalHost || !runsOverSsh(t)) continue;
    keys.add(t.runner.kind === "desktop-action" ? `desktop-action:${t.runner.action}` : t.runner.kind);
  }
  return keys;
}

test("every route runsOverSsh allows for a registry task has its reviewed file list", () => {
  for (const key of allowedRouteKeys()) assert.ok(ROUTE_FILES.has(key), `${key} needs its files reviewed in ROUTE_FILES`);
});

test("the reviewed files exist and name at least one host command, so the check is not vacuous", () => {
  for (const [route, files] of ROUTE_FILES) {
    for (const file of files) assert.ok(existsSync(join(SCREENS, file)), `${route}: ${file} exists`);
    const names = new Set(files.flatMap((f) => [...hostCalls(f)]));
    assert.ok(names.has("loop_work_root") || names.has("loop_changed_paths"), `${route} reaches the revert guard`);
  }
});

test("every host command an allowed route can reach is SHARED or MAC_ONLY (the guarded exceptions aside)", () => {
  const failures = [];
  for (const [route, files] of ROUTE_FILES) {
    for (const file of files) {
      for (const name of hostCalls(file)) {
        if (SHARED.has(name) || MAC_ONLY.has(name)) continue;
        const guarded = GUARDED_NOT_REACHED.get(name);
        if (guarded && guarded.file === file) continue;
        failures.push(`${route}: ${name} (${file}) is ${SSH_NOT_YET.has(name) ? "SSH_NOT_YET" : "unclassified"}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("the guarded exception is still a real, SSH_NOT_YET command in the file it names", () => {
  for (const [name, { file }] of GUARDED_NOT_REACHED) {
    assert.ok(SSH_NOT_YET.has(name), `${name} is SSH_NOT_YET`);
    assert.ok(hostCalls(file).has(name), `${name} is still called from ${file}`);
  }
});
