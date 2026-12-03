// The Self-Heal group's data (plan A: list, Ignore, Clear; plan B: proposals and the host answers of a fix run). Pure:
// decodes GET /kb/self-heal/incidents defensively and builds the display text. Incident text is untrusted data: it is
// cleaned (safeText) and rendered as text only.
import { safeText } from "../shell/safe-text.ts";
import type { SelfHealDiff, SelfHealPrepared, SelfHealVerified } from "./host.ts";
import { isRecord } from "../../kit/src/decode.ts";
import { plural } from "../../kit/src/format.ts";
import { MAX_CHECK_TITLE, checkProblem, type CheckDraft } from "./self-improvement-model.ts";

export type IncidentStatus = "new" | "fixing" | "proposed" | "ignored" | "needsHuman" | "fixed";
export type IncidentSource = "ui" | "log" | "crash" | "server";

export interface IncidentView {
  id: string;
  source: IncidentSource;
  category: string;
  message: string;
  stack: string[];
  environmental: string | null;
  firstSeen: number;
  lastSeen: number;
  count: number;
  attempts: number;
  status: IncidentStatus;
  note: string | null;
  /** Earlier fix attempts, oldest first (API 151; empty from an older core). */
  history: { at: number; text: string }[];
  /** Set on a `proposed` row only. */
  proposal: ProposalRef | null;
}

export interface ProposalRef {
  runId: string;
  branch: string;
  worktreePath: string;
  baseCommit: string;
}

/** One fix proposal: a run's worktree and the incidents it fixes. */
export interface ProposalView {
  runId: string;
  worktreePath: string;
  incidentIds: string[];
  notes: string[];
}

const BRANCH = /^self-heal\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const COMMIT = /^[0-9a-f]{40,64}$/;

function decodeProposal(v: unknown): ProposalRef | null {
  if (!isRecord(v) || typeof v.branch !== "string" || typeof v.worktreePath !== "string" || typeof v.baseCommit !== "string") return null;
  const m = BRANCH.exec(v.branch);
  return m && COMMIT.test(v.baseCommit) ? { runId: m[1], branch: v.branch, worktreePath: safeText(v.worktreePath, 1024), baseCommit: v.baseCommit } : null;
}

export const STATUS_TEXT: Readonly<Record<IncidentStatus, string>> = {
  new: "New",
  fixing: "Fixing",
  proposed: "Fix proposed",
  ignored: "Ignored",
  needsHuman: "Needs you",
  fixed: "Fixed",
};

export const SOURCE_TEXT: Readonly<Record<IncidentSource, string>> = { ui: "App", log: "Core log", crash: "Crash", server: "Core" };

const STATUSES: ReadonlySet<string> = new Set(Object.keys(STATUS_TEXT));
const SOURCES: ReadonlySet<string> = new Set(Object.keys(SOURCE_TEXT));
const ID = /^[0-9a-f]{16}$/;
const nat = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
const decodeHistory = (v: unknown): { at: number; text: string }[] =>
  (Array.isArray(v) ? v.slice(-4) : []).flatMap((h) => {
    const r = h as Record<string, unknown> | null;
    const at = nat(r?.at);
    return at !== null && typeof r?.text === "string" ? [{ at, text: r.text.split("\n").slice(0, 60).map((l) => safeText(l, 500)).join("\n") }] : [];
  });

export function decodeIncidents(raw: unknown): IncidentView[] {
  const list = raw && typeof raw === "object" ? (raw as { incidents?: unknown }).incidents : undefined;
  if (!Array.isArray(list)) return [];
  const out: IncidentView[] = [];
  for (const it of list.slice(0, 200)) {
    if (!it || typeof it !== "object") continue;
    const o = it as Record<string, unknown>;
    const firstSeen = nat(o.firstSeen);
    const lastSeen = nat(o.lastSeen);
    const count = nat(o.count);
    const attempts = nat(o.attempts);
    if (typeof o.id !== "string" || !ID.test(o.id) || typeof o.source !== "string" || !SOURCES.has(o.source)) continue;
    if (typeof o.status !== "string" || !STATUSES.has(o.status)) continue;
    if (firstSeen === null || lastSeen === null || count === null || attempts === null) continue;
    out.push({
      id: o.id,
      source: o.source as IncidentSource,
      status: o.status as IncidentStatus,
      category: safeText(o.category, 200),
      message: safeText(o.message, 2100),
      stack: typeof o.stack === "string" ? o.stack.split("\n").slice(0, 40).map((l) => safeText(l, 500)) : [],
      environmental: typeof o.environmental === "string" ? safeText(o.environmental, 40) : null,
      firstSeen,
      lastSeen,
      count,
      attempts,
      note: typeof o.note === "string" ? safeText(o.note, 600) : null,
      history: decodeHistory(o.history),
      proposal: o.status === "proposed" ? decodeProposal(o.proposal) : null,
    });
  }
  return out;
}

export function incidentSummary(list: readonly IncidentView[]): string {
  if (list.length === 0) return "No incidents recorded.";
  const env = list.filter((i) => i.environmental !== null).length;
  const n = `${list.length} incident${plural(list.length)}`;
  return env > 0 ? `${n}, ${env} environmental (not app bugs).` : `${n}.`;
}

/** The core's history entry for an applied fix that did not hold (extension/kb/incidents.mjs RECURRED_TEXT). */
const RECURRED_PREFIX = "it came back after the applied fix";

/**
 * Whether the fix loop works: applied fixes that still hold, incidents whose applied fix did not hold, and incidents
 * given to a person. null while there is nothing to say (no fix was ever applied and none is stuck).
 */
export function fixOutcomeSummary(list: readonly IncidentView[]): string | null {
  const held = list.filter((i) => i.status === "fixed").length;
  const cameBack = list.filter((i) => i.history.some((h) => h.text.startsWith(RECURRED_PREFIX))).length;
  const stuck = list.filter((i) => i.status === "needsHuman").length;
  if (held + cameBack + stuck === 0) return null;
  const parts = [`${held} fix${plural(held, "", "es")} held`];
  if (cameBack > 0) parts.push(`${cameBack} came back after a fix`);
  if (stuck > 0) parts.push(`${stuck} need${stuck === 1 ? "s" : ""} a person`);
  return `Fix results: ${parts.join(", ")}.`;
}

/** The warning shown when a fix changes code but no test: nothing then proves the problem is gone or stops its return. */
export function noTestWarning(files: readonly string[]): string | null {
  if (files.length === 0 || files.some(isTestFile)) return null;
  return "This fix adds or changes no test, so nothing proves the problem is gone or would catch it coming back.";
}

export function proposalsOf(list: readonly IncidentView[]): ProposalView[] {
  const by = new Map<string, ProposalView>();
  for (const i of list) {
    if (i.status !== "proposed" || !i.proposal) continue;
    const p = by.get(i.proposal.runId) ?? { runId: i.proposal.runId, worktreePath: i.proposal.worktreePath, incidentIds: [], notes: [] };
    p.incidentIds.push(i.id);
    if (i.note) p.notes.push(i.note);
    by.set(p.runId, p);
  }
  return [...by.values()];
}

export function decodePrepared(raw: unknown): SelfHealPrepared | null {
  if (!isRecord(raw)) return null;
  const { mainRepo, worktreePath, branch, baseCommit } = raw;
  if (typeof mainRepo !== "string" || !mainRepo || typeof worktreePath !== "string" || !worktreePath) return null;
  if (typeof branch !== "string" || !BRANCH.test(branch) || typeof baseCommit !== "string" || !COMMIT.test(baseCommit)) return null;
  return { mainRepo, worktreePath, branch, baseCommit };
}

export function decodeVerified(raw: unknown): SelfHealVerified | null {
  if (!isRecord(raw) || typeof raw.batch !== "string" || typeof raw.passed !== "boolean" || typeof raw.timedOut !== "boolean" || typeof raw.hasChanges !== "boolean") return null;
  return {
    batch: raw.batch.slice(0, 1_048_576),
    passed: raw.passed,
    timedOut: raw.timedOut,
    hasChanges: raw.hasChanges,
    reverted: Array.isArray(raw.reverted) ? raw.reverted.filter((p): p is string => typeof p === "string").slice(0, 100) : [],
    output: typeof raw.output === "string" ? raw.output.slice(-4000) : "",
  };
}

// Bidi and zero-width marks could make a reviewed line read differently from what applies: they show as U+FFFD.
const HIDDEN = /[​-‏‪-‮⁦-⁩﻿]/g;

export function decodeDiff(raw: unknown): SelfHealDiff | null {
  if (!isRecord(raw) || typeof raw.text !== "string" || typeof raw.truncated !== "boolean" || typeof raw.patchId !== "string" || !/^[0-9a-f]{64}$/.test(raw.patchId)) return null;
  const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((f): f is string => typeof f === "string" && f.length > 0 && f.length <= 400).slice(0, 100) : []);
  return { text: raw.text.replace(HIDDEN, "�"), truncated: raw.truncated, patchId: raw.patchId, files: names(raw.files), existingTests: names(raw.existingTests) };
}

/** The warning shown above the diff when the fix changes existing tests (an older host sends no list: no warning). */
export function existingTestsWarning(files: readonly string[]): string | null {
  if (files.length === 0) return null;
  const shown = files.slice(0, 10).join(", ");
  const more = files.length > 10 ? ` and ${files.length - 10} more` : "";
  return `This fix changes existing tests: ${shown}${more}. Check that it does not weaken them.`;
}

/** Test files are allowed to change (a fix often needs it) but must be called out in the review. */
export function isTestFile(path: string): boolean {
  const p = path.replaceAll("\\", "/");
  return /(^|\/)(tests?|__tests__)\//.test(p) || /\.(test|spec)\.[^/]+$/.test(p) || /_tests?\.[^/]+$/.test(p);
}

/** The command that runs one test file from the repo root (where the Loop's verify commands run), or null. */
export function testCommandFor(path: string): string | null {
  if (/[^A-Za-z0-9._/@-]/.test(path) || path.includes("..")) return null;
  const ext = /^extension\/(tests\/[^/]+\.test\.mjs)$/.exec(path);
  if (ext) return `cd extension && node --test ${ext[1]}`;
  const ui = /^ui\/screens\/(?:[^/]+\/)*tests\/[^/]+\.test\.(?:mjs|ts)$/.test(path);
  if (ui) return `cd desktop && node --test --experimental-strip-types ../${path}`;
  const desk = /^desktop\/(scripts\/[^/]+\.test\.mjs)$/.exec(path);
  if (desk) return `cd desktop && node --test --experimental-strip-types ${desk[1]}`;
  if (/^scripts\/[^/]+\.test\.mjs$/.test(path)) return `node --test ${path}`;
  return null;
}

/**
 * The regression check a Self-Heal fix earns: its test files' commands (up to three), named after the first incident.
 * Null when no changed file is a runnable test or the draft would not save.
 */
export function regressionDraftFor(files: readonly string[], incidents: readonly { message: string; category: string }[], now = new Date()): CheckDraft | null {
  const commands = files.flatMap((f) => { const c = testCommandFor(f); return c ? [c] : []; }).slice(0, 3);
  if (commands.length === 0) return null;
  const first = incidents[0];
  const line = first?.message.split("\n")[0].trim() ?? "";
  const title = line ? `Self-Heal: ${line}`.slice(0, MAX_CHECK_TITLE).trimEnd() : "Self-Heal fix test";
  const day = now.toISOString().slice(0, 10);
  const from = first?.category ? ` (${first.category})` : "";
  const draft = { title, verify: commands.join(" && "), why: `Added after a Self-Heal fix on ${day}${from}. It must pass while that bug stays fixed.` };
  return checkProblem(draft) === null ? draft : null;
}
