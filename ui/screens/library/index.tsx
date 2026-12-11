// Library section entry: the shell lazy-loads this module (default export, SectionProps) and keeps it
// mounted while other sections are shown, so the loaded list, selection and filters survive switches.
//
// Read side (S-E), write side + Connections panes (S-I) and the Extensions panes (S-J) are wired here:
// `write` and `connections` exist only inside the desktop app; `extensions` is S-J's.
import "@llmide/ui-kit/styles.css";
import "./library.css";
import "./write/write.css";
import { useCallback, useEffect, useMemo, useState } from "react";
import { core as shellCore, host as shellHost, invokeHost, shellBus } from "@llmide/screens/shell";
import type { SectionProps } from "@llmide/screens/shell";
import { indexCoreFrom, searchCoreFrom } from "./core-adapter.ts";
import { createNotesHost } from "./host.ts";
import { rebuildIndex } from "./index-rebuild.ts";
import { LibraryStore } from "./library-store.ts";
import { makeSearchRun } from "./search.ts";
import { LibraryScreen } from "./LibraryScreen";
import { EXTENSION_PLACEHOLDERS } from "./LibraryNav";
import { extensionCounter, libraryExtensions } from "./extensions/index.tsx";
import { problemStore } from "./extensions/problems.ts";
import { sourcesCoreFrom, summarizeCoreFrom } from "./sources/adapter.ts";
import { withCreatedHook } from "./sources/created-hook.ts";
import { sourceConnections } from "./sources/SourcePanes";
import { listCatalog } from "./sources/source-actions.ts";
import { createWriteHost } from "./write/write-host.ts";
import { projectMutations } from "./project-ops.ts";
import { chooseServerNotesFolder, exportFileFor } from "./local-actions.ts";
import { fileManagerActionFor } from "../shell/server-path.ts";

export { LibraryScreen, type LibraryScreenProps } from "./LibraryScreen";
export { EXTENSION_PLACEHOLDERS, type LibraryExtension } from "./LibraryNav";
import { publicHttpsUrl } from "./safe-url.ts";
export { LibraryStore } from "./library-store.ts";

/** One store for the app: the shell keeps this screen mounted, so there is nothing to dispose. */
let singleton: { store: LibraryStore; host: ReturnType<typeof createNotesHost>; writeHost: ReturnType<typeof createWriteHost> } | null = null;

function app(): NonNullable<typeof singleton> {
  if (!singleton) {
    const host = createNotesHost((cmd, args) => invokeHost(cmd, args));
    singleton = { host, writeHost: createWriteHost((cmd, args) => invokeHost(cmd, args)), store: new LibraryStore({ host, searchRun: makeSearchRun(searchCoreFrom(shellCore)) }) };
  }
  return singleton;
}

/** Opens an allowlisted URL through the host. The host command is not in the Rust host yet (blocked-by, see the
 *  parity checklist): until it lands the click shows a notice instead of navigating the webview. */
async function openExternal(url: string): Promise<void> {
  if (!shellHost.isAvailable()) {
    const safe = publicHttpsUrl(url);
    if (safe) window.open(safe, "_blank", "noopener,noreferrer");
    return;
  }
  await invokeHost("open_external_url", { url });
}

/** Opens a Google sign-in page through the host opener. Resolves false when the user declines its first-use prompt. */
async function openAuth(url: string): Promise<boolean> {
  if (!shellHost.isAvailable()) return false;
  return (await invokeHost<boolean>("open_external_url", { url })) === true;
}

export default function Library({ active, projectRoot, mode }: SectionProps) {
  const { store, host, writeHost } = useMemo(app, []);
  const runRebuild = useCallback(
    (records: Parameters<typeof rebuildIndex>[0], report: Parameters<typeof rebuildIndex>[2], signal: AbortSignal) =>
      rebuildIndex(records, { host, core: indexCoreFrom(shellCore) }, report, signal),
    [host],
  );
  const extensions = useMemo(() => libraryExtensions(shellCore, EXTENSION_PLACEHOLDERS), []);
  // "Open the Library at <pane>" requests (a chat command such as /mcp): taken on mount, and live afterwards.
  const [openPane, setOpenPane] = useState<{ id: string; n: number } | null>(null);
  useEffect(() => {
    const take = (ev: { section: string; anchor?: string } | null) => {
      if (ev && ev.section === "library" && ev.anchor) setOpenPane((p) => ({ id: ev.anchor as string, n: (p?.n ?? 0) + 1 }));
    };
    take(shellBus.takePending("goto-section"));
    return shellBus.subscribe("goto-section", (ev) => {
      if (ev.section !== "library") return;
      shellBus.takePending("goto-section");
      take(ev);
    });
  }, []);
  // Problems found this session belong to one user and one project: forget them when either changes.
  useEffect(() => {
    let who = shellCore.getSnapshot().user?.id ?? null;
    const offSession = shellCore.subscribe(() => {
      const now = shellCore.getSnapshot().user?.id ?? null;
      if (now !== who) { who = now; problemStore.reset(); setConnectorsN((n) => n + 1); }
    });
    const offProject = shellBus.subscribe("project-changed", () => problemStore.reset());
    return () => { offSession(); offProject(); };
  }, []);
  const loadExtensionCounts = useMemo(() => extensionCounter(shellCore), []);
  // The write side exists only inside the desktop app (it needs the notes_write host commands).
  const available = shellHost.isAvailable();
  const sourcesCore = useMemo(() => sourcesCoreFrom(shellCore), []);
  // The catalog connectors the user added: they decide which connector rows the sidebar shows (null = unknown, all).
  const [added, setAdded] = useState<ReadonlySet<string> | null>(null);
  const [connectorsN, setConnectorsN] = useState(0);
  useEffect(() => {
    if (!available) return undefined;
    const ac = new AbortController();
    listCatalog(sourcesCore, ac.signal).then((c) => setAdded(new Set(c.filter((e) => e.selected).map((e) => e.id))), () => {});
    return () => ac.abort();
  }, [available, sourcesCore, connectorsN]);
  const write = useMemo(() => (available ? { host: writeHost, summarize: summarizeCoreFrom(shellCore) } : null), [available, writeHost]);
  const connections = useMemo(
    () =>
      available
        ? sourceConnections({
            core: sourcesCore,
            onConnectorsChanged: () => setConnectorsN((n) => n + 1),
            write: withCreatedHook(writeHost, (saved, text) => store.noteWritten(saved, text)),
            openExternal,
            openAuth,
            hasNotesRoot: async () => (await host.rootGet()) !== null,
            pickFolder: async () => {
              const r = await invokeHost<{ path: string; name: string } | null>("source_pick_folder");
              return r && typeof r.path === "string" ? { path: r.path, name: typeof r.name === "string" ? r.name : "" } : null;
            },
          }, added)
        : undefined,
    [available, writeHost, store, sourcesCore, added],
  );
  const files = useMemo(
    () => (available
      ? {
          list: (path: string, offset = 0) => invokeHost<unknown>("fs_list_dir", { req: { path, offset, limit: 300, show_hidden: false, gitignore: true, hide_ignored: true } }),
          read: (path: string) => invokeHost<unknown>("fs_read_file", { req: { path, max_bytes: 1_000_000 } }),
          write: async (path: string, text: string, opts: { expected_hash: string | null; encoding: string; bom: boolean }) => {
            const r = await invokeHost<unknown>("fs_write_file", { req: { path, text, encoding: opts.encoding, bom: opts.bom, expected_hash: opts.expected_hash, force: false } });
            const h = r && typeof r === "object" && typeof (r as { hash?: unknown }).hash === "string" ? (r as { hash: string }).hash : opts.expected_hash;
            return h ?? "";
          },
          mutate: projectMutations((cmd, args) => invokeHost<unknown>(cmd, args)),
        }
      : undefined),
    [available],
  );
  // ssh mode: the save panel and the notes folder are on this computer, so neither is offered (see local-actions.ts).
  const exportNote = exportFileFor(mode === "ssh", async (name: string, text: string) => {
    const path = await invokeHost<unknown>("export_note", { name, text });
    return typeof path === "string" ? path : null;
  });
  // ssh mode: "Copy server path" copies the server path under the open project root; local mode reveals the note.
  const revealAction = fileManagerActionFor(mode === "ssh", projectRoot, (relPath) => invokeHost("reveal_in_os", { relPath }));
  return <LibraryScreen
    openPane={openPane}
    store={store}
    host={host}
    write={write}
    connections={connections}
    files={files}
    runRebuild={runRebuild}
    onOpenExternal={openExternal}
    extensions={extensions}
    loadExtensionCounts={loadExtensionCounts}
    active={active}
    hostAvailable={available}
    projectOpen={projectRoot !== null}
    onCopyPath={async (text) => { await navigator.clipboard?.writeText(text); }}
    onRevealPath={revealAction?.run}
    revealLabel={revealAction?.label}
    onExportFile={exportNote}
    exportAvailable={exportNote !== undefined}
    chooseFolder={mode === "ssh" ? () => void chooseServerNotesFolder(store) : () => void store.chooseRoot()}
    onClearFolder={mode === "ssh" ? () => void store.clearServerRoot() : undefined}
    ssh={mode === "ssh"}
  />;
}
