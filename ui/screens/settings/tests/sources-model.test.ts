import { test } from "node:test";
import assert from "node:assert/strict";
import { sourcesError } from "../sources-model.ts";

test("errors become plain sentences, never server text", () => {
  assert.match(sourcesError({ code: "VALIDATION_FAILED" }), /refused/);
  assert.match(sourcesError({ code: "SESSION_EXPIRED" }), /Sign in/);
  assert.match(sourcesError({ code: "NETWORK" }), /not reachable/);
  assert.equal(sourcesError({ code: "SOMETHING_ELSE" }), "The action failed.");
  assert.equal(sourcesError("boom"), "boom");
  assert.equal(sourcesError("x".repeat(500)).length, 200);
});

test("sourcesError: a { code, message } host error shows its message, not the generic text", () => {
  const timeout = "The clone took longer than 30 minutes and was stopped.";
  assert.equal(sourcesError({ code: "clone_timeout", message: timeout }), timeout);
  assert.equal(sourcesError({ code: "clone_timeout" }), "The action failed.");
});
