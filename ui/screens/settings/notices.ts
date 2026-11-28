// The Server & Backend status rows (pure; ServerSection renders them).
import type { Health } from "./decoders.ts";
import type { DiagnosticsInfo } from "./host.ts";
import { coreTrustLabel, coreTrustTone } from "./misc-model.ts";

// ---- Server & Backend rows (pure; the section renders them) -------------------------------------------

export interface ServerRow {
  label: string;
  value: string;
  tone?: "ok" | "warning";
}

export function serverRows(info: DiagnosticsInfo | null, health: Health | null): ServerRow[] {
  const rows: ServerRow[] = [];
  rows.push(health ? { label: "Backend", value: health.status === "ok" ? "Running" : `Reports ${health.status}`, tone: health.status === "ok" ? "ok" : "warning" } : { label: "Backend", value: "No answer", tone: "warning" });
  if (health) {
    const failing = Object.entries(health.checks).filter(([, ok]) => !ok).map(([k]) => k);
    rows.push({ label: "Health checks", value: failing.length === 0 ? "All passing" : "Needs attention", tone: failing.length === 0 ? "ok" : "warning" });
  }
  if (info) {
    if (info.coreState === "stopped") rows.push({ label: "Identity", value: "Stopped", tone: "warning" });
    else rows.push({ label: "Identity", value: coreTrustLabel(info.coreTrust), tone: coreTrustTone(info.coreTrust) });
  }
  return rows;
}
