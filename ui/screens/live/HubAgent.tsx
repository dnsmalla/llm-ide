// Duet → Hub Agent: the always-on Hub Agent surface. It is a separate chat runtime ("hub") so its ongoing conversation never
// mixes with Chat or the Explorer dock, and it adds the Hub Agent system instructions to every turn. The banner reuses
// the app's real controls instead of inventing a second scheduler: Auto Tasks creates a custom review task, the Agent
// tab holds the status meeting, and "capture" is the same live-capture request the tray sends.
import "@llmide/ui-kit/styles.css";
import "../chat/chat.css";
import "../chat/approvals/approvals.css";
import "../chat/slash/compose.css";
import "./hub.css";
import { useEffect, useState, type FormEvent } from "react";
import { ChatScreen, useChatSurface } from "../chat/index.tsx";
import { shellBus } from "../shell/bus";
import { core as shellCore } from "@llmide/screens/shell";
import { NoProjectCard } from "../shell/NoProjectCard";
import type { LiveTabControls } from "./LiveTabs.tsx";
import { createCustomTask, loadCustomTasks, saveCustomTasks, validateCustomTask, customTaskStatus } from "../autotasks/native/custom.ts";

export const HUB_PROMPTS = [
  { label: "Morning brief", prompt: "Give me a concise morning brief for this project. Cover what changed since yesterday, the open risks, today's priorities, and any follow-up I should prepare for. Use the project, Library and available tools; do not invent facts." },
  { label: "Plan my day", prompt: "Turn my open work into a realistic plan for today. Separate what must happen now from what can wait, and propose the first concrete step." },
  { label: "What changed?", prompt: "Summarize what changed in this project since yesterday, including relevant meetings, sources and code. Call out anything that needs my decision." },
  { label: "Prep next meeting", prompt: "Find the next meeting or event relevant to this project. Prepare a short agenda, the decisions to make, likely questions and the follow-ups to confirm." },
  { label: "Find follow-ups", prompt: "Search the Library for commitments and follow-ups that are due or at risk. Show the owner and the next action for each, and say when the record is unclear." },
] as const;

export interface HubAgentProps {
  active: boolean;
  projectRoot: string | null;
  controls: LiveTabControls;
  /** Auto Tasks is enabled in this build/host. */
  canSchedule: boolean;
  /** Auto Tasks can create a local custom task (local desktop mode). */
  canInlineSchedule: boolean;
  /** The status meeting is available. */
  canMeet: boolean;
  /** This surface can start a local meeting capture (not over SSH). */
  canCapture: boolean;
}

export default function HubAgent({ active, projectRoot, controls, canSchedule, canInlineSchedule, canMeet, canCapture }: HubAgentProps) {
  const { rt, host, approvals, banner: chatBanner } = useChatSurface(projectRoot, active, null, "hub");
  const hubBanner = (
    <HubBanner
      projectRoot={projectRoot}
      controls={controls}
      canSchedule={canSchedule}
      canInlineSchedule={canInlineSchedule}
      canMeet={canMeet}
      canCapture={canCapture}
    />
  );
  const banner = (state: Parameters<typeof chatBanner>[0]) => <>{hubBanner}{chatBanner(state)}</>;
  if (projectRoot === null) {
    return (
      <div className="hub-agent">
        {hubBanner}
        <NoProjectCard what="use the Hub Agent" hint="Open or create a project to give the Hub Agent a workspace, meetings and tasks to work with." />
      </div>
    );
  }
  return (
    <div className="hub-agent">
      <ChatScreen
        controller={rt.controller}
        store={rt.store}
        core={rt.transport}
        host={host}
        approvals={approvals}
        banner={banner}
        shared={rt.ui}
        active={active}
        surface="hub"
        quickPrompts={HUB_PROMPTS}
      />
    </div>
  );
}

interface CalendarEvent { title: string; start: string; end: string; where: string; source: string; }

/** The Library already indexes Google Calendar and iCal events as doc sources. Show the next week's events without
 * asking the model to invent a calendar; source setup stays in Library. */
function HubCalendar() {
  const [events, setEvents] = useState<CalendarEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    void shellCore.request<{ results?: unknown }>("/kb/search?kind=doc&limit=100").then(
      (body) => {
        if (!live) return;
        const now = Date.now();
        const until = now + 7 * 86_400_000;
        const rows = Array.isArray(body?.results) ? body.results : [];
        const out: CalendarEvent[] = [];
        for (const row of rows as Array<{ title?: unknown; meta?: Record<string, unknown> | null }>) {
          const meta = row?.meta;
          const start = typeof meta?.start === "string" ? meta.start : "";
          const end = typeof meta?.end === "string" ? meta.end : "";
          const ms = Date.parse(start);
          if (!start || !Number.isFinite(ms) || ms < now || ms > until) continue;
          if (meta?.source !== "gcal" && meta?.source !== "ical") continue;
          out.push({
            title: typeof row.title === "string" ? row.title : "(no title)",
            start, end,
            where: typeof meta?.location === "string" ? meta.location : "",
            source: meta.source === "gcal" ? "Google Calendar" : typeof meta?.sourceName === "string" ? meta.sourceName : "Calendar",
          });
        }
        out.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
        setEvents(out.slice(0, 5)); setError(null);
      },
      (e) => { if (live) { setEvents(null); setError(e instanceof Error ? e.message : "The calendar could not be read."); } },
    );
    return () => { live = false; };
  }, [tick]);
  const when = (raw: string) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      const ms = Date.parse(`${raw}T00:00:00Z`);
      return Number.isFinite(ms) ? new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).format(ms) : raw;
    }
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ms) : raw;
  };
  return (
    <section className="hub-calendar" aria-label="Upcoming calendar">
      <div className="hub-calendar-head">
        <strong>Next 7 days</strong>
        <span className="hub-calendar-actions">
          <button type="button" className="chat-link-btn" onClick={() => setTick((n) => n + 1)}>Refresh</button>
          <button type="button" className="chat-link-btn" onClick={() => shellBus.publish({ type: "goto-section", section: "library" })}>Calendar sources</button>
        </span>
      </div>
      {error ? <p className="hub-notice" role="alert">{error}</p> : events === null ? <p className="hub-notice" role="status">Reading the calendar…</p> : events.length === 0 ? <p className="hub-notice">No events in the next 7 days. Connect Google Calendar or an iCal feed in Library → Sources.</p> : (
        <ul className="hub-calendar-list" aria-label="Upcoming events">
          {events.map((e) => <li key={`${e.start}|${e.title}`}><span className="hub-calendar-time">{when(e.start)}</span><span className="hub-calendar-title">{e.title}</span><span className="hub-calendar-source">{e.source}{e.where ? ` · ${e.where}` : ""}</span></li>)}
        </ul>
      )}
    </section>
  );
}

function HubBanner({ projectRoot, controls, canSchedule, canInlineSchedule, canMeet, canCapture }: {
  projectRoot: string | null;
  controls: LiveTabControls;
  canSchedule: boolean;
  canInlineSchedule: boolean;
  canMeet: boolean;
  canCapture: boolean;
}) {
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [name, setName] = useState("Daily review");
  const [prompt, setPrompt] = useState("Review the open project for risks, unfinished work and the next concrete action.");
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const schedule = (e: FormEvent) => {
    e.preventDefault();
    setNotice(null); setError(null);
    if (!projectRoot) { setError("Open a project before scheduling a task."); return; }
    const draft = { name, prompt, mode: "review" as const, cron, enabled: true };
    const problem = validateCustomTask(draft);
    if (problem) { setError(problem); return; }
    try {
      const task = createCustomTask(projectRoot, draft);
      saveCustomTasks([...loadCustomTasks(projectRoot), task], projectRoot);
      setNotice(`Scheduled “${task.name}”. ${customTaskStatus(task, true, new Date())} — Auto Tasks runs it while the app is open.`);
      setScheduleOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The task could not be saved.");
    }
  };

  return (
    <section className="hub-agent-banner" aria-label="Hub Agent controls">
      <div className="hub-agent-head">
        <div>
          <strong>Hub Agent</strong>
          <p>Always-on partner for this project. Ask across meetings, sources and code, or hand it an objective.</p>
        </div>
      </div>
      <div className="hub-agent-actions" role="group" aria-label="Hub actions">
        {canSchedule ? <button type="button" className="chat-btn" onClick={() => shellBus.publish({ type: "goto-section", section: "task" })}>Auto Tasks</button> : null}
        {canSchedule && canInlineSchedule ? <button type="button" className="chat-btn" aria-expanded={scheduleOpen} onClick={() => { setScheduleOpen((v) => !v); setError(null); setNotice(null); }}>{scheduleOpen ? "Close schedule" : "Schedule review"}</button> : null}
        {canMeet ? <button type="button" className="chat-btn" onClick={() => controls.openTab("agent")}>Status meeting</button> : null}
        {canCapture ? <button type="button" className="chat-btn" onClick={() => shellBus.publish({ type: "live-capture" })}>Capture meeting</button> : null}
        <button type="button" className="chat-btn" onClick={() => shellBus.publish({ type: "goto-section", section: "library" })}>Library</button>
      </div>
      <HubCalendar />
      {scheduleOpen && canInlineSchedule ? (
        <form className="hub-schedule" onSubmit={schedule} aria-label="Schedule a Hub review task">
          <p className="hub-schedule-lead">Creates a review Auto Task for this project. It runs while the app is open; leave the cron empty for manual only.</p>
          <label>Name<input className="st-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} /></label>
          <label>Prompt<textarea className="st-input hub-schedule-prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} maxLength={20000} rows={3} /></label>
          <label>Cron<input className="st-input st-pre" value={cron} onChange={(e) => setCron(e.target.value)} placeholder="0 9 * * 1-5" /></label>
          <div className="hub-agent-actions">
            <button type="submit" className="chat-btn chat-primary">Schedule review</button>
            <button type="button" className="chat-btn" onClick={() => setScheduleOpen(false)}>Cancel</button>
          </div>
          {error ? <p className="st-error" role="alert">{error}</p> : null}
        </form>
      ) : null}
      {notice ? <p className="hub-notice" role="status">{notice}</p> : null}
    </section>
  );
}
