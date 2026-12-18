// Plan types for the Master Controller. The model returns a plan as structured
// output; decodePlan is the only gate between that untrusted JSON and the runner,
// so every union branch is checked here (PLAN_SCHEMA cannot express them).
import { isRecord } from "../../../kit/src/decode.ts";

export const MAX_PLAN_STEPS = 20;
export const MAX_GOAL_CHARS = 4000;

/** `factoryIssue` is no longer offered to the planner; it is still decoded so a record written before stays readable. */
export type RunTarget =
  | { kind: "loop"; loopId: string; task?: string; inputPath?: string }
  | { kind: "factory"; title: string; body: string }
  | { kind: "factoryIssue"; issueId: string }
  | { kind: "task"; taskId: string }
  /** One assistant turn in a new Chat, with the user's skills and MCP servers; the checks cap the prompt. */
  | { kind: "agent"; prompt: string }
  /** Merge the MR/PR at this URL, which a Factory run of this project opened, after a person approves it on screen. */
  | { kind: "merge"; url: string };

export type ControllerStep =
  | { type: "run"; title: string; target: RunTarget }
  | { type: "data"; title: string; key: string; value: unknown };

export interface ControllerPlan {
  summary: string;
  steps: ControllerStep[];
}

const STRING_PROPERTY = { type: "string" };

const TARGET_SCHEMA = {
  type: "object",
  properties: {
    kind: { enum: ["loop", "factory", "task", "agent", "merge"] },
    loopId: STRING_PROPERTY,
    task: STRING_PROPERTY,
    inputPath: STRING_PROPERTY,
    title: STRING_PROPERTY,
    body: STRING_PROPERTY,
    taskId: STRING_PROPERTY,
    prompt: STRING_PROPERTY,
    url: STRING_PROPERTY,
  },
  required: ["kind"],
};

/** Sent as `outputSchema`: type "object", at most 16384 bytes, no `oneOf` (the decoder enforces the unions). */
export const PLAN_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    summary: STRING_PROPERTY,
    steps: {
      type: "array",
      maxItems: MAX_PLAN_STEPS,
      items: {
        type: "object",
        properties: {
          type: { enum: ["run", "data"] },
          title: STRING_PROPERTY,
          key: STRING_PROPERTY,
          value: {},
          target: TARGET_SCHEMA,
        },
        required: ["type", "title"],
      },
    },
  },
  required: ["summary", "steps"],
};

const nonEmptyString = (v: unknown): v is string => typeof v === "string" && v !== "";

/** An optional string field: kept only when it is a non-empty string. */
function optionalString(v: unknown): string | undefined {
  return nonEmptyString(v) ? v : undefined;
}

/** Decode a run target, or null when its kind or required fields are wrong. */
function decodeTarget(v: unknown): RunTarget | null {
  if (!isRecord(v)) return null;
  if (v.kind === "loop" && nonEmptyString(v.loopId)) {
    const target: RunTarget = { kind: "loop", loopId: v.loopId };
    const task = optionalString(v.task);
    const inputPath = optionalString(v.inputPath);
    if (task !== undefined) target.task = task;
    if (inputPath !== undefined) target.inputPath = inputPath;
    return target;
  }
  if (v.kind === "factory" && typeof v.title === "string" && typeof v.body === "string") {
    return { kind: "factory", title: v.title, body: v.body };
  }
  if (v.kind === "factoryIssue" && nonEmptyString(v.issueId)) {
    return { kind: "factoryIssue", issueId: v.issueId };
  }
  if (v.kind === "task" && nonEmptyString(v.taskId)) {
    return { kind: "task", taskId: v.taskId };
  }
  // Any string is kept: an empty or over-long prompt is refused by checkPlan, with its reason shown to the planner.
  if (v.kind === "agent" && typeof v.prompt === "string") return { kind: "agent", prompt: v.prompt };
  if (v.kind === "merge" && nonEmptyString(v.url)) return { kind: "merge", url: v.url };
  return null;
}

/** Decode one step, or null when its type or required fields are wrong. */
function decodeStep(v: unknown): ControllerStep | null {
  if (!isRecord(v) || typeof v.title !== "string") return null;
  if (v.type === "run") {
    const target = decodeTarget(v.target);
    return target === null ? null : { type: "run", title: v.title, target };
  }
  // NOTE: `null` is a legal value (it may clear a setting); only a missing value is rejected.
  if (v.type === "data" && nonEmptyString(v.key) && v.value !== undefined) {
    return { type: "data", title: v.title, key: v.key, value: v.value };
  }
  return null;
}

/** Decode an untrusted model reply into a plan, or null when it is not a valid plan.
 *
 * Preconditions: none; `v` may be any JSON value.
 * Postconditions: a fresh object with only the fields of the plan types; unknown
 * fields are dropped. A plan with zero steps is valid (the runner decides what it
 * means). Returns null for a non-object, a non-string summary, more than
 * MAX_PLAN_STEPS steps, or any invalid step.
 */
export function decodePlan(v: unknown): ControllerPlan | null {
  if (!isRecord(v) || typeof v.summary !== "string" || !Array.isArray(v.steps)) return null;
  if (v.steps.length > MAX_PLAN_STEPS) return null;
  const steps: ControllerStep[] = [];
  for (const raw of v.steps) {
    const step = decodeStep(raw);
    if (step === null) return null;
    steps.push(step);
  }
  return { summary: v.summary, steps };
}
