// The trust PUT's path and header: the host's approval decides both; a refusal sends nothing.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadChat } from "./helpers.mjs";

let trustRequest;
before(async () => { trustRequest = (await loadChat("trust-request")).approvals.trust.trustRequest; });

const TOKEN = `v2.${Date.now() + 60_000}.${"a".repeat(32)}.${"b".repeat(64)}`;

test("no desktop host: the notice's path, no header", () => {
  assert.deepEqual(trustRequest("/work/app", undefined), { path: "/work/app" });
});

test("a declined or refused native dialog sends nothing", () => {
  assert.equal(trustRequest("/work/app", null), null);
});

test("an approval sends the host's path and its token for that path", () => {
  assert.deepEqual(trustRequest("/work/app", { path: "/private/work/app", token: TOKEN }), {
    path: "/private/work/app",
    headers: { "x-llmide-host-approval": TOKEN },
  });
});
