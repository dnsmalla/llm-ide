import { test } from "node:test";
import assert from "node:assert/strict";
import { stageCommentText } from "../issue-comment-poster.ts";
import { FACTORY_TEMPLATE } from "../../loop/native/factory.ts";

const stage = (name) => FACTORY_TEMPLATE.config.stages.find((s) => s.name === name);
const item = { source: "issue", id: "2", repo: "grid-devs/personal/dinesh/smart-input", provider: "gitlab" };

function deps(over = {}) {
  const posted = [];
  return {
    posted,
    d: {
      request: async (path, body) => { posted.push({ path, body }); return { status: 201, body: {} }; },
      diffFiles: async () => ["src/button.css"],
      readText: async (path) => (path.endsWith("REVIEW.md") ? "Looks fine.\nVerdict: approve\n" : null),
      allowed: () => true,
      ...over,
    },
  };
}

test("each finished step gets one facts-only comment on its issue", async () => {
  const { d } = deps();
  const ev = { item, runId: "r1", mode: "full", ok: true, iteration: 1, runPrefix: "code/smart-input/.wt/r1" };
  const impl = await stageCommentText(d, { ...ev, stage: stage("Implement") });
  const review = await stageCommentText(d, { ...ev, stage: stage("Review") });
  assert.match(impl, /Factory · `Implement`\*\* — passed[\s\S]*`src\/button\.css`/);
  assert.match(review, /Review verdict: `approve`/);
  assert.doesNotMatch(review, /Looks fine/, "the report's prose never reaches the issue");
});

test("nothing is commented for setup, a non-issue item, or when commenting is not allowed in Settings", async () => {
  const ev = { item, runId: "r1", mode: "full", ok: true, iteration: 1, runPrefix: "p" };
  const { d } = deps();
  assert.equal(await stageCommentText(d, { ...ev, stage: stage("Set up") }), null);
  assert.equal(await stageCommentText(d, { ...ev, stage: stage("Review gate") }), null, "a gate only restates the Review verdict");
  assert.equal(await stageCommentText(d, { ...ev, item: { ...item, source: "text" }, stage: stage("Implement") }), null);
  assert.equal(await stageCommentText(deps({ allowed: () => false }).d, { ...ev, stage: stage("Implement") }), null);
});

test("a failing fact lookup never throws into the run", async () => {
  const { d } = deps({ diffFiles: async () => { throw new Error("gone"); } });
  const text = await stageCommentText(d, { item, runId: "r1", mode: "full", ok: false, iteration: 2, runPrefix: "p", stage: stage("Implement") });
  assert.match(text, /Implement/);
});
