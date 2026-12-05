// "Add process": the catalog grouped by PROCESS_GROUPS, each entry with its description, what it needs and produces, and its requirements.
import type { ReactNode } from "react";
import { PROCESS_CATALOG, PROCESS_GROUPS, type ProcessId } from "./processes.ts";
import { needsText, producesText, requirementChips } from "./compose.ts";

interface Props { onPick: (id: ProcessId) => void; onCancel: () => void }

export function ProcessPicker({ onPick, onCancel }: Props): ReactNode {
  return (
    <section className="loop-card" aria-label="Add process" onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }}>
      <div className="loop-inline"><h3 className="loop-subhead">Add process</h3><span className="loop-spacer" /><button type="button" className="loop-btn" autoFocus onClick={onCancel}>Cancel</button></div>
      <p className="loop-native-hint">The new step is added after the selected step.</p>
      {PROCESS_GROUPS.map((g) => {
        const items = PROCESS_CATALOG.filter((p) => p.group === g);
        return items.length === 0 ? null : (
          <div key={g}>
            <h4 className="loop-subhead">{g}</h4>
            <ul className="loop-picker">
              {items.map((p) => (
                <li key={p.id}>
                  <button type="button" className="loop-picker-item" onClick={() => onPick(p.id)}>
                    <span className="loop-picker-name">{p.name}</span>
                    <span className="loop-native-hint">{p.description}</span>
                    <span className="loop-native-hint">{[needsText(p.id), producesText(p.id)].filter(Boolean).join(" · ")}</span>
                    <span className="loop-picker-chips">{requirementChips(p.id).map((c) => <span key={c} className="loop-chip">{c}</span>)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </section>
  );
}
