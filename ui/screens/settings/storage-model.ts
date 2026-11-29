// Settings > Storage & history, "Disk usage": decode the host's storage report and describe its rows.
import type { StorageDiskReport, StorageItem } from "./host.ts";

const KINDS = ["data", "cache", "log", "work", "build"] as const;

export const KIND_LABEL: Record<StorageItem["kind"], string> = { data: "Your data", cache: "Cache", log: "Logs", work: "Work in progress", build: "Build output" };

/** The report, or null when its shape is wrong (the answer crosses the IPC boundary). Totals are recomputed, not trusted. */
export function decodeStorageDisk(v: unknown): StorageDiskReport | null {
  if (!v || typeof v !== "object" || !Array.isArray((v as { items?: unknown }).items)) return null;
  const items: StorageItem[] = [];
  for (const raw of (v as { items: unknown[] }).items) {
    if (!raw || typeof raw !== "object") return null;
    const o = raw as Record<string, unknown>;
    const kind = KINDS.find((k) => k === o.kind);
    if (typeof o.id !== "string" || typeof o.label !== "string" || typeof o.location !== "string" || typeof o.note !== "string" || typeof o.clearable !== "boolean" || !kind) return null;
    if (typeof o.bytes !== "number" || !Number.isFinite(o.bytes) || o.bytes < 0) return null;
    items.push({ id: o.id, label: o.label, location: o.location, bytes: o.bytes, kind, clearable: o.clearable, note: o.note });
  }
  return { items, totalBytes: items.reduce((n, i) => n + i.bytes, 0) };
}

export const offersClear = (i: StorageItem): boolean => i.clearable;

export const confirmText = (i: StorageItem, fmt: (n: number) => string): string => `${i.note} This deletes ${fmt(i.bytes)} from ${i.location}.`;
