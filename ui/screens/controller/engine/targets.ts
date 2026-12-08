// Starts the run a plan step names and waits until that run ends. No person is in the loop: nothing here opens a
// dialog (a Factory run is checked for approval first, a loop run is started as scheduled and refuses instead), and a
// run this step did not start is never waited for or cancelled.
import type { LoopDefinition } from "../../loop/native/model.ts";
import { loopRunItem, type LoopRunEvent, type RunItem } from "../../loop/native/run-manager.ts";
import type { ScheduledOutcome } from "../../tasks/schedule.ts";
import type { RunTarget } from "./plan.ts";
import type { StepOutcome } from "./run.ts";

/** A run refused before it has a record leaves the live list with no notice; the notice may still be on its way. */
export const GONE_GRACE_MS = 2000;

export interface FinishedRun { statusCode: string; statusSummary: string; costUsd: number | null }

export interface TargetDeps {
  projectRoot: string;
  loops(): Promise<readonly LoopDefinition[]>;
  /** True when a valid approval already covers the Factory loop's commands. Never opens a dialog. */
  factoryApproved(): Promise<boolean>;
  /** The ids of every run the run manager currently has (queued, running, held). */
  liveRunIds(): readonly string[];
  /** Called on every change of the run manager's live list. Returns the unsubscribe. */
  subscribeRuns(listener: () => void): () => void;
  /** The run manager's last "did not start" reason, once. */
  takeRunNotice(): string | null;
  startRun(projectRoot: string, item: RunItem): string;
  cancelRun(runId: string): void;
  subscribeLoopRunEvents(listener: (e: LoopRunEvent) => void): () => void;
  /** Called once for each finished run-manager run. Returns the unsubscribe. */
  onRunFinished(listener: (runId: string, run: FinishedRun) => void): () => void;
  startIssueRuns(projectRoot: string, issueIds: readonly string[]): Promise<{ runIds: string[]; missing: string[] }>;
  startTextRun(projectRoot: string, title: string, body: string): Promise<{ runId: string | null; reason?: string }>;
  runTask(taskId: string, signal: AbortSignal): Promise<ScheduledOutcome>;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

/** What a starter reports: the run it started (null when none), or why it did not start. */
interface StartReply { runId: string | null; failure?: string }

/**
 * How a run ended, kept when it ends before its id is known (a starter may finish a run while it is still starting it).
 * `errored`: the run threw after it started, so it has no finished notice; its notice is the error text.
 */
type RunEnd =
  | { kind: "finished"; run: FinishedRun }
  | { kind: "refused"; notice: string | null }
  | { kind: "errored"; notice: string | null };

const NO_LOOP = "That loop no longer exists.";
const NOT_APPROVED = "The Factory's commands are not approved. Approve them once on the Loop page.";
const NO_ISSUE = "That issue was not found.";
const ALREADY_RUNNING = "That work already has a run going.";
const DID_NOT_START = "The run did not start.";
const HELD = "The run is held for a person.";
const STOPPED = "Stopped.";

function failed(note: string, runId: string | null = null): StepOutcome {
  return { ok: false, note, runId, costUsd: null };
}

function errorNote(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Returns the step runner for the controller's startTarget. It never throws and leaves no listener or timer behind. */
export function createStartTarget(d: TargetDeps): (target: RunTarget, signal: AbortSignal) => Promise<StepOutcome> {
  return async (target, signal) => {
    try {
      return await startTarget(d, target, signal);
    } catch (error) {
      return failed(errorNote(error));
    }
  };
}

async function startTarget(d: TargetDeps, target: RunTarget, signal: AbortSignal): Promise<StepOutcome> {
  if (signal.aborted) return failed(STOPPED);
  if (target.kind === "task") {
    const r = await d.runTask(target.taskId, signal);
    return { ok: r.ok, note: r.summary, runId: null, costUsd: null };
  }
  if (target.kind === "loop") {
    const loop = (await d.loops()).find((candidate) => candidate.id === target.loopId);
    if (signal.aborted) return failed(STOPPED);
    if (!loop) return failed(NO_LOOP);
    const request: { command?: string; inputPath?: string; scheduled: boolean } = { scheduled: true };
    if (target.task !== undefined) request.command = target.task;
    if (target.inputPath !== undefined) request.inputPath = target.inputPath;
    return waitFor(d, signal, async () => ({ runId: d.startRun(d.projectRoot, loopRunItem(loop, request)) }));
  }
  if (!(await d.factoryApproved())) return failed(NOT_APPROVED);
  if (signal.aborted) return failed(STOPPED);
  if (target.kind === "factoryIssue") {
    const issueId = target.issueId;
    return waitFor(d, signal, async () => {
      const r = await d.startIssueRuns(d.projectRoot, [issueId]);
      if (r.missing.length > 0 || r.runIds.length === 0) return { runId: null, failure: NO_ISSUE };
      return { runId: r.runIds[0] };
    });
  }
  const { title, body } = target;
  return waitFor(d, signal, async () => {
    const r = await d.startTextRun(d.projectRoot, title, body);
    return r.runId === null ? { runId: null, failure: r.reason ?? DID_NOT_START } : { runId: r.runId };
  });
}

/**
 * Runs `start`, then resolves when the run it started has ended. The run is "ours" only when its id was not live
 * before `start` ran; an abort cancels only that run.
 */
function waitFor(d: TargetDeps, signal: AbortSignal, start: () => Promise<StartReply>): Promise<StepOutcome> {
  const before = new Set(d.liveRunIds());
  const releases: (() => void)[] = [];
  const early = new Map<string, RunEnd>();
  let ownId: string | null = null;
  let stopRequested = false;
  let timer: number | null = null;
  let lastNotice: string | null = null;
  let done = false;
  let resolveOutcome: (outcome: StepOutcome) => void = () => undefined;
  const outcome = new Promise<StepOutcome>((resolve) => { resolveOutcome = resolve; });

  const settle = (result: StepOutcome): void => {
    if (done) return;
    done = true;
    if (timer !== null) d.clearTimeout(timer);
    timer = null;
    for (const release of releases.splice(0)) release();
    resolveOutcome(result);
  };

  const applyEnd = (end: RunEnd): void => {
    if (end.kind === "refused") {
      settle(failed(end.notice ?? DID_NOT_START, ownId));
      return;
    }
    if (end.kind === "errored") {
      if (end.notice !== null && end.notice !== "") lastNotice = end.notice;
      startGrace();
      return;
    }
    const { run } = end;
    settle({
      ok: run.statusCode === "success",
      note: run.statusCode === "awaiting_review" ? HELD : run.statusSummary,
      runId: ownId,
      costUsd: run.costUsd,
    });
  };

  const onEnd = (runId: string, end: RunEnd): void => {
    if (done) return;
    if (ownId === null) {
      // A thrown run's notice must not hide a finished or refused end that came first for the same run.
      const previous = early.get(runId);
      if (!before.has(runId) && !(end.kind === "errored" && previous !== undefined && previous.kind !== "errored")) early.set(runId, end);
      return;
    }
    if (runId === ownId) applyEnd(end);
  };

  // The notice may still be on its way: a refused run (fact B) leaves the live list with none, and a thrown run sends its
  // error text a moment after it ends. A finished notice that arrives during the grace wins.
  const startGrace = (): void => {
    if (done || ownId === null || timer !== null) return;
    timer = d.setTimeout(() => {
      timer = null;
      settle(failed(lastNotice ?? d.takeRunNotice() ?? DID_NOT_START, ownId));
    }, GONE_GRACE_MS);
  };

  const checkGone = (): void => {
    if (done || ownId === null) return;
    if (d.liveRunIds().includes(ownId)) return;
    startGrace();
  };

  const own = (reply: StartReply): void => {
    if (done) return;
    if (reply.failure !== undefined || reply.runId === null) {
      settle(failed(reply.failure ?? DID_NOT_START));
      return;
    }
    // Fact A: the run manager answers with an existing run when the work already has one; that run is not ours.
    if (before.has(reply.runId)) {
      settle(failed(ALREADY_RUNNING));
      return;
    }
    ownId = reply.runId;
    if (stopRequested) {
      d.cancelRun(ownId);
      settle(failed(STOPPED, ownId));
      return;
    }
    const seen = early.get(ownId);
    if (seen) {
      applyEnd(seen);
      return;
    }
    checkGone();
  };

  releases.push(d.onRunFinished((runId, run) => onEnd(runId, { kind: "finished", run })));
  releases.push(d.subscribeLoopRunEvents((e) => {
    if (e.type !== "finished") return;
    onEnd(e.runId, e.refused ? { kind: "refused", notice: e.notice } : { kind: "errored", notice: e.notice });
  }));
  releases.push(d.subscribeRuns(checkGone));
  const onAbort = (): void => {
    if (done) return;
    if (ownId === null) {
      stopRequested = true;
      return;
    }
    d.cancelRun(ownId);
    settle(failed(STOPPED, ownId));
  };
  signal.addEventListener("abort", onAbort);
  releases.push(() => signal.removeEventListener("abort", onAbort));

  void start().then(own).catch((error: unknown) => settle(failed(errorNote(error), ownId)));
  return outcome;
}
