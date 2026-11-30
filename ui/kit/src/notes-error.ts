// The one decoder for the notes host commands' error strings (desktop/src-tauri/src/notes_fs.rs). Library and
// Settings → Paths both show their reason from here, so the wording and the path redaction never drift apart.
// Errors are strings `<code>: <detail>`. A code listed in CODES maps to fixed wording; a text with no known code
// keeps its message (without the code word, paths redacted, capped at DETAIL_MAX).

import { SERVER_OUTDATED_TEXT } from "./server-outdated.ts";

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
