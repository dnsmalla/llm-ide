// The Library's notes-folder commands are classified in desktop/src-tauri/src/ssh_parity.rs, the one classification the
// SSH parity tests read. Choosing and clearing the folder over SSH makes them SHARED, and the native dialog stays Mac-only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PARITY_RS = join(HERE, "../../../../desktop/src-tauri/src/ssh_parity.rs");

function listBody(rs, name) {
  const m = new RegExp(`pub const ${name}:[^=]*=\\s*&\\[([\\s\\S]*?)\\];`).exec(rs);
  assert.ok(m, `ssh_parity.rs has ${name}`);
  return m[1];
}

const RS = readFileSync(PARITY_RS, "utf8");
const SHARED = new Set([...listBody(RS, "SHARED").matchAll(/"([^"]+)"/g)].map((m) => m[1]));
const MAC_ONLY = new Set([...listBody(RS, "MAC_ONLY").matchAll(/\("([^"]+)",\s*"[^"]*"\)/g)].map((m) => m[1]));

test("the notes folder commands read by the Library are SHARED over SSH", () => {
  for (const name of ["notes_root_get", "notes_list", "notes_read", "notes_heads", "notes_root_set_server", "notes_root_clear"]) {
    assert.ok(SHARED.has(name), `${name} is SHARED`);
  }
});

test("the native notes-folder dialog stays Mac-only; SSH chooses through the server picker", () => {
  assert.ok(MAC_ONLY.has("notes_root_choose"), "notes_root_choose is MAC_ONLY");
  assert.ok(!SHARED.has("notes_root_choose"));
});
