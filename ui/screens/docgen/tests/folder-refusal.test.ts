import { test } from "node:test";
import assert from "node:assert/strict";
import { describeFailure } from "../errors.ts";

// A refused server folder (the host's FsError code invalid_root) must say what to do, not the generic retry text.
test("a refused Doc Gen server folder names the refusal and is not retryable", () => {
  const failure = describeFailure({ code: "invalid_root", message: "the folder is too broad" });
  assert.equal(failure.message, "That folder cannot be used: it is missing, not a folder, or too broad. Choose another folder.");
  assert.equal(failure.retryable, false);
  assert.equal(failure.action, "none");
});
