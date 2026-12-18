// The per-merge approval of a Controller merge step: the one place a run waits for a person. The step asks with the MR's
// facts, the Controller screen shows them with Merge / Don't merge, and the answer, a 15-minute expiry or Stop ends the
// wait. Pure: the timer comes in, the screen reads `pending()` and `subscribe`, and nothing here touches a provider.
export interface MergeFacts {
  url: string;
  title: string;
  source: string;
  target: string;
  /** The head commit the person sees: the merge is bound to exactly this commit. */
  head: string;
  /** The MR's CI state, "unknown" when it could not be read. */
  ci: "none" | "pending" | "success" | "failed" | "unknown";
}

/** "merge" and "decline" are the person's answer; "expired" and "stopped" are not. */
export type MergeAnswer = "merge" | "decline" | "expired" | "stopped";

/** What a merge step asks. Resolves once, never rejects. */
export interface MergeApproval {
  ask(facts: MergeFacts, signal: AbortSignal): Promise<MergeAnswer>;
}

/** An approval left unanswered this long is "not merged" (the same 15 minutes an agent step's approval waits). */
export const MERGE_APPROVAL_MS = 15 * 60 * 1000;

interface Pending {
  facts: MergeFacts;
  settle(answer: MergeAnswer): void;
}

export interface MergeApprovals {
  approval: MergeApproval;
  /** The facts waiting for an answer, or null. */
  pending(): MergeFacts | null;
  /** The person's answer to the pending approval; ignored when none is pending (the first answer wins). */
  answer(answer: "merge" | "decline"): void;
  /** Called on every change of `pending()`. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export function createMergeApprovals(d: {
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
  /**
   * Told once per new approval (the desktop notification); never for an answer, an expiry or a stop. `key` is new for
   * every approval and fits the host's notification-key rule (notify.rs valid_key: 1-64 chars of [A-Za-z0-9-_.:]): an
   * invalid key refuses the whole notification, and a repeated one is silenced by the host's de-dup.
   */
  onAsk?(facts: MergeFacts, key: string): void;
  /** The clock for the key, so a reloaded window never reuses a key the host already saw. */
  now?(): number;
}): MergeApprovals {
  let current: Pending | null = null;
  let asks = 0;
  const listeners = new Set<() => void>();
  const publish = (): void => { for (const listener of [...listeners]) listener(); };

  const ask = (facts: MergeFacts, signal: AbortSignal): Promise<MergeAnswer> => {
    if (signal.aborted) return Promise.resolve("stopped");
    return new Promise<MergeAnswer>((resolve) => {
      let done = false;
      const onAbort = (): void => settle("stopped");
      const timer = d.setTimeout(() => settle("expired"), MERGE_APPROVAL_MS);
      function settle(answer: MergeAnswer): void {
        if (done) return;
        done = true;
        d.clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (current === pending) current = null;
        publish();
        resolve(answer);
      }
      const pending: Pending = { facts, settle };
      signal.addEventListener("abort", onAbort);
      current = pending;
      publish();
      asks += 1;
      try { d.onAsk?.(facts, `merge-${(d.now?.() ?? Date.now()).toString(36)}-${asks}`); } catch { /* a notification must never change the approval */ }
    });
  };

  return {
    approval: { ask },
    pending: () => current?.facts ?? null,
    answer: (answer) => current?.settle(answer),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
