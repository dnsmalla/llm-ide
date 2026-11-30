// Typed client for the notes host commands (desktop/src-tauri/src/notes_fs.rs). The webview never
// supplies an absolute path: the notes folder is chosen through the host's native dialog, and every
// other call takes a path RELATIVE to it that came from `list`. Read-only: no write command exists.
//
// Errors from the host are strings `<code>: <detail>`. A code listed in CODES maps to the UI's own wording.
// A text with no known code keeps its message (without the code word, paths redacted, capped at DETAIL_MAX);
// `io` and the other known codes always show their generic wording.

import type { NoteEntry } from "./notes-model.ts";
import { isRecord } from "../../kit/src/decode.ts";
import { SERVER_OUTDATED_TEXT } from "../../kit/src/server-outdated.ts";

export interface NotesRoot {
  name: string;
  root: string;
  /** The root is the open project's `llm-doc`, so listed paths have no `llm-doc/` prefix. */
  project?: boolean;
}

export interface ListPage {
  entries: NoteEntry[];
  nextCursor: string | null;
  visited: number;
}

export interface ReadChunk {
  rel: string;
  size: number;
  mtimeMs: number;
  offset: number;
  text: string;
  nextOffset: number | null;
}

export interface NoteHeadResult {
  rel: string;
  size: number;
  mtimeMs: number;
  head: string | null;
  error: NotesErrorCode | null;
}

export type NotesErrorCode = "no_root" | "no_llm_doc" | "invalid_root" | "outside_root" | "not_found" | "not_downloaded" | "too_large" | "invalid_path" | "io" | "budget" | "unavailable" | "server_outdated";

const CODES: readonly NotesErrorCode[] = ["no_root", "no_llm_doc", "invalid_root", "outside_root", "not_found", "not_downloaded", "too_large", "invalid_path", "io", "budget", "server_outdated"];

/** The longest host message shown as-is; a longer one is cut so a raw dump cannot fill the card. */
const DETAIL_MAX = 200;

/** An absolute path (POSIX, `~/`, or Windows drive) starting a word; the path is replaced, not shown. */
const PATH_PATTERN = /(^|[\s("'[])(?:\/|~\/|[A-Za-z]:[\\/])[^\s"'<>()[\]]*/g;

/** Redacts file-system paths from a host message: a path names the user's machine, not the note. */
export function redactPaths(text: string): string {
  return text.replace(PATH_PATTERN, (_whole, lead: string) => `${lead}…`);
}

export class NotesError extends Error {
  readonly code: NotesErrorCode;
  /** The host's own readable message for a code without wording of its own; empty otherwise. */
  readonly detail: string;
  constructor(code: NotesErrorCode, message?: string, detail = "") {
    super(message ?? code);
    this.name = "NotesError";
    this.code = code;
    this.detail = detail;
  }
}

/** `no_root: ...` -> NotesError("no_root"); a non-Tauri environment -> "unavailable". A text with no known code keeps its
 *  message as `detail`: the code word is dropped and paths are redacted, so the card never shows a raw `code: path` line. */
export function toNotesError(e: unknown): NotesError {
  if (e instanceof NotesError) return e;
  const s = typeof e === "string" ? e : e instanceof Error ? e.message : "";
  const m = /^([a-z_]+): ?/.exec(s);
  if (m && (CODES as readonly string[]).includes(m[1]!)) return new NotesError(m[1] as NotesErrorCode);
  if (/not available outside the desktop app/.test(s)) return new NotesError("unavailable");
  return new NotesError("io", undefined, redactPaths((m ? s.slice(m[0].length) : s).trim()));
}

/** Wording for a code. `detail` is used only by a code without wording of its own (the generic line otherwise). */
export function notesErrorText(code: NotesErrorCode, detail = ""): string {
  switch (code) {
    case "no_root":
      return "No notes folder is chosen yet.";
    case "no_llm_doc":
      return "The open server project has no llm-doc folder. Create an llm-doc folder in it; the Library reads its notes there.";
    case "invalid_root":
      return "That folder cannot be used as the notes folder (too broad, or not a folder).";
    case "outside_root":
      return "That file is outside the notes folder.";
    case "not_found":
      return "The file no longer exists. Refresh the list.";
    case "not_downloaded":
      return "This note is in iCloud and is not downloaded to this computer. Open it in Finder to download it, then refresh.";
    case "too_large":
      return "This file is too large to open here.";
    case "invalid_path":
      return "That is not a valid note path.";
    case "unavailable":
      return "Notes can only be read inside the desktop app.";
    case "budget":
      return "Too much to read at once. Try again.";
    case "server_outdated":
      return SERVER_OUTDATED_TEXT;
    default:
      if (detail !== "") return detail.length > DETAIL_MAX ? `${detail.slice(0, DETAIL_MAX)}…` : detail;
      return "The file could not be read.";
  }
}

/** What the host exposes to the screen (and what tests fake). */
export interface NotesHost {
  rootGet(): Promise<NotesRoot | null>;
  rootChoose(): Promise<NotesRoot | null>;
  rootClear(): Promise<void>;
  /** ssh mode: stores a folder the server picker chose; the host checks it and answers the root it stored. */
  rootSetServer(path: string): Promise<NotesRoot>;
  list(cursor: string | null, limit: number): Promise<ListPage>;
  read(rel: string, offset: number, maxBytes: number): Promise<ReadChunk>;
  heads(rels: string[], maxBytes: number): Promise<NoteHeadResult[]>;
}

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function decodeRoot(v: unknown): NotesRoot | null {
  return isRecord(v) && typeof v.root === "string" ? { name: str(v.name) || "notes", root: v.root, project: v.project === true } : null;
}

function decodeEntry(v: unknown): NoteEntry | null {
  if (!isRecord(v) || typeof v.rel !== "string" || v.rel === "") return null;
  return { rel: v.rel, size: num(v.size), mtimeMs: num(v.mtime_ms), placeholder: v.placeholder === true };
}

export function decodeListPage(v: unknown): ListPage {
  const r = isRecord(v) ? v : {};
  const entries: NoteEntry[] = [];
  for (const e of Array.isArray(r.entries) ? r.entries : []) {
    const d = decodeEntry(e);
    if (d) entries.push(d);
  }
  return { entries, nextCursor: typeof r.next_cursor === "string" && r.next_cursor !== "" ? r.next_cursor : null, visited: num(r.visited) };
}

export function decodeReadChunk(v: unknown): ReadChunk {
  const r = isRecord(v) ? v : {};
  return { rel: str(r.rel), size: num(r.size), mtimeMs: num(r.mtime_ms), offset: num(r.offset), text: str(r.text), nextOffset: typeof r.next_offset === "number" ? r.next_offset : null };
}

export function decodeHeads(v: unknown): NoteHeadResult[] {
  const out: NoteHeadResult[] = [];
  for (const h of Array.isArray(v) ? v : []) {
    if (!isRecord(h) || typeof h.rel !== "string") continue;
    out.push({
      rel: h.rel,
      size: num(h.size),
      mtimeMs: num(h.mtime_ms),
      head: typeof h.head === "string" ? h.head : null,
      error: typeof h.error === "string" ? toNotesError(h.error).code : null,
    });
  }
  return out;
}

export function createNotesHost(invoke: Invoke): NotesHost {
  const call = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    try {
      return await invoke<T>(command, args);
    } catch (e) {
      throw toNotesError(e);
    }
  };
  return {
    rootGet: async () => decodeRoot(await call<unknown>("notes_root_get")),
    rootChoose: async () => decodeRoot(await call<unknown>("notes_root_choose")),
    rootClear: async () => {
      await call<unknown>("notes_root_clear");
    },
    rootSetServer: async (path) => {
      const root = decodeRoot(await call<unknown>("notes_root_set_server", { path }));
      if (root === null) throw new NotesError("io");
      return root;
    },
    list: async (cursor, limit) => decodeListPage(await call<unknown>("notes_list", { cursor, limit })),
    read: async (rel, offset, maxBytes) => decodeReadChunk(await call<unknown>("notes_read", { rel, offset, maxBytes })),
    heads: async (rels, maxBytes) => decodeHeads(await call<unknown>("notes_heads", { rels, maxBytes })),
  };
}
