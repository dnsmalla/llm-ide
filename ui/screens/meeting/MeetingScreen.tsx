// The Meeting screen (the Agent tab of Live): start the Repo Status Meeting, hear it and read it. The core decides
// every status and files the meeting (extension/agents/tasks/status-meeting.mjs). This screen starts the task, reads
// the lines aloud with the webview's own voices (speech.ts) and shows them at the side as captions.
import { useEffect, useRef, useState } from "react";
import { Button, Chip, ErrorText, Field, StatusBanner } from "@llmide/ui-kit";
import { STATUS_LABEL, needsFolderAllowed, type MeetingLine, type MeetingView } from "./meeting-model.ts";
import { DEFAULT_AGENTS, addFolderAgent, attendees, meetingArgs, removeAgent, removedBuiltins, restoreBuiltin, type MeetingAgents, type MeetingArgs } from "./agents.ts";
import { readLines, type SoundPrefs, type Voice } from "./speech.ts";

export interface MeetingDeps {
  run(projectRoot: string, signal: AbortSignal, args: MeetingArgs): Promise<MeetingView>;
  openLibrary(): void;
  openModelSettings(): void;
  /** Puts the project folder on the account's allowed list (meeting-model.ts allowProjectFolder). */
  allowProject(projectRoot: string): Promise<void>;
  /** The project's attendee list (agents.ts readAgents / writeAgents). */
  readAgents(projectRoot: string): MeetingAgents;
  writeAgents(projectRoot: string, agents: MeetingAgents): void;
  /** The agents' voices (speech.ts createVoice), and the user's sound and captions choice. */
  voice: Voice;
  readSound(): SoundPrefs;
  writeSound(prefs: SoundPrefs): void;
}

type Phase = "idle" | "running" | "done" | "failed";

const speakerKind = (speaker: string): string => (speaker === "Moderator" ? "moderator" : speaker === "Note taker" ? "notes" : "agent");

/** The meeting's lines at the side, like captions: the lines spoken so far, with the one being spoken marked. */
export function Captions({ lines, revealed, spoken }: { lines: readonly MeetingLine[]; revealed: number; spoken: number | null }) {
  const current = useRef<HTMLLIElement | null>(null);
  // Follow the reading: the line being spoken (or the newest one) stays in view. Only the captions list scrolls
  // (it is the line's offset parent, meeting.css): the page stays where the user left it.
  useEffect(() => {
    const line = current.current;
    const box = line?.parentElement;
    if (line && box) box.scrollTop = Math.max(0, line.offsetTop + line.offsetHeight - box.clientHeight);
  }, [spoken, revealed]);
  const shown = lines.slice(0, revealed);
  const follow = spoken ?? shown.length - 1;
  return (
    <aside className="mt-cc" aria-label="Captions">
      <h3 className="mt-subtitle">Captions</h3>
      {shown.length === 0
        ? <p className="mt-hint">The captions appear here as the agents speak.</p>
        : (
          <ol className="mt-lines">
            {shown.map((line, i) => (
              <li key={i} ref={i === follow ? current : undefined} className="mt-line" data-speaker={speakerKind(line.speaker)} aria-current={i === spoken ? "true" : undefined}>
                <span className="mt-speaker">{line.speaker}</span>
                <span className="mt-text">{line.text}</span>
              </li>
            ))}
          </ol>
        )}
    </aside>
  );
}

function MeetingResult({ view, captions, onOpenLibrary }: { view: MeetingView; captions: boolean; onOpenLibrary: () => void }) {
  return (
    <div className="mt-main">
      <ul className="mt-areas" aria-label="Status of each area">
        <li className="mt-area" data-status={view.overall}>
          <span className="mt-dot" aria-hidden="true" /><span className="mt-area-name">Overall</span><span className="mt-area-status">{STATUS_LABEL[view.overall]}</span>
        </li>
        {view.areas.map((a) => (
          <li key={`${a.area}:${a.label}`} className="mt-area" data-status={a.status} title={a.facts.join(" ")}>
            <span className="mt-dot" aria-hidden="true" /><span className="mt-area-name">{a.label}</span><span className="mt-area-status">{STATUS_LABEL[a.status]}</span>
          </li>
        ))}
      </ul>
      {view.warnings.map((w) => <StatusBanner key={w} severity="warning" message={w} />)}
      {!captions && <p className="mt-hint">Captions are off. Turn on CC to read what the agents said.</p>}
      <footer className="mt-foot">
        <span className="mt-hint">{view.model ? `Written by ${view.model}.` : "No model wrote this meeting: each agent read out its facts."}</span>
        <Button onClick={onOpenLibrary}>Open Library</Button>
      </footer>
    </div>
  );
}

/** Who attends: every agent with its Remove button, and New agent (a name and a folder of the project). */
function AgentsPanel({ agents, disabled, onChange, initialAdding = false }: { agents: MeetingAgents; disabled: boolean; onChange(next: MeetingAgents): void; initialAdding?: boolean }) {
  const [adding, setAdding] = useState(initialAdding);
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [error, setError] = useState<string | null>(null);
  const list = attendees(agents);
  const removed = removedBuiltins(agents);
  const close = () => {
    setAdding(false);
    setName("");
    setFolder("");
    setError(null);
  };
  const add = () => {
    const result = addFolderAgent(agents, name, folder);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onChange(result.agents);
    close();
  };
  return (
    <section className="mt-agents" aria-label="Agents in this meeting">
      <h3 className="mt-subtitle">Agents in this meeting</h3>
      <ul className="mt-agent-list">
        {list.map((a) => (
          <li key={a.key} className="mt-agent">
            <span className="mt-agent-name">{a.label}</span>
            <span className="mt-agent-detail">{a.detail}</span>
            <Button onClick={() => onChange(removeAgent(agents, a.key))} disabled={disabled || list.length === 1} label={list.length === 1 ? "A meeting needs at least one agent" : `Remove ${a.label} from the meeting`}>Remove</Button>
          </li>
        ))}
      </ul>
      {!adding && <div className="mt-actions"><Button onClick={() => setAdding(true)} disabled={disabled}>New agent</Button></div>}
      {adding && (
        <div className="mt-new">
          {removed.length > 0 && (
            <div className="mt-actions">
              <span className="mt-hint">Add back:</span>
              {removed.map((b) => <Button key={b.id} onClick={() => onChange(restoreBuiltin(agents, b.id))} disabled={disabled} label={`Add ${b.label} back to the meeting`}>{b.label}</Button>)}
            </div>
          )}
          <Field label="Name" hint="For example: Tests"><input className="st-input" value={name} maxLength={30} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Folder in the project" hint="For example: extension/tests. The agent reports what git says about this folder: uncommitted work there, its last change, and how far the rest of the code moved since.">
            <input className="st-input" value={folder} maxLength={160} onChange={(e) => setFolder(e.target.value)} />
          </Field>
          <ErrorText text={error} />
          <div className="mt-actions">
            <Button tone="primary" onClick={add} disabled={disabled}>Add agent</Button>
            <Button onClick={close}>Cancel</Button>
          </div>
        </div>
      )}
    </section>
  );
}

export function MeetingScreen({ active, projectRoot, deps, initial = null, initialAdding = false, initialNeedsAllow = false }: { active: boolean; projectRoot: string | null; deps: MeetingDeps; initial?: MeetingView | null; initialAdding?: boolean; initialNeedsAllow?: boolean }) {
  const [phase, setPhase] = useState<Phase>(initial ? "done" : "idle");
  const [view, setView] = useState<MeetingView | null>(initial);
  const [error, setError] = useState<string | null>(null);
  // The core refused the project folder: it is not on the account's allowed list yet. The screen then offers to allow it.
  const [needsAllow, setNeedsAllow] = useState(initialNeedsAllow);
  const abortRef = useRef<AbortController | null>(null);
  // The screen is mounted once per project (the shell keys a section by project), so reading the list once is enough.
  const [agents, setAgents] = useState<MeetingAgents>(() => (projectRoot ? deps.readAgents(projectRoot) : DEFAULT_AGENTS));
  const changeAgents = (next: MeetingAgents) => {
    setAgents(next);
    if (projectRoot) deps.writeAgents(projectRoot, next);
  };

  // Sound and captions. `spoken` is the line being read aloud (null when nothing is); `revealed` is how many lines
  // the captions show: they follow the voice, and show everything at once when the meeting is not read aloud.
  const [sound, setSound] = useState<SoundPrefs>(() => deps.readSound());
  // The newest choice, for the reading that is under way: it asks for the volume before each line.
  const soundRef = useRef(sound);
  const [spoken, setSpoken] = useState<number | null>(null);
  const [revealed, setRevealed] = useState(initial ? initial.lines.length : 0);
  const stopReading = useRef<(() => void) | null>(null);
  const changeSound = (next: SoundPrefs) => {
    soundRef.current = next;
    setSound(next);
    deps.writeSound(next);
  };
  /** Stops the voice, if it is reading, and shows every line. */
  const endReading = (lines: readonly MeetingLine[]) => {
    stopReading.current?.();
    stopReading.current = null;
    setSpoken(null);
    setRevealed(lines.length);
  };
  const readAloud = (lines: readonly MeetingLine[]) => {
    stopReading.current?.();
    setRevealed(0);
    stopReading.current = readLines(deps.voice, lines, () => soundRef.current.volume, (i) => {
      if (i === null) {
        stopReading.current = null;
        setSpoken(null);
        setRevealed(lines.length);
        return;
      }
      setSpoken(i);
      setRevealed(i + 1);
    });
  };
  const canSpeak = deps.voice.available;
  // The voice belongs to the visible meeting: while the Agent tab or the Live section is not shown nothing is read
  // aloud, because the Stop button is then out of reach. The captions keep every line.
  const activeRef = useRef(active);
  useEffect(() => {
    activeRef.current = active;
    if (active || !stopReading.current) return;
    stopReading.current();
    stopReading.current = null;
    setSpoken(null);
    if (view) setRevealed(view.lines.length);
  }, [active, view]);

  // A meeting still running when the screen goes away is cancelled (the core then files nothing), and the voice stops.
  useEffect(() => () => {
    abortRef.current?.abort();
    stopReading.current?.();
  }, []);

  const start = () => {
    if (!projectRoot || phase === "running") return;
    const abort = new AbortController();
    abortRef.current = abort;
    endReading([]);
    // Inside the click: some webviews only speak after a user gesture, and the answer arrives seconds later.
    if (sound.on) deps.voice.unlock();
    setPhase("running");
    setError(null);
    setNeedsAllow(false);
    deps.run(projectRoot, abort.signal, meetingArgs(agents)).then(
      (next) => {
        if (abortRef.current !== abort) return;
        setView(next);
        setPhase("done");
        if (soundRef.current.on && canSpeak && activeRef.current) readAloud(next.lines);
        else endReading(next.lines);
      },
      (e: unknown) => {
        if (abortRef.current !== abort) return;
        if (!abort.signal.aborted && needsFolderAllowed(e)) setNeedsAllow(true);
        else setError(abort.signal.aborted ? "The meeting was stopped. Nothing was filed." : e instanceof Error ? e.message : String(e));
        setPhase("failed");
      },
    );
  };
  const stop = () => abortRef.current?.abort();
  /** The user's own click: allow the folder, then hold the meeting they asked for. */
  const allowAndStart = () => {
    if (!projectRoot) return;
    deps.allowProject(projectRoot).then(start, (e: unknown) => {
      setNeedsAllow(false);
      setError(e instanceof Error ? e.message : String(e));
    });
  };
  const done = view !== null && phase === "done";
  const toggleSound = () => {
    const next = { ...sound, on: !sound.on };
    changeSound(next);
    if (!next.on && view) endReading(view.lines);
  };

  return (
    <section className="mt-screen st-root" aria-label="Status meeting">
      <header className="mt-head">
        <div>
          <h2 className="mt-title">Status meeting</h2>
          <p className="mt-hint">The agents below report the current state of the open project. Each status comes from checks the app runs itself; the model only writes the discussion.</p>
        </div>
        <div className="mt-actions">
          {phase === "running"
            ? <Button onClick={stop} tone="danger">Stop</Button>
            : <Button onClick={start} tone="primary" disabled={!projectRoot}>{view ? "Start a new meeting" : "Start meeting"}</Button>}
          <Button onClick={deps.openModelSettings} label="Choose the meeting's model in Settings, Model routing">Model…</Button>
        </div>
      </header>
      <div className="mt-sound" role="group" aria-label="Sound and captions">
        {canSpeak
          ? (
            <>
              <Chip label="Sound" active={sound.on} onClick={toggleSound} />
              <label className="mt-volume">
                <span className="mt-hint">Volume</span>
                <input type="range" min={0} max={100} step={5} value={sound.volume} disabled={!sound.on} aria-label="Voice volume" onChange={(e) => changeSound({ ...sound, volume: Number(e.target.value) })} />
              </label>
            </>
          )
          : <span className="mt-hint">This window has no voice, so the meeting is shown as captions only.</span>}
        <Chip label="CC" active={sound.captions} onClick={() => changeSound({ ...sound, captions: !sound.captions })} />
        {done && view && canSpeak && sound.on && (spoken !== null
          ? <Button onClick={() => endReading(view.lines)}>Stop voice</Button>
          : <Button onClick={() => readAloud(view.lines)}>Read aloud</Button>)}
      </div>
      {projectRoot && <AgentsPanel agents={agents} disabled={phase === "running"} onChange={changeAgents} initialAdding={initialAdding} />}
      {!projectRoot && <StatusBanner severity="info" message="Open a project to hold a status meeting about it." />}
      {phase === "running" && <p className="mt-running" role="status">The agents are checking the project and meeting now. This usually takes under a minute.</p>}
      {error && <StatusBanner severity="error" message={error} />}
      {needsAllow && projectRoot && (
        <div className="mt-allow">
          <StatusBanner severity="warning" message="This project folder is not on your allowed list yet, so the agents may not read it. Allowing it lets the app's agents and tasks read and edit files in this folder, the same as adding it under Library → Sources → Repositories." />
          <div className="mt-actions"><Button tone="primary" onClick={allowAndStart}>Allow this folder and start</Button></div>
        </div>
      )}
      {/* Only the run that just finished: after a stopped or failed run an older result would read as current. */}
      {done && view && (
        <div className="mt-stage" data-captions={sound.captions}>
          <MeetingResult view={view} captions={sound.captions} onOpenLibrary={deps.openLibrary} />
          {sound.captions && <Captions lines={view.lines} revealed={revealed} spoken={spoken} />}
        </div>
      )}
    </section>
  );
}
