// Built-in Loop recipes. The full Mac template library is larger; these are the safe starting points the desktop
// can create without hidden defaults. Test-stage commands are detected at apply time, never hard-coded.
import { clampIterations, type LoopDefinition, type LoopEngineConfig, type LoopProjectStore } from "./model.ts";
import type { LoopDefaults } from "../../shell/host-prefs.ts";
import { DETECTED_TEST } from "./environment.ts";
import { DEFAULT_LOOP_SPECS } from "./defaults.ts";
import { BUILT_IN_TEMPLATES as GENERATED_RECIPES } from "./templates.generated.ts";
import { FACTORY_DEFAULT_KEY, FACTORY_TEMPLATE, withSetupCommand } from "./factory.ts";
import { registrySource, upgradeDefaultStage } from "./default-stage.ts";
import { withSetupStage } from "./loop-setup.ts";
import { withProcess } from "./processes.ts";

export interface LoopTemplate {
  id: string;
  name: string;
  summary: string;
  config: LoopEngineConfig;
}

// The recipes are generated from schema/tasks/templates.json; the Factory is built by factory.ts and stays last.
export const BUILT_IN_TEMPLATES: LoopTemplate[] = [...GENERATED_RECIPES, FACTORY_TEMPLATE];

/** Apply a recipe to a repo: new stage ids, resolved test commands, and no Mac "default" identities. A test stage
 *  with no detected command is dropped, or kept with an empty command when `keepUndetected` (the Factory's Verify). */
export function applyTemplate(t: LoopTemplate, detected: string | null, keepUndetected = false): LoopEngineConfig {
  const c = structuredClone(t.config);
  // Every built-in recipe runs on its own branch; a saved custom recipe keeps what it was saved with.
  if (GENERATED_RECIPES.some((r) => r.id === t.id)) c.alwaysUseWorktree = true;
  c.stages = c.stages.flatMap((s) => {
    // A "custom/" id is what makes a step custom (factoryRole), so it must survive the copy.
    // The process is read from the key BEFORE the key is dropped, so the copy keeps what the step is.
    const copy = { ...withProcess(s), id: s.id.startsWith("custom/") ? s.id : crypto.randomUUID(), isDefault: false, defaultKey: null };
    if (copy.command === DETECTED_TEST) {
      if (!detected && !keepUndetected) return [];
      copy.command = detected ?? "";
    }
    return [copy];
  }).map((s, i) => ({ ...s, order: i }));
  return c;
}

/** The project's Factory loop, a default loop. Without a detected test command Verify keeps an empty command, so the
 *  loop exists everywhere and a run names the missing command (`factoryVerifyProblem`) instead of skipping the tests. */
export function factoryLoop(testCommand: string | null, defaults?: LoopDefaults, setup?: string | null): LoopDefinition {
  return {
    id: crypto.randomUUID(), name: FACTORY_TEMPLATE.name, isPrimary: false, goal: null, acceptanceCriteria: null, scopeGlobs: [], inputPath: "",
    defaultKey: FACTORY_DEFAULT_KEY, runsOnSchedule: false,
    config: applyLoopDefaults(withSetupCommand(applyTemplate(FACTORY_TEMPLATE, testCommand, true), testCommand, setup), defaults),
  };
}

// User recipes are app-wide like the Mac's LoopTemplateStore, not project state. Stored locally; built-ins are
// constants so a later improvement reaches every project.
const CUSTOM_KEY = "llmide.loopTemplates.v1";
/** Raw bytes copied aside when the stored recipes cannot be read in full (the Mac's `loopTemplateStore.undecodable`). */
export const CUSTOM_BACKUP_KEY = "llmide.loopTemplates.v1.undecodable";
const MAX_CUSTOM = 100;

export interface CustomTemplateLoad {
  templates: LoopTemplate[];
  /** Null when every stored recipe was read. Otherwise saving or deleting is refused so the stored data is not lost. */
  problem: "unreadable" | "incomplete" | null;
}

function isTemplate(t: unknown): t is LoopTemplate {
  return typeof t === "object" && t !== null && typeof (t as LoopTemplate).id === "string" && typeof (t as LoopTemplate).name === "string" && typeof (t as LoopTemplate).config === "object" && (t as LoopTemplate).config !== null;
}

export function loadCustomTemplatesState(storage: Storage | undefined = globalThis.localStorage): CustomTemplateLoad {
  let raw: string | null = null;
  try { raw = storage?.getItem(CUSTOM_KEY) ?? null; } catch { return { templates: [], problem: "unreadable" }; }
  if (!raw) return { templates: [], problem: null };
  let arr: unknown;
  try { arr = JSON.parse(raw) as unknown; } catch { arr = undefined; }
  if (!Array.isArray(arr)) return { templates: [], problem: "unreadable" };
  const kept = arr.filter(isTemplate);
  const templates = kept.slice(0, MAX_CUSTOM);
  return { templates, problem: kept.length === arr.length && arr.length <= MAX_CUSTOM ? null : "incomplete" };
}

/** The readable recipes only. Use `loadCustomTemplatesState` to learn whether anything was left out. */
export function loadCustomTemplates(storage: Storage | undefined = globalThis.localStorage): LoopTemplate[] {
  return loadCustomTemplatesState(storage).templates;
}

/** Keeps a copy of the stored bytes (once) before anything is refused or reset. */
function backUpStored(storage: Storage | undefined): void {
  try {
    const raw = storage?.getItem(CUSTOM_KEY);
    if (raw && storage?.getItem(CUSTOM_BACKUP_KEY) == null) storage?.setItem(CUSTOM_BACKUP_KEY, raw);
  } catch { /* the caller refuses the write either way */ }
}

function persist(list: LoopTemplate[], storage: Storage | undefined): void {
  // Throws: a write that did not reach storage must not look saved.
  storage?.setItem(CUSTOM_KEY, JSON.stringify(list));
}

/** Refuses to write over recipes that could not be read in full. Keeps the bytes and throws a message for the user. */
function assertWritable(storage: Storage | undefined): CustomTemplateLoad {
  const state = loadCustomTemplatesState(storage);
  if (state.problem !== null) {
    backUpStored(storage);
    throw new Error("Saved Loop recipes could not be read, so nothing was saved over them. Reset custom templates to start fresh; the old data is kept as a backup.");
  }
  return state;
}

/** Drops unreadable stored recipes so saving works again. The raw bytes stay under CUSTOM_BACKUP_KEY. */
export function resetCustomTemplates(storage: Storage | undefined = globalThis.localStorage): void {
  backUpStored(storage);
  try { storage?.removeItem(CUSTOM_KEY); } catch { /* session only */ }
}
export function uniqueTemplateName(name: string, taken: readonly LoopTemplate[]): string {
  const base = name.trim() || "Untitled loop";
  const names = new Set(taken.map((t) => t.name.toLowerCase()));
  if (!names.has(base.toLowerCase())) return base;
  let n = 2;
  while (names.has(`${base} ${n}`.toLowerCase())) n++;
  return `${base} ${n}`;
}
export function saveCustomTemplate(name: string, summary: string, config: LoopEngineConfig, storage: Storage | undefined = globalThis.localStorage): LoopTemplate {
  const list = assertWritable(storage).templates;
  const t: LoopTemplate = { id: crypto.randomUUID(), name: uniqueTemplateName(name, [...BUILT_IN_TEMPLATES, ...list]), summary: summary.trim(), config: structuredClone(config) };
  persist([...list, t], storage);
  return t;
}
export function deleteCustomTemplate(id: string, storage: Storage | undefined = globalThis.localStorage): void {
  persist(assertWritable(storage).templates.filter((t) => t.id !== id), storage);
}

/** Initial loops for a project that has no `system/loop.json`: the Mac's six starter loops, with fresh stage ids and
 *  the project's detected test command. A test-command stage is dropped when this project has none; skills remain
 *  editable but still need the core agent/skills to run. */
export function initialProjectStore(testCommand: string | null, defaults?: LoopDefaults, setup?: string | null) {
  const loops: LoopDefinition[] = DEFAULT_LOOP_SPECS.map((spec) => {
    const loop = starterLoop(spec, testCommand);
    loop.config = applyLoopDefaults(loop.config, defaults);
    // A worktree starts without dependencies: loops that run the tests get the Factory's install step first.
    return withSetupStage(loop, testCommand, setup);
  });
  loops.push(factoryLoop(testCommand, defaults, setup));
  const first = loops.find((l) => l.defaultKey === "regression") ?? loops[0];
  if (first && !loops.some((l) => l.isPrimary)) first.isPrimary = true;
  return { schemaVersion: 2 as const, loops };
}

/**
 * The Refactoring stages that need a test command. Without one the loop only plans: code is never edited (or tests
 * written, or the batch graph-checked) without a stage that runs the tests (loop-engineering.md, Refactoring row).
 */
const REFACTOR_NEEDS_TESTS = new Set([
  "refactor-test-write", "refactor-test-baseline", "refactor-apply", "refactor-conform",
  "refactor-test", "refactor-ledger", "refactor-graph-check",
]);
const REFACTOR_KEY = "refactor";

type SpecStage = (typeof DEFAULT_LOOP_SPECS)[number]["config"]["stages"][number];

function starterStage(s: SpecStage, testCommand: string | null) {
  const command = s.command === DETECTED_TEST ? testCommand : s.command;
  return { ...withProcess(structuredClone(s)), id: crypto.randomUUID(), command, isDefault: true };
}

function starterLoop(spec: (typeof DEFAULT_LOOP_SPECS)[number], testCommand: string | null): LoopDefinition {
  const isRefactor = spec.defaultKey === REFACTOR_KEY;
  // Always show the whole process. A new repository without a test command keeps every stage, with the test-dependent
  // ones disabled, so the editor does not silently shrink from 14 stages to 7.
  const stages = spec.config.stages.flatMap((s) => {
    const stage = starterStage(s, testCommand);
    const needsTest = s.command === DETECTED_TEST || (isRefactor && s.defaultKey !== null && REFACTOR_NEEDS_TESTS.has(s.defaultKey));
    if (!needsTest || testCommand) return [stage];
    // Refactoring keeps the whole 14-stage process visible; other loops drop their one test stage as before.
    return isRefactor ? [{ ...stage, enabled: false, disabledByDetection: true }] : [];
  }).map((s, i) => ({ ...s, order: i }));
  const config = structuredClone(spec.config);
  // Every default loop runs on its own branch, so the main tree is never edited by a run. For Refactoring the worktree
  // is also its rollback: a batch that fails stays there and is discarded with it.
  const isolation = { alwaysUseWorktree: true };
  return {
    ...structuredClone(spec), id: crypto.randomUUID(), isPrimary: Boolean(spec.isPrimary), inputPath: "",
    config: { ...config, ...isolation, stages },
  };
}

/**
 * A saved default loop made while the project had no test command lost its test-command stages (and Refactoring its
 * test-dependent batch stages). Once a command is detected, each missing one is restored with that command, after its
 * nearest earlier template stage the loop has; stages the loop still has (even disabled) are untouched. Refactoring is
 * also switched to an isolated worktree. Null when nothing is missing. The Factory has its own template and is skipped.
 */
export function repairDefaultLoop(loop: LoopDefinition, testCommand: string | null): LoopDefinition | null {
  if (!loop.defaultKey || loop.defaultKey === FACTORY_DEFAULT_KEY) return null;
  const spec = DEFAULT_LOOP_SPECS.find((sp) => sp.defaultKey === loop.defaultKey);
  if (!spec) return null;
  const isRefactor = loop.defaultKey === REFACTOR_KEY;
  const have = new Set(loop.config.stages.map((s) => s.defaultKey).filter(Boolean));
  const needsTest = (s: (typeof spec.config.stages)[number]) => s.defaultKey !== null
    && (s.command === DETECTED_TEST || (isRefactor && REFACTOR_NEEDS_TESTS.has(s.defaultKey)));
  const missing = spec.config.stages.filter((s) => s.defaultKey && !have.has(s.defaultKey) && needsTest(s));
  // A starter loop now keeps those stages disabled instead of removing them; once a command exists they are enabled.
  const byKey = new Map(spec.config.stages.map((s) => [s.defaultKey, s]));
  const toEnable = new Set(testCommand ? loop.config.stages.filter((s) => s.disabledByDetection && s.defaultKey && needsTest(byKey.get(s.defaultKey) ?? { defaultKey: null } as never)).map((s) => s.defaultKey) : []);
  // Refactoring's isolation switch applies even when no stage is missing.
  const isolate = isRefactor && !loop.config.alwaysUseWorktree;
  if (missing.length === 0 && toEnable.size === 0) return isolate ? { ...loop, config: { ...loop.config, alwaysUseWorktree: true } } : null;
  // Other loops still need a test command; Refactoring can restore its disabled tail immediately.
  if (!testCommand && !isRefactor) return null;
  const order = spec.config.stages.map((s) => s.defaultKey);
  let stages = [...loop.config.stages].sort((a, b) => a.order - b.order);
  if (toEnable.size > 0) stages = stages.map((s) => {
    if (!s.defaultKey || !toEnable.has(s.defaultKey)) return s;
    const specStage = byKey.get(s.defaultKey);
    return { ...s, enabled: true, disabledByDetection: null, ...(specStage?.command === DETECTED_TEST ? { command: testCommand } : {}) };
  });
  for (const m of missing) {
    // After the nearest earlier template stage this loop has; first when it has none.
    const at = order.indexOf(m.defaultKey);
    let after = -1;
    for (let i = at - 1; i >= 0 && after === -1; i--) after = stages.findIndex((s) => s.defaultKey === order[i]);
    const stage = starterStage(m, testCommand);
    stages.splice(after + 1, 0, testCommand ? stage : { ...stage, enabled: false, disabledByDetection: true });
  }
  const isolation = isRefactor ? { alwaysUseWorktree: true } : {};
  return { ...loop, config: { ...loop.config, ...isolation, stages: stages.map((s, i) => ({ ...s, order: i })) } };
}


/** Apply the host's app-wide Loop defaults to a loop that is being added. Existing loops are never touched. */
export function applyLoopDefaults(config: LoopEngineConfig, defaults: LoopDefaults | undefined): LoopEngineConfig {
  if (!defaults) return config;
  return {
    ...config,
    maxIterations: clampIterations(defaults.maxIterations),
    consecutiveFailureStop: defaults.consecutiveFailureStop,
    wallClockBudgetSeconds: defaults.wallClockMinutes === 0 ? null : defaults.wallClockMinutes * 60,
    maxRepairsPerStage: defaults.maxRepairsPerStage,
    pauseTimeoutSeconds: defaults.pauseTimeoutMinutes * 60,
    protectedPathPolicy: defaults.protectedPathPolicy,
    writeSummaryNote: defaults.writeSummaryNote,
  };
}

/** The Mac re-ensures its default loops on every load: a starter loop whose defaultKey is missing from the file is
 *  added back, and nothing that exists is changed. Returns the names added so the caller can ask for a save. */
export function ensureDefaultLoops(store: LoopProjectStore, testCommand: string | null, defaults?: LoopDefaults, setup?: string | null): { store: LoopProjectStore; added: string[]; upgraded: string[] } {
  const have = new Set(store.loops.map((l) => l.defaultKey).filter((k): k is string => k !== null));
  const added: string[] = [];
  const loops = [...store.loops];
  for (const spec of DEFAULT_LOOP_SPECS) {
    if (!spec.defaultKey || have.has(spec.defaultKey)) continue;
    const loop = starterLoop(spec, testCommand);
    loop.config = applyLoopDefaults(loop.config, defaults);
    // A re-added default never takes the primary slot from a loop the user already made primary.
    if (loops.some((l) => l.isPrimary)) loop.isPrimary = false;
    loops.push(loop);
    added.push(spec.name);
  }
  if (!have.has(FACTORY_DEFAULT_KEY)) {
    loops.push(factoryLoop(testCommand, defaults, setup));
    added.push(FACTORY_TEMPLATE.name);
  }
  // An unedited built-in stage that is behind the registry takes the registry prompt; an edited one is left alone.
  const upgraded: string[] = [];
  const current = loops.map((loop) => {
    const repaired = repairDefaultLoop(loop, testCommand);
    if (repaired) { upgraded.push(loop.name); loop = repaired; }
    const withSetup = withSetupStage(loop, testCommand, setup);
    if (withSetup !== loop) { if (!upgraded.includes(loop.name)) upgraded.push(loop.name); loop = withSetup; }
    let changed = false;
    const stages = loop.config.stages.map((s) => {
      const source = registrySource(s);
      const next = source ? upgradeDefaultStage(s, source) : s;
      if (next !== s) changed = true;
      return next;
    });
    if (!changed) return loop;
    if (!upgraded.includes(loop.name)) upgraded.push(loop.name);
    return { ...loop, config: { ...loop.config, stages } };
  });
  return { store: { ...store, loops: current }, added, upgraded };
}
