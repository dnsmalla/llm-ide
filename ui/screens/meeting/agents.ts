// Who attends the status meeting, per project. A built-in agent can be removed and added back; a folder agent has a
// name and a folder of the project and reports what git says about that folder (extension/agents/repo-status.mjs
// collectFolder). The list lives in the webview's storage, one key per project root. The core checks every value again.
import { isRecord } from "../../kit/src/decode.ts";
import type { ModeratorKind } from "./chat.ts";

export interface BuiltinAgent { id: string; label: string; about: string }
export const BUILTIN_AGENTS: readonly BuiltinAgent[] = [
  { id: "docs", label: "Docs agent", about: "Dead documentation links, and how far the code moved since the docs changed" },
  { id: "code", label: "Code agent", about: "Uncommitted and unpushed work, merge conflicts" },
  { id: "graph", label: "Graph agent", about: "Whether the code graph is older than the code" },
  { id: "selfHeal", label: "Self-Heal agent", about: "Open Self-Heal incidents of the app" },
];
export const MAX_CUSTOM_AGENTS = 6;

export interface FolderAgent { name: string; folder: string }
export interface MeetingAgents {
  /** Ids of the built-in agents the user removed. */
  off: string[];
  custom: FolderAgent[];
}
// A type alias, not an interface: the task's args are a Record<string, unknown>, which only a type alias satisfies.
export type MeetingArgs = { agents: string[]; custom: string[] };
export const DEFAULT_AGENTS: MeetingAgents = Object.freeze({ off: [], custom: [] }) as MeetingAgents;

const PREFIX = "llmide.meeting.agents.v1:";
// The same rules as the core's parseCustomAgent (extension/agents/repo-status.mjs).
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,29}$/u;
// "you" is the user's own name in the chat (chat.ts USER).
const RESERVED = new Set(["moderator", "note taker", "you", ...BUILTIN_AGENTS.map((a) => a.label.toLowerCase())]);

const MODERATOR_KEY = "llmide.meeting.moderator.v1";

/** Who moderates the next meeting, as the user last chose: the app's Moderator unless they chose themselves. */
export function readModerator(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): ModeratorKind {
  try { return storage?.getItem(MODERATOR_KEY) === "user" ? "user" : "agent"; } catch { return "agent"; }
}

export function writeModerator(kind: ModeratorKind, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
  try { storage?.setItem(MODERATOR_KEY, kind); } catch { /* this session only */ }
}

/** A folder as the core accepts it: relative to the project and inside it. "" is the whole project ("."). Null when refused. */
export function normalizeFolder(input: string): string | null {
  const folder = input.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "") || ".";
  const bad = folder.length > 160 || /^[/~:-]/.test(folder) || /^[A-Za-z]:/.test(folder)
    || folder.split("/").includes("..") || [...folder].some((c) => c.charCodeAt(0) < 32);
  return bad ? null : folder;
}

export interface Attendee { key: string; label: string; detail: string; builtin: boolean }

/** The agents that attend, in meeting order: the built-in ones that are not removed, then the folder agents. */
export function attendees(a: MeetingAgents): Attendee[] {
  return [
    ...BUILTIN_AGENTS.filter((b) => !a.off.includes(b.id)).map((b) => ({ key: `builtin:${b.id}`, label: b.label, detail: b.about, builtin: true })),
    ...a.custom.map((c) => ({ key: `folder:${c.name}`, label: c.name, detail: c.folder === "." ? "the whole project" : c.folder, builtin: false })),
  ];
}

/** The built-in agents the user removed, which New agent offers to add back. */
export function removedBuiltins(a: MeetingAgents): BuiltinAgent[] {
  return BUILTIN_AGENTS.filter((b) => a.off.includes(b.id));
}

/** Without the agent `key` names. The same list comes back when the key is unknown or it is the last agent. */
export function removeAgent(a: MeetingAgents, key: string): MeetingAgents {
  const list = attendees(a);
  if (list.length <= 1 || !list.some((x) => x.key === key)) return a;
  if (key.startsWith("builtin:")) return { ...a, off: [...a.off, key.slice("builtin:".length)] };
  return { ...a, custom: a.custom.filter((c) => `folder:${c.name}` !== key) };
}

export function restoreBuiltin(a: MeetingAgents, id: string): MeetingAgents {
  return a.off.includes(id) ? { ...a, off: a.off.filter((x) => x !== id) } : a;
}

export type AddResult = { ok: true; agents: MeetingAgents } | { ok: false; error: string };

/** A new folder agent, or why it cannot be added. */
export function addFolderAgent(a: MeetingAgents, nameInput: string, folderInput: string): AddResult {
  const name = nameInput.trim();
  if (!NAME_RE.test(name)) return { ok: false, error: "Give the agent a name of 1 to 30 letters, digits or spaces, starting with a letter or digit." };
  const lower = name.toLowerCase();
  if (RESERVED.has(lower) || a.custom.some((c) => c.name.toLowerCase() === lower)) return { ok: false, error: `Another speaker in the meeting is already called ${name}.` };
  const folder = normalizeFolder(folderInput);
  if (folder === null) return { ok: false, error: "The folder must be inside the project: a relative path such as extension/tests, without .. in it." };
  if (a.custom.length >= MAX_CUSTOM_AGENTS) return { ok: false, error: `A meeting has at most ${MAX_CUSTOM_AGENTS} agents of your own.` };
  return { ok: true, agents: { ...a, custom: [...a.custom, { name, folder }] } };
}

/** The task's args for this list (schema/tasks/registry.json `meeting.repo_status`: agents, custom). */
export function meetingArgs(a: MeetingAgents): MeetingArgs {
  return { agents: BUILTIN_AGENTS.filter((b) => !a.off.includes(b.id)).map((b) => b.id), custom: a.custom.map((c) => `${c.name}=${c.folder}`) };
}

/** The stored list for a project; anything unreadable, and a list nobody attends, is the default. */
export function readAgents(projectRoot: string, storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): MeetingAgents {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(PREFIX + projectRoot) ?? "null");
    if (!isRecord(raw)) return DEFAULT_AGENTS;
    const off = (Array.isArray(raw.off) ? raw.off : []).filter((x): x is string => typeof x === "string" && BUILTIN_AGENTS.some((b) => b.id === x));
    let agents: MeetingAgents = { off: [...new Set(off)], custom: [] };
    for (const c of Array.isArray(raw.custom) ? raw.custom : []) {
      if (!isRecord(c) || typeof c.name !== "string" || typeof c.folder !== "string") continue;
      const added = addFolderAgent(agents, c.name, c.folder);
      if (added.ok) agents = added.agents;
    }
    return attendees(agents).length === 0 ? DEFAULT_AGENTS : agents;
  } catch {
    return DEFAULT_AGENTS;
  }
}

export function writeAgents(projectRoot: string, agents: MeetingAgents, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
  try { storage?.setItem(PREFIX + projectRoot, JSON.stringify(agents)); } catch { /* this session only */ }
}
