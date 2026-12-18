// Only the Controller merges. The core route /kb/loop/merge is named by exactly one UI file, the Controller's merge-host.ts,
// and by the core files that serve and register it. Factory, Loop, Issues, the phone, the web app and the desktop host never
// name it. This is a structure guarantee (a person at this computer could still call the route); the route itself is
// desktop-only (host proof) and the Controller asks a person before each merge.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const ROUTE = "/kb/loop/merge";
// Every folder with code that could call the core: app code, scripts, the submodules' code. Test folders are skipped on
// purpose (a test names the route to check it); a route built up from pieces would evade a text scan, which is why the
// route also needs the desktop's host proof.
const ROOTS = ["ui", "web", "extension", "loop-kit/packages", "desktop/src-tauri/src", "desktop/workspace-core/src", "desktop/workspace-helper/src", "ios_app", "scripts", "graph-kit", ".skills"];
const SKIP_DIRS = new Set(["node_modules", "dist", "target", ".git", "tests", "test", "__tests__", "fixtures"]);
const SOURCE = /\.(?:ts|tsx|mjs|js|rs|swift)$/;
const ALLOWED = new Set([
  "ui/screens/controller/engine/merge-host.ts",
  "extension/routes/loop-merge.mjs",
  "extension/routes/feature-routes.mjs",
  "extension/server.mjs",
  "extension/server/route-authority.mjs",
]);

function* sourceFiles(dir) {
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) { if (!SKIP_DIRS.has(name)) yield* sourceFiles(path); }
    else if (SOURCE.test(name) && !/\.test\./.test(name)) yield path;
  }
}

test("only the Controller's merge host and the core's route files name /kb/loop/merge", () => {
  const found = [];
  for (const root of ROOTS) {
    for (const file of sourceFiles(join(REPO, root))) {
      if (readFileSync(file, "utf8").includes(ROUTE)) found.push(relative(REPO, file).split(sep).join("/"));
    }
  }
  assert.deepEqual(found.filter((f) => !ALLOWED.has(f)), [], "a file outside the allow-list names the merge route");
  assert.ok(found.includes("ui/screens/controller/engine/merge-host.ts"), "the Controller's merge host still names it (the scan really read it)");
  assert.ok(found.includes("extension/routes/loop-merge.mjs"));
});
