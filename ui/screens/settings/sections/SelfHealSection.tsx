// Settings → Self-Heal (debug desktop builds only). Plan A: the incidents the app recorded, most recent first, with
// Ignore, Refresh and Clear all. Plan B: Try to fix (one manual agent run in a git worktree of the source checkout,
// then make test and make regression there) and the proposals it leaves: Review the diff, Apply it to the checkout (never a commit)
// or Discard it. Text is shown as text, never run or sent.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useEnv } from "../context.tsx";
import { ApiError, call } from "../core-api.ts";
import type { SelfHealDiff } from "../host.ts";
import { createHostFs } from "../../explorer/fs.ts";
import { addRegressionCheck, type CheckDraft } from "../self-improvement-model.ts";
import { Button, ErrorText } from "../ui.tsx";
import { StatusBanner } from "@llmide/ui-kit";
import { isSourceCheckout } from "../../shell/self-heal-host.ts";
import { SOURCE_TEXT, STATUS_TEXT, decodeIncidents, existingTestsWarning, fixOutcomeSummary, incidentSummary, isTestFile, noTestWarning, proposalsOf, regressionDraftFor, type IncidentView } from "../self-heal-model.ts";
import { AppliedNotRecorded, COST_TEXT, STEP_TEXT, finishProposal, resetSelfHealRun, runSelfHealFix, type RunStep } from "../self-heal-run.ts";
import SelfHealAutoControls from "./SelfHealAutoControls.tsx";
import { autoRunInProgress, subscribeAutoRun } from "../self-heal-auto.ts";
import { plural } from "../../../kit/src/format.ts";

const BASE = "/kb/self-heal/incidents";
const why = (e: unknown): string => (e instanceof ApiError ? e.code : e instanceof Error ? e.message : String(e)).slice(0, 300);

export default function SelfHealSection() {
  const { client, host } = useEnv();
  const sh = host.selfHeal;
  const [items, setItems] = useState<IncidentView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState<string | null>(null);
  const [step, setStep] = useState<RunStep | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [stuckRun, setStuckRun] = useState<string | null>(null);
  const [review, setReview] = useState<(SelfHealDiff & { runId: string }) | null>(null);
  // A run whose patch is in the checkout but whose record failed: Apply only records it, Discard is refused.
  const [appliedRun, setAppliedRun] = useState<string | null>(null);
  // After an applied fix that changed a test: the regression check it earns, offered until kept or dismissed.
  const [offer, setOffer] = useState<CheckDraft | null>(null);
  const [offerNote, setOfferNote] = useState<string | null>(null);
  const fs = useMemo(() => createHostFs(), []);
  // The daily automatic run in progress: Try to fix would collide with it and Reset would delete its worktree.
  const autoRunning = useSyncExternalStore(subscribeAutoRun, autoRunInProgress, () => false);
  const load = useCallback(async () => {
    try {
      setItems(decodeIncidents(await call(client, "GET", BASE)));
      setError(null);
    } catch {
      setError("Could not read the incidents. Check that the backend is running and you are signed in.");
    }
  }, [client]);
  useEffect(() => {
    void load();
  }, [load]);
  const act = async (method: "POST" | "DELETE", path: string) => {
    setBusy(true);
    try {
      await call(client, method, path);
      await load();
    } catch (e) {
      setError(`That did not work: ${why(e)}`);
    } finally {
      setBusy(false);
      setArmed(null);
    }
  };
  const tryFix = async () => {
    if (!sh) return;
    setBusy(true);
    setResult(null);
    setError(null);
    setStuckRun(null);
    setOffer(null);
    setOfferNote(null);
    try {
      setResult((await runSelfHealFix(client, sh, setStep)).message);
    } catch (e) {
      if (e instanceof ApiError && e.code === "RUN_ACTIVE" && typeof e.details?.runId === "string") setStuckRun(e.details.runId);
      setError(`Try to fix did not start: ${why(e)}`);
    } finally {
      setStep(null);
      setBusy(false);
      await load();
    }
  };
  const keepCheck = async () => {
    if (!offer) return;
    setBusy(true);
    setOfferNote(null);
    try {
      const root = (await host.projectMemory?.())?.root ?? null;
      const claim = () => (root ? call(client, "POST", "/kb/agent/self-improvement/claim", { workspaceRoot: root }) : Promise.resolve());
      const path = await addRegressionCheck(fs, offer, claim);
      setOffer(null);
      setOfferNote(`Saved as a regression check: ${path}`);
    } catch (e) {
      setOfferNote(`Could not save the regression check: ${why(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const reset = async () => {
    if (!sh || !stuckRun) return;
    setBusy(true);
    try {
      await resetSelfHealRun(client, sh, stuckRun);
      setStuckRun(null);
      setError(null);
    } catch (e) {
      setError(`Reset did not work: ${why(e)}`);
    } finally {
      setBusy(false);
      await load();
    }
  };
  const openReview = async (runId: string) => {
    if (!sh) return;
    setBusy(true);
    try {
      setReview({ runId, ...(await sh.diff(runId)) });
    } catch (e) {
      setError(`Could not read the proposal: ${why(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const resolve = async (kind: "apply" | "discard", runId: string) => {
    if (!sh) return;
    setBusy(true);
    try {
      const { drifted } = await finishProposal(client, sh, kind, runId, review?.runId === runId ? review.patchId : null, appliedRun === runId);
      setAppliedRun(null);
      setResult(kind === "apply"
        ? drifted
          ? "Applied to your checkout, not committed. Your checkout had changed since this fix was checked (new commits or other uncommitted edits), so run make regression before you commit."
          : "Applied to your checkout, not committed. Review and commit it in Source Control."
        : "Proposal discarded.");
      if (kind === "apply") {
        const draft = regressionDraftFor(review?.runId === runId ? review.files : [], (items ?? []).filter((i) => i.proposal?.runId === runId));
        // The check runs in the open project's folder; it is only meaningful when that is the checkout the fix went into.
        const open = draft ? (await host.projectMemory?.().catch(() => null))?.root ?? null : null;
        const source = draft ? await sh.source().catch(() => null) : null;
        setOffer(draft && open && isSourceCheckout(open, source) ? draft : null);
        setOfferNote(null);
      }
      setReview(null);
    } catch (e) {
      if (e instanceof AppliedNotRecorded) setAppliedRun(runId);
      setError(e instanceof AppliedNotRecorded ? e.message : `${kind === "apply" ? "Apply" : "Discard"} did not work: ${why(e)}`);
    } finally {
      setArmed(null);
      setBusy(false);
      await load();
    }
  };
  const confirm = (key: string, label: string, run: () => void, tone: "primary" | "danger", disabled = false) =>
    armed === key ? (
      <Button tone={tone} disabled={busy} onClick={run}>{`Confirm: ${label}`}</Button>
    ) : (
      <Button tone={tone} disabled={busy || disabled} onClick={() => setArmed(key)}>{`${label}...`}</Button>
    );
  const busyRow = (i: IncidentView) => i.status === "fixing" || i.status === "proposed";
  const proposals = items ? proposalsOf(items) : [];
  const fixable = items !== null && items.some((i) => i.status === "new" && i.environmental === null);
  const canFix = !busy && !autoRunning && fixable;
  const noFixReason = items === null || busy || autoRunning ? null
    : items.some((i) => i.status === "new") ? "Try to fix is off: the new incidents look like environment problems (network, permissions, missing tools), not code."
    : "Try to fix is off: there are no new incidents.";

  return (
    <div className="st-stack">
      <p className="st-hint">{COST_TEXT}</p>
      <div className="st-row">
        {sh ? <Button tone="primary" disabled={!canFix} onClick={() => void tryFix()}>Try to fix</Button> : null}
        <Button disabled={busy} onClick={() => void load()}>Refresh</Button>
        {confirm("clear", "Clear all", () => void act("DELETE", BASE), "danger", !items || items.length === 0)}
      </div>
      {sh ? null : <p className="st-hint">Try to fix needs the desktop app.</p>}
      {sh && !fixable && noFixReason ? <p className="st-hint">{noFixReason}</p> : null}
      {armed === "clear" ? <p className="st-hint">Incidents being fixed or with a proposal are kept.</p> : null}
      {sh ? <SelfHealAutoControls /> : null}
      {step ? <p className="st-hint" role="status">{STEP_TEXT[step]}</p> : null}
      {result ? <p className="st-hint" role="status">{result}</p> : null}
      {offer ? (
        <div className="st-note" aria-label="Regression check offer">
          <StatusBanner severity="info" message="This fix changed a test. Keep it as a Loop regression check, so every Regression sweep re-runs it and the fixed problem cannot quietly come back." />
          <p className="st-label">{offer.title}</p>
          <p className="st-hint"><code>{offer.verify}</code></p>
          <div className="st-row">
            <Button tone="primary" disabled={busy} onClick={() => void keepCheck()}>Keep as regression check</Button>
            <Button disabled={busy} onClick={() => setOffer(null)}>No thanks</Button>
          </div>
        </div>
      ) : null}
      {offerNote ? <p className="st-hint" role="status">{offerNote}</p> : null}
      {autoRunning ? <p className="st-hint" role="status">The daily automatic run is in progress. Try to fix is available again when it ends.</p> : null}
      {stuckRun ? <Button disabled={busy || autoRunning} onClick={() => void reset()}>Reset the interrupted run</Button> : null}
      <ErrorText text={error} />
      {proposals.length > 0 ? (
        <section className="st-stack" aria-label="Proposed fixes">
          {proposals.map((p) => (
            <div key={p.runId} className="st-note">
              <p className="st-label">Fix proposed for {p.incidentIds.length} incident{plural(p.incidentIds.length)}</p>
              {p.notes.map((n, k) => <p key={k}>{n}</p>)}
              <div className="st-row">
                <Button disabled={busy} onClick={() => void openReview(p.runId)}>Review fix</Button>
                {confirm(`discard:${p.runId}`, "Discard", () => void resolve("discard", p.runId), "danger")}
              </div>
              {review?.runId === p.runId ? (
                <>
                  {review.files.length > 0 && <ul className="sh-files" aria-label="Files in this proposal">{review.files.map((f) => <li key={f}><code>{f}</code>{isTestFile(f) ? <span className="sh-test-flag" role="note">test changed — check it was not weakened</span> : null}</li>)}</ul>}
                  {existingTestsWarning(review.existingTests) ? <StatusBanner severity="warning" message={existingTestsWarning(review.existingTests)} /> : null}
                  {noTestWarning(review.files) ? <StatusBanner severity="warning" message={noTestWarning(review.files)} /> : null}
                  <pre aria-label="Proposed diff">{review.text || "(no changes)"}</pre>
                  {review.truncated ? <p className="st-hint">The diff is too long to show here. Review it in {p.worktreePath} and apply it by hand.</p> : null}
                  {confirm(`apply:${p.runId}`, "Apply to my checkout", () => void resolve("apply", p.runId), "primary", review.text === "" || review.truncated)}
                </>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}
      <p className="st-hint" role="status">{items === null ? "Loading incidents..." : incidentSummary(items)}</p>
      {items && fixOutcomeSummary(items) ? <p className="st-hint" data-testid="self-heal-outcomes">{fixOutcomeSummary(items)}</p> : null}
      {items && items.length > 0 ? (
        <ul className="st-stack" aria-label="Incidents">
          {items.map((i) => (
            <li key={i.id}>
              <p className="st-label">
                {SOURCE_TEXT[i.source]} · {i.category} · {STATUS_TEXT[i.status]}
                {i.environmental ? ` · environmental (${i.environmental})` : ""}
                {i.attempts > 0 ? ` · ${i.attempts} attempt${plural(i.attempts)}` : ""}
              </p>
              <p>{i.message}</p>
              {i.note ? <p className="st-hint">{i.note}</p> : null}
              <p className="st-hint">Seen {i.count} time{plural(i.count)}, last {new Date(i.lastSeen).toLocaleString()}</p>
              {i.history.length > 0 ? (
                <details>
                  <summary>Earlier attempts ({i.history.length})</summary>
                  <pre>{i.history.map((h) => `${new Date(h.at).toLocaleString()}  ${h.text}`).join("\n\n")}</pre>
                </details>
              ) : null}
              {i.stack.length > 0 ? (
                <details>
                  <summary>Stack</summary>
                  <pre>{i.stack.join("\n")}</pre>
                </details>
              ) : null}
              {i.status !== "ignored" && !busyRow(i) ? (
                <Button disabled={busy} onClick={() => void act("POST", `${BASE}/${i.id}/ignore`)}>Ignore</Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
