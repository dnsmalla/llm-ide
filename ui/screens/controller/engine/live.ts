// The one-run-at-a-time holder of the Master Controller: the run in progress (its record, busy) and the Start and Stop
// rules. Pure: every shell call comes in through LiveDeps, so the host file wires it and the tests drive it with fakes.
import { clampLimits, type ControllerLimits, type ControllerRecord } from "./record.ts";
import { MAX_GOAL_CHARS } from "./plan.ts";
import type { ControllerInput } from "./run.ts";

export interface ControllerLive {
  record: ControllerRecord | null;
  busy: boolean;
}

export interface LiveDeps {
  activeProject(): string | null;
  newId(): string;
  now(): Date;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
  /** Called with true when a run starts and false when it settles. */
  onBusy(busy: boolean): void;
  run(input: ControllerInput, onChange: (r: ControllerRecord) => void): Promise<ControllerRecord>;
}

type StartReply = { ok: true } | { ok: false; reason: string };

/** One run's own state. A run is identified by this object: once it is no longer `active`, its callbacks are ignored. */
interface ActiveRun {
  projectRoot: string;
  controller: AbortController;
  timer: number;
  graceTimer: number | null;
}

const MS_PER_MINUTE = 60 * 1000;
/**
 * How long an aborted run may take to settle. A host or core call inside a step can hang after the abort; past this
 * the holder ends the run itself so the app is not locked until a restart. Its late callbacks are then ignored.
 */
export const ABORT_GRACE_MS = 60_000;

/** The holder. `get()` returns the same object until a change, so a React subscriber can read it directly. */
export function createLive(d: LiveDeps): {
  get(): ControllerLive;
  subscribe(listener: () => void): () => void;
  start(goal: string, limits: Partial<ControllerLimits>): StartReply;
  stop(): void;
  /** The open project changed: a run of another project is stopped. */
  projectChanged(): void;
  /** Swaps in a record changed outside a run (a revert). Ignored while a run is going or for another run's id. */
  replaceRecord(record: ControllerRecord): void;
} {
  let current: ControllerLive = { record: null, busy: false };
  let active: ActiveRun | null = null;
  const listeners = new Set<() => void>();

  function publish(next: ControllerLive): void {
    current = next;
    for (const listener of [...listeners]) listener();
  }

  /** Ends `run` if it is still the active one; an abandoned run's late settle is ignored here. */
  function finish(run: ActiveRun, record: ControllerRecord | null): void {
    if (active !== run) return;
    active = null;
    d.clearTimeout(run.timer);
    if (run.graceTimer !== null) d.clearTimeout(run.graceTimer);
    d.onBusy(false);
    // A rejected run keeps the last record it published; only a resolved run replaces it.
    publish({ record: record ?? current.record, busy: false });
  }

  /** Aborts the active run and starts its grace timer once; a run that is not active is left alone. */
  function abort(run: ActiveRun, reason: "stop" | "limit"): void {
    if (active !== run) return;
    run.controller.abort(reason);
    if (run.graceTimer === null) run.graceTimer = d.setTimeout(() => finish(run, null), ABORT_GRACE_MS);
  }

  function start(goal: string, limits: Partial<ControllerLimits>): StartReply {
    const projectRoot = d.activeProject();
    if (projectRoot === null) return { ok: false, reason: "Open a project first." };
    const text = goal.trim();
    if (text === "") return { ok: false, reason: "Type a goal first." };
    // planner.ts cuts a longer goal, so it is refused here rather than run with its end missing.
    if (text.length > MAX_GOAL_CHARS) return { ok: false, reason: `The goal is over ${MAX_GOAL_CHARS} characters.` };
    if (active !== null) return { ok: false, reason: "A controller run is already going." };

    const clamped = clampLimits(limits);
    const controller = new AbortController();
    const run: ActiveRun = { projectRoot, controller, timer: 0, graceTimer: null };
    // The time limit is a stop with its own reason, so the record can say the run ran out of time.
    run.timer = d.setTimeout(() => abort(run, "limit"), clamped.minutes * MS_PER_MINUTE);
    active = run;
    // Everything after `active` is set is guarded: a throw (a subscriber, the run itself) ends the run like a failed start.
    try {
      const input: ControllerInput = {
        id: d.newId(),
        goal: text,
        projectRoot,
        limits: clamped,
        signal: controller.signal,
      };
      d.onBusy(true);
      // The previous run's record is dropped: until this run's first change arrives, a view must not show it as the live run.
      publish({ record: null, busy: true });
      d.run(input, (record) => {
        if (active === run) publish({ record, busy: true });
      }).then(
        (record) => finish(run, record),
        () => finish(run, null),
      );
    } catch {
      // A run that throws before it returns a promise ends like a rejected one, and the start is refused.
      finish(run, null);
      return { ok: false, reason: "The run could not start." };
    }
    return { ok: true };
  }

  return {
    get: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    start,
    stop() {
      if (active !== null) abort(active, "stop");
    },
    projectChanged() {
      if (active !== null && d.activeProject() !== active.projectRoot) abort(active, "stop");
    },
    replaceRecord(record) {
      if (current.busy || current.record === null || current.record.id !== record.id) return;
      publish({ record, busy: false });
    },
  };
}
