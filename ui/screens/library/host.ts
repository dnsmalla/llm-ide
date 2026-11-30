// Typed client for the notes host commands (desktop/src-tauri/src/notes_fs.rs). The webview never
// supplies an absolute path: the notes folder is chosen through the host's native dialog, and every
// other call takes a path RELATIVE to it that came from `list`. Read-only: no write command exists.
//
// Errors from the host are strings `<code>: <detail>`. A code listed in CODES maps to the UI's own wording.
// A text with no known code keeps its message (without the code word, paths redacted, capped at DETAIL_MAX);
// `io` and the other known codes always show their generic wording.

import type { NoteEntry } from "./notes-model.ts";
import { isRecord } from "../../kit/src/decode.ts";
import { NotesError, toNotesError, type NotesErrorCode } from "../../kit/src/notes-error.ts";

// The decoder lives in ui/kit so Settings → Paths shows the same reasons; re-exported here for the Library modules.
export { NotesError, notesErrorText, redactPaths, toNotesError, type NotesErrorCode } from "../../kit/src/notes-error.ts";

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
