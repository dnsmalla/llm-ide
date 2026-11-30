// SSH server mode admits exactly the host commands the Rust side shares with the server (ssh_parity.rs SHARED), plus a
// short reviewed list of Mac-local actions. The drift test reads SHARED from the Rust file, so the two lists cannot diverge.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "./helpers.mjs";

const {
  setHostBridge, setRemoteModeProvider, setSshModeProvider, invokeHost, SSH_SHARED_COMMANDS, SSH_MAC_LOCAL_ADMITTED,
} = await load("host.ts");

const HERE = dirname(fileURLToPath(import.meta.url));
const PARITY_RS = join(HERE, "../../../../desktop/src-tauri/src/ssh_parity.rs");
const RS = readFileSync(PARITY_RS, "utf8");

function listBody(name) {
  const m = new RegExp(`pub const ${name}:[^=]*=\\s*&\\[([\\s\\S]*?)\\];`).exec(RS);
  assert.ok(m, `ssh_parity.rs has ${name}`);
  return m[1];
}
const SHARED = new Set([...listBody("SHARED").matchAll(/"([^"]+)"/g)].map((m) => m[1]));
const MAC_ONLY = new Set([...listBody("MAC_ONLY").matchAll(/\("([^"]+)",\s*"[^"]*"\)/g)].map((m) => m[1]));
const SSH_NOT_YET = new Set([...listBody("SSH_NOT_YET").matchAll(/"([^"]+)"/g)].map((m) => m[1]));

/** Whether invokeHost lets `command` through in the given mode (`ssh` or hub). Refusals are the remote_mode error. */
async function admitted(command, { ssh }) {
  setHostBridge({ async invoke() { return null; } });
  setRemoteModeProvider(() => true);
  setSshModeProvider(() => ssh);
  try {
    await invokeHost(command);
    return true;
  } catch (e) {
    assert.equal(e.code, "remote_mode", `${command}: only the remote-mode refusal is expected`);
    return false;
  } finally {
    setRemoteModeProvider(() => false);
    setSshModeProvider(() => false);
    setHostBridge(null);
  }
}

test("ssh mode admits the server-shared commands that were refused before, and hub mode still refuses them", async () => {
  for (const command of ["notes_root_get", "loop_worktree_list", "graph_generate", "docgen_save_external"]) {
    assert.equal(await admitted(command, { ssh: true }), true, `${command} in ssh mode`);
    assert.equal(await admitted(command, { ssh: false }), false, `${command} in hub mode`);
  }
});

test("capture_start (Mac-only) is refused in ssh mode", async () => {
  assert.equal(await admitted("capture_start", { ssh: true }), false);
});

test("fs_open_pdf stays refused in ssh mode: it opens the file in this Mac's viewer", async () => {
  assert.equal(await admitted("fs_open_pdf", { ssh: true }), false);
});

test("the UI shared set equals SHARED in ssh_parity.rs exactly (drift test, both directions)", () => {
  const ui = [...SSH_SHARED_COMMANDS].sort();
  const rust = [...SHARED].sort();
  assert.deepEqual(ui.filter((c) => !SHARED.has(c)), [], "in the UI set but not in SHARED");
  assert.deepEqual(rust.filter((c) => !SSH_SHARED_COMMANDS.has(c)), [], "in SHARED but not in the UI set");
  assert.deepEqual(ui, rust);
});

test("ssh mode admits no SSH_NOT_YET or MAC_ONLY command beyond the remote-safe ones and the reviewed list", async () => {
  const failures = [];
  for (const command of new Set([...MAC_ONLY, ...SSH_NOT_YET])) {
    const sshOk = await admitted(command, { ssh: true });
    if (!sshOk) continue;
    const hubOk = await admitted(command, { ssh: false });
    if (hubOk) continue; // remote-safe: admitted in every remote mode already
    if (SSH_NOT_YET.has(command)) failures.push(`${command}: SSH_NOT_YET admitted in ssh mode`);
    else if (!SSH_MAC_LOCAL_ADMITTED.has(command)) failures.push(`${command}: MAC_ONLY admitted in ssh mode without a reviewed reason`);
  }
  assert.deepEqual(failures, []);
});

test("every reviewed Mac-local entry is a MAC_ONLY command with a written reason", () => {
  for (const [command, reason] of SSH_MAC_LOCAL_ADMITTED) {
    assert.ok(MAC_ONLY.has(command), `${command} is classified MAC_ONLY`);
    assert.ok(typeof reason === "string" && reason.length > 20, `${command} has a reason`);
  }
});
