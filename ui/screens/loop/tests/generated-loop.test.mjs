import { test } from "node:test";
import assert from "node:assert/strict";
import { generateLoop } from "../../../../loop-kit/packages/generator/src/index.ts";
import { loopFromGeneratedSpec } from "../native/generated-loop.ts";
import { BUILT_IN_TEMPLATES } from "../native/templates.ts";

test("a generated spec becomes a runnable loop with its own goal, criteria and budget", () => {
  const spec = generateLoop({ id: "fix-login", goal: "Fix the login redirect", acceptanceCriteria: ["redirect works"], testCommand: "npm test", maxIterations: 4 });
  const base = BUILT_IN_TEMPLATES.find((t) => t.id === "skill-loop");
  const loop = loopFromGeneratedSpec(spec, base, "npm test");
  assert.equal(loop.goal, "Fix the login redirect");
  assert.equal(loop.acceptanceCriteria, "redirect works");
  assert.equal(loop.config.maxIterations, 4);
  assert.equal(loop.config.stages.length, spec.stages.length);
  assert.equal(loop.config.stages[0].name, spec.stages[0].name);
  assert.equal(loop.config.stages[3].name, "Test");
  assert.equal(loop.config.stages[3].command, "npm test");
  assert.notEqual(loop.config.stages[0].id, base.config.stages[0].id);
});
