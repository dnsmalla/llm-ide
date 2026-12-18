// Board columns, derived from stored facts every time the board is read. A column is never written anywhere.
import type { LiveRun, RunMode } from "#loop-core/run-manager.ts";
import { factoryRole } from "#loop-core/factory.ts";
import type { AutoShipKind } from "#loop-core/ship-model.ts";
import type { StepReviewCounts } from "#loop-core/issue-trail.ts";
import { decodeStepReviewNote, recordStepReviewNote } from "#loop-core/worktree-run.ts";
import { LOOPBACK_STOPPED_CODE } from "#loop-core/loopback.ts";
import { displayText } from "../../kit/src/format.ts";
import { isRecord } from "../../kit/src/decode.ts";

export type Column = "inbox" | "needsDecision" | "working" | "needsYou" | "readyToShip" | "shipped" | "done";

export interface ShipComment { author: string; body: string; at: string; /** Posted by an integration, not a person. */ bot?: boolean }
export interface ShipStatus { url: string; state: "open" | "merged" | "closed"; ci: "none" | "pending" | "success" | "failed"; ciSummary: string | null; /** Whether the provider says this can merge without conflicts; "unknown" while closed/merged or not yet computed. */ mergeable: "yes" | "no" | "unknown"; comments: ShipComment[]; /** The MR's commits, oldest first; absent when the provider list could not be read. */ commits?: { sha: string }[] }
export interface LoopbackFacts { rounds: number; maxRounds: number; reason: "tests" | "review" | "limit" | "nochange" | "baseline" | "protected"; findings: string }
/** The factory fields of one run record, as `decodeRunRecordFacts` reads them. */
export interface RunRecordFacts {
  runId: string; mode: RunMode; statusCode: string; needsDecision: string | null;
  ship: { provider: "github" | "gitlab"; url: string; /** The commit the loop pushed. */ commit?: string; secretOverride?: { rule: string; file: string | null; line: number | null; at: string; hits?: { rule: string; file: string | null; line: number }[]; total?: number } | null } | null;
  costUsd: number | null; durationSeconds: number | null;
  verdict: string | null;
  changed: { files: number; additions: number | null; deletions: number | null; truncated: boolean } | null;
  test: { command: string | null; ok: boolean | null } | null;
  failingStage: { name: string; error: string } | null;
  /** The last step the run reached (where it stopped or finished), or null. */
  lastStage?: string | null;
  readiness: string | null;
  /** The run passed without changing anything (its verdict says why): nothing to ship. */
  noChange?: boolean;
  /** Why the run did not open its draft MR by itself (auto-ship refused or failed), or null. */
  autoShipBlocked?: string | null;
  /** Step review verdict counts, or null when the record has none (older records never do). */
  stepReviews?: StepReviewCounts | null;
  /** Why and when a looping run stopped without an MR, or null (older records and runs that never looped back). */
  loopback?: LoopbackFacts | null;
  /** Set on a run held for a person (reviewMode human); null otherwise. */
  awaiting?: { held: "success" | "failed"; kind: AutoShipKind; failedStage: string | null; stepReviewNote?: string } | null;
  /** The step-review warning the run's MR carries (the held note, else the one its own step reviews imply), or undefined. */
  stepReviewNote?: string;
  /** A Human-mode run Plan ended with no-change: the finding, waiting for Approve close; null otherwise. */
  awaitingClose?: { finding: string } | null;
  /** Set once Approve close ran; null otherwise. */
  issueClosed?: { line: string; at: string } | null;
  reviewedPatchId: string | null; endedAt: string | null; entry: { id: string; startedAt: string } | null;
}

export interface ItemFacts { live: LiveRun | null; lastRecord: RunRecordFacts | null; worktreeExists: boolean; interrupted?: boolean; /** The run finished but its record is not on disk yet (the run manager holds it for a retry). */ recordPending?: boolean; /** Its record failed every try; the board offers "Retry record". */ recordStuck?: boolean; /** The step an interrupted run's marker names. */ interruptedStage?: string | null; ship: ShipStatus | null; shipStatusError: boolean; lastKnownColumn: Column | null }

export const COLUMNS: readonly Column[] = ["inbox", "needsDecision", "working", "needsYou", "readyToShip", "shipped", "done"];
export const COLUMN_LABELS: Readonly<Record<Column, string>> = { inbox: "Inbox", needsDecision: "Needs decision", working: "Working", needsYou: "Needs you", readyToShip: "Ready to ship", shipped: "Shipped", done: "Done" };
export const NOTE = {
  queued: "Queued", paused: "Paused", interrupted: "Interrupted", recordPending: "Record pending", recordStuck: "Record not written", intakeReady: "Intake ready",
  statusUnavailable: "status unavailable", ciFailed: "CI failed", newComments: "New review comments",
  ciFailedAndComments: "CI failed, new review comments", closedUnmerged: "Closed without merge", ciRunning: "CI running",
  failed: "Failed", stopped: "Stopped", error: "Error", blocked: "Blocked", notShipped: "Not shipped", noChange: "No change needed", awaitingReview: "Awaiting your review",
  conflict: "Merge conflict",
  continuingAutomatically: "Continuing automatically…", stoppedNoMr: "Stopped, no MR opened",
  awaitingClose: "Nothing to do: approve close", nothingToDo: "Nothing to do",
} as const;

const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const RUN_MODES: readonly string[] = ["full", "intakeOnly", "continue", "sendBack", "check", "rework", "humanReview"];

function httpsUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 2048) return null;
  try { return new URL(v).protocol === "https:" ? v : null; } catch { return null; }
}

/** The factory fields of one Loop run record (Phase A Task 12 + Task 2's `factoryMode`), or null for a non-factory record. */
export function decodeRunRecordFacts(raw: unknown, entry: { id: string; startedAt: string } | null = null): RunRecordFacts | null {
  if (!isRecord(raw) || !isRecord(raw.worktree)) return null;
  const runId = raw.worktree.runId;
  if (typeof runId !== "string" || !RUN_ID.test(runId)) return null;
  let ship: RunRecordFacts["ship"] = null;
  if (isRecord(raw.ship)) {
    const provider = raw.ship.provider;
    const url = httpsUrl(raw.ship.url);
    if ((provider === "github" || provider === "gitlab") && url) {
      const so = isRecord(raw.ship) && isRecord(raw.ship.secretOverride) && typeof raw.ship.secretOverride.rule === "string"
        ? { rule: raw.ship.secretOverride.rule, file: typeof raw.ship.secretOverride.file === "string" ? raw.ship.secretOverride.file : null, line: typeof raw.ship.secretOverride.line === "number" ? raw.ship.secretOverride.line : null, at: typeof raw.ship.secretOverride.at === "string" ? raw.ship.secretOverride.at : "" }
        : null;
      const commit = typeof raw.ship.commit === "string" && /^[0-9a-f]{40}$/.test(raw.ship.commit) ? raw.ship.commit : null;
      ship = { provider, url, ...(commit ? { commit } : {}), ...(so ? { secretOverride: so } : {}) };
    }
  }
  const mode = typeof raw.factoryMode === "string" && RUN_MODES.includes(raw.factoryMode) ? (raw.factoryMode as RunMode) : "full";
  const d = isRecord(raw.diffSummary) ? raw.diffSummary : null;
  const reviewedPatchId = typeof d?.patchId === "string" && /^[0-9a-f]{64}$/.test(d.patchId) ? d.patchId : null;
  const stages = Array.isArray(raw.stages) ? raw.stages.filter(isRecord) : [];
  const config = isRecord(raw.config) && Array.isArray(raw.config.stages) ? raw.config.stages.filter(isRecord) : [];
  const verifyConfig = config.find((st) => factoryRole(st as never) === "verify") ?? null;
  const verifyName = verifyConfig && typeof verifyConfig.name === "string" ? verifyConfig.name : null;
  const verify = verifyName ? [...stages].reverse().find((st) => st.stageName === verifyName) ?? null : null;
  const readiness = typeof raw.needsDecision === "string" && raw.needsDecision.trim() !== "" ? raw.needsDecision.slice(0, 2000) : null;
  const failed = raw.statusCode === "success" || readiness ? null : [...stages].reverse().find((st) => isRecord(st.run) && st.run.exitCode !== 0) ?? null;
  const changedFiles = Array.isArray(d?.files) ? d.files.filter((f): f is string => typeof f === "string").length : null;
  const stepReviewNote = recordStepReviewNote(raw);
  return {
    runId,
    mode,
    statusCode: typeof raw.statusCode === "string" ? raw.statusCode : "",
    needsDecision: typeof raw.needsDecision === "string" && raw.needsDecision.trim() !== "" ? raw.needsDecision.slice(0, 500) : null,
    ship,
    reviewedPatchId,
    costUsd: typeof raw.costUsd === "number" && Number.isFinite(raw.costUsd) ? raw.costUsd : Array.isArray(raw.stages) ? raw.stages.reduce((n, st) => n + (typeof st?.costUsd === "number" && Number.isFinite(st.costUsd) ? st.costUsd : 0), 0) : null,
    durationSeconds: typeof raw.durationSeconds === "number" && Number.isFinite(raw.durationSeconds) ? raw.durationSeconds : null,
    verdict: typeof raw.statusSummary === "string" && raw.statusSummary.trim() !== "" ? raw.statusSummary.slice(0, 500) : null,
    changed: changedFiles === null ? null : { files: changedFiles, additions: typeof d?.additions === "number" ? d.additions : null, deletions: typeof d?.deletions === "number" ? d.deletions : null, truncated: d?.truncated === true },
    test: verify ? { command: typeof verifyConfig?.command === "string" ? verifyConfig.command.slice(0, 300) : null, ok: isRecord(verify.run) ? verify.run.exitCode === 0 : null } : null,
    failingStage: failed && typeof failed.stageName === "string" ? { name: failed.stageName.slice(0, 120), error: displayText(typeof (failed.run as Record<string, unknown>)?.stdout === "string" ? ((failed.run as Record<string, unknown>).stdout as string) : "").split("\n").slice(0, 3).join("\n").slice(0, 600) } : null,
    lastStage: (() => { const n = stages.at(-1)?.stageName; return typeof n === "string" && n !== "" ? n.slice(0, 120) : null; })(),
    readiness,
    ...(raw.noChange === true ? { noChange: true } : {}),
    autoShipBlocked: isRecord(raw.autoShip) && typeof raw.autoShip.blocked === "string" && raw.autoShip.blocked.trim() !== "" ? displayText(raw.autoShip.blocked).slice(0, 300) : null,
    stepReviews: decodeStepReviewCounts(raw.stepReviews),
    awaiting: decodeAwaiting(raw.awaiting),
    awaitingClose: isRecord(raw.awaitingClose) && typeof raw.awaitingClose.finding === "string" ? { finding: raw.awaitingClose.finding.slice(0, 4000) } : null,
    issueClosed: isRecord(raw.issueClosed) && typeof raw.issueClosed.line === "string" && typeof raw.issueClosed.at === "string" ? { line: raw.issueClosed.line.slice(0, 300), at: raw.issueClosed.at } : null,
    ...(stepReviewNote ? { stepReviewNote } : {}),
    loopback: decodeLoopback(raw.loopback),
    endedAt: typeof raw.endedAt === "string" ? raw.endedAt : null,
    entry,
  };
}

/** Counts the verdicts of a record's `stepReviews`. Malformed entries are skipped, so a damaged entry never breaks the board. */
function decodeStepReviewCounts(v: unknown): StepReviewCounts | null {
  if (!Array.isArray(v)) return null;
  const counts: StepReviewCounts = { approved: 0, unresolved: 0, skipped: 0 };
  for (const entry of v) {
    if (!isRecord(entry)) continue;
    if (entry.verdict === "approve") counts.approved += 1;
    else if (entry.verdict === "unresolved") counts.unresolved += 1;
    else if (entry.verdict === "skipped") counts.skipped += 1;
  }
  return counts.approved + counts.unresolved + counts.skipped > 0 ? counts : null;
}

/** Anything malformed decodes to null so a damaged record never breaks the board. */
function decodeLoopback(v: unknown): LoopbackFacts | null {
  if (!isRecord(v)) return null;
  const { rounds, maxRounds, reason, findings } = v;
  if (typeof rounds !== "number" || !Number.isFinite(rounds) || typeof maxRounds !== "number" || !Number.isFinite(maxRounds)) return null;
  if (reason !== "tests" && reason !== "review" && reason !== "limit" && reason !== "nochange" && reason !== "baseline" && reason !== "protected") return null;
  // Findings are untrusted model/test output: cap them and strip control characters before the card renders them as text.
  return { rounds, maxRounds, reason, findings: typeof findings === "string" ? displayText(findings).slice(0, 4000) : "" };
}

const AWAITING_KINDS: readonly string[] = ["passed", "testsFailing", "reviewRejected", "incomplete"];
/** A malformed `awaiting` decodes to null so a damaged record never breaks the board. */
export function decodeAwaiting(v: unknown): RunRecordFacts["awaiting"] {
  if (!isRecord(v)) return null;
  if ((v.held !== "success" && v.held !== "failed") || typeof v.kind !== "string" || !AWAITING_KINDS.includes(v.kind)) return null;
  const stepReviewNote = decodeStepReviewNote(v.stepReviewNote);
  return { held: v.held, kind: v.kind as AutoShipKind, failedStage: typeof v.failedStage === "string" ? v.failedStage.slice(0, 120) : null, ...(stepReviewNote ? { stepReviewNote } : {}) };
}

function finishedNote(statusCode: string): string {
  if (statusCode === "aborted") return NOTE.stopped;
  if (statusCode === "error") return NOTE.error;
  if (statusCode.startsWith("blocked")) return NOTE.blocked;
  return NOTE.failed;
}

// NOTE: a run interrupted while an older record of the SAME run id exists (a send-back after a ship) is shown by that
// older record: the run manager writes no in-progress marker, so the journal's last finished record still decides.
/** The spec's column table. Order matters: live run, then no record, then the PR/MR, then the run result. */
export function columnFor(f: ItemFacts): { column: Column; note: string | null } {
  if (f.live) return { column: "working", note: f.live.state === "queued" ? (f.live.note === NOTE.continuingAutomatically ? NOTE.continuingAutomatically : NOTE.queued) : f.live.state === "paused" ? NOTE.paused : null };
  // A finished run whose record is still being written is not interrupted: Resume would start a second run on its worktree.
  if (f.recordPending) return f.recordStuck ? { column: "needsYou", note: NOTE.recordStuck } : { column: "needsYou", note: NOTE.recordPending };
  // A run marker with no live run means the app stopped mid-run, whatever older record exists.
  if (f.interrupted) return { column: "needsYou", note: NOTE.interrupted };
  const rec = f.lastRecord;
  // No finished record: a worktree left behind means the app stopped mid-run. It is never auto-deleted.
  if (!rec) return f.worktreeExists ? { column: "needsYou", note: NOTE.interrupted } : { column: "inbox", note: null };
  if (rec.ship) {
    // Unreachable provider or expired token: keep the last known column, never fall back to Inbox or Ready to ship.
    if (f.shipStatusError) return { column: f.lastKnownColumn ?? "shipped", note: NOTE.statusUnavailable };
    const s = f.ship;
    if (!s) return { column: f.lastKnownColumn ?? "shipped", note: null };
    if (s.state === "merged") return { column: "done", note: null };
    if (s.state === "closed") return { column: "needsYou", note: NOTE.closedUnmerged };
    // Nothing can merge while this holds, whatever CI or comments say, so it is checked first — including an MR that
    // already looked "shipped": another MR merging later can turn a clean one into a conflict at any later poll.
    if (s.mergeable === "no") return { column: "needsYou", note: NOTE.conflict };
    const ciFailed = s.ci === "failed";
    const hasComments = s.comments.length > 0;
    if (ciFailed && hasComments) return { column: "needsYou", note: NOTE.ciFailedAndComments };
    if (ciFailed) return { column: "needsYou", note: NOTE.ciFailed };
    if (hasComments) return { column: "needsYou", note: NOTE.newComments };
    return { column: "shipped", note: s.ci === "pending" ? NOTE.ciRunning : null };
  }
  if (rec.needsDecision !== null) return { column: "needsDecision", note: null };
  // Plan found nothing to do: closed (Auto, or after Approve close) is Done; a Human hold waits for Approve close.
  if (rec.statusCode === "no_change" || rec.issueClosed) return { column: "done", note: NOTE.nothingToDo };
  if (rec.statusCode === "awaiting_review" && rec.awaitingClose) return { column: "needsYou", note: NOTE.awaitingClose };
  // A looping run that spent its rounds ends here with no MR: a person decides, never a button that would ship it.
  if (rec.statusCode === LOOPBACK_STOPPED_CODE) return { column: "needsYou", note: NOTE.stoppedNoMr };
  // The run should have opened its MR but could not: a passed run keeps its Ship button, any other waits for a person.
  // Passed with nothing to change (the issue did not apply): finished, with the reason on the card, and no Ship button.
  if (rec.noChange && rec.statusCode === "success") return { column: "done", note: NOTE.noChange };
  if (rec.autoShipBlocked) return rec.statusCode === "success" ? { column: "readyToShip", note: NOTE.notShipped } : { column: "needsYou", note: NOTE.notShipped };
  // Held for a person (reviewMode human). An MR-blocked record keeps the branch above, which is checked first.
  if (rec.statusCode === "awaiting_review") return { column: "needsYou", note: NOTE.awaitingReview };
  if (rec.statusCode === "success") return rec.mode === "intakeOnly" ? { column: "inbox", note: NOTE.intakeReady } : { column: "readyToShip", note: null };
  return { column: "needsYou", note: finishedNote(rec.statusCode) };
}
