// The planner: one read-only model call that writes a plan. The model never runs anything itself; checkPlan and the
// step runner apply the plan. This module builds the message the model reads and decodes its answer, and never throws.
import { isRecord } from "../../../kit/src/decode.ts";
import { hostErrorCode, hostErrorMessage } from "../../../kit/src/host-error.ts";
import type { CoreClient } from "../../shell/core";
import { PROMPTS } from "../../tasks/prompts.generated.ts";
import { TASKS } from "../../tasks/registry.generated.ts";
import { isFactoryLoop } from "#loop-core/factory.ts";
import { AGENT_TRANSPORT_GRACE_MS } from "#loop-core/stage-guard.ts";
import type { AgentRunReply } from "#loop-core/stage-exec.ts";
import { startRefusal, takesTask } from "#loop-core/run-manager-loop.ts";
import { MAX_AGENT_PROMPT_CHARS, MAX_BODY_CHARS, MAX_TASK_CHARS, MAX_TITLE_CHARS, type CheckWorld, type PlanProblem } from "./check.ts";
import type { DataKey } from "./data-keys.ts";
import { decodePlan, MAX_GOAL_CHARS, MAX_PLAN_STEPS, PLAN_SCHEMA } from "./plan.ts";
import { earlierLines, type EarlierStep, type PlanAgain, type PlanReply, type VerifyReply } from "./run.ts";

/** The longest the agent may plan, in ms. The request body carries it; the transport waits it out. */
export const PLANNER_TIMEOUT_MS = 10 * 60 * 1000;
const JSON_CAP_CHARS = 2000;
/** Loop ids, loop names and task ids are cut to this before they are quoted into the message. */
const NAME_CHARS = 200;
/** A refusal reason is quoted into the message; it names loops and keys, so it is cut as well. */
const REASON_CHARS = 1000;
/** A key's one-line description is quoted into the message, so it is cut like a reason. */
const DESCRIBE_CHARS = 1000;
/** The most skills and MCP servers the planner is shown; the rest are cut, so a long list cannot grow the prompt. */
const SKILL_LINES = 60;
const MCP_LINES = 30;
/** The earlier steps shown to the planner or the goal check are cut to this many chars in all, oldest first. */
const EARLIER_CHARS = 20000;

/** One skill or MCP server the planner may use: its name and one line about it. */
export interface NamedItem { name: string; description: string }
/** A list the host read. `readable` is false when the read failed: the planner is then told, and `items` is empty. */
export interface ReadList { items: readonly NamedItem[]; readable: boolean }

/** What the planner is shown: the owner's goal, the world the checks use, the data keys, their current values, and the last refusals.
 *  `current` holds a value only for a key the caller is willing to show; a key absent from it shows no current value. */
export interface PlannerContext {
  goal: string;
  world: CheckWorld;
  keys: readonly DataKey[];
  current: Readonly<Record<string, unknown>>;
  problems: readonly PlanProblem[];
  /** The user's enabled skills, as the Chat "/" menu lists them. */
  skills: ReadList;
  /** The MCP servers the user has switched on and consented to. */
  mcp: ReadList;
  /** Set when the plan carries on after a failure: the steps so far, what failed, and how many steps are left to plan. */
  again?: PlanAgain;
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
  const fileLine = world.loopFile === "ok"
    ? []
    : [`The loop file is ${world.loopFile === "missing" ? "missing" : "unreadable"}: no loop can be added or changed in this plan.`];
  return [...fileLine, ...world.loops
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
      // A task the planner names fixes a one-item loop, so only the reasons that no task fixes are shown here.
      // A loop with no AI step starts only without a task, so it is not asked with one.
      const takes = takesTask(loop);
      const cannot = startRefusal(loop, { scheduled: true, task: takes ? "task" : null });
      const stop = cannot === null ? (takes ? "" : ", takes no task") : `; cannot start: ${quoted(cannot, DESCRIBE_CHARS)}`;
      return [`- id ${quoted(loop.id, NAME_CHARS)}, name ${quoted(loop.name, NAME_CHARS)}: ${approval}${review}${schedule}${stop}`, ...detail];
    })];
}

function factoryLine(world: CheckWorld): string {
  const factory = world.factoryLoop;
  if (factory === null) return "Factory loop: none.";
  const approval = world.loopApproved.get(factory.id) === true ? "approved" : "not approved";
  const goal = factory.goal ? ` goal: ${quoted(factory.goal, DESCRIBE_CHARS)}` : "";
  return `Factory loop: exists and is ${approval}.${goal}`;
}

/** One Auto Task: its id, its title and its one-line description from the registry. */
function taskLine(id: string): string {
  const task = TASKS.find((t) => t.id === id);
  if (task === undefined) return `- id ${quoted(id, NAME_CHARS)}`;
  return `- id ${quoted(id, NAME_CHARS)}, title ${quoted(task.label, NAME_CHARS)}: ${quoted(task.description, DESCRIBE_CHARS)}`;
}

/** The lines for one key. A current value is shown only when `current` has that key; otherwise the key shows none. */
function keyLines(key: DataKey, current: Readonly<Record<string, unknown>>): string[] {
  const lines = [`- ${key.id}: ${quoted(key.describe, DESCRIBE_CHARS)}`, `  example: ${asJson(key.example)}`];
  if (Object.hasOwn(current, key.id)) lines.push(`  current value: ${asJson(current[key.id])}`);
  return lines;
}

/** One list as data lines: each item one line, or one line saying the list could not be read. */
function itemLines(list: ReadList, limit: number): string[] {
  if (!list.readable) return ["The list could not be read."];
  return list.items.slice(0, limit).map((item) => `- name ${quoted(item.name, NAME_CHARS)}: ${quoted(item.description, DESCRIBE_CHARS)}`);
}

function limitLines(maxSteps: number): string[] {
  return [
    `At most ${maxSteps} steps.`,
    `An agent prompt: at most ${MAX_AGENT_PROMPT_CHARS} characters.`,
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
  const { goal, world, keys, current, problems, skills, mcp, again } = context;
  const sections = [
    PROMPTS["controller.plan"] ?? "",
    section("Goal (data from the owner)", [quoted(goal, MAX_GOAL_CHARS)]),
    section("Loops (data)", loopLines(world)),
    section("Factory (data)", [factoryLine(world)]),
    section("Tasks (data)", [...world.taskIds].sort().map(taskLine)),
    section("Data keys (data)", keys.flatMap((key) => keyLines(key, current))),
    section("Skills (data)", itemLines(skills, SKILL_LINES)),
    section("MCP servers (data)", itemLines(mcp, MCP_LINES)),
    section("Limits", limitLines(again?.room ?? MAX_PLAN_STEPS)),
  ];
  if (again !== undefined) sections.push(section("Earlier attempt (data)", [...earlierLines(again.steps, EARLIER_CHARS), `What failed: ${quoted(again.failure, REASON_CHARS)}`]));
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
    return { plan: null, costUsd: spentIn(error), error: hostErrorMessage(error) || "The planner call failed." };
  }
}

/** The longest a goal check may take, in ms: the same as the planner. */
export const VERIFY_TIMEOUT_MS = PLANNER_TIMEOUT_MS;
/** The verdict's reason is cut to this for the run's summary. */
const VERDICT_REASON_CHARS = 300;
const VERDICT_SCHEMA = {
  type: "object",
  properties: { met: { type: "boolean" }, reason: { type: "string" } },
  required: ["met", "reason"],
};

export interface VerifyInput {
  goal: string;
  summary: string;
  steps: readonly EarlierStep[];
  repoRoot: string;
  remainingUsd: number;
  signal: AbortSignal;
  /** Another root to try once when the core refuses `repoRoot` (it is not on the user's repo allow-list). */
  fallbackRoot?: () => Promise<string>;
}

/** The message the goal check reads: the prompt, then the goal, the plan's summary and every step as marked data. */
export function verifyMessage(input: Pick<VerifyInput, "goal" | "summary" | "steps">): string {
  return [
    PROMPTS["controller.verify"] ?? "",
    section("Goal (data from the owner)", [quoted(input.goal, MAX_GOAL_CHARS)]),
    section("Plan summary (data)", [quoted(input.summary, REASON_CHARS)]),
    section("Steps (data)", earlierLines(input.steps, EARLIER_CHARS)),
  ].join("\n\n");
}

/** Judges once whether the goal was reached, read-only but with the project's files. Never throws: a failed call or a bad answer is `error`. */
export async function verifyOnce(input: VerifyInput, core: Pick<CoreClient, "request">): Promise<VerifyReply> {
  if (!(input.remainingUsd > 0)) return { verdict: null, costUsd: 0, error: "The cost limit is reached." };
  const ask = (repoRoot: string): Promise<AgentRunReply> => core.request<AgentRunReply>("/kb/loop/agent-run", {
    method: "POST",
    body: {
      message: verifyMessage(input),
      repoRoot,
      role: "plan",
      readOnly: true,
      outputSchema: VERDICT_SCHEMA,
      remainingRunUsd: input.remainingUsd,
      timeoutMs: VERIFY_TIMEOUT_MS,
    },
    timeoutMs: VERIFY_TIMEOUT_MS + AGENT_TRANSPORT_GRACE_MS,
    signal: input.signal,
  });
  try {
    // The project root is where the agent steps worked, but only a registered repository is allowed as a root: ask for the
    // work root (as the planner does) when the core refuses the project root.
    const reply = await ask(input.repoRoot).catch(async (error: unknown) => {
      if (hostErrorCode(error) !== "REPO_ROOT_NOT_ALLOWED" || input.fallbackRoot === undefined) throw error;
      return ask(await input.fallbackRoot());
    });
    const costUsd = reply.usage?.costUsd ?? 0;
    const answer = reply.structured;
    if (isRecord(answer) && typeof answer.met === "boolean" && typeof answer.reason === "string") {
      return { verdict: { met: answer.met, reason: answer.reason.replace(/\s+/g, " ").trim().slice(0, VERDICT_REASON_CHARS) }, costUsd };
    }
    return { verdict: null, costUsd, error: "The check did not return a valid answer." };
  } catch (error: unknown) {
    return { verdict: null, costUsd: spentIn(error), error: hostErrorMessage(error) || "The check call failed." };
  }
}

/** The spend a failed call reports in its error body (the loop-agent route's `usage` on a 502, 503 or 504), or 0. */
function spentIn(error: unknown): number {
  const details = isRecord(error) ? error.details : undefined;
  const usage = isRecord(details) ? details.usage : undefined;
  const cost = isRecord(usage) ? usage.costUsd : undefined;
  return typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : 0;
}
