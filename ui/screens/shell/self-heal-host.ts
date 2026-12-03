// The Self-Heal fix run's host adapter (plan B): the desktop host's worktree, verify, diff, apply and remove commands
// plus the core's Loop agent. Settings (Try to fix) and the daily automatic run (settings/self-heal-auto.ts) share it.
import type { SelfHealHost } from "../settings/host";
import { decodeDiff, decodePrepared, decodeVerified } from "../settings/self-heal-model";
import { AGENT_TIMEOUT_MS } from "../settings/self-heal-run";
import type { CoreClient } from "./core";
import { flushSelfHealNow, reportAppError } from "./self-heal";
import { inSshMode, invokeHost } from "./host";

export interface SelfHealHostDeps {
  invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  core: Pick<CoreClient, "requestRaw">;
}

export function createSelfHealHost(d: SelfHealHostDeps): SelfHealHost {
  return {
    async source() {
      const r = await d.invoke<unknown>("self_heal_source");
      if (typeof r !== "string" || r === "") throw new Error("the desktop host returned no source checkout");
      return r;
    },
    async prepare(runId, batch) {
      const p = decodePrepared(await d.invoke<unknown>("self_heal_prepare", { runId, batch }));
      if (!p) throw new Error("the desktop host returned a worktree this app cannot read");
      return p;
    },
    async agentRun(body) {
      const r = await d.core.requestRaw("/kb/loop/agent-run", { method: "POST", body, timeoutMs: AGENT_TIMEOUT_MS + 60_000 });
      return { status: r.status, body: r.body ?? null };
    },
    async verify(runId) {
      const v = decodeVerified(await d.invoke<unknown>("self_heal_verify", { runId }));
      if (!v) throw new Error("the desktop host returned a verify result this app cannot read");
      return v;
    },
    async diff(runId) {
      const v = decodeDiff(await d.invoke<unknown>("self_heal_diff", { runId }));
      if (!v) throw new Error("the desktop host returned a diff this app cannot read");
      return v;
    },
    async apply(runId, patchId) {
      const r = await d.invoke<unknown>("self_heal_apply", { runId, patchId });
      // An older host answers null: no drift is reported then.
      return { drifted: typeof r === "object" && r !== null && (r as { drifted?: unknown }).drifted === true };
    },
    async remove(runId) {
      await d.invoke<unknown>("self_heal_remove", { runId });
    },
    flushIncidents: () => flushSelfHealNow(),
  };
}

/** Whether `projectRoot` is the Self-Heal source checkout (trailing separators aside). */
export function isSourceCheckout(projectRoot: string, source: string | null): boolean {
  const norm = (p: string) => p.replace(/[\\/]+$/, "");
  return typeof source === "string" && source !== "" && norm(source) === norm(projectRoot);
}

/**
 * A Loop run that a failing check ended (loop/native/regression-incident.ts). Self-Heal fixes the app, so the report is
 * kept only when the Loop ran on the app's own source checkout, which is always on this computer (never in SSH mode).
 */
export function reportFailedCheck(projectRoot: string, incident: { message: string; stack: string }): void {
  if (inSshMode()) return;
  void invokeHost<unknown>("self_heal_source").then((source) => {
    if (isSourceCheckout(projectRoot, typeof source === "string" ? source : null)) reportAppError("loop:regression", incident.message, incident.stack);
  }, () => undefined);
}
