import { useEffect, useState } from "react";
import { useEnv } from "../context.tsx";
import { applyBypassSkip, BYPASS_SKIP_TEXT } from "../bypass-skip-model.ts";
import { Button, ErrorText, Switch } from "../ui.tsx";

/** "Don't ask before Bypass": shown only with a desktop host. Turning it on opens the host's own dialog. */
export default function BypassSkipSwitch() {
  const { host } = useEnv();
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    setReadFailed(false);
    host.getBypassSkipConfirm?.().then((v) => { if (live) setOn(v); }, () => { if (live) setReadFailed(true); });
    return () => { live = false; };
  }, [host, tries]);
  if (!host.getBypassSkipConfirm || !host.setBypassSkipConfirm) return null;
  if (on === null) {
    return readFailed ? (
      <div className="st-row">
        <span className="st-error" role="alert">Could not read this setting.</span>
        <Button label="Retry" onClick={() => setTries((n) => n + 1)}>Retry</Button>
      </div>
    ) : null;
  }
  const change = async (v: boolean) => {
    setBusy(true);
    setError(null);
    try { const r = await applyBypassSkip(host, v, on); setOn(r.value); setError(r.error); } finally { setBusy(false); }
  };
  return (
    <div className="st-stack">
      <Switch label={BYPASS_SKIP_TEXT.label} hint={BYPASS_SKIP_TEXT.hint} checked={on} disabled={busy} onChange={(v) => void change(v)} />
      <ErrorText text={error} />
    </div>
  );
}
