// The one core-status store the screens share. It lives outside runtime.ts so screens that must load
// under `node --test` can read the last known status without pulling in the whole shell.
import { host } from "./host.ts";
import { createStatusStore } from "./status-store.ts";

export const coreStatusStore = createStatusStore({ fetchStatus: () => host.coreStatus() });
