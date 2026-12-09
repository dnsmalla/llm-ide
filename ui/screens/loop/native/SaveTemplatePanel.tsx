// "Save as my template": asks a name (prefilled) and a one-line summary, and shows the store's refusal when it cannot save.
import { useState, type ReactNode } from "react";
import { Form } from "@llmide/ui-kit";

interface Props { initialName: string; onSave: (name: string, summary: string) => void; onCancel: () => void; error: string | null }

export function SaveTemplatePanel({ initialName, onSave, onCancel, error }: Props): ReactNode {
  const [name, setName] = useState(initialName);
  const [summary, setSummary] = useState("");
  return (
    <div className="loop-confirm" role="dialog" aria-label="Save as my template" onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }}>
      <Form onSubmit={() => onSave(name, summary)}>
        <label className="loop-field"><span>Template name</span><input autoFocus value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="loop-field"><span>One-line summary</span><input value={summary} onChange={(e) => setSummary(e.target.value)} /></label>
        {error ? <p className="loop-warn" role="alert">{error}</p> : null}
        <div className="loop-inline">
          <button type="button" className="loop-btn" onClick={onCancel}>Cancel</button>
          <button type="submit" className="loop-btn loop-btn-primary" disabled={!name.trim()}>Save template</button>
        </div>
      </Form>
    </div>
  );
}
