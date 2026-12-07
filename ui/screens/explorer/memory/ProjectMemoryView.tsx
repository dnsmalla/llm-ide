// Memory viewer: what the assistant has learned about the project and what this chat carries. Mirrors the Mac's
// ProjectMemoryView wording and its explicit prune actions: one project fact, all project facts, or this chat's
// session memory. Fact text is untrusted model output and is always rendered as text (React escapes it).
import { useEffect, useState } from "react";
import { Button, Field, StatusBanner } from "@llmide/ui-kit";
import "../../settings/settings.css"; // the kit's Field and Button styles (as the SSH dialog does)
import type { CoreClient } from "../../settings/core-api.ts";
import {
  clearProjectFacts,
  decideInbox,
  deleteProjectFact,
  handFactProblem,
  loadInbox,
  MAX_HAND_FACT,
  saveProjectFact,
  noteTitle,
  type Inbox,
  type InboxKind,
  factLearned,
  factText,
  forgetSessionMemory,
  loadMemory,
  type MemoryLoad,
  type MemoryTarget,
} from "./memory-model";
import { plural } from "../../../kit/src/format.ts";
import { isImeKey } from "../../../kit/src/ime.ts";

export interface ProjectMemoryViewProps extends MemoryTarget {
  client: CoreClient;
  onClose?: () => void;
}

/** What the body shows: a loaded result, a load in flight, or nothing yet. */
export type MemoryState = { status: "loading" } | { status: "ready"; data: MemoryLoad };

export interface MemoryActions {
  onDeleteFact(fact: string): void;
  onForgetSession(): void;
  /** Change one fact's text (absent: no Edit action). */
  onEditFact?(fact: string, text: string): void;
}

/** One project fact; Edit turns it into a field (kept local, so typing never re-renders the list). */
function FactRow({ fact, stale, busy, actions }: { fact: string; stale: boolean; busy: boolean; actions?: MemoryActions }) {
  const [draft, setDraft] = useState<string | null>(null);
  const learned = factLearned(fact);
  if (draft !== null && actions?.onEditFact) {
    const problem = handFactProblem(draft);
    const save = () => { if (!problem) { actions.onEditFact!(fact, draft); setDraft(null); } };
    return (
      <li className="mem-fact mem-fact-edit">
        <Field label="Edit this fact" hint={problem ?? undefined}>
          <input className="st-input" value={draft} maxLength={MAX_HAND_FACT} autoFocus
            onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !isImeKey(e)) save(); if (e.key === "Escape") setDraft(null); }} />
        </Field>
        <span className="mem-inbox-actions">
          <Button tone="primary" disabled={busy || problem !== null} onClick={save}>Save</Button>
          <Button onClick={() => setDraft(null)}>Cancel</Button>
        </span>
      </li>
    );
  }
  return (
    <li className="mem-fact mem-fact-row">
      <div>
        <span>{factText(fact)}</span>
        {learned && <span className="mem-learned">{`Learned ${learned}`}</span>}
        {stale && <span className="mem-learned" role="note">May be outdated: every file this mentions is gone from the project</span>}
      </div>
      {actions && (
        <span className="mem-inbox-actions">
          {actions.onEditFact && <button type="button" className="mem-link" aria-label={`Edit ${factText(fact)}`} disabled={busy} onClick={() => setDraft(factText(fact))}>Edit</button>}
          <button type="button" className="mem-trash" aria-label={`Forget ${factText(fact)}`} title="Forget this fact" disabled={busy} onClick={() => actions.onDeleteFact(fact)}>×</button>
        </span>
      )}
    </li>
  );
}

/** Add a fact by hand: it is saved to the project memory and recalled in later chats like a learned one. */
export function AddFact({ busy, onAdd }: { busy: boolean; onAdd: (text: string) => void }) {
  const [text, setText] = useState("");
  const problem = text.trim() === "" ? null : handFactProblem(text);
  const add = () => { if (text.trim() && !problem) { onAdd(text); setText(""); } };
  return (
    <div className="mem-add" role="group" aria-label="Add a project fact">
      <Field label="Remember a fact about this project" hint={problem ?? "Recalled in later chats. Never put a password or key here: memory is shared with the project."}>
        <input className="st-input" value={text} maxLength={MAX_HAND_FACT} placeholder="e.g. Run the tests with make test, never npm test."
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") add(); }} />
      </Field>
      <Button tone="primary" disabled={busy || text.trim() === "" || problem !== null} onClick={add}>Add</Button>
    </div>
  );
}

const EMPTY_NO_PROJECT = "Open a project folder (or index a repo) to capture memory.";
const EMPTY_NOTHING = "Nothing remembered yet. The assistant will capture durable facts as you chat about this project.";

export function MemoryBody({ state, busy = false, actions }: { state: MemoryState; busy?: boolean; actions?: MemoryActions }) {
  if (state.status === "loading") return <div className="mem-empty" role="status">Loading memory</div>;
  const { project, projectFailed, session } = state.data;
  const facts = project?.facts ?? [];
  const stale = new Set(project?.stale ?? []);
  const banner = projectFailed ? <StatusBanner severity="error" message="Couldn't load project memory." /> : null;
  if (facts.length === 0 && session.length === 0) {
    // A failed project load says so and nothing else (the empty-state text would claim "nothing learned").
    if (projectFailed) return banner;
    const noProject = (project?.repo ?? null) === null;
    return <>{banner}<div className="mem-empty">{noProject ? EMPTY_NO_PROJECT : EMPTY_NOTHING}</div></>;
  }
  return (
    <>
      {banner}
      <div className="mem-sections">
        {session.length > 0 && (
          <section aria-label="This chat's memory">
            <div className="mem-section-head">
              <div>
                <h3 className="mem-heading">This chat</h3>
                <p className="mem-sub">Decisions and state from this conversation, forgotten with the chat</p>
              </div>
              {actions && <button type="button" className="mem-link danger" disabled={busy} onClick={actions.onForgetSession}>Forget</button>}
            </div>
            <ul className="mem-list" aria-label="Session memory">
              {session.map((f, i) => <li key={`s${i}`} className="mem-fact">{factText(f)}</li>)}
            </ul>
          </section>
        )}
        {facts.length > 0 && (
          <section aria-label="Project memory">
            <div className="mem-section-head">
              <div>
                <h3 className="mem-heading">This project</h3>
                <p className="mem-sub">Durable facts, recalled in every chat about this project</p>
              </div>
            </div>
            <ul className="mem-list" aria-label="Project facts">
              {facts.map((f, i) => <FactRow key={`p${i}:${f}`} fact={f} stale={stale.has(f)} busy={busy} actions={actions} />)}
            </ul>
          </section>
        )}
      </div>
    </>
  );
}

/**
 * Learned knowledge another project brought (a copied self-improvement folder): nothing of it is used until adopted.
 * Lessons and Loop changes are decided on the Loop page, so they are only counted here.
 */
export function InboxSection({ inbox, busy = false, onDecide }: { inbox: Inbox; busy?: boolean; onDecide?: (source: string, kind: InboxKind, key: string, action: "adopt" | "dismiss") => void }) {
  const shown = inbox.sources.filter((s) => s.memory.length + s.notes.length + s.regressions.length + s.lessons + s.changes > 0);
  if (shown.length === 0) return null;
  const buttons = (source: string, kind: InboxKind, key: string, label: string) => onDecide && (
    <span className="mem-inbox-actions">
      <button type="button" className="mem-link" aria-label={`Adopt ${label}`} disabled={busy} onClick={() => onDecide(source, kind, key, "adopt")}>Adopt</button>
      <button type="button" className="mem-link" aria-label={`Dismiss ${label}`} disabled={busy} onClick={() => onDecide(source, kind, key, "dismiss")}>Dismiss</button>
    </span>
  );
  return (
    <div className="mem-sections">
      {shown.map((s) => (
        <section key={s.name} aria-label={`From ${s.projectName}`}>
          <div className="mem-section-head">
            <div>
              <h3 className="mem-heading">{`From ${s.projectName}`}</h3>
              <p className="mem-sub">Learned in another project. Nothing here is used until you adopt it.</p>
            </div>
          </div>
          <ul className="mem-list" aria-label={`Waiting from ${s.projectName}`}>
            {s.memory.map((f) => <li key={`m${f}`} className="mem-fact mem-fact-row"><span>{factText(f)}</span>{buttons(s.name, "memory", f, factText(f))}</li>)}
            {s.notes.map((n) => <li key={`n${n}`} className="mem-fact mem-fact-row"><span>{`Self-Heal note: ${noteTitle(n)}`}</span>{buttons(s.name, "note", n, noteTitle(n))}</li>)}
            {s.regressions.map((r) => <li key={`r${r.file}`} className="mem-fact mem-fact-row"><span>{`Regression check: ${r.title}`}<br /><code>{r.verify}</code></span>{buttons(s.name, "regression", r.file, r.title)}</li>)}
          </ul>
          {s.lessons + s.changes > 0 && <p className="mem-sub">{`${s.lessons} Loop lesson${plural(s.lessons)} and ${s.changes} Loop change${plural(s.changes)} wait on the Loop page.`}</p>}
        </section>
      ))}
    </div>
  );
}

type Confirm = "project" | "session";

export function ProjectMemoryView({ client, repos, workspaceRoot, sessionId, onClose }: ProjectMemoryViewProps) {
  const [state, setState] = useState<MemoryState>({ status: "loading" });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [inbox, setInbox] = useState<Inbox | null>(null);
  // The effect re-runs when the candidates change, not when the array identity does.
  const reposKey = repos.join("\n");
  const sid = (sessionId ?? "").trim();

  useEffect(() => {
    const ac = new AbortController();
    setState({ status: "loading" });
    setActionError(null);
    const target = { repos: reposKey ? reposKey.split("\n") : [], workspaceRoot, sessionId };
    // The inbox first: listing it moves a folder copied from another project aside before memory is read.
    void (target.repos.length > 0 || workspaceRoot ? loadInbox(client, target, ac.signal).catch(() => null) : Promise.resolve(null)).then((ib) => {
      if (ac.signal.aborted) return;
      setInbox(ib);
      return loadMemory(client, target, ac.signal).then(
        (data) => setState({ status: "ready", data }),
        () => { if (!ac.signal.aborted) setState({ status: "ready", data: { project: null, projectFailed: true, session: [] } }); },
      );
    });
    return () => ac.abort();
  }, [client, reposKey, workspaceRoot, sessionId]);

  const ready = state.status === "ready" ? state.data : null;
  const facts = ready?.project?.facts ?? [];
  const setFacts = (next: string[]) => setState((prev) => {
    if (prev.status !== "ready" || !prev.data.project) return prev;
    return { ...prev, data: { ...prev.data, project: { ...prev.data.project, facts: next } } };
  });

  const deleteFact = (fact: string) => {
    const repo = ready?.project?.repo;
    if (!repo || busy) return;
    setBusy(true);
    setActionError(null);
    void deleteProjectFact(client, { workspaceRoot }, repo, fact).then(setFacts).catch(() => {
      setActionError("Couldn't update project memory.");
    }).finally(() => setBusy(false));
  };

  // The core answers with every fact after the write, and says why it refused (too short, a secret).
  const saveFact = (text: string, replace?: string) => {
    const repo = ready?.project?.repo;
    if (!repo || busy) return;
    setBusy(true);
    setActionError(null);
    void saveProjectFact(client, { workspaceRoot }, repo, text, replace).then(setFacts).catch((e: unknown) => {
      setActionError(`Couldn't save the fact${e instanceof Error && e.message ? `: ${e.message}` : "."}`);
    }).finally(() => setBusy(false));
  };

  const clearAll = () => {
    const repo = ready?.project?.repo;
    setConfirm(null);
    if (!repo || busy) return;
    setBusy(true);
    setActionError(null);
    void clearProjectFacts(client, { workspaceRoot }, repo).then(setFacts).catch(() => {
      setActionError("Couldn't clear project memory.");
    }).finally(() => setBusy(false));
  };

  const decide = (source: string, kind: InboxKind, key: string, action: "adopt" | "dismiss") => {
    const repo = inbox?.repo;
    if (!repo || busy) return;
    setBusy(true);
    setActionError(null);
    void decideInbox(client, { workspaceRoot }, repo, { source, kind, key, action }).then(async (next) => {
      setInbox(next);
      // An adopted fact is now project memory: show it.
      if (kind === "memory" && action === "adopt") setState({ status: "ready", data: await loadMemory(client, { repos: reposKey ? reposKey.split("\n") : [], workspaceRoot, sessionId }) });
    }).catch(() => {
      setActionError("Couldn't update the inbox. Reopen Memory to see what is still waiting.");
    }).finally(() => setBusy(false));
  };

  const forgetSession = () => {
    setConfirm(null);
    if (!sid || busy) return;
    setBusy(true);
    setActionError(null);
    void forgetSessionMemory(client, sid).then(() => {
      setState((prev) => (prev.status === "ready" ? { ...prev, data: { ...prev.data, session: [] } } : prev));
    }).catch(() => {
      setActionError("Couldn't forget this chat's memory.");
    }).finally(() => setBusy(false));
  };

  return (
    <section className="mem-root" aria-label="Memory">
      <header className="mem-head">
        <div>
          <h2 className="mem-title">Memory</h2>
          <p className="mem-sub">What the assistant has learned about this project, and in this chat</p>
        </div>
        <div className="mem-head-actions">
          {facts.length > 0 && <button type="button" className="mem-link danger" disabled={busy} onClick={() => setConfirm("project")}>Clear all</button>}
          {onClose && <button type="button" className="ex-tool" aria-label="Close memory" onClick={onClose}>Close</button>}
        </div>
      </header>
      {actionError && <StatusBanner severity="error" message={actionError} />}
      <MemoryBody state={state} busy={busy} actions={{ onDeleteFact: deleteFact, onForgetSession: () => setConfirm("session"), onEditFact: (fact, text) => saveFact(text, fact) }} />
      {ready?.project?.repo ? <AddFact busy={busy} onAdd={(text) => saveFact(text)} /> : null}
      {inbox && <InboxSection inbox={inbox} busy={busy} onDecide={decide} />}
      {confirm && (
        <div className="mem-confirm" role="alertdialog" aria-label={confirm === "project" ? "Clear all project memory?" : "Forget this chat's memory?"}>
          <strong>{confirm === "project" ? "Clear all project memory?" : "Forget this chat's memory?"}</strong>
          <p>{confirm === "project"
            ? "Every fact the assistant has learned about this project is deleted, and later chats will no longer recall them. This can't be undone."
            : "Everything this chat's memory holds is deleted. This can't be undone."}</p>
          <div className="mem-confirm-actions">
            <button type="button" className="mem-link danger" disabled={busy} onClick={confirm === "project" ? clearAll : forgetSession}>{confirm === "project" ? "Clear all" : "Forget"}</button>
            <button type="button" className="mem-link" onClick={() => setConfirm(null)}>Cancel</button>
          </div>
        </div>
      )}
    </section>
  );
}
