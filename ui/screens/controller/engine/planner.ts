// The planner: one read-only model call that writes a plan. The model never runs anything itself; checkPlan and the
// step runner apply the plan. This module builds the message the model reads and decodes its answer, and never throws.
import { hostErrorMessage } from "../../../kit/src/host-error.ts";
import type { CoreClient } from "../../shell/core";
import { PROMPTS } from "../../tasks/prompts.generated.ts";
import { isFactoryLoop } from "#loop-core/factory.ts";
import { AGENT_TRANSPORT_GRACE_MS } from "#loop-core/stage-guard.ts";
import type { AgentRunReply } from "#loop-core/stage-exec.ts";
import { MAX_BODY_CHARS, MAX_TASK_CHARS, MAX_TITLE_CHARS, type CheckWorld, type PlanProblem } from "./check.ts";
import type { DataKey } from "./data-keys.ts";
import { decodePlan, MAX_GOAL_CHARS, MAX_PLAN_STEPS, PLAN_SCHEMA } from "./plan.ts";
import type { PlanReply } from "./run.ts";

/** The longest the agent may plan, in ms. The request body carries it; the transport waits it out. */
export const PLANNER_TIMEOUT_MS = 10 * 60 * 1000;
const JSON_CAP_CHARS = 2000;
/** Loop ids, loop names and task ids are cut to this before they are quoted into the message. */
const NAME_CHARS = 200;
/** A refusal reason is quoted into the message; it names loops and keys, so it is cut as well. */
const REASON_CHARS = 1000;
/** A key's one-line description is quoted into the message, so it is cut like a reason. */
const DESCRIBE_CHARS = 1000;

/** What the planner is shown: the owner's goal, the world the checks use, the data keys, their current values, and the last refusals.
 *  `current` holds a value only for a key the caller is willing to show; a key absent from it shows no current value. */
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

/** Free text as one JSON string, cut first. JSON escapes a newline, so the text cannot start a line of its own. */
function quoted(text: string, limit: number): string {
  return JSON.stringify(text.slice(0, limit));
}

/** A titled section; an empty list still shows its heading, with "(none)". */
function section(title: string, lines: readonly string[]): string {
  return [`## ${title}`, ...(lines.length > 0 ? lines : ["(none)"])].join("\n");
}

function loopLines(world: CheckWorld): string[] {
  return world.loops
    .filter((loop) => !isFactoryLoop(loop))
    .flatMap((loop) => {
      const approval = world.loopApproved.get(loop.id) === true ? "approved" : "not approved";
      const review = loop.config.reviewMode === "human" ? ", human review" : "";
      const schedule = loop.runsOnSchedule ? ", on schedule" : ", not on schedule";
      // The goal and acceptance say what a run through this loop is FOR. Without them the planner picks a loop by
      // name alone (a research question can be sent through the Plan-maintenance loop, which then fails Plan Check).
      const detail = [
        loop.goal ? `  goal: ${quoted(loop.goal, DESCRIBE_CHARS)}` : "",
        loop.acceptanceCriteria ? `  acceptance: ${quoted(loop.acceptanceCriteria, DESCRIBE_CHARS)}` : "",
      ].filter(Boolean);
      return [`- id ${quoted(loop.id, NAME_CHARS)}, name ${quoted(loop.name, NAME_CHARS)}: ${approval}${review}${schedule}`, ...detail];
    });
}

function factoryLine(world: CheckWorld): string {
  if (world.factoryLoop === null) return "Factory loop: none.";
  const approval = world.loopApproved.get(world.factoryLoop.id) === true ? "approved" : "not approved";
  return `Factory loop: exists and is ${approval}.`;
}

/** The lines for one key. A current value is shown only when `current` has that key; otherwise the key shows none. */
function keyLines(key: DataKey, current: Readonly<Record<string, unknown>>): string[] {
  const lines = [`- ${key.id}: ${quoted(key.describe, DESCRIBE_CHARS)}`, `  example: ${asJson(key.example)}`];
  if (Object.hasOwn(current, key.id)) lines.push(`  current value: ${asJson(current[key.id])}`);
  return lines;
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
  return problems.map((p) => {
    const reason = quoted(p.reason, REASON_CHARS);
    return p.step === 0 ? `plan: ${reason}` : `step ${p.step}: ${reason}`;
  });
}

/** The message the planner reads: the prompt frame, then the goal and every list as marked data, then the last refusals. */
export function plannerMessage(context: PlannerContext): string {
  const { goal, world, keys, current, problems } = context;
  const sections = [
    PROMPTS["controller.plan"] ?? "",
    section("Goal (data from the owner)", [quoted(goal, MAX_GOAL_CHARS)]),
    section("Loops (data)", loopLines(world)),
    section("Factory (data)", [factoryLine(world)]),
    section("Tasks (data)", [...world.taskIds].sort().map((id) => `- ${quoted(id, NAME_CHARS)}`)),
    section("Data keys (data)", keys.flatMap((key) => keyLines(key, current))),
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
        planOnly: true,
        outputSchema: PLAN_SCHEMA,
        remainingRunUsd: input.remainingUsd,
        timeoutMs: PLANNER_TIMEOUT_MS,
      },
      timeoutMs: PLANNER_TIMEOUT_MS + AGENT_TRANSPORT_GRACE_MS,
      signal: input.signal,
    });
    const costUsd = reply.usage?.costUsd ?? 0;
    const plan = decodePlan(reply.structured);
    if (plan !== null) return { plan, costUsd };
    const why = (reply.structuredError ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    return { plan: null, costUsd, error: why ? `The planner did not return a plan: ${why}` : "The planner did not return a plan." };
  } catch (error: unknown) {
    return { plan: null, costUsd: 0, error: hostErrorMessage(error) || "The planner call failed." };
  }
}
