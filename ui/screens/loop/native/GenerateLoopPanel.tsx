import { useState, type ReactNode } from "react";
import { generateLoop, validateLoopSpec, type LoopSpec } from "../../../../loop-kit/packages/generator/src/index.ts";

interface Props {
  testCommand: string | null;
  onApply: (spec: LoopSpec) => void;
  onClose: () => void;
}

/** Generate a LoopSpec with loop-kit's generator and preview it before adding it to the project. */
export function GenerateLoopPanel({ testCommand, onApply, onClose }: Props): ReactNode {
  const [goal, setGoal] = useState("");
  const [criteria, setCriteria] = useState("");
  const [spec, setSpec] = useState<LoopSpec | null>(null);
  const [error, setError] = useState<string | null>(null);

  const generate = () => {
    try {
      const next = generateLoop({
        id: crypto.randomUUID(),
        goal,
        acceptanceCriteria: criteria.split("\n").map((s) => s.trim()).filter(Boolean),
        ...(testCommand ? { testCommand } : {}),
      });
      const issues = validateLoopSpec(next, { allowedVerify: testCommand });
      if (issues.length) { setError(issues[0]!.message); return; }
      setSpec(next); setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The loop could not be generated.");
    }
  };

  return (
    <div className="loop-confirm" role="region" aria-label="Generate a loop">
      <div className="loop-field"><span>Goal</span><textarea value={goal} rows={3} placeholder="What should this loop achieve?" onChange={(e) => { setGoal(e.target.value); setSpec(null); }} /></div>
      <div className="loop-field"><span>Acceptance criteria, one per line</span><textarea value={criteria} rows={3} placeholder="The login redirect works and its test passes." onChange={(e) => { setCriteria(e.target.value); setSpec(null); }} /></div>
      {error ? <p className="loop-warn" role="alert">{error}</p> : null}
      {spec ? (
        <div role="status">
          <p className="loop-native-hint">Generated from loop-kit · {spec.stages.length} stages · budget {spec.limits.maxIterations} iterations</p>
          <ul className="loop-list">{spec.stages.map((s) => <li key={s.id} className="loop-row-name">{s.name} · {s.kind}</li>)}</ul>
        </div>
      ) : null}
      <div className="loop-inline">
        <button type="button" className="loop-btn loop-btn-primary" disabled={!goal.trim()} onClick={generate}>Generate</button>
        <button type="button" className="loop-btn" disabled={!spec} onClick={() => spec && onApply(spec)}>Apply</button>
        <button type="button" className="loop-btn" onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}
