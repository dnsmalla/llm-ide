// The selected step's settings, in the same four groups for every step kind: Basics, What it runs, Behaviour, Lessons.
import type { ReactNode } from "react";
import { SkillIdField, type SkillChoice } from "./SkillIdField";
import { MAX_LESSON_CHARS } from "./lessons.ts";
import { reviewSwitch, setReviewAfter } from "./review-ui.ts";
import { detachedFields, followsRegistry, registrySource, shownStagePrompt } from "./default-stage.ts";
import { reprocess } from "./compose.ts";
import { isFactoryLoop } from "./factory.ts";
import { stageCheck, stageKindLabel } from "./stage-labels.ts";
import type { LoopDefinition, LoopStage } from "./model.ts";

interface Props {
  loop: LoopDefinition;
  stage: LoopStage;
  skills: SkillChoice[] | null;
  testCommand: string | null;
  /** Edits this step inside the loop (a no-op once the step is gone). */
  patchStage: (fn: (s: LoopStage) => void) => void;
  onSelect: (stageId: string) => void;
  onNotice: (text: string) => void;
}

export function StepEditor({ loop, stage, skills, testCommand, patchStage, onSelect, onNotice }: Props): ReactNode {
  const stages = loop.config.stages;
  const index = stages.indexOf(stage);
  const factory = isFactoryLoop(loop);
  const review = reviewSwitch(stage);
  const hasOwnFields = stage.kind === "shellCommand" || stage.kind === "skill" || stage.kind === "testMap" || stage.kind === "codeGraph" || stage.kind === "artifactCheck";
  return (
    <section className="loop-card" aria-label="Step settings">
      <div className="loop-stage-editor-head">
        <span aria-hidden="true">{index + 1}</span>
        <span className="loop-stage-editor-title">{stage.name || "Untitled step"}</span>
        <span className="loop-chip">{stageKindLabel[stage.kind] ?? stage.kind}</span>
        <span className="loop-chip" data-tone={stage.severity === "blocking" ? "accent" : undefined}>{stage.severity === "blocking" ? "Gate" : "Advisory"}</span>
        {stage.enabled ? null : <span className="loop-chip" data-tone="muted">Off</span>}
        {stage.isDefault ? <span className="loop-chip">Built-in</span> : null}
        <span className="loop-spacer" />
        <span className="loop-native-hint">Step {index + 1} of {stages.length}</span>
        <button type="button" className="loop-btn" aria-label="Previous step" disabled={index <= 0} onClick={() => onSelect(stages[index - 1].id)}>‹</button>
        <button type="button" className="loop-btn" aria-label="Next step" disabled={index >= stages.length - 1} onClick={() => onSelect(stages[index + 1].id)}>›</button>
      </div>

      <h3 className="loop-subhead">Basics</h3>
      <div className="loop-grid">
        <label className="loop-field"><span>Name</span><input value={stage.name} onChange={(e) => patchStage((s) => { s.name = e.target.value; })} /></label>
        <label className="loop-field"><span>Gate</span><select value={stage.severity} onChange={(e) => patchStage((s) => { s.severity = e.target.value as "blocking" | "advisory"; })}><option value="blocking">Blocking: must pass</option><option value="advisory">Advisory: reported only</option></select></label>
      </div>
      <label className="loop-check"><input type="checkbox" checked={stage.enabled} onChange={(e) => patchStage((s) => { s.enabled = e.target.checked; })} /> Run this step</label>

      <h3 className="loop-subhead">What it runs</h3>
      {stage.kind === "shellCommand" ? <label className="loop-field"><span>Command</span><input value={stage.command ?? ""} placeholder="npm test" onChange={(e) => patchStage((s) => { s.command = e.target.value; })} />{testCommand && stage.command !== testCommand ? <button type="button" className="loop-btn loop-btn-start" onClick={() => patchStage((s) => { s.command = testCommand; })}>Use detected: {testCommand}</button> : null}</label> : null}
      {stage.kind === "skill" ? <>
        <SkillIdField value={stage.skillId ?? ""} skills={skills} onChange={(id) => patchStage((s) => { s.skillId = id || null; reprocess(s); })} />
        <div className="loop-grid">
          <label className="loop-field"><span>Input file or folder</span><input value={stage.targetPath ?? ""} readOnly={factory} onChange={(e) => patchStage((s) => { s.targetPath = e.target.value || null; })} /></label>
          <label className="loop-field"><span>Output file or folder (optional)</span><input value={stage.outputPath ?? ""} readOnly={factory} onChange={(e) => patchStage((s) => { s.outputPath = e.target.value || null; })} /></label>
        </div>
        {!stage.targetPath?.trim() ? <p className="loop-warn">{factory ? "This step has no input file. Set it in the Factory process (Process tab) with \"input\", e.g. \".factory/PLAN.md\"." : "This step has no input file, so the skill is not told what to read. Set one, e.g. \".\" for the whole repository or the report an earlier step writes."}</p> : null}
        <label className="loop-field"><span>Prompt (optional)</span><textarea rows={3} value={shownStagePrompt(stage)} onChange={(e) => patchStage((s) => { s.prompt = e.target.value || null; Object.assign(s, detachedFields()); })} />{followsRegistry(stage) ? <small className="loop-native-hint">Built-in prompt, revision {registrySource(stage)?.revision}. Editing it makes this stage your own.</small> : null}</label>
      </> : null}
      {stage.kind === "testMap" ? <label className="loop-field"><span>Test map operation</span><select value={stage.testOp ?? "structure"} onChange={(e) => patchStage((s) => { s.testOp = e.target.value as "structure" | "map" | "ledger"; reprocess(s); })}><option value="structure">Structure</option><option value="map">Map</option><option value="ledger">Ledger</option></select></label> : null}
      {stage.kind === "codeGraph" ? <label className="loop-field"><span>Code graph operation</span><select value={stage.graphOp ?? "snapshot"} onChange={(e) => patchStage((s) => { s.graphOp = e.target.value as "snapshot" | "verify"; reprocess(s); })}><option value="snapshot">Snapshot</option><option value="verify">Verify</option></select></label> : null}
      {stage.kind === "artifactCheck" ? <label className="loop-field"><span>Check JSON</span><textarea key={stage.id} rows={6} defaultValue={JSON.stringify(stage.check ?? {}, null, 2)} onBlur={(e) => { try { const v = JSON.parse(e.target.value) as Record<string, unknown>; patchStage((s) => { s.check = v; reprocess(s); }); } catch { onNotice("Check JSON is not valid; the previous check is unchanged."); } }} /></label> : null}
      {hasOwnFields ? null : <p className="loop-native-hint">Built in, nothing to set: <code>{stageCheck(stage)}</code></p>}

      <h3 className="loop-subhead">Behaviour</h3>
      <label className="loop-check"><input type="checkbox" checked={stage.allowsRepair} onChange={(e) => patchStage((s) => { s.allowsRepair = e.target.checked; })} /> Repair this step when it fails</label>
      {review.eligible && !factory ? <label className="loop-check"><input type="checkbox" checked={review.on} onChange={(e) => patchStage((s) => setReviewAfter(s, e.target.checked))} /> Review this step's changes{review.isDefault ? " (default)" : ""}</label> : null}
      {review.eligible && factory ? <p className="loop-native-hint">Step reviews for a Factory loop are set in the Factory process (Process tab).</p> : null}
      <label className="loop-field"><span>Timeout (seconds, empty = runner default)</span><input type="number" min={0} value={stage.timeoutSeconds ?? ""} onChange={(e) => patchStage((s) => { s.timeoutSeconds = e.target.value === "" ? null : Math.max(0, Number(e.target.value)); })} /></label>

      <h3 className="loop-subhead">Lessons</h3>
      <label className="loop-field"><span>Accepted lessons</span><textarea rows={3} maxLength={MAX_LESSON_CHARS} value={stage.promptAddendum ?? ""} placeholder="Optional; added to this step's prompt without changing it. Saved in system/self-improvement/lessons.json." onChange={(e) => patchStage((s) => { s.promptAddendum = e.target.value || null; })} /></label>
    </section>
  );
}
