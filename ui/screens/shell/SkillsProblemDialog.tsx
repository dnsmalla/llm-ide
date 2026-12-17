// The popup for skills the app needs, could not find and could not repair (see skills-check.ts).
import { useEffect, useRef } from "react";
import { useDialogFocus } from "../../kit/src/components/useDialogFocus";
import { safeText } from "./safe-text";
import type { SkillsProblem } from "./skills-check";

export function SkillsProblemDialog({ problem, busy, onRetry, onOpenLibrary, onClose }: { problem: SkillsProblem; busy: boolean; onRetry: () => void; onOpenLibrary: () => void; onClose: () => void }) {
  const card = useRef<HTMLDivElement>(null);
  useDialogFocus(card);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="sh-modal" role="alertdialog" aria-modal="true" aria-labelledby="sh-skills-title" aria-describedby="sh-skills-body">
      <div ref={card} className="sh-modal-card">
        <h2 id="sh-skills-title" className="sh-panel-title">Some required skills are missing</h2>
        <div id="sh-skills-body">
          <p>LLM-IDE tried to install them and could not. Loop, Factory and meeting steps that use these skills will fail:</p>
          <ul>{problem.missing.map((name) => <li key={name}>{safeText(name, 100)}</li>)}</ul>
          <p>{problem.reason ? `Reason: ${safeText(problem.reason, 400)}` : "Central Skills was updated, but the new version does not have them. Update LLM-IDE."}</p>
        </div>
        <div className="sh-form-actions">
          <button type="button" className="sh-button sh-button-primary" data-autofocus disabled={busy} onClick={onRetry}>{busy ? "Trying…" : "Try again"}</button>
          <button type="button" className="sh-button" onClick={onOpenLibrary}>Open Library</button>
          <button type="button" className="sh-button" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
