import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SERVER_OUTDATED_TEXT } from "../../../kit/src/server-outdated.ts";

// The Rust side shows the same "server part is older" text for every screen that is not a notes command (Doc Gen,
// graph, Loop). Its literal lives in ssh_workspace.rs; this test reads it there, so the two cannot drift apart.
const RUST_SOURCE = new URL("../../../../desktop/src-tauri/src/ssh_workspace.rs", import.meta.url);

function rustVersionMessage(): string {
  const source = readFileSync(RUST_SOURCE, "utf8");
  const match = /pub\(crate\) const VERSION_MESSAGE: &str = "((?:[^"\\]|\\.)*)";/.exec(source);
  assert.ok(match, "VERSION_MESSAGE is declared in ssh_workspace.rs");
  return match[1]!;
}

test("the Rust server-part text and the Library and Settings text are the same sentence", () => {
  assert.equal(rustVersionMessage(), SERVER_OUTDATED_TEXT);
});
