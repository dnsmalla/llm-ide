// Settings → Phone and browser → Chrome extension: mints a one-time pairing code (POST /auth/pair-code, owner only,
// 10 minutes, single use; a new one replaces the old) that the extension's side panel takes in place of a password.
// Local mode only: the card is absent in ssh and hub mode. The code lives in component state, never persisted.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, call, type CoreClient } from "../core-api.ts";
import { useEnv } from "../context.tsx";
import { describeError } from "../errors.ts";
import { inRemoteMode, inSshMode } from "../../shell/host.ts";
import { Button, ErrorText } from "../ui.tsx";
import { isRecord } from "../../../kit/src/decode.ts";
import { copyText } from "../../../kit/src/clipboard.ts";

export interface PairCode { code: string; expiresAt: number }

export const CHROME_PAIR_HINT = "In the extension's side panel choose Pair with the desktop app and type this code.";
export const CHROME_PAIR_VALIDITY = "valid for 10 minutes";

/** The card shows only for this computer's own core. */
export const chromeCardVisible = (ssh: boolean, remote: boolean): boolean => !ssh && !remote;

export function decodePairCode(v: unknown): PairCode {
  if (isRecord(v) && typeof v.code === "string" && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(v.code) && typeof v.expiresAt === "string" && Number.isFinite(Date.parse(v.expiresAt))) {
    return { code: v.code, expiresAt: Date.parse(v.expiresAt) };
  }
  throw new ApiError(0, "BAD_RESPONSE");
}

export const mintPairCode = async (client: CoreClient): Promise<PairCode> => decodePairCode(await call(client, "POST", "/auth/pair-code"));

export function ChromeExtensionView({ pair, now, busy, error, copied, onMint, onCopy }: {
  pair: PairCode | null; now: number; busy: boolean; error: string | null; copied: boolean; onMint: () => void; onCopy: () => void;
}): ReactNode {
  const live = pair && pair.expiresAt > now ? pair : null;
  return (
    <div className="st-stack" role="group" aria-label="Chrome extension">
      <span className="st-label">Chrome extension</span>
      {live ? (
        <div className="st-stack" role="status">
          <p className="st-pre" aria-label="Extension pairing code"><strong style={{ fontSize: "2rem", letterSpacing: "0.1em" }}>{live.code}</strong></p>
          <p className="st-hint">{CHROME_PAIR_VALIDITY} · one use</p>
          <div className="st-row"><Button onClick={onCopy} label={copied ? "Copied" : "Copy code"}>{copied ? "Copied" : "Copy code"}</Button></div>
          <p className="st-hint">{CHROME_PAIR_HINT}</p>
        </div>
      ) : pair ? <p className="st-hint" role="status">That code has expired. Connect again for a new one.</p> : null}
      <div className="st-row">
        <Button tone="primary" disabled={busy} onClick={onMint}>{live ? "New code" : "Connect Chrome extension"}</Button>
      </div>
      <ErrorText text={error} />
    </div>
  );
}

export default function ChromeExtensionPairing(): ReactNode {
  const { client } = useEnv();
  const [pair, setPair] = useState<PairCode | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  useEffect(() => {
    if (!pair) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pair]);
  if (!chromeCardVisible(inSshMode(), inRemoteMode())) return null;
  const mint = async () => {
    setBusy(true); setError(null); setCopied(false);
    try {
      const p = await mintPairCode(client);
      if (alive.current) { setPair(p); setNow(Date.now()); }
    } catch (e) {
      if (alive.current) setError(e instanceof ApiError && e.status === 404 ? "This core cannot pair a Chrome extension (a hub or an older core)." : describeError(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const copy = () => {
    if (!pair) return;
    void copyText(pair.code, document.querySelector('[aria-label="Extension pairing code"]')).then((ok) => { if (alive.current) setCopied(ok); });
  };
  return <ChromeExtensionView pair={pair} now={now} busy={busy} error={error} copied={copied} onMint={() => void mint()} onCopy={copy} />;
}
