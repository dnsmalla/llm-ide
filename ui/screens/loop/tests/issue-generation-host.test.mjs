import { test } from "node:test";
import assert from "node:assert/strict";
import { generateIssuesForFinishedLoop } from "../native/issue-generation-host.ts";

const INFO = { projectRoot: "/tmp/p", itemKey: "loop:l1", statusCode: "success", item: { loop: { loopId: "l1" } } };
function deps(over = {}) {
  const calls = { requests: [], notices: [], projectIds: [] };
  return {
    calls,
    d: {
      loadLoop: async () => ({ defaultKey: "issue-generation" }),
      target: () => ({ provider: "github", repo: "o/r" }),
      projectId: async (root) => { calls.projectIds.push(root); return "p123"; },
      request: async (path, opts) => { calls.requests.push({ path, ...opts }); return { summary: "Created 2 issues; linked 1 child issue; 0 left for the next run.", result: { created: 2, linked: 1, deferred: 0 } }; },
      notice: (text) => calls.notices.push(text),
      ...over,
    },
  };
}

test("only an Issue Generation loop on a successful run starts the task", async () => {
  const { d, calls } = deps();
  await generateIssuesForFinishedLoop(INFO, d);
  assert.equal(calls.requests.length, 1);
  assert.deepEqual(calls.requests[0], { path: "/kb/tasks/issues.generate/run", method: "POST", body: { projectId: "p123", args: { provider: "github", repo: "o/r" } }, timeoutMs: 1800000 });
  assert.equal(calls.notices[0], "Issue Generation: Created 2 issues; linked 1 child issue; 0 left for the next run.");
  const other = deps({ loadLoop: async () => ({ defaultKey: "plan" }), request: async () => { throw new Error("must not run"); } });
  await generateIssuesForFinishedLoop(INFO, other.d);
  assert.equal(other.calls.requests.length, 0);
  const failed = deps({ request: async () => { throw new Error("must not run"); } });
  await generateIssuesForFinishedLoop({ ...INFO, statusCode: "failed" }, failed.d);
  assert.equal(failed.calls.requests.length, 0);
});

test("a missing active repository or task refusal is reported, never silently dropped", async () => {
  const missing = deps({ target: () => null });
  await generateIssuesForFinishedLoop(INFO, missing.d);
  assert.equal(missing.calls.requests.length, 0);
  assert.match(missing.calls.notices[0], /make a saved repository active/);
  const refused = deps({ request: async () => { throw new Error("feature_disabled"); } });
  await generateIssuesForFinishedLoop(INFO, refused.d);
  assert.match(refused.calls.notices[0], /could not run: feature_disabled/);
  const taskRefused = deps({ request: async () => ({ ok: false, code: "ISSUE_PLAN_INVALID", summary: "The issue plan has 1 problem." }) });
  await generateIssuesForFinishedLoop(INFO, taskRefused.d);
  assert.match(taskRefused.calls.notices[0], /failed: The issue plan has 1 problem/);
});
