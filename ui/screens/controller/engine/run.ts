// The step runner: asks the planner for a plan, has fixed code check it, then runs its steps in order with no person
// in the loop, saving the record after every step. Every run ends in a record: runController never throws, because
// the record is the only evidence of what changed.
import { hostErrorMessage } from "../../../kit/src/host-error.ts";
import { checkPlan, type CheckWorld, type PlanProblem } from "./check.ts";
import { sameValue, type DataKey, type KeyEnv } from "./data-keys.ts";
import type { ControllerPlan, ControllerStep, RunTarget } from "./plan.ts";
import {
  changeValueFits,
  MAX_LOG_LINES,
  newRecord,
  type ControllerLimits,
  type ControllerRecord,
  type ControllerStatus,
  type StepRecord,
} from "./record.ts";

export interface StepOutcome {
  ok: boolean;
  note: string;
  runId?: string | null;
  costUsd?: number | null;
}

export interface PlanReply {
  plan: ControllerPlan | null;
  costUsd: number;
  error?: string;
}

/** What a step starter is told: the step's title, and how to show its progress on the step (its note, its run id). */
export interface StepContext {
  title: string;
  /** The run's cost left when the step starts: the most the step may spend. */
  budgetUsd: number;
  progress(patch: Partial<Pick<StepRecord, "note" | "runId">>): void;
}

export interface ControllerDeps {
  now(): Date;
  keys: readonly DataKey[];
  keyEnv: KeyEnv;
  world(): Promise<CheckWorld>;
  plan(
    goal: string,
    world: CheckWorld,
    problems: readonly PlanProblem[],
    remainingUsd: number,
    signal: AbortSignal,
  ): Promise<PlanReply>;
  /** Starts the target and resolves when the run it started has ended. */
  startTarget(target: RunTarget, signal: AbortSignal, step: StepContext): Promise<StepOutcome>;
  save(record: ControllerRecord): Promise<void>;
  onChange(record: ControllerRecord): void;
}

export interface ControllerInput {
  id: string;
  goal: string;
  projectRoot: string;
  limits: ControllerLimits;
  signal: AbortSignal;
}

/** The planner is asked once, then once more with the problems of the first plan. */
const PLAN_ATTEMPTS = 2;

type DataStep = Extract<ControllerStep, { type: "data" }>;

/** The run's state: what it was given, the injected dependencies, and the record it writes. */
interface RunContext {
  readonly input: ControllerInput;
  readonly deps: ControllerDeps;
  readonly record: ControllerRecord;
}

/** How a run ends: its status and the one sentence the record shows. */
interface Ending {
  status: ControllerStatus;
  summary: string;
}

/** The text of a thrown error; never empty, so a step always has a note. */
function errorText(error: unknown): string {
  return hostErrorMessage(error) || "Unknown error.";
}

/** A cost the record can add: a missing or non-finite cost counts as 0. */
function costOf(cost: number | null | undefined): number {
  return typeof cost === "number" && Number.isFinite(cost) ? cost : 0;
}

/** The copy handed to the caller, so it cannot change the runner's record. */
function snapshot(ctx: RunContext): ControllerRecord {
  return structuredClone(ctx.record);
}

function addLog(record: ControllerRecord, line: string): void {
  record.log.push(line);
  const excess = record.log.length - MAX_LOG_LINES;
  if (excess > 0) record.log.splice(0, excess);
}

function touch(ctx: RunContext): void {
  ctx.deps.onChange(snapshot(ctx));
}

/** Adds a log line and reports the change to the caller. */
function report(ctx: RunContext, line: string): void {
  addLog(ctx.record, line);
  touch(ctx);
}

function textOr(text: string | undefined, fallback: string): string {
  return text !== undefined && text.trim() !== "" ? text : fallback;
}

function failure(note: string): StepOutcome {
  return { ok: false, note };
}

function abortEnding(signal: AbortSignal): Ending | null {
  if (!signal.aborted) return null;
  if (signal.reason === "limit") return { status: "limit", summary: "The time limit was reached." };
  return { status: "stopped", summary: "The run was stopped." };
}

/** The reason the run must end before its next step, or null to carry on. */
function stopEnding(ctx: RunContext): Ending | null {
  const abort = abortEnding(ctx.input.signal);
  if (abort !== null) return abort;
  if (ctx.record.costUsd >= ctx.input.limits.usd) {
    return { status: "limit", summary: "The cost limit was reached." };
  }
  return null;
}

function setStep(ctx: RunContext, index: number, patch: Partial<StepRecord>): void {
  ctx.record.steps[index] = { ...ctx.record.steps[index]!, ...patch };
  touch(ctx);
}

/** Saves a record that does not end the run. A failed save ends the run as failed, before the next step. */
async function saveRecord(ctx: RunContext): Promise<boolean> {
  try {
    await ctx.deps.save(snapshot(ctx));
    return true;
  } catch (error: unknown) {
    addLog(ctx.record, `The record could not be saved: ${errorText(error)}`);
    await endRun(ctx, { status: "failed", summary: "The record could not be saved." });
    return false;
  }
}

/** Ends the run: steps that never started are notRun, and the final record is saved once. A failed final save is
 * swallowed; the record the caller gets still carries the final status. */
async function endRun(ctx: RunContext, ending: Ending): Promise<void> {
  const { record } = ctx;
  record.steps = record.steps.map((step): StepRecord => {
    if (step.status === "pending") return { ...step, status: "notRun" };
    if (step.status === "running") return { ...step, status: "failed" };
    return step;
  });
  record.status = ending.status;
  record.summary = ending.summary;
  record.endedAt = ctx.deps.now().toISOString();
  addLog(record, ending.summary);
  // A view driven by onChange must see the final status and endedAt, not only what the save receives.
  touch(ctx);
  try {
    await ctx.deps.save(snapshot(ctx));
  } catch (error: unknown) {
    // The run has already ended; the caller reads the status from the returned record, not from this save.
    addLog(record, `The record could not be saved: ${errorText(error)}`);
    touch(ctx);
  }
}

/** Asks the planner once. Its cost is added to the record; the world it was shown is returned for the check. */
async function askPlanner(
  ctx: RunContext,
  problems: readonly PlanProblem[],
): Promise<{ reply: PlanReply; world: CheckWorld }> {
  const world = await ctx.deps.world();
  const remainingUsd = ctx.input.limits.usd - ctx.record.costUsd;
  const reply = await ctx.deps.plan(ctx.input.goal, world, problems, remainingUsd, ctx.input.signal);
  ctx.record.costUsd += costOf(reply.costUsd);
  return { reply, world };
}

/** Makes the plan the run's plan, with one pending record per step, and saves it. False when the save failed. */
async function acceptPlan(ctx: RunContext, plan: ControllerPlan): Promise<boolean> {
  const { record } = ctx;
  record.plan = plan;
  record.problems = [];
  record.status = "running";
  record.steps = plan.steps.map(
    (): StepRecord => ({ status: "pending", note: "", runId: null, costUsd: null }),
  );
  report(ctx, `Plan accepted: ${plan.steps.length} steps.`);
  return saveRecord(ctx);
}

function problemLine(problem: PlanProblem): string {
  return problem.step === 0 ? problem.reason : `Step ${problem.step}: ${problem.reason}`;
}

/** The summary of a refused run: the first problem, or, when every problem is a loop's approval, the loop to approve. */
function refusalSummary(problems: readonly PlanProblem[], world: CheckWorld | null): string {
  const first = problems[0];
  if (first === undefined) return "The plan was refused.";
  if (problems.every((p) => p.approval === true)) {
    const name = world?.loops.find((l) => l.id === first.loopId)?.name ?? first.loopId ?? "the loop";
    return `Approve the loop "${name}" on the Loop page, then run again.`;
  }
  return problemLine(first);
}

/**
 * Asks for a plan and checks it. Returns the plan to run with the world it was checked against, or null once the run
 * has ended.
 */
async function planChecked(ctx: RunContext): Promise<{ plan: ControllerPlan; world: CheckWorld } | null> {
  let problems: PlanProblem[] = [];
  let shownWorld: CheckWorld | null = null;
  for (let attempt = 1; attempt <= PLAN_ATTEMPTS; attempt += 1) {
    // Each attempt's problems replace the last ones: a problem list from an earlier attempt must not outlive it.
    ctx.record.problems = [];
    report(ctx, attempt === 1 ? "Asking the planner for a plan." : "Asking the planner once more.");
    const { reply, world } = await askPlanner(ctx, problems);
    shownWorld = world;
    const abort = abortEnding(ctx.input.signal);
    if (abort !== null) {
      await endRun(ctx, abort);
      return null;
    }
    ctx.record.plan = reply.plan;
    if (reply.plan === null) {
      // A planning call that found no budget left ends as a limit, not as a refusal.
      await endRun(ctx, stopEnding(ctx) ?? { status: "refused", summary: textOr(reply.error, "The plan was refused.") });
      return null;
    }
    if (reply.plan.steps.length === 0) {
      await endRun(ctx, { status: "nothing", summary: textOr(reply.plan.summary, "No step fits this goal.") });
      return null;
    }
    problems = checkPlan(reply.plan, world, ctx.deps.keys);
    ctx.record.problems = problems;
    if (problems.length === 0) return { plan: reply.plan, world };
    if (attempt < PLAN_ATTEMPTS) {
      report(ctx, `The plan has ${problems.length} problem(s); the planner gets one more try.`);
    }
  }
  report(ctx, `Plan refused. ${problems.map(problemLine).join(" ")}`);
  await endRun(ctx, { status: "refused", summary: refusalSummary(problems, shownWorld) });
  return null;
}

/** Puts back what was stored before a write: the old value, or nothing stored when there was none. */
async function putBack(key: DataKey, env: KeyEnv, before: unknown, value: unknown): Promise<void> {
  if (before !== null) {
    await key.write(env, before);
    return;
  }
  if (key.remove !== undefined) await key.remove(env, value);
}

/** putBack, returning the error text instead of throwing. */
async function tryPutBack(key: DataKey, env: KeyEnv, before: unknown, value: unknown): Promise<string | null> {
  try {
    await putBack(key, env, before, value);
    return null;
  } catch (error: unknown) {
    return errorText(error);
  }
}

interface ReadBack {
  value: unknown;
  error: string | null;
}

async function readBackValue(key: DataKey, env: KeyEnv, value: unknown): Promise<ReadBack> {
  try {
    return { value: await key.read(env, value), error: null };
  } catch (error: unknown) {
    return { value: undefined, error: errorText(error) };
  }
}

/** A write threw: if the stored value now differs from `before`, put `before` back. */
async function restoreAfterFailedWrite(
  key: DataKey,
  env: KeyEnv,
  before: unknown,
  value: unknown,
): Promise<string | null> {
  const now = await readBackValue(key, env, value);
  if (now.error === null && sameValue(now.value, before)) return null;
  return tryPutBack(key, env, before, value);
}

/** After a put-back was tried, the failed step's note. A value still stored that differs from `before` is recorded as
 * a change, so the Changes list shows it and Revert can put it back: nothing is left changed without a trace. */
async function finishFailedWrite(
  ctx: RunContext,
  number: number,
  key: DataKey,
  step: DataStep,
  value: unknown,
  before: unknown,
  note: string,
  restoreError: string | null,
): Promise<string> {
  let result = note;
  if (restoreError !== null) {
    report(ctx, `Could not put the old value of ${key.id} back: ${restoreError}`);
    result = `${result} The old value could not be put back: ${restoreError}`;
  }
  const left = await readBackValue(key, ctx.deps.keyEnv, value);
  if (left.error !== null || !sameValue(left.value, before)) {
    // NOTE: when the stored value cannot be read, the value the write tried to store is the best record of it.
    const after = left.error === null ? left.value : value;
    ctx.record.changes.push({ step: number, key: step.key, before, after, at: ctx.deps.now().toISOString() });
    touch(ctx);
    result = `${result} The change could not be put back, so it is listed to be reverted.`;
  }
  return result;
}

/**
 * Writes a data key, reads it back, and records the change. A value that does not read back is put back.
 * The key's canonical form of the value (its `normal`, against the world the plan was checked against) is what is
 * read, written and compared; the plan keeps the value as the planner wrote it.
 */
async function writeData(ctx: RunContext, number: number, step: DataStep, world: CheckWorld): Promise<StepOutcome> {
  const { keyEnv } = ctx.deps;
  const key = ctx.deps.keys.find((k) => k.id === step.key);
  if (key === undefined) return failure(`Unknown key "${step.key}".`);
  const value = key.normal !== undefined ? key.normal(step.value, world) : step.value;
  const before = await key.read(keyEnv, value);
  // A change the run record cannot hold could never be reverted, so it is not made.
  if (!changeValueFits(before) || !changeValueFits(value)) return failure(`${key.id} is too large to record for Revert, so it was not changed.`);
  // Write-ahead: the change is saved before the write, so a crash mid-write still leaves it listed for Revert (which
  // only puts a value back while it still equals the recorded `after`). A write that ends unchanged removes it again.
  const intent = { step: number, key: step.key, before, after: value, at: ctx.deps.now().toISOString() };
  ctx.record.changes.push(intent);
  const dropIntent = () => {
    const at = ctx.record.changes.indexOf(intent);
    if (at >= 0) ctx.record.changes.splice(at, 1);
  };
  try {
    await ctx.deps.save(snapshot(ctx));
  } catch {
    dropIntent();
    return failure(`The run record could not be saved, so ${key.id} was not changed.`);
  }
  try {
    await key.write(keyEnv, value);
  } catch (error: unknown) {
    dropIntent();
    const restoreError = await restoreAfterFailedWrite(key, keyEnv, before, value);
    const note = await finishFailedWrite(ctx, number, key, step, value, before, errorText(error), restoreError);
    return failure(note);
  }
  const readBack = await readBackValue(key, keyEnv, value);
  if (readBack.error === null && sameValue(readBack.value, value)) {
    intent.after = readBack.value;
    touch(ctx);
    return { ok: true, note: "" };
  }
  dropIntent();
  const restoreError = await tryPutBack(key, keyEnv, before, value);
  const reason = readBack.error === null
    ? `${key.id} did not read back as written; the old value was put back.`
    : `Reading ${key.id} back failed: ${readBack.error}`;
  return failure(await finishFailedWrite(ctx, number, key, step, value, before, reason, restoreError));
}

async function performStep(
  ctx: RunContext,
  index: number,
  step: ControllerStep,
  world: CheckWorld,
): Promise<StepOutcome> {
  const number = index + 1;
  if (step.type === "run") {
    const progress = (patch: Partial<Pick<StepRecord, "note" | "runId">>): void => setStep(ctx, index, patch);
    const budgetUsd = ctx.input.limits.usd - ctx.record.costUsd;
    return ctx.deps.startTarget(step.target, ctx.input.signal, { title: step.title, budgetUsd, progress });
  }
  return writeData(ctx, number, step, world);
}

/** Runs one step and records its outcome. Its note is the error text when it throws. */
async function runStep(ctx: RunContext, index: number, step: ControllerStep, world: CheckWorld): Promise<StepOutcome> {
  const number = index + 1;
  setStep(ctx, index, { status: "running" });
  report(ctx, `Step ${number} started: ${step.title}`);
  const outcome = await performStep(ctx, index, step, world).catch(
    (error: unknown): StepOutcome => failure(errorText(error)),
  );
  ctx.record.costUsd += costOf(outcome.costUsd);
  setStep(ctx, index, {
    status: outcome.ok ? "done" : "failed",
    note: outcome.note,
    runId: outcome.runId ?? null,
    costUsd: outcome.costUsd ?? null,
  });
  report(ctx, outcome.ok ? `Step ${number} done.` : `Step ${number} failed: ${outcome.note}`);
  return outcome;
}

function failedSummary(number: number, note: string): string {
  return note === "" ? `Step ${number} failed.` : `Step ${number} failed: ${note}`;
}

/** Runs the accepted plan's steps in order. Ends the run at the first failed step, a stop, or a limit. */
async function runSteps(ctx: RunContext, plan: ControllerPlan, world: CheckWorld): Promise<void> {
  const last = plan.steps.length - 1;
  for (const [index, step] of plan.steps.entries()) {
    const ending = stopEnding(ctx);
    if (ending !== null) {
      await endRun(ctx, ending);
      return;
    }
    const outcome = await runStep(ctx, index, step, world);
    if (!outcome.ok) {
      // A step that failed because the run was stopped or limited ends the run by that rule, not as a failure.
      const ended = abortEnding(ctx.input.signal) ?? { status: "failed", summary: failedSummary(index + 1, outcome.note) };
      await endRun(ctx, ended);
      return;
    }
    if (index < last && !(await saveRecord(ctx))) return;
  }
  await endRun(ctx, { status: "passed", summary: `All ${plan.steps.length} steps finished.` });
}

/** Runs one goal from planning to its end. Every outcome is a record: a refused, stopped, limited, failed or passed run
 * alike, and an unexpected error ends the run as failed with its message.
 *
 * Preconditions: `input.limits` are already clamped (clampLimits); `deps.keys` is the table the plan is checked against.
 * Postconditions: never throws. The returned record has an endedAt and a final status, and no step is left pending or
 * running. Each step is run only after the plan passed checkPlan and the run was not stopped or over a limit.
 */
export async function runController(input: ControllerInput, deps: ControllerDeps): Promise<ControllerRecord> {
  const record = newRecord(
    { id: input.id, goal: input.goal, projectRoot: input.projectRoot, limits: input.limits },
    deps.now(),
  );
  const ctx: RunContext = { input, deps, record };
  try {
    // Saved before planning, so a run the app is closed during is on disk as far as it got.
    if (await saveRecord(ctx)) {
      const checked = await planChecked(ctx);
      if (checked !== null && (await acceptPlan(ctx, checked.plan))) await runSteps(ctx, checked.plan, checked.world);
    }
  } catch (error: unknown) {
    // A call that rejects because the run was stopped or limited ends by that rule, not as a failure.
    await endRun(ctx, abortEnding(input.signal) ?? { status: "failed", summary: errorText(error) });
  }
  return record;
}
