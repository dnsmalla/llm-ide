// The Agent tab of Live: a meeting room. Left, the setup (project, agents, model, voice) and who is in the room;
// right, the chat. The meeting is the user's: nothing is asked of the core until they start it and ask, an agent
// answers only when it is called, and the chat is saved only when they say so. The core decides every status
// (extension/agents/tasks/status-meeting.mjs); this screen shows it and reads the answers aloud.
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { Button, Chip, StatusBanner } from "@llmide/ui-kit";
import { needsFolderAllowed, type AskArgs } from "./meeting-model.ts";
import { useDictation } from "./use-dictation.ts";
import type { DictationHost } from "./dictation.ts";
import { DEFAULT_AGENTS, MAX_AGENTS, attendees, meetingArgs, removeAgent, removedBuiltins, restoreBuiltin, subscribeAgents, type MeetingAgent, type MeetingAgents } from "./agents.ts";
import { AgentDialog } from "./AgentEditor.tsx";
import { EMPTY_CHAT, MAX_SAVED_LINES, MODERATOR, STATUS_LABEL, USER, chatReducer, forEveryone, historyLines, initials, spokenText, transcriptLines, worthSaving, type AgentReply, type ChatAction, type ChatMessage, type ChatState, type ModeratorKind } from "./chat.ts";
import { createMeetingFlow, type FlowIo } from "./flow.ts";
import { takeCommand, type MeetingCommand, type MeetingStatus } from "./meeting-control.ts";
import { chosenVoice, voiceIndexFor, voiceOrder, type SoundPrefs, type Voice, type VoiceChoices } from "./speech.ts";

export interface MeetingDeps {
  /** Text for a failed core call (shell `describeCoreError`); without it the error's own message is shown. */
  explainError?(e: unknown): string;
  /** One question to the agents (meeting-model.ts askAgent). `to` is the agent the user picked, or null; `args.history` is the meeting so far. */
  ask(projectRoot: string, question: string, to: string | null, args: AskArgs, signal: AbortSignal): Promise<AgentReply>;
  /** Runs the full agent-to-agent status meeting (the model writes what the agents say to each other) and files it. */
  runAgents?(projectRoot: string, args: import("./agents.ts").MeetingArgs, signal: AbortSignal): Promise<{ replies: AgentReply[]; filed: string }>;
  /** Saves the chat as a meeting in the Library; resolves the core's confirmation. Aborted when the screen unmounts. */
  save(projectRoot: string, lines: string[], signal: AbortSignal): Promise<string>;
  /** The model the meeting uses, as Settings has it. */
  modelLabel(signal: AbortSignal): Promise<string>;
  /** Puts the project folder on the account's allowed list. */
  allowProject(projectRoot: string): Promise<void>;
  openLibrary(): void;
  openModelSettings(): void;
  openVoiceSettings(): void;
  readAgents(projectRoot: string): MeetingAgents;
  writeAgents(projectRoot: string, agents: MeetingAgents): void;
  /** The agent-kit skills an agent can use; absent or empty only removes the suggestions. */
  listSkills?(): Promise<Array<{ id: string; name: string }>>;
  voice: Voice;
  readSound(): SoundPrefs;
  writeSound(prefs: SoundPrefs): void;
  readVoices(): VoiceChoices;
  /** Who moderates the next meeting: the app's Moderator, or the user. */
  readModerator(): ModeratorKind;
  writeModerator(kind: ModeratorKind): void;
  /** The microphone: macOS Dictation in the message box. */
  dictation: DictationHost;
}

/** What an agent's icon shows: waiting its turn, being asked, or speaking. */
type Turn = "idle" | "asked" | "speaking";
const TONES = 6;
const STATUS_QUESTION = "What is your status?";
const projectName = (root: string): string => root.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || root;

/** The roster a meeting shows, and the roster that waits for its close. */
export interface HeldRoster { agents: MeetingAgents; pending: MeetingAgents | null }
/** A roster change from another Duet surface (AI Office): an idle meeting takes it at once; an open one keeps its starting roster. */
export function applyRosterChange(phase: ChatState["phase"], current: MeetingAgents, next: MeetingAgents): HeldRoster {
  return phase === "open" ? { agents: current, pending: next } : { agents: next, pending: null };
}
/** A meeting that is no longer open takes the latest roster changed while it ran. */
export function applyRosterPhase(phase: ChatState["phase"], current: MeetingAgents, pending: MeetingAgents | null): HeldRoster {
  return phase === "open" || pending === null ? { agents: current, pending } : { agents: pending, pending: null };
}

/** What an AI Office start request does now. "wait" keeps it pending until the Agent tab is shown; "new" starts a fresh meeting after one ended. */
export interface StartRequestStep { seen: number; start: "none" | "now" | "new" }
/**
 * The AI Office start policy: a request is not consumed while the Agent tab is inactive, so it can still start once
 * the tab is shown. Once active, an open meeting or a busy auto meeting consumes it without starting; an ended
 * meeting is reset and started again.
 */
export function takeStartRequest(seen: number, request: number, active: boolean, projectRoot: string | null, phase: ChatState["phase"], autoBusy: boolean, saving = false): StartRequestStep {
  // A save still in flight keeps the request pending, so a new meeting never starts while the old one is being filed.
  if (request <= seen || !active || saving) return { seen, start: "none" };
  if (!projectRoot || phase === "open" || autoBusy) return { seen: request, start: "none" };
  return { seen: request, start: phase === "ended" ? "new" : "now" };
}

/** A speaker's round icon: its initials, a colour of its own, and a ring while it is its turn. */
function Avatar({ name, tone, turn = "idle", large = false }: { name: string; tone: number; turn?: Turn; large?: boolean }) {
  return <span className="mt-avatar" data-tone={tone % TONES} data-turn={turn} data-large={large || undefined} aria-hidden="true">{initials(name)}</span>;
}

/** Who is in the room, as icons. The one whose turn it is changes colour: asked (answering) or speaking (read aloud). `you` is the seat that is the user's own. */
export function Room({ people, turnOf, you = null }: { people: readonly { name: string; tone: number }[]; turnOf(name: string): Turn; you?: string | null }) {
  return (
    <ul className="mt-room" aria-label="In the room">
      {people.map((p) => {
        const turn = turnOf(p.name);
        return (
          <li key={p.name} className="mt-seat" data-turn={turn}>
            <Avatar name={p.name} tone={p.tone} turn={turn} large />
            <span className="mt-seat-name">{p.name}</span>
            <span className="mt-seat-turn">{turn === "speaking" ? "Speaking" : turn === "asked" ? "Answering" : p.name === you ? "You" : ""}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** Who attends: every agent with Edit and Remove, and New agent (a name, a source, a skill and a template). */
function AgentsPanel({ agents, toneOf, disabled, onChange, skills, initialAdding = false }: {
  agents: MeetingAgents; toneOf(name: string): number; disabled: boolean; onChange(next: MeetingAgents): void;
  skills: ReadonlyArray<{ id: string; name: string }>; initialAdding?: boolean;
}) {
  const [editing, setEditing] = useState<MeetingAgent | null | undefined>(initialAdding ? null : undefined);
  const list = attendees(agents);
  return (
    <>
      <ul className="mt-agent-list">
        {list.map((a) => (
          <li key={a.key} className="mt-agent">
            <Avatar name={a.label} tone={toneOf(a.label)} />
            <span className="mt-agent-text">
              <span className="mt-agent-name">{a.label}</span>
              <span className="mt-agent-detail">{a.detail}</span>
            </span>
            <Button onClick={() => setEditing(a.agent)} disabled={disabled} label={`Edit ${a.label}`}>Edit</Button>
            <Button onClick={() => onChange(removeAgent(agents, a.key))} disabled={disabled || list.length === 1} label={list.length === 1 ? `Remove ${a.label} (a meeting needs at least one agent)` : `Remove ${a.label} from the meeting`}>Remove</Button>
          </li>
        ))}
      </ul>
      {editing === undefined && removedBuiltins(agents).length > 0 && (
        <div className="mt-actions">
          {removedBuiltins(agents).map((b) => (
            <Button key={b.id} onClick={() => onChange(restoreBuiltin(agents, b.id))} disabled={disabled || agents.agents.length >= MAX_AGENTS} label={`Add back ${b.label}`}>Add back {b.label}</Button>
          ))}
        </div>
      )}
      {editing === undefined
        ? <div className="mt-actions"><Button onClick={() => setEditing(null)} disabled={disabled || agents.agents.length >= MAX_AGENTS}>New agent</Button></div>
        : <AgentDialog agents={agents} agent={editing} skills={skills} disabled={disabled}
            onSaved={(next) => { onChange(next); setEditing(undefined); }} onClose={() => setEditing(undefined)} />}
    </>
  );
}

/** One message of the chat. A reply opens with its speaker's name, then an agent's status, and can show the evidence behind it. */
function Message({ message, tone, speaking }: { message: ChatMessage; tone: number; speaking: boolean }) {
  if (message.role === "note") return <li className="mt-msg" data-role="note"><span className="mt-msg-note">{message.text}</span></li>;
  if (message.role === "user") {
    return (
      <li className="mt-msg" data-role="user">
        <div className="mt-bubble">
          {message.speaker !== USER && <div className="mt-msg-head"><span className="mt-msg-name">{message.speaker}</span></div>}
          {message.text}
        </div>
      </li>
    );
  }
  const prefix = message.status ? `${STATUS_LABEL[message.status]}. ` : "";
  const body = prefix && message.text.startsWith(prefix) ? message.text.slice(prefix.length) : message.text;
  return (
    <li className="mt-msg" data-role={message.role} aria-current={speaking ? "true" : undefined}>
      <Avatar name={message.speaker} tone={tone} turn={speaking ? "speaking" : "idle"} />
      <div className="mt-bubble">
        <div className="mt-msg-head">
          <span className="mt-msg-name">{message.speaker}</span>
          {message.status && <span className="mt-status" data-status={message.status}><span className="mt-dot" aria-hidden="true" />{STATUS_LABEL[message.status]}</span>}
        </div>
        <p className="mt-msg-text">{body}</p>
        {message.facts.length > 0 && (
          <details className="mt-evidence">
            <summary>Evidence</summary>
            <ul>{message.facts.map((fact, i) => <li key={i}>{fact}</li>)}</ul>
          </details>
        )}
        {(message.note ?? message.model) && <p className="mt-msg-foot">{message.note ?? `Written by ${message.model}.`}</p>}
      </div>
    </li>
  );
}

export function MeetingScreen({ active, projectRoot, deps, initialChat = EMPTY_CHAT, initialAdding = false, initialNeedsAllow = false, startRequest, command, onStatus }: {
  active: boolean;
  projectRoot: string | null;
  deps: MeetingDeps;
  initialChat?: ChatState;
  initialAdding?: boolean;
  initialNeedsAllow?: boolean;
  /** The AI Office's "Start agent meeting" request; increases once per request. */
  startRequest?: number;
  /** The AI Office's control command (end, ask everyone, save); each sequence number runs at most once. */
  command?: MeetingCommand;
  /** Reports the meeting's status to the AI Office whenever it changes. */
  onStatus?(status: MeetingStatus): void;
}) {
  const [chat, apply] = useReducer(chatReducer, initialChat);
  // The chat as of the last action, kept in step with every dispatch (the reducer is pure): a round asks its next agent
  // before React has rendered the answer before it, and that agent must still hear it.
  const latest = useRef(initialChat);
  const dispatch = useCallback((action: ChatAction) => {
    latest.current = chatReducer(latest.current, action);
    apply(action);
  }, []);
  const [skills, setSkills] = useState<Array<{ id: string; name: string }>>([]);
  useEffect(() => {
    let alive = true;
    void (deps.listSkills?.() ?? Promise.resolve([]))
      .then((list) => { if (alive) setSkills(Array.isArray(list) ? list : []); })
      .catch(() => { /* no suggestions; the id field still works */ });
    return () => { alive = false; };
  }, [deps]);
  // Who moderates the next meeting is the user's choice; a meeting keeps the one it started with.
  const [moderator, setModerator] = useState<ModeratorKind>(() => deps.readModerator());
  // Agent-to-agent: the core's full status meeting lets the agents talk to each other from their own evidence.
  const [style, setStyle] = useState<"interactive" | "agent-to-agent">(() => deps.runAgents ? "agent-to-agent" : "interactive");
  const autoMode = style === "agent-to-agent" && Boolean(deps.runAgents);
  const autoAbort = useRef<AbortController | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const changeModerator = (kind: ModeratorKind) => {
    setModerator(kind);
    deps.writeModerator(kind);
  };
  const youModerate = !autoMode && (chat.phase === "idle" ? moderator : chat.moderator) === "user";
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  // The question the core refused because the project folder is not on the allowed list yet; it is asked again once allowed.
  const [blocked, setBlocked] = useState<{ question: string; to: string | null; retry?: () => boolean } | null>(initialNeedsAllow ? { question: STATUS_QUESTION, to: null } : null);
  const [saved, setSaved] = useState<{ state: "saving" | "done" | "failed"; text: string } | null>(null);
  const [model, setModel] = useState("…");
  // The one save in flight, if any. Its signal is aborted on unmount; a settled or aborted save clears it.
  const saveAbort = useRef<AbortController | null>(null);
  // One question at a time, "Ask everyone" and Stop: flow.ts. One flow for the life of the screen.
  const [flow] = useState(() => createMeetingFlow(initialChat.phase === "open"));
  const logRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // The screen is mounted once per project (the shell keys a section by project), so reading the list once is enough.
  const [agents, setAgents] = useState<MeetingAgents>(() => (projectRoot ? deps.readAgents(projectRoot) : DEFAULT_AGENTS));
  // The roster as of the last change, read by the shared-roster subscription and the phase effect.
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const phaseRef = useRef(chat.phase);
  phaseRef.current = chat.phase;
  const pendingRoster = useRef<MeetingAgents | null>(null);
  const changeAgents = (next: MeetingAgents) => {
    agentsRef.current = next;
    setAgents(next);
    if (projectRoot) deps.writeAgents(projectRoot, next);
  };
  // The roster is shared per project: an AI Office edit refreshes an idle meeting, and waits while one is open.
  useEffect(() => {
    if (!projectRoot) return;
    pendingRoster.current = null;
    return subscribeAgents(projectRoot, (next) => {
      const held = applyRosterChange(phaseRef.current, agentsRef.current, next);
      pendingRoster.current = held.pending;
      if (held.agents !== agentsRef.current) {
        agentsRef.current = held.agents;
        setAgents(held.agents);
      }
    });
  }, [projectRoot]);
  // Once the meeting is no longer open, the roster changed while it ran is the one the next meeting uses.
  useEffect(() => {
    const held = applyRosterPhase(chat.phase, agentsRef.current, pendingRoster.current);
    pendingRoster.current = held.pending;
    if (held.agents !== agentsRef.current) {
      agentsRef.current = held.agents;
      setAgents(held.agents);
    }
  }, [chat.phase]);
  const here = attendees(agents).map((a) => a.label);
  const people = [MODERATOR, ...here].map((name, i) => ({ name, tone: i }));
  const toneOf = (name: string): number => Math.max(0, people.findIndex((p) => p.name === name));

  // Sound. `speaking` is the speaker whose reply is being read aloud, or null.
  const [sound, setSound] = useState<SoundPrefs>(() => deps.readSound());
  const soundRef = useRef(sound);
  const [speaking, setSpeaking] = useState<string | null>(null);
  const canSpeak = deps.voice.available;
  const changeSound = (next: SoundPrefs) => {
    soundRef.current = next;
    setSound(next);
    deps.writeSound(next);
  };
  const hush = () => {
    deps.voice.cancel();
    setSpeaking(null);
  };
  const activeRef = useRef(active);
  /** Reads a reply aloud, the speaker's name first. Resolves when it was said, or at once when the voice is off. */
  const say = (reply: AgentReply): Promise<void> => {
    if (!soundRef.current.on || !canSpeak || !activeRef.current) return Promise.resolve();
    // With the user as Moderator the app has no Moderator voice: its line is a note on the screen.
    if (reply.speaker === MODERATOR && youModerate) return Promise.resolve();
    setSpeaking(reply.speaker);
    const options = { voice: voiceIndexFor(reply.speaker, voiceOrder(here), deps.voice.voiceCount()), voiceName: chosenVoice(reply.speaker, deps.readVoices()), volume: soundRef.current.volume };
    return deps.voice.speak(spokenText(reply), options).then(() => setSpeaking((now) => (now === reply.speaker ? null : now)));
  };

  // The model in use is a setting the panel shows; reading it runs no agent and no model.
  useEffect(() => {
    const ac = new AbortController();
    deps.modelLabel(ac.signal).then((label) => { if (!ac.signal.aborted) setModel(label); }, () => { if (!ac.signal.aborted) setModel("Set in Settings"); });
    return () => ac.abort();
  }, [deps]);
  // Leaving the screen cancels a save still on its way; the core files it at most once (the same chat saves under one id).
  useEffect(() => () => {
    saveAbort.current?.abort();
    saveAbort.current = null;
  }, []);
  // Leaving the tab or the section stops the voice: its Stop button is then out of reach.
  useEffect(() => {
    activeRef.current = active;
    if (!active) {
      flow.clearQueue();
      deps.voice.cancel();
      setSpeaking(null);
    }
  }, [active, deps, flow]);
  // Leaving the screen ends what is under way.
  useEffect(() => () => {
    flow.close();
    deps.voice.cancel();
  }, [deps, flow]);
  // Start, Send and Stop take away the button that had the focus: it goes to the message box, not nowhere.
  const canType = active && chat.phase === "open" && chat.waiting === null && !autoBusy;
  useEffect(() => {
    if (canType && (document.activeElement === null || document.activeElement === document.body)) inputRef.current?.focus();
  }, [canType]);
  // The newest message stays in view; only the chat scrolls.
  useEffect(() => {
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [chat.messages.length, chat.waiting]);

  const open = chat.phase === "open";
  // A round's later questions are asked by the render that started it, so the meeting so far is read from `latest`:
  // the third agent of a round still hears what the first two said.
  const history = (): string[] => historyLines(latest.current.messages);
  // What this render gives the flow: a question keeps the effects of the render that asked it.
  const io: FlowIo = {
    ask: (question, to, signal) => (projectRoot ? deps.ask(projectRoot, question, to, { ...meetingArgs(agents), history: history() }, signal) : Promise.reject(new Error("No project is open."))),
    say,
    onAsk: (question, to) => {
      dispatch({ type: "ask", text: to ? `${to}, ${question.charAt(0).toLowerCase()}${question.slice(1)}` : question, to });
      setError(null);
      setBlocked(null);
    },
    onReply: (reply) => dispatch({ type: "reply", reply }),
    onFailed: (e, question, to, retry) => {
      dispatch({ type: "failed" });
      if (needsFolderAllowed(e)) setBlocked({ question, to, retry });
      else setError(deps.explainError ? deps.explainError(e) : e instanceof Error ? e.message : String(e));
    },
  };
  // The microphone writes into the message box. It is stopped when a question goes out, so that it does not write
  // down the agents' voices.
  const mic = useDictation(deps.dictation, inputRef, draft, active);
  /** The user's own message or button. */
  const send = (question: string, to: string | null) => {
    const asked = question.trim();
    if (!asked || flow.busy() || autoBusy) return;
    mic.stop();
    hush();
    setDraft("");
    if (to === null && here.length > 1 && forEveryone(asked, here)) roundTable(asked);
    else flow.ask(io, asked, to);
  };
  /** A question to the whole room: it is shown once, the Moderator goes round, and each agent answers it in turn. */
  const roundTable = (asked: string) => {
    dispatch({ type: "ask", text: asked, to: null });
    // With the user moderating there is no second Moderator to say it; the agents just answer in turn.
    if (chat.moderator !== "user") dispatch({ type: "reply", reply: { speaker: MODERATOR, status: null, facts: [], text: "Let's go round the table.", model: null, note: null } });
    const round: FlowIo = {
      ...io,
      onAsk: (question, to) => {
        dispatch({ type: "ask", text: question, to, silent: true });
        setError(null);
        setBlocked(null);
      },
    };
    flow.askEach(round, asked, here);
  };
  const askEveryone = () => {
    if (flow.busy()) return;
    mic.stop();
    hush();
    flow.askEach(io, STATUS_QUESTION, here);
  };

  const start = () => {
    if (!projectRoot) return;
    // Inside the click: some webviews only speak after a user gesture.
    if (sound.on) deps.voice.unlock();
    setSaved(null);
    setError(null);
    setBlocked(null);
    flow.open();
    if (autoMode && deps.runAgents) {
      const ac = new AbortController();
      autoAbort.current = ac;
      setAutoBusy(true);
      dispatch({ type: "start", attendees: here, moderator: "agent" });
      void deps.runAgents(projectRoot, meetingArgs(agents), ac.signal).then(
        ({ replies, filed }) => {
          if (autoAbort.current !== ac) return;
          for (const reply of replies) dispatch({ type: "reply", reply });
          dispatch({ type: "end" });
          setSaved({ state: "done", text: filed });
          flow.close();
          autoAbort.current = null;
          setAutoBusy(false);
        },
        (e: unknown) => {
          if (autoAbort.current !== ac) return;
          autoAbort.current = null;
          setAutoBusy(false);
          flow.close();
          dispatch({ type: "end" });
          setError(deps.explainError ? deps.explainError(e) : e instanceof Error ? e.message : String(e));
        },
      );
      return;
    }
    dispatch({ type: "start", attendees: here, moderator });
    // The app's Moderator runs the meeting it opened: it asks every agent in turn, then closes the meeting.
    // The user's own question, Stop voice or Stop cuts the round short, and the meeting then stays open for them.
    if (moderator === "agent") {
      // The round's questions are the Moderator's own lines, on the screen and in the saved meeting.
      const asking: FlowIo = { ...io, onAsk: (question, to) => dispatch({ type: "ask", text: to ? `${to}, ${question.charAt(0).toLowerCase()}${question.slice(1)}` : question, to, by: "moderator" }) };
      flow.askEach(asking, STATUS_QUESTION, here, () => {
        const closing: AgentReply = { speaker: MODERATOR, status: null, facts: [], text: "Everyone has reported. The meeting is closed.", model: null, note: null };
        dispatch({ type: "reply", reply: closing });
        void say(closing).then(() => {
          if (flow.busy()) return;
          end(); // also stops the microphone and the voice, as the user's End does
        });
      });
    }
  };
  // The AI Office's start button only raises a request: the meeting starts once per increase, and only while at rest.
  const startRef = useRef(start);
  startRef.current = start;
  const startRequestSeen = useRef(0);
  useEffect(() => {
    const next = takeStartRequest(startRequestSeen.current, startRequest ?? 0, active, projectRoot, chat.phase, autoBusy, saved?.state === "saving");
    startRequestSeen.current = next.seen;
    if (next.start === "none") return;
    if (next.start === "new") dispatch({ type: "reset" });
    startRef.current();
  }, [startRequest, active, projectRoot, chat.phase, autoBusy, dispatch, saved?.state]);
  const stopWaiting = () => {
    flow.stop();
    dispatch({ type: "failed" });
  };
  const stopVoice = () => {
    flow.clearQueue();
    hush();
  };
  const end = () => {
    autoAbort.current?.abort();
    autoAbort.current = null;
    setAutoBusy(false);
    flow.close();
    mic.stop();
    hush();
    setBlocked(null);
    dispatch({ type: "end" });
  };
  const save = () => {
    if (!projectRoot || saved?.state === "saving") return;
    const ac = new AbortController();
    saveAbort.current = ac;
    setSaved({ state: "saving", text: "Saving…" });
    deps.save(projectRoot, transcriptLines(chat.messages), ac.signal).then(
      (text) => { if (saveAbort.current === ac) { saveAbort.current = null; setSaved({ state: "done", text }); } },
      (e: unknown) => { if (saveAbort.current === ac) { saveAbort.current = null; setSaved({ state: "failed", text: e instanceof Error ? e.message : String(e) }); } },
    );
  };
  // The AI Office's commands run the latest end/ask/save of this render, never a stale closure.
  const commandActions = useRef({ end, askEveryone, save });
  commandActions.current = { end, askEveryone, save };
  const canSave = worthSaving(chat.messages);
  const saving = saved?.state === "saving";
  const isFiled = saved?.state === "done";
  const busy = chat.waiting !== null || autoBusy;
  // A command is taken even while the tab is hidden: the office controls the meeting from its own tab.
  const commandSeen = useRef(command?.seq ?? 0);
  useEffect(() => {
    const next = takeCommand(commandSeen.current, command, { phase: chat.phase, busy, canSave, saving, saved: isFiled }, projectRoot);
    commandSeen.current = next.seen;
    if (next.run === "end") commandActions.current.end();
    else if (next.run === "askEveryone") commandActions.current.askEveryone();
    else if (next.run === "save") commandActions.current.save();
  }, [command, projectRoot, chat.phase, busy, canSave, saving, isFiled]);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  useEffect(() => {
    onStatusRef.current?.({ phase: chat.phase, busy, canSave, saving, saved: isFiled });
  }, [chat.phase, busy, canSave, saving, isFiled]);
  const allowAndAsk = () => {
    if (!projectRoot || !blocked) return;
    const again = blocked;
    deps.allowProject(projectRoot).then(
      // A refused round goes on from the refused agent, so the rest are asked and the Moderator still closes it.
      () => { setBlocked(null); if (!again.retry?.()) flow.ask(io, again.question, again.to); },
      (e: unknown) => { setBlocked(null); setError(deps.explainError ? deps.explainError(e) : e instanceof Error ? e.message : String(e)); },
    );
  };
  const turnOf = (name: string): Turn => {
    if (speaking === name) return "speaking";
    // While the app works out who is meant, its Moderator has the turn; not when the Moderator is the user.
    if (chat.waiting === name || (chat.waiting === "the agents" && name === MODERATOR && !youModerate)) return "asked";
    return "idle";
  };
  const lastSpoken = speaking === null ? -1 : chat.messages.map((m) => m.speaker).lastIndexOf(speaking);
  // Whose icon the waiting row shows: the agent that was called, the app's Moderator while it finds who is meant, or nobody's.
  const waitingFor = chat.waiting === "the agents" ? (youModerate ? null : MODERATOR) : chat.waiting;

  return (
    <section className="mt-screen st-root" aria-label="Agent meeting">
      <aside className="mt-setup" aria-label="Meeting setup">
        <header className="mt-setup-head">
          <h2 className="mt-title">Agent meeting</h2>
          <p className="mt-hint">Nothing happens until you start the meeting. Who runs it is your choice under Moderator.</p>
        </header>
        <div className="mt-setup-body">
          <div className="mt-card">
            <h3 className="mt-label">Project</h3>
            <p className="mt-value">{projectRoot ? projectName(projectRoot) : "No project open"}</p>
          </div>
          {deps.runAgents ? (
            <div className="mt-card">
              <h3 className="mt-label">Meeting style</h3>
              <div className="mt-actions mt-switch" role="group" aria-label="Meeting style">
                <Chip label="I call agents" active={!autoMode} onClick={() => setStyle("interactive")} />
                <Chip label="Agent-to-agent" active={autoMode} onClick={() => setStyle("agent-to-agent")} />
              </div>
              <p className="mt-hint">{autoMode ? "The app's agents discuss the project from their own evidence; the meeting is filed in the Library automatically." : "You or the Moderator call agents. Nothing runs until you start and ask."}</p>
            </div>
          ) : null}
          <div className="mt-card">
            <h3 className="mt-label">Moderator</h3>
            {autoMode ? <p className="mt-hint">The app's Moderator runs the agent-to-agent meeting.</p> : <>
              <div className="mt-actions mt-switch" role="group" aria-label="Who moderates the meeting">
                <Chip label="Agent" active={moderator === "agent"} onClick={() => changeModerator("agent")} />
                <Chip label="You" active={moderator === "user"} onClick={() => changeModerator("user")} />
              </div>
              <p className="mt-hint">
                {moderator === "user" ? "You are the Moderator: you open the meeting and call the agents, and the app's Moderator stays silent." : "The app's Moderator runs the meeting: after Start it asks every agent in turn, then closes the meeting. Your own question stops the round and keeps the meeting open."}
                {chat.phase !== "idle" && moderator !== chat.moderator ? " This applies to the next meeting." : ""}
              </p>
            </>}
          </div>
          {projectRoot && (
            <div className="mt-card">
              <h3 className="mt-label">Agents</h3>
              <AgentsPanel agents={agents} toneOf={toneOf} disabled={chat.waiting !== null || speaking !== null || autoBusy} onChange={changeAgents} skills={skills} initialAdding={initialAdding} />
            </div>
          )}
          <div className="mt-card">
            <h3 className="mt-label">Model</h3>
            <div className="mt-row">
              <p className="mt-value">{model}</p>
              <Button onClick={deps.openModelSettings} label="Choose the meeting's model in Settings, Model routing">Change…</Button>
            </div>
          </div>
          <div className="mt-card">
            <h3 className="mt-label">Voice</h3>
            {canSpeak ? (
              <>
                <div className="mt-row">
                  <Chip label={sound.on ? "Sound on" : "Sound off"} active={sound.on} onClick={() => { const next = { ...sound, on: !sound.on }; changeSound(next); if (!next.on) hush(); }} />
                  <label className="mt-volume">
                    <span className="mt-hint">Volume</span>
                    <input type="range" min={0} max={100} step={5} value={sound.volume} disabled={!sound.on} aria-label="Voice volume" onChange={(e) => changeSound({ ...sound, volume: Number(e.target.value) })} />
                  </label>
                </div>
                <div className="mt-actions">
                  <Button onClick={deps.openVoiceSettings} label="Choose each agent's voice in Settings, General">Voices…</Button>
                  {speaking !== null && <Button onClick={stopVoice}>Stop voice</Button>}
                </div>
              </>
            ) : <p className="mt-hint">This window has no voice, so the agents answer in text only.</p>}
          </div>
        </div>
        <div className="mt-card mt-room-card">
          <h3 className="mt-label">In the room</h3>
          <Room people={people} turnOf={turnOf} you={youModerate ? MODERATOR : null} />
        </div>
      </aside>

      <div className="mt-chat" aria-label="Meeting chat">
        <header className="mt-chat-head">
          <div className="mt-chat-title">
            <h2 className="mt-title">Meeting</h2>
            <span className="mt-phase" data-phase={chat.phase}>{chat.phase === "idle" ? "Not started" : open ? "In progress" : "Ended"}</span>
          </div>
          <div className="mt-actions">
            {open && <Button onClick={end}>End meeting</Button>}
            {chat.phase === "ended" && <Button onClick={() => { setSaved(null); setError(null); dispatch({ type: "reset" }); }} disabled={saved?.state === "saving"}>New meeting</Button>}
          </div>
        </header>

        {chat.phase === "idle" ? (
          <div className="mt-empty">
            <p className="mt-empty-title">The room is ready.</p>
            <p className="mt-hint">{!projectRoot ? "Open a project to hold a meeting about it." : autoMode ? "Start the agent-to-agent meeting: the agents discuss the project from their own evidence, then the meeting is filed in the Library." : moderator === "agent" ? "Start the meeting: the Moderator asks every agent in turn, then closes it. Nothing runs before you start." : "Start the meeting, then call an agent by name or ask about its area. Nothing runs before you start."}</p>
            <Button tone="primary" onClick={start} disabled={!projectRoot || autoBusy}>{autoMode ? "Start agent-to-agent meeting" : "Start meeting"}</Button>
          </div>
        ) : (
          <div className="mt-log" ref={logRef} role="log" aria-label="Messages">
            <ol className="mt-msgs">
              {chat.messages.map((m, i) => <Message key={m.id} message={m} tone={toneOf(m.speaker)} speaking={i === lastSpoken} />)}
              {(chat.waiting !== null || autoBusy) && (
                <li className="mt-msg" data-role="waiting">
                  {autoBusy ? <Avatar name={MODERATOR} tone={toneOf(MODERATOR)} turn="asked" /> : waitingFor !== null && <Avatar name={waitingFor} tone={toneOf(waitingFor)} turn="asked" />}
                  <span className="mt-typing">{autoBusy ? "The agents are discussing" : chat.waiting === "the agents" ? "Finding who should answer" : `${chat.waiting} is checking`}<span className="mt-dots" aria-hidden="true"><i /><i /><i /></span></span>
                  {autoBusy ? <Button onClick={end}>Stop</Button> : <Button onClick={stopWaiting}>Stop</Button>}
                </li>
              )}
            </ol>
          </div>
        )}

        {error && <StatusBanner severity="error" message={error} onDismiss={() => setError(null)} />}
        {blocked && projectRoot && (
          <div className="mt-allow">
            <StatusBanner severity="warning" message="This project folder is not on your allowed list yet, so the agents may not read it. Allowing it lets the app's agents and tasks read and edit files in this folder, the same as adding it under Library → Sources → Repositories." />
            <div className="mt-actions"><Button tone="primary" onClick={allowAndAsk}>Allow this folder and ask again</Button></div>
          </div>
        )}

        {open && (
          <footer className="mt-compose">
            <div className="mt-quick" role="group" aria-label="Call an agent">
              {here.map((name) => <Button key={name} onClick={() => send(STATUS_QUESTION, name)} disabled={chat.waiting !== null || autoBusy}>{`Ask ${name}`}</Button>)}
              {here.length > 1 && <Button onClick={askEveryone} disabled={chat.waiting !== null || autoBusy}>Ask everyone</Button>}
            </div>
            <div className="mt-form">
              <textarea
                ref={inputRef}
                className="st-input mt-input"
                rows={2}
                value={draft}
                maxLength={1000}
                placeholder="Call an agent by name, for example: Docs agent, are there dead links?"
                aria-label="Your message to the agents"
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    send(draft, null);
                  }
                }}
              />
              {deps.dictation.available && (
                // Not the kit's Button: the press must not take the focus from the message box, where Dictation writes.
                <button type="button" className="st-btn mt-mic" aria-pressed={mic.listening} aria-label="Speak your message: macOS Dictation writes it into the box" disabled={chat.waiting !== null || speaking !== null || autoBusy} onMouseDown={(e) => e.preventDefault()} onClick={mic.toggle}>
                  {mic.listening ? "Stop" : "Speak"}
                </button>
              )}
              <Button tone="primary" onClick={() => send(draft, null)} disabled={chat.waiting !== null || autoBusy || draft.trim() === ""}>Send</Button>
            </div>
            {mic.error && <p className="mt-hint" role="status">{mic.error}</p>}
          </footer>
        )}
        {chat.phase === "ended" && (
          <footer className="mt-ended">
            {saved?.state === "done" ? (
              <>
                <span className="mt-hint">{saved.text}</span>
                <Button onClick={deps.openLibrary}>Open Library</Button>
              </>
            ) : (
              <>
                <span className="mt-hint">{saved?.state === "failed" ? saved.text : chat.messages.length > MAX_SAVED_LINES ? `The meeting has ended. Only its first ${MAX_SAVED_LINES} messages can be saved.` : worthSaving(chat.messages) ? "The meeting has ended. It is saved only if you save it." : "The meeting has ended. Nothing was asked, so there is nothing to save."}</span>
                {worthSaving(chat.messages) && <Button tone="primary" onClick={save} disabled={saved?.state === "saving"}>{saved?.state === "saving" ? "Saving…" : "Save to Library"}</Button>}
              </>
            )}
          </footer>
        )}
      </div>
    </section>
  );
}
