// One terminal-dock open state for every section: Explorer renders the dock inside its editor column, the shell
// renders it above the status bar for every other section. The state (and its pref) is shared.
import { useSyncExternalStore } from "react";
import { readTerminalPrefs, writeTerminalPrefs } from "../../shell/terminal-prefs";

let open = false;
let height = 260;
let loaded = false;
const listeners = new Set<() => void>();
const heightListeners = new Set<() => void>();

function ensure(): void {
  if (loaded) return;
  loaded = true;
  const prefs = readTerminalPrefs();
  open = prefs.open;
  height = prefs.height;
}

export function terminalDockOpen(): boolean {
  ensure();
  return open;
}

export function setTerminalDockOpen(next: boolean): void {
  ensure();
  if (open === next) return;
  open = next;
  writeTerminalPrefs({ open, height: readTerminalPrefs().height });
  for (const l of [...listeners]) l();
}

export function toggleTerminalDock(): void {
  setTerminalDockOpen(!terminalDockOpen());
}

/** The dock height is shared too: Explorer renders it inside its editor column, the shell above the status bar. */
export function terminalDockHeight(): number {
  ensure();
  return height;
}

export function setTerminalDockHeight(next: number): void {
  ensure();
  if (height === next) return;
  height = next;
  writeTerminalPrefs({ open, height });
  for (const l of [...heightListeners]) l();
}

export function subscribeTerminalDockHeight(listener: () => void): () => void {
  heightListeners.add(listener);
  return () => heightListeners.delete(listener);
}

export function useTerminalDockHeight(): number {
  return useSyncExternalStore(subscribeTerminalDockHeight, terminalDockHeight, () => 260);
}

export function subscribeTerminalDock(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTerminalDockOpen(): boolean {
  return useSyncExternalStore(subscribeTerminalDock, terminalDockOpen, () => false);
}
