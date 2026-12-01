// A lost SSH link reaches screens as a real Error with its code: printable as text, still recognised as lost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./helpers.mjs";

// load() resolves from ui/screens/shell. One bundle, so the module under test and the check share state.
const host = await load("./host.ts");
const { isLostConnection } = await load("../loop/native/stage-exec.ts");

// The exact JSON the host sends for a lost link (pinned in desktop/src-tauri/src/loop_backend_tests.rs).
const WIRE = JSON.parse('{"code":"lost_connection","message":"The connection to the server was lost."}');

async function failWith(value) {
  host.setHostBridge({ invoke: async () => { throw value; } });
  try {
    await host.invokeHost("loop_worktree_diff", {});
    assert.fail("expected a rejection");
  } catch (e) {
    return e;
  } finally {
    host.setHostBridge(null);
  }
}

test("a lost link becomes an Error with its message and code", async () => {
  const e = await failWith(WIRE);
  assert.ok(e instanceof Error);
  assert.equal(e.message, "The connection to the server was lost.");
  assert.equal(String(e instanceof Error ? e.message : e), "The connection to the server was lost.");
  assert.equal(isLostConnection(e), true);
});

test("other coded refusals keep their original object shape", async () => {
  const refusal = { code: "approval_stale", message: "Approve the stage again." };
  const e = await failWith(refusal);
  assert.equal(e, refusal);
});

test("a plain string error passes through unchanged", async () => {
  assert.equal(await failWith("boom"), "boom");
});
