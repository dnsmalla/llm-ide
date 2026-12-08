// Pins the controller's safety boundaries by reading the engine source. Each test names one boundary: which file may
// reach the shell, which approvals and permissions the engine never touches, which core paths and host commands it
// may name, which data keys exist, and that every loop run it starts is scheduled.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(fileURLToPath(import.meta.url), "../../../../..");
const ENGINE_DIR = resolve(REPO, "ui/screens/controller/engine");

/** Removes block comments and line comments. A `//` counts as a comment only when it starts the line or follows
 * whitespace, and an even number of quote characters precedes it on that line, so a URL inside a string survives. */
function stripComments(raw) {
  const noBlocks = raw.replace(/\/\*[\s\S]*?\*\//g, "");
  return noBlocks
    .split("\n")
    .map((line) => {
      for (let i = 0; i < line.length - 1; i += 1) {
        if (line[i] !== "/" || line[i + 1] !== "/") continue;
        if (i > 0 && !/\s/.test(line[i - 1])) continue;
        const before = line.slice(0, i);
        const quotes = (before.match(/["'`]/g) ?? []).length;
        if (quotes % 2 === 0) return before;
      }
      return line;
    })
    .join("\n");
}

const sources = readdirSync(ENGINE_DIR)
  .filter((name) => name.endsWith(".ts"))
  .sort()
  .map((name) => [name, stripComments(readFileSync(resolve(ENGINE_DIR, name), "utf8"))]);

test("only controller-host.ts imports the shell runtime or a host file", () => {
  for (const [name, text] of sources) {
    if (name === "controller-host.ts") continue;
    assert.doesNotMatch(
      text,
      /from\s+["'][^"']*-host(\.ts)?["']|from\s+["'][^"']*shell\/(host|runtime|project-store)(\.ts)?["']|@tauri-apps/,
      name,
    );
  }
});

test("no engine file approves a loop, ships, merges or touches a permission", () => {
  for (const [name, text] of sources) {
    assert.doesNotMatch(
      text,
      /\bapproveLoop\b|\bapproveStage\b|loop_approve_|\bshipHeldRun\b|\/kb\/loop\/ship|\/auth\/me\/secrets|workspace-trust|tool-approvals|\bpermissionMode\b|loadOrCreateFactoryLoop/,
      name,
    );
  }
});

test("the core paths and host commands the engine names are a fixed list", () => {
  const all = sources.map(([, text]) => text).join("\n");
  const paths = new Set([...all.matchAll(/["'`](\/(?:kb|auth|admin|bus|host-api)\/[^"'`?]*)/g)].map((m) => m[1]));
  const commands = new Set(
    [...all.matchAll(/\b(?:host|invokeHost)(?:<[^>]*>)?\(\s*["']([a-z_]+)["']/g)].map((m) => m[1]),
  );
  assert.deepEqual([...paths].sort(), ["/auth/me/prefs", "/kb/loop/agent-run", "/kb/routing-tiers"]);
  assert.deepEqual([...commands].sort(), ["get_prefs", "loop_work_root", "set_prefs"]);
});

test("the data-key table is exactly the six keys and none is a never-set name", async () => {
  const { DATA_KEYS } = await import("../engine/key-table.ts");
  const { neverSetReason } = await import("../engine/data-keys.ts");
  assert.deepEqual(DATA_KEYS.map((k) => k.id).sort(), [
    "autotasks.config",
    "desktop.prefs",
    "loop.definition",
    "loop.schedule",
    "routing.tiers",
    "ui.prefs",
  ]);
  for (const k of DATA_KEYS) assert.equal(neverSetReason(k.id), null, k.id);
});

test("every loop run the engine starts is a scheduled one", () => {
  const targets = sources.find(([name]) => name === "targets.ts")[1];
  assert.match(targets, /scheduled:\s*true/);
  for (const [name, text] of sources) assert.doesNotMatch(text, /scheduled:\s*false/, name);
});

test("Revert asks the refusal before it writes", () => {
  const revert = sources.find(([name]) => name === "revert.ts")[1];
  const refusal = revert.search(/revertRefusal|defaultRevertRefusal/);
  const write = revert.search(/\.write\(/);
  assert.ok(refusal !== -1 && write !== -1 && refusal < write);
});
