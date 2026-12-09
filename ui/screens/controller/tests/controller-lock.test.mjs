// The controller lock is wired by source text. Comments are stripped first, so a mention in a comment cannot pass.
// The schedulers ask controllerBusy() inside their own dep expression; the run manager's start functions never do
// (the controller itself calls them). Reads sources the way no-duplicate-helpers.test.mjs does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(fileURLToPath(import.meta.url), "../../../../..");
const LOCK_CALL = /controllerBusy\(\)/;

function read(file) {
  const raw = readFileSync(resolve(REPO, file), "utf8");
  return raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
}

/** The text of one `name: ...` dep, up to the next dep on its own line. */
function depExpression(src, name) {
  const at = src.search(new RegExp(`\\b${name}:`));
  assert.notEqual(at, -1, `${name} dep not found`);
  const rest = src.slice(at);
  const next = rest.slice(1).search(/\n\s+[A-Za-z]\w*:\s/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

/** The text of a top-level function, from its header to the closing brace on its own line. */
function functionBody(src, name) {
  const at = src.search(new RegExp(`function ${name}\\b`));
  assert.notEqual(at, -1, `${name} not found`);
  const end = src.indexOf("\n}\n", at);
  assert.notEqual(end, -1, `${name} has no closing brace`);
  return src.slice(at, end);
}

/** The top-level arguments of the call that opens at `open` (index of the "("), parentheses nested. */
function callArgs(src, open) {
  const args = [];
  let depth = 0;
  let current = "";
  for (let i = open + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (depth === 0 && ch === ")") {
      args.push(current.trim());
      return args;
    }
    if (depth === 0 && ch === ",") {
      args.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    current += ch;
  }
  throw new Error("unclosed call");
}

test("the four schedulers import the lock and call it inside their own dep", () => {
  const holders = [
    ["ui/screens/tasks/scheduler-host.ts", "writeRunLive"],
    ["ui/screens/loop/native/loop-schedule-wiring.ts", "runActive"],
    ["ui/screens/shell/self-heal-auto-host.ts", "loopBusy"],
  ];
  for (const [file, dep] of holders) {
    const src = read(file);
    assert.match(src, /import\s*\{[^}]*\bcontrollerBusy\b[^}]*\}\s*from\s*"(?:[^"]*controller\/engine\/signals\.ts|(?:[^"]*shell\/controller-busy|\.\/controller-busy)\.ts)"/, file);
    const expression = depExpression(src, dep);
    assert.match(expression, LOCK_CALL, `${file} ${dep}`);
    assert.match(expression, /controllerBusy\(\)\s*\|\||\|\|\s*controllerBusy\(\)/, `${file} ${dep} must OR the lock`);
  }
});

test("run-manager-host's kickPoll returns before it polls the bus", () => {
  const src = read("ui/screens/loop/native/run-manager-host.ts");
  const body = functionBody(src, "kickPoll");
  const lock = body.search(LOCK_CALL);
  assert.notEqual(lock, -1, "kickPoll must ask controllerBusy()");
  assert.ok(lock < body.indexOf("pollOnce("), "the lock check must come before the poll");
  assert.match(body.slice(lock), /^controllerBusy\(\)\)\s*return;/, "the lock check must return at once");
});

test("the run manager's own start functions do not ask it", () => {
  assert.doesNotMatch(read("ui/screens/loop/native/run-manager.ts"), LOCK_CALL);
  assert.doesNotMatch(read("ui/screens/tasks/run-registered.ts"), LOCK_CALL);
  const host = read("ui/screens/loop/native/run-manager-host.ts");
  for (const name of ["startIssueRuns", "startTextRun"]) {
    assert.doesNotMatch(functionBody(host, name), LOCK_CALL, name);
  }
});

test("every sectionInert call passes the lock as its last argument", () => {
  const shell = read("ui/screens/shell/Shell.tsx");
  assert.match(shell, /useSyncExternalStore\(subscribeControllerBusy,\s*controllerBusy/);
  const opens = [...shell.matchAll(/sectionInert\(/g)].map((m) => m.index + "sectionInert".length);
  assert.ok(opens.length > 0, "Shell.tsx must call sectionInert");
  for (const open of opens) {
    const args = callArgs(shell, open);
    assert.equal(args.length, 4, args.join(", "));
    assert.equal(args[3], "controllerLocked");
  }
});

test("each surface outside the sections carries the lock as an inert attribute", () => {
  const shell = read("ui/screens/shell/Shell.tsx");
  for (const name of ["terminal", "side-chat", "project-switch", "account"]) {
    const marks = [...shell.matchAll(new RegExp(`data-controller-lock="${name}"`, "g"))].map((m) => m.index);
    assert.ok(marks.length > 0, `${name} is not locked in Shell.tsx`);
    for (const at of marks) {
      assert.match(shell.slice(at, at + 200), /inert=\{controllerLocked\}/, `${name} at ${at}`);
    }
  }
});

test("the project switcher in the status bar is inert while locked, and the shell passes the lock", () => {
  const bar = read("ui/screens/shell/StatusBar.tsx");
  const at = bar.indexOf('data-controller-lock="project-switch"');
  assert.notEqual(at, -1, "StatusBar.tsx must mark the project switcher");
  assert.match(bar.slice(at, at + 200), /inert=\{controllerLocked\}/);
  assert.match(read("ui/screens/shell/Shell.tsx"), /<StatusBar[\s\S]*?controllerLocked=\{controllerLocked\}/);
});

test("the terminal toggle and the quick switch menu do nothing while locked", () => {
  const shell = read("ui/screens/shell/Shell.tsx");
  assert.match(shell, /onToggle=\{\(open\) => \{ if \(!controllerLocked\) setTerminalDockOpen\(open\); \}\}/);
  assert.match(shell, /if \(!lockRef\.current\) setQuickOpen\(true\)/);
});
