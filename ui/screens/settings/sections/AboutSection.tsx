import { useState } from "react";
import { call } from "../core-api.ts";
import { decodeHealth, type Health } from "../decoders.ts";
import type { DiagnosticsInfo } from "../host.ts";
import { describeError } from "../errors.ts";
import { buildDiagnostics } from "../misc-model.ts";
import { shortPath } from "../components-model.ts";
import { useEnv, useRefreshOnFocus } from "../context.tsx";
import { Button, ErrorText } from "../ui.tsx";
import { DiagnosticsPanel } from "../../shell/DiagnosticsPanel";

export default function AboutSection() {
  const { client, host } = useEnv();
  const [info, setInfo] = useState<DiagnosticsInfo | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useRefreshOnFocus(() => {
    host.diagnostics().then(setInfo, (e) => setError(describeError(e)));
    call(client, "GET", "/health").then((b) => setHealth(decodeHealth(b)), () => setHealth(null));
  });

  const copy = async () => {
    if (!info) return;
    try {
      await host.copyText(buildDiagnostics(info, health));
      setCopied(true);
    } catch (e) {
      setError(describeError(e));
    }
  };

  return (
    <div className="st-stack">
      <ErrorText text={error} />
      {info ? (
        <>
          <dl className="st-stack">
            <div><dt className="st-label">App version</dt><dd>{info.appVersion}</dd></div>
            <div><dt className="st-label">Platform</dt><dd>{info.platform}</dd></div>
            <div><dt className="st-label">Core log</dt><dd>{info.coreLogPath ? shortPath(info.coreLogPath) : "Not available"}</dd></div>
          </dl>
          <div className="st-row">
            <Button onClick={() => void copy()}>Copy diagnostics</Button>
            {copied ? <span className="st-ok" role="status">Copied. It holds versions and states only, no keys or tokens.</span> : null}
          </div>
        </>
      ) : <p className="st-hint" role="status">Loading...</p>}
      <details>
        <summary>Core request log</summary>
        <DiagnosticsPanel />
      </details>
    </div>
  );
}
