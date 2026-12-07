// Process identity and the process catalog. A Loop step is an instance of a PROCESS ("test.map", "refactor.apply", ...).
// Every rule that used to read the loop's defaultKey, a stage's defaultKey or a stage name reads the step's process
// instead, so a loop made from a template, a Duplicate or the catalog runs exactly like the built-in one.
// `processOf` derives the id from a stage's key/kind/skill/op (old files and template stages); a stage stores it in
// `LoopStage.process` and every reader goes through `procOf`, which prefers the stored value.
import { DETECTED_TEST } from "./environment.ts";
import { DEFAULT_LOOP_SPECS } from "./defaults.ts";
import type { LoopStage } from "./model.ts";

export const PROCESS_IDS = [
  "check.regression", "check.plan", "check.refactor-plan", "check.docs", "check.artifact",
  "test.structure", "test.structure-check", "test.setup", "test.map", "test.map-check", "test.write", "test.ledger", "test.prune",
  "shell.test", "shell.test-baseline",
  "graph.snapshot", "graph.verify",
  "refactor.plan", "refactor.test-write", "refactor.apply", "refactor.conform",
  "plan.index", "plan.director",
  "docs.index", "docs.write",
  "shell.command", "custom.skill",
] as const;
export type ProcessId = (typeof PROCESS_IDS)[number];

const ID_SET: ReadonlySet<string> = new Set(PROCESS_IDS);
/** A stored process id this build knows, else undefined (a newer build's id decodes to undefined, never throws). */
export const decodeProcessId = (v: unknown): ProcessId | undefined => (typeof v === "string" && ID_SET.has(v) ? (v as ProcessId) : undefined);

/**
 * The catalog entry for a stored id, or undefined for an id this build does not know. Templates and loops saved by a
 * newer build reach the readers with ids the catalog lacks; indexing PROCESS_BY_ID with those would throw mid-render.
 */
export const processDef = (v: unknown): ProcessDef | undefined => {
  const id = decodeProcessId(v);
  return id === undefined ? undefined : PROCESS_BY_ID[id];
};

/** The stage fields the identity is derived from; a partial stage (a test fixture, a template row) is enough. */
export type StageIdent = Partial<Pick<LoopStage, "process" | "defaultKey" | "kind" | "skillId" | "testOp" | "graphOp" | "command" | "detectedCommand" | "allowsRepair" | "check" | "name" | "targetPath" | "enabled" | "disabledByDetection">>;

const SKILL_PROCESS: Readonly<Record<string, ProcessId>> = {
  "skills/test-structure-setup": "test.setup", "skills/test-gap-writer": "test.write",
  "skills/refactor-planner": "refactor.plan", "skills/refactor-apply": "refactor.apply", "skills/refactor-conform": "refactor.conform",
  "skills/plan-structure-index": "plan.index", "skills/plan-director": "plan.director",
  "skills/doc-structure-index": "docs.index", "skills/doc-writer": "docs.write",
};

/** Built-in stage keys whose process is not decided by kind/skill/op alone (the check variants, the test shell, the Refactoring writer). */
const KEY_PROCESS: Readonly<Record<string, ProcessId>> = {
  "regression-test": "shell.test", test: "shell.test", "refactor-test": "shell.test", "refactor-test-baseline": "shell.test-baseline",
  "test-structure-check": "test.structure-check", "refactor-structure-check": "test.structure-check", "test-map-check": "test.map-check",
  "plan-check": "check.plan", "refactor-plan-check": "check.refactor-plan", "doc-check": "check.docs",
  "refactor-test-write": "refactor.test-write",
};

/** Which artifact check a stage is, from the stages its output rules name. */
function checkProcess(check: unknown): ProcessId {
  const rules = typeof check === "object" && check !== null ? (check as { outputRules?: unknown }).outputRules : undefined;
  const names = Array.isArray(rules) ? rules.map((r) => (typeof r === "object" && r !== null ? (r as { stage?: unknown }).stage : undefined)) : [];
  if (names.includes("plan-director")) return "check.plan";
  if (names.includes("refactor-plan")) return "check.refactor-plan";
  if (names.includes("doc-writer")) return "check.docs";
  return "check.artifact";
}

/** The process a stage is, derived from its key, kind, skill and operation; undefined for a kind the native runner does not run. Pure. */
export function processOf(s: StageIdent): ProcessId | undefined {
  const byKey = s.defaultKey ? KEY_PROCESS[s.defaultKey] : undefined;
  if (byKey) return byKey;
  switch (s.kind) {
    case "regressionSweep": return "check.regression";
    // A stage that carries the detected test command, or is named like a test (how a file saved before process ids
    // found its Test step), is the test step; one named baseline, or with repair off, is the Refactoring baseline.
    case "shellCommand": {
      const detected = s.command === DETECTED_TEST || typeof s.detectedCommand === "string";
      if (!detected && !/test/i.test(s.name ?? "")) return "shell.command";
      return /baseline/i.test(s.name ?? "") || (detected && s.allowsRepair === false) ? "shell.test-baseline" : "shell.test";
    }
    // The Refactoring writer and Test Write run the same skill; only the step's name tells them apart. The target path
    // is not a signal: a Test Write step aimed at a `refactor/` folder is still a test step. A copy of a built-in loop
    // saved before process ids has its name, so this holds for it too. shortcut: a renamed old copy still mis-derives; a stored process wins.
    case "skill": return s.skillId === "skills/test-gap-writer" && /refactor/i.test(s.name ?? "") ? "refactor.test-write" : SKILL_PROCESS[s.skillId ?? ""] ?? "custom.skill";
    case "artifactCheck": return checkProcess(s.check);
    case "testMap": {
      const check = /check/i.test(s.name ?? "");
      return s.testOp === "structure" ? (check ? "test.structure-check" : "test.structure") : s.testOp === "map" ? (check ? "test.map-check" : "test.map") : s.testOp === "ledger" ? "test.ledger" : undefined;
    }
    case "testPrune": return "test.prune";
    case "codeGraph": return s.graphOp === "snapshot" ? "graph.snapshot" : s.graphOp === "verify" ? "graph.verify" : undefined;
    default: return undefined;
  }
}

/**
 * The step's process: the stored one when this build knows it, else the derived one. The one reader every rule uses.
 * An unknown stored id is ignored here, so no caller can receive an id the catalog lacks.
 */
export const procOf = (s: StageIdent): ProcessId | undefined => decodeProcessId(s.process) ?? processOf(s);

type WithStages = { config?: { stages?: readonly StageIdent[] } };
const stagesOf = (loop: WithStages): readonly StageIdent[] => loop.config?.stages ?? [];

/** True while a stage takes part in a run: turned on, or off only because no test command was detected (it comes back with one). */
export const isActiveStage = (s: StageIdent): boolean => s.enabled !== false || s.disabledByDetection === true;

/** "The loop contains process X": a step of that process that is on (or off only by detection). */
export function hasProcess(loop: WithStages, id: ProcessId): boolean {
  return stagesOf(loop).some((s) => isActiveStage(s) && procOf(s) === id);
}

/** "The loop contains an enabled step of process X" (a hand-disabled step does not count). */
export function hasEnabledProcess(loop: WithStages, id: ProcessId): boolean {
  return stagesOf(loop).some((s) => s.enabled !== false && procOf(s) === id);
}

/**
 * The stage with `process` set to what it is: a stored id this build knows is kept, anything else (missing, or a newer
 * build's id) is replaced by the derived one. Templates are copied through this, so a user recipe written by a newer
 * build never carries an unknown id into the loop.
 */
export function withProcess<T extends StageIdent>(s: T): T {
  const p = procOf(s);
  return p === s.process ? s : { ...s, process: p };
}

// ---- The catalog (phase 2) ----------------------------------------------------------------------------------------

export type ProcessGroup = "Checks" | "Tests" | "Code graph" | "Refactor" | "Plans" | "Docs" | "Custom";
export const PROCESS_GROUPS: readonly ProcessGroup[] = ["Checks", "Tests", "Code graph", "Refactor", "Plans", "Docs", "Custom"];

/** A thing an earlier step must have left: at least one step of a process in `from` runs earlier in the loop. */
export interface ProcessNeed { artifact: string; from: readonly ProcessId[]; hard: boolean }

export interface ProcessRequirements {
  /** Needs an isolated worktree (it writes code, and the worktree is its rollback). */
  worktree?: boolean;
  /** Needs a detected or typed test command in the project. */
  testCommand?: boolean;
  /** Writes code or tests (so the loop is not check-only). */
  writesCode?: boolean;
  /** Applies code: the loop never runs on a schedule. */
  manualOnly?: boolean;
  /** Runs once per run, not once per iteration. */
  runOnce?: boolean;
  /** At most one step of it in a loop. */
  unique?: boolean;
  /** A blocking step of one of these processes must come later in the loop. */
  mustBeFollowedBy?: readonly ProcessId[];
}

export interface ProcessDef {
  id: ProcessId;
  name: string;
  /** One plain sentence. */
  description: string;
  group: ProcessGroup;
  /** A fresh stage to insert: new id, mirrors the built-in stage (name, severity, repair, target, output, prompt link). */
  template(testCommand?: string | null): LoopStage;
  needs: readonly ProcessNeed[];
  /** The artifacts it leaves for later steps. */
  produces: readonly string[];
  requires: ProcessRequirements;
}

const TEST_STAGE: readonly ProcessId[] = ["shell.test"];
const NONE: readonly ProcessNeed[] = [];

type Facts = Pick<ProcessDef, "name" | "description" | "group"> & Partial<Pick<ProcessDef, "needs" | "produces" | "requires">>;

const FACTS: Readonly<Record<ProcessId, Facts>> = {
  "check.regression": { name: "Regression sweep", description: "Re-checks every known fault and repairs the ones that fail again.", group: "Checks", produces: ["Fault sweep result"] },
  "check.plan": { name: "Plan check", description: "Checks the master plan and its index against the plan rules (size, structure).", group: "Checks", needs: [{ artifact: "Plan index", from: ["plan.index"], hard: true }, { artifact: "Master plan", from: ["plan.director"], hard: true }] },
  "check.refactor-plan": { name: "Refactor plan check", description: "Checks the refactor plan: valid batches and the area roadmap.", group: "Checks", needs: [{ artifact: "Refactor plan", from: ["refactor.plan"], hard: true }] },
  "check.docs": { name: "Doc check", description: "Checks the written docs: size limits and that every cited file exists.", group: "Checks", needs: [{ artifact: "Doc index", from: ["docs.index"], hard: true }, { artifact: "Docs", from: ["docs.write"], hard: true }] },
  "check.artifact": { name: "File check", description: "Checks that chosen files exist and meet size and citation rules you set.", group: "Checks" },
  "test.structure": { name: "Test structure", description: "Finds the project's test folders and runner and writes TEST-STRUCTURE.md.", group: "Tests", produces: ["Test structure"] },
  "test.structure-check": { name: "Test structure check", description: "Re-detects the test layout and fails if there is still none.", group: "Tests", needs: [{ artifact: "Test structure", from: ["test.structure"], hard: true }] },
  "test.setup": { name: "Test setup", description: "Creates the smallest working test layout when the project has none.", group: "Tests", needs: [{ artifact: "Test structure", from: ["test.structure"], hard: true }], requires: { worktree: true, writesCode: true, manualOnly: true, mustBeFollowedBy: ["test.structure-check"] }, produces: ["Test layout"] },
  "test.map": { name: "Test map", description: "Maps source files to the tests that cover them and, with Test Write, writes the step plan (TEST-PLAN.md).", group: "Tests", needs: [{ artifact: "Test structure", from: ["test.structure"], hard: false }], produces: ["Test map", "Test plan"] },
  "test.map-check": { name: "Test map check", description: "Re-reads the code after a step and refreshes the map and the plan.", group: "Tests", needs: [{ artifact: "Test map", from: ["test.map"], hard: true }] },
  "test.write": { name: "Test write", description: "Writes real behaviour tests for one planned step per run, never touching the source.", group: "Tests", needs: [{ artifact: "Test map", from: ["test.map"], hard: true }], requires: { worktree: true, testCommand: true, writesCode: true, runOnce: true, mustBeFollowedBy: TEST_STAGE }, produces: ["New tests"] },
  "test.ledger": { name: "Test ledger", description: "Records which tests pass and fail after the test run, to spot new failures.", group: "Tests", needs: [{ artifact: "Test output", from: TEST_STAGE, hard: true }], requires: { testCommand: true }, produces: ["Test ledger"] },
  "test.prune": { name: "Test prune", description: "Reports tests that look redundant or empty. Report only, nothing is deleted.", group: "Tests", produces: ["Prune report"] },
  "shell.test": { name: "Run tests", description: "Runs the project's test command and fails the run when it fails.", group: "Tests", requires: { testCommand: true }, produces: ["Test output"] },
  "shell.test-baseline": { name: "Test baseline", description: "Runs the tests once before any change, so a red suite is not blamed on the step.", group: "Tests", requires: { testCommand: true, runOnce: true, unique: true }, produces: ["Test output"] },
  "graph.snapshot": { name: "Graph snapshot", description: "Generates the code graph and keeps a before-copy for later comparison.", group: "Code graph", requires: { runOnce: true }, produces: ["Graph snapshot"] },
  "graph.verify": { name: "Graph verify", description: "Regenerates the code graph and fails if dependencies changed in a way the plan did not expect.", group: "Code graph", needs: [{ artifact: "Graph snapshot", from: ["graph.snapshot"], hard: true }] },
  "refactor.plan": { name: "Refactor plan", description: "Surveys the code and writes a batched, behaviour-preserving refactor plan (REFACTOR.md).", group: "Refactor", needs: [{ artifact: "Code graph snapshot", from: ["graph.snapshot"], hard: false }, { artifact: "Test map", from: ["test.map"], hard: false }], requires: { runOnce: true, unique: true }, produces: ["Refactor plan"] },
  "refactor.test-write": { name: "Refactor test write", description: "Adds tests for the files of the next batch before it is applied.", group: "Refactor", needs: [{ artifact: "Refactor plan", from: ["refactor.plan"], hard: true }], requires: { worktree: true, testCommand: true, writesCode: true, runOnce: true, mustBeFollowedBy: TEST_STAGE }, produces: ["New tests"] },
  "refactor.apply": { name: "Refactor apply", description: "Applies the first todo batch of the plan without changing behaviour. One batch per run.", group: "Refactor", needs: [{ artifact: "Refactor plan", from: ["refactor.plan"], hard: true }], requires: { worktree: true, testCommand: true, writesCode: true, manualOnly: true, runOnce: true, mustBeFollowedBy: TEST_STAGE }, produces: ["Applied batch"] },
  "refactor.conform": { name: "Refactor conform", description: "A second look that fixes any project-rule violation the applied batch introduced.", group: "Refactor", needs: [{ artifact: "Applied batch", from: ["refactor.apply"], hard: true }], requires: { worktree: true, testCommand: true, writesCode: true, manualOnly: true, runOnce: true, mustBeFollowedBy: TEST_STAGE } },
  "plan.index": { name: "Plan index", description: "Indexes the plans folder (files, folders, functions) so planning is grounded in it.", group: "Plans", produces: ["Plan index"] },
  "plan.director": { name: "Plan director", description: "Consolidates collected plans into one hierarchical master plan with stable task ids.", group: "Plans", needs: [{ artifact: "Plan index", from: ["plan.index"], hard: false }], produces: ["Master plan"] },
  "docs.index": { name: "Doc index", description: "Maps code areas to documentation pages and the symbols each page must cover.", group: "Docs", produces: ["Doc index"] },
  "docs.write": { name: "Doc writer", description: "Writes or updates every page in the doc index, citing the code it describes.", group: "Docs", needs: [{ artifact: "Doc index", from: ["docs.index"], hard: true }], requires: { writesCode: true, worktree: true }, produces: ["Docs"] },
  "shell.command": { name: "Run command", description: "Runs a shell command you choose; a non-zero exit fails the step.", group: "Custom", requires: { writesCode: true } },
  "custom.skill": { name: "Run skill", description: "Runs a skill you choose against a target folder.", group: "Custom", requires: { writesCode: true, worktree: true } },
};

type Fresh = Partial<Omit<LoopStage, "id">>;
const BLANK: Omit<LoopStage, "id" | "name" | "kind"> = {
  taskId: null, command: null, order: 0, skillId: null, targetPath: null, outputPath: null, prompt: null, isDefault: false, enabled: true, defaultKey: null,
  severity: "blocking", timeoutSeconds: null, detectedCommand: null, check: null, testOp: null, graphOp: null, allowsRepair: true, runOnce: false,
  defaultRevision: null, promptRef: null, promptHash: null, disabledByDetection: null, raw: null,
};

/** The first built-in starter stage of this process: the template mirrors it. */
function builtInStage(id: ProcessId): LoopStage | null {
  for (const spec of DEFAULT_LOOP_SPECS) {
    for (const s of spec.config.stages) if (processOf(s) === id) return s as unknown as LoopStage;
  }
  return null;
}

function makeTemplate(id: ProcessId, name: string): (testCommand?: string | null) => LoopStage {
  return (testCommand) => {
    const mirror = builtInStage(id);
    const base: Fresh = mirror ? structuredClone(mirror) : custom(id);
    const stage = { ...BLANK, kind: "shellCommand" as const, ...base, name: mirror?.name ?? name, id: crypto.randomUUID(), order: 0, isDefault: false, defaultKey: null, detectedCommand: null, process: id, enabled: true, disabledByDetection: null } as LoopStage;
    if (stage.command === DETECTED_TEST) stage.command = testCommand ?? "";
    return stage;
  };
}

/** Stages with no built-in twin: the generic ones. */
function custom(id: ProcessId): Fresh {
  if (id === "custom.skill") return { kind: "skill", targetPath: "." };
  if (id === "shell.command") return { kind: "shellCommand", command: "" };
  return { kind: "artifactCheck", check: { requiredPaths: [] } };
}

export const PROCESS_CATALOG: readonly ProcessDef[] = PROCESS_IDS.map((id) => {
  const f = FACTS[id];
  return { id, name: f.name, description: f.description, group: f.group, template: makeTemplate(id, f.name), needs: f.needs ?? NONE, produces: f.produces ?? [], requires: f.requires ?? {} };
});

export const PROCESS_BY_ID: Readonly<Record<ProcessId, ProcessDef>> = Object.freeze(Object.fromEntries(PROCESS_CATALOG.map((p) => [p.id, p])) as Record<ProcessId, ProcessDef>);

/** Processes that write code or tests; a loop with none of them and no shell step only checks (see check-only.ts). */
export const WRITES_CODE: ReadonlySet<ProcessId> = new Set(PROCESS_CATALOG.filter((p) => p.requires.writesCode).map((p) => p.id));
