// What a merge step needs from the project and the core, with its dependencies passed in so a test can fake them: which MRs
// the project's Factory runs recorded, the MR's facts for the approval (a preview, never a merge), CI from the existing
// ship-status call, and the merge itself. controller-host.ts only connects the real file API and core.
import { decodeFactoryFields, loadRunRecord, readRecentRuns } from "#loop-core/history.ts";
import { decodeShipResults } from "#loop-core/ship-model.ts";
import { isRecord } from "../../../kit/src/decode.ts";
import type { MergeFacts } from "./merge-approval.ts";
import { canonicalMrUrl } from "./merge-url.ts";

type ProjectFs = Parameters<typeof readRecentRuns>[0] & Parameters<typeof loadRunRecord>[0];

export interface MergeHostDeps {
  /** The project's file API (run history lives under system/loop-runs). */
  fs: ProjectFs;
  /** One core call; resolves with the status and body, rejects when the core is unreachable. */
  requestRaw(path: string, init: { method: "POST"; body: unknown; timeoutMs: number }): Promise<{ status: number; body: unknown }>;
}

/** Newest run records read when looking for an MR: enough for a recent Factory run, bounded for a long history. */
const MAX_RECORDS = 100;
const READ_TIMEOUT_MS = 30_000;
const MERGE_TIMEOUT_MS = 60_000;

const errorTextOf = (body: unknown, fallback: string): string => {
  const error = isRecord(body) && isRecord(body.error) ? body.error.message : null;
  return typeof error === "string" && error !== "" ? error.slice(0, 300) : fallback;
};

export function createMergeHost(d: MergeHostDeps): {
  isFactoryMr(url: string): Promise<boolean>;
  readMrFacts(url: string): Promise<{ facts: MergeFacts; open: boolean; draft: boolean } | { error: string }>;
  mergeMr(url: string, head: string): Promise<{ ok: true } | { ok: false; note: string }>;
} {
  const ciOf = async (url: string): Promise<MergeFacts["ci"]> => {
    try {
      const r = await d.requestRaw("/kb/loop/ship-status", { method: "POST", body: { requests: [{ url }] }, timeoutMs: READ_TIMEOUT_MS });
      const status = r.status === 200 ? decodeShipResults(r.body).get(url) : undefined;
      return status === undefined || status === "error" ? "unknown" : status.ci;
    } catch {
      return "unknown";
    }
  };

  return {
    async isFactoryMr(url) {
      const wanted = canonicalMrUrl(url);
      if (wanted === null) return false;
      try {
        for (const entry of await readRecentRuns(d.fs, MAX_RECORDS)) {
          const ship = decodeFactoryFields(await loadRunRecord(d.fs, entry.id, entry.startedAt)).ship;
          if (ship !== null && canonicalMrUrl(ship.url) === wanted) return true;
        }
      } catch {
        return false;
      }
      return false;
    },

    async readMrFacts(url) {
      const canonical = canonicalMrUrl(url);
      if (canonical === null) return { error: "That is not an MR or PR URL." };
      let r: { status: number; body: unknown };
      try {
        r = await d.requestRaw("/kb/loop/merge", { method: "POST", body: { url: canonical, preview: true }, timeoutMs: READ_TIMEOUT_MS });
      } catch {
        return { error: "The MR could not be read: the core did not answer." };
      }
      const b = r.body;
      if (r.status !== 200 || !isRecord(b)) return { error: errorTextOf(r.body, "The MR could not be read.") };
      if (typeof b.open !== "boolean" || typeof b.draft !== "boolean" || typeof b.head !== "string" || b.head === ""
        || typeof b.title !== "string" || typeof b.source !== "string" || typeof b.target !== "string") {
        return { error: "The MR could not be read: the answer was malformed." };
      }
      const ci = await ciOf(canonical);
      return { facts: { url: canonical, title: b.title.slice(0, 300), source: b.source.slice(0, 200), target: b.target.slice(0, 200), head: b.head, ci }, open: b.open, draft: b.draft };
    },

    async mergeMr(url, head) {
      const canonical = canonicalMrUrl(url);
      if (canonical === null) return { ok: false, note: "That is not an MR or PR URL." };
      try {
        const r = await d.requestRaw("/kb/loop/merge", { method: "POST", body: { url: canonical, sha: head }, timeoutMs: MERGE_TIMEOUT_MS });
        if (r.status === 200 && isRecord(r.body) && r.body.merged === true) return { ok: true };
        return { ok: false, note: errorTextOf(r.body, "The merge was refused.") };
      } catch {
        return { ok: false, note: "The merge request was sent, but its answer was lost: it may or may not have gone through. Check the MR on its provider before running the merge again." };
      }
    },
  };
}
