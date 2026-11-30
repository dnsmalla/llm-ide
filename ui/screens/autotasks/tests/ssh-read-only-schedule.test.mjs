import { test } from "node:test";
import assert from "node:assert/strict";
import * as m from "../native/model.ts";

// A scheduled read-only task reverts uncommitted edits in the folder, so in SSH mode the warning must
// show only when the schedule is armed on a read-only task, and never in Local mode.
test("SSH warning shows only for an armed schedule on a read-only task", () => {
  assert.equal(m.sshReadOnlyScheduleWarning("ssh", true, true), m.SSH_READ_ONLY_SCHEDULE_WARNING);
  assert.equal(m.sshReadOnlyScheduleWarning("ssh", true, false), null, "an unscheduled task has no warning");
  assert.equal(m.sshReadOnlyScheduleWarning("ssh", false, true), null, "a task that writes output is not read-only");
  assert.equal(m.sshReadOnlyScheduleWarning("local", true, true), null, "Local mode has no server folder to share");
});

test("the warning text names this Mac and the shared server folder", () => {
  assert.match(m.SSH_READ_ONLY_SCHEDULE_WARNING, /runs from this Mac/);
  assert.match(m.SSH_READ_ONLY_SCHEDULE_WARNING, /another computer works in this server folder at the same time/);
  assert.match(m.SSH_READ_ONLY_SCHEDULE_WARNING, /can undo its uncommitted changes\.$/);
});
