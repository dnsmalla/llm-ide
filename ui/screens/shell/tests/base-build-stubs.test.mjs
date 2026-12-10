// A build without loop-kit swaps #loop-core/* and #auto-task/* for the stub folders (desktop/vite.config.ts). The base
// build is not typechecked, so a value a screen imports that a stub lacks only shows up as "x is not a function" at
// runtime. This pins every runtime name imported from those aliases outside the real modules to a stub export.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const screens = fileURLToPath(new URL("../../", import.meta.url));
const STUBS = { "#loop-core/": "loop-core-stub", "#auto-task/": "autotask-stub" };
const SKIP = new Set(["loop/native", "autotasks/native", "loop-core-stub", "autotask-stub"]);

function* sources(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = relative(screens, full);
    if (SKIP.has(rel) || name === "tests" || name === "node_modules") continue;
    if (statSync(full).isDirectory()) yield* sources(full);
    else if (/\.(ts|tsx)$/.test(name)) yield full;
  }
}

function stubExports(file) {
  const text = readFileSync(file, "utf8");
  return new Set([...text.matchAll(/export\s+(?:async\s+)?(?:const|let|function|class)\s+([A-Za-z0-9_$]+)/g)].map((m) => m[1]));
}

test("every runtime name imported from a stubbed alias exists in the base-build stub", () => {
  const missing = [];
  for (const file of sources(screens)) {
    const text = readFileSync(file, "utf8");
    for (const [alias, stubDir] of Object.entries(STUBS)) {
      const uses = [];
      const esc = alias.replace(/[#/]/g, (c) => `\\${c}`);
      // import { a, b as c, type T } from "#alias/x.ts"
      for (const m of text.matchAll(new RegExp(`import\\s+(?!type\\b)\\{([^}]*)\\}\\s+from\\s+"${esc}([^"]+)"`, "g"))) {
        for (const part of m[1].split(",").map((s) => s.trim()).filter(Boolean)) {
          if (!part.startsWith("type ")) uses.push([m[2], part.split(/\s+as\s+/)[0]]);
        }
      }
      // (await import("#alias/x.ts")).name   and   import("#alias/x.ts").then((m) => ... m.name
      for (const m of text.matchAll(new RegExp(`import\\("${esc}([^"]+)"\\)\\)\\.([A-Za-z0-9_$]+)`, "g"))) uses.push([m[1], m[2]]);
      for (const m of text.matchAll(new RegExp(`import\\("${esc}([^"]+)"\\)\\.then\\(\\((\\w+)\\)\\s*=>[^\\n]*`, "g"))) {
        for (const p of m[0].matchAll(new RegExp(`\\b${m[2]}\\.([A-Za-z0-9_$]+)`, "g"))) uses.push([m[1], p[1]]);
      }
      for (const [path, name] of uses) {
        const stub = [path, `${path}.ts`, `${path}.tsx`].map((p) => join(screens, stubDir, p)).find((p) => existsSync(p) && statSync(p).isFile());
        if (stub === undefined) missing.push(`${relative(screens, file)}: ${alias}${path} has no stub file`);
        else if (!stubExports(stub).has(name)) missing.push(`${relative(screens, file)}: ${alias}${path} stub lacks "${name}"`);
      }
    }
  }
  assert.deepEqual(missing, []);
});
