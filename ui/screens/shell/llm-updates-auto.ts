// The LLM updates background job (P5): once a day the app asks the core to scan for new Claude models and SDK releases,
// then evaluates each new model, one at a time, against the user's standard model. It never accepts anything: an
// evaluation only leaves the update `proposed` for the user to decide. Pure apart from the injected deps (tested with node).
import { decodeUpdates, shouldAutoEvaluate, type LlmUpdate } from "../settings/llm-updates-model.ts";

export const FIRST_MS = 60_000;
export const EVERY_MS = 24 * 60 * 60_000;
/** Not ready (signed out, no spawned core): look again later, without a request. */
export const RETRY_MS = 5 * 60_000;
export const POLL_MS = 30_000;
export const MAX_EVAL_MS = 70 * 60_000;

const LIST = "/kb/llm-updates";

export interface LlmUpdatesAutoDeps {
  request(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown>;
  /** Signed in, the core ready and spawned by this app: otherwise nothing is requested. */
  ready(): boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Runs `fn` after `ms`; returns the cancel function. The app's timers are unref'd where the runtime allows. */
  after(ms: number, fn: () => void): () => void;
}

/** The app's timers: unref'd where the runtime has it, so a pending check never holds a Node process open. */
export const unrefAfter = (ms: number, fn: () => void): (() => void) => {
  const t = setTimeout(fn, ms);
  (t as { unref?: () => void }).unref?.();
  return () => clearTimeout(t);
};
export const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => { unrefAfter(ms, resolve); });

export type RoundOutcome = "not-ready" | "list-failed" | "done" | "EVAL_UNAVAILABLE" | "EVAL_BUSY";

const codeOf = (e: unknown): string => {
  const c = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof c === "string" ? c : "";
};

/** Waits until the evaluation leaves `evaluating` (or the 70 minutes are up). Never throws. */
async function waitForEvaluation(d: LlmUpdatesAutoDeps, id: string): Promise<void> {
  const until = d.now() + MAX_EVAL_MS;
  for (;;) {
    await d.sleep(POLL_MS);
    if (!d.ready()) return;
    try {
      const row = decodeUpdates(await d.request("GET", LIST)).find((u: LlmUpdate) => u.id === id);
      if (!row || row.status !== "evaluating") return;
    } catch {
      // A failed read is retried at the next poll, until the time is up.
    }
    if (d.now() >= until) return;
  }
}

/** One round: scan, read the list, evaluate each new model in order. Never throws. */
export async function runLlmUpdatesRound(d: LlmUpdatesAutoDeps): Promise<RoundOutcome> {
  try {
    if (!d.ready()) return "not-ready";
    // A failed scan does not stop the round: the list still shows what an earlier scan found.
    await d.request("POST", `${LIST}/scan`).catch(() => undefined);
    const list = decodeUpdates(await d.request("GET", LIST));
    for (const u of list.filter(shouldAutoEvaluate)) {
      if (!d.ready()) return "not-ready";
      try {
        await d.request("POST", `${LIST}/${encodeURIComponent(u.id)}/evaluate`);
      } catch (e) {
        const code = codeOf(e);
        if (code === "EVAL_UNAVAILABLE" || code === "EVAL_BUSY") return code;
        continue; // NOT_EVALUABLE or a moved row: skip it
      }
      await waitForEvaluation(d, u.id);
    }
    return "done";
  } catch {
    return "list-failed";
  }
}

/** Starts the daily job (first round after FIRST_MS); returns the stop function. Rounds never overlap. */
export function startLlmUpdatesAuto(d: LlmUpdatesAutoDeps): () => void {
  let stopped = false;
  let cancel: (() => void) | null = null;
  const arm = (ms: number): void => {
    if (!stopped) cancel = d.after(ms, () => void tick());
  };
  const tick = async (): Promise<void> => {
    cancel = null;
    let next = EVERY_MS;
    try {
      if ((await runLlmUpdatesRound(d)) === "not-ready") next = RETRY_MS;
    } catch {
      // runLlmUpdatesRound does not throw; the next round is still scheduled
    }
    arm(next);
  };
  arm(FIRST_MS);
  return () => {
    stopped = true;
    cancel?.();
  };
}
