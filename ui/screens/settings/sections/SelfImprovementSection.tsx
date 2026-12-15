import { useCallback, useMemo, useState } from "react";
import { createHostFs } from "../../explorer/fs.ts";
import { formatBytes } from "../../../kit/src/format.ts";
import { AddFact } from "../../explorer/memory/ProjectMemoryView.tsx";
import { saveProjectFact } from "../../explorer/memory/memory-model.ts";
import { call } from "../core-api.ts";
import { loadLoops } from "#loop-core/store.ts";
import { shellBus } from "../../shell/bus";
import { fileManagerLabel, projectError } from "../project-model.ts";
import { useEnv, useRefreshOnFocus } from "../context.tsx";
import { inSshMode } from "../../shell/host.ts";
import { COPY_SERVER_PATH_LABEL, fileManagerActionFor } from "../../shell/server-path.ts";
import { Button, ErrorText, Field, Form, NeedsHost } from "../ui.tsx";
import { MAX_CHECK_COMMAND, MAX_CHECK_TITLE, addRegressionCheck, checkProblem, loadFolder, readCheckDraft, updateRegressionCheck, type CheckDraft, type SiFolder } from "../self-improvement-model.ts";

/** The newest Regression report under llm-doc/regression, if any, with its frontmatter status. */
async function latestReportFor(fs: ReturnType<typeof createHostFs>): Promise<{ path: string; status: string } | null> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 3) return;
    let entries: Awaited<ReturnType<typeof fs.list>>["entries"] = [];
    try { entries = (await fs.list(dir)).entries; } catch { return; }
    for (const e of entries) {
      if (e.kind === "dir") await walk(e.path, depth + 1);
      else if (e.name === "run.md") found.push(e.path);
    }
  };
  await walk("llm-doc/regression", 0);
  const path = found.sort().at(-1);
  if (!path) return null;
  let status = "";
  try {
    const r = await fs.read(path, 200_000);
    status = r.status === "ok" && typeof r.text === "string" ? /^status:\s*(.+)$/m.exec(r.text)?.[1]?.trim() ?? "" : "";
  } catch { /* the report path is still useful */ }
  return { path, status };
}

const EMPTY_DRAFT: CheckDraft = { title: "", verify: "", why: "" };

/**
 * The project's `system/self-improvement/` folder: each learned file, Show in Finder, and the two hand additions
 * (a memory fact, a Loop regression check). Lessons, changes and Self-Heal notes are written by their own flows.
 */
export default function SelfImprovementSection() {
  const { host, client } = useEnv();
  const fs = useMemo(() => createHostFs(), []);
  const [root, setRoot] = useState<string | null>(null);
  const [data, setData] = useState<SiFolder | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<CheckDraft>(EMPTY_DRAFT);
  const [editing, setEditing] = useState<string | null>(null);
  const [removeCheck, setRemoveCheck] = useState<string | null>(null);
  const [latestReport, setLatestReport] = useState<{ path: string; status: string } | null>(null);

  const load = useCallback(() => {
    host.projectMemory?.().then(async (m) => {
      setRoot(m.root);
      setData(await loadFolder(fs));
      setLatestReport(await latestReportFor(fs).catch(() => null));
      setError(null);
    }).catch((e) => { setData(null); setError(projectError(e)); }); // also a throw from loadFolder, not only projectMemory
  }, [host, fs]);
  useRefreshOnFocus(load);

  if (!host.projectMemory) return <NeedsHost what="The self-improvement folder" />;

  const ssh = inSshMode();
  const revealPath = host.revealPath;
  const action = fileManagerActionFor(ssh, root, revealPath ? (rel) => revealPath.call(host, rel) : undefined);
  const revealLabel = ssh ? COPY_SERVER_PATH_LABEL : fileManagerLabel();

  const run = async (work: () => Promise<string | null>) => {
    setBusy(true); setError(null); setNotice(null);
    try { setNotice(await work()); load(); } catch (e) { setError(e instanceof Error ? e.message : projectError(e)); } finally { setBusy(false); }
  };
  const addFact = (text: string) => void run(async () => {
    if (!root) throw new Error("Open a project first.");
    await saveProjectFact(client, { workspaceRoot: root }, root, text);
    return "Saved to project memory.";
  });
  const claim = () => (root ? call(client, "POST", "/kb/agent/self-improvement/claim", { workspaceRoot: root }) : Promise.resolve());
  const saveCheck = () => void run(async () => {
    if (editing) {
      await updateRegressionCheck(fs, editing, draft);
      const path = editing;
      setEditing(null);
      setDraft(EMPTY_DRAFT);
      return `Updated ${path}. The next Regression run reads the new command.`;
    }
    const path = await addRegressionCheck(fs, draft, claim);
    setDraft(EMPTY_DRAFT);
    return `Added ${path}. The Loop asks you to approve its command before the next Regression step runs it.`;
  });
  const editCheck = (path: string) => void run(async () => {
    setDraft(await readCheckDraft(fs, path));
    setEditing(path);
    setRemoveCheck(null);
    return null;
  });
  const removeCheckNow = (path: string) => void run(async () => {
    await fs.remove(path);
    if (editing === path) { setEditing(null); setDraft(EMPTY_DRAFT); }
    setRemoveCheck(null);
    return `Moved ${path} to the Trash.`;
  });
  const runRegression = () => void run(async () => {
    const loaded = await loadLoops(fs);
    if (loaded.kind !== "ok") throw new Error("The loop file could not be read.");
    const target = loaded.store.loops.find((l) => l.defaultKey === "regression")
      ?? loaded.store.loops.find((l) => l.config.stages.some((s) => s.kind === "regressionSweep"));
    if (!target) throw new Error("No Regression loop exists in this project. Create one on the Loop page first.");
    shellBus.publish({ type: "run-loop", loopId: target.id });
    return `Started “${target.name}”. Its progress shows on the Loop page.`;
  });
  const reveal = (rel: string) => void run(async () => { await action?.run(rel); return null; });
  const problem = draft.title || draft.verify ? checkProblem(draft) : null;

  return (
    <div className="st-stack">
      <p className="st-hint">What this project learned, in <span className="st-pre">system/self-improvement/</span>. Copy the folder into another repository and that repository offers each item for review.</p>
      <ErrorText text={error} />
      {notice ? <p className="st-hint" role="status">{notice}</p> : null}
      {data === null && !error ? <p className="st-hint" role="status">Loading...</p> : null}
      {data ? (
        <>
          <p className="st-label">Files that can live in this folder. A missing one is created by its own flow, not by opening Settings.</p>
          <ul className="st-stack" aria-label="Self-improvement files">
            {data.files.map((f) => (
              <li key={f.name} className="st-row">
                <span className="st-grow"><span className="st-pre">{f.name}</span><br /><span className="st-hint">{f.what}</span></span>
                {/* The status must stay visible when "hide help" hides st-hint; otherwise the list looks like files that exist. */}
                <span className="st-label">{!f.exists ? "not created yet" : f.name === "regressions" ? `${data.checks.length} check(s)` : formatBytes(f.sizeBytes)}</span>
                {f.exists && action ? <Button disabled={busy} onClick={() => reveal(f.path)}>{revealLabel}</Button> : null}
              </li>
            ))}
          </ul>
          <AddFact busy={busy || !root} onAdd={addFact} />
          <div className="st-stack" role="group" aria-label={editing ? "Edit a regression check" : "Add a regression check"}>
            <div className="st-row">
              <span className="st-label st-grow">Regression checks</span>
              <Button disabled={busy} onClick={runRegression}>{busy ? "Starting…" : "Run Regression"}</Button>
              <Button onClick={() => shellBus.publish({ type: "goto-section", section: "loop" })}>Open Loop</Button>
            </div>
            {latestReport ? (
              <p className="st-note">Latest Regression report: {latestReport.status || "report"} · <Button onClick={() => shellBus.publish({ type: "open-file", path: latestReport.path })}>Open report</Button></p>
            ) : <p className="st-hint">No Regression run report yet. Open Loop and run the Regression loop to check every saved file.</p>}
            {data.checks.length > 0 ? (
              <ul className="st-stack" aria-label="Regression checks">
                {data.checks.map((c) => (
                  <li key={c.path} className="st-row">
                    <span className="st-grow">{c.title}<br /><span className="st-pre st-hint">{c.verify}</span></span>
                    {action ? <Button disabled={busy} onClick={() => reveal(c.path)}>{revealLabel}</Button> : null}
                    <Button disabled={busy} onClick={() => editCheck(c.path)}>Edit</Button>
                    {removeCheck === c.path ? <>
                      <Button tone="danger" disabled={busy} onClick={() => removeCheckNow(c.path)}>Move to Trash</Button>
                      <Button disabled={busy} onClick={() => setRemoveCheck(null)}>Cancel</Button>
                    </> : <Button tone="danger" disabled={busy} onClick={() => setRemoveCheck(c.path)}>Remove</Button>}
                  </li>
                ))}
              </ul>
            ) : <p className="st-hint">None yet. Add one when you fix something that must stay fixed.</p>}
            {editing ? <p className="st-note">Editing <span className="st-pre">{editing}</span>. Saving replaces the command in this file.</p> : null}
            <Form onSubmit={saveCheck}>
              <Field label="Check name">
                <input className="st-input" value={draft.title} maxLength={MAX_CHECK_TITLE} placeholder="e.g. Login keeps the session after a restart"
                  onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
              </Field>
              <Field label="Command" hint={problem ?? "Runs in the project folder. It must exit 0 while the behaviour still works."}>
                <input className="st-input st-pre" value={draft.verify} maxLength={MAX_CHECK_COMMAND} placeholder="e.g. npm test -- --test-name-pattern=session"
                  onChange={(e) => setDraft({ ...draft, verify: e.target.value })} />
              </Field>
              <Field label="Why it matters (optional)">
                <input className="st-input" value={draft.why} maxLength={500} onChange={(e) => setDraft({ ...draft, why: e.target.value })} />
              </Field>
              <div className="st-row">
                <Button type="submit" tone="primary" disabled={busy || !draft.title || !draft.verify || problem !== null}>{editing ? "Save check" : "Add regression check"}</Button>
                {editing ? <Button disabled={busy} onClick={() => { setEditing(null); setDraft(EMPTY_DRAFT); }}>Cancel</Button> : null}
              </div>
            </Form>
          </div>
        </>
      ) : null}
    </div>
  );
}
