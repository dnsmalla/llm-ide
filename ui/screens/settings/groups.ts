// The Settings page's groups: list, order, titles and icons (taken over from the retired Swift app's one "App" page).
// Pure: no React, no DOM. The page renders these as collapsible rows; a group's body comes from the registry.
import type { IconName } from "@llmide/ui-kit";
import { browserStorage } from "../../kit/src/storage.ts";

/** Whether a group always shows, or only when the host reports Self-Heal on. */
export type GroupStatus =
  | "works" //          always shown
  | "dev-only"; //      shown only when the host reports a build that records (Self-Heal: debug by default, or a release build with LLMIDE_SELF_HEAL=1)

export interface GroupDef {
  /** Stable id: the deep-link anchor (`settings:<id>`) and the storage key. */
  id: string;
  /** The Mac's title, verbatim (the kit upper-cases it for display). */
  title: string;
  /** The Mac's SF Symbol, recorded so the icon mapping is reviewable and drift-checked. */
  sf: string;
  /** The nearest Lucide glyph in the kit. */
  icon: IconName;
  status: GroupStatus;
  /** "app" groups always show; "project" groups only while a project is open (like the Mac). */
  band: "app" | "project";
  /** Extra words the search matches: merged cards keep their old names discoverable. */
  keywords?: string;
  /** Where the settings apply, shown as a small chip on the group header. */
  scope: string;
  /** One short line under the title, so the page reads as a guide rather than a list of nouns. */
  description: string;
}

export const APP_GROUPS: readonly GroupDef[] = [
  { id: "workspace", title: "Workspace", sf: "slider.horizontal.3", icon: "sliders-horizontal", status: "works", scope: "This computer", description: "Open project, app features, toolbar and build.", band: "app", keywords: "project home page features build toolbar terminal preview tabs back end server" },
  { id: "server", title: "Server & Backend", sf: "server.rack", icon: "server", status: "works", scope: "Local backend", description: "Managed backend, logs, core health and the Agent SDK.", band: "app", keywords: "core backend server port log restart claude agent sdk engine version health" },
  { id: "updates", title: "Updates & About", sf: "arrow.down.circle", icon: "circle-arrow-down", status: "works", scope: "This computer", description: "App updates, release notes and diagnostics.", band: "app", keywords: "about version update release notes diagnostics check install restart" },
  { id: "mobile", title: "Phone and browser", sf: "iphone", icon: "smartphone", status: "works", scope: "Computer + server", description: "Phone, browser, extension pairing and offline sync.", band: "app", keywords: "phone browser chrome extension host api pairing qr code sync devices tailscale" },
  // Team Hub (ADR 0021 H2 local part): members and invites over API 123. SettingsScreen shows this row
  // to every signed-in member (the project picker is per project); the body re-checks the enforced role for the team-wide panels.
  { id: "team", title: "Team", sf: "person.3", icon: "circle-user", status: "works", scope: "Server core", description: "Members, roles, invites and project access.", band: "app", keywords: "members owner admin viewer roles invites team project access" },
  { id: "general", title: "General", sf: "globe", icon: "globe", status: "works", scope: "Computer + synced", description: "Appearance, desktop behavior, preferences, voices and account.", band: "app", keywords: "theme dark light system appearance language tray menu bar keep running account terminal developer voices speaker sound meeting preview tabs native plugins" },
  { id: "providers", title: "Providers", sf: "key.horizontal", icon: "key-round", status: "works", scope: "Server core", description: "Model providers, keys, connections and catalogs.", band: "app", keywords: "provider api key secret token model connection catalog custom base url test tools" },
  { id: "model-routing", title: "Model routing", sf: "dial.medium", icon: "gauge", status: "works", scope: "Server core", description: "Which model handles each role, plus fallbacks and limits.", band: "app", keywords: "model routing image video decision limits tiers roles fallback tools egress allow tools strong standard cheap loop plan review auto tasks" },
  { id: "agent-history", title: "Storage & history", sf: "clock.arrow.circlepath", icon: "rotate-ccw-clock", status: "works", scope: "Server core", description: "Storage usage, retention and chat archive mode.", band: "app", keywords: "history storage retention clear compact archive cache disk size logs lta chat archiving clear raw history" },
  { id: "trust", title: "Security", sf: "lock.shield", icon: "shield-check", status: "works", scope: "Computer + server", description: "Tool permissions, bypass, folder trust and extension sources.", band: "app", keywords: "security tool permissions tools always allow bypass skip confirmation trust folders extensions sources allowlist" },
  { id: "optional-components", title: "Optional components", sf: "puzzlepiece.extension", icon: "puzzle", status: "works", scope: "This computer", description: "Mermaid diagrams and token-saving components.", band: "app", keywords: "mermaid diagram rtk token saving install optional component" },
  { id: "self-heal", title: "Self-Heal", sf: "stethoscope", icon: "stethoscope", status: "dev-only", scope: "This computer", description: "Incident repair controls, shown only in a recording build.", band: "app" },
];

export const PROJECT_GROUPS: readonly GroupDef[] = [
  { id: "paths", title: "Paths", sf: "folder.badge.gearshape", icon: "folder-cog", status: "works", scope: "Open project", description: "Project folders, notes, exports and missing-folder repair.", band: "project", keywords: "paths project root folders notes export rebuild missing folders agent skills" },
  { id: "repositories", title: "Repositories", sf: "arrow.triangle.branch", icon: "git-branch", status: "works", scope: "Open project", description: "Git credentials, repositories, clone, issues and automation.", band: "project", keywords: "repositories repo git github gitlab tokens credentials clone issues auto link push pull" },
  { id: "memory", title: "Memory & graph", sf: "brain", icon: "brain", status: "works", scope: "Open project", description: "Project memory files and graph refresh settings.", band: "project", keywords: "memory facts graph brain code graph generate refresh index interval size limit" },
  { id: "self-improvement", title: "Self-improvement", sf: "arrow.triangle.2.circlepath", icon: "refresh-cw", status: "works", scope: "Open project", description: "Learned files, regression checks and the latest report.", band: "project", keywords: "self improvement lessons changes self-heal notes regression checks memory add learned files" },
];

export const ALL_GROUPS: readonly GroupDef[] = [...APP_GROUPS, ...PROJECT_GROUPS];

/** Search over the title plus the merged-card keywords. Empty query matches everything. */
export function settingsMatch(title: string, keywords: string | undefined, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return `${title} ${keywords ?? ""}`.toLowerCase().includes(q);
}

/** Settings groups that read the local filesystem or run local host processes: hidden in remote mode. */
export const REMOTE_GROUP_HIDDEN: readonly string[] = ["workspace", "paths", "repositories", "memory", "optional-components", "self-heal"];


/** Anchors the app used before the Mac layout (and short forms the shell may send) -> group id. */
const LEGACY_ANCHORS: Readonly<Record<string, string>> = {
  routing: "model-routing",
  "agent-sdk": "server",
  "model-limits": "model-routing",
  "build": "workspace",
  "tool-permissions": "trust",
  "token-saving": "optional-components",
  "code-graph": "memory",
  "extensions-trust": "trust",
  "folder-trust": "trust",
  "extension-sources": "trust",
  about: "updates",
  account: "general",
  appearance: "general",
  features: "workspace",
};

const IDS: ReadonlySet<string> = new Set(ALL_GROUPS.map((g) => g.id));

/** `settings:<id>`, `<id>` or an old anchor -> a group id; anything unknown (or hostile) -> null. */
export function resolveAnchor(anchor: string | null | undefined): string | null {
  if (typeof anchor !== "string" || anchor.length === 0 || anchor.length > 64) return null;
  const bare = anchor.startsWith("settings:") ? anchor.slice("settings:".length) : anchor;
  if (IDS.has(bare)) return bare;
  const mapped = LEGACY_ANCHORS[bare];
  return mapped !== undefined && IDS.has(mapped) ? mapped : null;
}

// ---- expanded state (webview localStorage, one key per group) -----------------------------------

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const expandedKey = (id: string): string => `settings.group.${id}.expanded`;

/** Which groups are open. Default collapsed (the page is an index, like the Mac). Storage may throw or lie: both are survivable. */
export class ExpandedGroups {
  readonly #storage: KeyValueStorage | null;
  readonly #memory = new Map<string, boolean>();

  constructor(storage: KeyValueStorage | null = browserStorage()) {
    this.#storage = storage;
  }

  isOpen(id: string): boolean {
    const m = this.#memory.get(id);
    if (m !== undefined) return m;
    let v = false;
    try {
      v = this.#storage?.getItem(expandedKey(id)) === "true";
    } catch {
      v = false;
    }
    this.#memory.set(id, v);
    return v;
  }

  set(id: string, open: boolean): void {
    this.#memory.set(id, open);
    try {
      this.#storage?.setItem(expandedKey(id), String(open));
    } catch {
      // storage unavailable: the choice lasts for this session only
    }
  }

  toggle(id: string): boolean {
    const next = !this.isOpen(id);
    this.set(id, next);
    return next;
  }
}

/** A search match is shown open without the user asking for it; a click there toggles it and records a reopen. */
export interface SearchToggles {
  readonly collapsed: ReadonlySet<string>;
  readonly reopened: ReadonlySet<string>;
}

export const NO_SEARCH_TOGGLES: SearchToggles = { collapsed: new Set(), reopened: new Set() };

/** One click on a search match: an open match collapses; reopening a collapsed one counts as the user opening it. */
export function toggleSearchMatch(t: SearchToggles, id: string): SearchToggles {
  if (!t.collapsed.has(id)) return { collapsed: new Set([...t.collapsed, id]), reopened: t.reopened };
  const collapsed = new Set(t.collapsed);
  collapsed.delete(id);
  return { collapsed, reopened: new Set([...t.reopened, id]) };
}

/**
 * Whether a group's body must be mounted. Once the user opened a group its body stays mounted (hidden when closed) so
 * unsaved input survives collapsing; a search match shown open does not count, so it unmounts when the search clears
 * and its timers (log poll, pin interval) stop with it. Records the user opening into `kept`.
 */
export function keepMounted(kept: Set<string>, id: string, open: boolean, userOpened: boolean): boolean {
  if (open && userOpened) kept.add(id);
  return open || kept.has(id);
}
