// Over SSH the desktop's bus proof is attached only to POST /kb/tasks/<id>/run for the ids in SSH_PROOF_TASKS
// (shell/ssh-proof-tasks.ts). That list must be exactly the agent meeting plus every Auto Task the registry runs on the
// server core in ssh mode, so a new Auto Task is neither left failing ("This route is for the desktop app only") nor a
// non-Auto-Tasks task let in.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as m from "../native/model.ts";
import { taskById, taskAvailability } from "../../tasks/model.ts";
import { SSH_PROOF_TASKS } from "../../shell/ssh-proof-tasks.ts";

const SSH = { features: null, coreFeatures: null, hasRepo: true, localHost: true, mode: "ssh" };

test("SSH_PROOF_TASKS = the agent meeting + every Auto Task that runs on the server core over SSH", () => {
  const coreRun = m.AUTO_TASK_ROWS
    .map((row) => taskById(row.id))
    .filter((t) => t && (t.runner?.kind === "core-route" || t.runner?.kind === "agent") && taskAvailability(t, SSH).runnable)
    .map((t) => t.id);
  assert.deepEqual([...SSH_PROOF_TASKS].sort(), [...new Set(["meeting.repo_status", ...coreRun])].sort());
  for (const id of ["plan.status", "sources.update", "issues.from_notes", "review.code", "review.doc", "review.conflicts"]) {
    assert.ok(SSH_PROOF_TASKS.has(id), id);
  }
});

test("an allowed task that writes to a tracker is never scheduled over SSH: it runs only when a person presses Run", () => {
  assert.equal(m.isSchedulable("issues.from_notes"), false);
  for (const id of SSH_PROOF_TASKS) {
    if (!m.isSchedulable(id)) assert.equal(m.scheduledRunAllowed(id, { enabled: true, scheduleActive: true }, true, SSH), false, id);
  }
});

test("the core enforces the same list (extension/core/ssh-proof-tasks.mjs)", async () => {
  const core = await import("../../../../extension/core/ssh-proof-tasks.mjs");
  assert.deepEqual([...core.SSH_PROOF_TASKS].sort(), [...SSH_PROOF_TASKS].sort());
});
