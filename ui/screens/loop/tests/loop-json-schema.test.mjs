import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validate } from "../../../../extension/routes/bus/schema-validate.mjs";
import { decodeProjectStore, encodeProjectStore, LOOP_STAGE_KINDS, LOOP_SCHEMA_VERSION } from "../native/model.ts";

const schema = JSON.parse(readFileSync(new URL("../../../../schema/loop/loop.v2.schema.json", import.meta.url), "utf8"));
const opts = { defs: schema.$defs };
const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const check = (value) => validate(schema, value, opts);

const inline = fixture("loop-json-inline.v1.json");
// builtin-loops.v1.json is a recipe/starter catalog, not a store: its starters are loop definitions, its recipes are configs.
const builtin = fixture("builtin-loops.v1.json");
const builtinAsStore = { schemaVersion: LOOP_SCHEMA_VERSION, loops: builtin.starters };
const recipeStores = builtin.recipes.map((r) => ({ schemaVersion: LOOP_SCHEMA_VERSION, loops: [{ name: r.name, config: r.config }] }));

test("the inline loop.json fixture validates against the schema", () => {
  assert.deepEqual(check(inline), []);
});

test("builtin starters and recipe configs validate as loop stores", () => {
  assert.deepEqual(check(builtinAsStore), []);
  for (const s of recipeStores) assert.deepEqual(check(s), []);
});

test("round trip through decode and encode stays valid at the current schema version", () => {
  for (const f of [inline, builtinAsStore, ...recipeStores]) {
    const out = JSON.parse(encodeProjectStore(decodeProjectStore(f)));
    assert.deepEqual(check(out), []);
    assert.equal(out.schemaVersion, LOOP_SCHEMA_VERSION);
  }
});

test("the schema's known kinds are exactly LOOP_STAGE_KINDS", () => {
  assert.deepEqual(schema.$defs.KnownKind.enum, [...LOOP_STAGE_KINDS]);
});

test("a newer build's stage kind is kept verbatim and still validates", () => {
  const newer = structuredClone(inline);
  newer.loops[0].config.stages[0].kind = "futureKind";
  newer.loops[0].config.stages[0].futureField = { a: 1 };
  const store = decodeProjectStore(newer);
  assert.equal(store.loops[0].config.stages[0].kind, "unsupported", "this build does not run it");
  const written = JSON.parse(encodeProjectStore(store));
  assert.equal(written.loops[0].config.stages[0].kind, "futureKind", "but writes it back unchanged");
  assert.deepEqual(check(written), []);
});

test("negative cases: empty or non-string kind, missing loop name, schemaVersion 0", () => {
  for (const kind of ["", 3, null]) {
    const badKind = structuredClone(inline);
    badKind.loops[0].config.stages[0].kind = kind;
    assert.ok(check(badKind).length > 0, `kind ${JSON.stringify(kind)} must fail`);
  }

  const noName = structuredClone(inline);
  delete noName.loops[0].name;
  assert.ok(check(noName).length > 0, "a loop without name must fail");

  const v0 = structuredClone(inline);
  v0.schemaVersion = 0;
  assert.ok(check(v0).length > 0, "schemaVersion 0 must fail");
});
