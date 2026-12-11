// One parked tool approval. Stateless about the decision (the panel owns I/O); local state is only the optional
// deny note and the batch review toggle. Tool arguments are untrusted: everything shown comes from buildPreview.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { PendingApproval } from "../state";
import { ArgsPreview } from "./ArgsPreview";
import { DWELL_MS, counterText, nextFocusIndex, routeCardKey, type CardUi, type KeyEventLike } from "./machine";
import { buildPreview, editStats } from "./preview";
import { classifyApproval, toolTitle } from "./risk";
import { describeRule } from "./rules";
import { sanitizeText } from "./sanitize";

export type ToolAction = "allow" | "deny" | "always-allow";

export interface ApprovalCardProps {
  approval: PendingApproval;
  ui: CardUi | undefined;
  /** The workspace root THE TURN was sent with (not the project open now): rules are scoped to it and paths are checked against it. */
  projectRoot: string | null;
  position: number;
  total: number;
  /** Requests that can be allowed together with this one (empty = no batch offered). */
  batch: PendingApproval[];
  /** The turn is not running (stopping or over): nothing can be answered. */
  turnClosed: boolean;
  onDecide: (action: ToolAction, feedback?: string) => void;
  onConfirmRule: (on: boolean) => void;
  /** Allow exactly the reviewed members, once each. */
  onBatch: (members: PendingApproval[]) => void;
  /** The batch review was opened: these members are now ON SCREEN, so each one's digest is recorded as shown. */
  onShowBatch?: (members: PendingApproval[]) => void;
  /** Open the batch review already (tests and restored views). */
  reviewedInitial?: PendingApproval[] | null;
  batchProgress: { done: number; total: number } | null;
  cardRef?: (el: HTMLElement | null) => void;
  /** Dwell before decisions are accepted (default DWELL_MS; 0 = immediately, for tests). */
  dwellMs?: number;
  /** No lasting rule can be saved from this card (a locked Controller run): allow once or deny only. */
  noRules?: boolean;
}

/** The Bash command being approved, when the call carries one. */
const commandOf = (a: PendingApproval): string | null => {
  const c = (a.args as { command?: unknown } | null | undefined)?.command;
  return typeof c === "string" ? c : null;
};

const FOCUSABLE = "button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex='0']";

export function ApprovalCard({ approval, ui, projectRoot, position, total, batch, turnClosed, onDecide, onConfirmRule, onBatch, onShowBatch, reviewedInitial = null, batchProgress, cardRef, dwellMs = DWELL_MS, noRules = false }: ApprovalCardProps) {
  const [note, setNote] = useState("");
  // The batch is frozen when the review opens: what is listed here is exactly what "Allow" decides, even if the queue grows meanwhile.
  const [reviewed, setReviewed] = useState<PendingApproval[] | null>(reviewedInitial);
  // The panel keys this card by request id, so every new head starts un-armed: see DWELL_MS.
  const [armed, setArmed] = useState(dwellMs <= 0);
  const [clicked, setClicked] = useState(false);
  useEffect(() => {
    if (armed) return;
    const t = setTimeout(() => setArmed(true), dwellMs);
    return () => clearTimeout(t);
  }, [armed, dwellMs]);
  const el = useRef<HTMLElement | null>(null);
  const risk = useMemo(() => classifyApproval(approval, projectRoot), [approval, projectRoot]);
  const preview = useMemo(() => buildPreview(approval), [approval]);
  const rule = useMemo(() => describeRule(approval.suggestion, risk, projectRoot, commandOf(approval)), [approval, risk, projectRoot]);
  const phase = ui?.phase ?? "idle";
  const locked = clicked || !armed || turnClosed || phase === "submitting" || phase === "expired" || batchProgress !== null;
  useEffect(() => { if (phase === "failed") setClicked(false); }, [phase]);
  const decide = (action: ToolAction, feedback?: string) => { if (locked || (noRules && action === "always-allow")) return; setClicked(true); onDecide(action, feedback); };
  const title = toolTitle(approval.toolName);
  const sessionRule = !noRules && rule.ok && rule.view.scope === "session" ? rule.view : null;
  const projectRule = !noRules && rule.ok && rule.view.scope === "project" ? rule.view : null;

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Tab" && el.current) {
      const items = Array.from(el.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      const i = nextFocusIndex(items.length, items.indexOf(document.activeElement as HTMLElement), e.shiftKey);
      if (i >= 0) { e.preventDefault(); items[i].focus(); }
      return;
    }
    routeCardKey(e as unknown as KeyEventLike, { armed, locked }, {
      allow: () => decide("allow"),
      deny: () => decide("deny", note),
      rule: () => { if (projectRule) onConfirmRule(true); },
      session: () => { if (sessionRule) onConfirmRule(true); },
      // Esc is the keyboard exit from the Tab cycle below; it must not decide (an accidental Esc is not a denial).
      release: () => { (document.activeElement as HTMLElement | null)?.blur(); },
    });
  };

  return (
    <section
      ref={(n) => { el.current = n; cardRef?.(n); }} className="appr-card" tabIndex={-1} onKeyDown={onKeyDown}
      role="group" aria-label={`Approval needed: ${title}`} aria-describedby={`appr-note-${approval.requestId}`}
      data-risk={risk.risk} data-destructive={risk.destructive} data-phase={phase}
    >
      <header className="appr-head">
        <h3 className="appr-title">{title}</h3>
        <span className="appr-badge" data-destructive={risk.destructive}>{risk.label}</span>
        <span className="chat-spacer" />
        <span className="chat-muted" aria-label={counterText(position, total)}>{position} of {total}</span>
      </header>
      {risk.path && <p className="appr-path" data-outside={risk.outsideProject}>{sanitizeText(risk.path, 1_000).text}{risk.outsideProject ? " (outside the open project)" : ""}</p>}
      {risk.reasons.length > 0 && <ul className="appr-reasons" aria-label="Why this needs your attention">{risk.reasons.map((r) => <li key={r}>This call {r}.</li>)}</ul>}
      <ArgsPreview preview={preview} />
      {ui?.error && <p role="alert" className="chat-error">{ui.error}{phase === "failed" ? " Nothing was allowed. Choose again to retry." : ""}</p>}

      {!noRules && ui?.confirmingRule && rule.ok && (
        <div role="group" aria-label="Confirm saved rule" className="appr-rule">
          <p><strong>This will save a rule.</strong> It lets the assistant do the following without asking:</p>
          <p className="appr-exact">{rule.view.exact}</p>
          <p className="chat-muted">{rule.view.scopeText} {rule.view.revoke}</p>
          <div className="appr-actions">
            <button type="button" className="chat-btn chat-primary" disabled={locked} onClick={() => decide("always-allow")}>Save rule and allow</button>
            <button type="button" className="chat-btn" disabled={locked} onClick={() => onConfirmRule(false)}>Back</button>
          </div>
        </div>
      )}

      {(noRules || !ui?.confirmingRule) && (
        <>
          <div className="appr-actions">
            <button type="button" className="chat-btn chat-primary" disabled={locked} aria-keyshortcuts="Alt+Y" title="Alt+Y" onClick={() => decide("allow")}>Allow once</button>
            {sessionRule && <button type="button" className="chat-btn" disabled={locked} aria-keyshortcuts="Alt+S" title="Alt+S" onClick={() => onConfirmRule(true)}>{sessionRule.button}</button>}
            {projectRule && <button type="button" className="chat-btn" disabled={locked} aria-keyshortcuts="Alt+A" title="Alt+A" onClick={() => onConfirmRule(true)}>{projectRule.button}</button>}
            <button type="button" className="chat-btn chat-danger" disabled={locked} aria-keyshortcuts="Alt+N" title="Alt+N" onClick={() => decide("deny", note)}>Deny</button>
          </div>
          <input className="chat-input appr-note-input" aria-label="Optional note to the assistant, sent with Deny" placeholder="Or tell it what to do instead, then Deny (optional)"
            value={note} maxLength={2000} disabled={locked} onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.repeat && note.trim() && !locked) { e.preventDefault(); decide("deny", note); } }} />
          {!rule.ok && approval.suggestion && <p className="chat-muted">{rule.reason}</p>}
        </>
      )}

      {batch.length > 0 && (
        <div className="appr-batch">
          {!reviewed ? (
            <button type="button" className="chat-link-btn" disabled={locked} onClick={() => { const snap = batch.slice(); onShowBatch?.(snap); setReviewed(snap); }}>Review {batch.length} similar edits together...</button>
          ) : (
            <div role="group" aria-label={`Allow ${reviewed.length} edits together`}>
              <p>Allow these {reviewed.length} edits once each. Every edit is listed below with its file and size, and each can be opened to read its diff. Each is checked against what was shown for it.</p>
              <p className="chat-muted">Paths are checked as text; links inside the project are resolved by the host when the edit is applied.{batch.length > reviewed.length ? ` ${batch.length - reviewed.length} more similar edits arrived after this list was opened and are not included.` : ""}</p>
              <ul className="appr-batch-list" aria-label="Files in this batch">
                {reviewed.map((b) => <BatchMember key={b.requestId} approval={b} projectRoot={projectRoot} stats={editStats(b.args)} />)}
              </ul>
              {batchProgress && <p role="status" aria-live="polite">Allowing {batchProgress.done} of {batchProgress.total}...</p>}
              <div className="appr-actions">
                <button type="button" className="chat-btn chat-primary" disabled={locked} onClick={() => onBatch(reviewed)}>Allow {reviewed.length} edits once</button>
                <button type="button" className="chat-btn" disabled={locked} onClick={() => setReviewed(null)}>Cancel</button>
              </div>
            </div>
          )}
        </div>
      )}
      <p id={`appr-note-${approval.requestId}`} className="chat-muted">
        {turnClosed ? "The turn is stopping; this request can no longer be answered." : phase === "expired" ? "Expired. This request can no longer be answered." : "Waiting for you. It is never allowed automatically, and a timeout only denies."}
      </p>
    </section>
  );
}

/** One member of a batch: file, size, and its full diff on request (built lazily, so 50 members stay cheap). */
function BatchMember({ approval, projectRoot, stats }: { approval: PendingApproval; projectRoot: string | null; stats: { removed: number; added: number; chars: number } }) {
  const [open, setOpen] = useState(false);
  const path = sanitizeText(classifyApproval(approval, projectRoot).path ?? approval.argsSummary ?? "(no path)", 300).text;
  return (
    <li className="appr-batch-member" data-batch-member={approval.requestId}>
      <span className="appr-path">{path}</span>{" "}
      <span className="chat-muted">{`+${stats.added}/-${stats.removed} lines, ${stats.chars} characters`}</span>{" "}
      <button type="button" className="chat-link-btn" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} the diff for ${path}`} onClick={() => setOpen(!open)}>{open ? "Hide diff" : "Show diff"}</button>
      {open && <ArgsPreview preview={buildPreview(approval)} />}
    </li>
  );
}
