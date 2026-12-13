// The model picker's action notice: when it shows, and that Allow tools writes the same switch the Mac writes.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadChat } from "./helpers.mjs";

let c;
before(async () => { c = await loadChat("model-notices"); });

test("the tools notice shows when a chat is plain because tools are off, and only then", () => {
  assert.deepEqual(c.modelNotices({ plainChat: "toolsOff" }), ["tools"]);
  assert.deepEqual(c.modelNotices({ plainChat: "modelLacksTools" }), []);
  assert.deepEqual(c.modelNotices({ plainChat: null }), [], "a catalog model chats without the session router (ADR 0026)");
});

test("Allow tools writes the provider settings switch and never opens Settings", async () => {
  const calls = [];
  const core = { async json(method, path, body) { calls.push({ method, path, body }); return {}; } };
  await c.enableProviderTools(core);
  assert.deepEqual(calls, [{ method: "PUT", path: "/kb/providers/settings", body: { toolsEnabled: true } }]);
});
