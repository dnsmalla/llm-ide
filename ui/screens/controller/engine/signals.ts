// Two small channels between the controller and the run manager host. They live here, not in controller-host.ts,
// because run-manager-host.ts must call them and controller-host.ts imports run-manager-host.ts (a cycle otherwise).
import type { FinishedRun } from "./targets.ts";

type FinishedListener = (runId: string, run: FinishedRun) => void;
type BusyListener = () => void;

let busy = false;
const finishedListeners = new Set<FinishedListener>();
const busyListeners = new Set<BusyListener>();

/** True while a controller run is going. The schedulers ask this beside their own busy check. */
export function controllerBusy(): boolean {
  return busy;
}

export function setControllerBusy(next: boolean): void {
  if (next === busy) return;
  busy = next;
  for (const listener of [...busyListeners]) {
    // Same rule as the finished channel: one listener's failure must not stop the rest from hearing the change.
    try {
      listener();
    } catch {
      // Swallowed on purpose: see the comment above.
    }
  }
}

/** Calls `listener` whenever the busy flag changes. Returns the unsubscribe. */
export function subscribeControllerBusy(listener: BusyListener): () => void {
  busyListeners.add(listener);
  return () => { busyListeners.delete(listener); };
}

/** The run manager host calls this for EVERY finished run; the controller's waiting steps listen. */
export function noteControllerRunFinished(runId: string, run: FinishedRun): void {
  for (const listener of [...finishedListeners]) {
    // A listener's own failure is its own to handle; the other listeners must still hear the run end.
    try {
      listener(runId, run);
    } catch {
      // Swallowed on purpose: see the comment above.
    }
  }
}

export function onControllerRunFinished(listener: FinishedListener): () => void {
  finishedListeners.add(listener);
  return () => { finishedListeners.delete(listener); };
}
