// The AI Office: the same per-project agents as Agent meeting, shown at workstations around one
// command table. The 3D scene is a full-bleed presentation; a small glass HUD opens the on-demand
// accessible roster, and every action remains reachable without the canvas. The office asks one
// selected agent through the existing meeting task with that agent's bounded history, and never
// starts the meeting itself — it switches to the Agent meeting tab.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, StatusBanner, useDialogFocus } from "@llmide/ui-kit";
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
import { STATUS_LABEL, initials } from "../meeting/chat.ts";
import { needsFolderAllowed } from "../meeting/meeting-model.ts";
import { createVoice, readSound, type SoundPrefs, type Voice } from "../meeting/speech.ts";
import {
  officeDashboardSummary,
  officeDesks,
  cancelPendingTurn,
  officeLatestExchange,
  officeLiveTurns,
  officeHistory,
  officeProjectName,
  officeSceneTheme,
  selectedDesk,
  type OfficeAgentStatus,
  type OfficeThemeMode,
  type OfficeTurn,
  type ScreenRect,
} from "./office-model.ts";
import type { OfficeDeps } from "./office-host.ts";
import { createOfficeScene, webglAvailable, type OfficeScene, type OfficeSceneState } from "./office-scene.ts";
import { officeMeetingActions, type MeetingCommandKind, type MeetingStatus } from "../meeting/meeting-control.ts";

export interface OfficeScreenProps {
  active: boolean;
  projectRoot: string | null;
  deps: OfficeDeps;
  onOpenAgentMeeting(): void;
  onStartAgentMeeting(): void;
  /** The Agent meeting's status, or null before it is opened. */
  meeting: MeetingStatus | null;
  /** Sends one control command to the mounted Agent meeting; it never switches tabs. */
  onControlMeeting(kind: MeetingCommandKind): void;
}

type SceneStatus = "idle" | "ready" | "unavailable";
type AgentStatus = OfficeAgentStatus;

const STATUS_TEXT: Record<AgentStatus, string> = { available: "Available", answering: "Answering", error: "Error" };
const ALLOW_MESSAGE = "This project folder is not on your allowed list yet, so the agents may not read it. Allowing it lets the app's agents and tasks read and edit files in this folder, the same as adding it under Library → Sources → Repositories.";
const FALLBACK_MESSAGE = "The 3D office could not start. Use the roster below to select, edit, add and ask an agent.";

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

/** The meeting's status line and its control buttons. Each button is enabled only when the meeting would take it now. */
// `live` is set on one instance only (the roster), so a screen reader hears the status once, not once per mount.
export function OfficeMeetingControls({ meeting, projectRoot, live, onStart, onControl }: {
  meeting: MeetingStatus | null;
  projectRoot: string | null;
  live: boolean;
  onStart(): void;
  onControl(kind: MeetingCommandKind): void;
}) {
  const actions = officeMeetingActions(meeting);
  const ready = projectRoot !== null;
  // Accessible names start with the visible text, so a voice user hears the same words the sighted user sees.
  return (
    <div className="of-meeting-controls">
      <p className="of-meeting-status" aria-live={live ? "polite" : undefined}>{actions.label}</p>
      <Button onClick={onStart} disabled={!ready || !actions.start} label="Start agent meeting: open the Agent meeting tab and start it">Start agent meeting</Button>
      <Button onClick={() => onControl("end")} disabled={!ready || !actions.end} label="End meeting: close the Agent meeting">End meeting</Button>
      <Button onClick={() => onControl("askEveryone")} disabled={!ready || !actions.askEveryone} label="Ask everyone: every agent in the meeting reports">Ask everyone</Button>
      <Button onClick={() => onControl("save")} disabled={!ready || !actions.save} label="Save to Library: file the ended meeting">Save to Library</Button>
    </div>
  );
}

export interface OfficeRosterProps {
  agents: MeetingAgents;
  statusOf(id: string): AgentStatus;
  detailOf(id: string): string;
  selectedId: string | null;
  projectRoot: string | null;
  asking: string | null;
  onSelect(agent: MeetingAgent): void;
  onEdit(agent: MeetingAgent): void;
  onRemove(agent: MeetingAgent): void;
  onAdd(): void;
  onOpenMeeting(): void;
  onStartMeeting(): void;
  meeting: MeetingStatus | null;
  onControlMeeting(kind: MeetingCommandKind): void;
}

/**
 * The accessible roster: the same agents, statuses and actions as the scene. It is rendered inside
 * the Agents dialog, and as the whole fallback screen when WebGL is unavailable.
 */
export function OfficeRoster({
  agents,
  statusOf,
  detailOf,
  selectedId,
  projectRoot,
  asking,
  onSelect,
  onEdit,
  onRemove,
  onAdd,
  onOpenMeeting,
  onStartMeeting,
  meeting,
  onControlMeeting,
}: OfficeRosterProps) {
  const atMax = agents.agents.length >= MAX_AGENTS;
  const canManage = projectRoot !== null && asking === null;
  const canAdd = canManage && !atMax;
  const canRemove = canManage && agents.agents.length > 1;
  return (
    <div className="of-roster-body">
      <div className="of-roster-meta">
        <p className="of-count">{agents.agents.length} of {MAX_AGENTS} workstations used</p>
        <Button onClick={onAdd} disabled={!canAdd} label={atMax ? `Add agent (a meeting can have at most ${MAX_AGENTS} agents)` : "Add agent"}>Add agent</Button>
      </div>
      <ul className="of-roster" aria-label="Agents in the office">
        {agents.agents.map((agent) => {
          const status = statusOf(agent.id);
          const isSelected = selectedId === agent.id;
          return (
            <li key={agent.id} className="of-roster-seat"
              data-selected={isSelected ? "true" : undefined}
              aria-current={isSelected ? "true" : undefined}
              data-status={status}>
              <span className="of-agent-text">
                <span className="of-agent-name">{agent.name}</span>
                <span className="of-agent-detail">{detailOf(agent.id)}</span>
              </span>
              <StatusMark status={status} />
              {isSelected && <span className="of-selected">Selected</span>}
              <div className="of-actions">
                <Button onClick={() => onSelect(agent)} label={`Select ${agent.name}`}>Select</Button>
                <Button onClick={() => onEdit(agent)} disabled={!canManage} label={`Edit ${agent.name}`}>Edit</Button>
                <Button onClick={() => onRemove(agent)} disabled={!canRemove}
                  label={agents.agents.length <= 1 ? `Remove ${agent.name} (a meeting needs at least one agent)` : `Remove ${agent.name} from the office`}>Remove</Button>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="of-roster-actions">
        <Button onClick={onOpenMeeting} label="Open the Agent meeting tab">Open Agent meeting</Button>
        <OfficeMeetingControls meeting={meeting} projectRoot={projectRoot} live onStart={onStartMeeting} onControl={onControlMeeting} />
      </div>
    </div>
  );
}

interface OfficeOverlayProps {
  kind: "agent" | "roster";
  title: string;
  titleId: string;
  closeLabel: string;
  getRestoreFocus(): HTMLElement | null;
  onClose(): void;
  children: ReactNode;
}

/** An app-level glass modal: focus is trapped, the fixed backdrop covers the rail and toolbar, and
 * closing returns focus to the HUD button or, if WebGL failed, the full-screen fallback. */
function OfficeOverlay({ kind, title, titleId, closeLabel, getRestoreFocus, onClose, children }: OfficeOverlayProps) {
  const box = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef(getRestoreFocus);
  restoreFocusRef.current = getRestoreFocus;
  useDialogFocus(box);
  useEffect(() => () => {
    // The trigger or HUD button may be gone (a deleted row or a WebGL failure); resolve the current
    // stable target at unmount instead of holding a stale element.
    const target = restoreFocusRef.current();
    if (target?.isConnected) target.focus();
  }, []);
  return (
    <div className="of-overlay-backdrop" data-kind={kind} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={box} className="of-overlay" data-kind={kind} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}>
        <header className="of-overlay-head">
          <h2 id={titleId} className="of-overlay-title">{title}</h2>
          <Button onClick={onClose} label={closeLabel}>Close</Button>
        </header>
        <div className="of-overlay-body">{children}</div>
      </div>
    </div>
  );
}

export function OfficeScreen({ active, projectRoot, deps, onOpenAgentMeeting, onStartAgentMeeting, meeting, onControlMeeting }: OfficeScreenProps) {
  const [agents, setAgents] = useState<MeetingAgents>(() => (projectRoot ? deps.readAgents(projectRoot) : DEFAULT_AGENTS));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [rosterOpen, setRosterOpen] = useState(false);
  const [editing, setEditing] = useState<MeetingAgent | null | undefined>(undefined);
  const [skills, setSkills] = useState<Array<{ id: string; name: string }>>([]);
  const [turns, setTurns] = useState<Record<string, OfficeTurn[]>>({});
  const [draft, setDraft] = useState("");
  const [asking, setAsking] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<BlockedAsk | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [sceneStatus, setSceneStatus] = useState<SceneStatus>("idle");
  // Bumped by "Retry 3D view": a fresh canvas and scene. A lost context is never restored in place.
  const [sceneRetry, setSceneRetry] = useState(0);
  // The shell writes the app's theme as data-theme on the root; the scene follows that attribute.
  const [theme, setTheme] = useState<OfficeThemeMode>(() => officeSceneTheme(typeof document === "undefined" ? null : document.documentElement.dataset.theme));
  const rootRef = useRef<HTMLElement | null>(null);
  const fallbackRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sceneRef = useRef<OfficeScene | null>(null);
  const agentsButtonRef = useRef<HTMLButtonElement | null>(null);
  const askAbort = useRef<AbortController | null>(null);
  // The turn the one in-flight question will answer, so a replaced question can be marked cancelled.
  const askTurn = useRef<{ agentId: string; index: number } | null>(null);
  // The blocked turn (folder not allowed) as of the last render, so a new ask can cancel it without a stale closure.
  const blockedRef = useRef<BlockedAsk | null>(null);
  // The console's element and heading, and whether the next selection came from a user action (it then takes focus).
  const consoleRef = useRef<HTMLElement | null>(null);
  const consoleHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const focusConsoleOnSelect = useRef(false);
  blockedRef.current = blocked;
  const [allowing, setAllowing] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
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
        const list = officeLiveTurns(turns[agent.id] ?? []);
        const last = list.length > 0 ? list[list.length - 1] : null;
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

  // Another surface can remove the selected agent; its overlay goes with it.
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
    // The shared AgentDialog is the only modal: close the office overlay underneath it first.
    setRosterOpen(false);
    setSelectedId(null);
    setEditing(null);
  };
  const openEdit = (agent: MeetingAgent) => {
    if (!projectRoot || asking !== null) return;
    // Close the roster overlay and the console so AgentDialog alone is aria-modal.
    setRosterOpen(false);
    setSelectedId(null);
    setEditing(agent);
  };
  const removeFromOffice = (id: string) => {
    const next = removeAgent(agents, id);
    if (next === agents) return;
    changeAgents(next);
    // The console may be the one being removed, with focus inside it: hand focus back before it unmounts.
    if (selectedId === id) closeConsole();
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
    const previousTurn = askTurn.current;
    // A folder-blocked question that a new ask replaces never gets its answer either; it reads as cancelled.
    const orphan = blockedRef.current;
    blockedRef.current = null;
    if (orphan) setTurns((prev) => cancelPendingTurn(prev, orphan.agentId, orphan.turnIndex));
    askAbort.current = ac;
    askTurn.current = { agentId: agent.id, index: turnIndex };
    if (previous) {
      previous.abort();
      // The replaced question never gets its answer; it is shown as cancelled rather than pending forever.
      if (previousTurn) setTurns((prev) => cancelPendingTurn(prev, previousTurn.agentId, previousTurn.index));
    }
    setAsking(agent.id);
    setError(null);
    setBlocked(null);
    deps.ask(projectRoot, question, agent.name, { ...meetingArgs(agentsRef.current), history }, ac.signal).then(
      (reply) => {
        if (askAbort.current !== ac) return;
        askAbort.current = null;
        askTurn.current = null;
        setAsking(null);
        updateTurn(agent.id, turnIndex, { answer: reply, error: null });
      },
      (e: unknown) => {
        if (askAbort.current !== ac) return;
        askAbort.current = null;
        askTurn.current = null;
        setAsking(null);
        if (needsFolderAllowed(e)) {
          // The question stays unanswered until the folder is allowed; the overlay offers that one step.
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
    if (!projectRoot || !blocked || allowing) return;
    const retry = blocked;
    setAllowing(true);
    deps.allowProject(projectRoot).then(
      () => {
        // Nothing starts after the office has unmounted.
        if (!mounted.current) return;
        setAllowing(false);
        setBlocked(null);
        blockedRef.current = null;
        const agent = agentsRef.current.agents.find((a) => a.id === retry.agentId);
        if (!agent) { setError("That agent is no longer in the office."); return; }
        runAsk(agent, retry.question, retry.turnIndex, retry.history);
      },
      (e: unknown) => {
        if (!mounted.current) return;
        setAllowing(false);
        setBlocked(null);
        setError(deps.describeError(e));
      },
    );
  };

  // The wall dashboards draw only these facts: the project's name, real workstation/status counts,
  // every roster agent with its status and the selected agent's focus, skill and status.
  const latestExchange = selectedAgent ? officeLatestExchange(turns[selectedAgent.id] ?? []) : null;
  const latestQuestion = latestExchange?.question ?? null;
  const latestAnswer = latestExchange?.answer ?? null;
  const summary = useMemo(() => officeDashboardSummary({
    project: projectLabel,
    agents,
    selectedId,
    statuses,
    latest: latestQuestion === null ? null : { question: latestQuestion, answer: latestAnswer },
  }), [projectLabel, agents, selectedId, statuses, latestQuestion, latestAnswer]);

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
        select: (id) => { focusConsoleOnSelect.current = id !== null; setSelectedId(id); },
        addAgent: () => {
          if (projectRootRef.current && agentsRef.current.agents.length < MAX_AGENTS && sceneStateRef.current.answering.size === 0) setEditing(null);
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
  }, [active, theme, sceneRetry]);

  // Hiding the tab disposes the scene above; changing the roster, selection or ask state only updates it.
  useEffect(() => {
    sceneRef.current?.update(sceneState);
  }, [sceneState]);

  const fallback = active && sceneStatus === "unavailable";
  // Every dialog in front of the office makes the room inert, including the shared Add/Edit
  // AgentDialog. It is a sibling of the room, so making the room inert does not inert the dialog itself.
  // The selected-agent console is docked and not modal: the room stays live while it is open.
  const modalOpen = rosterOpen || editing !== undefined;

  // A post-mount WebGL failure removes the HUD's Agents button. If focus was in the office, move it
  // into the full-screen fallback; the persistent live region below announces the same failure.
  useEffect(() => {
    if (!fallback || modalOpen) return;
    const target = fallbackRef.current;
    const root = rootRef.current;
    if (!target || !root) return;
    const currentFocus = typeof document === "undefined" ? null : document.activeElement as HTMLElement | null;
    if (currentFocus === target || target.contains(currentFocus)) return;
    const officeHadFocus = currentFocus === null || currentFocus === document.body || root.contains(currentFocus);
    if (officeHadFocus) target.focus();
  }, [fallback, modalOpen]);

  const turnsList = selectedAgent ? turns[selectedAgent.id] ?? [] : [];
  const selectedBlocked = blocked && selectedAgent && blocked.agentId === selectedAgent.id ? blocked : null;
  const selectedCanManage = projectRoot !== null && asking === null;
  const selectedCanRemove = selectedCanManage && agents.agents.length > 1;
  const getRestoreFocus = useCallback((): HTMLElement | null => {
    if (agentsButtonRef.current?.isConnected) return agentsButtonRef.current;
    if (fallbackRef.current?.isConnected) return fallbackRef.current;
    return null;
  }, []);
  // Close the console and hand focus back to the HUD (or the fallback), which stays in the room.
  const closeConsole = () => {
    setSelectedId(null);
    getRestoreFocus()?.focus();
  };
  // A desk click or a roster Select moves focus into the console heading. The initial state and Edit/Remove do not.
  useEffect(() => {
    if (!focusConsoleOnSelect.current) return;
    focusConsoleOnSelect.current = false;
    consoleHeadingRef.current?.focus();
  }, [selectedId]);
  // The command bar covers the bottom of the stage: its live rect hides the name chips under it and lifts the room, and
  // its height sets the fallback roster's bottom padding. The scene reads the rect at each draw; a resize redraws.
  const consoleOpen = selectedAgent !== null;
  useEffect(() => {
    const el = consoleRef.current;
    const root = rootRef.current;
    if (!el) {
      sceneRef.current?.setObstruction(null);
      root?.style.removeProperty("--of-bar-h");
      return;
    }
    const rectOf = (): ScreenRect | null => {
      if (!el.isConnected) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    };
    sceneRef.current?.setObstruction(rectOf);
    const sync = () => {
      root?.style.setProperty("--of-bar-h", `${el.offsetHeight}px`);
      sceneRef.current?.refresh();
    };
    sync();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [consoleOpen, sceneStatus]);
  // Closing the Add/Edit editor unmounts it while the room was inert, and AgentDialog then restores focus to the body.
  // This runs after that commit, when the room is live again, and puts focus back on the HUD (or the fallback).
  const wasEditing = useRef(false);
  useEffect(() => {
    const isEditing = editing !== undefined;
    if (wasEditing.current && !isEditing) getRestoreFocus()?.focus();
    wasEditing.current = isEditing;
  }, [editing, getRestoreFocus]);
  const roster = (
    <OfficeRoster
      agents={agents}
      statusOf={statusOf}
      detailOf={detailOf}
      selectedId={selectedId}
      projectRoot={projectRoot}
      asking={asking}
      onSelect={(agent) => { focusConsoleOnSelect.current = true; setRosterOpen(false); setSelectedId(agent.id); }}
      onEdit={openEdit}
      onRemove={(agent) => removeFromOffice(agent.id)}
      onAdd={openAdd}
      onOpenMeeting={onOpenAgentMeeting}
      onStartMeeting={startAgentMeeting}
      meeting={meeting}
      onControlMeeting={onControlMeeting}
    />
  );

  return (
    <section ref={rootRef} className="of-screen st-root" aria-label="AI Office" data-active={active ? "true" : undefined}>
      <div className="of-room" aria-hidden={modalOpen ? "true" : undefined} inert={modalOpen ? true : undefined}>
        <div className="of-stage">
          {/* A theme switch disposes the old renderer; keying the canvas gives the new room a fresh
              element, so it never tries to reuse the context the disposed renderer just lost. */}
          {active && <canvas key={`${theme}-${sceneRetry}`} ref={canvasRef} className="of-canvas" aria-hidden="true" />}
          {!fallback && (
            <div className="of-hud">
              <button ref={agentsButtonRef} type="button" className="of-hud-agents" aria-haspopup="dialog"
                aria-expanded={rosterOpen ? "true" : "false"}
                aria-label={`Open the agent roster, ${agents.agents.length} of ${MAX_AGENTS} workstations used`}
                onClick={() => setRosterOpen(true)}>
                Agents<span className="of-hud-badge" aria-hidden="true">{agents.agents.length}</span>
              </button>
            </div>
          )}
      {selectedAgent && (
        <aside ref={consoleRef} tabIndex={-1} className="of-console" data-kind="console" aria-label={`${selectedAgent.name} console`}
          onKeyDown={(e) => {
            // Escape closes the command bar only while focus is inside it; the room stays live and interactive.
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeConsole(); }
          }}>
          <p className="of-sr" role="status" aria-live="polite" aria-atomic="true" data-live="answer">{announcement}</p>
          {/* The facts are drawn on the wall screen; this list keeps them for assistive technology. */}
          <dl className="of-facts of-sr">
            <div><dt>Source</dt><dd>{SOURCE_LABELS[selectedAgent.source]}</dd></div>
            {selectedAgent.source === "folder" && (
              <div><dt>Folder</dt><dd>{selectedAgent.folder === "." ? "The whole project" : selectedAgent.folder}</dd></div>
            )}
            <div><dt>Skill</dt><dd>{selectedAgent.skillId}</dd></div>
            <div><dt>Template</dt><dd>{selectedAgent.template || "Skill default"}</dd></div>
          </dl>
          {turnsList.length > 0 ? (
            <details className="of-conversation" open={turnsList.some((turn) => turn.error !== null)}>
              <summary>Conversation · {turnsList.length}</summary>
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
            </details>
          ) : (
            <p className="of-sr">No questions yet. Ask {selectedAgent.name} about its evidence.</p>
          )}

          {selectedBlocked && projectRoot && (
            <div className="of-allow">
              <StatusBanner severity="warning" message={ALLOW_MESSAGE} />
              <div className="of-actions"><Button tone="primary" onClick={allowAndAsk} disabled={allowing}>Allow this folder and ask again</Button></div>
            </div>
          )}
          {error && <StatusBanner severity="error" message={error} onDismiss={() => setError(null)} />}

          <div className="of-bar">
            <div className="of-bar-id">
              <span className="of-console-avatar" aria-hidden="true">{initials(selectedAgent.name)}</span>
              <h2 ref={consoleHeadingRef} tabIndex={-1} id="of-agent-title" className="of-console-name">{selectedAgent.name}</h2>
              <StatusMark status={statusOf(selectedAgent.id)} />
            </div>
            <section className="of-compose" aria-label={`Ask ${selectedAgent.name}`}>
              <textarea
                className="st-input of-input"
                rows={1}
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
            </section>
            <div className="of-bar-actions">
              <Button onClick={() => openEdit(selectedAgent)} disabled={!selectedCanManage} label={`Edit ${selectedAgent.name}`}>Edit agent</Button>
              <Button onClick={() => removeFromOffice(selectedAgent.id)} disabled={!selectedCanRemove}
                label={agents.agents.length <= 1 ? `Remove ${selectedAgent.name} (a meeting needs at least one agent)` : `Remove ${selectedAgent.name} from the office`}>Remove agent</Button>
              <Button onClick={onOpenAgentMeeting} label="Open the Agent meeting tab">Open Agent meeting</Button>
              <OfficeMeetingControls meeting={meeting} projectRoot={projectRoot} live={false} onStart={startAgentMeeting} onControl={onControlMeeting} />
            </div>
            <Button onClick={closeConsole} label={`Close ${selectedAgent.name}`}>Close</Button>
          </div>
        </aside>
      )}
        </div>

        {fallback && (
          <div ref={fallbackRef} className="of-fallback" data-fallback="true" data-console={selectedAgent ? "true" : undefined} role="region"
            aria-label="AI Office fallback roster" aria-describedby="of-fallback-note" tabIndex={-1}>
            <div className="of-fallback-inner">
              <p id="of-fallback-note" className="of-fallback-note">{FALLBACK_MESSAGE}</p>
              <div className="of-actions"><Button tone="primary" onClick={() => setSceneRetry((n) => n + 1)} label="Retry 3D view: start the room again">Retry 3D view</Button></div>
              {roster}
            </div>
          </div>
        )}
      </div>

      {rosterOpen && (
        <OfficeOverlay kind="roster" title="Agents" titleId="of-roster-title" closeLabel="Close the agent roster"
          getRestoreFocus={getRestoreFocus} onClose={() => setRosterOpen(false)}>
          {roster}
        </OfficeOverlay>
      )}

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

      <p className="of-sr" role="status" aria-live="polite" aria-atomic="true" data-live="fallback">{fallback ? FALLBACK_MESSAGE : ""}</p>
    </section>
  );
}
