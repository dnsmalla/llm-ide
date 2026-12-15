// Appearance, Workspace, Features: small sections that share one file (one lazy chunk each
// is not worth it for a few lines; the heavy ones have their own files).
import { useEffect, useState } from "react";
import { HOME_CHOICES, readHome, SECTIONS, storeHome } from "@llmide/screens/shell";
import { shellBus } from "../../shell/bus";
import { describeError } from "../errors.ts";
import { useEnv } from "../context.tsx";
import type { SettingsHost } from "../host.ts";
import { Button, ErrorText, NeedsHost, Switch } from "../ui.tsx";

export function WorkspaceSection() {
  const { host } = useEnv();
  const [home, setHome] = useState(() => readHome());
  const [homeSaved, setHomeSaved] = useState(false);
  const project = host.activeProjectPath?.() ?? null;
  return (
    <div className="st-stack">
      <div className="st-info-card"><span className="st-label">Active project</span>{host.activeProjectPath ? <p>{project ?? "No project is open."}</p> : <NeedsHost what="The active project" />}</div>
      <div className="st-row">
        <Button onClick={() => shellBus.publish({ type: "goto-section", section: "library" })}>Open Library</Button>
        <span className="st-hint">Choose Connectors in the Library sidebar for source credentials and syncing; they are not duplicated here.</span>
      </div>
      <label className="st-field">
        <span className="st-label">Home page</span>
        <select
          className="st-select"
          value={home}
          onChange={(e) => {
            const id = e.currentTarget.value;
            if (!(HOME_CHOICES as readonly string[]).includes(id)) return;
            const next = id as (typeof HOME_CHOICES)[number];
            setHome(next);
            storeHome(next);
            // storeHome swallows a storage failure; say "saved" only when the choice reads back.
            setHomeSaved(readHome() === next);
          }}
        >
          {SECTIONS.filter((s) => (HOME_CHOICES as readonly string[]).includes(s.id)).map((s) => (
            <option key={s.id} value={s.id}>{s.label}</option>
          ))}
        </select>
        <span className="st-hint" role="status">{homeSaved ? "Home page saved." : "Applies at once."}</span>
      </label>
    </div>
  );
}

export function TerminalToggle({ host }: { host: SettingsHost }) {
  const { getExtraPrefs, setExtraPrefs } = host;
  const [on, setOn] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void getExtraPrefs?.().then((p) => { if (live) setOn(p.terminal); }, (e) => { if (live) setError(describeError(e)); });
    return () => { live = false; };
  }, [getExtraPrefs]);
  if (!getExtraPrefs || !setExtraPrefs) return <NeedsHost what="The Terminal switch" />;
  if (on === null) return error ? <ErrorText text={error} /> : null;
  return <><Switch label="Terminal" checked={on} hint="Opens a shell inside the app after a native confirmation. Applies next launch." onChange={(v) => { setOn(v); setError(null); void setExtraPrefs({ terminal: v }).catch(() => { setOn(!v); setError("The host could not change the Terminal switch."); }); }} /><ErrorText text={error} /></>;
}
