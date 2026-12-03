// Every host command the Doc Gen and Visual screens call must work in SSH server mode, be an explicit Mac-only action, or be
// proven to sit behind an ssh guard in the UI. The lists are read from desktop/src-tauri/src/ssh_parity.rs, the one
// classification (the same contract the Loop screen's parity test enforces for its own folder).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DOCGEN_DIR = join(HERE, "..");
const PARITY_RS = join(HERE, "../../../../desktop/src-tauri/src/ssh_parity.rs");

/**
 * Commands the Doc Gen folder calls only behind an ssh guard. `file` is the file that holds the call, `count` the
 * number of calls in it, and `guard` must match within `window` lines above each call. The check is textual: it fails
 * when the guard is removed, moved below the call, or the call moves to another file.
 */
const SSH_GUARDED = new Map([
  ["docgen_destination_pick", {
    reason: "opens this Mac's native folder dialog; in ssh mode the screen asks for a folder on the server instead",
    file: "section.tsx", count: 1, guard: /onPickExternal=\{available && !serverFiles/, window: null,
  }],
  ["reveal_in_os", {
    reason: "reveals a file in this Mac's file manager; in ssh mode Reveal copies the server path",
    file: "section.tsx", count: 1, guard: /if \(serverFiles\)/, window: 6,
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

/** Source text of every Doc Gen file, keyed by its base name when unique, else by its path under the folder. */
const SOURCES = new Map(sourceFiles(DOCGEN_DIR).map((file) => [file.slice(DOCGEN_DIR.length + 1).replaceAll("\\", "/"), readFileSync(file, "utf8")]));

/**
 * Each host command the Doc Gen folder mentions, with its file and line. Two passes so the scan cannot go vacuous: a
 * call through `invoke`, `invokeHost` or a `host` wrapper (optionally with a type argument), and any quoted name that is
 * a classified parity command (a command passed around as a string).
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
  const seen = new Set();
  return found.filter((o) => {
    const key = `${o.name}|${o.file}|${o.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

test("parity lists are parsed from ssh_parity.rs", () => {
  assert.ok(SHARED.has("docgen_save_external"));
  assert.ok(MAC_ONLY.has("reveal_in_os"));
  assert.ok(SHARED.has("docgen_destination_set_server"));
});

test("the scan sees the Doc Gen host calls, including the mermaid and attach helpers", () => {
  const found = commandOccurrences();
  assert.ok(found.some((o) => o.name === "docgen_save_external" && o.file === "section.tsx"), "a direct invokeHost call");
  assert.ok(found.some((o) => o.name === "mermaid_runtime_status" && o.file === "mermaid/binding.ts"), "a call in the mermaid binding");
  assert.ok(found.some((o) => o.name === "attach_read" && o.file === "template-file.ts"), "a call in a helper");
});

test("every host command the Doc Gen folder calls is SHARED, MAC_ONLY, or proven ssh-guarded", () => {
  const failures = [];
  for (const { name, file } of commandOccurrences()) {
    if (SHARED.has(name) || MAC_ONLY.has(name)) continue;
    if (SSH_GUARDED.has(name)) continue;
    failures.push(`${name} (${file})`);
  }
  assert.deepEqual(failures, [], "each command needs an ssh path, a Mac-only classification with a reason, or a reviewed guard");
});

test("no Doc Gen command is still SSH_NOT_YET", () => {
  const stillNotYet = commandOccurrences().filter((o) => SSH_NOT_YET.has(o.name)).map((o) => `${o.name} (${o.file})`);
  assert.deepEqual(stillNotYet, []);
});

for (const [name, spec] of SSH_GUARDED) {
  test(`ssh guard for ${name}: the call is in its reviewed file and sits behind the ssh check`, () => {
    assert.ok(SHARED.has(name) || MAC_ONLY.has(name), `${name} is classified`);
    const occurrences = commandOccurrences().filter((o) => o.name === name);
    assert.equal(occurrences.length, spec.count, `${name} call count`);
    assert.ok(occurrences.every((o) => o.file === spec.file), `${name} is called only from ${spec.file}`);
    const lines = SOURCES.get(spec.file).split("\n");
    // window null: the guard is where the screen wires the action (the call sits in a helper it reaches through a prop).
    if (spec.window === null) {
      assert.match(SOURCES.get(spec.file), spec.guard, `${spec.file} wires ${name} only when not in ssh mode`);
      return;
    }
    for (const o of occurrences) {
      const above = lines.slice(Math.max(0, o.line - 1 - spec.window), o.line).join("\n");
      assert.match(above, spec.guard, `${spec.file}:${o.line} is not behind the ssh guard within ${spec.window} lines`);
    }
  });
}
