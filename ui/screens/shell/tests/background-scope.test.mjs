import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./helpers.mjs";

const { backgroundRoot } = await load("background-scope.ts");

test("background loops: local and hub mode keep their project root, unknown mode is off", () => {
  assert.equal(backgroundRoot("local", "/Users/me/proj", "loop"), "/Users/me/proj");
  assert.equal(backgroundRoot("remote", "/Users/me/proj", "loop"), "/Users/me/proj", "hub keeps its loops");
  assert.equal(backgroundRoot("local", "/Users/me/proj", "autotasks"), "/Users/me/proj");
  assert.equal(backgroundRoot(undefined, "/Users/me/proj", "loop"), null, "mode not known yet");
  assert.equal(backgroundRoot("local", null, "loop"), null, "no project");
});

test("ssh mode: the Loop schedule and the Auto Tasks scheduler run against the server folder", () => {
  assert.equal(backgroundRoot("ssh", "/srv/p", "loop"), "/srv/p");
  assert.equal(backgroundRoot("ssh", "/srv/p", "autotasks"), "/srv/p", "the scheduler's revert guard runs on the server too");
  assert.equal(backgroundRoot("ssh", null, "loop"), null, "no project");
});

test("ssh mode: the Factory run manager runs against the server folder like Loop", () => {
  assert.equal(backgroundRoot("ssh", "/srv/p", "factory"), "/srv/p");
  assert.equal(backgroundRoot("ssh", null, "factory"), null, "no project");
  assert.equal(backgroundRoot("local", "/Users/me/proj", "factory"), "/Users/me/proj");
  assert.equal(backgroundRoot("remote", "/Users/me/proj", "factory"), "/Users/me/proj", "hub keeps its Factory runs");
  assert.equal(backgroundRoot(undefined, "/Users/me/proj", "factory"), null, "mode not known yet");
});
