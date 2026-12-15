// Settings → Phone and browser, in two tabs so the two ways a phone or browser connects are never mixed:
//   Online  — live pairing with this desktop (Host API PIN and QR, paired devices, revoke); the desktop must be on.
//   Offline — encrypted sync storage the phone and web app read while the desktop is off.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { inRemoteMode, inSshMode, invokeHost } from "../../shell/host.ts";
import { useEnv } from "../context.tsx";
import { describeError } from "../errors.ts";
import { sshPairingClient } from "../ssh-pairing-client.ts";
import { ErrorText, Panel, Panels, Switch } from "../ui.tsx";
import ChromeExtensionPairing, { chromeCardVisible } from "./ChromeExtensionPairing.tsx";
import HostApiPairing from "./HostApiPairing.tsx";
import SyncSection from "./SyncSection.tsx";

/** SSH server mode, Phone Talk off: the server core's phone listener is not on, and this computer's core (pairing and
 *  sync) is not the one the phone would reach. Only Talk over Tailscale pairs a phone with the server. */
export const SSH_UNAVAILABLE_NOTE = "Phone and browser pairing needs this computer's own core. Turn on Phone Talk over Tailscale to pair an iPhone with this server for voice Talk.";
export const SSH_PHONE_TALK_HINT = "Lets your iPhone talk to this server's Claude by voice over Tailscale, also while this computer is off. Applies the next time the server core starts (Server → Stop server, then Connect).";
/** Shown under SSH_UNAVAILABLE_NOTE when the switch is off: turning it off cuts access only at the next core start. */
export const SSH_OFF_RESTART_NOTE = "A phone that is already paired keeps access until the server core restarts: use Server → Stop server, then Connect. To remove a phone now, turn this back on and press Revoke.";

type Tab = "online" | "offline";
const TABS: readonly { id: Tab; label: string; hint: string }[] = [
  { id: "online", label: "Online", hint: "Chat, run tasks and start runs live, while this desktop is on." },
  { id: "offline", label: "Offline", hint: "Read your chats, meetings and plans from your own storage while this desktop is off." },
];

/** SSH server mode: Talk over Tailscale is a desktop pref (applies at the next server core start). Pairing runs on the
 *  server core through the host's forward, and only when the pref is on. Offline sync does not exist in this mode. */
function SshMobile(): ReactNode {
  const env = useEnv();
  // null until the stored pref is read: the switch is disabled and neither the note nor the pairing card shows.
  const [on, setOn] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const intended = useRef<boolean | null>(null); // the latest value the user chose; a load result never overwrites it
  const stored = useRef<boolean | null>(null); // the last value the host confirmed
  const queue = useRef<Promise<void>>(Promise.resolve()); // saves run one after another, so quick toggles land in order
  const client = useMemo(() => sshPairingClient({ invoke: invokeHost }), []);
  useEffect(() => {
    let live = true;
    void env.host.getExtraPrefs?.().then((p) => {
      if (!live) return;
      stored.current = p.sshPhoneTalk === true;
      if (intended.current === null) setOn(stored.current);
    }, (e) => { if (live) setError(describeError(e)); });
    return () => { live = false; };
  }, [env]);
  const save = (v: boolean) => {
    intended.current = v;
    setOn(v);
    setError(null);
    queue.current = queue.current.then(async () => {
      try {
        await env.host.setExtraPrefs?.({ sshPhoneTalk: v });
        stored.current = v;
      } catch (e) {
        setError(describeError(e));
        // No newer toggle: show what is saved (the value before this toggle when the load never answered).
        if (intended.current === v) setOn(stored.current ?? !v);
      }
    });
  };
  return (
    <div className="st-stack">
      <Switch label="Phone Talk over Tailscale" checked={on === true} disabled={on === null} hint={SSH_PHONE_TALK_HINT} onChange={save} />
      <ErrorText text={error} />
      {on === null ? null : on ? <HostApiPairing client={client} ssh /> : (
        <>
          <p className="st-hint" role="status">{SSH_UNAVAILABLE_NOTE}</p>
          <p className="st-hint">{SSH_OFF_RESTART_NOTE}</p>
        </>
      )}
    </div>
  );
}

function LocalMobile(): ReactNode {
  const [tab, setTab] = useState<Tab>("online");
  const current = TABS.find((t) => t.id === tab)!;
  return (
    <Panels>
      <Panel title="Phone and browser">
      <div className="st-tabs" role="tablist" aria-label="Phone and browser connection">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" id={`mobile-tab-${t.id}`} aria-selected={tab === t.id} aria-controls={`mobile-pane-${t.id}`} className="st-tab" onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`mobile-pane-${tab}`} aria-labelledby={`mobile-tab-${tab}`} className="st-stack">
        <p className="st-hint">{current.hint}</p>
        {tab === "online" ? <HostApiPairing /> : <SyncSection />}
      </div>
      </Panel>
      {chromeCardVisible(inSshMode(), inRemoteMode()) ? <Panel title="Chrome extension"><ChromeExtensionPairing /></Panel> : null}
    </Panels>
  );
}

// inSshMode, not useEnv().serverMode: the shell's adapter never sets that field, so it is always undefined in the app.
export default function MobileBridge(): ReactNode {
  return inSshMode() ? <SshMobile /> : <LocalMobile />;
}
