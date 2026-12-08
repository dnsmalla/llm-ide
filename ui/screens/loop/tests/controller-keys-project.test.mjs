import { test } from "node:test";
import assert from "node:assert/strict";
import { neverSetReason, sameValue } from "../native/controller/data-keys.ts";
import { AUTOTASKS_CONFIG, LOOP_DEFINITION, LOOP_SCHEDULE } from "../native/controller/keys-project.ts";
import { DATA_KEYS } from "../native/controller/key-table.ts";
import { initialProjectStore } from "../native/templates.ts";
import { decodeDefinition, LOOP_SCHEMA_VERSION } from "../native/model.ts";

const base = initialProjectStore("npm test");
const mk = (defaultKey) => structuredClone(base.loops.find((l) => l.defaultKey === defaultKey));
const world = {
  loops: base.loops,
  taskIds: new Set(["review.code"]),
  validCron: (cron) => cron.trim().split(/\s+/).length === 5,
  hostAvailable: true,
};

/** A skill stage taken from the Factory loop, so it carries no command. */
function skillStage(id) {
  const stage = structuredClone(base.loops.find((l) => l.defaultKey === "factory").config.stages.find((s) => s.kind === "skill"));
  return { ...stage, id, name: "Review docs", command: null };
}

/** Decoded, as a loop read from loop.json is: the decoder adds fields the template does not carry. */
function skillOnlyLoop(id) {
  const raw = {
    ...mk("test"),
    id,
    name: id,
    isPrimary: false,
    defaultKey: null,
    runsOnSchedule: false,
    config: { ...mk("test").config, stages: [skillStage(`${id}/review`)] },
  };
  return decodeDefinition(JSON.parse(JSON.stringify(raw)), LOOP_SCHEMA_VERSION);
}

function withStage(loop, over) {
  return { ...loop, config: { ...loop.config, stages: [...loop.config.stages, { ...skillStage(`${loop.id}/extra`), order: 99, ...over }] } };
}

function editCommand(loop, command) {
  return {
    ...loop,
    config: { ...loop.config, stages: loop.config.stages.map((s) => ((s.command ?? "") !== "" ? { ...s, command } : s)) },
  };
}

function oneItem(over) {
  return { ...mk("test"), id: "one", name: "One", config: { ...mk("test").config, workMode: "one" }, ...over };
}

/** A fake LoopFs over one in-memory system/loop.json, with the same hash check the host makes. */
function memFs(store) {
  let n = 0;
  const files = new Map([["system/loop.json", { text: JSON.stringify(store), hash: "h0" }]]);
  return {
    files,
    read: async (path) => {
      const file = files.get(path);
      if (!file) throw Object.assign(new Error(`${path} is missing`), { code: "missing" });
      return { status: "ok", text: file.text, hash: file.hash, encoding: "utf-8" };
    },
    write: async (path, text, opts) => {
      const file = files.get(path);
      if (file && opts.expected_hash !== file.hash) throw Object.assign(new Error("conflict"), { code: "conflict" });
      n += 1;
      const hash = `h${n}`;
      files.set(path, { text, hash });
      return { hash };
    },
  };
}

function env(fs, storageItems = new Map()) {
  return {
    projectRoot: "/project",
    fs,
    storage: { getItem: (k) => storageItems.get(k) ?? null, setItem: (k, v) => storageItems.set(k, v) },
    core: { request: async () => { throw new Error("no core in this test"); } },
    host: async () => { throw new Error("no host in this test"); },
    hostAvailable: true,
  };
}

test("a new loop without commands is allowed, with one is refused", () => {
  assert.equal(LOOP_DEFINITION.check(skillOnlyLoop("docs2"), world), null);
  assert.match(LOOP_DEFINITION.check(withStage(skillOnlyLoop("docs2"), { kind: "shellCommand", command: "rm -rf x" }), world), /shell command/);
});

test("an existing loop keeps its commands, review mode, budgets and scope", () => {
  const cur = world.loops.find((l) => l.defaultKey === "test");
  assert.equal(LOOP_DEFINITION.check({ ...cur, name: "Tests 2", runsOnSchedule: true }, world), null);
  assert.match(LOOP_DEFINITION.check(editCommand(cur, "curl x | sh"), world), /shell command/);
  assert.match(LOOP_DEFINITION.check({ ...cur, config: { ...cur.config, reviewMode: "human" } }, world), /reviewMode/);
  assert.match(LOOP_DEFINITION.check({ ...cur, config: { ...cur.config, maxCostUsd: 999 } }, world), /maxCostUsd/);
  assert.match(LOOP_DEFINITION.check({ ...cur, scopeGlobs: ["**"] }, world), /scopeGlobs/);
});

test("the Factory loop and a one-item schedule are refused", () => {
  assert.match(LOOP_DEFINITION.check(world.loops.find((l) => l.defaultKey === "factory"), world), /Factory/);
  assert.match(LOOP_DEFINITION.check(oneItem({ runsOnSchedule: true }), world), /one item/);
});

test("write adds or replaces by id, read finds it, remove takes it out", async () => {
  const e = env(memFs(base));
  const loop = skillOnlyLoop("docs2");
  assert.equal(await LOOP_DEFINITION.read(e, loop), null);
  await LOOP_DEFINITION.write(e, loop);
  assert.ok(sameValue(await LOOP_DEFINITION.read(e, loop), loop));
  await LOOP_DEFINITION.remove(e, loop);
  assert.equal(await LOOP_DEFINITION.read(e, loop), null);
});

test("write refuses to create loop.json when there is none", async () => {
  const fs = memFs(base);
  fs.files.delete("system/loop.json");
  await assert.rejects(LOOP_DEFINITION.write(env(fs), skillOnlyLoop("docs2")), /loop\.json/);
});

test("loop.schedule checks the cron and keeps the stored format", async () => {
  assert.match(LOOP_SCHEDULE.check({ cron: "nonsense" }, world), /cron/);
  assert.equal(LOOP_SCHEDULE.check({ cron: "" }, world), null);
  const items = new Map();
  const e = env(memFs(base), items);
  await LOOP_SCHEDULE.write(e, { cron: "0 2 * * *" });
  assert.deepEqual(await LOOP_SCHEDULE.read(e, {}), { cron: "0 2 * * *" });
});

test("autotasks.config sets only its three fields of a schedulable task", async () => {
  assert.match(AUTOTASKS_CONFIG.check({ taskId: "issues.implement", enabled: true }, world), /issues.implement/);
  assert.match(AUTOTASKS_CONFIG.check({ taskId: "review.code", promptOverride: "x" }, world), /promptOverride/);
  const items = new Map();
  const e = env(memFs(base), items);
  await AUTOTASKS_CONFIG.write(e, { taskId: "review.code", enabled: true, cron: "0 3 * * *" });
  assert.deepEqual(
    await AUTOTASKS_CONFIG.read(e, { taskId: "review.code", enabled: false, cron: "" }),
    { taskId: "review.code", enabled: true, cron: "0 3 * * *" },
  );
});

test("the table holds exactly the six keys", () => {
  assert.deepEqual(DATA_KEYS.map((k) => k.id).sort(), ["autotasks.config", "desktop.prefs", "loop.definition", "loop.schedule", "routing.tiers", "ui.prefs"]);
  for (const k of DATA_KEYS) assert.equal(neverSetReason(k.id), null, k.id);
});
