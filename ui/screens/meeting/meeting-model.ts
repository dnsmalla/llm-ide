// The Agent tab's calls to the core. Every one is the user's own action: a question to the agents, saving the chat,
// allowing the project folder. The task is the registry's `meeting.repo_status` (extension/agents/tasks/status-meeting.mjs).
import { hostErrorCode } from "../../kit/src/host-error.ts";
import { isRecord, strClip } from "../../kit/src/decode.ts";
import type { CoreClient } from "../shell/core";
import { taskById } from "../tasks/model.ts";
import type { MeetingArgs } from "./agents.ts";
import { decodeReply, type AgentReply } from "./chat.ts";

/** The registry task this screen runs (schema/tasks/registry.json). */
export const MEETING_TASK_ID = "meeting.repo_status";
/** The task's own time limit: the core client's 30 s default would cut a slow model's answer short. */
export const MEETING_TIMEOUT_MS = (taskById(MEETING_TASK_ID)?.runner?.timeoutSeconds ?? 300) * 1000;

export interface MeetingRunDeps {
  core: Pick<CoreClient, "request">;
  /** The core's id for the open project folder (ui/screens/tasks/project.ts `registeredProjectId`). */
  projectId(projectRoot: string): Promise<string>;
}

async function runTask(deps: MeetingRunDeps, projectRoot: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const projectId = await deps.projectId(projectRoot);
  return deps.core.request<unknown>(`/kb/tasks/${encodeURIComponent(MEETING_TASK_ID)}/run`, {
    method: "POST",
    body: { projectId, args },
    timeoutMs: MEETING_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
}

/** What a question carries besides the attendees: the meeting so far, as "Speaker<TAB>text" lines (chat.ts transcriptLines). */
export type AskArgs = MeetingArgs & { history?: string[] };

/** One question. `to` is the agent the user picked with a button; null lets the core find who is meant from the words. */
export async function askAgent(deps: MeetingRunDeps, projectRoot: string, question: string, to: string | null, attendees: AskArgs, signal?: AbortSignal): Promise<AgentReply> {
  return decodeReply(await runTask(deps, projectRoot, { ...attendees, ask: question, ...(to ? { to } : {}) }, signal));
}

/** One agent-to-agent meeting from the full status meeting task: the agents' turns, then the filed message. */
export async function runAgentMeeting(deps: MeetingRunDeps, projectRoot: string, args: MeetingArgs, signal?: AbortSignal): Promise<{ replies: AgentReply[]; filed: string }> {
  const answer = await runTask(deps, projectRoot, { ...args }, signal);
  if (!isRecord(answer) || answer.ok !== true) throw new Error((isRecord(answer) && strClip(answer.summary, 2000)) || "The agents' meeting could not run.");
  const result = isRecord(answer.result) ? answer.result : {};
  const rawTurns = Array.isArray(result.turns) ? result.turns
    // Older cores return the filed transcript but no turns array: parse its "[Speaker] text" lines.
    : typeof answer.output === "string"
      ? answer.output.split(/\r?\n/).map((line) => { const m = /^\[([^\]]+)\]\s+(.+)$/.exec(line); return m ? { speaker: m[1], text: m[2] } : null; }).filter(Boolean)
      : [];
  const warnings = (Array.isArray(answer.warnings) ? answer.warnings : []).filter((w): w is string => typeof w === "string");
  const replies: AgentReply[] = [];
  for (const raw of rawTurns) {
    if (!isRecord(raw)) continue;
    const speaker = strClip(raw.speaker, 80);
    const text = strClip(raw.text, 4000);
    if (speaker && text) replies.push({ speaker, status: null, facts: [], text, model: null, note: warnings[0]?.slice(0, 400) ?? null });
  }
  if (replies.length === 0) throw new Error("The agents' meeting returned no discussion.");
  return { replies, filed: strClip(answer.summary, 400) || "The agents' meeting is filed in the Library." };
}

/** Saves the chat the user ended as a meeting in the Library. Resolves the core's one-line confirmation. */
export async function saveChat(deps: MeetingRunDeps, projectRoot: string, lines: string[], signal?: AbortSignal): Promise<string> {
  const answer = await runTask(deps, projectRoot, { file: lines }, signal);
  if (!isRecord(answer) || answer.ok !== true) throw new Error((isRecord(answer) && strClip(answer.summary, 2000)) || "The meeting could not be saved.");
  return strClip(answer.summary, 400) || "The meeting is saved.";
}

/** The model the meeting uses, as Settings → Model routing has it: "Strong: claude-opus-5-5", or the built-in default. */
export async function meetingModelLabel(core: Pick<CoreClient, "request">, signal?: AbortSignal): Promise<string> {
  const body = await core.request<unknown>("/kb/routing-tiers", { timeoutMs: 5000, ...(signal ? { signal } : {}) });
  const tier = isRecord(body) && isRecord(body.features) ? strClip(body.features.meeting, 40) : "";
  if (!tier) return "Default (built-in)";
  const choice = isRecord(body) && isRecord(body.tiers) && isRecord(body.tiers[tier]) ? strClip((body.tiers[tier] as Record<string, unknown>).model, 128) : "";
  const name = tier.charAt(0).toUpperCase() + tier.slice(1);
  return choice ? `${name}: ${choice}` : `${name} (not set)`;
}

/** The core's refusal when the project folder is not on the account's allowed list (extension/routes/tasks.mjs). */
const NOT_ALLOWED_CODE = "project_not_allowed";

/** True when a failed call means the project folder has to be allowed first. */
export function needsFolderAllowed(e: unknown): boolean {
  return e instanceof Error && hostErrorCode(e) === NOT_ALLOWED_CODE;
}

/** Puts the project folder on the account's allowed list: the call Library → Sources → Repositories makes for a folder. */
export async function allowProjectFolder(core: Pick<CoreClient, "request">, projectRoot: string): Promise<void> {
  await core.request<unknown>("/auth/me/repos", { method: "POST", body: { path: projectRoot } });
}
