// Pure parts of Appearance, Workspace, Features, Account and About.
import type { Health, Me } from "./decoders.ts";
import type { CoreTrust, DiagnosticsInfo, ThemeChoice } from "./host.ts";
import { scrubSecrets } from "./secret-field.ts";

export const THEME_CHOICES: readonly { id: ThemeChoice; label: string }[] = [
  { id: "dark", label: "Dark" },
  { id: "light", label: "Light" },
  { id: "midnight", label: "Midnight" },
];


// ---- menu-bar icon (host tray; General) --------------------------------------------------------

export interface TrayStatus {
  available: boolean;
  closeToTray: boolean;
  iconVisible: boolean;
}

/** `tray_status` / `tray_set_icon_visible` answers (camelCase from the host). */
export function decodeTrayStatus(v: unknown): TrayStatus | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.available !== "boolean" || typeof o.closeToTray !== "boolean" || typeof o.iconVisible !== "boolean") return null;
  return { available: o.available, closeToTray: o.closeToTray, iconVisible: o.iconVisible };
}

export const TRAY_TEXT = {
  label: "Menu-bar icon",
  hint: "Shows the LLM-IDE icon in the menu bar. Hiding it also turns off “close to tray”, so the window can never become unreachable.",
  unavailable: "This desktop does not provide a menu-bar icon.",
  keepRunningLabel: "Keep running when the window is closed",
  keepRunningHint: "Closing the window hides LLM-IDE in the menu bar and the core keeps running, so the iPhone (Talk) can still reach this computer. Quit from the menu-bar icon to stop it.",
} as const;

// ---- live-then-archive mode (host pref, applies at next start) ---------------------------------

export type LtaMode = "off" | "shadow" | "on";
export const LTA_MODES: readonly LtaMode[] = ["off", "shadow", "on"];

export const LTA_TEXT = {
  title: (m: LtaMode): string => (m === "off" ? "Off" : m === "shadow" ? "Shadow" : "On"),
  explanation: (m: LtaMode): string =>
    m === "off"
      ? "Chats work as they always did. Nothing is archived, and signing out clears ordinary chats."
      : m === "shadow"
        ? "A trial run. Chats are copied into files on this computer and checked, but nothing is deleted from the server, and signing out keeps your chats."
        : "Chats live on this computer. At quit they are saved and checked, then the server's working copy is removed. Deleting a chat removes it everywhere.",
  restartNote: "A change applies the next time you open the app.",
  offConfirmTitle: "Turn archiving off?",
  offConfirmMessage:
    "Chats already archived on this computer are kept. New chats stop being archived, and signing out clears ordinary chats again.",
} as const;

/** Switching to Off from On (stored or running) needs a confirmation first. */
export function needsOffConfirm(selected: LtaMode, launch: LtaMode, next: LtaMode): boolean {
  return next === "off" && (selected === "on" || launch === "on");
}

export function ltaNeedsRestart(selected: LtaMode, launch: LtaMode): boolean {
  return selected !== launch;
}

/** The restart line under the archive mode: a pending change names the mode this session still runs with (Mac parity). */
export function ltaRestartText(selected: LtaMode, launch: LtaMode): string {
  return ltaNeedsRestart(selected, launch) ? `${LTA_TEXT.restartNote} This session is still running with ${LTA_TEXT.title(launch)}.` : LTA_TEXT.restartNote;
}

export function isLtaMode(v: unknown): v is LtaMode {
  return v === "off" || v === "shadow" || v === "on";
}

// ---- Features ---------------------------------------------------------------------------------

export interface FeatureRows {
  allOn: boolean;
  enabled: string[];
  note: string;
}

/** `/health` features: null (unset) means every feature is on. Read-only: no toggling here. */
export function featureRows(h: Health | null): FeatureRows {
  if (!h) return { allOn: false, enabled: [], note: "The backend did not answer, so the feature set is unknown." };
  if (h.features === null) return { allOn: true, enabled: [], note: "Every feature is on." };
  const enabled = h.features.slice().sort((a, b) => a.localeCompare(b));
  return { allOn: false, enabled, note: "A change to the feature set applies the next time the backend starts." };
}

// ---- Account / About ---------------------------------------------------------------------------

export function coreTrustLabel(t: CoreTrust): string {
  if (t === "spawned") return "Spawned by this app (identity verified)";
  // The ssh forward was verified by its host key (pinned at the first trust), so it is not an unverified adopted core.
  if (t === "ssh-pinned") return "SSH server (host key pinned)";
  return "Adopted (unverified): the app found a core already running and could not verify it started it";
}

export function coreTrustTone(t: CoreTrust): "ok" | "warning" {
  return t === "spawned" || t === "ssh-pinned" ? "ok" : "warning";
}

export const SIGN_OUT_TEXT = {
  title: "Sign out?",
  message: "You will be signed out of this app. Your chats, notes and settings stay on this computer and are there when you sign in again.",
} as const;

export function accountLine(me: Me | null, unreachable = false): string {
  return me ? `${me.displayName} (${me.email})` : unreachable ? "Could not reach the backend" : "Not signed in";
}

/** Plain-text diagnostics for support. Contains versions, states and paths only; every line also
 *  goes through the credential scrubber, and the account line carries no token. */
export function buildDiagnostics(info: DiagnosticsInfo, health: Health | null, now: Date = new Date()): string {
  const lines = [
    `LLM-IDE diagnostics, ${now.toISOString()}`,
    `App version: ${info.appVersion}`,
    `Platform: ${info.platform}`,
    `Core: ${coreTrustLabel(info.coreTrust)}`,
    `Core log: ${info.coreLogPath ?? "not available"}`,
    `Backend status: ${health ? health.status : "no answer"}`,
    `API version: ${health ? health.apiVersion : "unknown"}`,
    `Schema version: ${health?.schemaVersion ?? "unknown"}`,
    `Features: ${health ? (health.features === null ? "all" : health.features.join(", ") || "none") : "unknown"}`,
    `Checks: ${health ? Object.entries(health.checks).map(([k, v]) => `${k}=${v ? "ok" : "fail"}`).join(", ") || "none" : "unknown"}`,
  ];
  return scrubSecrets(lines.join("\n"));
}
