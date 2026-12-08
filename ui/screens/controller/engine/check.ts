// The whole-plan check: fixed code that decides, before anything runs and with no person in the loop, whether every
// step of a model's plan is allowed. It is a security boundary, so it reports every problem rather than stopping at
// the first: the planner's second try needs all of them.
import { isRecord } from "../../../kit/src/decode.ts";
import { isFactoryLoop } from "../../loop/native/factory.ts";
import type { LoopDefinition } from "../../loop/native/model.ts";
import { neverSetReason, type DataKey, type KeyWorld } from "./data-keys.ts";
import type { ControllerPlan, ControllerStep, RunTarget } from "./plan.ts";

export const MAX_TITLE_CHARS = 200;
export const MAX_TASK_CHARS = 8000;
export const MAX_BODY_CHARS = 20000;

export interface CheckWorld extends KeyWorld {
  /** Per loop id: a valid host approval already covers its commands (or it has none). */
  loopApproved: ReadonlyMap<string, boolean>;
  /** The project's Factory loop, or null when there is none. */
  factoryLoop: LoopDefinition | null;
}

/** `step` is 1-based; 0 = the whole plan. */
export interface PlanProblem {
  step: number;
  reason: string;
}

type DataStep = Extract<ControllerStep, { type: "data" }>;
type LoopTarget = Extract<RunTarget, { kind: "loop" }>;
type FactoryTarget = Extract<RunTarget, { kind: "factory" | "factoryIssue" }>;

/** The reason a text field is over its limit, or null when it fits. */
function tooLong(label: string, text: string, limit: number): string | null {
  return text.length > limit ? `${label} is too long: over ${limit} characters.` : null;
}

/** Runs one step's rules; a throw from a key's check becomes that step's problem. */
function safeReason(evaluate: () => string | null): string | null {
  try {
    return evaluate();
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The id of the loop a data step writes, or null. checkPlan counts it only when the step has no problem. */
function madeLoopId(step: ControllerStep): string | null {
  if (step.type !== "data" || step.key !== "loop.definition") return null;
  return isRecord(step.value) && typeof step.value.id === "string" ? step.value.id : null;
}

function dataStepReason(step: DataStep, keys: readonly DataKey[], world: CheckWorld): string | null {
  const never = neverSetReason(step.key);
  if (never !== null) return never;
  const dataKey = keys.find((k) => k.id === step.key);
  if (dataKey === undefined) {
    return `unknown key "${step.key}": the controller can set only ${keys.map((k) => k.id).join(", ")}.`;
  }
  return dataKey.check(step.value, world);
}

function namesFactoryLoop(loopId: string, existing: LoopDefinition | undefined, world: CheckWorld): boolean {
  if (world.factoryLoop?.id === loopId) return true;
  return existing !== undefined && isFactoryLoop(existing);
}

function loopTargetReason(target: LoopTarget, made: ReadonlySet<string>, world: CheckWorld): string | null {
  const existing = world.loops.find((l) => l.id === target.loopId);
  if (namesFactoryLoop(target.loopId, existing, world)) {
    return "The Factory loop is named through kind loop: start it with a factory step.";
  }
  const taskProblem = target.task === undefined ? null : tooLong("the loop task", target.task, MAX_TASK_CHARS);
  if (taskProblem !== null) return taskProblem;
  // `made` holds only ids no stored loop has, so a new loop has no stored commands to approve. A loop that
  // exists keeps its stored commands and review mode, so it always goes through the rules below.
  if (made.has(target.loopId)) return null;
  if (existing === undefined) return `loop "${target.loopId}" does not exist and no earlier step makes it.`;
  if (world.loopApproved.get(target.loopId) !== true) {
    return `loop "${existing.name}" has no valid host approval for its commands: approve it on the Loop page first.`;
  }
  if (existing.config.reviewMode === "human") {
    return `loop "${existing.name}" is set to review by a person, so the controller cannot run it.`;
  }
  return null;
}

function factoryTargetReason(target: FactoryTarget, world: CheckWorld): string | null {
  const factory = world.factoryLoop;
  if (factory === null) return "There is no Factory loop in this project: create one on the Loop page first.";
  if (factory.config.reviewMode === "human") {
    return "The Factory loop is set to review by a person, so the controller cannot start it.";
  }
  if (world.loopApproved.get(factory.id) !== true) {
    return "The Factory loop has no valid host approval: approve it on the Loop page before the controller starts it.";
  }
  if (target.kind === "factoryIssue") return null;
  return tooLong("the factory title", target.title, MAX_TITLE_CHARS)
    ?? tooLong("the factory body", target.body, MAX_BODY_CHARS);
}

function runTargetReason(target: RunTarget, made: ReadonlySet<string>, world: CheckWorld): string | null {
  if (target.kind === "loop") return loopTargetReason(target, made, world);
  if (target.kind === "task") {
    return world.taskIds.has(target.taskId) ? null : `task "${target.taskId}" is not a task that can be scheduled.`;
  }
  return factoryTargetReason(target, world);
}

/** The first rule the step breaks, or null. Title length comes first for every step kind. */
function stepReason(
  step: ControllerStep,
  made: ReadonlySet<string>,
  keys: readonly DataKey[],
  world: CheckWorld,
): string | null {
  const titleProblem = tooLong("the step title", step.title, MAX_TITLE_CHARS);
  if (titleProblem !== null) return titleProblem;
  if (step.type === "data") return dataStepReason(step, keys, world);
  return runTargetReason(step.target, made, world);
}

/** Every problem in the plan, one per step at most, in step order. An empty array means the plan may run.
 *
 * Preconditions: `keys` is the table the controller sets from (DATA_KEYS in production).
 * Postconditions: never throws; a step is refused by its first failing rule, and a `loop.definition` step counts as
 * making its loop only when it has no problem. Nothing is written.
 */
export function checkPlan(plan: ControllerPlan, world: CheckWorld, keys: readonly DataKey[]): PlanProblem[] {
  const problems: PlanProblem[] = [];
  const made = new Set<string>();
  // NOTE: a second write to one loop would be canonicalised from the loop as it was before the run, silently undoing the
  // first write, so a loop is changed at most once per plan. Counted even when the first step had a problem.
  const changed = new Set<string>();
  plan.steps.forEach((step, index) => {
    const loopId = madeLoopId(step);
    if (loopId !== null && changed.has(loopId)) {
      problems.push({ step: index + 1, reason: "A loop can be changed only once in a plan." });
      return;
    }
    if (loopId !== null) changed.add(loopId);
    const reason = safeReason(() => stepReason(step, made, keys, world));
    if (reason !== null) {
      problems.push({ step: index + 1, reason });
      return;
    }
    // An id that a stored loop already has is a rewrite, not a new loop: it keeps the approval and review rules.
    if (loopId !== null && !world.loops.some((l) => l.id === loopId)) made.add(loopId);
  });
  return problems;
}
