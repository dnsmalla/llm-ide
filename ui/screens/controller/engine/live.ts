// The one-run-at-a-time holder of the Master Controller: the run in progress (its record, busy) and the Start and Stop
// rules. Pure: every shell call comes in through LiveDeps, so the host file wires it and the tests drive it with fakes.
import { clampLimits, type ControllerLimits, type ControllerRecord } from "./record.ts";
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

interface ActiveRun {
  projectRoot: string;
  controller: AbortController;
  timer: number;
}

const MS_PER_MINUTE = 60 * 1000;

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

  function finish(record: ControllerRecord | null): void {
    const done = active;
    active = null;
    if (done !== null) d.clearTimeout(done.timer);
    d.onBusy(false);
    // A rejected run keeps the last record it published; only a resolved run replaces it.
    publish({ record: record ?? current.record, busy: false });
  }

  function start(goal: string, limits: Partial<ControllerLimits>): StartReply {
    const projectRoot = d.activeProject();
    if (projectRoot === null) return { ok: false, reason: "Open a project first." };
    const text = goal.trim();
    if (text === "") return { ok: false, reason: "Type a goal first." };
    if (active !== null) return { ok: false, reason: "A controller run is already going." };

    const clamped = clampLimits(limits);
    const controller = new AbortController();
    // The time limit is a stop with its own reason, so the record can say the run ran out of time.
    const timer = d.setTimeout(() => controller.abort("limit"), clamped.minutes * MS_PER_MINUTE);
    active = { projectRoot, controller, timer };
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
    try {
      d.run(input, (record) => publish({ record, busy: true })).then(
        (record) => finish(record),
        () => finish(null),
      );
    } catch {
      // A run that throws before it returns a promise ends like a rejected one, and the start is refused.
      finish(null);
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
      active?.controller.abort("stop");
    },
    projectChanged() {
      if (active !== null && d.activeProject() !== active.projectRoot) active.controller.abort("stop");
    },
    replaceRecord(record) {
      if (current.busy || current.record === null || current.record.id !== record.id) return;
      publish({ record, busy: false });
    },
  };
}
