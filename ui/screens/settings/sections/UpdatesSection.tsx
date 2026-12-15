import { useEffect, useState } from "react";
import AboutSection from "./AboutSection.tsx";
import { useEnv } from "../context.tsx";
import { Button, Switch, ErrorText, Panel, Panels } from "../ui.tsx";
import { updateErrorText, updateSummary, type UpdateStatusView } from "../updates-model.ts";

/** The Mac's "Updates & About" group: the signed-update switch, Check now and Install, then version and diagnostics. */
export default function UpdatesSection() {
  const { host } = useEnv();
  const [on, setOn] = useState<boolean | null>(null);
  const [status, setStatus] = useState<UpdateStatusView | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    host.getUpdateChecks?.().then((v) => { if (live) setOn(v); }, (e) => { if (live) setErr(updateErrorText(e)); });
    host.updateStatus?.().then((s) => { if (live) setStatus(s); }, (e) => { if (live) setErr(updateErrorText(e)); });
    return () => { live = false; };
  }, [host]);
  const run = async (f: () => Promise<void>) => {
    setBusy(true); setErr(null);
    try { await f(); } catch (e) { setErr(updateErrorText(e)); } finally { setBusy(false); }
  };
  const usable = status?.configured === true && status.installKind === "self";
  return (
    <Panels>
      {host.updateStatus ? (
        <Panel title="Updates">
          <p className="st-hint" role="status">{updateSummary(status)}</p>
          {host.getUpdateChecks && host.setUpdateChecks && on !== null && status?.configured ? (
            <Switch label="Check for updates automatically" hint="Once a day. Only signed LLM-IDE releases are offered, and installing always asks first."
              checked={on} onChange={(v) => void run(async () => { setOn(await host.setUpdateChecks!(v)); })} />
          ) : null}
          {usable ? (
            <div className="st-row">
              <Button disabled={busy} onClick={() => void run(async () => setStatus(await host.checkForUpdate!()))}>Check Now</Button>
              {status?.available ? (
                <Button tone="primary" disabled={busy} onClick={() => void run(async () => { await host.installUpdate!(); })}>Install {status.available.version} and Restart</Button>
              ) : null}
            </div>
          ) : null}
          {status?.available?.notes ? <pre className="st-hint">{status.available.notes}</pre> : null}
          {err ? <ErrorText text={err} /> : null}
        </Panel>
      ) : null}
      <Panel title="About"><AboutSection /></Panel>
    </Panels>
  );
}
