// An agent task's answer carries its spend into the task result, which the scheduler records.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runTask } from "../runner.ts";

function ctx(request) {
  return {
    projectRoot: "/p",
    core: { request },
    host: async () => null,
    fs: {},
    log: () => {},
    approvalToken: async () => null,
    changedPaths: async () => [],
    revert: async () => {},
    actions: {},
  };
}

test("an agent task result carries the costUsd the core answer reports", async () => {
  const out = await runTask("review.code", ctx(async () => ({ ok: true, summary: "No findings.", output: "No findings.", costUsd: 0.42 })));
  assert.equal(out.ok, true);
  assert.equal(out.costUsd, 0.42);
});

test("an agent task result has no costUsd when the answer reports none", async () => {
  const out = await runTask("review.code", ctx(async () => ({ ok: true, summary: "ok", output: "ok" })));
  assert.equal(Object.hasOwn(out, "costUsd"), false);
});
