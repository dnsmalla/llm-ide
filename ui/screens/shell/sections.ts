// Section registry and navigation state. No React and no DOM needed, so it is tested with node. One side effect:
// canonicalSection remembers the page an old section id meant (localStorage + an event); repeating it is harmless.

export type SectionId = "welcome" | "chat" | "explorer" | "library" | "live" | "settings" | "graph" | "issues" | "gantt" | "loop" | "controller" | "docgen" | "visual" | "work" | "autotasks" | "task" | "conflicts";

export interface SectionDef {
  id: SectionId;
  label: string;
  /** Disabled sections are placeholders for later phases: listed, not selectable. */
  enabled: boolean;
  /** Short reason shown as tooltip on a disabled item. */
  note?: string;
  /** `Ctrl/Cmd+<n>`; unset for items without a shortcut. */
  shortcut?: number;
}

/**
 * Section registry. The top toolbar (`toolbar-model.ts`) lists the ids of `TOOLBAR_IDS` in the Mac's
 * `ShellSection.toolbarOrder` (a drift test parses the Swift source); Home (the Welcome page) is the toolbar's Home
 * button, Settings lives in the account menu and Chat in the status bar and the Explorer dock, like the Mac. Review
 * Conflicts has no desktop screen yet (listed, "Soon").
 */
export const SECTIONS: readonly SectionDef[] = [
  { id: "welcome", label: "Home", enabled: true },
  { id: "explorer", label: "Explorer", enabled: true, shortcut: 2 },
  { id: "graph", label: "Graph", enabled: true },
  { id: "task", label: "Task", enabled: true },
  { id: "conflicts", label: "Factory", enabled: true },
  { id: "work", label: "Work", enabled: true },
  { id: "loop", label: "Loop", enabled: true },

  { id: "docgen", label: "Doc Gen", enabled: true },
  { id: "library", label: "Library", enabled: true, shortcut: 3 },
  { id: "live", label: "Duet", enabled: true },
  { id: "chat", label: "Chat", enabled: true, shortcut: 1 },
  { id: "settings", label: "Settings", enabled: true, shortcut: 4 },
];

const BY_ID = new Map<string, SectionDef>(SECTIONS.map((s) => [s.id, s]));


export function isSelectable(id: string): id is SectionId {
  return BY_ID.get(id)?.enabled === true;
}

/** Sections reachable by keyboard navigation, in nav order. */
export function selectableSections(mode: NavMode = "local"): readonly SectionDef[] {
  return visibleSectionsFor(mode).filter((s) => s.enabled);
}

/** What opens when nothing else is known: the Welcome page (it explains the next step). */
export const DEFAULT_SECTION: SectionId = "welcome";

export interface NavState {
  active: SectionId;
  /** Sections that were opened at least once: they stay mounted (hidden) to keep their state. */
  visited: readonly SectionId[];
  /** Connection mode; a section the hub cannot serve is not selectable in "remote". Absent = local. */
  mode?: NavMode;
}

export type NavMode = "local" | "remote" | "ssh";

/** `mount` keeps a section alive in the background (visited) without switching to it. */
export type NavAction = { type: "select"; id: string } | { type: "step"; delta: 1 | -1 } | { type: "mode"; mode: NavMode } | { type: "mount"; id: string };

/** Old deep links and stored state used a separate Visual section; it is now the second Doc Gen page. */
export function canonicalSection(id: string): string {
  if (id === "autotasks" || id === "controller") {
    rememberPage("llmide.task.page", id === "controller" ? "controller" : "autotasks", "llmide:task-page");
    return "task";
  }
  if (id === "visual") {
    rememberPage("llmide.docgen.page", "visual", "llmide:docgen-page");
    return "docgen";
  }
  if (id === "issues" || id === "gantt") {
    rememberPage("llmide.work.page", id === "gantt" ? "gantt" : "issues", "llmide:work-page");
    return "work";
  }
  return id;
}

/** Old page links (a deep link, Help, a stored id) carry the page they meant, even when the section is already open. */
function rememberPage(storageKey: string, page: string, eventName: string): void {
  try { globalThis.localStorage?.setItem(storageKey, page); } catch { /* session */ }
  try { globalThis.dispatchEvent?.(new CustomEvent(eventName, { detail: page })); } catch { /* no DOM */ }
}

export function initialNav(active: string | null | undefined): NavState {
  const requested = active ? canonicalSection(active) : null;
  const id: SectionId = requested && isSelectable(requested) ? requested : DEFAULT_SECTION;
  return { active: id, visited: [id] };
}

export function navReducer(state: NavState, action: NavAction): NavState {
  let id: SectionId | null = null;
  const mode = state.mode ?? "local";
  if (action.type === "mode") {
    if (action.mode === mode) return state;
    // A restored local-only section (stored choice, deep link) would render nothing once the hub connects.
    const next = { ...state, mode: action.mode };
    return isSelectableFor(state.active, action.mode) ? next : { ...next, active: DEFAULT_SECTION, visited: state.visited.includes(DEFAULT_SECTION) ? state.visited : [...state.visited, DEFAULT_SECTION] };
  } else if (action.type === "mount") {
    if (!isSelectableFor(action.id, mode) || state.visited.includes(action.id as SectionId)) return state;
    return { ...state, visited: [...state.visited, action.id as SectionId] };
  } else if (action.type === "select") {
    const requested = canonicalSection(action.id);
    if (isSelectableFor(requested, mode)) id = requested;
  } else {
    const list = selectableSections(mode);
    const i = list.findIndex((s) => s.id === state.active);
    const n = list.length;
    id = list[(i + action.delta + n) % n]?.id ?? null;
  }
  if (id === null || id === state.active) return state;
  return { active: id, visited: state.visited.includes(id) ? state.visited : [...state.visited, id] };
}

/** Props every section screen receives from the shell. */
/** Sections that work against a hub (all data over HTTP; no local filesystem or host process). */
export const REMOTE_SECTIONS: readonly SectionId[] = ["welcome", "work", "library", "chat", "settings"];
/**
 * Sections the ssh server mode lists: the hub screens plus the Explorer, Loop, Factory, Auto Tasks, Graph and Doc Gen
 * (including its Visual page). The project lives on the server, so the Explorer's files, git, search, watch and terminal commands run there
 * (host.ts admits them in ssh mode only), and Loop runs its stages there too. Factory is the Loop board for the work
 * items, so it runs on the same server backend. Auto Tasks runs its agent tasks through the server core and its revert
 * guard on the server folder. Graph is generated there by the helper. Doc Gen and its Visual page generate with the server's core
 * and save into a server folder. Duet is listed for its Agent meeting and Hub Agent tabs (both run on the server core);
 * its Meeting capture needs this Mac and stays out. The other local-only screens stay out. Its own list, so the two
 * can diverge later.
 */
export const SSH_SECTIONS: readonly SectionId[] = [...REMOTE_SECTIONS, "explorer", "task", "work", "loop", "conflicts", "graph", "docgen", "live"];
export const LOCAL_ONLY_NOTICE = "This screen reads files or runs processes on the local computer. It is unavailable when the app is connected to a hub.";
const LOCAL_ONLY_NOTICE_SSH = "This screen reads files or runs processes on the local computer. It is unavailable when the app is connected to an SSH server.";
/** The notice for a section the current mode cannot serve: hub mode keeps its text, ssh mode names the server instead. */
export function localOnlyNotice(mode: NavMode): string {
  return mode === "ssh" ? LOCAL_ONLY_NOTICE_SSH : LOCAL_ONLY_NOTICE;
}

export function visibleSectionsFor(mode: NavMode): readonly SectionDef[] {
  if (mode === "remote") return SECTIONS.filter((s) => REMOTE_SECTIONS.includes(s.id));
  if (mode === "ssh") return SECTIONS.filter((s) => SSH_SECTIONS.includes(s.id));
  return SECTIONS;
}
export function isSelectableFor(id: string, mode: NavMode): id is SectionId {
  return visibleSectionsFor(mode).some((s) => s.id === id) && BY_ID.get(id)?.enabled === true;
}

export interface SectionProps {
  /** False while another section is shown: pause polling, timers and focus grabbing. */
  active: boolean;
  /** Root of the open project, or null. The host owns the path; never edit it. */
  projectRoot: string | null;
  /** The server mode the shell runs in. Absent means local. A screen hides actions that only make sense on this computer. */
  mode?: NavMode;
  /** The SSH server folder picker. Absent until it ships: a screen then offers no "open server folder" action. */
  onOpenServerFolder?: () => void;
}

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** `Ctrl/Cmd+1..4` -> section id; `Ctrl/Cmd+[` / `]` handled by `stepForKey`. */
export function sectionForShortcut(e: KeyLike, mode: NavMode = "local"): SectionId | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return null;
  if (!/^[1-9]$/.test(e.key)) return null;
  const n = Number(e.key);
  return selectableSections(mode).find((s) => s.shortcut === n)?.id ?? null;
}
