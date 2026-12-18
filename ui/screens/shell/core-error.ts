// Error text for a failed core call, explained by the last known core status (see core-explain.ts).
// Kept out of runtime.ts so screens that must load under `node --test` can use it.
import { describeCoreErrorFor } from "./core-explain.ts";
import { coreStatusStore } from "./core-status.ts";

export function describeCoreError(e: unknown, fallback?: string): string {
  return describeCoreErrorFor(e, coreStatusStore.getSnapshot().status, fallback);
}
