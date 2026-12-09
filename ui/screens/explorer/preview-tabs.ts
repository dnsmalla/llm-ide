// "Open files in preview tabs": when on (the default, VS Code behaviour), a single click in the tree opens a
// temporary tab that the next single click replaces; when off, every opened file keeps its own tab.
// Remembered per viewer in webview localStorage; storage is untrusted and may be unavailable, so reads
// accept only the exact stored values and every access is guarded. Pure apart from the KV it is given.
import type { KV } from "./session";

export const PREVIEW_TABS_KEY = "llmide.explorer.previewTabs";

export function readPreviewTabs(kv: KV | null): boolean {
  if (!kv) return true;
  try {
    return kv.getItem(PREVIEW_TABS_KEY) !== "off";
  } catch {
    return true;
  }
}

export function writePreviewTabs(kv: KV | null, on: boolean): void {
  if (!kv) return;
  try {
    kv.setItem(PREVIEW_TABS_KEY, on ? "on" : "off");
  } catch {
    /* storage unavailable or full: the choice applies for this session only */
  }
}
