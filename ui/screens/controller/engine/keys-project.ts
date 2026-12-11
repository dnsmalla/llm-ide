// The three project keys a plan may set: one Loop definition, the Loop cron schedule and one auto task's settings. Each
// check is a security boundary: it decides what a plan may change without a person, so every refusal names the field.
import { isRecord } from "../../../kit/src/decode.ts";
import { isFactoryLoop } from "#loop-core/factory.ts";
import { decodeConfig, decodeDefinition, decodeStage, LOOP_SCHEMA_VERSION, type LoopDefinition, type LoopProjectStore, type LoopStage } from "#loop-core/model.ts";
import { loadSchedule, saveSchedule } from "#loop-core/loop-schedule.ts";
import { loadLoops, saveLoops, type LoopFs } from "#loop-core/store.ts";
import { defaultTaskState, loadTaskState, saveTaskState, type TaskConfig } from "../../tasks/store.ts";
import { sameValue, type DataKey, type KeyEnv, type KeyWorld } from "./data-keys.ts";

/** The loop fields a plan may change on an existing loop; every other top-level field is refused by name. */
const LOOP_EDITABLE_FIELDS: ReadonlySet<string> = new Set(["name", "goal", "acceptanceCriteria", "runsOnSchedule", "inputPath", "config"]);
const CONFIG_EDITABLE_FIELDS: ReadonlySet<string> = new Set(["stages"]);
const MISSING_LOOP_FILE = "system/loop.json does not exist yet. Create a loop on the Loop page first: the controller does not create the file.";
const CORRUPT_LOOP_FILE = "system/loop.json cannot be read. Fix it on the Loop page first: the controller does not repair it.";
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

const NOT_A_LOOP = "loop.definition is not a loop definition.";
const ID_REFUSAL = "loop.definition needs a non-empty id: it names the one loop to add or replace.";
const STAGE_EDITABLE_FIELDS: ReadonlySet<string> = new Set(["name"]);

/** Why a value cannot be a loop definition the controller acts on, or null. */
function valueRefusal(value: unknown): string | null {
  if (decodeDefinition(value, LOOP_SCHEMA_VERSION) === null) return NOT_A_LOOP;
  // Without a stored id the decoder invents a new one on every call, so check, read and write would disagree.
  const hasId = isRecord(value) && typeof value.id === "string" && value.id.trim() !== "";
  return hasId ? null : ID_REFUSAL;
}

/**
 * decodeDefinition, except that a boolean alwaysUseWorktree already in the object is kept. decodeDefinition reads a
 * config with no isolationDefault mark as "on", so decoding an in-memory loop (which carries no mark) would flip a
 * stored "off" to "on". The file always carries the mark, so the decoder itself is right for files.
 */
function decodeKeepingIsolation(value: unknown): LoopDefinition | null {
  const decoded = decodeDefinition(value, LOOP_SCHEMA_VERSION);
  if (decoded === null || !isRecord(value) || !isRecord(value.config)) return decoded;
  const flag = value.config.alwaysUseWorktree;
  return typeof flag === "boolean" ? { ...decoded, config: { ...decoded.config, alwaysUseWorktree: flag } } : decoded;
}

function decodeLoopValue(value: unknown): LoopDefinition | null {
  return valueRefusal(value) === null ? decodeKeepingIsolation(value) : null;
}

/** The first step that runs a command and is new or differs from the stored step with the same id, or null. */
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

/** envCache.setup is a shell string the run executes, so it is a command like a step: refused unless stored unchanged. */
function envSetupRefusal(loop: LoopDefinition, stored: LoopDefinition | undefined): string | null {
  if ((loop.config.envCache?.setup ?? "").trim() === "") return null;
  if (stored !== undefined && sameValue(stored.config.envCache, loop.config.envCache)) return null;
  return `“${loop.name}” sets envCache.setup, a shell command run before its runs: the controller cannot add or change one.`;
}

/** A new loop may not choose its own guards: it is not primary, has no built-in key, and keeps the decoder's config defaults. */
function newLoopRefusal(loop: LoopDefinition): string | null {
  // NOTE: a plan-made loop has no command, so it needs no approval; scheduled, it would run a plan-written prompt forever.
  if (loop.runsOnSchedule) return "a new loop cannot be put on the schedule by the controller";
  if (loop.isPrimary) return `isPrimary of a new loop must be false: the controller cannot make “${loop.name}” the primary loop.`;
  if (loop.defaultKey !== null) return `defaultKey of a new loop must be null: only the built-in loops have one.`;
  const defaults: Record<string, unknown> = { ...decodeConfig({ reviewMode: "human" }) };
  const actual: Record<string, unknown> = { ...loop.config };
  for (const key of [...new Set([...Object.keys(defaults), ...Object.keys(actual)])].sort()) {
    if (CONFIG_EDITABLE_FIELDS.has(key) || sameValue(actual[key], defaults[key])) continue;
    return `"${key}" of a new loop must keep its default: the controller cannot choose a loop's own guards or budgets.`;
  }
  return null;
}

/** A stored step stays. Only its display name is editable; every execution-affecting field is locked. */
function stageRefusal(loop: LoopDefinition, stored: LoopDefinition): string | null {
  const now = new Map(loop.config.stages.map((s) => [s.id, s]));
  for (const before of stored.config.stages) {
    const after = now.get(before.id);
    if (after === undefined) return `step "${before.id}" cannot be removed by the controller.`;
    const was: Record<string, unknown> = { ...before };
    const is: Record<string, unknown> = { ...after };
    for (const field of [...new Set([...Object.keys(was), ...Object.keys(is)])].sort()) {
      if (STAGE_EDITABLE_FIELDS.has(field) || sameValue(was[field], is[field])) continue;
      return `step "${before.id}" cannot change "${field}" by the controller: only its name may change.`;
    }
  }
  return null;
}

/** The entries of an object whose value is not undefined: JSON cannot carry an undefined field, so it names nothing. */
function definedEntries(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/**
 * A plan's stage list. An entry whose id is stored is that stored step with the entry's own fields laid over it; only
 * a genuinely new step is decoded, since the stored steps are already in decoded form.
 */
function mergedStages(entries: readonly unknown[], stored: readonly LoopStage[]): unknown[] {
  const byId = new Map(stored.map((s) => [s.id, s]));
  return entries.map((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string") return entry;
    const before = byId.get(entry.id);
    if (before !== undefined) return { ...before, ...definedEntries(entry) };
    return decodeStage(entry) ?? entry;
  });
}

/**
 * The stored loop with the value's fields laid over it, without decoding the parts the value does not name: a stored
 * field the value leaves out keeps its stored object. Every field the value names is kept, even one a plan may not
 * change, so that `check` still sees and refuses it.
 */
function mergedLoop(value: Record<string, unknown>, stored: LoopDefinition): Record<string, unknown> {
  const { config: valueConfig, ...topLevel } = definedEntries(value);
  if (valueConfig === undefined) return { ...stored, ...topLevel };
  if (!isRecord(valueConfig)) return { ...stored, ...topLevel, config: valueConfig };
  const config: Record<string, unknown> = { ...stored.config, ...definedEntries(valueConfig) };
  if (Array.isArray(valueConfig.stages)) config.stages = mergedStages(valueConfig.stages, stored.config.stages);
  return { ...stored, ...topLevel, config };
}

/**
 * The canonical form of a loop value: what `write` stores and `read` returns. A value naming an existing loop is that
 * loop as stored, with the value's fields laid over it, so a plan can send only the fields it changes.
 */
function canonicalLoop(value: unknown, world: KeyWorld): unknown {
  if (!isRecord(value) || typeof value.id !== "string" || value.id.trim() === "") return value;
  const id = value.id;
  const found = world.loops.find((l) => l.id === id);
  if (found === undefined) {
    // A loop the controller makes never ships by itself: its passed runs are held for a person to review.
    const made = decodeKeepingIsolation(value);
    return made === null ? value : { ...made, config: { ...made.config, reviewMode: "human" } };
  }
  return mergedLoop(value, found);
}

/** True when a step is of a kind this build does not know (a newer build wrote it, or the plan named an unknown kind). */
function hasUnknownStep(loop: LoopDefinition): boolean {
  return loop.config.stages.some((s) => s.kind === "unsupported");
}

/** The first step id a loop names twice, or null. Two steps with one id would be read as one by the stored-step rules. */
function repeatedStageId(loop: LoopDefinition): string | null {
  const seen = new Set<string>();
  for (const stage of loop.config.stages) {
    if (seen.has(stage.id)) return stage.id;
    seen.add(stage.id);
  }
  return null;
}

/** A loop can be set only when the loop file loads: the write could not be made without it. */
function loopFileRefusal(world: KeyWorld): string | null {
  if (world.loopFile === "ok") return null;
  return world.loopFile === "missing" ? MISSING_LOOP_FILE : CORRUPT_LOOP_FILE;
}

function loopRefusal(value: unknown, world: KeyWorld): string | null {
  const loop = decodeLoopValue(value);
  if (loop === null) return valueRefusal(value) ?? NOT_A_LOOP;
  if (isFactoryLoop(loop)) return "The Factory loop cannot be set by the controller: start it with ▶ Run and pick a work item.";
  if (loop.runsOnSchedule && loop.config.workMode === "one") {
    return `“${loop.name}” is set to run one item you name, so it cannot run on a schedule.`;
  }
  // Both sides go through the decoder, so a field the decoder defaults (issueTrail, say) is equal on both.
  const found = world.loops.find((l) => l.id === loop.id);
  const stored = found === undefined ? undefined : decodeKeepingIsolation(found) ?? undefined;
  if (stored !== undefined && hasUnknownStep(stored)) {
    return `“${stored.name}” has a step this build does not know (a newer version wrote it): the controller does not change it.`;
  }
  if (hasUnknownStep(loop)) return `“${loop.name}” has a step of an unknown step kind: the controller cannot add or change one.`;
  const repeated = repeatedStageId(loop);
  if (repeated !== null) return `step "${repeated}" is named more than once: each step may appear only once in a loop.`;
  return commandRefusal(loop, stored)
    ?? envSetupRefusal(loop, stored)
    ?? (stored === undefined
      ? newLoopRefusal(loop)
      : changedFieldRefusal(stored, loop) ?? stageRefusal(loop, stored));
}

/** The stored loop file. Null when there is none; a corrupt file throws, since the controller never repairs it. */
async function readStore(fs: LoopFs): Promise<{ store: LoopProjectStore; hash: string } | null> {
  const load = await loadLoops(fs);
  if (load.kind === "missing") return null;
  if (load.kind === "corrupt") throw new Error(`The loop file cannot be used: ${load.message} The controller does not repair it.`);
  return { store: load.store, hash: load.hash };
}

/**
 * Why writing `before` back over `after` is refused, or null. A "before" of null means the run added the loop, so
 * putting it back removes it: allowed only if the controller could have created that loop. Otherwise the change from
 * `before` to `after` must itself be one the controller may make, so the write-back touches nothing a plan could not.
 */
function loopRevertRefusal(before: unknown, after: unknown, world: KeyWorld): string | null {
  const refusal = valueRefusal(after);
  if (refusal !== null || !isRecord(after) || typeof after.id !== "string") return refusal ?? ID_REFUSAL;
  const id = after.id;
  const others = world.loops.filter((l) => l.id !== id);
  if (before === null || before === undefined) return LOOP_DEFINITION.check(after, { ...world, loops: others });
  const old = decodeLoopValue(before);
  if (old === null) return valueRefusal(before) ?? NOT_A_LOOP;
  if (old.id !== id) return "the recorded values name different loops.";
  // The forward check looks only at what `after` adds. Writing `before` back adds whatever `before` holds over `after`,
  // so the reverse direction must add no command and no setup either. The full check is not run in reverse: it would
  // refuse removing a step the run itself added, which is an honest revert. Commands are checked first, so the reason
  // names the command rather than a step the value lacks.
  const current = decodeLoopValue(after);
  if (current === null) return NOT_A_LOOP;
  const reverse = commandRefusal(old, current) ?? envSetupRefusal(old, current);
  if (reverse !== null) return reverse;
  return LOOP_DEFINITION.check(after, { ...world, loops: [...others, old] });
}

export const LOOP_DEFINITION: DataKey = {
  id: "loop.definition",
  describe: "One Loop, added or changed by id. For an existing loop send its id and only the fields to change (name, goal, acceptanceCriteria, runsOnSchedule, inputPath). Existing steps, commands and review settings cannot change.",
  example: { id: "<loop id>", runsOnSchedule: true },
  // Every rule sees the canonical form, so a partial value is checked as the loop it would become.
  check: (value, world) => loopFileRefusal(world) ?? loopRefusal(canonicalLoop(value, world), world),
  normal: canonicalLoop,
  revertRefusal: loopRevertRefusal,
  async read(env: KeyEnv, value: unknown) {
    const loop = decodeLoopValue(value);
    if (loop === null) return null;
    const stored = await readStore(env.fs);
    return stored?.store.loops.find((l) => l.id === loop.id) ?? null;
  },
  async write(env: KeyEnv, value: unknown) {
    const loop = decodeLoopValue(value);
    if (loop === null) throw new Error(valueRefusal(value) ?? NOT_A_LOOP);
    const stored = await readStore(env.fs);
    if (stored === null) throw new Error(MISSING_LOOP_FILE);
    const { store, hash } = stored;
    const at = store.loops.findIndex((l) => l.id === loop.id);
    if (at === -1) store.loops.push(loop);
    else store.loops[at] = loop;
    await saveLoops(env.fs, store, hash);
  },
  // Puts back a loop a run itself added (rollback and Revert). It is never reachable from a plan step, and it is not
  // gated by `check`: the removal is the undo of the controller's own write.
  async remove(env: KeyEnv, value: unknown) {
    const loop = decodeLoopValue(value);
    if (loop === null) throw new Error(valueRefusal(value) ?? NOT_A_LOOP);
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
