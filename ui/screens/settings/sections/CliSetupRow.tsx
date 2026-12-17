// Settings → Repositories: the glab / gh button under the token field. Red while the CLI is missing or signed out;
// pressing it installs the CLI with Homebrew (Mac) and signs it in with the token already saved (core API 185).
// Hidden on a core that predates the route or is shared (it never installs or signs in a CLI there).
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useEnv } from "../context.tsx";
import { describeError } from "../errors.ts";
import { cliButton, readCliStatus, runCliSetup, type CliProvider, type CliStatus } from "../cli-setup.ts";
import { Button, ErrorText } from "../ui.tsx";

export function CliSetupRow({ provider, hasToken, refreshKey }: {
  provider: CliProvider;
  hasToken: boolean;
  /** Changes after a token save or clear, so the status is read again. */
  refreshKey: number;
}): ReactNode {
  const { client } = useEnv();
  const [status, setStatus] = useState<CliStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    let live = true;
    readCliStatus(client, provider).then((s) => { if (live) setStatus(s); }, (e) => { if (live) setError(describeError(e)); });
    return () => { live = false; };
  }, [client, provider]);
  useEffect(() => { setNote(null); setError(null); return load(); }, [load, refreshKey]);
  if (!status || !status.available) return error ? <ErrorText text={error} /> : null;
  const b = cliButton(status, hasToken);
  const setup = async () => {
    setBusy(true); setError(null); setNote(null);
    try {
      const out = await runCliSetup(client, provider);
      if (out.status) setStatus({ ...out.status, available: true });
      setNote(out.note);
    } catch (e) {
      setError(describeError(e));
      // The core may still be installing, or may have finished, after a client-side failure: show what is true now.
      void readCliStatus(client, provider).then((s) => { if (s) setStatus(s); }, () => {});
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="st-stack">
      <div className="st-row">
        <Button tone={b.needsAction ? "danger" : undefined} disabled={busy || !b.actionable} onClick={() => void setup()}>
          {busy ? (status.installed ? `Signing in ${status.tool}…` : `Installing ${status.tool}…`) : b.label}
        </Button>
        {!b.needsAction ? <span className="st-ok" role="status">Agent shell commands can use {status.tool}.</span> : null}
      </div>
      {/* Functional, not help: what to do when the button cannot (no Homebrew, or no token yet). */}
      {b.needsAction && !b.actionable ? (
        <p className="st-error" role="status">{status.installed ? `Save a token first, then sign ${status.tool} in.` : status.installHint}</p>
      ) : null}
      {note ? <p className="st-hint" role="status">{note}</p> : null}
      <ErrorText text={error} />
    </div>
  );
}
