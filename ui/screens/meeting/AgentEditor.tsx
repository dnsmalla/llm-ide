// The agent editor: one agent's evidence source, the agent-kit skill it follows and an optional output
// template. The Agent meeting and the AI Office share it; agents.ts validates every save.
import { useRef, useState } from "react";
import { Button, ErrorText, Field, Form, useDialogFocus } from "@llmide/ui-kit";
import { addAgent, defaultSkillFor, editAgent, type AgentInput, type AgentSource, type MeetingAgent, type MeetingAgents } from "./agents.ts";

/** One agent editor: where its evidence comes from, the agent-kit skill it follows, and an optional output template. */
export function AgentDialog({ agents, agent, skills, disabled, onSaved, onClose }: {
  agents: MeetingAgents; agent: MeetingAgent | null; skills: ReadonlyArray<{ id: string; name: string }>; disabled: boolean;
  onSaved(next: MeetingAgents): void; onClose(): void;
}) {
  const [name, setName] = useState(agent?.name ?? "");
  const [source, setSource] = useState<AgentSource>(agent?.source ?? "folder");
  const [folder, setFolder] = useState(agent?.folder ?? ".");
  const [skillId, setSkillId] = useState(agent?.skillId ?? defaultSkillFor(agent?.source ?? "folder"));
  const [template, setTemplate] = useState(agent?.template ?? "");
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useDialogFocus(box);

  const changeSource = (next: AgentSource) => {
    setSource(next);
    // A source change moves the default skill with it; a skill the user typed stays.
    if (!skillId || skillId === defaultSkillFor(source)) setSkillId(defaultSkillFor(next));
  };
  const save = () => {
    const input: AgentInput = { name, source, folder: source === "folder" ? folder : "", skillId, template };
    const result = agent ? editAgent(agents, agent.id, input) : addAgent(agents, input);
    if (!result.ok) { setError(result.error); return; }
    onSaved(result.agents);
  };

  return (
    <div className="mt-modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} className="mt-modal" role="dialog" aria-modal="true" aria-labelledby="mt-agent-title" tabIndex={-1}
        onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
        <div className="mt-modal-head">
          <h2 id="mt-agent-title" className="mt-modal-title">{agent ? "Edit agent" : "New agent"}</h2>
          <Button onClick={onClose} label="Close the agent editor">Close</Button>
        </div>
        <div className="mt-modal-body">
          <Form onSubmit={save} className="mt-agent-form">
            <Field label="Name" hint="For example: Tests, or a second Docs reviewer">
              <input className="st-input" value={name} maxLength={30} autoFocus onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Evidence source" hint="What the core reads for this agent. A source is a collector; the skill and template decide how it reports.">
              <select className="st-input" value={source} onChange={(e) => changeSource(e.target.value as AgentSource)}>
                <option value="docs">Documentation evidence</option>
                <option value="code">Git evidence</option>
                <option value="graph">Code-graph evidence</option>
                <option value="selfHeal">Self-Heal incidents</option>
                <option value="folder">A folder of the project</option>
              </select>
            </Field>
            {source === "folder" && (
              <Field label="Folder in the project" hint="For example: extension/tests. The agent reports what git says about this folder.">
                <input className="st-input" value={folder} maxLength={160} onChange={(e) => setFolder(e.target.value)} />
              </Field>
            )}
            <Field label="Skill" hint="From the agent-kit skill library. Leave it at the default to use the source's meeting skill.">
              <input className="st-input" list="meeting-skill-choices" value={skillId} maxLength={300} onChange={(e) => setSkillId(e.target.value)} placeholder="skills/meeting-docs" />
              <datalist id="meeting-skill-choices">{skills.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</datalist>
            </Field>
            <Field label="Output template (optional)" hint="Leave empty to use the skill's own output template. This text wins where the two differ.">
              <textarea className="st-input" rows={4} value={template} maxLength={3000} onChange={(e) => setTemplate(e.target.value)} placeholder="For example: one sentence on the worst link, then one on staleness." />
            </Field>
            <ErrorText text={error} />
            <div className="mt-actions">
              <Button type="submit" tone="primary" disabled={disabled}>{agent ? "Save agent" : "Add agent"}</Button>
              <Button onClick={onClose}>Cancel</Button>
            </div>
          </Form>
        </div>
      </div>
    </div>
  );
}
