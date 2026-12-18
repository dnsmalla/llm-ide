// Who attends the status meeting, per project. Each agent is data: a name, an evidence source
// (docs | code | graph | selfHeal | folder), the agent-kit skill that says how to report it, and an
// optional output template. The four built-ins are defaults, not the only agents; the core checks
// every profile again (extension/agents/repo-status.mjs parseAgentProfile).
import { isRecord } from "../../kit/src/decode.ts";
import type { ModeratorKind } from "./chat.ts";

export type AgentSource = "docs" | "code" | "graph" | "selfHeal" | "folder";

export interface MeetingAgent {
  /** Stable key: a built-in id ("docs") or "custom-…". */
  id: string;
  name: string;
  source: AgentSource;
  /** Only for source "folder": a folder inside the project, "." for the whole project. */
  folder: string;
  /** Agent-kit skill id, e.g. "skills/meeting-docs". */
  skillId: string;
  /** Optional output template; empty = the skill's own template. */
  template: string;
}

export interface BuiltinAgent { id: string; label: string; about: string; source: AgentSource; skillId: string }

export const BUILTIN_AGENTS: readonly BuiltinAgent[] = [
  { id: "docs", label: "Docs agent", about: "Dead documentation links, and how far the code moved since the docs changed", source: "docs", skillId: "skills/meeting-docs" },
  { id: "code", label: "Code agent", about: "Uncommitted and unpushed work, merge conflicts", source: "code", skillId: "skills/meeting-code" },
  { id: "graph", label: "Graph agent", about: "Whether the code graph is older than the code", source: "graph", skillId: "skills/meeting-graph" },
  { id: "selfHeal", label: "Self-Heal agent", about: "Open Self-Heal incidents of the app", source: "selfHeal", skillId: "skills/meeting-self-heal" },
];
export const MAX_AGENTS = 8;

export const SOURCE_LABELS: Readonly<Record<AgentSource, string>> = Object.freeze({
  docs: "Documentation evidence",
  code: "Git evidence",
  graph: "Code-graph evidence",
  selfHeal: "Self-Heal incidents",
  folder: "Folder evidence",
});

/** The role skill an agent gets when none is named. */
export function defaultSkillFor(source: AgentSource): string {
  return source === "selfHeal" ? "skills/meeting-self-heal" : source === "folder" ? "skills/meeting-folder" : `skills/meeting-${source}`;
}

export interface MeetingAgents { agents: MeetingAgent[] }

// A type alias, not an interface: the task's args are a Record<string, unknown>, which only a type alias satisfies.
// One JSON profile per agent: the task args are strings only (Host API rule), so a template with newlines stays one string.
export type MeetingArgs = { profiles: string[] };

const defaultAgent = (b: BuiltinAgent): MeetingAgent => ({ id: b.id, name: b.label, source: b.source, folder: "", skillId: b.skillId, template: "" });
export const DEFAULT_AGENTS: MeetingAgents = Object.freeze({ agents: BUILTIN_AGENTS.map(defaultAgent) }) as MeetingAgents;

const PREFIX = "llmide.meeting.agents.v1:";
const MODERATOR_KEY = "llmide.meeting.moderator.v1";
/** A roster write announces this in this window, so another roster surface (AI Office, Agent meeting) can refresh. */
export const AGENTS_CHANGED_EVENT = "llmide:meeting-agents";
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,29}$/u;
const SKILL_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,299}$/;
const MAX_TEMPLATE = 3000;
const RESERVED = new Set(["moderator", "note taker", "you"]);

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

const newId = (): string => `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export interface AgentInput { name: string; source: AgentSource; folder: string; skillId: string; template: string }
export type AgentResult = { ok: true; agents: MeetingAgents; agent: MeetingAgent } | { ok: false; error: string };

/** Validate and normalize one agent. `editingId` excludes itself from the unique-name check. */
export function normalizeAgent(input: AgentInput, agents: MeetingAgents, editingId?: string): { ok: true; agent: MeetingAgent } | { ok: false; error: string } {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!NAME_RE.test(name)) return { ok: false, error: "Give the agent a name of letters, digits, spaces, - or _ (at most 30)." };
  if (RESERVED.has(name.toLowerCase())) return { ok: false, error: `"${name}" is reserved for the meeting.` };
  if (agents.agents.some((a) => a.id !== editingId && a.name.toLowerCase() === name.toLowerCase())) return { ok: false, error: `Another agent is already called "${name}".` };
  const source = (["docs", "code", "graph", "selfHeal", "folder"] as const).includes(input.source) ? input.source : null;
  if (!source) return { ok: false, error: "Choose a source for the agent." };
  const folder = source === "folder" ? normalizeFolder(input.folder) : "";
  if (folder === null) return { ok: false, error: "The folder must be inside the project: relative, no .., no absolute path." };
  const skillId = (typeof input.skillId === "string" && input.skillId.trim()) || defaultSkillFor(source);
  if (!SKILL_RE.test(skillId)) return { ok: false, error: "The skill id is not valid." };
  const template = typeof input.template === "string" ? input.template.slice(0, MAX_TEMPLATE) : "";
  if (template.includes("\u0000")) return { ok: false, error: "The template contains a NUL character." };
  return { ok: true, agent: { id: editingId ?? newId(), name, source, folder: folder ?? "", skillId, template } };
}

export function addAgent(agents: MeetingAgents, input: AgentInput): AgentResult {
  if (agents.agents.length >= MAX_AGENTS) return { ok: false, error: `A meeting can have at most ${MAX_AGENTS} agents.` };
  const r = normalizeAgent(input, agents);
  if (!r.ok) return r;
  return { ok: true, agents: { agents: [...agents.agents, r.agent] }, agent: r.agent };
}

/** Change one agent. The id is stable, so the meeting order and the saved names survive. */
export function editAgent(agents: MeetingAgents, id: string, input: AgentInput): AgentResult {
  const current = agents.agents.find((a) => a.id === id);
  if (!current) return { ok: false, error: "That agent is no longer in the meeting." };
  const r = normalizeAgent(input, agents, id);
  if (!r.ok) return r;
  return { ok: true, agents: { agents: agents.agents.map((a) => (a.id === id ? r.agent : a)) }, agent: r.agent };
}

/** Without the agent `id`. The same list comes back when it is unknown or it is the last agent. */
export function removeAgent(agents: MeetingAgents, id: string): MeetingAgents {
  if (agents.agents.length <= 1 || !agents.agents.some((a) => a.id === id)) return agents;
  return { agents: agents.agents.filter((a) => a.id !== id) };
}

export interface Attendee { key: string; label: string; detail: string; builtin: boolean; agent: MeetingAgent }

/** The agents that attend, in meeting order. */
export function attendees(a: MeetingAgents): Attendee[] {
  return a.agents.map((agent) => ({
    key: agent.id,
    label: agent.name,
    detail: `${agent.source === "folder" ? (agent.folder === "." ? "the whole project" : agent.folder) : SOURCE_LABELS[agent.source]} · ${agent.skillId.replace(/^skills\//, "")}`,
    builtin: BUILTIN_AGENTS.some((b) => b.id === agent.id),
    agent,
  }));
}

/** Built-in agents the user removed; offered by the add-back row in the agent list. */
export function removedBuiltins(a: MeetingAgents): BuiltinAgent[] {
  return BUILTIN_AGENTS.filter((b) => !a.agents.some((x) => x.id === b.id));
}

export function restoreBuiltin(a: MeetingAgents, id: string): MeetingAgents {
  const b = BUILTIN_AGENTS.find((x) => x.id === id);
  if (!b || a.agents.some((x) => x.id === id || x.name.toLowerCase() === b.label.toLowerCase()) || a.agents.length >= MAX_AGENTS) return a;
  return { agents: [...a.agents, defaultAgent(b)] };
}

/** The task args: one JSON string per agent, because the task route accepts strings only. */
export function meetingArgs(a: MeetingAgents): MeetingArgs {
  return {
    profiles: a.agents.map((x) => JSON.stringify({ name: x.name, source: x.source, folder: x.folder, skillId: x.skillId, template: x.template })),
  };
}

function validAgent(raw: unknown): raw is MeetingAgent {
  if (!isRecord(raw)) return false;
  return typeof raw.id === "string" && typeof raw.name === "string" && typeof raw.source === "string"
    && typeof raw.folder === "string" && typeof raw.skillId === "string" && typeof raw.template === "string";
}

/** Read the per-project list, migrating the old `{ off, custom }` shape. A damaged record falls back to the default. */
export function readAgents(projectRoot: string, storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): MeetingAgents {
  let raw: unknown;
  try { raw = JSON.parse(storage?.getItem(PREFIX + projectRoot) ?? "null"); } catch { return DEFAULT_AGENTS; }
  if (!isRecord(raw)) return DEFAULT_AGENTS;
  if (Array.isArray(raw.agents)) {
    const out: MeetingAgent[] = [];
    for (const a of raw.agents) {
      if (!validAgent(a)) continue;
      const r = normalizeAgent({ name: a.name, source: a.source as AgentSource, folder: a.folder, skillId: a.skillId, template: a.template }, { agents: out }, a.id);
      if (r.ok) out.push(r.agent);
    }
    return out.length > 0 ? { agents: out } : DEFAULT_AGENTS;
  }
  // Legacy v1: { off: builtin ids, custom: [{ name, folder }] }.
  const off = Array.isArray(raw.off) ? raw.off.filter((x): x is string => typeof x === "string") : [];
  const out = DEFAULT_AGENTS.agents.filter((a) => !off.includes(a.id)).map((a) => ({ ...a }));
  for (const c of Array.isArray(raw.custom) ? raw.custom : []) {
    if (!isRecord(c) || typeof c.name !== "string" || typeof c.folder !== "string") continue;
    const r = normalizeAgent({ name: c.name, source: "folder", folder: c.folder, skillId: defaultSkillFor("folder"), template: "" }, { agents: out });
    if (r.ok && out.length < MAX_AGENTS) out.push(r.agent);
  }
  return out.length > 0 ? { agents: out } : DEFAULT_AGENTS;
}

type AgentEventTarget = EventTarget & {
  dispatchEvent(event: Event): boolean;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: EventListenerOptions): void;
};

/** The current roster of a project whenever another surface in this window writes it. Returns the unsubscribe. */
export function subscribeAgents(
  projectRoot: string,
  onChange: (agents: MeetingAgents) => void,
  opts: { target?: AgentEventTarget; storage?: Pick<Storage, "getItem"> } = {},
): () => void {
  const target = opts.target ?? (globalThis.window as AgentEventTarget | undefined);
  if (!target) return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ projectRoot?: string }>).detail;
    if (detail?.projectRoot === projectRoot) onChange(readAgents(projectRoot, opts.storage));
  };
  target.addEventListener(AGENTS_CHANGED_EVENT, handler);
  return () => target.removeEventListener(AGENTS_CHANGED_EVENT, handler);
}

export function writeAgents(
  projectRoot: string,
  agents: MeetingAgents,
  storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage,
  target: AgentEventTarget | undefined = globalThis.window as AgentEventTarget | undefined,
): void {
  let wrote = false;
  try {
    storage?.setItem(PREFIX + projectRoot, JSON.stringify({ version: 2, agents: agents.agents }));
    wrote = Boolean(storage);
  } catch { /* this session only */ }
  if (wrote) target?.dispatchEvent(new CustomEvent(AGENTS_CHANGED_EVENT, { detail: { projectRoot } }));
}
