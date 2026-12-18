import { test } from "node:test";
import assert from "node:assert/strict";
import { OFFICE_DESKS } from "../office-model.ts";
import { createOfficeScene, webglAvailable } from "../office-scene.ts";

test("the office scene reports WebGL availability without throwing", () => {
  assert.equal(webglAvailable({ getContext: () => ({}) }), true);
  assert.equal(webglAvailable({ getContext: () => null }), false);
  assert.equal(webglAvailable({ getContext: () => { throw new Error("no context"); } }), false);
});

test("WebGL availability falls back from webgl2 to webgl", () => {
  const requested = [];
  const canvas = {
    getContext: (name) => {
      requested.push(name);
      return name === "webgl" ? {} : null;
    },
  };
  assert.equal(webglAvailable(canvas), true);
  assert.deepEqual(requested, ["webgl2", "webgl"]);
});

test("the office scene declines to start without WebGL", () => {
  const state = {
    desks: OFFICE_DESKS.map((desk) => ({ ...desk, agent: null })),
    selectedId: null,
    answering: new Set(),
  };
  const scene = createOfficeScene(
    { getContext: () => null },
    state,
    { select() {}, addAgent() {} },
  );
  assert.equal(scene, null);
});
