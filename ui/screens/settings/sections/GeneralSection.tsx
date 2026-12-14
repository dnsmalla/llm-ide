import { useEffect, useState } from "react";
import { THEME_CHOICES, TRAY_TEXT } from "../misc-model.ts";
import { LANGUAGES, PREFS_TEXT, UserPrefsModel, isLanguage, type PrefsState } from "../app-model.ts";
import { useEnv, useModel, useRefreshOnFocus, useStore } from "../context.tsx";
import type { ThemeChoice } from "../host.ts";
import { ErrorText, Field, NeedsHost, Switch } from "../ui.tsx";
import { TerminalToggle } from "./SimpleSections.tsx";
import AccountSection from "./AccountSection.tsx";
import { MeetingVoices } from "./MeetingVoices.tsx";
import { defaultKv } from "../../explorer/session.ts";
import { readPreviewTabs, writePreviewTabs } from "../../explorer/preview-tabs.ts";

/** Explorer: single click opens a temporary tab (on) or a normal tab (off). Remembered on this computer. */
function PreviewTabsSwitch() {
  const [on, setOn] = useState(() => readPreviewTabs(defaultKv()));
  return (
    <Switch
      label="Open files in preview tabs"
      hint="On: a single click in the file tree opens a temporary tab that the next single click replaces (double-click keeps it). Off: every file opens in its own tab."
      checked={on}
      onChange={(v) => { writePreviewTabs(defaultKv(), v); setOn(v); }}
    />
  );
}

/**
 * The synced preferences (Mac: "Preferences (synced)"). Controls stay disabled while unloaded or saving. "Saving…"
 * shows during a save, and a failed first load offers Retry (the Mac's Retry button) instead of a dead error line.
 */
export function PrefsBlock({ m, s }: { m: Pick<UserPrefsModel, "load" | "setLanguage" | "setNativePlugins">; s: PrefsState }) {
  const p = s.prefs;
  return (
    <div className="st-stack">
      <span className="st-label">Preferences (synced)</span>
      <ErrorText text={s.error} />
      {p ? (
        <>
          <Field label="Language" hint={PREFS_TEXT.languageHint}>
            <select className="st-select" value={isLanguage(p.language) ? p.language : "en"} disabled={s.saving} onChange={(e) => void m.setLanguage(e.target.value)}>
              {LANGUAGES.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
            </select>
          </Field>
          <Switch label={PREFS_TEXT.nativeTitle} hint={PREFS_TEXT.nativeHint} checked={p.nativePlugins ?? true} disabled={s.saving} onChange={(v) => void m.setNativePlugins(v)} />
          {s.saving ? <p className="st-hint" role="status">Saving…</p> : null}
          {s.saved ? <p className="st-ok" role="status">Saved.</p> : null}
        </>
      ) : s.error ? (
        <button type="button" className="st-btn" onClick={() => void m.load()}>Retry</button>
      ) : (
        <p className="st-hint" role="status">Loading...</p>
      )}
    </div>
  );
}

/** The Mac's "General" group: Appearance, the menu-bar icon, synced preferences (language, native plugins), the agent meeting's voices, plus Account. */
export default function GeneralSection() {
  const { client, host } = useEnv();
  const [theme, setTheme] = useState<ThemeChoice | null>(null);
  const [themeError, setThemeError] = useState<string | null>(null);
  useEffect(() => { setTheme(host.getTheme?.() ?? null); }, [host]);
  const chooseTheme = async (id: ThemeChoice) => {
    const previous = theme;
    setThemeError(null);
    setTheme(id);
    try {
      await host.setTheme?.(id);
      setTheme(host.getTheme?.() ?? id);
    } catch {
      setTheme(previous);
      setThemeError("The host could not change the theme.");
    }
  };
  const [trayIcon, setTrayIcon] = useState<boolean | null>(null);
  const [trayError, setTrayError] = useState<string | null>(null);
  const [keepRunning, setKeepRunning] = useState<boolean | null>(null);
  useEffect(() => {
    if (!host.getTrayIcon) return;
    let live = true;
    host.getTrayIcon().then((v) => { if (live) setTrayIcon(v); }, () => { if (live) setTrayIcon(null); });
    host.getKeepRunning?.().then((v) => { if (live) setKeepRunning(v); }, () => { if (live) setKeepRunning(null); });
    return () => { live = false; };
  }, [host]);
  const toggleKeepRunning = async (on: boolean) => {
    if (!host.setKeepRunning) return;
    setKeepRunning(on);
    setTrayError(null);
    try {
      setKeepRunning(await host.setKeepRunning(on));
    } catch {
      setTrayError("The host could not change “keep running when the window is closed”.");
      try { setKeepRunning(await host.getKeepRunning?.() ?? null); } catch { /* leave as is */ }
    }
  };
  const toggleTray = async (on: boolean) => {
    if (!host.setTrayIcon) return;
    setTrayIcon(on); // optimistic; corrected by the host's answer
    setTrayError(null);
    try {
      setTrayIcon(await host.setTrayIcon(on));
      // Hiding the icon also turns keep-running off in the host.
      if (host.getKeepRunning) setKeepRunning(await host.getKeepRunning());
    } catch {
      setTrayError("The host could not change the menu-bar icon.");
      try { setTrayIcon(await host.getTrayIcon?.() ?? null); } catch { /* leave as is */ }
    }
  };
  const m = useModel(() => new UserPrefsModel(client));
  const s = useStore(m);
  useRefreshOnFocus(() => void m.load());
  return (
    <div className="st-stack">
      <div className="st-stack" role="radiogroup" aria-label="Theme">
        <h3 className="st-label">Appearance</h3>
        {host.getTheme && host.setTheme ? THEME_CHOICES.map((t) => (
          <label key={t.id} className="st-row">
            <input type="radio" name="theme" checked={theme === t.id} onChange={() => void chooseTheme(t.id)} />
            {t.label}
          </label>
        )) : <NeedsHost what="The theme choice" />}
        <p className="st-hint">The theme applies at once and is remembered on this computer.</p>
        <ErrorText text={themeError} />
      </div>
      <h3 className="st-label">Desktop</h3>
      {host.getTrayIcon && host.setTrayIcon ? (
        <div className="st-stack">
          {trayIcon === null ? (
            <p className="st-hint" role="status">Reading the menu-bar setting...</p>
          ) : (
            <Switch label={TRAY_TEXT.label} hint={TRAY_TEXT.hint} checked={trayIcon} onChange={(v) => void toggleTray(v)} />
          )}
          {trayIcon === true && keepRunning !== null && host.setKeepRunning ? (
            <Switch label={TRAY_TEXT.keepRunningLabel} hint={TRAY_TEXT.keepRunningHint} checked={keepRunning} onChange={(v) => void toggleKeepRunning(v)} />
          ) : null}
          {trayError ? <ErrorText text={trayError} /> : null}
        </div>
      ) : null}
      <h3 className="st-label">Preferences</h3>
      <PrefsBlock m={m} s={s} />
      <h3 className="st-label">Explorer</h3>
      <PreviewTabsSwitch />
      <h3 className="st-label">Meeting voices</h3>
      <MeetingVoices />
      <h3 className="st-label">Terminal</h3>
      <TerminalToggle host={host} />
      <h3 className="st-label">Account</h3>
      <div className="st-stack">
        <AccountSection />
      </div>
    </div>
  );
}
