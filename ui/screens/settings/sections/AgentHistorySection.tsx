import { useCallback, useEffect, useState } from "react";
import { StatusBanner } from "@llmide/ui-kit";
import { formatBytes } from "../../../kit/src/format.ts";
import { AgentHistoryModel, CLEAR_AGES, CLEAR_CONFIRM_WORD, clearSuccess, healthLines, rowLabel, scopeSentence, storeStateSentence, whenText, type ClearAge } from "../agent-history-model.ts";
import { LTA_MODES, LTA_TEXT, isLtaMode, ltaRestartText, needsOffConfirm, type LtaMode } from "../misc-model.ts";
import { describeError } from "../errors.ts";
import { useEnv, useModel, useRefreshOnFocus, useStore } from "../context.tsx";
import type { ClearScope } from "../decoders.ts";
import { Button, ErrorText, Field, Form, NeedsHost, Panel, Panels, TypedConfirm } from "../ui.tsx";
import { KIND_LABEL, confirmText, offersClear } from "../storage-model.ts";
import type { StorageDiskReport } from "../host.ts";

export default function AgentHistorySection() {
  const { client } = useEnv();
  const m = useModel(() => new AgentHistoryModel(client));
  const s = useStore(m);
  useRefreshOnFocus(() => void m.load());
  useEffect(() => () => m.dispose(), [m]);
  const history = s.report?.groups.find((g) => g.key === "agent_history");
  const range = m.retentionRange;
  const [text, setText] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);

  return (
    <Panels>
      <Panel title="Disk usage"><DiskUsage /></Panel>
      <Panel title="Chat archiving"><LtaControl /></Panel>
      <Panel title="Agent history" wide>
      <ErrorText text={s.loadError} />
      {s.report ? (
        <p className="st-hint">
          {history
            ? `${history.rows.toLocaleString()} rows${history.bytes === null ? "" : `, ${history.bytesApprox ? "about " : ""}${formatBytes(history.bytes)}`}.${history.lastCleanedAt ? ` Last cleaned ${whenText(history.lastCleanedAt)}.` : ""}`
            : "No agent history yet."}
        </p>
      ) : <p className="st-hint" role="status">Loading storage numbers...</p>}
      {s.report?.agentStoreState && s.report.agentStoreState !== "ok" ? <StatusBanner severity="warning" message={storeStateSentence(s.report.agentStoreState)} /> : null}
      {s.report ? healthLines(s.report.agentHistory, s.report.agentStoreHealth).map((l) => (
        <p key={l.text} className={l.warn ? "st-error" : "st-hint"}>{l.text}</p>
      )) : null}

      <Form onSubmit={() => {
        const n = text === null ? s.retentionDraft : Number(text);
        if (text !== null && (text.trim() === "" || !Number.isInteger(n) || n < range.min || n > range.max)) { setTextError(`Enter a whole number of days from ${range.min} to ${range.max}.`); return; }
        m.setRetentionDraft(n);
        setText(null);
        void m.saveRetention();
      }}>
        <Field label={`Keep raw history for (days, ${range.min} to ${range.max})`}>
          <div className="st-row">
            <input className="st-input" type="number" min={range.min} max={range.max} step={1} value={text ?? String(s.retentionDraft)} onChange={(e) => { setText(e.target.value); setTextError(null); }} aria-label="Retention in days" />
            <Button type="submit" tone="primary" disabled={(text === null && !m.retentionChanged) || s.savingRetention}>Save</Button>
          </div>
        </Field>
      </Form>
      <ErrorText text={textError} />
      {s.retentionMessage ? <p className="st-hint" role="status">{s.retentionMessage}</p> : null}

      <div className="st-row">
        <Button disabled={s.compacting || !history} onClick={() => void m.compact()}>Compact</Button>
        <Button tone="danger" disabled={!history || s.clear.kind !== "idle"} onClick={() => void m.beginClear("raw", "older30")}>Clear raw history...</Button>
        <Button tone="danger" disabled={!history || s.clear.kind !== "idle"} onClick={() => void m.beginClear("all", "all")}>Clear everything...</Button>
      </div>
      {s.compactMessage ? <p className={s.compactMessage.isError ? "st-error" : "st-ok"} role="status">{s.compactMessage.text}</p> : null}
      <ClearSheet model={m} />
      </Panel>
    </Panels>
  );
}

export function ClearSheet({ model }: { model: AgentHistoryModel }) {
  const s = useStore(model);
  const c = s.clear;
  if (c.kind === "idle") return null;
  if (c.kind === "previewing") return <p className="st-hint" role="status">Counting what would be deleted...</p>;
  if (c.kind === "failed") return (
    <div className="st-stack"><ErrorText text={c.message} /><Button onClick={() => model.cancelClear()}>Close</Button></div>
  );
  if (c.kind === "cleared") return (
    <div className="st-stack"><p className="st-ok" role="status">{clearSuccess(c.result)}</p><Button onClick={() => model.cancelClear()}>Close</Button></div>
  );
  const scope: ClearScope = c.scope;
  const preview = c.kind === "confirming" ? c.preview : null;
  return (
    <div className="st-stack">
      <Field label="Which rows">
        <select className="st-select" value={s.clearAge} disabled={c.kind === "clearing"} onChange={(e) => void model.setClearAge(e.target.value as ClearAge)}>
          {CLEAR_AGES.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
        </select>
      </Field>
      {s.clearNotice ? <StatusBanner severity="warning" message={s.clearNotice} /> : null}
      {preview ? (
        <TypedConfirm
          title={preview.total === 0 ? "Nothing to delete" : `Delete ${preview.total.toLocaleString()} rows?`}
          body={
            <>
              <p>{scopeSentence(scope, s.clearAge)}</p>
              <ul>{Object.entries(preview.counts).filter(([, n]) => n > 0).map(([k, n]) => <li key={k}>{rowLabel(k)}: {n.toLocaleString()}</li>)}</ul>
            </>
          }
          word={CLEAR_CONFIRM_WORD}
          actionLabel="Delete"
          busy={false}
          onConfirm={() => void model.confirmClear()}
          onCancel={() => model.cancelClear()}
        />
      ) : <p className="st-hint" role="status">Deleting...</p>}
    </div>
  );
}

function LtaControl() {
  const { host } = useEnv();
  const [selected, setSelected] = useState<LtaMode | null>(null);
  const [pendingOff, setPendingOff] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void host.getLtaMode?.().then((m) => { if (live && isLtaMode(m)) setSelected(m); }, (e) => { if (live) setLoadError(describeError(e)); });
    return () => { live = false; };
  }, [host]);
  if (!host.getLtaMode || !host.setLtaMode) return <NeedsHost what="The chat archiving mode" />;
  if (loadError) return <ErrorText text={`Couldn't load the chat archiving mode: ${loadError}`} />;
  if (!selected) return null;
  const launch = host.launchLtaMode?.() ?? selected;
  const choose = (m: LtaMode) => {
    if (m === selected) return;
    if (needsOffConfirm(selected, launch, m)) { setPendingOff(true); return; }
    setPendingOff(false);
    setSelected(m);
    setSaveError(null);
    host.setLtaMode!(m).catch((e) => { setSelected(selected); setSaveError(describeError(e)); });
  };
  return (
    <div className="st-stack">
      <div className="st-row" role="radiogroup" aria-label="Chat archiving mode">
        {LTA_MODES.map((m) => (
          <label key={m} className="st-row"><input type="radio" name="lta" checked={selected === m} onChange={() => choose(m)} />{LTA_TEXT.title(m)}</label>
        ))}
      </div>
      <p className="st-hint">{LTA_TEXT.explanation(selected)}</p>
      <p className="st-hint">{ltaRestartText(selected, launch)}</p>
      <ErrorText text={saveError} />
      {pendingOff ? (
        <div className="st-dialog" role="alertdialog" aria-label={LTA_TEXT.offConfirmTitle}>
          <strong>{LTA_TEXT.offConfirmTitle}</strong>
          <p>{LTA_TEXT.offConfirmMessage}</p>
          <div className="st-row">
            <Button tone="danger" onClick={() => { setPendingOff(false); setSelected("off"); setSaveError(null); host.setLtaMode!("off").catch((e) => { setSelected(selected); setSaveError(describeError(e)); }); }}>Turn off</Button>
            <Button onClick={() => setPendingOff(false)}>Cancel</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function DiskUsage() {
  const { host } = useEnv();
  const [report, setReport] = useState<StorageDiskReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [freed, setFreed] = useState<string | null>(null);
  const [gbDraft, setGbDraft] = useState("20");
  useEffect(() => { host.getBuildCleanGb?.().then((v) => setGbDraft(String(v)), () => setError("The Rust build clean-up limit could not be read.")); }, [host]);
  const load = useCallback(() => {
    if (!host.storageReport) return;
    setLoading(true);
    setError(null);
    host.storageReport().then((r) => setReport(r), (e) => setError(describeError(e))).finally(() => setLoading(false));
  }, [host]);
  useEffect(load, [load]);
  if (!host.storageReport || !host.clearStorage) return <NeedsHost what="The disk usage view" />;
  const clear = (id: string) => {
    setBusy(true);
    setError(null);
    host.clearStorage!(id).then((n) => { setFreed(`Freed ${formatBytes(n)}.`); setConfirming(null); load(); }, (e) => setError(describeError(e))).finally(() => setBusy(false));
  };
  return (
    <div className="st-stack">
      {report ? <p className="st-hint">{`This app uses ${formatBytes(report.totalBytes)} on this computer.`}</p> : loading ? <p className="st-hint" role="status">Measuring disk use...</p> : null}
      <ErrorText text={error} />
      {freed ? <p className="st-ok" role="status">{freed}</p> : null}
      {report ? (
        <table className="st-table" aria-label="Disk usage">
          <thead><tr><th>Item</th><th>Location</th><th>Size</th><th /></tr></thead>
          <tbody>
            {report.items.map((i) => (
              <tr key={i.id}>
                <td>{i.label} <span className="st-badge">{KIND_LABEL[i.kind]}</span></td>
                <td>{i.location}</td>
                <td>{formatBytes(i.bytes)}</td>
                <td>
                  {offersClear(i) ? (
                    confirming === i.id ? (
                      <div className="st-dialog" role="alertdialog" aria-label={`Clear ${i.label}`}>
                        <p>{confirmText(i, formatBytes)}</p>
                        <div className="st-row">
                          <Button onClick={() => setConfirming(null)} disabled={busy}>Cancel</Button>
                          <Button tone="danger" disabled={busy} onClick={() => clear(i.id)}>{busy ? "Clearing..." : "Clear"}</Button>
                        </div>
                      </div>
                    ) : <Button disabled={busy} onClick={() => { setFreed(null); setConfirming(i.id); }}>Clear...</Button>
                  ) : <span className="st-hint">{i.note}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {report?.items.some((i) => i.id === "rust-debug-build") && host.getBuildCleanGb && host.setBuildCleanGb ? (
        <Field label="Clear Rust build output automatically when it passes (GB)" hint="0 = never. Checked when the app starts; the next build then recompiles once.">
          <input className="st-input" type="text" inputMode="numeric" value={gbDraft} aria-label="Clear Rust build output automatically past this many GB" onChange={(e) => {
            const v = e.target.value.replace(/[^0-9]/g, "").slice(0, 3);
            setGbDraft(v);
            if (v !== "" && Number(v) <= 500) host.setBuildCleanGb!(Number(v)).then(() => setError(null), () => setError("The Rust build clean-up limit could not be saved."));
          }} />
        </Field>
      ) : null}
      <div className="st-row"><Button disabled={loading || busy} onClick={load}>Refresh</Button></div>
    </div>
  );
}
