import { MAX_AGENTS, type MeetingAgents, type MeetingAgent } from "../meeting/agents.ts";
import type { AgentReply } from "../meeting/chat.ts";

export const MAX_OFFICE_AGENTS = MAX_AGENTS;
export interface OfficeDesk { index: number; x: number; z: number; rotation: number }
export const OFFICE_DESKS: readonly OfficeDesk[] = Array.from({ length: MAX_OFFICE_AGENTS }, (_, index) => ({
  index,
  x: (index % 4) * 2.4 - 3.6,
  z: Math.floor(index / 4) * 2.6 - 0.9,
  rotation: 0,
}));
export interface OfficeDeskEntry extends OfficeDesk { agent: MeetingAgent | null }
export function officeDesks(agents: MeetingAgents): OfficeDeskEntry[] {
  return OFFICE_DESKS.map((desk) => ({ ...desk, agent: agents.agents[desk.index] ?? null }));
}
export function selectedDesk(agents: MeetingAgents, selectedId: string | null): OfficeDeskEntry | null {
  return selectedId === null ? null : officeDesks(agents).find((d) => d.agent?.id === selectedId) ?? null;
}
export interface OfficeTurn { question: string; answer: AgentReply | null; error: string | null }
export function officeHistory(turns: readonly OfficeTurn[]): string[] {
  const lines = turns.slice(-10).flatMap((turn) => [
    `You\t${turn.question}`,
    ...(turn.answer ? [`${turn.answer.speaker}\t${turn.answer.text}`] : []),
  ]);
  return lines.slice(-20);
}
