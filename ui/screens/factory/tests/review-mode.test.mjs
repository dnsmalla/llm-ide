import { test } from "node:test";
import assert from "node:assert/strict";
import { memFs } from "./mem-fs.mjs";
import { TEMPLATE_FILE, defaultFactoryTemplate, formatFactoryTemplate } from "../../loop/native/factory-template.ts";
import { readReviewMode, writeReviewMode } from "../review-mode.ts";

const original = formatFactoryTemplate({ ...defaultFactoryTemplate(), budget: { maxIterations: 2 } });

test("Human then Auto round-trips the template text and leaves other keys alone", async () => {
  const fs = memFs({ [TEMPLATE_FILE]: original });
  assert.equal(await readReviewMode(fs), "auto");
  assert.equal((await writeReviewMode(fs, "human")).ok, true);
  const human = fs.files.get(TEMPLATE_FILE);
  assert.equal(JSON.parse(human).reviewMode, "human");
  assert.equal(JSON.parse(human).budget.maxIterations, 2);
  assert.equal(await readReviewMode(fs), "human");
  assert.equal((await writeReviewMode(fs, "auto")).ok, true);
  assert.equal(fs.files.get(TEMPLATE_FILE), original);
});

test("an invalid template is refused without writing; a missing one with no way to create it is refused", async () => {
  const bad = memFs({ [TEMPLATE_FILE]: "{ nope" });
  const r = await writeReviewMode(bad, "human");
  assert.equal(r.ok, false);
  assert.equal(bad.files.get(TEMPLATE_FILE), "{ nope");
  assert.equal(await readReviewMode(bad), null);
  const none = memFs({});
  assert.equal((await writeReviewMode(none, "human")).ok, false);
});

test("a missing template shows what the first run would write: the loop's setting, else Auto", async () => {
  const none = memFs({});
  assert.equal(await readReviewMode(none), "auto");
  assert.equal(await readReviewMode(none, async () => ({ config: { reviewMode: "human" } })), "human");
  assert.equal(await readReviewMode(none, async () => { throw new Error("no loop.json"); }), "auto");
});

test("a missing template is created first (as the Process tab does), then changed", async () => {
  const fs = memFs({});
  const create = async () => { await fs.write(TEMPLATE_FILE, original, { expected_hash: null }); throw new Error("migration note after writing"); };
  assert.deepEqual(await writeReviewMode(fs, "human", create), { ok: true, note: "migration note after writing" });
  assert.equal(JSON.parse(fs.files.get(TEMPLATE_FILE)).reviewMode, "human");
});

test("a read error is returned as a failure, not thrown", async () => {
  const fs = { read: async () => { throw new Error("disk gone"); }, write: async () => { throw new Error("must not write"); } };
  const r = await writeReviewMode(fs, "human");
  assert.deepEqual(r, { ok: false, message: "disk gone" });
});

test("a create that fails without writing returns its own message", async () => {
  const fs = memFs({});
  const r = await writeReviewMode(fs, "human", async () => { throw new Error("loop.json unreadable"); });
  assert.deepEqual(r, { ok: false, message: "loop.json unreadable" });
});
