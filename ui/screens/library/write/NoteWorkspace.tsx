// The detail pane when writing is available: a toolbar (Edit, Rename, Re-summarise, Delete) over the
// viewer, or the editor while editing. Dialogs and long-running actions live here; all state changes of
// the list go through the store's incremental methods.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { StatusBanner } from "@llmide/ui-kit";
import type { NotesHost } from "../host.ts";
import type { LibraryStore } from "../library-store.ts";
import type { NoteRecord } from "../notes-model.ts";
import { NoteViewer } from "../NoteViewer";
import type { LinkHandlers } from "../MarkdownView";
import { bulkDelete, type BulkProgress } from "./bulk.ts";
import type { EditorDeps } from "./editor-session.ts";
import { NoteEditor } from "./NoteEditor";
import { renamedRel } from "./note-ops.ts";
import { DeleteDialog, RenameDialog } from "./WriteDialogs";
import { resummarize, SummarizeError, summarizeErrorText, type SummarizeCore, type SummarizePhase } from "./resummarize.ts";
import { toWriteError, writeErrorText, type WriteHost } from "./write-host.ts";
import type { WriteQueue } from "./write-queue.ts";

export interface NoteWorkspaceProps extends LinkHandlers {
  host: NotesHost;
  write: WriteHost;
  queue: WriteQueue;
  summarize: SummarizeCore | null;
  store: LibraryStore;
  rel: string;
  record: NoteRecord | undefined;
  reloadKey: number;
  /** Start in the editor (a note just created). */
  startEditing?: boolean;
  onDirtyChange: (dirty: boolean) => void;
  /** The viewer must reload this note (it was saved, summarised or replaced). */
  onChanged: () => void;
  onCopyPath?: (text: string) => Promise<void> | void;
  onRevealPath?: (projectRelative: string) => Promise<void> | void;
  /** The reveal button's label: "Reveal" here, "Copy server path" in ssh mode (the file is on the server). */
  revealLabel?: string;
  /** False while the Library section is hidden (the shell keeps it mounted): shortcuts are off. */
  active?: boolean;
  /** Host save panel: returns the chosen path, or null when cancelled. Absent: write a copy into the notes folder. */
  onExportFile?: (name: string, text: string) => Promise<string | null>;
  /** False in ssh mode: Export is not drawn and does nothing (it would write to this computer). */
  exportable?: boolean;
}

export function NoteWorkspace(p: NoteWorkspaceProps): ReactNode {
  const { store, write, queue, rel } = p;
  const active = p.active !== false;
  const [editing, setEditing] = useState(p.startEditing === true);
  const [dialog, setDialog] = useState<"rename" | "delete" | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [del, setDel] = useState<BulkProgress | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const delAbort = useRef<AbortController | null>(null);
  const [sum, setSum] = useState<{ phase: SummarizePhase | null; message: string | null; ok: boolean }>({ phase: null, message: null, ok: false });
  const sumAbort = useRef<AbortController | null>(null);

  const deps = useMemo<EditorDeps>(
    () => ({
      host: write,
      queue,
      onWritten: (saved, text) => {
        store.noteWritten(saved, text);
        p.onChanged();
      },
      taken: (r) => store.record(r) !== undefined,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [write, queue, store],
  );

  const doRename = useCallback(
    async (newName: string) => {
      setBusy(true);
      setDialogError(null);
      try {
        const to = renamedRel(rel, newName);
        await queue.run(rel, () => write.rename(rel, to));
        const old = store.record(rel);
        store.noteRenamed(rel, { rel: to, size: old?.size ?? 0, mtimeMs: old?.mtimeMs ?? Date.now() });
        setDialog(null);
      } catch (e) {
        setDialogError(writeErrorText(toWriteError(e).code));
      } finally {
        setBusy(false);
      }
    },
    [rel, queue, write, store],
  );

  const doDelete = useCallback(async () => {
    const ac = new AbortController();
    delAbort.current = ac;
    const out = await bulkDelete([rel], { host: write, signal: ac.signal, onProgress: setDel, onDeleted: (r) => store.noteRemoved(r) });
    delAbort.current = null;
    setDel(out);
  }, [rel, write, store]);

  const doSummarize = useCallback(async () => {
    if (!p.summarize || sumAbort.current) return;
    const ac = new AbortController();
    sumAbort.current = ac;
    setSum({ phase: "reading", message: null, ok: false });
    try {
      const r = await resummarize(rel, { host: write, core: p.summarize, signal: ac.signal, onPhase: (phase) => setSum({ phase, message: null, ok: false }) });
      store.noteWritten(r.saved, r.text);
      p.onChanged();
      setSum({ phase: null, ok: true, message: (r.truncated ? "Summary updated from the first part of a very long transcript." : "Summary updated.") + (r.keptExisting ? " Text that was already above the transcript was kept, so an older summary may still be there; delete it by hand if you do not need it." : "") });
    } catch (e) {
      setSum({ phase: null, ok: false, message: summarizeErrorText(e instanceof SummarizeError ? e.code : "failed") });
    } finally {
      sumAbort.current = null;
    }
  }, [p, rel, write, store]);

  const doExport = useCallback(async () => {
    if (exporting || p.exportable === false) return;
    setExporting(true);
    setExportNotice(null);
    try {
      const opened = await write.open(rel);
      const base = (p.record?.title ?? rel.split("/").pop() ?? "note").replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "note";
      const date = new Date().toISOString().slice(0, 10);
      if (p.onExportFile) {
        // Native save panel: the user chooses the destination; Cancel returns null and changes nothing.
        const path = await p.onExportFile(`${base}-${date}.md`, opened.text);
        if (path) setExportNotice(`Exported to ${path}.`);
        return;
      }
      for (let i = 0; i < 50; i++) {
        const path = `export/${base}-${date}${i === 0 ? "" : `-${i + 1}`}.md`;
        try {
          const saved = await write.create(path, opened.text);
          setExportNotice(`Exported to ${saved.rel}.`);
          break;
        } catch (e) {
          if (toWriteError(e).code === "exists") continue;
          throw e;
        }
      }
    } catch (e) {
      setExportNotice(writeErrorText(toWriteError(e).code));
    } finally {
      setExporting(false);
    }
  }, [exporting, p.exportable, p.onExportFile, p.record?.title, rel, write]);

  // Generated Doc Gen/Visual outputs are files to read and open; the Library never edits or deletes them.
  const generated = rel.startsWith("llm-doc/generated/");
  const titles = useMemo(() => new Map([[rel, p.record?.title ?? rel]]), [rel, p.record?.title]);
  const isMeeting = p.record?.sourceId === "meeting" && p.summarize !== null;
  const summarising = sum.phase !== null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!active || generated || !isMeeting || summarising || editing) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "r") { e.preventDefault(); void doSummarize(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, doSummarize, editing, generated, isMeeting, summarising]);
  // Mac: ⌘E exports the open note as Markdown (MeetingDetailView "Export").
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!active || editing || exporting) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "e") { e.preventDefault(); void doExport(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, doExport, editing, exporting]);

  if (editing) {
    return (
      <NoteEditor
        rel={rel}
        deps={deps}
        onDirtyChange={p.onDirtyChange}
        onCopySaved={(r) => store.reveal(r)}
        onClose={() => {
          setEditing(false);
          p.onChanged();
        }}
        onOpenExternal={p.onOpenExternal}
        onOpenNote={p.onOpenNote}
      />
    );
  }
  return (
    <>
      <div className="lib-editor-bar lib-note-actions" role="toolbar" aria-label="Note actions">
        {!generated && (
          <button type="button" className="lib-btn" onClick={() => setEditing(true)} disabled={p.record?.placeholder === true}>
            Edit
          </button>
        )}
        {!generated && (
          <button type="button" className="lib-btn" onClick={() => { setDialogError(null); setDialog("rename"); }}>
            Rename…
          </button>
        )}
        {!generated && isMeeting && (
          <button type="button" className="lib-btn" onClick={() => void doSummarize()} disabled={summarising}>
            Re-summarise
          </button>
        )}
        {summarising && (
          <>
            <span className="lib-muted" role="status" aria-live="polite">
              {sum.phase === "reading" ? "Reading the note…" : sum.phase === "summarising" ? "Summarising (this can take a minute)…" : "Saving the summary…"}
            </span>
            <button type="button" className="lib-link-btn" onClick={() => sumAbort.current?.abort()}>
              Cancel
            </button>
          </>
        )}
        {p.exportable === false ? null : <button type="button" className="lib-btn" onClick={() => void doExport()} disabled={exporting}>{exporting ? "Exporting…" : "Export"}</button>}
        {p.onCopyPath ? <button type="button" className="lib-btn" onClick={() => void p.onCopyPath!(`llm-doc/${rel}`)}>Copy path</button> : null}
        {p.onRevealPath ? <button type="button" className="lib-btn" onClick={() => void p.onRevealPath!(`llm-doc/${rel}`)}>{p.revealLabel ?? "Reveal"}</button> : null}
        {!generated && (
          <button type="button" className="lib-btn lib-btn-danger" onClick={() => { setDel(null); setDialog("delete"); }}>
            Delete…
          </button>
        )}
      </div>
      {sum.message && <StatusBanner severity={sum.ok ? "info" : "warning"} message={sum.message} onDismiss={() => setSum({ phase: null, message: null, ok: false })} />}
      {exportNotice && <StatusBanner severity={exportNotice.startsWith("Exported") ? "info" : "warning"} message={exportNotice} onDismiss={() => setExportNotice(null)} />}
      <NoteViewer host={p.host} rel={rel} record={p.record} reloadKey={p.reloadKey} onOpenExternal={p.onOpenExternal} onOpenNote={p.onOpenNote} />
      {dialog === "rename" && <RenameDialog rel={rel} onRename={(n) => void doRename(n)} onClose={() => setDialog(null)} error={dialogError} busy={busy} />}
      {dialog === "delete" && (
        <DeleteDialog
          rels={[rel]}
          titles={titles}
          progress={del}
          onConfirm={() => void doDelete()}
          onCancelRun={() => delAbort.current?.abort()}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  );
}
