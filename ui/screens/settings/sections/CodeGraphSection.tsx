// Code graph auto-update: a host timer regenerates the code+memory graph on project open/switch and every N
// minutes. File-watch debouncing is still Mac-only; this card says so instead of claiming full parity.
import { useEffect, useState } from "react";
import { useEnv } from "../context.tsx";
import { Button, ErrorText, Field, Form, NeedsHost } from "../ui.tsx";
import { GRAPH_MAX_MB } from "../../shell/host-prefs.ts";

export default function CodeGraphSection() {
  return (
    <div className="st-stack">
      <CodeGraphTimer />
      <GraphFileLimit />
    </div>
  );
}

function CodeGraphTimer() {
  const { host } = useEnv();
  const [minutes, setMinutes] = useState<number | null>(null);
  const [draft, setDraft] = useState("0");
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!host.getGraphAutoUpdate) return;
    let live = true;
    host.getGraphAutoUpdate().then((v) => { if (live) { setMinutes(v); setDraft(String(v)); } }, () => { if (live) setError("The host could not read the Code graph setting."); });
    return () => { live = false; };
  }, [host]);

  if (!host.getGraphAutoUpdate || !host.setGraphAutoUpdate) return <NeedsHost what="The Code graph timer, stored on this computer" />;
  if (minutes === null) return error ? <ErrorText text={error} /> : <p className="st-hint" role="status">Reading the Code graph setting...</p>;

  const normalize = (raw: string): number => {
    const v = Number(raw);
    if (!Number.isFinite(v)) return 0;
    return v === 0 ? 0 : Math.max(5, Math.min(1440, Math.round(v)));
  };
  const save = async () => {
    const target = normalize(draft);
    setMinutes(target);
    setDraft(String(target));
    setBusy(true);
    setError(null);
    try {
      setMinutes(await host.setGraphAutoUpdate!(target));
      setSaved(true);
    } catch {
      setError("The Code graph setting could not be saved.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="st-stack">
      <p className="st-hint">The host refreshes the code graph when a project opens or switches, then on this interval while the app runs. 0 turns it off. File edits are not watched yet; use Generate in Graph for an immediate refresh.</p>
      <Form onSubmit={() => void save()}>
        <Field label="Refresh every (minutes)" hint="0 = off, otherwise 5-1440">
          <input className="st-input" type="text" inputMode="numeric" value={draft} aria-label="Code graph refresh interval in minutes" onChange={(e) => {
            setDraft(e.target.value.replace(/[^0-9]/g, "").slice(0, 4));
            setSaved(false);
          }} />
        </Field>
        <div className="st-row">
          <Button type="submit" tone="primary" disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
          {draft !== String(minutes) ? <span className="st-hint" role="status">Not saved yet.</span> : null}
          {saved ? <span className="st-ok" role="status">Saved; the running timer uses it from now on.</span> : null}
        </div>
      </Form>
      {error ? <ErrorText text={error} /> : null}
    </div>
  );
}

/** The largest graph file the Code Graph screen reads (MB, 16-400). Stored on this computer and applied at once. */
function GraphFileLimit() {
  const { host } = useEnv();
  const [mb, setMb] = useState<number | null>(null);
  const [draft, setDraft] = useState(String(GRAPH_MAX_MB));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!host.getGraphMaxMb) return;
    let live = true;
    host.getGraphMaxMb().then((v) => { if (live) { setMb(v); setDraft(String(v)); } }, () => { if (live) setError("The host could not read the graph file size limit."); });
    return () => { live = false; };
  }, [host]);

  if (!host.getGraphMaxMb || !host.setGraphMaxMb) return <NeedsHost what="The graph file size limit, stored on this computer" />;
  if (mb === null) return error ? <ErrorText text={error} /> : <p className="st-hint" role="status">Reading the graph file size limit...</p>;

  const save = async () => {
    const v = Number(draft);
    if (!Number.isInteger(v) || v < 16 || v > GRAPH_MAX_MB) { setError(`Enter a whole number from 16 to ${GRAPH_MAX_MB} (MB).`); return; }
    setBusy(true);
    setError(null);
    try {
      const saved = await host.setGraphMaxMb!(v);
      setMb(saved);
      setDraft(String(saved));
    } catch {
      setError("The graph file size limit could not be saved.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="st-stack">
      <p className="st-hint">The largest graph file the Code Graph screen will read, in MB (16-400). The default is 400 MB, the most the app window can read in one piece. Larger files need more memory and may be slow to show.</p>
      <Form onSubmit={() => void save()}>
        <Field label="Largest graph file (MB)" hint="16-400">
          <input className="st-input" type="text" inputMode="numeric" value={draft} aria-label="Largest graph file in MB" onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, "").slice(0, 5))} />
        </Field>
        <div className="st-row">
          <Button type="submit" tone="primary" disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
          {draft !== String(mb) ? <span className="st-hint" role="status">Not saved yet.</span> : null}
        </div>
      </Form>
      {error ? <ErrorText text={error} /> : null}
    </div>
  );
}
