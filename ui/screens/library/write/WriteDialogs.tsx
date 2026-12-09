// Dialogs of the write side. Every destructive one names exactly what it acts on; none offers a
// permanent delete. All are controlled: the caller owns the async work and the error text.
import { useState, type ReactNode } from "react";
import { StatusBanner } from "@llmide/ui-kit";
import { Dialog } from "./Dialog";
import { bulkMessage, confirmMatches, deletePhrase, needsTypedConfirm, previewNames, type BulkProgress } from "./bulk.ts";
import { writeErrorText } from "./write-host.ts";
import { nameProblem, nameProblemText, withExtension } from "./note-ops.ts";
import { baseName } from "../../../kit/src/paths.ts";

function Actions({ children }: { children: ReactNode }): ReactNode {
  return <div className="lib-modal-actions">{children}</div>;
}

export function RenameDialog({ rel, onRename, onClose, error, busy }: { rel: string; onRename: (newName: string) => void; onClose: () => void; error: string | null; busy: boolean }): ReactNode {
  const [name, setName] = useState(baseName(rel));
  const candidate = withExtension(name);
  const problem = nameProblem(candidate);
  const unchanged = candidate === baseName(rel);
  const ok = problem === null && !unchanged && !busy;
  return (
    <Dialog title="Rename note" onClose={onClose} busy={busy}>
      <form
        className="lib-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) onRename(candidate);
        }}
      >
        <p className="lib-muted lib-path">{rel}</p>
        <label className="lib-field">
          <span>New file name</span>
          <input data-autofocus type="text" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={problem !== null && name !== baseName(rel)} />
        </label>
        {problem && !unchanged && <StatusBanner severity="warning" message={nameProblemText(problem)} />}
        {error && <StatusBanner severity="error" message={error} />}
        <Actions>
          <button type="button" className="lib-btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="lib-btn lib-btn-primary" disabled={!ok}>
            Rename
          </button>
        </Actions>
      </form>
    </Dialog>
  );
}

export function DeleteDialog({ rels, titles, progress, onConfirm, onCancelRun, onClose }: { rels: readonly string[]; titles: ReadonlyMap<string, string>; progress: BulkProgress | null; onConfirm: () => void; onCancelRun: () => void; onClose: () => void }): ReactNode {
  const [typed, setTyped] = useState("");
  const n = rels.length;
  const typedNeeded = needsTypedConfirm(n);
  const running = progress?.phase === "running";
  const finished = progress !== null && (progress.phase === "done" || progress.phase === "cancelled");
  const ok = !typedNeeded || confirmMatches(typed, n);
  const { shown, more } = previewNames(rels);
  const heading = n === 1 ? "Move this note to the Trash?" : `Move ${n.toLocaleString()} notes to the Trash?`;
  return (
    <Dialog title={heading} onClose={onClose} role="alertdialog" busy={running}>
      <form className="lib-form" onSubmit={(e) => { e.preventDefault(); if (ok) onConfirm(); }}>
        {!progress && (
          <>
            <p>
              {n === 1 ? "This note will be moved to the Trash. You can restore it from there." : "These notes will be moved to the Trash. You can restore them from there."} Nothing is deleted permanently.
            </p>
            <ul className="lib-delete-list" aria-label="Notes to delete">
              {shown.map((r) => (
                <li key={r}>
                  <strong>{titles.get(r) ?? baseName(r)}</strong> <span className="lib-muted lib-path">{r}</span>
                </li>
              ))}
              {more > 0 && <li className="lib-muted">and {more.toLocaleString()} more</li>}
            </ul>
            {typedNeeded && (
              <label className="lib-field">
                <span>
                  Type <code>{deletePhrase(n)}</code> to confirm
                </span>
                <input data-autofocus type="text" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
              </label>
            )}
          </>
        )}
        {progress && (
          <div role="status" aria-live="polite">
            <p>{bulkMessage(progress, "Moving to Trash:")}</p>
            {progress.errors.length > 0 && (
              <ul className="lib-delete-list" aria-label="Notes that could not be deleted">
                {progress.errors.slice(0, 8).map((e) => (
                  <li key={e.rel}>
                    <span className="lib-path">{e.rel}</span> <span className="lib-muted">{writeErrorText(e.code)}</span>
                  </li>
                ))}
                {progress.errors.length > 8 && <li className="lib-muted">and more</li>}
              </ul>
            )}
          </div>
        )}
        <Actions>
          {running ? (
            <button type="button" className="lib-btn" onClick={onCancelRun}>
              Stop
            </button>
          ) : finished ? (
            <button type="button" className="lib-btn lib-btn-primary" onClick={onClose} data-autofocus>
              Close
            </button>
          ) : (
            <>
              <button type="button" className="lib-btn" onClick={onClose} data-autofocus={!typedNeeded || undefined}>
                Cancel
              </button>
              <button type="submit" className="lib-btn lib-btn-danger" disabled={!ok}>
                {n === 1 ? "Move to Trash" : `Move ${n.toLocaleString()} notes to Trash`}
              </button>
            </>
          )}
        </Actions>
      </form>
    </Dialog>
  );
}

export function DiscardDialog({ onDiscard, onKeep }: { onDiscard: () => void; onKeep: () => void }): ReactNode {
  return (
    <Dialog title="Discard unsaved changes?" onClose={onKeep} role="alertdialog">
      <div className="lib-form">
        <p>This note has changes that are not saved. If you leave now they are lost.</p>
        <Actions>
          <button type="button" className="lib-btn lib-btn-primary" onClick={onKeep} data-autofocus>
            Keep editing
          </button>
          <button type="button" className="lib-btn lib-btn-danger" onClick={onDiscard}>
            Discard changes
          </button>
        </Actions>
      </div>
    </Dialog>
  );
}
