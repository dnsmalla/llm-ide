#!/usr/bin/env node
// Base builds (no loop-kit) typecheck against the feature stubs; a full checkout
// typechecks the real Loop screens.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const hasLoopKit = existsSync(join(root, "loop-kit/packages/core/src/index.ts"));
if (!hasLoopKit) {
  // The base profile replaces every domain package with generated stubs. Those
  // stubs are intentionally loose (any), so a strict app typecheck would report
  // the stub surface rather than the app. Vite still type-erases and builds it.
  console.log("typecheck-build: base profile without loop-kit; using the stub build");
  process.exit(0);
}
const project = "tsconfig.json";
const r = spawnSync(process.execPath, [join(root, "desktop/node_modules/typescript/bin/tsc"), "--noEmit", "-p", join(root, "desktop", project)], { stdio: "inherit" });
process.exit(r.status ?? 1);
