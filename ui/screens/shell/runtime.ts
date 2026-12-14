// Process-wide singletons the screens share: the core status store and the core client.
import { createCoreClient } from "./core";
import { createChatBinding } from "./chat-binding";
import { coreBaseUrl, host, invokeHost, isHostAvailable, isRemoteCoreMode, setRemoteModeProvider, setSshModeProvider } from "./host";
import { createTrustGate } from "./trust-gate";
import { createStatusStore } from "./status-store";
import { createBusProofStore } from "./bus-proof";
import { describeCoreErrorFor, explainCoreErrorFor } from "./core-explain";
import { diagnosticsLog } from "./diagnostics";
import { createActivityStore } from "./activity-store";

export const coreStatusStore = createStatusStore({ fetchStatus: () => host.coreStatus() });
// R-034 #12: every host command goes through invokeHost; remote mode allows only its safe subset.
setRemoteModeProvider(() => isRemoteCoreMode(coreStatusStore.getSnapshot().status?.mode));
setSshModeProvider(() => coreStatusStore.getSnapshot().status?.mode === "ssh");

/** Credentials only go to a core the host spawned, or one the user confirmed in the login modal (memory only). */
export const trustGate = createTrustGate({
  getStatus: () => coreStatusStore.getSnapshot().status,
  isHost: isHostAvailable,
  subscribeStatus: (l) => coreStatusStore.subscribe(l),
});

/** The command-bus host proof (memory only; a spawned, verified core only). */
const busProof = createBusProofStore({
  invoke: (command) => invokeHost<unknown>(command),
  getStatus: () => coreStatusStore.getSnapshot().status,
  subscribeStatus: (l) => coreStatusStore.subscribe(l),
  isHost: isHostAvailable,
});

/** The one core client. Its base URL follows the supervised core (it changes across restarts). */
export const core = createCoreClient({
  // Same rule as the trust gate (host.ts `sshForwardReady`): a reconnecting forward hands out no URL.
  baseUrl: () => coreBaseUrl(coreStatusStore.getSnapshot().status),
  credentialsAllowed: () => trustGate.allowed(),
  hostProof: (path) => busProof.get(path),
  onOutcome: (o) => diagnosticsLog.record(o),
  trustLabel: () => coreStatusStore.getSnapshot().status?.trust ?? "none",
});

// Confirming (or losing) trust changes whether the host may hold the token: re-publish only when now allowed.
trustGate.subscribe(() => core.republishAccessToken());

/** Binds the signed-in session to the host's chat store (desktop only; a no-op in a plain browser). */
export const chatBinding = createChatBinding(core, invokeHost, () => isHostAvailable() && (coreStatusStore.getSnapshot().status?.mode ?? "local") === "local");

// A restarted or replaced core means the host's bound session (and its core URL) is stale: bind again with the
// current token. Only a change of URL or restart count while ready triggers it.
let lastBind = "";
coreStatusStore.subscribe(() => {
  const st = coreStatusStore.getSnapshot().status;
  if (!st || st.state !== "ready") return;
  const key = `${st.url}#${st.restarts}`;
  if (lastBind !== "" && key !== lastBind) core.republishAccessToken();
  if (key !== lastBind) restoreRepoTokens(st.mode);
  lastBind = key;
});

/**
 * Save once, reuse everywhere: a token saved in Settings → Repositories is kept in this Mac's keychain, and every
 * new core (local or SSH) that lacks it gets it from the host. Best effort and silent; the token never reaches here.
 */
function restoreRepoTokens(mode: string | undefined): void {
  if (!isHostAvailable() || mode === "remote") return;
  for (const provider of ["github", "gitlab"] as const) void invokeHost("repo_token_restore", { provider }).catch(() => undefined);
}

/** Error text for a failed core call, explained by the last known core status (see core-explain.ts). */
export function describeCoreError(e: unknown, fallback?: string): string {
  return describeCoreErrorFor(e, coreStatusStore.getSnapshot().status, fallback);
}

/** Like `describeCoreError`, but every shell transport code gets its own sentence and an abort returns `null` (stay silent). */
export function explainCoreError(e: unknown, fallback?: string): string | null {
  return explainCoreErrorFor(e, coreStatusStore.getSnapshot().status, fallback);
}

/** The activity feed (status-bar bell): polled from the core only while the bell is mounted and signed in. */
export const activityStore = createActivityStore({
  api: {
    get: (path, signal) => core.request(path, { signal }),
    post: (path, body, signal) => core.request(path, { method: "POST", body, signal }),
  },
  isHidden: () => typeof document !== "undefined" && document.hidden,
});
