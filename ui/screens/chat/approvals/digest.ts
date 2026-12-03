// The approval digest. It binds a decision to exactly what the user was shown:
// the card records it when it renders, and a decision is only sent when the pending request still hashes to it.
// (The core's decision route takes only the request id today; the binding is enforced client-side, see the
// parity checklist for the core-side half.)
import { sha256Hex } from "../../../kit/src/sha256.ts";

/** JSON with sorted keys: equal values give equal text whatever the key order. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

export interface DigestInput {
  requestId: string;
  kind: string;
  toolName?: string;
  argsSummary?: string | null;
  args?: unknown;
  suggestion?: unknown;
  questions?: unknown;
}

/** The digest of everything a card shows (the request id included: a digest never transfers between requests). */
export function approvalDigest(a: DigestInput): string {
  return sha256Hex(canonicalJson({ id: a.requestId, kind: a.kind, tool: a.toolName ?? null, summary: a.argsSummary ?? null, args: a.args ?? null, suggestion: a.suggestion ?? null, questions: a.questions ?? null }));
}
