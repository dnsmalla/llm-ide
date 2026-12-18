// The Controller screen's pure view model: turns a run record into the rows, status line and flags the screen shows.
// No React and no host import, so every rule here is tested with node.
import type { MergeFacts } from "./engine/merge-approval.ts";
import { isLiveStatus, type ControllerRecord, type DataChange, type StepStatus } from "./engine/record.ts";
import type { PlanProblem } from "./engine/check.ts";
import type { ControllerStep, RunTarget } from "./engine/plan.ts";
import type { RevertResult } from "./engine/revert.ts";

const CHANGE_TEXT_MAX = 60;
const MS_PER_MINUTE = 60 * 1000;

export interface StepRow {
  n: number;
  type: "run" | "data";
  /** The run target; null for a data step. The screen uses it to open the loop or Factory card. */
  target: RunTarget | null;
  label: string;
  detail: string;
  state: StepStatus;
  runId: string | null;
}

/** Where a plan step's run lives: its Loop, or the Factory card for an issue. Null for a data step. */
export interface StepNav { section: "loop" | "conflicts"; anchor?: string }

export function stepNav(target: RunTarget | null): StepNav | null {
  if (target === null) return null;
  if (target.kind === "loop") return { section: "loop", anchor: `loop:${target.loopId}` };
  if (target.kind === "factoryIssue") return { section: "conflicts", anchor: `item:issue:${target.issueId}` };
  if (target.kind === "factory") return { section: "conflicts" };
  return null;
}

/** An agent step's run is a Chat: its link opens that chat, not a Loop or the Factory. */
export function stepOpensChat(target: RunTarget | null): boolean {
  return target?.kind === "agent";
}

/** A merge step waits for a person's answer (Merge / Don't merge) under the step, like an agent step's approvals. */
export function stepWaitsForPerson(target: RunTarget | null): boolean {
  return target?.kind === "merge";
}

const CI_TEXT: Readonly<Record<MergeFacts["ci"], string>> = {
  success: "CI passed", pending: "CI still running", failed: "CI failed", none: "no CI", unknown: "CI state unknown",
};

/** The lines a merge approval shows: what is being merged, where, which commit, and what CI says. */
export function mergeApprovalLines(facts: MergeFacts): { title: string; branches: string; commit: string; ci: string; url: string } {
  return {
    title: facts.title.trim() || "(no title)",
    branches: `${facts.source} → ${facts.target}`,
    commit: facts.head.slice(0, 7),
    ci: CI_TEXT[facts.ci],
    url: facts.url,
  };
}

export interface ChangeRow {
  step: number;
  key: string;
  text: string;
  reverted: boolean;
}

/** A problem as the screen shows it; `loopId` names the loop it is about, when it is about one. */
export interface ProblemRow {
  text: string;
  loopId: string | null;
}

export interface ControllerView {
  goal: string;
  statusLine: string;
  interrupted: boolean;
  steps: StepRow[];
  changes: ChangeRow[];
  problems: ProblemRow[];
  log: string[];
  canStop: boolean;
  canRevert: boolean;
}

export interface ShownRecord {
  record: ControllerRecord | null;
  /** True when `record` is the run going on now (Stop applies). */
  live: boolean;
  /** True while a run is busy but its first record has not arrived: show "Starting…" and Stop, nothing else. */
  starting: boolean;
}

/** Decides what the Controller screen shows.
 *
 * While a run is busy only the live record counts; the holder drops the previous record when a run starts, so a record
 * it holds is the current run's, whatever its status. `picked` is ignored. Otherwise the picked record, else the last
 * record, is shown, but only one of the open project.
 */
export function shownRecord(
  live: { record: ControllerRecord | null; busy: boolean },
  picked: ControllerRecord | null,
  activeProject: string | null,
): ShownRecord {
  if (live.busy) {
    if (live.record === null) return { record: null, live: true, starting: true };
    return { record: live.record, live: true, starting: false };
  }
  const candidate = picked ?? live.record;
  const visible = candidate !== null && candidate.projectRoot === activeProject ? candidate : null;
  return { record: visible, live: false, starting: false };
}

/** `live` = this record is the run going on now. */
export function viewOf(record: ControllerRecord, live: boolean, now: Date): ControllerView {
  return {
    goal: record.goal,
    statusLine: statusLine(record, live, now),
    interrupted: isLiveStatus(record.status) && !live,
    steps: stepRows(record),
    changes: record.changes.map(changeRow),
    problems: record.problems.map(problemRow),
    log: record.log,
    canStop: live,
    canRevert: !live && record.changes.some((c) => c.revertedAt === undefined),
  };
}

function problemRow(p: PlanProblem): ProblemRow {
  return { text: p.step === 0 ? `Plan: ${p.reason}` : `Step ${p.step}: ${p.reason}`, loopId: p.loopId ?? null };
}

/** A spend as dollars: two decimals, or three when it is under a cent, so a small spend does not read as $0.00. */
export function moneyText(value: number): string {
  return value > 0 && value < 0.01 ? `$${value.toFixed(3)}` : `$${value.toFixed(2)}`;
}

/** "<before> → <after>", each side cut at 60 characters; null reads "(none)". */
export function changeText(before: unknown, after: unknown): string {
  return `${changeSide(before)} → ${changeSide(after)}`;
}

function changeSide(v: unknown): string {
  if (v === null || v === undefined) return "(none)";
  let json: string | undefined;
  try {
    json = JSON.stringify(v);
  } catch {
    // A value JSON cannot write (a cycle, a BigInt) must not break the screen that lists the changes.
    return "(cannot be shown)";
  }
  const text = json ?? "(none)";
  return text.length > CHANGE_TEXT_MAX ? `${text.slice(0, CHANGE_TEXT_MAX - 1)}…` : text;
}

/** The records of the open project, in their order: the past-runs list shows no other project's runs. */
export function pastOf(records: readonly ControllerRecord[], activeProject: string | null): ControllerRecord[] {
  return records.filter((r) => r.projectRoot === activeProject);
}

/** The one result line after a revert: how many changes went back, and why each skipped one was left alone. */
export function revertSummary(result: RevertResult): string {
  const count = result.reverted.length;
  const head = count === 0 ? "Nothing was reverted." : `Reverted ${count} ${count === 1 ? "change" : "changes"}.`;
  if (result.skipped.length === 0) return head;
  const skips = result.skipped.map((s) => `step ${s.step}: ${s.reason}`).join("; ");
  // A reason that already ends in a full stop must not get a second one.
  const end = skips.endsWith(".") ? "" : ".";
  return `${head} Skipped: ${skips}${end}`;
}

function changeRow(change: DataChange): ChangeRow {
  return {
    step: change.step,
    key: change.key,
    text: changeText(change.before, change.after),
    reverted: change.revertedAt !== undefined,
  };
}

/** One row per plan step; a step without a record yet is pending. */
function stepRows(record: ControllerRecord): StepRow[] {
  const planSteps = record.plan?.steps ?? [];
  return planSteps.map((step, index) => {
    const state = record.steps[index];
    return {
      n: index + 1,
      type: step.type,
      target: step.type === "run" ? step.target : null,
      label: stepLabel(step),
      detail: stepDetail(step, state?.note ?? ""),
      state: state?.status ?? "pending",
      runId: state?.runId ?? null,
    };
  });
}

/** The plan's own title is the specific line; the target and its short id sit under it. */
function stepLabel(step: ControllerStep): string {
  if (step.type === "data") return step.key;
  return step.title.trim() || targetLabel(step.target);
}

/** A target as one short line: no UUIDs in the title (a long id is cut to its first 8 characters). */
function targetLabel(target: RunTarget): string {
  switch (target.kind) {
    case "loop": {
      const id = shortId(target.loopId);
      const task = target.task ? ` · task: ${target.task}` : "";
      const input = target.inputPath ? ` · input: ${target.inputPath}` : "";
      return `Loop ${id}${task}${input}`;
    }
    case "factory":
      return `Factory: ${target.title}`;
    case "factoryIssue":
      return `Factory issue ${target.issueId}`;
    case "task":
      return `Auto Task ${target.taskId}`;
    case "agent":
      return "Agent step in Chat";
    case "merge":
      return `Merge ${target.url}`;
  }
}

function shortId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}

function stepDetail(step: ControllerStep, note: string): string {
  const line = step.type === "data" ? step.title : targetLabel(step.target);
  return note === "" ? line : `${line} — ${note}`;
}

function statusLine(record: ControllerRecord, live: boolean, now: Date): string {
  const cost = moneyText(record.costUsd);
  const total = record.plan?.steps.length ?? 0;
  if (live && isLiveStatus(record.status)) {
    const minutes = wholeMinutes(new Date(record.startedAt), now);
    if (record.status === "planning") return `planning · ${minutes} min · ${cost}`;
    return `running · step ${currentStepNumber(record)} of ${total} · ${minutes} min · ${cost}`;
  }
  const interrupted = isLiveStatus(record.status);
  const label = interrupted ? "interrupted" : record.status;
  const done = record.steps.filter((s) => s.status === "done").length;
  const end = interrupted ? interruptedEnd(record) : new Date(record.endedAt ?? now.toISOString());
  const minutes = wholeMinutes(new Date(record.startedAt), end);
  const line = `${label} · ${done} of ${total} steps · ${minutes} min · ${cost}`;
  return record.summary === "" ? line : `${line} · ${record.summary}`;
}

/** The 1-based number of the running step, else of the first pending one, else the total. */
function currentStepNumber(record: ControllerRecord): number {
  const total = record.plan?.steps.length ?? 0;
  const running = record.steps.findIndex((s) => s.status === "running");
  if (running !== -1) return running + 1;
  const pending = record.steps.findIndex((s) => s.status === "pending");
  return pending === -1 ? total : pending + 1;
}

/** An interrupted run never wrote its end: its last change, or its start, is the latest time it is known to have reached. */
function interruptedEnd(record: ControllerRecord): Date {
  const last = record.changes[record.changes.length - 1];
  return new Date(last?.at ?? record.startedAt);
}

function wholeMinutes(from: Date, to: Date): number {
  return Math.max(0, Math.floor((to.getTime() - from.getTime()) / MS_PER_MINUTE));
}

/** An opening fence of the talk's goal brief: three or more backticks or tildes, info string `goal`. */
const GOAL_FENCE = /^\s*(`{3,}|~{3,})\s*goal\s*$/i;

/**
 * The goal brief in a talk reply (controller-intake skill): the body of the reply's LAST fenced block whose info string
 * is `goal`, trimmed and cut to `maxChars`. Null when there is none, it is empty, or it never closes (a reply cut off
 * mid-brief is not a goal).
 */
export function goalBriefOf(reply: string, maxChars: number): string | null {
  const lines = reply.split(/\r?\n/);
  let found: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const open = GOAL_FENCE.exec(lines[i] ?? "");
    if (!open) continue;
    const ch = open[1]![0]!;
    const len = open[1]!.length;
    // CommonMark: the fence closes on a line of the same character, at least as long, with nothing else on it.
    const end = lines.findIndex((l, j) => j > i && new RegExp(`^\\s*\\${ch}{${len},}\\s*$`).test(l));
    if (end < 0) break;
    const body = lines.slice(i + 1, end).join("\n").trim();
    if (body !== "") found = body.slice(0, maxChars);
    i = end;
  }
  return found;
}
