// The planner: one read-only model call that writes a plan. The model never runs anything itself; checkPlan and the
// step runner apply the plan. This module builds the message the model reads and decodes its answer, and never throws.
import { hostErrorMessage } from "../../../../kit/src/host-error.ts";
import type { CoreClient } from "../../../shell/core";
import { PROMPTS } from "../../../tasks/prompts.generated.ts";
import { isFactoryLoop } from "../factory.ts";
import type { AgentRunReply } from "../stage-exec.ts";
import { MAX_BODY_CHARS, MAX_TASK_CHARS, MAX_TITLE_CHARS, type CheckWorld, type PlanProblem } from "./check.ts";
import type { DataKey } from "./data-keys.ts";
import { decodePlan, MAX_GOAL_CHARS, MAX_PLAN_STEPS, PLAN_SCHEMA } from "./plan.ts";
import type { PlanReply } from "./run.ts";

/** The longest the agent may plan, in ms. The request body carries it; the transport waits it out. */
export const PLANNER_TIMEOUT_MS = 10 * 60 * 1000;
// NOTE: the same value as AGENT_TRANSPORT_GRACE_MS in stage-guard.ts. Kept here so this module does not load the
// Loop's runtime code.
const TRANSPORT_GRACE_MS = 60_000;
const JSON_CAP_CHARS = 2000;

/** What the planner is shown: the owner's goal, the world the checks use, the data keys, their current values, and the last refusals. */
export interface PlannerContext {
  goal: string;
  world: CheckWorld;
  keys: readonly DataKey[];
  current: Readonly<Record<string, unknown>>;
  problems: readonly PlanProblem[];
}

export interface PlanInput extends PlannerContext {
  repoRoot: string;
  remainingUsd: number;
  signal: AbortSignal;
}

/** A value as JSON, cut to JSON_CAP_CHARS; a value with no JSON form (undefined) reads as null. */
function asJson(value: unknown): string {
  return (JSON.stringify(value) ?? "null").slice(0, JSON_CAP_CHARS);
}

/** A titled section; an empty list still shows its heading, with "(none)". */
function section(title: string, lines: readonly string[]): string {
  return [`## ${title}`, ...(lines.length > 0 ? lines : ["(none)"])].join("\n");
}

function loopLines(world: CheckWorld): string[] {
  return world.loops
    .filter((loop) => !isFactoryLoop(loop))
    .map((loop) => {
      const approval = world.loopApproved.get(loop.id) === true ? "approved" : "not approved";
      const review = loop.config.reviewMode === "human" ? ", human review" : "";
      return `- ${loop.id} (${loop.name}): ${approval}${review}`;
    });
}

function factoryLine(world: CheckWorld): string {
  if (world.factoryLoop === null) return "Factory loop: none.";
  const approval = world.loopApproved.get(world.factoryLoop.id) === true ? "approved" : "not approved";
  return `Factory loop: exists and is ${approval}.`;
}

function keyLines(keys: readonly DataKey[], current: Readonly<Record<string, unknown>>): string[] {
  return keys.flatMap((key) => [
    `- ${key.id}: ${key.describe}`,
    `  example: ${asJson(key.example)}`,
    `  current: ${asJson(current[key.id] ?? null)}`,
  ]);
}

function limitLines(): string[] {
  return [
    `At most ${MAX_PLAN_STEPS} steps.`,
    `A step title: at most ${MAX_TITLE_CHARS} characters.`,
    `A loop task: at most ${MAX_TASK_CHARS} characters.`,
    `A Factory title: at most ${MAX_TITLE_CHARS} characters. A Factory body: at most ${MAX_BODY_CHARS} characters.`,
  ];
}

function problemLines(problems: readonly PlanProblem[]): string[] {
  return problems.map((p) => (p.step === 0 ? `plan: ${p.reason}` : `step ${p.step}: ${p.reason}`));
}

/** The message the planner reads: the prompt frame, then the goal and every list as marked data, then the last refusals. */
export function plannerMessage(context: PlannerContext): string {
  const { goal, world, keys, current, problems } = context;
  const sections = [
    PROMPTS["controller.plan"] ?? "",
    section("Goal (data from the owner)", [goal.slice(0, MAX_GOAL_CHARS)]),
    section("Loops (data)", loopLines(world)),
    section("Factory (data)", [factoryLine(world)]),
    section("Tasks (data)", [...world.taskIds].sort().map((id) => `- ${id}`)),
    section("Data keys (data)", keyLines(keys, current)),
    section("Limits", limitLines()),
  ];
  if (problems.length > 0) sections.push(section("The last plan was refused (data)", problemLines(problems)));
  return sections.join("\n\n");
}

/** Asks the planner once. Never throws: a failed call, a missing answer or a bad plan comes back as `error`. */
export async function planOnce(input: PlanInput, core: Pick<CoreClient, "request">): Promise<PlanReply> {
  // The route refuses a spend cap of zero or less (and NaN), so no call is made without budget.
  if (!(input.remainingUsd > 0)) return { plan: null, costUsd: 0, error: "The cost limit is reached." };
  try {
    const reply = await core.request<AgentRunReply>("/kb/loop/agent-run", {
      method: "POST",
      body: {
        message: plannerMessage(input),
        repoRoot: input.repoRoot,
        role: "plan",
        readOnly: true,
        outputSchema: PLAN_SCHEMA,
        remainingRunUsd: input.remainingUsd,
        timeoutMs: PLANNER_TIMEOUT_MS,
      },
      timeoutMs: PLANNER_TIMEOUT_MS + TRANSPORT_GRACE_MS,
      signal: input.signal,
    });
    const costUsd = reply.usage?.costUsd ?? 0;
    const plan = decodePlan(reply.structured);
    return plan === null ? { plan: null, costUsd, error: "The planner did not return a plan." } : { plan, costUsd };
  } catch (error: unknown) {
    return { plan: null, costUsd: 0, error: hostErrorMessage(error) || "The planner call failed." };
  }
}
