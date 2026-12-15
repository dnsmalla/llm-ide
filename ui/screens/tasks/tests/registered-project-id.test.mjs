import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "../../shell/tests/helpers.mjs";

const { registeredProjectId } = await load("../tasks/project.ts");
const { projectIdFor } = await load("../docgen/docs-api.ts");

test("the task id is the core-issued id, not the client hash the core ignores", async () => {
  const seen = [];
  const core = { request: async (path, opts) => { seen.push({ path, opts }); return { id: "core-issued-7", root: "/r/p" }; } };
  const id = await registeredProjectId(core, "/r/p");
  assert.equal(id, "core-issued-7");
  assert.notEqual(id, await projectIdFor("/r/p"));
  assert.deepEqual(seen.map((x) => [x.path, x.opts.method, x.opts.body.root]), [["/kb/projects/register", "POST", "/r/p"]]);
});
