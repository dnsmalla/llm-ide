// The whole-plan check: fixed code that decides, before anything runs and with no person in the loop, whether every
// step of a model's plan is allowed. It is a security boundary, so it reports every problem rather than stopping at
// the first: the planner's second try needs all of them.
import { NOT_AN_MR_URL, PROVIDER_NAME, mrProviderOf } from "./merge-url.ts";
import { isRecord } from "../../../kit/src/decode.ts";
import { isFactoryLoop } from "#loop-core/factory.ts";
import { startRefusal } from "#loop-core/run-manager-loop.ts";
import type { LoopDefinition } from "#loop-core/model.ts";
import { neverSetReason, type DataKey, type KeyWorld } from "./data-keys.ts";
import type { ControllerPlan, ControllerStep, RunTarget } from "./plan.ts";

export const MAX_TITLE_CHARS = 200;
export const MAX_TASK_CHARS = 8000;
export const MAX_BODY_CHARS = 20000;
/** An agent step's prompt: the whole instruction the Chat turn gets. */
export const MAX_AGENT_PROMPT_CHARS = 4000;

/** Why a loop has no valid approval: never approved, approved but expired, or the approval could not be read. */
export type ApprovalFault = "expired" | "never" | "error";

export interface CheckWorld extends KeyWorld {
  /** Per loop id: a valid host approval already covers its commands (or it has none). */
  loopApproved: ReadonlyMap<string, boolean>;
  /** Per loop id that is not approved: why. A missing entry reads as "never". */
  loopApprovalFault?: ReadonlyMap<string, ApprovalFault>;
  /** The project's Factory loop, or null when there is none. */
  factoryLoop: LoopDefinition | null;
  /** Settings → Repositories → "Merge MR / PR (Controller only)", per provider. Absent reads as off. */
  mergeAllowed?: { github: boolean; gitlab: boolean };
}

/** `step` is 1-based; 0 = the whole plan. `loopId` names the loop a loop or Factory problem is about; `approval` is set
 * when the only thing wrong is that loop's approval. */
export interface PlanProblem {
  step: number;
  reason: string;
  loopId?: string;
  approval?: true;
}

/** A step's first broken rule: its text and, for a loop rule, the loop it is about. */
type Reason = Omit<PlanProblem, "step">;

type DataStep = Extract<ControllerStep, { type: "data" }>;
type LoopTarget = Extract<RunTarget, { kind: "loop" }>;
type FactoryTarget = Extract<RunTarget, { kind: "factory" }>;

const APPROVAL_TEXT: Record<ApprovalFault, string> = {
  never: "not approved",
  expired: "approval expired",
  error: "approval could not be read",
};

/** A rule that is not about one loop. */
const plain = (reason: string | null): Reason | null => (reason === null ? null : { reason });

/** The text of a loop's approval fault. */
function approvalText(world: CheckWorld, loopId: string): string {
  return APPROVAL_TEXT[world.loopApprovalFault?.get(loopId) ?? "never"];
}

/** A value a run target may carry as inputPath: a relative folder inside the project, no "..", no backslash, no control character. */
function unsafeInputPath(path: string): boolean {
  return /^([/~]|[A-Za-z]:)/.test(path) || path.includes("..") || /[\\\u0000-\u001f\u007f]/.test(path);
}

/** The reason a text field is over its limit, or null when it fits. */
function tooLong(label: string, text: string, limit: number): string | null {
  return text.length > limit ? `${label} is too long: over ${limit} characters.` : null;
}

/** Runs one step's rules; a throw from a key's check becomes that step's problem. */
function safeReason(evaluate: () => Reason | null): Reason | null {
  try {
    return evaluate();
  } catch (error: unknown) {
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The id of the loop a data step writes, or null. checkPlan counts it only when the step has no problem. */
export function madeLoopId(step: ControllerStep): string | null {
  if (step.type !== "data" || step.key !== "loop.definition") return null;
  return isRecord(step.value) && typeof step.value.id === "string" ? step.value.id : null;
}

function dataStepReason(step: DataStep, keys: readonly DataKey[], world: CheckWorld): string | null {
  const never = neverSetReason(step.key);
  if (never !== null) return never;
  // The model list is not in the check world, so no model id from a plan can be checked: routing is Settings' alone.
  if (step.key === "routing.tiers") return "Model routing is changed in Settings";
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

function loopTargetReason(target: LoopTarget, made: ReadonlySet<string>, world: CheckWorld): Reason | null {
  const existing = world.loops.find((l) => l.id === target.loopId);
  const loopId = target.loopId;
  if (namesFactoryLoop(target.loopId, existing, world)) {
    return plain("The Factory loop is named through kind loop: start it with a factory step.");
  }
  const taskProblem = target.task === undefined ? null : tooLong("the loop task", target.task, MAX_TASK_CHARS);
  if (taskProblem !== null) return { reason: taskProblem };
  if (target.inputPath !== undefined && unsafeInputPath(target.inputPath)) {
    return { reason: "The input path must be a folder inside the project." };
  }
  // A loop an earlier data step makes is held for review by the controller's own write, so it cannot run in this plan.
  if (made.has(target.loopId)) {
    return { reason: "A new loop is held for review; run it after approving it on the Loop page.", loopId };
  }
  if (existing === undefined) return plain(`loop "${target.loopId}" does not exist and no earlier step makes it.`);
  if (world.loopApproved.get(target.loopId) !== true) {
    return {
      reason: `loop "${existing.name}" has no valid host approval for its commands (${approvalText(world, loopId)}): approve it on the Loop page first.`,
      loopId,
      approval: true,
    };
  }
  if (existing.config.reviewMode === "human") {
    return { reason: `loop "${existing.name}" is set to review by a person, so the controller cannot run it.`, loopId };
  }
  // The Loop screen's own start rules, asked as the controller starts the loop (scheduled, with the plan's task).
  const refusal = startRefusal(existing, { scheduled: true, task: target.task ?? null });
  return refusal === null ? null : { reason: refusal, loopId };
}

/** The Factory loop's rules for a factory step. A new Factory run is checked against its title and body lengths. */
function factoryTargetReason(target: FactoryTarget, world: CheckWorld): Reason | null {
  const factory = world.factoryLoop;
  if (factory === null) return plain("There is no Factory loop in this project: create one on the Loop page first.");
  if (factory.config.reviewMode === "human") {
    return { reason: "The Factory loop is set to review by a person, so the controller cannot start it.", loopId: factory.id };
  }
  if (world.loopApproved.get(factory.id) !== true) {
    return {
      reason: `The Factory loop has no valid host approval (${approvalText(world, factory.id)}): approve it on the Loop page before the controller starts it.`,
      loopId: factory.id,
      approval: true,
    };
  }
  return plain(tooLong("the factory title", target.title, MAX_TITLE_CHARS) ?? tooLong("the factory body", target.body, MAX_BODY_CHARS));
}

function runTargetReason(target: RunTarget, made: ReadonlySet<string>, world: CheckWorld): Reason | null {
  if (target.kind === "loop") return loopTargetReason(target, made, world);
  if (target.kind === "task") {
    return plain(world.taskIds.has(target.taskId) ? null : `task "${target.taskId}" is not a task that can be scheduled.`);
  }
  if (target.kind === "factoryIssue") return plain("Issue runs are started from the Factory board.");
  if (target.kind === "agent") return plain(agentPromptReason(target.prompt));
  if (target.kind === "merge") return plain(mergeTargetReason(target.url, world));
  return factoryTargetReason(target, world);
}

/** The reason a merge step is refused at plan time, or null. Whether the MR is one a Factory run opened, and its state,
 * are only known when the step runs. */
function mergeTargetReason(url: string, world: CheckWorld): string | null {
  const provider = mrProviderOf(url);
  if (provider === null) return NOT_AN_MR_URL;
  if (world.mergeAllowed?.[provider] === true) return null;
  return `Merge MR / PR is off in Settings → Repositories for ${PROVIDER_NAME[provider]}: turn it on there first.`;
}

/** The reason an agent step's prompt is refused, or null when it may run. */
function agentPromptReason(prompt: string): string | null {
  if (prompt.trim() === "") return "The agent prompt is empty.";
  return tooLong("the agent prompt", prompt, MAX_AGENT_PROMPT_CHARS);
}

/** The first rule the step breaks, or null. Title length comes first for every step kind. */
function stepReason(
  step: ControllerStep,
  made: ReadonlySet<string>,
  keys: readonly DataKey[],
  world: CheckWorld,
): Reason | null {
  const titleProblem = tooLong("the step title", step.title, MAX_TITLE_CHARS);
  if (titleProblem !== null) return { reason: titleProblem };
  if (step.type === "data") return plain(dataStepReason(step, keys, world));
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
      problems.push({ step: index + 1, ...reason });
      return;
    }
    // An id that a stored loop already has is a rewrite, not a new loop: it keeps the approval and review rules.
    if (loopId !== null && !world.loops.some((l) => l.id === loopId)) made.add(loopId);
  });
  return problems;
}
