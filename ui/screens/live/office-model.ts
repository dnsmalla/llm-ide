import { MAX_AGENTS, SOURCE_LABELS, type MeetingAgents, type MeetingAgent } from "../meeting/agents.ts";
import type { AgentReply } from "../meeting/chat.ts";

export const MAX_OFFICE_AGENTS = MAX_AGENTS;

// One oval command table at the centre of the room, with the eight workstations on an orbit just
// outside it. The scene builds the table from these radii so the seats always face its centre.
export const OFFICE_TABLE = { x: 0, z: 0.25, radiusX: 3.15, radiusZ: 1.85 } as const;
export const OFFICE_SEAT_ORBIT = { radiusX: 3.75, radiusZ: 2.45 } as const;

export interface OfficeDesk { index: number; x: number; z: number; rotation: number }
// Start half a step off the front centre so no chair sits dead-centre in front of the wall.
const SEAT_START = Math.PI / 8;
// Spread roster order around the oval: the even slots first (front-right, back-right, back-left,
// front-left), then the odd slots between them. With the default four agents, indices 0-3 land in
// four quadrants instead of clustering on the right/back; index 0 remains the first roster agent.
const SEAT_ORDER = [0, 2, 4, 6, 1, 3, 5, 7] as const;
export const OFFICE_DESKS: readonly OfficeDesk[] = Array.from({ length: MAX_OFFICE_AGENTS }, (_, index) => {
  const slot = SEAT_ORDER[index % SEAT_ORDER.length];
  const angle = SEAT_START + (slot / MAX_OFFICE_AGENTS) * Math.PI * 2;
  const x = OFFICE_TABLE.x + OFFICE_SEAT_ORBIT.radiusX * Math.sin(angle);
  const z = OFFICE_TABLE.z + OFFICE_SEAT_ORBIT.radiusZ * Math.cos(angle);
  // A group's local +z points at (sin(rotation), cos(rotation)), so aim it at the table centre.
  return { index, x, z, rotation: Math.atan2(OFFICE_TABLE.x - x, OFFICE_TABLE.z - z) };
});

export interface OfficeDeskEntry extends OfficeDesk { agent: MeetingAgent | null }
export function officeDesks(agents: MeetingAgents): OfficeDeskEntry[] {
  return OFFICE_DESKS.map((desk) => ({ ...desk, agent: agents.agents[desk.index] ?? null }));
}
export function selectedDesk(agents: MeetingAgents, selectedId: string | null): OfficeDeskEntry | null {
  return selectedId === null ? null : officeDesks(agents).find((d) => d.agent?.id === selectedId) ?? null;
}

export type OfficeAgentStatus = "available" | "answering" | "error";
export type OfficeThemeMode = "dark" | "light";

/** The app's `data-theme` mapped to the scene's two looks; dark and midnight share the neon room. */
export function officeSceneTheme(dataTheme: string | null | undefined): OfficeThemeMode {
  return dataTheme === "light" ? "light" : "dark";
}

/** The project's short name, derived from its root path. */
export function officeProjectName(root: string): string {
  return root.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || root;
}

/** What an agent looks at: its evidence source, or the folder it was scoped to. */
export function officeAgentFocus(agent: MeetingAgent): string {
  return agent.source === "folder"
    ? (agent.folder === "." ? "the whole project" : agent.folder)
    : SOURCE_LABELS[agent.source];
}

export interface OfficeDashboardAgent {
  id: string;
  name: string;
  status: OfficeAgentStatus;
}
/** The selected agent as the wall screen shows it: every field is a real roster fact or the latest real exchange. */
export interface OfficeDashboardSelection {
  name: string;
  focus: string;
  skill: string;
  status: OfficeAgentStatus;
  source: string;
  template: string;
  question: string | null;
  answer: string | null;
}
/** The latest exchange of the selected agent: its last question and the answer text, or null while it is pending. */
export interface OfficeLatestExchange { question: string; answer: string | null }
export interface OfficeDashboardSummary {
  project: string;
  /** Occupied workstations, out of the eight the office can show. */
  occupied: number;
  capacity: number;
  available: number;
  answering: number;
  error: number;
  /** Every roster agent the wall can show, in roster order, with its real status. */
  roster: OfficeDashboardAgent[];
  selected: OfficeDashboardSelection | null;
}
export interface OfficeDashboardInput {
  project: string;
  agents: MeetingAgents;
  selectedId: string | null;
  /** Per-agent status from the screen; a missing entry is an available agent. */
  statuses?: Readonly<Record<string, OfficeAgentStatus>>;
  /** The selected agent's latest exchange, from the screen's real turns. */
  latest?: OfficeLatestExchange | null;
}

/**
 * The wall dashboards' only data source. Every number here is a fact from the roster, the
 * selection and the ask flow — the scene draws no invented metrics.
 */
export function officeDashboardSummary({ project, agents, selectedId, statuses = {}, latest = null }: OfficeDashboardInput): OfficeDashboardSummary {
  const shown = agents.agents.slice(0, MAX_OFFICE_AGENTS);
  let available = 0;
  let answering = 0;
  let error = 0;
  let selected: OfficeDashboardSelection | null = null;
  const roster: OfficeDashboardAgent[] = [];
  for (const agent of shown) {
    const status = statuses[agent.id] ?? "available";
    if (status === "answering") answering += 1;
    else if (status === "error") error += 1;
    else available += 1;
    roster.push({ id: agent.id, name: agent.name, status });
    if (agent.id === selectedId) {
      selected = {
        name: agent.name,
        focus: officeAgentFocus(agent),
        skill: agent.skillId,
        status,
        source: SOURCE_LABELS[agent.source],
        template: agent.template || "Skill default",
        question: latest ? officeExcerpt(latest.question, 140) : null,
        answer: latest?.answer ? officeExcerpt(latest.answer, 220) : null,
      };
    }
  }
  return {
    project,
    occupied: shown.length,
    capacity: MAX_OFFICE_AGENTS,
    available,
    answering,
    error,
    roster,
    selected,
  };
}

export interface OfficeTurn { question: string; answer: AgentReply | null; error: string | null }
/** A short line for a card: whitespace collapsed, cut at a word boundary with an ellipsis when it is too long. */
export function officeExcerpt(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  if (chars.length <= max) return flat;
  // Counted and cut by code point, so an emoji or a CJK character is never split.
  const head = chars.slice(0, max - 1).join("");
  const word = head.lastIndexOf(" ");
  return `${(word > 0 && word > head.length * 0.6 ? head.slice(0, word) : head).trimEnd()}…`;
}
/**
 * Word-wraps text to at most maxLines lines of maxWidth, measured by `measure`. A word wider than a line is broken by
 * code point, so CJK text (no spaces) and long URLs wrap too; the last line ends with an ellipsis when text does not fit.
 */
export function wrapText(text: string, maxWidth: number, maxLines: number, measure: (value: string) => number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (measure(next) <= maxWidth) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    for (const ch of Array.from(word)) {
      const candidate = line + ch;
      if (line === "" || measure(candidate) <= maxWidth) {
        line = candidate;
      } else {
        lines.push(line);
        line = ch;
      }
    }
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    const chars = Array.from(lines[maxLines - 1] ?? "");
    while (chars.length > 0 && measure(`${chars.join("")}…`) > maxWidth) chars.pop();
    lines[maxLines - 1] = `${chars.join("").trimEnd()}…`;
  }
  return lines;
}
/** The latest exchange of a conversation: the last live turn's question and its answer text (null while pending). */
export function officeLatestExchange(turns: readonly OfficeTurn[]): OfficeLatestExchange | null {
  const live = officeLiveTurns(turns);
  const last = live[live.length - 1];
  return last ? { question: last.question, answer: last.answer?.text ?? null } : null;
}
/**
 * A seated agent's head in world space. The desk group is turned by `rotation` about the vertical axis, and the
 * avatar sits at (0, y, localZ) in that group, so the chip's anchor is computed from the same transform the scene uses.
 */
export function seatHeadAnchor(desk: { x: number; z: number; rotation: number }, localZ: number, y: number): { x: number; y: number; z: number } {
  const c = Math.cos(desk.rotation);
  const s = Math.sin(desk.rotation);
  return { x: desk.x + localZ * s, y, z: desk.z + localZ * c };
}
/**
 * NDC (-1..1, y up) to the pixels of the label layer. The canvas's own client rect is the viewport the renderer draws
 * into, and the layer may sit at a different place in the page, so both rects are needed.
 */
export function ndcToLayerPixels(ndcX: number, ndcY: number, canvas: ScreenRect, layer: ScreenRect): { x: number; y: number; viewX: number; viewY: number } {
  const viewX = canvas.left + (ndcX * 0.5 + 0.5) * (canvas.right - canvas.left);
  const viewY = canvas.top + (-ndcY * 0.5 + 0.5) * (canvas.bottom - canvas.top);
  return { x: viewX - layer.left, y: viewY - layer.top, viewX, viewY };
}
export interface ScreenRect { left: number; top: number; right: number; bottom: number }
/** A name label whose point falls inside the console is hidden, so no label paints over the panel. */
export function rectContainsPoint(rect: ScreenRect | null, x: number, y: number): boolean {
  return rect !== null && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}
/** The state word a name chip shows, the same words as the roster. */
export const OFFICE_STATUS_WORD: Readonly<Record<OfficeAgentStatus, string>> = { available: "Available", answering: "Answering", error: "Error" };
/** A name chip's text. Set with textContent only: agent names are data, never markup. */
export function officeChipText(name: string, status: OfficeAgentStatus): { name: string; state: string } {
  return { name, state: OFFICE_STATUS_WORD[status] };
}
export type SeatTone = "empty" | "available" | "selected" | "answering" | "error";
export interface SeatRingLook { tone: SeatTone; ring: number; halo: number }
/** A seat's floor ring, from the real status only: an empty seat is dim, a free one cyan, the selected one brighter,
 * answering amber and error red. Strengths are before the theme's glow scale. */
export function seatRingLook(status: OfficeAgentStatus | null, selected: boolean): SeatRingLook {
  if (status === null) return { tone: "empty", ring: 0.28, halo: 0 };
  if (status === "answering") return { tone: "answering", ring: 0.95, halo: 0.5 };
  if (status === "error") return { tone: "error", ring: 0.95, halo: 0.42 };
  if (selected) return { tone: "selected", ring: 0.95, halo: 0.45 };
  return { tone: "available", ring: 0.6, halo: 0.2 };
}
/** The text a question reads when a newer question replaces it before its answer arrives. */
export const CANCELLED_TURN = "Cancelled: replaced by another question";
/** The turns that count as conversation: a cancelled question is shown but is not history and does not set status. */
export function officeLiveTurns(turns: readonly OfficeTurn[]): OfficeTurn[] {
  return turns.filter((turn) => turn.error !== CANCELLED_TURN);
}
/** A question still waiting (no answer, no error) when its request was replaced reads as cancelled, never pending forever. */
export function cancelPendingTurn(turns: Record<string, OfficeTurn[]>, agentId: string, index: number): Record<string, OfficeTurn[]> {
  const list = turns[agentId];
  const turn = list?.[index];
  if (!list || !turn || turn.answer !== null || turn.error !== null) return turns;
  return { ...turns, [agentId]: list.map((t, i) => (i === index ? { ...t, error: CANCELLED_TURN } : t)) };
}
export function officeHistory(turns: readonly OfficeTurn[]): string[] {
  const lines = officeLiveTurns(turns).slice(-10).flatMap((turn) => [
    `You\t${turn.question}`,
    ...(turn.answer ? [`${turn.answer.speaker}\t${turn.answer.text}`] : []),
  ]);
  return lines.slice(-20);
}
