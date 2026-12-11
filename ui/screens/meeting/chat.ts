// The meeting chat's pure model: its messages and states, what the voice says and what gets saved. No React, no I/O.
// The meeting is the user's: nothing is asked of the core until the user sends a message or presses a button.
import { isRecord, strClip } from "../../kit/src/decode.ts";

export type MeetingStatus = "ok" | "warn" | "fail" | "unknown";
export const STATUS_LABEL: Record<MeetingStatus, string> = { ok: "OK", warn: "Warning", fail: "Failing", unknown: "Unknown" };

export const MODERATOR = "Moderator";
/** The user's name in the chat and in the saved meeting. */
export const USER = "You";

/** Who moderates the meeting: the app's Moderator, or the user. */
export type ModeratorKind = "agent" | "user";

/** "note" is a line of the app itself (not a speaker): it is shown, never read aloud and never saved. */
export type ChatRole = "user" | "agent" | "moderator" | "note";

export interface ChatMessage {
  id: number;
  role: ChatRole;
  speaker: string;
  text: string;
  /** An agent's status as the checks decided it; null for the user and the Moderator. */
  status: MeetingStatus | null;
  /** The facts an agent's reply rests on. */
  facts: string[];
  /** The model that wrote the reply; null when the agent read out its facts, and for other speakers. */
  model: string | null;
  /** Why no model wrote the reply, when that is the case. */
  note: string | null;
}

/** An agent's (or the Moderator's) answer to one question, as the core returned it. */
export interface AgentReply {
  speaker: string;
  status: MeetingStatus | null;
  facts: string[];
  text: string;
  model: string | null;
  note: string | null;
}

export type ChatPhase = "idle" | "open" | "ended";

export interface ChatState {
  phase: ChatPhase;
  /** Who moderates this meeting; fixed when it starts. */
  moderator: ModeratorKind;
  messages: ChatMessage[];
  /** Who the user is waiting for ("Docs agent", or "the agents" when the core decides), or null. */
  waiting: string | null;
  nextId: number;
}

export const EMPTY_CHAT: ChatState = Object.freeze({ phase: "idle", moderator: "agent", messages: [], waiting: null, nextId: 1 }) as ChatState;

export type ChatAction =
  | { type: "start"; attendees: readonly string[]; moderator?: ModeratorKind }
  /** `silent`: the next agent's turn in a round the table, whose question is already on screen: only who is waited for changes. */
  | { type: "ask"; text: string; to: string | null; by?: "moderator"; silent?: boolean }
  | { type: "reply"; reply: AgentReply }
  | { type: "failed" }
  | { type: "end" }
  | { type: "reset" };

const statusOf = (v: unknown): MeetingStatus | null => (v === "ok" || v === "warn" || v === "fail" || v === "unknown" ? v : null);

function add(state: ChatState, message: Omit<ChatMessage, "id">, waiting: string | null): ChatState {
  return { ...state, messages: [...state.messages, { ...message, id: state.nextId }], waiting, nextId: state.nextId + 1 };
}
const plain = (role: ChatRole, speaker: string, text: string): Omit<ChatMessage, "id"> => ({ role, speaker, text, status: null, facts: [], model: null, note: null });

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "start": {
      const here = action.attendees.join(", ");
      const moderator = action.moderator ?? "agent";
      const opened: ChatState = { ...EMPTY_CHAT, phase: "open", moderator };
      // The user as Moderator opens the meeting themselves: the app only notes who is here.
      return moderator === "user"
        ? add(opened, plain("note", "", `You are the Moderator. Here: ${here}. Call an agent by name, or use the buttons under the chat.`), null)
        : add(opened, plain("moderator", MODERATOR, `The meeting is open. Here: ${here}. I will ask each agent for its status.`), null);
    }
    case "ask": {
      // A round's next turn names who is waited for now, even while the room is still shown as waiting for "the agents".
      if (action.silent) return state.phase === "open" ? { ...state, waiting: action.to ?? "the agents" } : state;
      // One question at a time: a second one waits until the first is answered.
      if (state.phase !== "open" || state.waiting !== null) return state;
      const waiting = action.to ?? "the agents";
      // A question asked again because it got no answer (stopped, failed, folder not allowed yet) is not written twice.
      const last = state.messages[state.messages.length - 1];
      if (last && last.role !== "agent" && last.role !== "note" && last.text === action.text) return { ...state, waiting };
      // A question of the app's Moderator (the round it runs after Start) is the Moderator's line, not the user's.
      if (action.by === "moderator") return add(state, plain("moderator", MODERATOR, action.text), waiting);
      // The user speaks under the name Moderator when they moderate.
      return add(state, plain("user", state.moderator === "user" ? MODERATOR : USER, action.text), waiting);
    }
    case "reply": {
      if (state.phase !== "open") return state;
      const r = action.reply;
      // With the user as Moderator, the app's "who should answer?" is a note: there is no second Moderator to say it.
      const role: ChatRole = r.speaker !== MODERATOR ? "agent" : state.moderator === "user" ? "note" : "moderator";
      return add(state, { role, speaker: role === "note" ? "" : r.speaker, text: r.text, status: r.status, facts: r.facts, model: r.model, note: r.note }, null);
    }
    case "failed":
      return state.waiting === null ? state : { ...state, waiting: null };
    case "end":
      return state.phase === "open" ? { ...state, phase: "ended", waiting: null } : state;
    case "reset":
      return EMPTY_CHAT;
  }
}

/** How many of the newest chat lines an agent hears with a question (the `history` argument's limit in schema/tasks/registry.json). */
export const MAX_HISTORY_LINES = 12;

const EVERYONE_RE = /\b(?:everyone|everybody|all of you|you all|y'all|each of you|the rest of you|anyone else|every agent|all (?:the )?agents|(?:a)?round the table)\b/i;

/**
 * True when a question is put to the whole room ("What do you all think?"): the Moderator then goes round the table.
 * A question that names one of `attendees` is for that one ("Everyone's docs are stale, right, Docs agent?").
 */
export function forEveryone(question: string, attendees: readonly string[] = []): boolean {
  const text = question.toLowerCase();
  // Match a whole attendee name, not a word inside another ("Code" in "codebase") or a plural.
  const namesOne = attendees.some((name) => {
    const n = name.trim().toLowerCase();
    if (!n) return false;
    const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`, 'iu').test(text);
  });
  return EVERYONE_RE.test(question) && !namesOne;
}

/** The answer of the task route for one question (extension/agents/tasks/status-meeting.mjs answerQuestion). Throws the task's own words when it failed. */
export function decodeReply(answer: unknown): AgentReply {
  if (!isRecord(answer)) throw new Error("The core returned no answer.");
  if (answer.ok !== true) throw new Error(strClip(answer.summary, 2000) || "The agent could not answer.");
  const result = isRecord(answer.result) ? answer.result : {};
  const speaker = strClip(result.speaker, 80);
  const text = strClip(result.text, 4000);
  if (!speaker || !text) throw new Error("The core returned an empty answer.");
  const warnings = (Array.isArray(answer.warnings) ? answer.warnings : []).filter((w): w is string => typeof w === "string");
  return {
    speaker,
    status: statusOf(result.status),
    facts: (Array.isArray(result.facts) ? result.facts : []).filter((f): f is string => typeof f === "string").slice(0, 10).map((f) => f.slice(0, 600)),
    text,
    model: typeof result.model === "string" && result.model ? result.model.slice(0, 128) : null,
    note: warnings[0] ? warnings[0].slice(0, 400) : null,
  };
}

/** What the voice says for a message: the speaker's name first, then the reply. */
export function spokenText(message: Pick<ChatMessage, "speaker" | "text">): string {
  return `${message.speaker}. ${message.text}`;
}

/** How many lines of a chat the core files (the `file` argument's limit in schema/tasks/registry.json). */
export const MAX_SAVED_LINES = 200;

/** The chat as the core files it: one "Speaker<TAB>text" per message (extension/agents/tasks/status-meeting.mjs fileChat). */
export function transcriptLines(messages: readonly ChatMessage[]): string[] {
  return messages.filter((m) => m.role !== "note").slice(0, MAX_SAVED_LINES).map((m) => `${m.speaker}\t${withStatus(m).replace(/\s+/g, " ").slice(0, 1200)}`);
}

/** An agent's answer with its checked status in front, for the saved meeting and for the agents who hear it later. The
 * screen shows the status as a label and the voice leaves it out; a read-out answer already opens with the word. */
function withStatus(m: Pick<ChatMessage, "status" | "text">): string {
  if (!m.status) return m.text;
  const label = STATUS_LABEL[m.status];
  const prefix = `(${label})`;
  return m.text.startsWith(`${label}.`) || m.text.startsWith(prefix) || m.text.startsWith(`${label}:`) ? m.text : `${prefix} ${m.text}`;
}

/** The meeting so far that goes with a question: the newest lines, however long the chat has grown. */
export function historyLines(messages: readonly ChatMessage[]): string[] {
  return transcriptLines(messages.filter((m) => m.role !== "note").slice(-MAX_HISTORY_LINES));
}

/** True when the chat holds something worth saving: at least one agent's answer (every answer follows a question). */
export function worthSaving(messages: readonly ChatMessage[]): boolean {
  return messages.some((m) => m.role === "agent");
}

/** One or two letters for a speaker's avatar: "Docs agent" → "D", "Self-Heal agent" → "SH", "iOS app" → "IA". */
export function initials(name: string): string {
  const words = name.replace(/ agent$/i, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return (words.length === 1 ? words[0]!.slice(0, 1) : `${words[0]?.slice(0, 1) ?? ""}${words[1]?.slice(0, 1) ?? ""}`).toUpperCase() || "?";
}
