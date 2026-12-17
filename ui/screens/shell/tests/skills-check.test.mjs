import { test } from "node:test";
import assert from "node:assert/strict";
import { load, React, renderToStaticMarkup } from "./helpers.mjs";

const { checkRequiredSkills } = await load("skills-check.ts");
const { SkillsProblemDialog } = await load("SkillsProblemDialog.tsx");

/** A core whose reads answer `reads` in order; `update` is the repair. */
function fakeCore(reads, update = () => ({ ok: true })) {
  const calls = [];
  return { calls, request: async (path, opts) => { calls.push(path); return opts ? update(opts) : reads.shift(); } };
}

test("nothing missing, or a core too old to say: no repair and no popup", async () => {
  for (const answer of [{ sources: [], missingRequired: [] }, { sources: [] }]) {
    const c = fakeCore([answer]);
    assert.equal(await checkRequiredSkills(c.request), null);
    assert.deepEqual(c.calls, ["/auth/me/llm-sources"]);
  }
});

test("a missing skill the update brings is repaired without a popup", async () => {
  let body;
  const c = fakeCore([{ missingRequired: ["skills/factory-review"] }, { missingRequired: [] }], (o) => { body = o.body; return { ok: true, warnings: ["edits set aside"] }; });
  const warned = [];
  assert.equal(await checkRequiredSkills(c.request, (t) => warned.push(t)), null);
  assert.deepEqual(warned, ["Central Skills was updated. edits set aside"]);
  assert.deepEqual(body, { id: "builtin" });
});

test("a refused update is reported with the core's reason", async () => {
  const still = { missingRequired: ["skills/factory-review"] };
  const c = fakeCore([still, still], () => { throw new Error("Central Skills has uncommitted changes"); });
  assert.deepEqual(await checkRequiredSkills(c.request), { missing: ["factory-review"], reason: "Central Skills has uncommitted changes" });
});

test("the popup names the skills and the reason", () => {
  const out = renderToStaticMarkup(React.createElement(SkillsProblemDialog, { problem: { missing: ["factory-review"], reason: "offline" }, busy: false, onRetry() {}, onOpenLibrary() {}, onClose() {} }));
  assert.match(out, /role="alertdialog"/);
  assert.match(out, /factory-review/);
  assert.match(out, /Reason: offline/);
});
