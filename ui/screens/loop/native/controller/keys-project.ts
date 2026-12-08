// The three project keys a plan may set: one Loop definition, the Loop cron schedule and one auto task's settings. Each
// check is a security boundary: it decides what a plan may change without a person, so every refusal names the field.
import { isRecord } from "../../../../kit/src/decode.ts";
import { isFactoryLoop } from "../factory.ts";
import { decodeDefinition, LOOP_SCHEMA_VERSION, type LoopDefinition, type LoopProjectStore } from "../model.ts";
import { loadSchedule, saveSchedule } from "../loop-schedule.ts";
import { loadLoops, saveLoops, type LoopFs } from "../store.ts";
import { defaultTaskState, loadTaskState, saveTaskState, type TaskConfig } from "../../../tasks/store.ts";
import { sameValue, type DataKey, type KeyEnv, type KeyWorld } from "./data-keys.ts";

/** The loop fields a plan may change on an existing loop; every other top-level field is refused by name. */
const LOOP_EDITABLE_FIELDS: ReadonlySet<string> = new Set(["name", "goal", "acceptanceCriteria", "runsOnSchedule", "inputPath", "config"]);
const CONFIG_EDITABLE_FIELDS: ReadonlySet<string> = new Set(["stages"]);
const MISSING_LOOP_FILE = "system/loop.json does not exist yet. Create a loop on the Loop page first: the controller does not create the file.";
const AUTOTASK_FIELDS = ["enabled", "cron", "scheduleActive"] as const;

/** A step that runs a command, or is of a kind that runs one. A plan may not add or change these. */
function runsCommand(stage: { kind: string; command: string | null }): boolean {
  return (stage.command ?? "").trim() !== "" || stage.kind === "shellCommand" || stage.kind === "regressionSweep";
}

/** The first field of an existing loop that a plan changes outside the editable set, or null. */
function changedFieldRefusal(stored: LoopDefinition, loop: LoopDefinition): string | null {
  const before: Record<string, unknown> = { ...stored };
  const after: Record<string, unknown> = { ...loop };
  for (const key of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    if (LOOP_EDITABLE_FIELDS.has(key) || sameValue(before[key], after[key])) continue;
    return `"${key}" of an existing loop cannot be changed by the controller: only name, goal, acceptanceCriteria, runsOnSchedule, inputPath and the steps may.`;
  }
  const beforeConfig: Record<string, unknown> = { ...stored.config };
  const afterConfig: Record<string, unknown> = { ...loop.config };
  for (const key of [...new Set([...Object.keys(beforeConfig), ...Object.keys(afterConfig)])].sort()) {
    if (CONFIG_EDITABLE_FIELDS.has(key) || sameValue(beforeConfig[key], afterConfig[key])) continue;
    return `"${key}" of an existing loop's config cannot be changed by the controller: only its steps may.`;
  }
  return null;
}

/** The first command-running step that is new or differs from the stored step with the same id, or null. */
function commandRefusal(loop: LoopDefinition, stored: LoopDefinition | undefined): string | null {
  const storedSteps = new Map((stored?.config.stages ?? []).map((s) => [s.id, s]));
  for (const stage of loop.config.stages) {
    if (!runsCommand(stage)) continue;
    const before = storedSteps.get(stage.id);
    if (before !== undefined && sameValue(before, stage)) continue;
    return `“${loop.name}” step “${stage.name}” runs a shell command: the controller cannot add or change one, only a person can.`;
  }
  return null;
}

function loopRefusal(value: unknown, world: KeyWorld): string | null {
  const loop = decodeDefinition(value, LOOP_SCHEMA_VERSION);
  if (loop === null) return "loop.definition is not a loop definition.";
  if (isFactoryLoop(loop)) return "The Factory loop cannot be set by the controller: start it with ▶ Run and pick a work item.";
  if (loop.runsOnSchedule && loop.config.workMode === "one") {
    return `“${loop.name}” is set to run one item you name, so it cannot run on a schedule.`;
  }
  // Both sides go through the decoder, so a field the decoder defaults (issueTrail, say) is equal on both.
  const found = world.loops.find((l) => l.id === loop.id);
  const stored = found === undefined ? undefined : decodeDefinition(found, LOOP_SCHEMA_VERSION) ?? undefined;
  if (stored !== undefined) {
    const changed = changedFieldRefusal(stored, loop);
    if (changed !== null) return changed;
  }
  return commandRefusal(loop, stored);
}

/** The stored loop file. Null when there is none; a corrupt file throws, since the controller never repairs it. */
async function readStore(fs: LoopFs): Promise<{ store: LoopProjectStore; hash: string } | null> {
  const load = await loadLoops(fs);
  if (load.kind === "missing") return null;
  if (load.kind === "corrupt") throw new Error(`The loop file cannot be used: ${load.message} The controller does not repair it.`);
  return { store: load.store, hash: load.hash };
}

export const LOOP_DEFINITION: DataKey = {
  id: "loop.definition",
  describe: "One Loop, added or replaced by id: a full loop definition. Existing commands and review settings cannot change.",
  example: {
    id: "docs",
    name: "Docs",
    goal: "Keep the docs in step with the code",
    acceptanceCriteria: null,
    runsOnSchedule: false,
    inputPath: "",
    config: { stages: [{ id: "docs/review", name: "Review docs", kind: "skill", skillId: "skills/writing-plans", enabled: true, order: 0 }] },
  },
  check: (value, world) => loopRefusal(value, world),
  async read(env: KeyEnv, value: unknown) {
    const loop = decodeDefinition(value, LOOP_SCHEMA_VERSION);
    if (loop === null) return null;
    const stored = await readStore(env.fs);
    return stored?.store.loops.find((l) => l.id === loop.id) ?? null;
  },
  async write(env: KeyEnv, value: unknown) {
    const loop = decodeDefinition(value, LOOP_SCHEMA_VERSION);
    if (loop === null) throw new Error("loop.definition: the value is not a loop definition");
    const stored = await readStore(env.fs);
    if (stored === null) throw new Error(MISSING_LOOP_FILE);
    const { store, hash } = stored;
    const at = store.loops.findIndex((l) => l.id === loop.id);
    if (at === -1) store.loops.push(loop);
    else store.loops[at] = loop;
    await saveLoops(env.fs, store, hash);
  },
  async remove(env: KeyEnv, value: unknown) {
    const loop = decodeDefinition(value, LOOP_SCHEMA_VERSION);
    if (loop === null) throw new Error("loop.definition: the value is not a loop definition");
    const stored = await readStore(env.fs);
    if (stored === null) return;
    const { store, hash } = stored;
    const loops = store.loops.filter((l) => l.id !== loop.id);
    if (loops.length === store.loops.length) return;
    await saveLoops(env.fs, { ...store, loops }, hash);
  },
};

export const LOOP_SCHEDULE: DataKey = {
  id: "loop.schedule",
  describe: "The cron schedule that starts the loops marked Run on schedule: {cron}. An empty cron turns it off.",
  example: { cron: "0 2 * * *" },
  check(value: unknown, world: KeyWorld) {
    if (!isRecord(value) || typeof value.cron !== "string") return "loop.schedule must be an object with a cron string.";
    const refused = Object.keys(value).find((k) => k !== "cron" && value[k] !== undefined);
    if (refused !== undefined) return `loop.schedule cannot set "${refused}": only cron is allowed.`;
    if (value.cron === "" || world.validCron(value.cron)) return null;
    return `loop.schedule cron "${value.cron}" is not a valid five-field cron.`;
  },
  async read(env: KeyEnv) {
    return { cron: loadSchedule(env.storage, env.projectRoot).cron };
  },
  async write(env: KeyEnv, value: unknown) {
    if (!isRecord(value) || typeof value.cron !== "string") throw new Error("loop.schedule: the value has no cron");
    saveSchedule(env.storage, env.projectRoot, value.cron);
  },
};

function autotaskRefusal(value: unknown, world: KeyWorld): string | null {
  if (!isRecord(value) || typeof value.taskId !== "string") return "autotasks.config must name a taskId.";
  if (!world.taskIds.has(value.taskId)) return `autotasks.config taskId "${value.taskId}" is not a task that can be scheduled.`;
  const refused = Object.keys(value).find((k) => k !== "taskId" && !(AUTOTASK_FIELDS as readonly string[]).includes(k) && value[k] !== undefined);
  if (refused !== undefined) return `autotasks.config cannot set "${refused}": only taskId, ${AUTOTASK_FIELDS.join(", ")} are allowed.`;
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") return "autotasks.config enabled must be true or false.";
  if (value.scheduleActive !== undefined && typeof value.scheduleActive !== "boolean") return "autotasks.config scheduleActive must be true or false.";
  if (value.cron !== undefined && (typeof value.cron !== "string" || (value.cron !== "" && !world.validCron(value.cron)))) {
    return `autotasks.config cron "${String(value.cron)}" is not a valid five-field cron.`;
  }
  return null;
}

/** The task's config as the project stores it, or the default a task starts with. */
function taskConfig(env: KeyEnv, taskId: string): TaskConfig {
  const config = loadTaskState(env.projectRoot, env.storage).configs[taskId] ?? defaultTaskState().configs[taskId];
  if (config === undefined) throw new Error(`autotasks.config: no task "${taskId}"`);
  return config;
}

export const AUTOTASKS_CONFIG: DataKey = {
  id: "autotasks.config",
  describe: "One auto task's settings: {taskId, enabled?, cron?, scheduleActive?}. Only the fields named change; an empty cron means no schedule.",
  example: { taskId: "review.code", enabled: true, cron: "0 3 * * *" },
  check: (value, world) => autotaskRefusal(value, world),
  async read(env: KeyEnv, value: unknown) {
    if (!isRecord(value) || typeof value.taskId !== "string") throw new Error("autotasks.config: the value must name a taskId");
    const config: Record<string, unknown> = { ...taskConfig(env, value.taskId) };
    const named: Record<string, unknown> = { taskId: value.taskId };
    for (const key of AUTOTASK_FIELDS) if (value[key] !== undefined) named[key] = config[key];
    return named;
  },
  async write(env: KeyEnv, value: unknown) {
    if (!isRecord(value) || typeof value.taskId !== "string") throw new Error("autotasks.config: the value must name a taskId");
    const patch: Partial<TaskConfig> = {};
    if (typeof value.enabled === "boolean") patch.enabled = value.enabled;
    if (typeof value.scheduleActive === "boolean") patch.scheduleActive = value.scheduleActive;
    if (typeof value.cron === "string") patch.cron = value.cron;
    const state = loadTaskState(env.projectRoot, env.storage);
    state.configs[value.taskId] = { ...taskConfig(env, value.taskId), ...patch };
    saveTaskState(env.projectRoot, state, env.storage);
  },
};
