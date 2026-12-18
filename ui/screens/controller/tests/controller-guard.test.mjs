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

/** The text of a function from its header to its matching closing brace (braces counted, so nesting is fine). */
function functionBody(src, name) {
  const header = src.search(new RegExp(`function ${name}\\b`));
  assert.notEqual(header, -1, `${name} not found`);
  let depth = 0;
  for (let i = src.indexOf("{", header); i < src.length; i += 1) {
    if (src[i] === "{") depth += 1;
    if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(header, i + 1);
    }
  }
  throw new Error(`${name} has no closing brace`);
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
      /(?:from|import)\s*\(?\s*["'][^"']*(?:-host(?:\.ts)?|shell\/(?:host|runtime|project-store)(?:\.ts)?)["']|@tauri-apps/,
      name,
    );
  }
});

// `/kb/loop/ship-status` is a read (the MR's CI state, shown in a merge approval); `/kb/loop/ship` itself is never named.
test("no engine file approves a loop, ships or touches a permission", () => {
  for (const [name, text] of sources) {
    assert.doesNotMatch(
      text,
      /\bapproveLoop\b|\bapproveStage\b|loop_approve_|\bshipHeldRun\b|\/kb\/loop\/ship(?!-status)|\/auth\/me\/secrets|workspace-trust|tool-approvals|loadOrCreateFactoryLoop/,
      name,
    );
  }
});

// The Controller is the only thing that merges, and only through merge-host.ts: a merge step asks for a person's approval
// (merge-approval.ts) and then calls the core's merge route once. No other engine file names the route.
test("only merge-host.ts names the merge route", () => {
  for (const [name, text] of sources) {
    if (name === "merge-host.ts") continue;
    assert.doesNotMatch(text, /\/kb\/loop\/merge/, name);
  }
  const host = sources.find(([name]) => name === "merge-host.ts")[1];
  assert.match(host, /\/kb\/loop\/merge/);
});

// An agent step's Chat turn asks for approvals (the Chat's normal Ask mode). Only the host names the mode and the
// execute mode, so no other engine file can widen a turn's permissions or its mode.
test("permissionMode is named only by controller-host.ts, and only as ask", () => {
  for (const [name, text] of sources) {
    if (name === "controller-host.ts") continue;
    assert.doesNotMatch(text, /\bpermissionMode\b/, name);
  }
  const host = sources.find(([name]) => name === "controller-host.ts")[1];
  const modes = [...host.matchAll(/\bpermissionMode\b["']?\s*:\s*("[^"]*"|[\w.]+)/g)].map((m) => m[1]);
  assert.ok(modes.length > 0, "the agent step names its permission mode");
  assert.deepEqual([...new Set(modes)], ['"ask"']);
  // Shorthand or a quoted key that is not a value pair would hide the mode from the check above.
  assert.doesNotMatch(host, /\bpermissionMode\b["']?\s*[,}]/);
});

test("mode: \"execute\" is named only by controller-host.ts", () => {
  for (const [name, text] of sources) {
    if (name === "controller-host.ts") continue;
    assert.doesNotMatch(text, /\bmode["']?\s*:\s*["']execute["']/, name);
  }
  const host = sources.find(([name]) => name === "controller-host.ts")[1];
  assert.ok(/\bmode["']?\s*:\s*["']execute["']/.test(host), "the host sends its turns in execute mode");
});

test("the core paths and host commands the engine names are a fixed list", () => {
  const all = sources.map(([, text]) => text).join("\n");
  const paths = new Set([...all.matchAll(/["'`](\/(?:kb|auth|admin|bus|host-api)\/[^"'`?]*)/g)].map((m) => m[1]));
  const commands = new Set(
    [...all.matchAll(/\b(?:host|invokeHost)(?:<[^>]*>)?\(\s*["']([a-z_]+)["']/g)].map((m) => m[1]),
  );
  // The GETs read what the Chat "/" menu, Library and provider settings show: skills, MCP servers and provider tools.
  // /kb/loop/merge and /kb/loop/ship-status belong to the merge step (merge-host.ts): the approved merge, and the MR's CI state.
  assert.deepEqual([...paths].sort(), ["/auth/me/mcp-plugins", "/auth/me/prefs", "/kb/agent/catalog", "/kb/loop/agent-run", "/kb/loop/merge", "/kb/loop/ship-status", "/kb/providers/catalog", "/kb/routing-tiers"]);
  assert.deepEqual([...commands].sort(), ["get_prefs", "loop_work_root", "set_prefs"]);
});

test("the data-key table is exactly the five keys and none is a never-set name", async () => {
  const { DATA_KEYS } = await import("../engine/key-table.ts");
  const { neverSetReason } = await import("../engine/data-keys.ts");
  assert.deepEqual(DATA_KEYS.map((k) => k.id).sort(), [
    "autotasks.config",
    "desktop.prefs",
    "loop.definition",
    "routing.tiers",
    "ui.prefs",
  ]);
  for (const k of DATA_KEYS) assert.equal(neverSetReason(k.id), null, k.id);
});

// Pins what each key lets a plan name. A later widening of a field list, or a field that becomes editable, fails here.
test("the fields each key lets a plan name are pinned", async () => {
  const { DESKTOP_PREFS, UI_PREFS } = await import("../engine/keys-settings.ts");
  const { AUTOTASKS_CONFIG, LOOP_DEFINITION } = await import("../engine/keys-project.ts");
  const { initialProjectStore } = await import("#loop-core/templates.ts");
  const routing = { tiers: { cheap: { provider: "anthropic", model: "m" } }, features: {} };
  const base = initialProjectStore("npm test");
  const world = { loops: base.loops, loopFile: "ok", taskIds: new Set(["review.code"]), validCron: () => true, hostAvailable: true, routing };
  for (const field of ["loopDefaults", "hostApiTls", "hostApiShell", "hostApiWorkspaceWrite", "features", "remoteServer", "backend", "bypassSkipConfirm"]) {
    assert.match(DESKTOP_PREFS.check({ [field]: true }, world), new RegExp(field), field);
  }
  assert.match(UI_PREFS.check({ nativePlugins: true }, world), /nativePlugins/);
  for (const field of ["promptOverride", "inputPath", "outputPath", "skillName"]) {
    assert.match(AUTOTASKS_CONFIG.check({ taskId: "review.code", [field]: "x" }, world), new RegExp(field), field);
  }
  const cur = structuredClone(base.loops.find((l) => l.defaultKey === "test"));
  const topLevel = [["scopeGlobs", ["**"]], ["isPrimary", !cur.isPrimary], ["defaultKey", null]];
  for (const [field, value] of topLevel) {
    assert.match(LOOP_DEFINITION.check({ ...cur, [field]: value }, world), new RegExp(field), field);
  }
  const configFields = [
    ["reviewMode", "human"],
    ["maxCostUsd", 999],
    ["protectedPathPolicy", "off"],
    ["wallClockBudgetSeconds", cur.config.wallClockBudgetSeconds + 1],
  ];
  for (const [field, value] of configFields) {
    assert.match(LOOP_DEFINITION.check({ ...cur, config: { ...cur.config, [field]: value } }, world), new RegExp(field), field);
  }
});

test("every loop run the engine starts is a scheduled one", () => {
  const targets = sources.find(([name]) => name === "targets.ts")[1];
  // targets.ts builds the request object in a const and passes that const to loopRunItem, so the check follows the name.
  const call = targets.match(/loopRunItem\(\s*[^,()]+,\s*(\w+)\s*\)/);
  assert.ok(call, "targets.ts calls loopRunItem(loop, request)");
  assert.match(targets, new RegExp(`\\b${call[1]}\\b[^=\\n]*=\\s*\\{\\s*scheduled:\\s*true\\b`));
  // A value other than the literal true (or the type boolean) is refused in every engine file.
  for (const [name, text] of sources) assert.doesNotMatch(text, /scheduled:(?!\s*(?:true|boolean)\b)/, name);
});

test("Revert asks the refusal before it writes or removes, and returns on it", () => {
  const revert = sources.find(([name]) => name === "revert.ts")[1];
  const body = functionBody(revert, "revertOne");
  // The call sites only: the definition `function defaultRevertRefusal(` is not a call.
  const refusal = body.search(/\.revertRefusal\(|(?<!function\s)\bdefaultRevertRefusal\(/);
  const write = body.search(/\.write\(/);
  const remove = body.search(/\bremove\(/);
  assert.notEqual(refusal, -1, "revertOne calls the refusal");
  assert.notEqual(write, -1, "revertOne writes");
  assert.notEqual(remove, -1, "revertOne removes");
  assert.ok(refusal < write, "the refusal call comes before the write");
  assert.ok(refusal < remove, "the refusal call comes before the remove");
  assert.match(body.slice(refusal, write), /if\s*\(\s*refusal\b[^)]*\)\s*return\b/);
});

test("a Controller turn re-checks the project and the chat root before it sends", () => {
  const host = sources.find(([name]) => name === "controller-host.ts")[1];
  const agent = functionBody(host, "agentChatFor");
  const send = agent.slice(agent.indexOf("send: (chatId"));
  assert.match(send, /projectStore\.getSnapshot\(\)\.project\?\.root !== projectRoot\) throw/, "the project is checked");
  assert.match(send, /rt\.root\.current = projectRoot/, "the chat root is set back to the run's project");
  assert.ok(send.indexOf("throw") < send.indexOf("controller.send("), "the check comes before the send");
});
