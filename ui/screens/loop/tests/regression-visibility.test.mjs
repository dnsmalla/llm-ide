import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { REGRESSIONS_DIR, listRegressionChecks, runRegression } from "../native/regression.ts";
import { isBookkeeping } from "../native/loopback.ts";
import { hasRealProgress } from "../native/all-passes.ts";

/** A project-relative fs over the given files, enough for the Regression sweep. */
function memFs(files) {
  return {
    async list(dir) {
      const prefix = `${dir}/`;
      const names = new Map();
      for (const p of Object.keys(files)) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        names.set(rest.split("/")[0], rest.includes("/") ? "dir" : "file");
      }
      if (names.size === 0) throw Object.assign(new Error("not found"), { code: "not_found" });
      return { entries: [...names].map(([name, kind]) => ({ name, kind, path: `${prefix}${name}` })) };
    },
    async read(p) { return { status: "ok", text: files[p], hash: "h" }; },
  };
}

const check = (title, verify) => `---\ntitle: ${JSON.stringify(title)}\nverify: ${JSON.stringify(verify)}\n---\n`;

test("regression checks are read back with the path the run will show", async () => {
  const files = {
    [`${REGRESSIONS_DIR}/chat-reads.md`]: check("Chat reads stay in the project", "node --test read-confine.test.mjs"),
    [`${REGRESSIONS_DIR}/login.md`]: check("Login survives a restart", "node --test login.test.mjs"),
  };
  const fs = memFs(files);
  assert.deepEqual((await listRegressionChecks(fs)).map((c) => c.path), [
    `${REGRESSIONS_DIR}/chat-reads.md`,
    `${REGRESSIONS_DIR}/login.md`,
  ]);
  const r = await runRegression(fs, "system/faults", { verify: async () => ({ ok: true, output: "ok", exitCode: 0 }), ask: async () => "" }, REGRESSIONS_DIR);
  assert.equal(r.passed, true);
  assert.equal(r.checked, 2);
  assert.match([...r.notes, ...r.failures].join("\n"), new RegExp(`${REGRESSIONS_DIR}/chat-reads\\.md: verify passed`));
  assert.match([...r.notes, ...r.failures].join("\n"), new RegExp(`${REGRESSIONS_DIR}/login\\.md: verify passed`));
});

test("the Loop page shows the Regression file list, not only the fault-state CSV", () => {
  const src = readFileSync(new URL("../native/NativeLoopScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /Regression files/);
  assert.match(src, /listRegressionChecks\(fs\)/);
  assert.match(src, /Reveal regression folder/);
  assert.match(src, /REGRESSIONS_DIR/);
  assert.match(src, /llm-doc\/regression/);
  assert.match(src, /archiveRoot\(loop\)/, "the report folder comes from loop-kit, not a second copy of its rule");
});

test("loop-kit's bookkeeping folders match the folders the host and Ship leave out of a run's diff", () => {
  const fx = JSON.parse(readFileSync(new URL("../../../../schema/factory/staged-patch.json", import.meta.url), "utf8"));
  const roots = fx.add.filter((a) => a.startsWith(":(exclude)")).map((a) => a.slice(":(exclude)".length));
  assert.ok(roots.includes("llm-doc/regression"));
  for (const root of roots) {
    assert.ok(isBookkeeping(`${root}/x/run.md`), `${root} is excluded from the diff but counts as a change in loop-kit`);
    assert.equal(hasRealProgress([`${root}/x/run.md`]), false, `${root} would keep an all-passes run going`);
  }
});
