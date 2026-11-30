// Every host command the Loop screen calls must work in SSH server mode, be an explicit Mac-only action, or sit
// behind the ssh branch. The lists are read from desktop/src-tauri/src/ssh_parity.rs, the one classification.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const NATIVE_DIR = join(HERE, "..");
const PARITY_RS = join(HERE, "../../../../../desktop/src-tauri/src/ssh_parity.rs");

/**
 * Loop host commands that are still SSH_NOT_YET on this branch. Removed when Task 8 lands: every `loop_*` command must
 * then be SHARED or MAC_ONLY. Until then the Loop screen's ssh branches keep them unreachable in ssh mode.
 */
const LOOP_PREFIX_EXCEPTION = "loop_";

/**
 * Commands whose call site is reached only through a caller that hides it in ssh mode. The caller is named so the
 * exception stays reviewable: NativeLoopScreen hides the "+" input-path picker (its only caller) when mode is ssh.
 */
const CALLER_GUARDED = new Map([["pick_folder_redeem", "pick-input-path.ts, reached only from the + button hidden in ssh mode"]]);

function listBody(rs, name) {
  const m = new RegExp(`pub const ${name}:[^=]*=\\s*&\\[([\\s\\S]*?)\\];`).exec(rs);
  assert.ok(m, `ssh_parity.rs has ${name}`);
  return m[1];
}

const RS = readFileSync(PARITY_RS, "utf8");
const SHARED = new Set([...listBody(RS, "SHARED").matchAll(/"([^"]+)"/g)].map((m) => m[1]));
const MAC_ONLY = new Set([...listBody(RS, "MAC_ONLY").matchAll(/\("([^"]+)",\s*"[^"]*"\)/g)].map((m) => m[1]));
const SSH_NOT_YET = new Set([...listBody(RS, "SSH_NOT_YET").matchAll(/"([^"]+)"/g)].map((m) => m[1]));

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

/** Each host command name the Loop native screen calls, with the file it is called from. */
function calledCommands() {
  const calls = [];
  const callRe = /\b(?:invokeHost(?:<[^>]*>)?|invoke)\(\s*"([a-z0-9_]+)"/g;
  for (const file of sourceFiles(NATIVE_DIR)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(callRe)) calls.push({ name: m[1], file: file.slice(NATIVE_DIR.length + 1) });
  }
  return calls;
}

test("parity lists are parsed from ssh_parity.rs", () => {
  assert.ok(SHARED.has("git_status"));
  assert.ok(MAC_ONLY.has("reveal_in_os"));
  assert.ok(SSH_NOT_YET.has("loop_run_stage"));
});

test("every host command the Loop screen calls is SHARED, MAC_ONLY, a loop_* command, or caller-guarded", () => {
  const calls = calledCommands();
  assert.ok(calls.length > 0, "the scan finds the Loop screen's host calls");
  const failures = [];
  for (const { name, file } of calls) {
    if (SHARED.has(name) || MAC_ONLY.has(name)) continue;
    if (name.startsWith(LOOP_PREFIX_EXCEPTION)) continue;
    if (CALLER_GUARDED.has(name)) continue;
    failures.push(`${name} (${file})`);
  }
  assert.deepEqual(failures, [], "each command needs an ssh path or a reviewed exception");
});
