// Settings → Model routing → LLM updates (P5). The core finds new Claude models and Agent SDK releases and, on its own,
// compares each new model on a fixed task set. The user decides: Accept (a model goes on the chosen routing tier; an SDK
// release is installed the same way as Server & Backend, after the same typed confirm) or Dismiss. Nothing is applied
// before Accept.
import { useCallback, useEffect, useState } from "react";
import { useEnv, useModel, useStore } from "../context.tsx";
import { ApiError, call } from "../core-api.ts";
import { AgentSdkModel, SDK_TEXT, busyNote } from "../app-model.ts";
import { describeError } from "../errors.ts";
import { Button, ErrorText, TypedConfirm } from "../ui.tsx";
import { StatusBanner } from "@llmide/ui-kit";
import { KIND_TEXT, STATUS_TEXT, TEXT_TIERS, canEvaluate, decodeScan, decodeUpdates, evalSummary, isDecided, type LlmUpdate, type TextTier } from "../llm-updates-model.ts";
import { plural } from "../../../kit/src/format.ts";

const LIST = "/kb/llm-updates";
const POLL_MS = 30_000;
const DECIDED_CAP = 20;
// Evaluate refusals with a sentence of their own; EVAL_UNAVAILABLE is shown once for the page, not per row.
const EVAL_TEXT: Readonly<Record<string, string>> = {
  NOT_EVALUABLE: "This update cannot be evaluated.",
  EVAL_BUSY: "Another evaluation is running. Try again when it finishes.",
};

const codeOf = (e: unknown): string => (e instanceof ApiError ? e.code : "");

type Installed = { ok: true; note: string } | { ok: false; error: string };

/**
 * Installs the SDK release through the same update as Server & Backend. Only an install that went through counts as
 * accepted; anything else returns the reason and the caller leaves the update undecided so Accept can be retried.
 */
async function installSdk(sdk: AgentSdkModel): Promise<Installed> {
  await sdk.update();
  const { result, error, status } = sdk.getState();
  const busy = status?.busy ?? null;
  if (!result) return { ok: false, error: `The Agent SDK update did not start${error ? `: ${error}` : ""}. Update it under Server & Backend.` };
  if (!result.ok && busy && busy.total > 0) return { ok: false, error: busyNote(busy) };
  if (result.rolledBack) return { ok: false, error: "The Agent SDK update did not load and was rolled back." };
  if (!result.ok) return { ok: false, error: "The Agent SDK update did not run. Try again, or update it under Server & Backend." };
  // The same restart sentence as AgentSdkSection.
  const restart = result.restartNeeded ? ` ${busy && busy.total > 0 ? busyNote(busy) : SDK_TEXT.restartNote} Use Kill & Restart under Server & Backend to restart it.` : "";
  return { ok: true, note: `Accepted. The Agent SDK is updated${result.to ? ` to ${result.to}` : ""}.${restart}` };
}

export default function LlmUpdatesSection() {
  const { client } = useEnv();
  const sdk = useModel(() => new AgentSdkModel(client));
  const sdkStatus = useStore(sdk).status;
  const [items, setItems] = useState<LlmUpdate[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tiers, setTiers] = useState<Record<string, TextTier>>({});
  const [unavailable, setUnavailable] = useState(false);
  const [confirmSdk, setConfirmSdk] = useState<LlmUpdate | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(decodeUpdates(await call(client, "GET", LIST)));
      setError(null);
    } catch {
      setError("Could not read the LLM updates. Check that the backend is running and you are signed in.");
    }
  }, [client]);
  useEffect(() => {
    void load();
  }, [load]);
  // The SDK status says whether an SDK release can be installed here (remote or bundled backends cannot).
  useEffect(() => {
    void sdk.load(false);
  }, [sdk]);
  // While an evaluation runs, the list is read again every 30 s until none is left.
  const evaluating = items?.some((u) => u.status === "evaluating") ?? false;
  useEffect(() => {
    if (!evaluating) return undefined;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [evaluating, load]);

  // One action at a time; the list is read again whatever the outcome.
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await work();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
      await load();
    }
  };

  const checkNow = () => void run(async () => {
    const s = decodeScan(await call(client, "POST", `${LIST}/scan`));
    const found = s.created === 0 ? "No new models or SDK releases." : `${s.created} new update${plural(s.created)} found.`;
    setNote(s.errors.length > 0 ? `${found} Could not check ${s.errors.join(" or ")}.` : found);
  });

  const decide = (u: LlmUpdate, decision: "accept" | "dismiss") => void run(async () => {
    const url = `${LIST}/${encodeURIComponent(u.id)}/decide`;
    if (decision === "dismiss") {
      await call(client, "POST", url, { decision });
      setNote("Dismissed.");
    } else if (u.kind === "model") {
      const tier = tiers[u.id] ?? "standard";
      await call(client, "POST", url, { decision, tier });
      setNote(`Accepted. ${u.subject} is now on the ${tier} tier.`);
    } else {
      // The install runs first: the update is marked accepted only once it went through.
      const done = await installSdk(sdk);
      if (!done.ok) return setError(done.error);
      await call(client, "POST", url, { decision });
      setNote(done.note);
    }
  });

  const evaluate = (u: LlmUpdate) => void run(async () => {
    try {
      await call(client, "POST", `${LIST}/${encodeURIComponent(u.id)}/evaluate`);
    } catch (e) {
      if (codeOf(e) === "EVAL_UNAVAILABLE") return setUnavailable(true);
      if (EVAL_TEXT[codeOf(e)]) return setError(EVAL_TEXT[codeOf(e)] ?? null);
      throw e;
    }
    setNote(`Evaluating ${u.subject} against your standard model. This can take a while.`);
  });

  // An SDK release is confirmed by typing the same word as the Server & Backend update; a model is accepted directly.
  const accept = (u: LlmUpdate) => (u.kind === "sdk" ? setConfirmSdk(u) : decide(u, "accept"));

  const active = (items ?? []).filter((u) => !isDecided(u));
  const decided = (items ?? []).filter(isDecided).slice(0, DECIDED_CAP);

  return (
    <div className="st-stack">
      <p className="st-hint">New models and SDK releases are compared on a fixed task set before you decide. Nothing changes until you accept.</p>
      <div className="st-row">
        <Button disabled={busy} onClick={checkNow}>Check now</Button>
      </div>
      <ErrorText text={error} />
      {note ? <p className="st-hint" role="status">{note}</p> : null}
      {unavailable ? <StatusBanner severity="info" message="Evaluations need the app's source checkout." /> : null}
      {items === null && !error ? <p className="st-hint" role="status">Loading...</p> : null}
      {items !== null && active.length === 0 ? <p className="st-hint">No new updates.</p> : null}
      {confirmSdk ? (
        <TypedConfirm
          title="Update the Claude Agent SDK?"
          body={<p>{SDK_TEXT.confirmBody}</p>}
          word={SDK_TEXT.confirmWord}
          actionLabel="Update"
          busy={busy}
          onCancel={() => setConfirmSdk(null)}
          onConfirm={() => {
            const u = confirmSdk;
            setConfirmSdk(null);
            decide(u, "accept");
          }}
        />
      ) : null}
      {active.length > 0 ? (
        <ul className="st-stack" aria-label="LLM updates">
          {active.map((u) => (
            <UpdateRow key={u.id} u={u} busy={busy} unavailable={unavailable} tier={tiers[u.id] ?? "standard"} sdkCanUpdate={sdkStatus?.canUpdate ?? null} onTier={(t) => setTiers((m) => ({ ...m, [u.id]: t }))} onAccept={accept} onDismiss={(x) => decide(x, "dismiss")} onEvaluate={evaluate} />
          ))}
        </ul>
      ) : null}
      {decided.length > 0 ? (
        <section className="st-stack" aria-label="Decided updates">
          <p className="st-label">Decided</p>
          <ul className="st-stack">
            {decided.map((u) => (
              <UpdateRow key={u.id} u={u} busy={busy} unavailable={unavailable} tier="standard" sdkCanUpdate={sdkStatus?.canUpdate ?? null} onTier={() => undefined} onAccept={accept} onDismiss={(x) => decide(x, "dismiss")} onEvaluate={evaluate} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

export interface RowProps {
  u: LlmUpdate;
  busy: boolean;
  unavailable: boolean;
  tier: TextTier;
  /** From the SDK status: false means an SDK release cannot be installed from here. Null while unknown. */
  sdkCanUpdate: boolean | null;
  onTier: (t: TextTier) => void;
  onAccept: (u: LlmUpdate) => void;
  onDismiss: (u: LlmUpdate) => void;
  onEvaluate: (u: LlmUpdate) => void;
}

export function UpdateRow({ u, busy, unavailable, tier, sdkCanUpdate, onTier, onAccept, onDismiss, onEvaluate }: RowProps) {
  const decided = isDecided(u);
  const failed = u.eval && "error" in u.eval ? u.eval : null;
  const done = u.eval && !("error" in u.eval) ? u.eval : null;
  const canAccept = u.status === "proposed" || (u.kind === "sdk" && u.status === "new");
  return (
    <li style={decided ? { opacity: 0.6 } : undefined}>
      <p className="st-label">{`${u.subject} · ${KIND_TEXT[u.kind]} · ${STATUS_TEXT[u.status]}`}</p>
      {u.kind === "sdk" && u.installed ? <p className="st-hint">Replaces {u.installed}.</p> : null}
      {u.detectedAt !== null ? <p className="st-hint">Detected {new Date(u.detectedAt).toLocaleDateString()}</p> : null}
      {decided && u.decidedAt !== null ? <p className="st-hint">Decided {new Date(u.decidedAt).toLocaleDateString()}</p> : null}
      {u.status === "evaluating" ? <p className="st-hint" role="status">Evaluating against your standard model. This can take a while.</p> : null}
      {u.status === "proposed" && done ? <p>{evalSummary(done)}</p> : null}
      {done && done.changed.length > 0 ? <p className="st-hint">{`${done.changed.length} case${plural(done.changed.length)} changed.`}</p> : null}
      {failed ? <p className="st-error">{evalSummary(failed)}</p> : null}
      {failed?.stderrTail ? <details><summary>Details</summary><pre className="st-pre">{failed.stderrTail}</pre></details> : null}
      {u.status === "failed" && !failed ? <p className="st-error">The evaluation failed.</p> : null}
      {!decided ? (
        <div className="st-row">
          {u.status === "proposed" && u.kind === "model" ? (
            <div className="st-field">
              <select className="st-select" aria-label={`Routing tier for ${u.subject}`} value={tier} disabled={busy} onChange={(e) => onTier(e.target.value as TextTier)}>
                {TEXT_TIERS.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
              <p className="st-hint">Accepting replaces this tier&apos;s current model.</p>
            </div>
          ) : null}
          {canAccept && u.kind === "sdk" && sdkCanUpdate === false ? (
            <p className="st-hint">Update the SDK under Server &amp; Backend.</p>
          ) : canAccept ? (
            <Button tone="primary" label={`Accept ${u.subject}`} disabled={busy} onClick={() => onAccept(u)}>Accept</Button>
          ) : null}
          {canEvaluate(u) ? <Button label={`Evaluate ${u.subject}`} disabled={busy || unavailable} onClick={() => onEvaluate(u)}>Evaluate</Button> : null}
          {u.status !== "evaluating" ? <Button label={`Dismiss ${u.subject}`} disabled={busy} onClick={() => onDismiss(u)}>Dismiss</Button> : null}
        </div>
      ) : null}
    </li>
  );
}
