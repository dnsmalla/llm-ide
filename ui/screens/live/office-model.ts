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
export interface OfficeDashboardSelection { name: string; focus: string; skill: string; status: OfficeAgentStatus }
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
}

/**
 * The wall dashboards' only data source. Every number here is a fact from the roster, the
 * selection and the ask flow — the scene draws no invented metrics.
 */
export function officeDashboardSummary({ project, agents, selectedId, statuses = {} }: OfficeDashboardInput): OfficeDashboardSummary {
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
      selected = { name: agent.name, focus: officeAgentFocus(agent), skill: agent.skillId, status };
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
const CONSOLE_GAP_PX = 24;
/** How far (px) the room moves left so the docked console does not cover it. 0 when there is no console or it is a bottom sheet. */
export function consoleViewShift(canvasWidth: number, consoleWidth: number, sheet: boolean): number {
  if (sheet || !(consoleWidth > 0) || !(canvasWidth > 0)) return 0;
  return Math.round(Math.min(consoleWidth + CONSOLE_GAP_PX, canvasWidth * 0.5));
}
export interface ScreenRect { left: number; top: number; right: number; bottom: number }
/** A name label whose point falls inside the console is hidden, so no label paints over the panel. */
export function rectContainsPoint(rect: ScreenRect | null, x: number, y: number): boolean {
  return rect !== null && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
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
