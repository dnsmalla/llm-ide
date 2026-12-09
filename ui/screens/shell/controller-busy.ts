// A small bus shared by the shell, schedulers and the optional Controller.
// It lives in the shell so the shell never imports the Controller feature.
type FinishedListener = (runId: string, run: any) => void;
type BusyListener = () => void;

let busy = false;
const finishedListeners = new Set<FinishedListener>();
const busyListeners = new Set<BusyListener>();

export function controllerBusy(): boolean {
  return busy;
}

export function setControllerBusy(next: boolean): void {
  if (next === busy) return;
  busy = next;
  for (const listener of [...busyListeners]) {
    try { listener(); } catch { /* one listener must not stop the rest */ }
  }
}

export function subscribeControllerBusy(listener: BusyListener): () => void {
  busyListeners.add(listener);
  return () => { busyListeners.delete(listener); };
}

export function noteControllerRunFinished(runId: string, run: any): void {
  for (const listener of [...finishedListeners]) {
    try { listener(runId, run); } catch { /* one listener must not stop the rest */ }
  }
}

export function onControllerRunFinished(listener: FinishedListener): () => void {
  finishedListeners.add(listener);
  return () => { finishedListeners.delete(listener); };
}
