// Review, Ship and Discard for a finished Factory run (spec A4). The diff is the run's worktree against HEAD with
// .factory/ excluded (host loop_worktree_diff). Ship is the one human approval: the core route POST /kb/loop/ship
// commits, scans for secrets, pushes and opens a DRAFT pull/merge request. Discard removes the worktree and branch.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { StatusBanner } from "@llmide/ui-kit";
import { withShipLock } from "./ship-lock.ts";
import type { FsApi } from "../../explorer/fs";
import { displayText } from "../../explorer/scm/model";
import { invokeHost } from "../../shell/host";
import { shellBus } from "../../shell/bus";
import { core } from "../../shell/runtime";
import { readRepoConfig } from "../../settings/repo-config.ts";
import type { WorkItem } from "./factory.ts";
import { sensitiveChangedFiles } from "./protected.ts";
import { decodeWorktreeDiff, decodeWorktreeStatus, diffLineKind, discardWarning, reviewedPatchIdWarning, shipBlockedReason, shipCopy, shipRequest, shipState, shipTarget, splitDiffByFile, stepReviewLead, type ShipResult, type WorktreeDiff, type WorktreeStatus } from "./ship-model.ts";
import type { RunInfo } from "./worktree-run.ts";
import { plural } from "../../../kit/src/format.ts";

const PREVIEW_LINES = 400;

export interface ShipPanelProps {
  info: RunInfo;
  item: WorkItem;
  /** The diff the run end already read; when set the panel does not re-read on mount (the past-run path omits it). */
  initialDiff?: WorktreeDiff;
  /** Ship is offered only after a passed run; Discard always. */
  passed: boolean;
  /** The patch id the passing Review read (the run record's diffSummary.patchId), if that run recorded one. */
  reviewedPatchId?: string | null;
  /** The provider of the open PR/MR the run record knows about, if any: Discard leaves it and the remote branch alone. */
  requestProvider?: "github" | "gitlab" | null;
  /** The loop name for a non-Factory run (Refactoring); omitted for the Factory. */
  processName?: string;
  /** A loop's own branch (shared by all its runs): Discard says so and removes that one branch. */
  branchDiscard?: boolean;
  /** The loop's previous MR, when this branch restarted after it merged (see the ship route's `mergedMr`). */
  mergedMr?: string | null;
  /** Step reviews left open on the run (the runner's note): the MR body opens with the same warning the automatic MR has. */
  stepReviewNote?: string;
  fs: Pick<FsApi, "read" | "gitStatus">;
  /** Project-relative folder of the run's worktree: `system/loop-worktrees/<run id>`. */
  runPrefix: string;
  onShipped(result: { provider: "github" | "gitlab"; url: string; commit: string; reused: boolean; secretOverride?: { rule: string; file: string | null; line: number | null; at: string } | null }): void;
  onDiscarded(): void;
  onClose(): void;
}

export function ShipPanel({ info, item, initialDiff, passed, reviewedPatchId = null, requestProvider = null, processName, branchDiscard = false, mergedMr = null, stepReviewNote, fs, runPrefix, onShipped, onDiscarded, onClose }: ShipPanelProps): ReactNode {
  const [diff, setDiff] = useState<WorktreeDiff | null>(initialDiff ?? null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [review, setReview] = useState("");
  const [base, setBase] = useState("main");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [split, setSplit] = useState(false);
  const edited = useRef(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const lastOpener = useRef<HTMLElement | null>(null);
  const [busy, setBusy] = useState(false);
  // In-app confirm bar. `window.confirm` is not used anywhere in this app and is unreliable in the Tauri webview.
  const [confirming, setConfirming] = useState<"ship" | "discard" | "anyway" | null>(null);
  const [secretHit, setSecretHit] = useState<{ rule: string | null; file: string | null; line: number | null; hits: { rule: string; file: string | null; line: number }[]; total: number } | null>(null);
  const [shippedUrl, setShippedUrl] = useState<string | null>(null);
  const [message, setMessage] = useState<{ severity: "info" | "warning" | "error"; text: string } | null>(null);
  const [discardStatus, setDiscardStatus] = useState<WorktreeStatus | null>(null);
  const [readingDiscard, setReadingDiscard] = useState(false);
  const config = useMemo(() => readRepoConfig(), []);
  const target = shipTarget(info, config);
  const blocked = target ? shipBlockedReason(config, target.provider) : "This repository is not in Settings → Repositories (with its clone folder), so it cannot be shipped from here.";
  const kind = target?.provider === "gitlab" ? "draft merge request" : "draft pull request";
  const staleReview = reviewedPatchIdWarning(reviewedPatchId, diff?.patchId ?? null);

  useEffect(() => {
    if (!target || diff === null) return;
    const req = shipRequest(info, item, { provider: target.provider, slug: target.slug, base: base.trim() || "main" }, review, diff.patchId, processName);
    // The lead goes into the editable description, so the reviewer sees and can edit it before Ship sends it.
    const lead = stepReviewLead(stepReviewNote);
    if (!edited.current) { setTitle(req.title); setBody(lead ? `${lead}\n\n${req.body}` : req.body); }
  }, [target, diff, info, item, review, base, processName, stepReviewNote]);

  useEffect(() => {
    if (!confirming) { (lastOpener.current ?? opener.current)?.focus(); return; }
    const first = confirmRef.current?.querySelector<HTMLElement>("button");
    first?.focus();
  }, [confirming]);

  const reloadDiff = async () => {
    try {
      setDiff(decodeWorktreeDiff(await invokeHost<unknown>("loop_worktree_diff", { runId: info.runId })));
      setDiffError(null);
      setSecretHit(null);
    } catch (e) {
      setDiffError(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    let live = true;
    if (!initialDiff) {
      void invokeHost<unknown>("loop_worktree_diff", { runId: info.runId })
        .then((raw) => { if (live) setDiff(decodeWorktreeDiff(raw)); })
        .catch((e: unknown) => { if (live) setDiffError(e instanceof Error ? e.message : String(e)); });
    }
    void fs.read(`${runPrefix}/.factory/REVIEW.md`, 200_000)
      .then((r) => { if (live && r.status === "ok" && r.text) setReview(r.text); })
      .catch(() => undefined);
    // The project's own branch is the natural target only when the project root is the run's repo.
    if (info.repo === info.project) void fs.gitStatus().then((s) => { if (live && s.branch) setBase(s.branch); }).catch(() => undefined);
    // A clone under code/ targets its own checked-out branch (e.g. dev), as the automatic MR does.
    else void invokeHost<string | null>("loop_repo_branch", { runId: info.runId }).then((b) => { if (live && b) setBase(b); }).catch(() => undefined);
    return () => { live = false; };
  }, [fs, info.runId, info.repo, info.project, runPrefix, initialDiff]);

  const ship = async (allowSecret = false) => {
    if (!target || blocked || busy || !passed) return;
    const repo = { provider: target.provider, slug: target.slug, base: base.trim() };
    if (!repo.base) { setMessage({ severity: "warning", text: "Enter the target branch first." }); return; }
    setConfirming(null);
    setBusy(true);
    setMessage(null);
    let result: ShipResult;
    try {
      if (!diff?.patchId) throw Object.assign(new Error("the reviewed diff has no patch id"), { code: "diff_changed" });
      const baseReq = shipRequest(info, item, repo, review, diff.patchId, processName);
      if (!title.trim()) { setMessage({ severity: "warning", text: "Enter a title first." }); return; }
      const r = await withShipLock(info.runId, () => { throw Object.assign(new Error("this run's branch is already being shipped (Approve on the board or the run end)"), { code: "busy" }); }, () => core.request<{ url?: unknown; commit?: unknown; reused?: unknown; secretOverride?: unknown }>("/kb/loop/ship", { method: "POST", body: { ...baseReq, ...(mergedMr ? { mergedMr } : {}), title: title.trim(), body, ...(allowSecret ? { allowSecret: true } : {}) }, timeoutMs: 5 * 60_000 }));
      const so = r.secretOverride && typeof r.secretOverride === "object" ? r.secretOverride as Record<string, unknown> : null;
      const soHits = Array.isArray(so?.hits) ? so.hits.filter((h): h is { rule: string; file: string | null; line: number } => typeof h === "object" && h !== null && typeof (h as { rule?: unknown }).rule === "string").slice(0, 20) : [];
      result = { ok: true, url: typeof r.url === "string" ? r.url : "", commit: typeof r.commit === "string" ? r.commit : "", reused: r.reused === true, ...(so && typeof so.rule === "string" ? { secretOverride: { rule: so.rule, file: typeof so.file === "string" ? so.file : null, line: typeof so.line === "number" ? so.line : null, hits: soHits, total: typeof so.total === "number" ? so.total : soHits.length } } : {}) };
    } catch (e) {
      const code = typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : "error";
      const d = (e as { details?: Record<string, unknown> })?.details;
      const hits = Array.isArray(d?.hits) ? d.hits.filter((h): h is { rule: string; file: string | null; line: number } => typeof h === "object" && h !== null && typeof (h as { rule?: unknown }).rule === "string").slice(0, 20) : [];
      result = { ok: false, code, message: e instanceof Error ? e.message : "", ...(typeof d?.rule === "string" ? { rule: d.rule } : {}), ...(typeof d?.file === "string" ? { file: d.file } : {}), ...(typeof d?.line === "number" ? { line: d.line } : {}), hits, total: typeof d?.total === "number" ? d.total : hits.length };
    } finally {
      setBusy(false);
    }
    const state = shipState(result);
    if (state === "secret" && !result.ok) setSecretHit({ rule: result.rule ?? null, file: result.file ?? null, line: result.line ?? null, hits: result.hits ?? [], total: result.total ?? 1 });
    if (result.ok) setSecretHit(null);
    setMessage({ severity: state === "shipped" ? "info" : state === "secret" ? "error" : "warning", text: shipCopy(result) });
    // The worktree changed after the review: show the new diff before the user ships again.
    if (state === "changed") await reloadDiff();
    if (result.ok) {
      if (/^https:\/\//.test(result.url)) setShippedUrl(result.url);
      onShipped({ provider: target.provider, url: result.url, commit: result.commit, reused: result.reused, ...(result.secretOverride ? { secretOverride: { ...result.secretOverride, at: new Date().toISOString() } } : {}) });
    }
  };

  const openDiscard = () => {
    setConfirming("discard");
    setDiscardStatus(null);
    setReadingDiscard(true);
    void invokeHost<unknown>("loop_worktree_status", { runId: info.runId })
      .then((raw) => setDiscardStatus(decodeWorktreeStatus(raw)))
      .catch(() => setDiscardStatus(null))
      .finally(() => setReadingDiscard(false));
  };

  const discard = async () => {
    if (busy) return;
    setConfirming(null);
    setBusy(true);
    try {
      await invokeHost("loop_worktree_remove", { runId: info.runId });
      onDiscarded();
    } catch (e) {
      setMessage({ severity: "error", text: `The worktree could not be removed: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setBusy(false);
    }
  };

  const files = diff ? splitDiffByFile(diff.text) : [];
  const sensitive = diff ? sensitiveChangedFiles(diff.files) : [];
  return (
    <section className="loop-card loop-ship" aria-label="Review and ship" onKeyDown={(e) => { if (e.key === "Escape" && confirming) { e.stopPropagation(); setConfirming(null); } }}>
      <div className="loop-inline"><h2>REVIEW AND SHIP</h2><span className="loop-spacer" /><button type="button" className="loop-btn" disabled={busy} onClick={onClose}>Close</button></div>
      <p className="loop-native-hint">{displayText(item.title)} · branch <code>{info.branch}</code> · started from <code>{info.baseCommit.slice(0, 7)}</code></p>
      <p className="loop-native-hint" aria-label="Ship target">{target ? `${target.provider} · ${target.slug} · ${info.branch} → ${base.trim() || "main"}` : "No ship target configured"}</p>
      {message ? <StatusBanner severity={message.severity} message={message.text} onDismiss={() => setMessage(null)} /> : null}
      {diffError ? <StatusBanner severity="error" message={`The diff could not be read: ${diffError}`} /> : null}
      {!diff && !diffError ? <p className="loop-native-hint" role="status">Reading the diff…</p> : null}
      {diff && files.length === 0 ? <p className="loop-native-hint">No changes outside .factory/.</p> : null}
      <div className="loop-inline"><button type="button" className="loop-btn" onClick={() => setSplit((v) => !v)} aria-pressed={split}>{split ? "Unified view" : "Split view"}</button></div>
      <ul className="loop-ship-files">
        {files.map((f) => (
          <li key={f.path}>
            <details>
              <summary><code>{displayText(f.path)}</code> <span className="loop-native-hint">+{f.lines.filter((l) => diffLineKind(l) === "add").length} −{f.lines.filter((l) => diffLineKind(l) === "del").length}</span></summary>
              {f.lines.some((l) => diffLineKind(l) !== "del") ? <div className="loop-inline"><button type="button" className="loop-btn" onClick={() => shellBus.publish({ type: "open-file", path: `${runPrefix}/${f.path}` })}>Open in editor</button><span className="loop-native-hint">Editing changes the reviewed patch; Ship will need Review again.</span></div> : null}
              {split ? (
                <div className="loop-inline" aria-label={`Split diff of ${displayText(f.path)}`}>
                  <div><p className="loop-native-hint">Before</p><pre className="loop-diff" tabIndex={0} aria-label={`Before ${displayText(f.path)}`}>{f.lines.filter((l) => diffLineKind(l) !== "add").slice(0, PREVIEW_LINES).map((l, i) => <span key={i} className="loop-diff-line" data-kind={diffLineKind(l)}>{displayText(l) + "\n"}</span>)}</pre></div>
                  <div><p className="loop-native-hint">After</p><pre className="loop-diff" tabIndex={0} aria-label={`After ${displayText(f.path)}`}>{f.lines.filter((l) => diffLineKind(l) !== "del").slice(0, PREVIEW_LINES).map((l, i) => <span key={i} className="loop-diff-line" data-kind={diffLineKind(l)}>{displayText(l) + "\n"}</span>)}{f.lines.length > PREVIEW_LINES ? <span className="loop-diff-line" data-kind="hunk">{`… ${f.lines.length - PREVIEW_LINES} more lines\n`}</span> : null}</pre></div>
                </div>
              ) : (
                <pre className="loop-diff" tabIndex={0} aria-label={`Diff of ${displayText(f.path)}`}>
                  {f.lines.slice(0, PREVIEW_LINES).map((l, i) => <span key={i} className="loop-diff-line" data-kind={diffLineKind(l)}>{displayText(l) + "\n"}</span>)}
                  {f.lines.length > PREVIEW_LINES ? <span className="loop-diff-line" data-kind="hunk">{`… ${f.lines.length - PREVIEW_LINES} more lines\n`}</span> : null}
                </pre>
              )}
            </details>
          </li>
        ))}
      </ul>
      {diff?.truncated ? <p className="loop-warn">The diff is too large to show in full. Ship commits every change, including the part not shown.</p> : null}
      {staleReview ? <p className="loop-warn" role="alert">{staleReview}</p> : null}
      {!passed ? <p className="loop-native-hint">Ship is offered only after a passed run. You can still discard this worktree.</p> : null}
      {passed && blocked ? <p className="loop-warn">{blocked}</p> : null}
      <label className="loop-field"><span>Target branch</span><input value={base} disabled={busy} onChange={(e) => setBase(e.target.value)} /></label>
      {requestProvider ? <p className="loop-native-hint">The existing draft keeps its text.</p> : (
        <>
          <label className="loop-field"><span>Title</span><input value={title} maxLength={200} disabled={busy} onChange={(e) => { edited.current = true; setTitle(e.target.value); }} /></label>
          <label className="loop-field"><span>Description</span><textarea rows={4} maxLength={20000} value={body} disabled={busy} onChange={(e) => { edited.current = true; setBody(e.target.value); }} /></label>
        </>
      )}
      {sensitive.length > 0 ? (
        <div className="loop-warn" role="note" aria-label="Sensitive files changed">
          <p>Sensitive files changed — check these before shipping:</p>
          <ul>{sensitive.map((p) => <li key={p}><code>{displayText(p)}</code></li>)}</ul>
        </div>
      ) : null}
      {confirming === "ship" && target ? (
        <div className="loop-confirm" role="alertdialog" aria-label="Confirm ship" ref={confirmRef}>
          <p className="loop-warn">{`Ship ${info.branch} as a ${kind} to ${target.slug} (${target.provider}), into ${base.trim() || "(no target branch)"}? This commits the worktree changes (never .factory/), pushes ${info.branch} with your git credentials and opens a ${kind}. Nothing is merged.`}</p>
          <div className="loop-inline">
            <button type="button" className="loop-btn loop-btn-primary" disabled={busy} onClick={() => void ship()}>Confirm ship</button>
            <button type="button" className="loop-btn" disabled={busy} onClick={() => setConfirming(null)}>Cancel</button>
          </div>
        </div>
      ) : null}
      {confirming === "anyway" && secretHit ? (
        <div className="loop-confirm" role="alertdialog" aria-label="Confirm ship anyway" ref={confirmRef}>
          <p className="loop-warn">Ship anyway despite {secretHit.total} secret hit{plural(secretHit.total)}? This is logged in the run record. Remove them instead when possible.</p>
          <ul>{secretHit.hits.map((h, i) => <li key={i}><code>{h.rule}{h.file ? ` at ${h.file}${h.line ? `:${h.line}` : ""}` : ""}</code></li>)}</ul>
          <div className="loop-inline">
            <button type="button" className="loop-btn loop-btn-primary" disabled={busy} onClick={() => void ship(true)}>Ship anyway</button>
            <button type="button" className="loop-btn" disabled={busy} onClick={() => setConfirming(null)}>Cancel</button>
          </div>
        </div>
      ) : null}
      {confirming === "discard" ? (
        <div className="loop-confirm" role="alertdialog" aria-label="Confirm discard" ref={confirmRef}>
          <p className="loop-warn">{`${branchDiscard ? "Discard this loop's branch?" : "Discard this run?"} ${readingDiscard ? "Reading the worktree…" : discardWarning(discardStatus, requestProvider ? { provider: requestProvider } : null)}`}</p>
          <div className="loop-inline">
            <button type="button" className="loop-btn loop-btn-primary" disabled={busy || readingDiscard} onClick={() => void discard()}>Confirm discard</button>
            <button type="button" className="loop-btn" disabled={busy} onClick={() => setConfirming(null)}>Cancel</button>
          </div>
        </div>
      ) : null}
      <div className="loop-inline">
        <button type="button" className="loop-btn loop-btn-primary" disabled={busy || !passed || blocked !== null || !diff || !diff.patchId || staleReview !== null || files.length === 0} ref={opener} onClick={() => { lastOpener.current = opener.current; setConfirming("ship"); }}>{busy ? "Working…" : "Ship as draft…"}</button>
        {secretHit && secretHit.hits.length > 0 ? <button type="button" className="loop-btn" disabled={busy || !passed || blocked !== null || !diff || !diff.patchId || staleReview !== null || files.length === 0} onClick={(e) => { lastOpener.current = e.currentTarget; setConfirming("anyway"); }}>Ship anyway…</button> : null}
        {shippedUrl ? <button type="button" className="loop-btn" onClick={() => { void invokeHost("open_external_url", { url: shippedUrl }).catch(() => undefined); }}>Open {kind}</button> : null}
        <button type="button" className="loop-btn" disabled={busy} onClick={(e) => { lastOpener.current = e.currentTarget; openDiscard(); }}>{branchDiscard ? "Discard this loop's branch…" : "Discard…"}</button>
      </div>
    </section>
  );
}
