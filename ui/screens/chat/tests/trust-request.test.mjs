// The trust PUT's path and header: the host's approval decides both; a refusal sends nothing.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadChat } from "./helpers.mjs";

let trust, host, trustRequest;
before(async () => { host = await loadChat("trust-request"); trust = host.approvals.trust; trustRequest = trust.trustRequest; });

const TOKEN = `v2.${Date.now() + 60_000}.${"a".repeat(32)}.${"b".repeat(64)}`;

/** Runs `fn` in the given mode; `ask` is the fake host call, and its calls are returned with the result. */
async function withMode({ remote = false, ssh = false, answer }, fn) {
  const calls = [];
  const ask = async (path) => { calls.push(["trust_confirm", { path }]); return answer(path); };
  host.setRemoteModeProvider(() => remote);
  host.setSshModeProvider(() => ssh);
  try { return { calls, result: await fn(ask) }; } finally { host.setRemoteModeProvider(() => false); host.setSshModeProvider(() => false); }
}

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

test("hub mode: no native dialog and no host call, so the PUT carries no header", async () => {
  const { calls, result } = await withMode({ remote: true, answer: () => { throw new Error("must not be called"); } }, async (ask) => {
    const answer = await trust.nativeTrustAnswer("/srv/app", ask);
    return { answer, request: trustRequest("/srv/app", answer) };
  });
  assert.equal(result.answer, undefined);
  assert.deepEqual(result.request, { path: "/srv/app" });
  assert.deepEqual(calls, []);
});

test("SSH and local mode: the host's dialog is asked, its approval and decline are read as before", async () => {
  for (const mode of [{ ssh: true, remote: true }, { remote: false, ssh: false }]) {
    const { calls, result } = await withMode({ ...mode, answer: () => ({ path: "/p", token: TOKEN }) }, (ask) => trust.nativeTrustAnswer("/p", ask));
    assert.deepEqual(result, { path: "/p", token: TOKEN });
    assert.deepEqual(calls, [["trust_confirm", { path: "/p" }]]);
  }
  const declined = await withMode({ answer: () => null }, (ask) => trust.nativeTrustAnswer("/p", ask));
  assert.equal(declined.result, null, "a decline is null, and no PUT follows");
  assert.equal(trustRequest("/p", declined.result), null);
});

test("a host error or an unreadable answer is a failure with a visible sentence, never a decline", async () => {
  const busy = await withMode({ answer: () => { throw { code: "busy", message: "a confirmation is already open" }; } }, (ask) => trust.nativeTrustAnswer("/p", ask).catch((e) => e));
  assert.equal(trust.nativeTrustFailureMessage(busy.result), "a confirmation is already open");
  const bad = await withMode({ answer: () => ({ path: "/p" }) }, (ask) => trust.nativeTrustAnswer("/p", ask).catch((e) => e));
  assert.match(trust.nativeTrustFailureMessage(bad.result), /cannot use/);
  assert.equal(trust.nativeTrustFailureMessage({ code: "io", message: "" }), "The folder confirmation could not be shown. Try again.");
  assert.equal(trust.nativeTrustFailureMessage(new Error("boom")), "boom");
  assert.equal(trust.nativeTrustFailureMessage("[object Object]"), "The folder confirmation could not be shown. Try again.");
});

test("the in-page trust text says where the programs run: the server in hub and SSH mode", async () => {
  const notice = { path: "/p", text: "n", skipped: [] };
  const local = await withMode({}, async () => trust.confirmationText(notice).body.join(" "));
  assert.match(local.result, /run a program on this computer/);
  for (const mode of [{ remote: true }, { remote: true, ssh: true }]) {
    const served = await withMode(mode, async () => trust.confirmationText(notice).body.join(" "));
    assert.match(served.result, /run a program on the server/);
  }
});
