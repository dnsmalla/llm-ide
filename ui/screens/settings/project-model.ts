// Pure parts of the project "Paths" and "Memory" groups (read-only host listings of the active project).
import type { ProjectFolder, ProjectMemory, ProjectMemoryFile, ProjectPaths } from "./host.ts";
import { hostErrorCode, hostErrorMessage } from "../../kit/src/host-error.ts";
import { isRecord } from "../../kit/src/decode.ts";
import { SERVER_OUTDATED_TEXT } from "../../kit/src/server-outdated.ts";
import { notesErrorText, toNotesError } from "../../kit/src/notes-error.ts";

const clean = (v: unknown, max: number): string => {
  if (typeof v !== "string") return "";
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};


/** A project-relative path we will show and hand to `reveal_in_os`: no absolute paths, no `..`, no NUL. */
export function safeRelativePath(v: unknown): string | null {
  if (typeof v !== "string" || v.length === 0 || v.length > 4096) return null;
  if (v.startsWith("/") || /^[A-Za-z]:[\\/]/.test(v)) return null;
  if (v.split(/[\\/]+/).some((seg) => seg === "..")) return null;
  if (/[\u0000-\u001f\u007f]/.test(v)) return null;
  return v;
}

export function decodePaths(v: unknown): ProjectPaths | null {
  if (!isRecord(v) || typeof v.root !== "string" || typeof v.id !== "string" || !Array.isArray(v.folders)) return null;
  const folders: ProjectFolder[] = [];
  for (const row of v.folders) {
    if (!isRecord(row)) continue;
    const name = safeRelativePath(row.name);
    if (!name || typeof row.exists !== "boolean") continue;
    folders.push({ name, exists: row.exists });
    if (folders.length >= 50) break;
  }
  // NOTE: only an explicit `false` marks a plain folder, because an older host omits the field.
  return { root: clean(v.root, 4096), id: clean(v.id, 200), folders, isProject: v.isProject !== false };
}

/**
 * The project's code/ folder: the clone destination for Repositories, or null when the folder list has none. One rule
 * for local and ssh mode, because a clone creates `code/` in any open folder, so the destination is always offered.
 */
export function codeDirOf(data: ProjectPaths): string | null {
  return data.folders.some((f) => f.name === "code") ? `${data.root.replace(/\/+$/, "")}/code` : null;
}

export function decodeMemory(v: unknown): ProjectMemory | null {
  if (!isRecord(v) || typeof v.root !== "string") return null;
  let graph: ProjectMemory["graph"] = null;
  if (isRecord(v.graph)) {
    const path = safeRelativePath(v.graph.path);
    const size = v.graph.sizeBytes;
    if (path && typeof size === "number" && Number.isFinite(size) && size >= 0) graph = { path, sizeBytes: size };
  }
  const files: ProjectMemoryFile[] = [];
  if (Array.isArray(v.files)) {
    for (const row of v.files) {
      if (!isRecord(row)) continue;
      const name = clean(row.name, 200);
      const path = safeRelativePath(row.path);
      const size = row.sizeBytes;
      if (!name || !path || typeof size !== "number" || !Number.isFinite(size) || size < 0) continue;
      files.push({ name, path, sizeBytes: size });
      if (files.length >= 200) break;
    }
  }
  return { root: clean(v.root, 4096), graph, files };
}

/** A loopback backend URL -> its port, or a sentence explaining what is wrong. */
export function parseBackendUrl(raw: string): { port: number } | { error: string } {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return { error: "Use an http(s) loopback URL." };
    if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") return { error: "Only localhost / 127.0.0.1 is allowed." };
    if (!u.port) return { error: "Include the port, for example http://127.0.0.1:3457." };
    const port = Number(u.port);
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? { port } : { error: "The port must be 1024-65535." };
  } catch {
    return { error: "That is not a valid server URL." };
  }
}

/** The cloud-sync provider a notes folder lives in, when it is one of the Mac's four known providers. */
export function syncProviderFor(path: string): string | null {
  if (path.includes("/Library/Mobile Documents/com~apple~CloudDocs/")) return "Synced via iCloud Drive";
  if (path.includes("/Dropbox/") || path.includes("/Library/CloudStorage/Dropbox")) return "Synced via Dropbox";
  if (path.includes("/Library/CloudStorage/GoogleDrive-")) return "Synced via Google Drive";
  if (path.includes("/Library/CloudStorage/OneDrive-")) return "Synced via OneDrive";
  return null;
}

/** The file manager's name on this computer, for "Show in ..." buttons. */
export function fileManagerLabel(platform: string = typeof navigator === "undefined" ? "" : navigator.platform || ""): string {
  if (/mac|darwin/i.test(platform)) return "Show in Finder";
  if (/win/i.test(platform)) return "Show in File Explorer";
  return "Show in file manager";
}

/** The Mac Paths panel's one-line explanation per canonical folder. */
export function folderNote(name: string): string | null {
  switch (name) {
    case "code": return "Code files";
    case "data": return "Documents, data, images";
    case "llm-doc": return "The Library: notes, plans and generated docs";
    case "llm-doc/source": return "Raw inputs: meetings, email, documents";
    case "llm-doc/source/meetings": return "Recorded meeting transcripts";
    case "llm-doc/source/emails": return "Ingested email";
    case "llm-doc/source/documents": return "Ingested documents";
    case "llm-doc/plans": return "KB plans as Markdown (auto-generated)";
    case "llm-doc/generated": return "Generated documents";
    case "templates": return "Templates for generated documents";
    case "commands": return "Commands for generated documents";
    case "system": return "Managed by the app: settings, graph and search index";
    default: return null;
  }
}

export const PATHS_TEXT = {
  hint: "The folders the project uses on disk. The layout is read-only: it is fixed by the project. Changing it from Settings is not supported. Missing folders can be re-created here.",
  missing: "Missing",
  present: "Present",
  noProject: "Open a project to see its folders.",
  // NOTE: only a server helper from before the 2026-11-27 change still answers the host code `not_a_project`.
  serverOutdated: SERVER_OUTDATED_TEXT,
  // NOTE: names the button in PathsSection; keep the two labels in step.
  rebuildHint: "Press Rebuild missing folders to create it.",
} as const;

export const MEMORY_TEXT = {
  hint: "This project's code graph and agent memory files. Read-only.",
  graph: "Code graph",
  generated: "Generated",
  notGenerated: "Not generated",
  files: "Memory files",
  empty: "No memory files yet. They appear after graph generation or an agent run.",
  noProject: "Open a project to see its memory files.",
} as const;

export function projectError(e: unknown): string {
  if (hostErrorCode(e) === "not_a_project") return PATHS_TEXT.serverOutdated;
  const text = hostErrorMessage(e);
  if (/no project is open/i.test(text) || hostErrorCode(e) === "no_project") return PATHS_TEXT.noProject;
  return text ? text.slice(0, 200) : "The project folders could not be read.";
}

/** Says why Paths cannot read the notes folder: the Library's reason, plus where to fix a missing llm-doc folder. */
export function notesFolderFailure(e: unknown, isProject: boolean): string {
  const failure = toNotesError(e);
  const reason = notesErrorText(failure.code, failure.detail);
  const fixable = failure.code === "no_llm_doc" || (failure.code === "no_root" && isProject);
  return fixable ? `${reason} ${PATHS_TEXT.rebuildHint}` : reason;
}

const CLONE_MAX = 200;

// NOTE: git says these when a private repo is refused (wrong or missing token). GitHub answers "Repository not found"
// for a private repo the token cannot see, so it is treated as an access failure too.
// NOTE: an SSH refusal (`Permission denied (publickey)`, `Host key verification failed`) is an auth failure too: a
// global git rule can send an https clone to SSH, and the app then has no key to offer. The clone keeps https, so the
// token sentence is the one that helps.
const CLONE_AUTH_FAILURE = /Access denied|Authentication failed|could not read Username|HTTP Basic|(?:error|HTTP|returned error):? 40[13]\b|Repository not found|Permission denied \(publickey\)|Host key verification failed/i;

// NOTE: the generic sentence is only for an unknown provider; each host names the scope its own tokens need.
const CLONE_AUTH_TEXT =
  "The repository refused access. If it is private, paste a personal access token with read access (GitHub: repo scope; GitLab: read_repository) and press Clone again.";

const CLONE_AUTH_TEXT_BY_PROVIDER: Record<string, string> = {
  github:
    "GitHub refused access. If the repository is private, the token needs the repo scope (or, for a fine-grained token, Contents: Read). Paste or save a token and press Clone again.",
  gitlab:
    "GitLab refused access. If the project is private, the token needs read_repository (or api), and your account must have access to the project. Paste or save a token and press Clone again.",
};

// NOTE: over SSH the core reads the token from the server's vault, not from this computer, so the user must save it there.
const CLONE_AUTH_SSH_SUFFIX = " Over SSH the token must be saved on this server.";

/** The refusal sentence for a provider, with the SSH hint when the clone runs on a server. */
function cloneAuthText(provider: string | undefined, ssh: boolean): string {
  const text = provider !== undefined ? CLONE_AUTH_TEXT_BY_PROVIDER[provider] : undefined;
  if (text === undefined) return CLONE_AUTH_TEXT;
  return ssh ? `${text}${CLONE_AUTH_SSH_SUFFIX}` : text;
}

/** Cut text to at most `max` characters, ending at the last whole word, with "…" when it was cut. */
function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  // NOTE: when the character after the cut is a space, the head already ends on a whole word.
  if (/\s/.test(text.charAt(max))) return `${head.trimEnd()}…`;
  const lastSpace = head.search(/\s\S*$/);
  // A single word longer than the limit has no boundary to cut at, so it is hard-cut.
  return `${(lastSpace > 0 ? head.slice(0, lastSpace) : head).trimEnd()}…`;
}

/**
 * A clone failure's sentence: the no-project text, a friendly auth refusal naming the provider's token scope, the
 * host's message, or a generic one. Without a known provider the auth refusal keeps the generic sentence.
 */
export function cloneError(e: unknown, provider?: string, ssh = false): string {
  if (hostErrorCode(e) === "no_project") return PATHS_TEXT.noProject;
  if (hostErrorCode(e) === "not_a_project") return PATHS_TEXT.serverOutdated;
  const text = hostErrorMessage(e);
  if (!text) return "The clone failed.";
  // Checked on the full text, before cutting, so a marker past the limit still counts.
  if (CLONE_AUTH_FAILURE.test(text)) return cloneAuthText(provider, ssh);
  return cutAtWord(text, CLONE_MAX);
}
