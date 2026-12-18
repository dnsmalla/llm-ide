// The AI Office: the same per-project agents as Agent meeting, shown at workstations around one
// command table. The 3D scene is a decorative presentation; the accessible roster beneath it owns
// every action. The office asks one selected agent through the existing meeting task with that
// agent's bounded history, and never starts the meeting itself — it switches to the Agent meeting tab.
import { useEffect, useMemo, useRef, useState } from "react";
import { Button, StatusBanner } from "@llmide/ui-kit";
import { AgentDialog } from "../meeting/AgentEditor.tsx";
import {
  DEFAULT_AGENTS,
  MAX_AGENTS,
  SOURCE_LABELS,
  attendees,
  meetingArgs,
  removeAgent,
  subscribeAgents,
  type MeetingAgent,
  type MeetingAgents,
} from "../meeting/agents.ts";
import { STATUS_LABEL } from "../meeting/chat.ts";
import { needsFolderAllowed } from "../meeting/meeting-model.ts";
import { createVoice, readSound, type SoundPrefs, type Voice } from "../meeting/speech.ts";
import {
  officeDashboardSummary,
  officeDesks,
  officeHistory,
  officeProjectName,
  officeSceneTheme,
  selectedDesk,
  type OfficeAgentStatus,
  type OfficeThemeMode,
  type OfficeTurn,
} from "./office-model.ts";
import type { OfficeDeps } from "./office-host.ts";
import { createOfficeScene, webglAvailable, type OfficeScene, type OfficeSceneState } from "./office-scene.ts";

export interface OfficeScreenProps {
  active: boolean;
  projectRoot: string | null;
  deps: OfficeDeps;
  onOpenAgentMeeting(): void;
  onStartAgentMeeting(): void;
}

type SceneStatus = "idle" | "ready" | "unavailable";
type AgentStatus = OfficeAgentStatus;

const STATUS_TEXT: Record<AgentStatus, string> = { available: "Available", answering: "Answering", error: "Error" };
const ALLOW_MESSAGE = "This project folder is not on your allowed list yet, so the agents may not read it. Allowing it lets the app's agents and tasks read and edit files in this folder, the same as adding it under Library → Sources → Repositories.";

/** A status marker carries its word, so colour is never the only signal. */
function StatusMark({ status }: { status: AgentStatus }) {
  return (
    <span className="of-status" data-status={status}>
      <span className="of-dot" aria-hidden="true" />
      {STATUS_TEXT[status]}
    </span>
  );
}

interface BlockedAsk { agentId: string; question: string; turnIndex: number; history: string[] }

/** The office's Start click: unlock the meeting's voice inside the user's gesture, then ask for the Agent meeting. */
export function startAgentMeetingFromOffice(voice: Pick<Voice, "unlock">, sound: SoundPrefs, handoff: () => void): void {
  if (sound.on) voice.unlock();
  handoff();
}

export function OfficeScreen({ active, projectRoot, deps, onOpenAgentMeeting, onStartAgentMeeting }: OfficeScreenProps) {
  const [agents, setAgents] = useState<MeetingAgents>(() => (projectRoot ? deps.readAgents(projectRoot) : DEFAULT_AGENTS));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<MeetingAgent | null | undefined>(undefined);
  const [skills, setSkills] = useState<Array<{ id: string; name: string }>>([]);
  const [turns, setTurns] = useState<Record<string, OfficeTurn[]>>({});
  const [draft, setDraft] = useState("");
  const [asking, setAsking] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<BlockedAsk | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [sceneStatus, setSceneStatus] = useState<SceneStatus>("idle");
  // The shell writes the app's theme as data-theme on the root; the scene follows that attribute.
  const [theme, setTheme] = useState<OfficeThemeMode>(() => officeSceneTheme(typeof document === "undefined" ? null : document.documentElement.dataset.theme));
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sceneRef = useRef<OfficeScene | null>(null);
  const askAbort = useRef<AbortController | null>(null);
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const projectRootRef = useRef(projectRoot);
  projectRootRef.current = projectRoot;
  const announcedAnswer = useRef<{ agentId: string | null; key: string }>({ agentId: null, key: "" });

  const statuses = useMemo<Record<string, AgentStatus>>(() => {
    const out: Record<string, AgentStatus> = {};
    for (const agent of agents.agents) {
      if (asking === agent.id) {
        out[agent.id] = "answering";
      } else {
        const list = turns[agent.id];
        const last = list && list.length > 0 ? list[list.length - 1] : null;
        out[agent.id] = last?.error ? "error" : "available";
      }
    }
    return out;
  }, [agents, asking, turns]);
  const statusOf = (id: string): AgentStatus => statuses[id] ?? "available";
  const projectLabel = projectRoot ? officeProjectName(projectRoot) : "No project open";

  const here = attendees(agents);
  const detailOf = (id: string): string => here.find((a) => a.key === id)?.detail ?? "";
  const selected = selectedDesk(agents, selectedId);
  const selectedAgent = selected?.agent ?? null;
  const atMax = agents.agents.length >= MAX_AGENTS;
  const canAdd = projectRoot !== null && !atMax && asking === null;
  // The office's Start click unlocks speech itself; the Agent meeting then opens from the request it raises.
  const voice = useMemo(() => createVoice(), []);
  const startAgentMeeting = () => {
    if (!projectRoot) return;
    // Inside the click: some webviews only speak after a user gesture (the meeting's own Start does this too).
    startAgentMeetingFromOffice(voice, readSound(), onStartAgentMeeting);
  };

  // The agent-kit skills an editor can offer; absent or empty only removes the suggestions.
  useEffect(() => {
    let alive = true;
    void (deps.listSkills?.() ?? Promise.resolve([]))
      .then((list) => { if (alive) setSkills(Array.isArray(list) ? list : []); })
      .catch(() => { /* no suggestions; the id field still works */ });
    return () => { alive = false; };
  }, [deps]);

  // The roster is shared per project: an edit in Agent meeting refreshes this screen (and vice versa).
  useEffect(() => {
    if (!projectRoot) return;
    return subscribeAgents(projectRoot, (next) => setAgents(next));
  }, [projectRoot]);

  // `applyTheme` only writes data-theme to the root, so observing that attribute reacts to both the
  // status bar menu and Settings > Appearance without importing a second theme store. The scene
  // effect below is keyed on the mode, so a light/dark switch recreates the room consistently.
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const root = document.documentElement;
    const read = () => setTheme(officeSceneTheme(root.dataset.theme));
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  // Another surface can remove the selected agent; its panel goes with it.
  useEffect(() => {
    if (selectedId !== null && !agents.agents.some((a) => a.id === selectedId)) setSelectedId(null);
  }, [agents, selectedId]);

  // Announce only a newly completed answer for the visible agent. A selection change shows an
  // existing conversation silently, and the conversation list itself is not a live region.
  useEffect(() => {
    if (!selectedAgent) {
      announcedAnswer.current = { agentId: null, key: "" };
      setAnnouncement("");
      return;
    }
    const list = turns[selectedAgent.id] ?? [];
    const index = list.length - 1;
    const answer = index >= 0 ? list[index]?.answer ?? null : null;
    const key = answer ? `${index}:${answer.text}` : "";
    if (announcedAnswer.current.agentId !== selectedAgent.id) {
      announcedAnswer.current = { agentId: selectedAgent.id, key };
      setAnnouncement("");
      return;
    }
    if (answer && key !== announcedAnswer.current.key) {
      announcedAnswer.current = { agentId: selectedAgent.id, key };
      setAnnouncement(`${selectedAgent.name} answered: ${answer.text}`);
    }
  }, [selectedAgent, turns]);

  // Leaving the screen cancels the one question still on its way.
  useEffect(() => () => {
    const ac = askAbort.current;
    askAbort.current = null;
    ac?.abort();
  }, []);

  const changeAgents = (next: MeetingAgents) => {
    setAgents(next);
    if (projectRoot) deps.writeAgents(projectRoot, next);
  };
  const openAdd = () => {
    if (!projectRoot || agentsRef.current.agents.length >= MAX_AGENTS || asking !== null) return;
    setEditing(null);
  };
  const openEdit = (agent: MeetingAgent) => {
    if (!projectRoot || asking !== null) return;
    setEditing(agent);
  };
  const removeFromOffice = (id: string) => {
    const next = removeAgent(agents, id);
    if (next === agents) return;
    changeAgents(next);
    if (selectedId === id) setSelectedId(null);
  };

  const updateTurn = (agentId: string, index: number, patch: Partial<OfficeTurn>) => {
    setTurns((prev) => {
      const list = prev[agentId];
      if (!list || index < 0 || index >= list.length) return prev;
      return { ...prev, [agentId]: list.map((turn, i) => (i === index ? { ...turn, ...patch } : turn)) };
    });
  };

  const runAsk = (agent: MeetingAgent, question: string, turnIndex: number, history: string[]) => {
    if (!projectRoot) return;
    const ac = new AbortController();
    const previous = askAbort.current;
    askAbort.current = ac;
    previous?.abort();
    setAsking(agent.id);
    setError(null);
    setBlocked(null);
    deps.ask(projectRoot, question, agent.name, { ...meetingArgs(agentsRef.current), history }, ac.signal).then(
      (reply) => {
        if (askAbort.current !== ac) return;
        askAbort.current = null;
        setAsking(null);
        updateTurn(agent.id, turnIndex, { answer: reply, error: null });
      },
      (e: unknown) => {
        if (askAbort.current !== ac) return;
        askAbort.current = null;
        setAsking(null);
        if (needsFolderAllowed(e)) {
          // The question stays unanswered until the folder is allowed; the panel offers that one step.
          setBlocked({ agentId: agent.id, question, turnIndex, history });
          updateTurn(agent.id, turnIndex, { answer: null, error: null });
        } else {
          updateTurn(agent.id, turnIndex, { answer: null, error: deps.describeError(e) });
        }
      },
    );
  };

  const ask = () => {
    if (!projectRoot || !selectedAgent || asking !== null) return;
    const question = draft.trim();
    if (!question) return;
    const prior = turns[selectedAgent.id] ?? [];
    const history = officeHistory(prior);
    setDraft("");
    setTurns((prev) => ({
      ...prev,
      [selectedAgent.id]: [...(prev[selectedAgent.id] ?? []), { question, answer: null, error: null }],
    }));
    runAsk(selectedAgent, question, prior.length, history);
  };

  const allowAndAsk = () => {
    if (!projectRoot || !blocked) return;
    const retry = blocked;
    deps.allowProject(projectRoot).then(
      () => {
        setBlocked(null);
        const agent = agentsRef.current.agents.find((a) => a.id === retry.agentId);
        if (!agent) { setError("That agent is no longer in the office."); return; }
        runAsk(agent, retry.question, retry.turnIndex, retry.history);
      },
      (e: unknown) => {
        setBlocked(null);
        setError(deps.describeError(e));
      },
    );
  };

  // The wall dashboards draw only these facts: the project's name, real workstation/status counts
  // and the selected agent's focus. No mocked numbers or charts.
  const summary = useMemo(() => officeDashboardSummary({ project: projectLabel, agents, selectedId, statuses }), [
    projectLabel,
    agents,
    selectedId,
    statuses,
  ]);

  // The scene's state follows the roster, the selection, the one agent being asked and the summary.
  const sceneState = useMemo<OfficeSceneState>(() => ({
    desks: officeDesks(agents),
    selectedId,
    answering: new Set(asking === null ? [] : [asking]),
    statuses,
    summary,
  }), [agents, selectedId, asking, statuses, summary]);
  const sceneStateRef = useRef(sceneState);
  sceneStateRef.current = sceneState;

  // The canvas is rendered first; WebGL is probed only after mount, never during SSR. The scene
  // updates on state changes, disposes on unmount/hide, and a lost context falls back to the roster.
  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!webglAvailable(canvas)) { setSceneStatus("unavailable"); return; }
    let scene: OfficeScene | null = null;
    try {
      scene = createOfficeScene(canvas, sceneStateRef.current, {
        select: (id) => setSelectedId(id),
        addAgent: () => {
          if (projectRootRef.current && agentsRef.current.agents.length < MAX_AGENTS) setEditing(null);
        },
        onUnavailable: () => {
          const current = sceneRef.current;
          if (current) { sceneRef.current = null; current.dispose(); }
          setSceneStatus("unavailable");
        },
      }, theme);
    } catch {
      scene = null;
    }
    if (!scene) { setSceneStatus("unavailable"); return; }
    sceneRef.current = scene;
    setSceneStatus("ready");
    return () => {
      if (sceneRef.current === scene) sceneRef.current = null;
      scene.dispose();
      setSceneStatus("idle");
    };
  }, [active, theme]);

  // Hiding the tab disposes the scene above; changing the roster, selection or ask state only updates it.
  useEffect(() => {
    sceneRef.current?.update(sceneState);
  }, [sceneState]);

  const fallback = active && sceneStatus === "unavailable";
  const turnsList = selectedAgent ? turns[selectedAgent.id] ?? [] : [];

  return (
    <section className="of-screen st-root" aria-label="AI Office" data-active={active ? "true" : undefined}>
      <div className="of-left">
        <header className="of-head">
          <div className="of-head-text">
            <h2 className="of-title">AI Office</h2>
            <p className="of-project">{projectLabel}</p>
          </div>
          <p className="of-hint">Select a workstation or an agent in the roster. The office asks one agent at a time through the Agent meeting task; it never starts a meeting itself.</p>
        </header>

        {active && (
          <div className="of-stage">
            {/* A theme switch disposes the old renderer; keying the canvas gives the new room a fresh
                element, so it never tries to reuse the context the disposed renderer just lost. */}
            <canvas key={theme} ref={canvasRef} className="of-canvas" aria-hidden="true" />
            {fallback && (
              <p className="of-fallback" role="status">The 3D office could not start. Use the roster below to select, add, edit and ask an agent.</p>
            )}
          </div>
        )}

        <section className="of-roster-card" aria-label="Office roster">
          <div className="of-roster-head">
            <h3 className="of-label">Agents</h3>
            <span className="of-hint">{agents.agents.length} of {MAX_AGENTS} workstations used</span>
            <Button onClick={openAdd} disabled={!canAdd} label={atMax ? `Add agent (a meeting can have at most ${MAX_AGENTS} agents)` : "Add agent"}>Add agent</Button>
          </div>
          <ul className="of-roster" data-fallback={fallback ? "true" : undefined} aria-label="Agents in the office">
            {officeDesks(agents).map((desk) => {
              const agent = desk.agent;
              const status = agent ? statusOf(agent.id) : null;
              const isSelected = agent !== null && selectedId === agent.id;
              return (
                <li key={desk.index} className="of-roster-seat"
                  data-empty={agent === null ? "true" : undefined}
                  data-selected={isSelected ? "true" : undefined}
                  aria-current={isSelected ? "true" : undefined}
                  data-status={status ?? undefined}>
                  <span className="of-desk-number" aria-hidden="true">{desk.index + 1}</span>
                  {agent ? (
                    <>
                      <span className="of-agent-text">
                        <span className="of-agent-name">{agent.name}</span>
                        <span className="of-agent-detail">{detailOf(agent.id)}</span>
                      </span>
                      <StatusMark status={status ?? "available"} />
                      {isSelected && <span className="of-selected">Selected</span>}
                      <div className="of-actions">
                        <Button onClick={() => setSelectedId(agent.id)} label={`Select ${agent.name}`}>Select</Button>
                        <Button onClick={() => openEdit(agent)} disabled={!projectRoot || asking !== null} label={`Edit ${agent.name}`}>Edit</Button>
                        <Button onClick={() => removeFromOffice(agent.id)} disabled={!projectRoot || asking !== null || agents.agents.length <= 1}
                          label={agents.agents.length <= 1 ? `Remove ${agent.name} (a meeting needs at least one agent)` : `Remove ${agent.name} from the office`}>Remove</Button>
                      </div>
                    </>
                  ) : (
                    <>
                      <span className="of-agent-detail">Empty workstation</span>
                      <Button onClick={openAdd} disabled={!canAdd} label="Add agent to an empty workstation">Add agent</Button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      </div>

      <aside className="of-panel" aria-label="Agent panel">
        {selectedAgent ? (
          <>
            <header className="of-panel-head">
              <div className="of-panel-title-row">
                <h2 className="of-panel-title">{selectedAgent.name}</h2>
                <StatusMark status={statusOf(selectedAgent.id)} />
              </div>
              <div className="of-actions">
                <Button onClick={() => openEdit(selectedAgent)} disabled={!projectRoot || asking !== null} label={`Edit ${selectedAgent.name}`}>Edit agent</Button>
                <Button onClick={() => removeFromOffice(selectedAgent.id)} disabled={!projectRoot || asking !== null || agents.agents.length <= 1}
                  label={agents.agents.length <= 1 ? `Remove ${selectedAgent.name} (a meeting needs at least one agent)` : `Remove ${selectedAgent.name} from the office`}>Remove agent</Button>
              </div>
            </header>
            <p className="of-detail">{detailOf(selectedAgent.id)}</p>
            <dl className="of-facts">
              <div><dt>Source</dt><dd>{SOURCE_LABELS[selectedAgent.source]}</dd></div>
              {selectedAgent.source === "folder" && <div><dt>Folder</dt><dd>{selectedAgent.folder === "." ? "The whole project" : selectedAgent.folder}</dd></div>}
              <div><dt>Skill</dt><dd>{selectedAgent.skillId}</dd></div>
              {selectedAgent.template && <div><dt>Template</dt><dd>{selectedAgent.template}</dd></div>}
            </dl>
            <section className="of-ask" aria-label={`Ask ${selectedAgent.name}`}>
              <h3 className="of-label">Ask</h3>
              {turnsList.length > 0 ? (
                <ol className="of-turns" aria-label={`Conversation with ${selectedAgent.name}`}>
                  {turnsList.map((turn, index) => (
                    <li key={index} className="of-turn" data-status={turn.answer ? "answered" : turn.error ? "error" : "pending"}>
                      <p className="of-question"><span className="of-question-name">You</span>{turn.question}</p>
                      {turn.answer && (
                        <div className="of-answer">
                          <div className="of-answer-head">
                            <span className="of-speaker">{turn.answer.speaker}</span>
                            {turn.answer.status && <span className="of-tag" data-status={turn.answer.status}><span className="of-dot" aria-hidden="true" />{STATUS_LABEL[turn.answer.status]}</span>}
                          </div>
                          <p className="of-answer-text">{turn.answer.text}</p>
                          {turn.answer.facts.length > 0 && (
                            <details className="of-evidence">
                              <summary>Evidence</summary>
                              <ul>{turn.answer.facts.map((fact, i) => <li key={i}>{fact}</li>)}</ul>
                            </details>
                          )}
                          {(turn.answer.note ?? turn.answer.model) && <p className="of-answer-foot">{turn.answer.note ?? `Written by ${turn.answer.model}.`}</p>}
                        </div>
                      )}
                      {turn.error && <p className="of-turn-error" role="alert">{turn.error}</p>}
                      {!turn.answer && !turn.error && asking === selectedAgent.id && (
                        <p className="of-typing" role="status">{selectedAgent.name} is answering<span className="of-dots" aria-hidden="true"><i /><i /><i /></span></p>
                      )}
                    </li>
                  ))}
                </ol>
              ) : <p className="of-hint">No questions yet. Ask {selectedAgent.name} about its evidence.</p>}
              <div className="of-compose">
                <textarea
                  className="st-input of-input"
                  rows={2}
                  value={draft}
                  maxLength={1000}
                  placeholder={`Ask ${selectedAgent.name} about its evidence`}
                  aria-label={`Ask ${selectedAgent.name} a question`}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      ask();
                    }
                  }}
                />
                <Button tone="primary" onClick={ask} disabled={!projectRoot || asking !== null || draft.trim() === ""}>Ask</Button>
              </div>
            </section>
          </>
        ) : (
          <div className="of-panel-empty">
            <h2 className="of-panel-title">No agent selected</h2>
            <p className="of-hint">Select a workstation in the scene or an agent in the roster to see its role and ask it a question.</p>
          </div>
        )}

        <p className="of-sr" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>

        {blocked && projectRoot && (
          <div className="of-allow">
            <StatusBanner severity="warning" message={ALLOW_MESSAGE} />
            <div className="of-actions"><Button tone="primary" onClick={allowAndAsk}>Allow this folder and ask again</Button></div>
          </div>
        )}
        {error && <StatusBanner severity="error" message={error} onDismiss={() => setError(null)} />}

        <div className="of-panel-actions">
          <Button onClick={openAdd} disabled={!canAdd} label={atMax ? `Add agent (a meeting can have at most ${MAX_AGENTS} agents)` : "Add agent"}>Add agent</Button>
          <Button onClick={onOpenAgentMeeting} label="Open the Agent meeting tab">Open Agent meeting</Button>
          <Button onClick={startAgentMeeting} disabled={!projectRoot} label="Open the Agent meeting tab and start the meeting">Start agent meeting</Button>
        </div>
      </aside>

      {editing !== undefined && (
        <AgentDialog
          agents={agents}
          agent={editing}
          skills={skills}
          disabled={!projectRoot || asking !== null || (editing === null && atMax)}
          onSaved={(next) => { changeAgents(next); setEditing(undefined); }}
          onClose={() => setEditing(undefined)}
        />
      )}
    </section>
  );
}
