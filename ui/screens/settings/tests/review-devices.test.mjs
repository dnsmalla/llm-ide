import test from "node:test";
import assert from "node:assert/strict";
import { describeDeployCode } from "../remote-deploy-model.ts";
import { describeSyncError, syncErrorText } from "../sync-model.ts";

test("deploy blocker codes read as sentences; unknown codes pass through", () => {
  assert.match(describeDeployCode("bundle_missing"), /package/);
  assert.equal(describeDeployCode("weird_code"), "weird_code");
});

test("sync errors default to no store kind and never name repo scripts", () => {
  assert.equal(describeSyncError(new Error("x")), null);
  assert.doesNotMatch(syncErrorText("SYNC_IO", "sftp") ?? "", /check-sync\.sh|deploy\//);
});
