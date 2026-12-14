// The Hub Agent's inline scheduler. Kept out of the always-compiled Hub chunk: Auto Tasks lives in loop-kit, which a
// base build does not ship. The Hub Agent opens this chunk only when Auto Tasks is present and the user asks to schedule.
import { useState, type FormEvent } from "react";
import { shellBus } from "../shell/bus";
import { createCustomTask, loadCustomTasks, saveCustomTasks, validateCustomTask, customTaskStatus } from "../autotasks/native/custom.ts";

export default function HubSchedule({ projectRoot, onClose }: { projectRoot: string; onClose(): void }) {
  const [name, setName] = useState("Daily review");
  const [prompt, setPrompt] = useState("Review the open project for risks, unfinished work and the next concrete action.");
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const schedule = (e: FormEvent) => {
    e.preventDefault();
    setNotice(null); setError(null);
    const draft = { name, prompt, mode: "review" as const, cron, enabled: true };
    const problem = validateCustomTask(draft);
    if (problem) { setError(problem); return; }
    try {
      const task = createCustomTask(projectRoot, draft);
      saveCustomTasks([...loadCustomTasks(projectRoot), task], projectRoot);
      setNotice(`Scheduled “${task.name}”. ${customTaskStatus(task, true, new Date())} — Auto Tasks runs it while the app is open.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The task could not be saved.");
    }
  };

  return (
    <form className="hub-schedule" onSubmit={schedule} aria-label="Schedule a Hub review task">
      <p className="hub-schedule-lead">Creates a review Auto Task for this project. It runs while the app is open; leave the cron empty for manual only. <button type="button" className="chat-link-btn" onClick={() => shellBus.publish({ type: "goto-section", section: "task" })}>Manage Auto Tasks</button></p>
      <label>Name<input className="st-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} /></label>
      <label>Prompt<textarea className="st-input hub-schedule-prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} maxLength={20000} rows={3} /></label>
      <label>Cron<input className="st-input st-pre" value={cron} onChange={(e) => setCron(e.target.value)} placeholder="0 9 * * 1-5" /></label>
      <div className="hub-agent-actions">
        <button type="submit" className="chat-btn chat-primary">Schedule review</button>
        <button type="button" className="chat-btn" onClick={onClose}>Close</button>
      </div>
      {error ? <p className="st-error" role="alert">{error}</p> : null}
      {notice ? <p className="hub-notice" role="status">{notice}</p> : null}
    </form>
  );
}
