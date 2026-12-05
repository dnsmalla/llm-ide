// The Meeting screen's pure model: start the Repo Status Meeting task on the core and decode its answer. No React.
import { isRecord, strClip } from "../../kit/src/decode.ts";
import type { CoreClient } from "../shell/core";
import { taskById } from "../tasks/model.ts";
import type { MeetingArgs } from "./agents.ts";

/** The registry task this screen runs (schema/tasks/registry.json). */
export const MEETING_TASK_ID = "meeting.repo_status";
/** The task's own time limit: the core client's 30 s default would cut a slow model's meeting short. */
export const MEETING_TIMEOUT_MS = (taskById(MEETING_TASK_ID)?.runner?.timeoutSeconds ?? 300) * 1000;

export type MeetingStatus = "ok" | "warn" | "fail" | "unknown";
export const STATUS_LABEL: Record<MeetingStatus, string> = { ok: "OK", warn: "Warning", fail: "Failing", unknown: "Unknown" };
const AREA_LABEL: Record<string, string> = { docs: "Docs", code: "Code", graph: "Graph", selfHeal: "Self-Heal" };
const MAX_LINES = 200;

export interface MeetingLine { speaker: string; text: string }
export interface MeetingArea { area: string; label: string; status: MeetingStatus; facts: string[] }
export interface MeetingView {
  /** The run's one-line summary: the verdict, and who wrote the discussion or why no model did. */
  summary: string;
  overall: MeetingStatus;
  areas: MeetingArea[];
  lines: MeetingLine[];
  /** The model that wrote the discussion; null when each agent read out its facts. */
  model: string | null;
  warnings: string[];
}

const statusOf = (v: unknown): MeetingStatus => (v === "ok" || v === "warn" || v === "fail" ? v : "unknown");
const strings = (v: unknown, max: number, clip: number): string[] =>
  (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === "string").slice(0, max).map((x) => x.slice(0, clip));

/** The task's output is one "[Speaker] text" line per turn. A line without that shape is kept under an empty speaker. */
export function parseTranscript(output: string): MeetingLine[] {
  return output.split("\n").filter((l) => l.trim() !== "").slice(0, MAX_LINES).map((line) => {
    const m = /^\[([^\]]{1,80})\] (.*)$/.exec(line);
    return m ? { speaker: m[1] ?? "", text: m[2] ?? "" } : { speaker: "", text: line };
  });
}

/** The answer of POST /kb/tasks/meeting.repo_status/run as the screen shows it. Throws the task's own words when it failed. */
export function decodeMeeting(answer: unknown): MeetingView {
  if (!isRecord(answer)) throw new Error("The core returned no meeting.");
  const summary = strClip(answer.summary, 2000);
  if (answer.ok !== true) throw new Error(summary || "The meeting could not run.");
  const result = isRecord(answer.result) ? answer.result : {};
  const areas = (Array.isArray(result.reports) ? result.reports : []).filter(isRecord).slice(0, 8).map((r) => {
    const area = strClip(r.area, 40);
    // A folder agent (area "folder") is shown under the name the user gave it.
    const label = area === "folder" ? strClip(r.name, 40) || "Agent" : AREA_LABEL[area] ?? area;
    return { area, label, status: statusOf(r.status), facts: strings(r.facts, 10, 600) };
  });
  return {
    summary,
    overall: statusOf(result.overall),
    areas,
    lines: parseTranscript(strClip(answer.output, 200_000)),
    model: typeof result.model === "string" && result.model ? result.model.slice(0, 128) : null,
    warnings: strings(answer.warnings, 5, 400),
  };
}

export interface MeetingRunDeps {
  core: Pick<CoreClient, "request">;
  /** The core's id for the open project folder (ui/screens/tasks/project.ts `registeredProjectId`). */
  projectId(projectRoot: string): Promise<string>;
}

/** The core's refusal when the project folder is not on the account's allowed list (extension/routes/tasks.mjs). */
const NOT_ALLOWED_CODE = "project_not_allowed";

/** True when a failed run means the project folder has to be allowed first. */
export function needsFolderAllowed(e: unknown): boolean {
  return e instanceof Error && (e as { code?: unknown }).code === NOT_ALLOWED_CODE;
}

/** Puts the project folder on the account's allowed list: the call Library → Sources → Repositories makes for a folder. */
export async function allowProjectFolder(core: Pick<CoreClient, "request">, projectRoot: string): Promise<void> {
  await core.request<unknown>("/auth/me/repos", { method: "POST", body: { path: projectRoot } });
}

/** One meeting on the open project with the given attendee list. The signal cancels it; the core then files nothing. */
export async function runMeeting(deps: MeetingRunDeps, projectRoot: string, signal?: AbortSignal, args?: MeetingArgs): Promise<MeetingView> {
  const projectId = await deps.projectId(projectRoot);
  const answer = await deps.core.request<unknown>(`/kb/tasks/${encodeURIComponent(MEETING_TASK_ID)}/run`, {
    method: "POST",
    // No args: the core holds the meeting with its four built-in agents.
    body: { projectId, args: args ?? {} },
    timeoutMs: MEETING_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  return decodeMeeting(answer);
}
