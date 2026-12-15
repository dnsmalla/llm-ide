import { useCallback, useEffect, useState } from "react";
import { shellBus } from "../../shell/bus";
import { inSshMode } from "../../shell/host.ts";
import { COPY_SERVER_PATH_LABEL, fileManagerActionFor } from "../../shell/server-path.ts";
import type { ProjectPaths } from "../host.ts";
import { PATHS_TEXT, fileManagerLabel, folderNote, notesFolderFailure, projectError, syncProviderFor } from "../project-model.ts";
import { useEnv, useRefreshOnFocus } from "../context.tsx";
import { createHostFs } from "../../explorer/fs.ts";
import { call } from "../core-api.ts";
import { decodeExportBundle, runProjectExport } from "../export-project.ts";
import { Button, ErrorText, NeedsHost } from "../ui.tsx";
import { plural } from "../../../kit/src/format.ts";

/**
 * The Mac's "Paths" project group: the project root and canonical folders with their explanations and Show in
 * Finder, the notes folder's sync badge, Rebuild missing folders, and a link to Library for the index rebuild.
 * The layout itself stays read-only in the desktop (the Mac edits it with a native dialog).
 */
export default function PathsSection({ initial }: { initial?: ProjectPaths | null } = {}) {
  const { host, client } = useEnv();
  // NOTE: `initial` seeds the first render for tests (server rendering runs no effects); the app never passes it.
  const [data, setData] = useState<ProjectPaths | null>(initial ?? null);
  const [notes, setNotes] = useState<string | null>(null);
  // The raw rejection, kept so the reason is worded against the current project when it is shown.
  const [notesError, setNotesError] = useState<{ failure: unknown } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const [rebuilt, setRebuilt] = useState<string | null>(null);
  const [exporting, setExporting] = useState<"data" | "plans" | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    host.projectPaths?.().then(
      (p) => { setData(p); setError(null); },
      (e) => { setData(null); setError(projectError(e)); },
    );
    host.notesFolderPath?.().then((p) => { setNotes(p); setNotesError(null); }, (e) => { setNotes(null); setNotesError({ failure: e }); });
  }, [host]);
  useRefreshOnFocus(load);
  useEffect(load, [load]);

  if (!host.projectPaths) return <NeedsHost what="The project folders" />;

  // ssh mode: the folders are on the server, so the button copies the server path under the project root.
  const ssh = inSshMode();
  const revealPath = host.revealPath;
  const action = fileManagerActionFor(ssh, data?.root ?? null, revealPath ? (rel) => revealPath.call(host, rel) : undefined);
  const revealLabel = (local: string) => (ssh ? COPY_SERVER_PATH_LABEL : local);

  const reveal = async (rel: string) => {
    if (!action) return;
    setBusy(rel || "__root__");
    try {
      await action.run(rel);
    } catch (e) {
      setError(projectError(e));
    } finally {
      setBusy(null);
    }
  };

  const rebuild = async () => {
    if (!host.rebuildProjectFolders) return;
    setRebuilding(true);
    setError(null);
    setRebuilt(null);
    try {
      await host.rebuildProjectFolders();
      setRebuilt("Missing folders re-created. Existing files were left untouched.");
      load();
    } catch (e) {
      setError(projectError(e));
    } finally {
      setRebuilding(false);
    }
  };

  const installSkills = async () => {
    if (!host.installProjectSkills || !data) return;
    setRebuilding(true);
    setError(null);
    setRebuilt(null);
    try {
      const r = await host.installProjectSkills(data.root);
      if (r.ok) setRebuilt("Agent skills installed in this project.");
      else setError(r.reason);
    } catch (e) {
      setError(projectError(e));
    } finally {
      setRebuilding(false);
    }
  };

  const exportProject = async (kind: "data" | "plans") => {
    if (!data || !data.isProject) return;
    setExporting(kind);
    setError(null);
    setExportNotice(null);
    try {
      const id = data.id;
      const raw = await call(client, "GET", `/kb/project/${encodeURIComponent(id)}/export`);
      const bundle = decodeExportBundle(raw);
      if (!bundle) throw new Error("The core returned an export bundle this app could not read.");
      const fs = createHostFs();
      const r = await runProjectExport({ bundle, projectId: id, fs, nowIso: new Date().toISOString(), plansOnly: kind === "plans" });
      setExportNotice(kind === "plans"
        ? r.plans === 0 ? "No plans to export." : `Exported ${r.plans} plan${plural(r.plans)} to llm-doc/plans.`
        : `Exported ${r.meetings} meeting${plural(r.meetings)} and ${r.plans} plan${plural(r.plans)}.${r.plansWriteFailed ? " The plans side-export failed; the meetings were written." : ""}`);
    } catch (e) {
      setError(projectError(e));
    } finally {
      setExporting(null);
    }
  };

  const sync = notes ? syncProviderFor(notes) : null;
  const notesInProject = Boolean(data && notes && notes.startsWith(`${data.root.replace(/\/+$/, "")}/`));
  const notesRel = data && notesInProject && notes ? notes.slice(data.root.replace(/\/+$/, "").length + 1) : null;
  const missingFolders = data?.folders.filter((f) => !f.exists).map((f) => f.name) ?? [];

  return (
    <div className="st-stack">
      <p className="st-hint">{PATHS_TEXT.hint}</p>
      <ErrorText text={error} />
      {data === null && !error ? <p className="st-hint" role="status">Loading the project folders...</p> : null}
      {data ? (
        <>
          <div className="st-row">
            <span className="st-label">Project root</span>
            <span className="st-pre st-grow" title={data.root}>{data.root}</span>
            {action ? <Button disabled={busy !== null} onClick={() => void reveal("")}>{revealLabel(fileManagerLabel())}</Button> : null}
          </div>
          <ul className="st-stack" aria-label="Project folders">
            {data.folders.map((f) => (
              <li key={f.name} className="st-row">
                <span className="st-pre st-grow">{f.name}</span>
                {folderNote(f.name) ? <span className="st-hint">{folderNote(f.name)}</span> : null}
                <span className="st-status" data-tone={f.exists ? "ok" : "warning"}>{f.exists ? PATHS_TEXT.present : PATHS_TEXT.missing}</span>
                {action ? (
                  <Button disabled={busy !== null || !f.exists} onClick={() => void reveal(f.name)}>{revealLabel(fileManagerLabel())}</Button>
                ) : null}
              </li>
            ))}
          </ul>

          <div className="st-stack">
            <span className="st-label">Notes folder</span>
            {notes ? (
              <div className="st-row">
                <span className="st-pre st-grow" title={notes}>{notes}</span>
                {sync ? <span className="st-status" data-tone="ok">{sync}</span> : null}
                {notesInProject && action && notesRel ? <Button disabled={busy !== null} onClick={() => void reveal(notesRel)}>{revealLabel(fileManagerLabel())}</Button> : null}
                <Button onClick={() => shellBus.publish({ type: "goto-section", section: "library" })}>Open Library</Button>
              </div>
            ) : notesError ? <p className="st-error" role="alert">Could not read the notes folder. {notesFolderFailure(notesError.failure, Boolean(data?.isProject))}</p> : <p className="st-hint">No notes folder is configured in this project.</p>}
            <p className="st-hint">The search index is rebuilt from Library.</p>
          </div>

          {host.rebuildProjectFolders ? (
            <div className="st-row">
              <Button disabled={rebuilding} onClick={() => void rebuild()}>{rebuilding ? "Rebuilding…" : "Rebuild missing folders"}</Button>
              <span className="st-hint" role="status">{missingFolders.length ? `Will create: ${missingFolders.join(", ")}.` : "All canonical folders are present."} This never overwrites existing files.</span>
            </div>
          ) : null}
          {host.installProjectSkills ? (
            <div className="st-row">
              <Button disabled={rebuilding} onClick={() => void installSkills()}>Install agent skills</Button>
              <span className="st-hint">Links the agent skills kit into this project, or repairs the links. Safe to run again.</span>
            </div>
          ) : null}
          <div className="st-row">
            <Button disabled={exporting !== null || !data.isProject} onClick={() => void exportProject("data")}>{exporting === "data" ? "Exporting…" : "Export Project Data"}</Button>
            <Button disabled={exporting !== null || !data.isProject} onClick={() => void exportProject("plans")}>{exporting === "plans" ? "Exporting…" : "Export Plans"}</Button>
            <span className="st-hint">{data.isProject ? "Writes this project's meetings and plans into its folders. Export Plans writes only the plans." : "Press Rebuild missing folders first: this folder is not a project yet."}</span>
          </div>
          {exportNotice ? <p className="st-ok" role="status">{exportNotice}</p> : null}
          {rebuilt ? <p className="st-ok" role="status">{rebuilt}</p> : null}
        </>
      ) : null}
    </div>
  );
}
