import { normalizeInputPath } from "./input-path.ts";
import { isRecord } from "../../../kit/src/decode.ts";
import { decodeProcessId, processOf, type ProcessId } from "./processes.ts";

// Loop's persisted contract, mirroring the frozen Swift LoopEngineProjectStore/LoopDefinition/LoopStage/
// LoopEngineConfig. This module is deliberately tolerant: loop.json is committed and older/newer builds must not
// destroy each other's fields. Every field added after the first schema decodes with a default, and an unknown
// stage kind is kept as "unsupported" rather than failing the whole file.

export const LOOP_SCHEMA_VERSION = 2;
export type LoopStageSeverity = "blocking" | "advisory";
export type LoopStageKind =
  | "regressionSweep" | "shellCommand" | "skill" | "artifactCheck" | "testMap" | "testPrune"
  | "incidentTriage" | "codeGraph" | "sdkSurfaceDiff" | "unsupported";

/** Stage kinds the native runner executes; testMap is runnable only for the operations listed below. */
const NATIVE_RUNNABLE_KINDS: ReadonlySet<LoopStageKind> = new Set(["shellCommand", "regressionSweep", "skill", "artifactCheck", "codeGraph", "testPrune"]);
const NATIVE_TEST_OPS: ReadonlySet<string> = new Set(["structure", "map", "ledger"]);

/** The one place that says whether the desktop's native runner can run a stage (run guard, Run stage, button). */
export function isNativeRunnable(stage: Pick<LoopStage, "kind" | "testOp">): boolean {
  return NATIVE_RUNNABLE_KINDS.has(stage.kind) || (stage.kind === "testMap" && stage.testOp !== null && NATIVE_TEST_OPS.has(stage.testOp));
}

export interface LoopStage {
  id: string;
  /** The registry task this stage is, when it is one (e.g. "loop.regression"). */
  taskId?: string | null;
  name: string;
  kind: LoopStageKind;
  command: string | null;
  order: number;
  skillId: string | null;
  targetPath: string | null;
  outputPath: string | null;
  prompt: string | null;
  isDefault: boolean;
  enabled: boolean;
  defaultKey: string | null;
  /**
   * The process this step is (processes.ts). Every rule reads it instead of a key or a name. Filled once from the
   * key/kind/skill/op when a file or template without it is read; absent only for a kind the native runner does not run.
   */
  process?: ProcessId;
  severity: LoopStageSeverity;
  timeoutSeconds: number | null;
  detectedCommand: string | null;
  check: Record<string, unknown> | null;
  testOp: "structure" | "map" | "ledger" | null;
  graphOp: "snapshot" | "verify" | null;
  allowsRepair: boolean;
  /** Skip this stage in later iterations of the same run once it has passed in that run. Default false. */
  runOnce: boolean;
  defaultRevision: number | null;
  /** The registry task this default stage follows while it is unedited (Task 14d). Absent on older files. */
  promptRef?: string | null;
  /** SHA-256 of the prompt text this stage was saved with; a stage whose prompt no longer matches was edited. */
  promptHash?: string | null;
  disabledByDetection: boolean | null;
  /**
   * Run an AI review of this step's changes after it passes. Absent = the skill-based default (review.ts decides);
   * an explicit boolean always wins. Absent on files written before step reviews existed.
   */
  reviewAfter?: boolean | null;
  /** Lessons the user accepted for this step; added to its message without touching `prompt`/`promptHash`. */
  promptAddendum?: string | null;
  /** Original object for an unknown kind, so saving does not destroy a newer build's fields. */
  raw: Record<string, unknown> | null;
}

export interface LoopEngineConfig {
  stages: LoopStage[];
  maxIterations: number;
  consecutiveFailureStop: number;
  wallClockBudgetSeconds: number | null;
  pauseTimeoutSeconds: number;
  maxRepairsPerStage: number;
  repairModel: string | null;
  protectedPathPolicy: "revert" | "stop" | "warn" | "off";
  writeSummaryNote: boolean;
  extraProtectedGlobs: string[];
  useWorktreesForConcurrentRuns: boolean;
  alwaysUseWorktree: boolean;
  openMergeRequest: boolean;
  /**
   * Post each step and a run summary on a GitHub/GitLab issue (loop/native/issue-trail.ts). A run started from an issue
   * uses that issue; any other run opens one in the run's repository. Off by default: it writes to the hosted repo.
   */
  issueTrail?: boolean;
  /** Seconds to hold between one stage finishing and the next starting, so files, git and the core settle. 0 = none. */
  stageDelaySeconds: number;
  refactorBatchesPerRun: number | null;
  /** A per-run USD ceiling; null = no ceiling. Factory loops set 10. */
  maxCostUsd: number | null;
  /** "auto" (default) lets AI step reviews gate the run; "human" pauses for a person. Absent = "auto". */
  reviewMode?: "auto" | "human";
  /** Suggest improvements after this many finished runs. Absent = 5; read it through reviewEveryRunsOf. */
  reviewEveryRuns?: number;
  /** "all" (default) repeats the loop's steps as passes in one run; "one" does the single item the person names at ▶ Run. Absent = "all". */
  workMode?: "all" | "one";
  /** Most passes one "all" run makes. Absent = 3; read it through maxPassesOf. */
  maxPassesPerRun?: number;
  /**
   * An installed environment (a venv, node_modules) kept between Factory runs: built once by `setup`, keyed by the
   * `keyFiles`, copied into each run's worktree. The host validates it (desktop/src-tauri/src/loop_env_cache.rs); this
   * only carries it through load and save so a settings save does not drop it.
   */
  envCache?: { keyFiles: string[]; setup: string; paths: string[] };
}

/** Passes per "all" run: default 3, whole number, clamped to 1..10. */
export function maxPassesOf(config: Pick<LoopEngineConfig, "maxPassesPerRun">): number {
  const n = config.maxPassesPerRun;
  if (typeof n !== "number" || !Number.isFinite(n)) return 3;
  return Math.min(10, Math.max(1, Math.floor(n)));
}

/** Most steps one step-driver run (Refactoring batches, Test steps) may take. */
export const MAX_STEPS_PER_RUN = 50;

/** Steps per run for the Test loop (kept in maxPassesPerRun): default 3, whole number, clamped to 1..50. */
export function stepLimitOf(config: Pick<LoopEngineConfig, "maxPassesPerRun">): number {
  const n = config.maxPassesPerRun;
  if (typeof n !== "number" || !Number.isFinite(n)) return 3;
  return Math.min(MAX_STEPS_PER_RUN, Math.max(1, Math.floor(n)));
}

/** The improvement-review cadence in runs: default 5, whole number, clamped to 1..50. */
export function reviewEveryRunsOf(config: Pick<LoopEngineConfig, "reviewEveryRuns">): number {
  const n = config.reviewEveryRuns;
  if (typeof n !== "number" || !Number.isFinite(n)) return 5;
  return Math.min(50, Math.max(1, Math.floor(n)));
}

/** Rounds a loop may run: at least one, at most three (more rounds mostly re-spent tokens on the same failure). */
export const MIN_ITERATIONS = 1;
export const MAX_ITERATIONS = 3;

/** Any stored or typed round count as a whole number in MIN_ITERATIONS..MAX_ITERATIONS; non-numbers read as the maximum. */
export function clampIterations(n: unknown): number {
  if (typeof n !== "number" || !Number.isFinite(n)) return MAX_ITERATIONS;
  return Math.min(MAX_ITERATIONS, Math.max(MIN_ITERATIONS, Math.floor(n)));
}

export interface LoopDefinition {
  id: string;
  name: string;
  isPrimary: boolean;
  goal: string | null;
  acceptanceCriteria: string | null;
  scopeGlobs: string[];
  /** The folder of the repository this loop works on; "" = the whole repository (see input-path.ts). */
  inputPath: string;
  defaultKey: string | null;
  runsOnSchedule: boolean;
  config: LoopEngineConfig;
}

export interface LoopProjectStore {
  schemaVersion: number;
  loops: LoopDefinition[];
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);
/** Whole seconds, 0..60; missing or non-numeric falls back to the 2 s default. */
const stageDelay = (v: unknown): number => { const n = num(v); return n === null ? 2 : Math.min(60, Math.max(0, Math.round(n))); };
const strArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
/** A stored input path that normalizes; anything else (missing, invalid) is the whole repository. */
const inputPathOf = (v: unknown): string => { const r = typeof v === "string" ? normalizeInputPath(v) : null; return r && "path" in r ? r.path : ""; };

export const LOOP_STAGE_KINDS: readonly LoopStageKind[] = ["regressionSweep", "shellCommand", "skill", "artifactCheck", "testMap", "testPrune", "incidentTriage", "codeGraph", "sdkSurfaceDiff", "unsupported"];
const KINDS = new Set<LoopStageKind>(LOOP_STAGE_KINDS);

export function decodeStage(v: unknown): LoopStage | null {
  if (!isRecord(v) || typeof v.name !== "string") return null;
  const kind = (typeof v.kind === "string" && KINDS.has(v.kind as LoopStageKind) ? v.kind : "unsupported") as LoopStageKind;
  const severity = v.severity === "advisory" ? "advisory" : "blocking";
  const stage: LoopStage = {
    id: str(v.id) ?? crypto.randomUUID(),
    taskId: str(v.taskId),
    name: v.name,
    kind,
    command: str(v.command),
    order: num(v.order) ?? 0,
    skillId: str(v.skillId),
    targetPath: str(v.targetPath),
    outputPath: str(v.outputPath),
    prompt: str(v.prompt),
    isDefault: bool(v.isDefault, false),
    enabled: bool(v.enabled, true),
    defaultKey: str(v.defaultKey),
    severity,
    timeoutSeconds: num(v.timeoutSeconds),
    detectedCommand: str(v.detectedCommand),
    check: isRecord(v.check) ? v.check : null,
    testOp: v.testOp === "structure" || v.testOp === "map" || v.testOp === "ledger" ? v.testOp : null,
    graphOp: v.graphOp === "snapshot" || v.graphOp === "verify" ? v.graphOp : null,
    allowsRepair: bool(v.allowsRepair, true),
    runOnce: bool(v.runOnce, false),
    defaultRevision: num(v.defaultRevision),
    promptRef: str(v.promptRef),
    promptHash: str(v.promptHash),
    disabledByDetection: typeof v.disabledByDetection === "boolean" ? v.disabledByDetection : null,
    ...(typeof v.reviewAfter === "boolean" ? { reviewAfter: v.reviewAfter } : {}),
    ...(typeof v.promptAddendum === "string" && v.promptAddendum.trim() !== "" ? { promptAddendum: v.promptAddendum } : {}),
    raw: kind === "unsupported" ? v : null,
  };
  // An unknown (newer build's) or missing id is derived from the stage once; it is stored when the loop is saved.
  const process = decodeProcessId(v.process) ?? processOf(stage);
  return process ? { ...stage, process } : stage;
}

export function decodeConfig(v: unknown): LoopEngineConfig {
  const o = isRecord(v) ? v : {};
  const stages = Array.isArray(o.stages) ? o.stages.map(decodeStage).filter((s): s is LoopStage => s !== null) : [];
  const rawPolicy = o.protectedPathPolicy;
  const policy: LoopEngineConfig["protectedPathPolicy"] = rawPolicy === "stop" || rawPolicy === "warn" || rawPolicy === "off" ? rawPolicy
    : rawPolicy === "commit" ? "stop" : rawPolicy === "ignore" ? "off" : "revert";
  return {
    stages,
    maxIterations: clampIterations(num(o.maxIterations) ?? MAX_ITERATIONS),
    consecutiveFailureStop: num(o.consecutiveFailureStop) ?? 2,
    wallClockBudgetSeconds: num(o.wallClockBudgetSeconds),
    pauseTimeoutSeconds: num(o.pauseTimeoutSeconds) ?? 1800,
    maxRepairsPerStage: num(o.maxRepairsPerStage) ?? 3,
    repairModel: str(o.repairModel),
    protectedPathPolicy: policy,
    writeSummaryNote: bool(o.writeSummaryNote, false),
    extraProtectedGlobs: strArray(o.extraProtectedGlobs),
    useWorktreesForConcurrentRuns: bool(o.useWorktreesForConcurrentRuns, false),
    // Every loop runs on its own branch by default. A file saved before that default (no `isolationDefault` mark) is moved
    // to on once; saving records the mark, so a later opt-out sticks.
    alwaysUseWorktree: o.isolationDefault === true ? bool(o.alwaysUseWorktree, true) : true,
    openMergeRequest: bool(o.openMergeRequest, true),
    issueTrail: bool(o.issueTrail, false),
    stageDelaySeconds: stageDelay(o.stageDelaySeconds),
    refactorBatchesPerRun: num(o.refactorBatchesPerRun),
    maxCostUsd: num(o.maxCostUsd),
    ...(o.reviewMode === "human" ? { reviewMode: "human" as const } : {}),
    ...(typeof o.reviewEveryRuns === "number" && Number.isFinite(o.reviewEveryRuns) ? { reviewEveryRuns: o.reviewEveryRuns } : {}),
    ...(o.workMode === "one" ? { workMode: "one" as const } : {}),
    ...(typeof o.maxPassesPerRun === "number" && Number.isFinite(o.maxPassesPerRun) ? { maxPassesPerRun: o.maxPassesPerRun } : {}),
    ...(isRecord(o.envCache) ? { envCache: { keyFiles: strArray(o.envCache.keyFiles), setup: str(o.envCache.setup) ?? "", paths: strArray(o.envCache.paths) } } : {}),
  };
}

export function decodeDefinition(v: unknown, version: number): LoopDefinition | null {
  if (!isRecord(v) || typeof v.name !== "string") return null;
  const runs = typeof v.runsOnSchedule === "boolean" ? v.runsOnSchedule : version < 2;
  return {
    id: str(v.id) ?? crypto.randomUUID(),
    name: v.name,
    isPrimary: bool(v.isPrimary, false),
    goal: str(v.goal),
    acceptanceCriteria: str(v.acceptanceCriteria),
    scopeGlobs: strArray(v.scopeGlobs),
    inputPath: inputPathOf(v.inputPath),
    defaultKey: str(v.defaultKey),
    runsOnSchedule: runs,
    config: decodeConfig(v.config),
  };
}

/** Current `{schemaVersion,loops}` schema, or the legacy bare config wrapped as the Primary "Main Loop". */
export function decodeProjectStore(v: unknown): LoopProjectStore | null {
  if (!isRecord(v)) return null;
  const version = num(v.schemaVersion) ?? 1;
  if (Array.isArray(v.loops)) {
    const loops = v.loops.map((l) => decodeDefinition(l, version)).filter((l): l is LoopDefinition => l !== null);
    return { schemaVersion: Math.max(version, 0), loops };
  }
  if (Array.isArray(v.stages)) {
    return { schemaVersion: LOOP_SCHEMA_VERSION, loops: [{ id: crypto.randomUUID(), name: "Main Loop", isPrimary: true, goal: null, acceptanceCriteria: null, scopeGlobs: [], inputPath: "", defaultKey: null, runsOnSchedule: true, config: decodeConfig(v) }] };
  }
  return null;
}

/** Current-schema JSON for `system/loop.json`; unknown stage fields are written back verbatim. */
export function encodeProjectStore(store: LoopProjectStore): string {
  return JSON.stringify({
    schemaVersion: LOOP_SCHEMA_VERSION,
    loops: store.loops.map((l) => ({
      id: l.id, name: l.name, isPrimary: l.isPrimary,
      ...(l.goal !== null ? { goal: l.goal } : {}),
      ...(l.acceptanceCriteria !== null ? { acceptanceCriteria: l.acceptanceCriteria } : {}),
      scopeGlobs: l.scopeGlobs, ...(l.inputPath ? { inputPath: l.inputPath } : {}), defaultKey: l.defaultKey, runsOnSchedule: l.runsOnSchedule,
      config: encodeConfig(l.config),
    })),
  }, null, 2) + "\n";
}

function encodeStage(s: LoopStage): Record<string, unknown> {
  if (s.kind === "unsupported" && s.raw) return s.raw;
  return {
    id: s.id, ...(s.taskId ? { taskId: s.taskId } : {}), name: s.name, kind: s.kind,
    ...(s.command !== null ? { command: s.command } : {}),
    order: s.order,
    ...(s.skillId !== null ? { skillId: s.skillId } : {}),
    ...(s.targetPath !== null ? { targetPath: s.targetPath } : {}),
    ...(s.outputPath !== null ? { outputPath: s.outputPath } : {}),
    ...(s.prompt !== null ? { prompt: s.prompt } : {}),
    isDefault: s.isDefault, enabled: s.enabled,
    ...(s.defaultKey !== null ? { defaultKey: s.defaultKey } : {}),
    ...(s.process ? { process: s.process } : {}),
    severity: s.severity,
    ...(s.timeoutSeconds !== null ? { timeoutSeconds: s.timeoutSeconds } : {}),
    ...(s.detectedCommand !== null ? { detectedCommand: s.detectedCommand } : {}),
    ...(s.check !== null ? { check: s.check } : {}),
    ...(s.testOp !== null ? { testOp: s.testOp } : {}),
    ...(s.graphOp !== null ? { graphOp: s.graphOp } : {}),
    allowsRepair: s.allowsRepair,
    ...(s.runOnce ? { runOnce: true } : {}),
    ...(s.defaultRevision !== null ? { defaultRevision: s.defaultRevision } : {}),
    ...(s.promptRef ? { promptRef: s.promptRef } : {}),
    ...(s.promptHash ? { promptHash: s.promptHash } : {}),
    ...(s.disabledByDetection !== null ? { disabledByDetection: s.disabledByDetection } : {}),
    ...(typeof s.reviewAfter === "boolean" ? { reviewAfter: s.reviewAfter } : {}),
    ...(typeof s.promptAddendum === "string" && s.promptAddendum.trim() !== "" ? { promptAddendum: s.promptAddendum } : {}),
  };
}

function encodeConfig(c: LoopEngineConfig): Record<string, unknown> {
  return {
    stages: c.stages.map(encodeStage),
    maxIterations: c.maxIterations,
    consecutiveFailureStop: c.consecutiveFailureStop,
    ...(c.wallClockBudgetSeconds !== null ? { wallClockBudgetSeconds: c.wallClockBudgetSeconds } : {}),
    maxRepairsPerStage: c.maxRepairsPerStage,
    pauseTimeoutSeconds: c.pauseTimeoutSeconds,
    protectedPathPolicy: c.protectedPathPolicy,
    extraProtectedGlobs: c.extraProtectedGlobs,
    writeSummaryNote: c.writeSummaryNote,
    useWorktreesForConcurrentRuns: c.useWorktreesForConcurrentRuns,
    alwaysUseWorktree: c.alwaysUseWorktree,
    isolationDefault: true,
    openMergeRequest: c.openMergeRequest,
    ...(c.issueTrail ? { issueTrail: true } : {}),
    ...(c.stageDelaySeconds !== 2 ? { stageDelaySeconds: c.stageDelaySeconds } : {}),
    ...(c.repairModel !== null ? { repairModel: c.repairModel } : {}),
    ...(c.refactorBatchesPerRun !== null ? { refactorBatchesPerRun: c.refactorBatchesPerRun } : {}),
    ...(c.maxCostUsd !== null ? { maxCostUsd: c.maxCostUsd } : {}),
    ...(c.reviewMode === "human" ? { reviewMode: "human" } : {}),
    ...(typeof c.reviewEveryRuns === "number" ? { reviewEveryRuns: c.reviewEveryRuns } : {}),
    ...(c.workMode === "one" ? { workMode: "one" } : {}),
    ...(typeof c.maxPassesPerRun === "number" ? { maxPassesPerRun: c.maxPassesPerRun } : {}),
    ...(c.envCache ? { envCache: c.envCache } : {}),
  };
}
