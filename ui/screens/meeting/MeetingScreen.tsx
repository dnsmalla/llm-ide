// The Meeting section: start the Repo Status Meeting and read it. The core decides every status and files the
// meeting (extension/agents/tasks/status-meeting.mjs); this screen only starts the task and shows its answer.
import { useEffect, useRef, useState } from "react";
import { Button, StatusBanner } from "@llmide/ui-kit";
import { STATUS_LABEL, type MeetingView } from "./meeting-model.ts";

export interface MeetingDeps {
  run(projectRoot: string, signal: AbortSignal): Promise<MeetingView>;
  openLibrary(): void;
  openModelSettings(): void;
}

type Phase = "idle" | "running" | "done" | "failed";

const speakerKind = (speaker: string): string => (speaker === "Moderator" ? "moderator" : speaker === "Note taker" ? "notes" : "agent");

function MeetingResult({ view, onOpenLibrary }: { view: MeetingView; onOpenLibrary: () => void }) {
  return (
    <>
      <ul className="mt-areas" aria-label="Status of each area">
        <li className="mt-area" data-status={view.overall}>
          <span className="mt-dot" aria-hidden="true" /><span className="mt-area-name">Overall</span><span className="mt-area-status">{STATUS_LABEL[view.overall]}</span>
        </li>
        {view.areas.map((a) => (
          <li key={a.area} className="mt-area" data-status={a.status} title={a.facts.join(" ")}>
            <span className="mt-dot" aria-hidden="true" /><span className="mt-area-name">{a.label}</span><span className="mt-area-status">{STATUS_LABEL[a.status]}</span>
          </li>
        ))}
      </ul>
      {view.warnings.map((w) => <StatusBanner key={w} severity="warning" message={w} />)}
      <ol className="mt-lines" aria-label="Meeting transcript">
        {view.lines.map((line, i) => (
          <li key={i} className="mt-line" data-speaker={speakerKind(line.speaker)}>
            <span className="mt-speaker">{line.speaker}</span>
            <span className="mt-text">{line.text}</span>
          </li>
        ))}
      </ol>
      <footer className="mt-foot">
        <span className="mt-hint">{view.model ? `Written by ${view.model}.` : "No model wrote this meeting: each agent read out its facts."}</span>
        <Button onClick={onOpenLibrary}>Open Library</Button>
      </footer>
    </>
  );
}

export function MeetingScreen({ projectRoot, deps, initial = null }: { active: boolean; projectRoot: string | null; deps: MeetingDeps; initial?: MeetingView | null }) {
  const [phase, setPhase] = useState<Phase>(initial ? "done" : "idle");
  const [view, setView] = useState<MeetingView | null>(initial);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // A meeting still running when the screen goes away is cancelled; the core then files nothing.
  useEffect(() => () => abortRef.current?.abort(), []);

  const start = () => {
    if (!projectRoot || phase === "running") return;
    const abort = new AbortController();
    abortRef.current = abort;
    setPhase("running");
    setError(null);
    deps.run(projectRoot, abort.signal).then(
      (next) => {
        if (abortRef.current !== abort) return;
        setView(next);
        setPhase("done");
      },
      (e: unknown) => {
        if (abortRef.current !== abort) return;
        setError(abort.signal.aborted ? "The meeting was stopped. Nothing was filed." : e instanceof Error ? e.message : String(e));
        setPhase("failed");
      },
    );
  };
  const stop = () => abortRef.current?.abort();

  return (
    <section className="mt-screen" aria-label="Status meeting">
      <header className="mt-head">
        <div>
          <h2 className="mt-title">Status meeting</h2>
          <p className="mt-hint">The Docs, Code, Graph and Self-Heal agents report the current state of the open project. Each status comes from checks the app runs itself; the model only writes the discussion.</p>
        </div>
        <div className="mt-actions">
          {phase === "running"
            ? <Button onClick={stop} tone="danger">Stop</Button>
            : <Button onClick={start} tone="primary" disabled={!projectRoot}>{view ? "Start a new meeting" : "Start meeting"}</Button>}
          <Button onClick={deps.openModelSettings} label="Choose the meeting's model in Settings, Model routing">Model…</Button>
        </div>
      </header>
      {!projectRoot && <StatusBanner severity="info" message="Open a project to hold a status meeting about it." />}
      {phase === "running" && <p className="mt-running" role="status">The agents are checking the project and meeting now. This usually takes under a minute.</p>}
      {error && <StatusBanner severity="error" message={error} />}
      {/* Only the run that just finished: after a stopped or failed run an older result would read as current. */}
      {view && phase === "done" && <MeetingResult view={view} onOpenLibrary={deps.openLibrary} />}
    </section>
  );
}
