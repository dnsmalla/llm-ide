// The Library screen (read side): sidebar sections, the virtualised item list and the note viewer.
// Everything it needs arrives as props (store, host, optional rebuild runner, link openers), so it
// renders and tests without Tauri; index.tsx wires the real ones.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { DocIcon, StatusBanner } from "@llmide/ui-kit";
import { notesErrorText, type NotesHost } from "./host.ts";
import type { LibraryStore } from "./library-store.ts";
import { IDLE_REBUILD, type RebuildProgress } from "./index-rebuild.ts";
import type { NoteRecord } from "./notes-model.ts";
import { entryFor } from "./extensions/anchors.ts";
import { problemStore } from "./extensions/problems.ts";
import { EXTENSION_PLACEHOLDERS, LibraryNav, type LibraryExtension } from "./LibraryNav";
import { changeFolderFor, clearFolderFor } from "./local-actions.ts";
import { NoteList } from "./NoteList";
import { ProjectFilesNav, ProjectFileView, type ProjectFilesDeps } from "./ProjectFiles.tsx";
import { LLM_DOC_ROOTS, MEETINGS_REVEAL_PATHS, revealFirst } from "./project-files.ts";
import { NoteViewer } from "./NoteViewer";
import { NoteMenuItems } from "./NoteMenuItems";
import { DeleteDialog, DiscardDialog } from "./write/WriteDialogs";
import { bulkDelete, type BulkProgress } from "./write/bulk.ts";
import { NO_SELECTION, prune, selectAll, toggleRow, type BulkSelection } from "./bulk-select.ts";
import { NoteWorkspace } from "./write/NoteWorkspace";
import type { SummarizeCore } from "./write/resummarize.ts";
import type { WriteHost } from "./write/write-host.ts";
import { WriteQueue } from "./write/write-queue.ts";
import { NoFolder, LoadError } from "./States";
import { useLibraryState } from "./use-library.ts";
import { Floating } from "../shell/Floating";
import { COPY_SERVER_PATH_LABEL } from "../shell/server-path.ts";
import { unsavedWork } from "../shell/unsaved-work.ts";

/** The write side (S-I). Absent: the Library is read-only, as before. */
export interface LibraryWriteProps {
  host: WriteHost;
  /** Re-summarise needs the core; null hides the action. */
  summarize: SummarizeCore | null;
  now?: () => number;
}

export interface LibraryScreenProps {
  store: LibraryStore;
  host: NotesHost;
  write?: LibraryWriteProps | null;
  /** Source connection panes (Email, Slack, Box, ...), listed under "Connections". */
  connections?: readonly LibraryExtension[];
  /** Project folders for the Mac's Code/Data categories; absent when the host cannot list them. */
  files?: ProjectFilesDeps;
  /** Runs an index rebuild over the current records; absent when the core is not reachable from here. */
  runRebuild?: ((records: readonly NoteRecord[], report: (p: RebuildProgress) => void, signal: AbortSignal) => Promise<RebuildProgress>) | null;
  /** Opens an allowlisted URL through the host; reject when it cannot (a notice is shown). */
  onOpenExternal?: (url: string) => void | Promise<void>;
  extensions?: readonly LibraryExtension[];
  /** Switched-on counts for the Extensions groups' badges; absent = no badges. */
  loadExtensionCounts?: (signal: AbortSignal) => Promise<Readonly<Record<string, number | null>>>;
  /** False while another section is shown (the shell keeps this screen mounted). */
  /** Open this pane now (a chat command such as /mcp); `n` changes with every request. */
  openPane?: { id: string; n: number } | null;
  active?: boolean;
  /** True inside the desktop app: the folder dialog exists. */
  hostAvailable?: boolean;
  /** A project is open: its Paths layout owns the Library folders, so there is no separate notes-folder chooser. */
  projectOpen?: boolean;
  onCopyPath?: (text: string) => Promise<void> | void;
  onRevealPath?: (projectRelative: string) => Promise<void> | void;
  /** The label of the reveal buttons: "Reveal in Finder" here, "Copy server path" in ssh mode (the file is on the server). */
  revealLabel?: string;
  /** Host save panel for Export; absent writes a copy into the notes folder. */
  onExportFile?: (name: string, text: string) => Promise<string | null>;
  /** "Choose folder…": absent keeps this computer's notes-folder chooser; ssh mode passes the server folder picker. */
  chooseFolder?: () => void;
  /** ssh mode: forgets the folder chosen on the server. */
  onClearFolder?: (() => void);
  /** False in ssh mode: the Export action would write to this computer, so it is not offered. */
  exportAvailable?: boolean;
  /** ssh mode: the notes are the server project's llm-doc, so the empty card points at opening a server project. */
  ssh?: boolean;
  initialHeight?: number;
}

export function LibraryScreen({ openPane = null, store, host, write = null, connections, files, runRebuild = null, onOpenExternal, extensions = EXTENSION_PLACEHOLDERS, loadExtensionCounts, active = true, hostAvailable = true, projectOpen = false, onCopyPath, onRevealPath, revealLabel, onExportFile, chooseFolder, onClearFolder, exportAvailable = true, ssh = false, initialHeight }: LibraryScreenProps): ReactNode {
  const chooseAction = chooseFolder === undefined ? () => void store.chooseRoot() : chooseFolder;
  const state = useLibraryState(store);
  const [extensionId, setExtensionId] = useState<string | null>(null);
  // The deep link that opened the open entry (so it can pick a tab); a click on the sidebar clears it.
  const [request, setRequest] = useState<{ id: string; n: number } | null>(null);
  const problems = useSyncExternalStore(problemStore.subscribe, problemStore.getSnapshot, problemStore.getSnapshot);
  // "Open the Library at this pane" (a chat command such as /mcp): the pane opens when the request arrives.
  useEffect(() => {
    const id = openPane ? entryFor(openPane.id) : null;
    if (id && [...extensions, ...(connections ?? [])].some((x) => x.id === id)) { setExtensionId(id); setRequest(openPane); }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a request is identified by its counter, not by the lists.
  }, [openPane?.n]);
  // Reloaded when the user opens or leaves a pane (not while a pane stays open), so a toggle shows on the way out.
  const [extensionCounts, setExtensionCounts] = useState<Readonly<Record<string, number | null>>>({});
  useEffect(() => {
    if (!loadExtensionCounts || !active) return undefined;
    const ac = new AbortController();
    loadExtensionCounts(ac.signal).then(setExtensionCounts).catch(() => undefined);
    return () => ac.abort();
  }, [loadExtensionCounts, active, extensionId]);
  const countedExtensions = useMemo(
    () => extensions.map((x) => ({ ...(x.id in extensionCounts ? { ...x, count: extensionCounts[x.id] } : x), ...(x.id === "extensions" ? { problems } : {}) })),
    [extensions, extensionCounts, problems],
  );
  const [rebuild, setRebuild] = useState<RebuildProgress | null>(null);
  const rebuildAbort = useRef<AbortController | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [projectFile, setProjectFile] = useState<string | null>(null);
  const [projectFileDirty, setProjectFileDirty] = useState(false);
  // Read by the store's select guard, which outlives a render.
  const projectFileDirtyRef = useRef(false);
  projectFileDirtyRef.current = projectFileDirty;
  // Unsaved changes ask through the in-app discard dialog: the desktop webview shows no window.confirm.
  const selectProjectFile = (path: string | null) => {
    const open = () => { setProjectFileDirty(false); setProjectFile(path); if (path !== null) setExtensionId(null); };
    if (projectFileDirty) setPendingNav({ proceed: open });
    else open();
  };
  const [noteMenu, setNoteMenu] = useState<{ rel: string; x: number; y: number } | null>(null);
  useEffect(() => {
    if (!noteMenu) return undefined;
    const close = (e: PointerEvent) => { if (!(e.target as Element | null)?.closest?.("[data-lib-menu]")) setNoteMenu(null); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setNoteMenu(null); };
    document.addEventListener("pointerdown", close, true);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", close, true); document.removeEventListener("keydown", key); };
  }, [noteMenu]);
  const queue = useMemo(() => new WriteQueue(), []);
  const [dirty, setDirty] = useState(false);
  const [pendingNav, setPendingNav] = useState<{ proceed: () => void } | null>(null);
  const [writeKey, setWriteKey] = useState(0);
  // Multi-select (write side): a mode with its own toolbar; a click toggles the row (and still moves the cursor).
  const [selecting, setSelecting] = useState(false);
  const [sel, setSel] = useState<BulkSelection>(NO_SELECTION);
  const [delOpen, setDelOpen] = useState(false);
  // Frozen when Delete… is clicked: the live selection shrinks as chunks are trashed, and the dialog must not.
  const [delRels, setDelRels] = useState<string[]>([]);
  const [delProgress, setDelProgress] = useState<BulkProgress | null>(null);
  const delAbort = useRef<AbortController | null>(null);
  // rows() is cached per list version, so the array only changes when the list does.
  const listRows = store.rows();
  const noteOrder = useMemo(() => listRows.flatMap((r) => (r.kind === "note" ? [r.rec.rel] : [])), [listRows]);
  const chosen = useMemo(() => prune(sel, noteOrder), [sel, noteOrder]);
  const doBulkDelete = useCallback(async () => {
    if (!write) return;
    const ac = new AbortController();
    delAbort.current = ac;
    const out = await bulkDelete(delRels, { host: write.host, signal: ac.signal, onProgress: setDelProgress, onDeleted: (r) => store.noteRemoved(r) });
    delAbort.current = null;
    setDelProgress(out);
  }, [write, delRels, store]);
  const endBulk = (): void => { setSelecting(false); setSel(NO_SELECTION); setDelOpen(false); setDelProgress(null); };
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  useEffect(() => {
    // While a note has unsaved changes, selecting another note (or section) asks first.
    store.selectGuard = write
      ? (_next, proceed) => {
          // A Code/Data file being edited is closed by a note selection too, so its edits ask the same question.
          if (!dirtyRef.current && !projectFileDirtyRef.current) return true;
          setPendingNav({ proceed });
          return false;
        }
      : null;
    store.hasUnsaved = write ? () => dirtyRef.current || projectFileDirtyRef.current : null;
    // The shell asks before a project change: this screen remounts then and the editors' unsaved text would go.
    const forget = unsavedWork.register(() => (dirtyRef.current ? "An unsaved note in Library" : projectFileDirtyRef.current ? "An unsaved file in Library" : null));
    return () => {
      forget();
      store.selectGuard = null;
      store.hasUnsaved = null;
    };
  }, [store, write]);

  useEffect(() => {
    // The file view is gone, so nothing is unsaved in it any more (a stale flag would ask "discard?" for nothing).
    setProjectFile(null);
    setProjectFileDirty(false);
  }, [state.selectedRel]);

  useEffect(() => {
    void store.init();
    return () => {
      rebuildAbort.current?.abort();
    };
  }, [store]);

  const startRebuild = useCallback(() => {
    if (!runRebuild || rebuildAbort.current) return;
    const ac = new AbortController();
    rebuildAbort.current = ac;
    setRebuild({ ...IDLE_REBUILD, phase: "reading" });
    // A rejected run must still release the guard, or the next Rebuild click would do nothing.
    void runRebuild(store.getSnapshot().records, setRebuild, ac.signal)
      .then((final) => setRebuild(final), () => setRebuild(IDLE_REBUILD))
      .finally(() => {
        rebuildAbort.current = null;
      });
  }, [runRebuild, store]);

  const cancelRebuild = useCallback(() => rebuildAbort.current?.abort(), []);
  const refresh = useCallback(() => {
    setReloadKey((k) => k + 1);
    void store.scan();
  }, [store]);
  const [linkNotice, setLinkNotice] = useState<string | null>(null);
  const openNote = useCallback((rel: string) => store.reveal(rel), [store]);
  const openExternal = useMemo(
    () =>
      onOpenExternal
        ? (url: string): void => {
            Promise.resolve()
              .then(() => onOpenExternal(url))
              .catch(() => setLinkNotice("Opening links in the browser is not available yet. The address was not opened."));
          }
        : undefined,
    [onOpenExternal],
  );

  // Mac Meetings "+" menu, Reveal Folder in Finder: the meetings folder, else its parent (see revealFirst).
  const revealMeetings = useCallback(async () => {
    if (!onRevealPath) return;
    if (!(await revealFirst(MEETINGS_REVEAL_PATHS, onRevealPath))) {
      setLinkNotice("The meetings folder could not be revealed. It may not exist yet.");
    }
  }, [onRevealPath]);

  const ext = extensionId === null ? undefined : [...extensions, ...(connections ?? [])].find((x) => x.id === extensionId);

  if (state.rootStatus === "unknown" || state.rootStatus === "loading") {
    return (
      <div className="lib-screen" hidden={!active}>
        <p className="lib-empty" role="status">
          Loading the Library…
        </p>
      </div>
    );
  }
  // A refused folder pick is shown in place of the card's own error; the folder in use is still the one shown.
  const cardError = state.refusal ? state.refusal.code : state.error;
  const cardDetail = state.refusal ? state.refusal.detail : state.errorDetail;
  if (state.rootStatus === "none") {
    return (
      <div className="lib-screen lib-screen-single" hidden={!active}>
        <NoFolder onChoose={chooseAction} error={cardError} errorDetail={cardDetail} hostAvailable={hostAvailable} canWrite={write !== null} ssh={ssh} />
      </div>
    );
  }
  if (state.rootStatus === "error" && state.records.length === 0) {
    return (
      <div className="lib-screen lib-screen-single" hidden={!active}>
        <NoFolder onChoose={chooseAction} error={cardError} errorDetail={cardDetail} hostAvailable={hostAvailable} canWrite={write !== null} ssh={ssh} />
      </div>
    );
  }
  const selected = state.selectedRel;
  return (
    <div className="lib-screen" hidden={!active}>
      <div className="lib-list-pane">
        <div className="lib-list-col">
          {state.refusal && <StatusBanner severity="error" message={notesErrorText(state.refusal.code, state.refusal.detail)} onDismiss={() => store.clearRefusal()} />}
          {state.error && state.records.length > 0 && <StatusBanner severity="warning" message="Some notes could not be listed. The list may be incomplete." />}
            {linkNotice && <StatusBanner severity="info" message={linkNotice} onDismiss={() => setLinkNotice(null)} />}
        {write && (
          <div className="lib-bulkbar" role="toolbar" aria-label="Select notes">
            {selecting ? (
              <>
                <span className="lib-bulkbar-count" aria-live="polite">{chosen.selected.size.toLocaleString()} selected</span>
                <button type="button" className="lib-btn" onClick={() => setSel(selectAll(noteOrder))} disabled={noteOrder.length === 0}>Select all</button>
                <button type="button" className="lib-btn" onClick={() => { setDelRels([...chosen.selected]); setDelOpen(true); }} disabled={chosen.selected.size === 0 || dirty} title={dirty ? "Save or discard your open edit first" : undefined}>Delete…</button>
                <button type="button" className="lib-btn" onClick={endBulk}>Done</button>
              </>
            ) : (
              <button type="button" className="lib-btn" onClick={() => setSelecting(true)} disabled={noteOrder.length === 0 || dirty} title={dirty ? "Save or discard your open edit first" : undefined}>Select</button>
            )}
          </div>
        )}
        <NoteList
            store={store}
            state={state}
            bulk={selecting ? { selected: chosen.selected, onToggle: (rel, shift) => setSel(toggleRow(chosen, rel, shift, noteOrder)), onSelectAll: () => setSel(selectAll(noteOrder)) } : null}
            initialHeight={initialHeight}
            active={active}
            onRefresh={refresh}
            onContext={(rel, x, y) => setNoteMenu({ rel, x, y })}
            footer={(list) => (
              <LibraryNav
                state={state}
                sectionList={list}
                extensionId={extensionId}
                extensions={countedExtensions}
                connections={connections}
                projectNav={files ? (
                  <>
                    <ProjectFilesNav deps={files} selected={projectFile} onSelect={(path) => selectProjectFile(path)} active={active} />
                    <ProjectFilesNav
                      deps={files}
                      fileRoots={LLM_DOC_ROOTS}
                      addable={false}
                      selected={selected ? `llm-doc/${selected}` : null}
                      onSelect={(path) => {
                        if (!path) return;
                        const rel = path.startsWith("llm-doc/") ? path.slice("llm-doc/".length) : path;
                        setProjectFile(null);
                        setProjectFileDirty(false);
                        store.setSection(null);
                        store.reveal(rel);
                      }}
                      active={active}
                    />
                  </>
                ) : undefined}
                onSection={(id) => {
                  const open = () => {
                    setProjectFileDirty(false);
                    setProjectFile(null);
                    setExtensionId(null);
                    store.setSection(state.sectionId === id ? null : id);
                  };
                  // A section click closes the Code/Data file view: ask before its unsaved edits go.
                  if (projectFileDirty) setPendingNav({ proceed: open });
                  else open();
                }}
                onExtension={(id) => {
                  const open = () => { setProjectFile(null); setProjectFileDirty(false); setRequest(null); setExtensionId(id); };
                  if (projectFileDirty || dirtyRef.current) setPendingNav({ proceed: open });
                  else open();
                }}
                onRefresh={refresh}
                onChangeFolder={changeFolderFor(projectOpen, chooseAction)}
                onClearFolder={onClearFolder ? clearFolderFor(ssh, state.root, onClearFolder) : null}
                onRevealMeetings={onRevealPath ? () => void revealMeetings() : undefined}
                revealMeetingsLabel={revealLabel === COPY_SERVER_PATH_LABEL ? COPY_SERVER_PATH_LABEL : undefined}
                rebuild={rebuild}
                onRebuild={runRebuild ? startRebuild : null}
                onCancelRebuild={cancelRebuild}
              />
            )}
          />
        </div>
      </div>
      {ext ? (
        <div className="lib-ext" role="region" aria-label={ext.label}>
          <div className="lib-ext-head">
            <span className="lib-ext-title">{ext.label}</span>
            <button type="button" className="lib-btn" aria-label={`Close ${ext.label}`} onClick={() => setExtensionId(null)}>Close</button>
          </div>
          {ext.render ? ext.render(request) : (
            <>
              <h2>{ext.label}</h2>
              <p className="lib-muted">{ext.note ?? "Coming soon."}</p>
            </>
          )}
        </div>
      ) : state.rootStatus === "error" || (state.listing.phase === "error" && state.records.length === 0) ? (
        <div className="lib-ext">
          <LoadError code={state.error ?? "io"} detail={state.errorDetail} onRetry={() => void store.scan()} />
        </div>
      ) : (
        <main className="lib-detail" aria-label={projectFile ? "Project file" : "Note"}>
          {projectFile ? (
            <ProjectFileView path={projectFile} deps={files!} onDirtyChange={setProjectFileDirty} onClose={() => { setProjectFileDirty(false); setProjectFile(null); }} />
          ) : selected && write ? (
            <NoteWorkspace
              key={selected}
              host={host}
              write={write.host}
              queue={queue}
              summarize={write.summarize}
              store={store}
              rel={selected}
              record={store.record(selected)}
              reloadKey={reloadKey + writeKey}
              onDirtyChange={setDirty}
              onChanged={() => setWriteKey((k) => k + 1)}
              onOpenExternal={openExternal}
              onOpenNote={openNote}
              onCopyPath={onCopyPath}
              onRevealPath={onRevealPath}
              revealLabel={revealLabel}
              onExportFile={onExportFile}
              exportable={exportAvailable}
              active={active}
            />
          ) : selected ? (
            <NoteViewer key={selected} host={host} rel={selected} record={store.record(selected)} reloadKey={reloadKey} onOpenExternal={openExternal} onOpenNote={openNote} />
          ) : (
            <div className="lib-empty" role="status">
              <div className="lib-empty-icon" aria-hidden="true"><DocIcon /></div>
              <p className="lib-empty-title">Select an Item</p>
              <p className="lib-muted">Choose an item from the sidebar.</p>
            </div>
          )}
        </main>
      )}
      {delOpen && (
        <DeleteDialog
          rels={delRels}
          titles={new Map(delRels.map((r) => [r, store.record(r)?.title ?? r]))}
          progress={delProgress}
          onConfirm={() => void doBulkDelete()}
          onCancelRun={() => delAbort.current?.abort()}
          onClose={() => { setDelOpen(false); if (delProgress && delProgress.phase !== "running") { setDelProgress(null); } }}
        />
      )}
      {noteMenu ? (
        <Floating anchor={{ x: noteMenu.x, y: noteMenu.y }} onDismiss={() => setNoteMenu(null)} className="lib-context" role="menu" data-lib-menu onMouseLeave={() => setNoteMenu(null)}>
          <NoteMenuItems
            rel={noteMenu.rel}
            onOpen={() => store.select(noteMenu.rel)}
            onCopyPath={onCopyPath}
            onRevealPath={onRevealPath}
            revealLabel={revealLabel}
            onClose={() => setNoteMenu(null)}
          />
        </Floating>
      ) : null}
      {pendingNav && (
        <DiscardDialog
          onKeep={() => setPendingNav(null)}
          onDiscard={() => {
            const { proceed } = pendingNav;
            setPendingNav(null);
            dirtyRef.current = false;
            setDirty(false);
            projectFileDirtyRef.current = false;
            setProjectFileDirty(false);
            setExtensionId(null);
            proceed();
          }}
        />
      )}
    </div>
  );
}
