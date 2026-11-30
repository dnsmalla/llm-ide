import type { ReactNode } from "react";
import { StatusBanner } from "@llmide/ui-kit";
import { notesErrorText, type NotesErrorCode } from "./host.ts";

// ssh: the notes are the open server project's llm-doc, so the card says to open one instead of naming this computer.
export function NoFolder({ onChoose, error, errorDetail = "", hostAvailable, canWrite = false, ssh = false }: { onChoose: (() => void) | null | undefined; error: NotesErrorCode | null; errorDetail?: string; hostAvailable: boolean; canWrite?: boolean; ssh?: boolean }): ReactNode {
  return (
    <div className="lib-nofolder" role="region" aria-label="Choose a notes folder">
      <h2>{ssh ? "Open a project on the server, or choose a notes folder on the server." : "Choose your notes folder"}</h2>
      {ssh ? (
        <p className="lib-muted">The Library reads the notes in the llm-doc folder of the open server project. {canWrite ? "It changes a note only when you edit, rename, tag or delete it (deleted notes go to the Trash)." : "It never changes them."}</p>
      ) : (
      <p className="lib-muted">
        The Library reads meeting notes and source notes as files from one folder on this computer. {canWrite ? "It changes a note only when you edit, rename, tag or delete it (deleted notes go to the Trash)." : "It never changes them."} Pick the folder the LLM-IDE
        Mac app writes to, or any folder of Markdown notes.
      </p>
      )}
      {error && <StatusBanner severity={error === "invalid_root" ? "error" : "warning"} message={notesErrorText(error, errorDetail)} />}
      {hostAvailable && onChoose ? (
        <button type="button" className="lib-btn lib-btn-primary" onClick={onChoose}>
          Choose folder…
        </button>
      ) : hostAvailable && ssh ? null : hostAvailable ? (
        <p className="lib-muted">The notes folder is on this computer. It cannot be chosen while the app works on an SSH server.</p>
      ) : (
        <StatusBanner severity="info" message={notesErrorText("unavailable")} />
      )}
    </div>
  );
}

export function LoadError({ code, detail = "", onRetry }: { code: NotesErrorCode; detail?: string; onRetry: () => void }): ReactNode {
  return (
    <div className="lib-nofolder" role="alert">
      <h2>Could not read the notes folder</h2>
      <StatusBanner severity="error" message={notesErrorText(code, detail)} />
      <button type="button" className="lib-btn" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}
