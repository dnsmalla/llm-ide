// The shared host error reader: a string, an Error and the SSH { code, message } object all give their message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./helpers.mjs";

const { hostErrorMessage, hostErrorCode } = await load("../../kit/src/host-error.ts");

test("hostErrorMessage: string, Error and { message } give the message; anything else gives empty", () => {
  assert.equal(hostErrorMessage("  boom  "), "boom");
  assert.equal(hostErrorMessage(new Error("bang")), "bang");
  assert.equal(hostErrorMessage({ code: "x", message: "from the host" }), "from the host");
  assert.equal(hostErrorMessage({ code: "x" }), "");
  assert.equal(hostErrorMessage(null), "");
  assert.equal(hostErrorMessage(42), "");
});

test("hostErrorCode: only a string code on an object", () => {
  assert.equal(hostErrorCode({ code: "no_project", message: "n" }), "no_project");
  assert.equal(hostErrorCode("no_project"), "");
  assert.equal(hostErrorCode(new Error("x")), "");
});
