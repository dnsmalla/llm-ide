import { test } from "node:test";
import assert from "node:assert/strict";
import { remoteBanner } from "../remote-status.ts";

test("offline shows a banner without promising an offline mode", async () => {
  assert.equal(remoteBanner("online", true), null);
  assert.match(remoteBanner("offline", true).title, /unreachable/i);
  assert.match(remoteBanner("offline", true, "HUB_PIN_MISMATCH").title, /certificate changed/i);
  assert.match(remoteBanner("offline", true, "HUB_PIN_MISMATCH").body, /re-probe|probe it again/i);
  assert.doesNotMatch(remoteBanner("offline", true).body + remoteBanner("offline", false).body, /offline with/i);
});

test("R-034 #11: only a pin mismatch is kept as the hub error, and success clears it", async () => {
  const { noteHubError, getHubError, subscribeHubError } = await import("../remote-status.ts");
  let calls = 0;
  const off = subscribeHubError(() => { calls += 1; });
  noteHubError("HUB_UNREACHABLE");
  assert.equal(getHubError(), null);
  noteHubError("HUB_PIN_MISMATCH");
  assert.equal(getHubError(), "HUB_PIN_MISMATCH");
  noteHubError(null);
  assert.equal(getHubError(), null);
  off();
  assert.equal(calls, 2);
});
