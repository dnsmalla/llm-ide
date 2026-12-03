// LLM updates (P5): new Claude models and Agent SDK releases the core found, each kept until the user accepts or dismisses
// it. Pure: decodes GET /kb/llm-updates and the scan / evaluate answers defensively and builds the display text. The core
// is the truth for the field names (extension/routes/llm-updates.mjs, schema/http/fixtures/llm-updates). Text from the core
// is untrusted: it is cleaned (safeText) and rendered as text only.
import { safeText } from "../shell/safe-text.ts";
import { isRecord } from "../../kit/src/decode.ts";

export const TEXT_TIERS = ["strong", "standard", "cheap"] as const;
export type TextTier = (typeof TEXT_TIERS)[number];

export type UpdateKind = "model" | "sdk";
export type UpdateStatus = "new" | "evaluating" | "proposed" | "failed" | "accepted" | "dismissed";
export type Verdict = "better" | "worse" | "same";

export interface EvalSide {
  model: string | null;
  /** A fraction from 0 to 1 (the core's round3 of passed / cases). */
  passRate: number | null;
  meanScore: number | null;
  medianMs: number | null;
  tokens: number | null;
  estimatedUsd: number | null;
}
export interface EvalDone {
  set: string | null;
  baseline: EvalSide;
  candidate: EvalSide;
  verdict: Verdict | null;
  sameCaseSet: boolean;
  changed: { id: string; change: string }[];
  finishedAt: string | null;
}
export interface EvalFailed {
  error: string;
  stderrTail: string | null;
}
export type LlmEval = EvalDone | EvalFailed;

export interface LlmUpdate {
  id: string;
  kind: UpdateKind;
  subject: string;
  /** The installed SDK version an sdk update replaces (null for a model). */
  installed: string | null;
  status: UpdateStatus;
  eval: LlmEval | null;
  detectedAt: number | null;
  decidedAt: number | null;
}

export const STATUS_TEXT: Readonly<Record<UpdateStatus, string>> = {
  new: "New",
  evaluating: "Evaluating",
  proposed: "Ready to decide",
  failed: "Evaluation failed",
  accepted: "Accepted",
  dismissed: "Dismissed",
};

export const KIND_TEXT: Readonly<Record<UpdateKind, string>> = { model: "Model", sdk: "Agent SDK release" };

const ID = /^(model|sdk):[A-Za-z0-9._:\-[\]]{1,128}$/;
const STATUSES: ReadonlySet<string> = new Set(Object.keys(STATUS_TEXT));
const KINDS: ReadonlySet<string> = new Set(Object.keys(KIND_TEXT));
const VERDICTS: ReadonlySet<string> = new Set(["better", "worse", "same"]);
const LIST_CAP = 200;
const CHANGED_CAP = 200;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const nat = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
const text = (v: unknown, max: number): string | null => {
  const s = safeText(v, max);
  return s === "" ? null : s;
};

function decodeSide(v: unknown): EvalSide {
  const r = isRecord(v) ? v : {};
  return {
    model: text(r.model, 200),
    passRate: num(r.passRate),
    meanScore: num(r.meanScore),
    medianMs: num(r.medianMs),
    tokens: num(r.tokens),
    estimatedUsd: num(r.estimatedUsd),
  };
}

/**
 * Multi-line text from the core (the end of an eval's stderr): control characters are removed, newlines and tabs kept,
 * and only the last 2000 characters are shown. Null when nothing is left. Rendered as text only.
 */
export function stderrText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").slice(-2000);
  return s.trim() === "" ? null : s;
}

/** The stored evaluation: a finished comparison, a failure, or null (none yet, or a shape this app cannot read). */
export function decodeEval(v: unknown): LlmEval | null {
  if (!isRecord(v)) return null;
  if (typeof v.error === "string") {
    return { error: safeText(v.error, 300), stderrTail: stderrText(v.stderrTail) };
  }
  if (!isRecord(v.baseline) || !isRecord(v.candidate)) return null;
  const changed = Array.isArray(v.changed)
    ? v.changed.slice(0, CHANGED_CAP).flatMap((c) => {
        const r = isRecord(c) ? c : {};
        const id = text(r.id, 200);
        return id ? [{ id, change: safeText(r.change, 40) }] : [];
      })
    : [];
  return {
    set: text(v.set, 60),
    baseline: decodeSide(v.baseline),
    candidate: decodeSide(v.candidate),
    verdict: typeof v.verdict === "string" && VERDICTS.has(v.verdict) ? (v.verdict as Verdict) : null,
    sameCaseSet: v.sameCaseSet === true,
    changed,
    finishedAt: text(v.finishedAt, 40),
  };
}

/** One row, or null when it is malformed (wrong id shape, unknown kind or status, no subject). */
export function decodeUpdate(v: unknown): LlmUpdate | null {
  if (!isRecord(v) || typeof v.id !== "string" || !ID.test(v.id)) return null;
  if (typeof v.kind !== "string" || !KINDS.has(v.kind)) return null;
  if (typeof v.status !== "string" || !STATUSES.has(v.status)) return null;
  const subject = text(v.subject, 200);
  if (subject === null) return null;
  const detail = isRecord(v.detail) ? v.detail : {};
  return {
    id: v.id,
    kind: v.kind as UpdateKind,
    subject,
    installed: text(detail.installed, 60),
    status: v.status as UpdateStatus,
    eval: decodeEval(v.eval),
    detectedAt: nat(v.detectedAt),
    decidedAt: nat(v.decidedAt),
  };
}

/** The `updates` list of GET /kb/llm-updates: malformed rows are dropped, at most 200 are read. */
export function decodeUpdates(raw: unknown): LlmUpdate[] {
  const list = isRecord(raw) ? raw.updates : undefined;
  if (!Array.isArray(list)) return [];
  return list.slice(0, LIST_CAP).flatMap((row) => {
    const u = decodeUpdate(row);
    return u ? [u] : [];
  });
}

/** The scan answer as the page shows it: how many updates it created, and which sources could not be checked. */
export interface ScanView {
  created: number;
  errors: string[];
}

const SOURCE_TEXT: Readonly<Record<string, string>> = { models: "the model list", sdk: "the Agent SDK registry" };

export function decodeScan(raw: unknown): ScanView {
  const r = isRecord(raw) ? raw : {};
  const created = Array.isArray(r.created) ? r.created.length : 0;
  const errs: Record<string, unknown> = isRecord(r.errors) ? r.errors : {};
  const errors = Object.entries(errs).filter(([, v]) => typeof v === "string").map(([k]) => SOURCE_TEXT[k] ?? "a source");
  return { created, errors: [...new Set(errors)] };
}

const pct = (rate: number | null): string | null => (rate === null ? null : `${Math.round(rate * 100)}%`);
const usd = (v: number | null): string | null => (v === null ? null : `$${v.toFixed(2)}`);

const CHANGE_TEXT: Readonly<Record<Verdict, string>> = { better: "better quality", worse: "lower quality", same: "same quality" };

/**
 * One plain sentence for a stored evaluation, e.g. "claude-haiku-5-5 passed 100% vs claude-sonnet-5-5 passed 100%; est.
 * $0.01 vs $0.21; same quality.". The core stores pass rates, not case counts, so only percentages are said. Null for no
 * evaluation.
 */
export function evalSummary(e: LlmEval | null): string | null {
  if (e === null) return null;
  if ("error" in e) return `The evaluation failed: ${e.error.replace(/[.!?]+$/, "")}.`;
  const name = (side: EvalSide, fallback: string) => side.model ?? fallback;
  const pass = (side: EvalSide, label: string) => {
    const p = pct(side.passRate);
    return p === null ? label : `${label} passed ${p}`;
  };
  const candidate = pass(e.candidate, name(e.candidate, "The candidate"));
  const baseline = pass(e.baseline, name(e.baseline, "your standard model"));
  const parts = [`${candidate} vs ${baseline}`];
  const cost = usd(e.candidate.estimatedUsd);
  const base = usd(e.baseline.estimatedUsd);
  if (cost !== null && base !== null) parts.push(`est. ${cost} vs ${base}`);
  if (e.verdict) parts.push(CHANGE_TEXT[e.verdict]);
  if (!e.sameCaseSet) parts.push("different case sets");
  return `${parts.join("; ")}.`;
}

/** Only a model update is evaluated (an SDK release is installed by its own route, never compared). */
export function shouldAutoEvaluate(u: Pick<LlmUpdate, "kind" | "status">): boolean {
  return u.kind === "model" && u.status === "new";
}

/** Evaluate is offered for a model update that has not been evaluated yet, or whose evaluation failed. */
export function canEvaluate(u: Pick<LlmUpdate, "kind" | "status">): boolean {
  return u.kind === "model" && (u.status === "new" || u.status === "failed");
}

export const isDecided = (u: Pick<LlmUpdate, "status">): boolean => u.status === "accepted" || u.status === "dismissed";
