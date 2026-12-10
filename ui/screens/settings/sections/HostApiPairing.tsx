// Settings → Phone and browser → Live Chat pairing: a Host API v1 client (iPhone or web) with THIS desktop's core
// (routes POST /host-api/pin, GET /host-api/devices, DELETE /host-api/devices/:id; contract schema/http/host-api.schema.json).
// The routes need the bus host proof, which the shell's core client attaches; a core started without
// LLMIDE_HOST_API_TLS=1 or LLMIDE_HOST_API_DEV=1 answers 404 HOST_API_DISABLED and an adopted core (no proof) 403 HOST_PROOF_REQUIRED:
// the card then shows a hint instead of nothing. The five capabilities are desktop prefs applied at the NEXT core
// start (core_env_pairs → LLMIDE_HOST_API_*). The PIN lives in component state only: never persisted, logged or sent anywhere.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import qrcode from "qrcode-generator";
import { ApiError, call, type CoreClient } from "../core-api.ts";
import { useEnv, useRefreshOnFocus } from "../context.tsx";
import { shellBus } from "../../shell/bus";
import { describeError, describeSshPairingError } from "../errors.ts";
import { Button, ErrorText, Switch } from "../ui.tsx";
import { HOSTED_WEB_ORIGIN, addWebOrigin, webOriginError } from "../web-origins.ts";
import AlsoRevoke, { ALSO_LOADING_NOTE, isAlsoLoading, type AlsoState } from "./AlsoRevoke.tsx";
import { OFFLINE_UNAVAILABLE_NOTE, SEPARATE_LISTS_HINT, offlineCandidates, runRevokes, summarizeRevokes } from "../device-link-model.ts";
import { describeSyncError, loadSyncStatus, revokeSyncDevice } from "../sync-model.ts";
import { isRecord } from "../../../kit/src/decode.ts";
import { copyText } from "../../../kit/src/clipboard.ts";
import { isImeKey } from "../../../kit/src/ime.ts";

// Shown until the server answers the device list; a failed load shows its own sentence (HOST_API_DISABLED → listener off).
export const SSH_CHECKING_TEXT = "Checking the server's phone listener…";

/** `fingerprint`: the TLS listener's certificate pin (`sha256:` + 43 base64url characters); null for the dev listener.
 *  `addresses`: this computer's IPv4s for the pairing QR, best first; [] for the dev listener (or an older core). */
export interface HostPin { pin: string; expiresAt: number; port: number; fingerprint: string | null; addresses: string[] }
export { normaliseWebOrigin, webOriginError, addWebOrigin } from "../web-origins.ts";
export interface HostDevice { deviceId: string; name: string; pairedAt: number; lastSeenAt: number }

const IPV4_RE = /^(?:(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})\.){3}(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})$/;
const HIDDEN = new Set(["HOST_API_DISABLED", "HOST_PROOF_REQUIRED"]);
const TAILSCALE_RE = /^100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./;
export const NO_TAILSCALE_NOTE = "This computer has no Tailscale address, so a phone reaches it only on the same Wi-Fi. Turn on Tailscale on this computer and on the iPhone to use it from any Wi-Fi or mobile network. An iPhone that is already paired picks the new address up the next time it connects on this Wi-Fi.";
/** The QR offers addresses but none is Tailscale (100.64.0.0/10): the phone works on this Wi-Fi only. */
export const lacksTailscale = (pin: HostPin): boolean => pin.addresses.length > 0 && !pin.addresses.some((a) => TAILSCALE_RE.test(a));

export function decodePin(v: unknown): HostPin {
  if (isRecord(v) && typeof v.pin === "string" && /^[0-9]{6}$/.test(v.pin) && Number.isInteger(v.expiresAt)
    && Number.isInteger(v.port) && (v.port as number) > 0 && (v.port as number) < 65536
    && (v.fingerprint == null || (typeof v.fingerprint === "string" && /^sha256:[A-Za-z0-9_-]{43}$/.test(v.fingerprint)))
    && (v.addresses === undefined || (Array.isArray(v.addresses) && v.addresses.every((a) => typeof a === "string" && IPV4_RE.test(a))))) {
    return { pin: v.pin, expiresAt: v.expiresAt as number, port: v.port as number, fingerprint: (v.fingerprint as string | undefined) ?? null,
      addresses: (v.addresses as string[] | undefined) ?? [] };
  }
  throw new ApiError(0, "BAD_RESPONSE");
}

export function decodeDevices(v: unknown): HostDevice[] {
  if (!isRecord(v) || !Array.isArray(v.devices)) throw new ApiError(0, "BAD_RESPONSE");
  return v.devices.filter((d): d is HostDevice => isRecord(d) && typeof d.deviceId === "string" && typeof d.name === "string"
    && typeof d.pairedAt === "number" && typeof d.lastSeenAt === "number");
}

/** Retry delays while the core answers HOST_PROOF_REQUIRED: the shell fetches the bus proof from the host
 *  asynchronously after the core is ready, so the first probe can race it. HOST_API_DISABLED never retries. */
export const PROOF_RETRY_MS: readonly number[] = [300, 1000, 2000, 4000];

/** The paired devices, or null when this core does not serve the Host API to this UI (the card hides). */
export async function loadDevices(client: CoreClient, { retryMs = PROOF_RETRY_MS, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), alive = () => true }: {
  retryMs?: readonly number[]; sleep?: (ms: number) => Promise<void>; alive?: () => boolean;
} = {}): Promise<HostDevice[] | null> {
  for (let i = 0; ; i++) {
    try {
      return decodeDevices(await call(client, "GET", "/host-api/devices"));
    } catch (e) {
      if (!(e instanceof ApiError) || !HIDDEN.has(e.code)) throw e;
      if (e.code !== "HOST_PROOF_REQUIRED" || i >= retryMs.length || !alive()) return null;
    }
    await sleep(retryMs[i]);
  }
}

/** At most this many `ip` parameters in the QR: keeps the code small enough to scan (level M). */
export const QR_MAX_ADDRESSES = 4;

/** The phone's pairing QR (same items as the Mac's `MobileConnectionInfo.qrPayload`), or null unless the PIN came from
 *  a TLS listener with an address. `ip` repeats once per address, in the core's preference order (Tailscale, LAN,
 *  bridges), at most QR_MAX_ADDRESSES, best first: `llmide://pair?ip=A&ip=B&pin=…`. An older phone reads only the first
 *  `ip`, so it still dials the best address. No `port`: this host has no v2 link, and a QR-pinned phone dials only v1.
 *  Every value, each address included, is validated by decodePin (digits, dotted IPv4, base64url + `sha256:`), so none
 *  needs escaping. */
export function pairingPayload(p: HostPin): string | null {
  if (!p.fingerprint || p.addresses.length === 0) return null;
  const ips = p.addresses.slice(0, QR_MAX_ADDRESSES).map((a) => `ip=${a}`).join("&");
  return `llmide://pair?${ips}&pin=${p.pin}&h1port=${p.port}&h1fp=${p.fingerprint}&api=1`;
}

/** The payload as an inline SVG: dark modules on a fixed white field (with the 4-module quiet zone), so a dark theme
 *  never inverts it into a code the camera cannot read. */
export function PairingQr({ payload }: { payload: string }): ReactNode {
  const qr = qrcode(0, "M");
  qr.addData(payload);
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 4} ${r + 4}h1v1h-1z`;
  return (
    <svg role="img" aria-label="Pairing QR code for this computer" viewBox={`0 0 ${n + 8} ${n + 8}`} width={208} height={208}
      shapeRendering="crispEdges" style={{ background: "#fff", borderRadius: 4 }}>
      <rect width={n + 8} height={n + 8} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

export const mintPin = async (client: CoreClient): Promise<HostPin> => decodePin(await call(client, "POST", "/host-api/pin"));

export async function revokeDevice(client: CoreClient, deviceId: string): Promise<boolean> {
  const b = await call(client, "DELETE", `/host-api/devices/${encodeURIComponent(deviceId)}`);
  return isRecord(b) && b.revoked === true;
}

/** The pairing calls' error sentence: the SSH server's texts when the core is the server's. */
const pairingError = (ssh: boolean, e: unknown): string => (ssh ? describeSshPairingError(e) : describeError(e));

const remaining = (ms: number): string => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function RevokeConfirm({ device, busy, also, alsoChecked, onToggleAlso, onCancel, onRevoke }: {
  device: HostDevice; busy: boolean; also?: AlsoState | null; alsoChecked?: readonly string[]; onToggleAlso?: (id: string) => void; onCancel: () => void; onRevoke: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <div className="st-dialog" role="alertdialog" aria-label={`Revoke ${device.name}`}>
      <strong>Revoke {device.name}?</strong>
      <p className="st-hint">It is disconnected now and must pair again with a new PIN.</p>
      <AlsoRevoke heading="Also remove from offline sync" note={OFFLINE_UNAVAILABLE_NOTE} state={also ?? null} checked={alsoChecked ?? []} busy={busy} onToggle={(id) => onToggleAlso?.(id)} />
      <div className="st-row">
        <button ref={cancel} type="button" className="st-btn" onClick={onCancel} disabled={busy}>Cancel</button>
        <Button tone="danger" disabled={busy || isAlsoLoading(also)} onClick={onRevoke}>Revoke</Button>
        {isAlsoLoading(also) ? <span className="st-hint">{ALSO_LOADING_NOTE}</span> : null}
      </div>
    </div>
  );
}

/** Browsers cannot pin the self-signed certificate (the iPhone does, from the QR): the user accepts it once, after
 *  checking the fingerprint. The address is the first one the QR offers. */
export function BrowserCertGuide({ pin }: { pin: HostPin }): ReactNode {
  const address = pin.addresses[0] ?? "<this computer's address>";
  return (
    <div className="st-stack" role="note" aria-label="Browser certificate">
      <p className="st-hint">
        For a browser: open <code>https://{address}:{pin.port}/</code> once in the browser you will use and accept the certificate;
        check that its SHA-256 fingerprint is <code>{pin.fingerprint}</code>.
      </p>
      <p className="st-hint">iPhones that scan the QR do not need this: the app pins the certificate itself.</p>
    </div>
  );
}

export function CopyLinkButton({ link }: { link: string }): ReactNode {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const copy = (): void => {
    const el = document.querySelector('[aria-label="Pairing link"]');
    void copyText(link, el).then((ok) => {
      setCopied(ok);
      if (timer.current) clearTimeout(timer.current);
      if (ok) timer.current = setTimeout(() => setCopied(false), 2000);
    });
  };
  return <Button onClick={copy} label={copied ? "Copied" : "Copy link"}>{copied ? "Copied" : "Copy link"}</Button>;
}

export function HostApiPairingView({ devices, pin, now, busy, error, notice, confirming, also, alsoChecked, onToggleAlso, onShowPin, onAskRevoke, onCancelRevoke, onRevoke }: {
  devices: HostDevice[];
  pin: HostPin | null;
  now: number;
  busy: boolean;
  error: string | null;
  notice?: string | null;
  confirming: string | null;
  also?: AlsoState | null;
  alsoChecked?: readonly string[];
  onToggleAlso?: (deviceId: string) => void;
  onShowPin: () => void;
  onAskRevoke: (deviceId: string) => void;
  onCancelRevoke: () => void;
  onRevoke: (deviceId: string) => void;
}): ReactNode {
  const live = pin && pin.expiresAt > now ? pin : null;
  const qr = live ? pairingPayload(live) : null;
  return (
    <div className="st-stack" role="group" aria-label="Host API pairing">
      <span className="st-label">Live Chat pairing (desktop must be on)</span>
      {live ? (
        <div className="st-stack" role="status">
          <p className="st-pre" aria-label="Pairing PIN"><strong>{live.pin}</strong></p>
          <p className="st-hint">{live.fingerprint ? (live.addresses[0] ? `wss://${live.addresses[0]}:${live.port}/host-api/v1 · ` : "") : `ws://127.0.0.1:${live.port}/host-api/v1 · `}expires in {remaining(live.expiresAt - now)} · one use</p>
          {qr ? (
            <>
              <PairingQr payload={qr} />
              <p className="st-hint">Scan with the LLM-IDE iPhone app. The phone pins the certificate itself.</p>
              {lacksTailscale(live) ? <p className="st-hint" role="note">{NO_TAILSCALE_NOTE}</p> : null}
              <CopyLinkButton link={qr} />
            </>
          ) : null}
          {live.fingerprint ? <BrowserCertGuide pin={live} /> : null}
          {live.fingerprint
            ? null
            : <p className="st-hint">Development only: the listener is plaintext on 127.0.0.1 and serves this computer alone.</p>}
        </div>
      ) : null}
      <div className="st-row">
        <Button tone="primary" disabled={busy} onClick={onShowPin}>{live ? "New pairing PIN" : "Show pairing PIN"}</Button>
      </div>
      <span className="st-label">Paired devices</span>
      {devices.length === 0 ? <p className="st-hint">No devices are paired.</p> : (
        <ul className="st-stack" aria-label="Paired devices">
          {devices.map((d) => (
            <li key={d.deviceId} className="st-stack">
              <div className="st-row">
                <span className="st-grow">{d.name}</span>
                <span className="st-hint">last seen {new Date(d.lastSeenAt).toLocaleString()}</span>
                <Button tone="danger" label={`Revoke ${d.name}`} disabled={busy || confirming !== null} onClick={() => onAskRevoke(d.deviceId)}>Revoke…</Button>
              </div>
              {confirming === d.deviceId ? <RevokeConfirm device={d} busy={busy} also={also} alsoChecked={alsoChecked} onToggleAlso={onToggleAlso} onCancel={onCancelRevoke} onRevoke={() => onRevoke(d.deviceId)} /> : null}
            </li>
          ))}
        </ul>
      )}
      <p className="st-hint">{SEPARATE_LISTS_HINT}</p>
      {notice ? <p className="st-hint" role="status">{notice}</p> : null}
      <ErrorText text={error} />
    </div>
  );
}

/** The five Host API v1 capabilities the desktop passes to the core it spawns (desktop prefs, exact `1`). */
export interface HostApiPrefs {
  hostApiTls: boolean; hostApiRead: boolean; hostApiCompose: boolean; hostApiPush: boolean; hostApiToolApprovals: boolean;
  hostApiWorkspaceWrite: boolean; hostApiShell: boolean;
  /** Browser origins allowed to connect directly (normalised by the host on save). */
  hostApiWebOrigins: string[];
}

/** The "Allowed browser origins" list: add / remove, with the same rule as the core checked inline. */
export function AllowedOriginsEditor({ origins, onChange }: { origins: readonly string[]; onChange: (next: string[]) => void }): ReactNode {
  const [draft, setDraft] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);
  const add = (entry: string) => {
    const r = addWebOrigin(origins, entry);
    setDraftError(r.error);
    if (r.error === null) { onChange(r.list); setDraft(""); }
  };
  return (
    <div className="st-stack" role="group" aria-label="Allowed browser origins">
      <span className="st-label">Allowed browser origins</span>
      <p className="st-hint">A web app may open the pairing listener directly only from an origin listed here. A phone app is not affected.</p>
      {origins.length === 0 ? <p className="st-hint">No browser origins are allowed.</p> : (
        <ul className="st-stack" aria-label="Origins">
          {origins.map((o) => {
            const err = webOriginError(o);
            return (
              <li key={o} className="st-stack">
                <div className="st-row">
                  <code className="st-grow">{o}</code>
                  <Button label={`Remove ${o}`} onClick={() => onChange(origins.filter((x) => x !== o))}>Remove</Button>
                </div>
                {err ? <p className="st-error" role="alert">{err}</p> : null}
              </li>
            );
          })}
        </ul>
      )}
      <div className="st-row">
        <input className="st-input st-grow" type="text" aria-label="New origin" placeholder="https://app.example.com" value={draft}
          onChange={(ev) => { setDraft(ev.target.value); setDraftError(null); }}
          onKeyDown={(ev) => { if (ev.key === "Enter" && !isImeKey(ev)) add(draft); }} />
        <Button onClick={() => add(draft)}>Add</Button>
      </div>
      {!origins.includes(HOSTED_WEB_ORIGIN) ? <div className="st-row"><Button onClick={() => add(HOSTED_WEB_ORIGIN)}>{`Add ${HOSTED_WEB_ORIGIN}`}</Button></div> : null}
      {draftError ? <p className="st-error" role="alert">{draftError}</p> : null}
    </div>
  );
}

/** The capability switches. All five apply at the NEXT core start; the pairing listener is the first one. */
export function HostApiSettingsView({ prefs, onSave }: { prefs: HostApiPrefs; onSave: (patch: Partial<HostApiPrefs>) => void }): ReactNode {
  return (
    <div className="st-stack" role="group" aria-label="Host API settings">
      <span className="st-label">Host API</span>
      <Switch label="Serve the pairing listener (TLS)" checked={prefs.hostApiTls}
        hint="Pinned TLS on all network interfaces, so a phone or browser on your network can pair." onChange={(v) => onSave({ hostApiTls: v })} />
      <Switch label="Let paired devices read chats, history and usage" checked={prefs.hostApiRead} onChange={(v) => onSave({ hostApiRead: v })} />
      <Switch label="Let paired devices compose chats (modes, models, new chat)" checked={prefs.hostApiCompose} onChange={(v) => onSave({ hostApiCompose: v })} />
      <Switch label="Send push notifications to paired devices" checked={prefs.hostApiPush} onChange={(v) => onSave({ hostApiPush: v })} />
      <Switch label="Let paired devices answer tool approvals" checked={prefs.hostApiToolApprovals} onChange={(v) => onSave({ hostApiToolApprovals: v })} />
      <Switch label="Allow remote edits, commit, push and tests" checked={prefs.hostApiWorkspaceWrite === true}
        hint="Warning: a paired device can change files, including test scripts, so this lets it run code on this machine. Applies after the core restarts; devices must re-pair to receive it."
        onChange={(v) => onSave(v ? { hostApiWorkspaceWrite: true } : { hostApiWorkspaceWrite: false, hostApiShell: false })} />
      <Switch label="Allow remote full shell" checked={prefs.hostApiShell === true && prefs.hostApiWorkspaceWrite === true}
        disabled={prefs.hostApiWorkspaceWrite !== true}
        hint="Needs remote edits above. Gives a paired device an unrestricted shell. Applies after the core restarts; devices must re-pair to receive it."
        onChange={(v) => onSave({ hostApiShell: v })} />
      <AllowedOriginsEditor origins={prefs.hostApiWebOrigins ?? []} onChange={(next) => onSave({ hostApiWebOrigins: next })} />
      <p className="st-hint">Applies on the next core start.</p>
    </div>
  );
}

/** Shown instead of an empty card when this core does not serve the Host API to this window (404 HOST_API_DISABLED or
 *  a missing host proof, e.g. an adopted core). */
export const PAIRING_UNAVAILABLE_HINT = "The pairing listener is off. Turn on \u201cServe the pairing listener (TLS)\u201d above, then restart the core to pair a phone or browser.";

/** `client`: the SSH server's pairing client (SSH server mode); `ssh`: the core is the server's, so the desktop's own
 *  capability switches (which configure this computer's core) are not shown and the errors say how to fix the server. */
export default function HostApiPairing({ client: clientOverride, ssh = false }: { client?: CoreClient; ssh?: boolean } = {}): ReactNode {
  const env = useEnv();
  const host = env.host;
  const client = clientOverride ?? env.client;
  const [devices, setDevices] = useState<HostDevice[] | null>(null);
  const [prefs, setPrefs] = useState<HostApiPrefs | null>(null);
  const [pin, setPin] = useState<HostPin | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [also, setAlso] = useState<AlsoState | null>(null);
  const [alsoChecked, setAlsoChecked] = useState<string[]>([]);
  const askSeq = useRef(0);
  const syncKind = useRef<string | null>(null);

  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  useEffect(() => {
    let live = true;
    void host.getExtraPrefs?.().then((p) => {
      if (live) setPrefs({ hostApiTls: p.hostApiTls, hostApiRead: p.hostApiRead, hostApiCompose: p.hostApiCompose, hostApiPush: p.hostApiPush, hostApiToolApprovals: p.hostApiToolApprovals, hostApiWorkspaceWrite: p.hostApiWorkspaceWrite === true, hostApiShell: p.hostApiShell === true, hostApiWebOrigins: p.hostApiWebOrigins ?? [] });
    }, (e) => { if (live) setError(describeError(e)); });
    return () => { live = false; };
  }, [host]);
  const savePrefs = async (patch: Partial<HostApiPrefs>) => {
    if (!prefs) return;
    const before = prefs;
    // The switch must not show a value the host refused to store (R-020 B#8).
    setPrefs({ ...prefs, ...patch });
    try { await host.setExtraPrefs?.(patch); } catch (e) { setPrefs(before); setError(describeError(e)); }
  };
  const refresh = useCallback(async () => {
    // A failed first load keeps the card hidden; a later failure keeps the last list and shows why.
    try {
      const d = await loadDevices(client, { alive: () => alive.current });
      if (alive.current) setDevices(d);
    } catch (e) { if (alive.current) setError(pairingError(ssh, e)); }
  }, [client, ssh]);
  // On mount and on window focus: a core restarted with the flag, or a proof that arrived late, shows the card.
  useRefreshOnFocus(() => void refresh());
  useEffect(() => {
    if (!pin) return;
    const t = window.setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= pin.expiresAt) setPin(null);
    }, 1000);
    return () => window.clearInterval(t);
  }, [pin]);

  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await f(); } catch (e) { setError(pairingError(ssh, e)); } finally { setBusy(false); }
  };
  const closeConfirm = () => { askSeq.current++; setConfirming(null); setAlso(null); setAlsoChecked([]); };
  // Which offline-sync devices could be the same phone: read fresh when the confirmation opens. Any failure (feature off,
  // 404, core down) only turns the extra list into a note: the Live Chat revoke itself never depends on it.
  const askRevoke = (id: string) => {
    const seq = ++askSeq.current;
    setConfirming(id); setAlso(null); setAlsoChecked([]); setNotice(null);
    const device = devices?.find((d) => d.deviceId === id);
    // SSH server mode has no offline sync on this core (its route is refused there), so there is no other list to read.
    if (ssh) { setAlso({ candidates: [], unavailable: false }); return; }
    void loadSyncStatus(client).catch(() => null).then((status) => {
      syncKind.current = status?.storeKind ?? null;
      if (!alive.current || askSeq.current !== seq || !device) return;
      const candidates = status ? offlineCandidates(device, status.devices) : [];
      setAlso({ candidates, unavailable: status === null });
      setAlsoChecked(candidates.filter((c) => c.checked).map((c) => c.deviceId));
    });
  };
  const toggleAlso = (id: string) => setAlsoChecked((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  const revokeSelected = async (id: string) => {
    const device = devices?.find((d) => d.deviceId === id);
    const extras = (also?.candidates ?? []).filter((c) => alsoChecked.includes(c.deviceId));
    const outcomes = await runRevokes([
      { label: device?.name ?? "this device", run: () => revokeDevice(client, id) },
      ...extras.map((c) => ({ label: `${c.label} (offline sync)`, run: async () => { await revokeSyncDevice(client, c.deviceId); return true; } })),
    ], (e) => describeSyncError(e, syncKind.current) ?? describeError(e));
    const summary = summarizeRevokes(outcomes);
    if (outcomes[0].ok) { closeConfirm(); await refresh(); }
    if (summary.ok) setNotice(extras.length ? `${summary.text} Change the sync storage password too (Phone and web sync).` : null);
    else setError(summary.text);
  };
  return (
    <div className="st-stack">
      {!ssh && prefs && host.getExtraPrefs ? <HostApiSettingsView prefs={prefs} onSave={(patch) => void savePrefs(patch)} /> : null}
      {devices === null
        ? ssh
          ? <p className="st-hint" role="status">{error ?? SSH_CHECKING_TEXT}</p>
          : <div className="st-stack" role="status">
            <p className="st-hint">{prefs?.hostApiTls ? "The pairing listener is saved on, but the running core was started before that. Restart the core to apply it." : PAIRING_UNAVAILABLE_HINT}</p>
            {prefs?.hostApiTls ? <div className="st-row"><Button onClick={() => shellBus.publish({ type: "goto-section", section: "settings", anchor: "server" })}>Open Server &amp; Backend</Button></div> : null}
          </div>
        : <HostApiPairingView
            devices={devices} pin={pin} now={now} busy={busy} error={error} notice={notice} confirming={confirming}
            also={also} alsoChecked={alsoChecked} onToggleAlso={toggleAlso}
            onShowPin={() => void run(async () => { const p = await mintPin(client); setNow(Date.now()); setPin(p); })}
            onAskRevoke={askRevoke}
            onCancelRevoke={closeConfirm}
            onRevoke={(id) => void run(() => revokeSelected(id))}
          />}
    </div>
  );
}

export { copyText };
