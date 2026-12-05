// The Steps tab's "Structure" section: the structure check's errors, then warnings, each with its one-click fix.
import type { ReactNode } from "react";
import type { Issue, Structure } from "./structure.ts";

interface Props { structure: Structure; /** False for a built-in loop: its issues are information, not enforced at ▶ Run. */ enforced: boolean; /** Null: a locked (built-in) loop, shown without fix buttons. */ onFix: ((issue: Issue) => void) | null }

export function StructurePanel({ structure, onFix, enforced }: Props): ReactNode {
  const { errors, warnings } = structure;
  const row = (i: Issue, tone: "error" | "warning", k: number): ReactNode => (
    <li key={`${tone}${k}`} className="loop-structure-row" data-tone={tone}>
      <span className="loop-chip" data-tone={tone === "error" && enforced ? "danger" : "muted"}>{tone === "error" ? (enforced ? "Error" : "Note") : "Warning"}</span>
      <span className="loop-structure-text">{i.text}</span>
      {i.fix && onFix ? <button type="button" className="loop-btn" onClick={() => onFix(i)}>{i.fix.label}</button> : null}
    </li>
  );
  return (
    <section className="loop-card" aria-label="Structure">
      <h3 className="loop-subhead">Structure</h3>
      {errors.length + warnings.length === 0 ? <p className="loop-native-hint" role="status">Structure looks right.</p> : <ul className="loop-structure" role="status">{errors.map((e, k) => row(e, "error", k))}{warnings.map((w, k) => row(w, "warning", k))}</ul>}
    </section>
  );
}
