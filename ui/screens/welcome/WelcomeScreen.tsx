import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { FolderIcon, ChatIcon, CodeIcon, InfoIcon, PlusIcon, TerminalIcon } from "@llmide/ui-kit";
import type { ProjectInfo, RecentEntry, RecentList } from "../shell/host";
import { safeText } from "../shell/safe-text";
import { openedAgo } from "../shell/relative-time";
import { missingRecents, NAME_MAX, PROJECT_EXPLAINER, repoProjectName, validateProjectName } from "./model";
import type { RepoProvider } from "../settings/repo-config";
import { GuideDialog } from "./HelpGuide";
import { SshWelcome, type WelcomeSsh } from "./SshWelcome.tsx";

export { GuideDialog };

/** What the Welcome page needs from the shell. Every function is host- or core-backed in the app and a fake in tests. */
export interface WelcomeActions {
  createProject(name: string): Promise<ProjectInfo | null>;
  /** Both resolve false when the user chose to stay in the open project (unsaved work): Welcome then stays put. */
  openFolder(): Promise<boolean | void>;
  openRecent(openIndex: number): Promise<boolean | void>;
  forgetRecent(entry: RecentEntry): Promise<void>;
  closeProject(): Promise<unknown>;
  /** Switch to the project home after a project was opened or created. */
  goHome(): void;
  /**
   * Starts a project from a GitHub/GitLab repository: the folder dialog, then the clone into its code/ folder. Null when
   * the dialog was cancelled. Absent where it cannot run (the step is then not offered).
   */
  createFromRepo?(req: { provider: RepoProvider; url: string; token: string }): Promise<ProjectInfo | null>;
}

export interface WelcomeProps {
  project: ProjectInfo | null;
  recent: RecentList;
  /** Last store error (host text, untrusted). */
  error: string | null;
  actions: WelcomeActions;
  /** Bumps when something asks for the New project form (a "New project" button elsewhere). */
  focusNew?: number;
  /** Guide dialog initially open (tests). */
  guideOpen?: boolean;
  /** Bumps when something asks for the guide (the account menu's "Help & Guide"). */
  guideSignal?: number;
  /** The SSH connect dialog and recent servers talk to the host through this; without it they show no servers. */
  ssh?: WelcomeSsh;
  /** ssh mode: the server home page, shown in place of the local Welcome content (the local actions are refused there). */
  serverHome?: ReactNode;
}

const dateless = (s: string, max: number) => safeText(s, max);

function RecentRow({ entry, busy, onOpen, onForget }: { entry: RecentEntry; busy: boolean; onOpen: () => void; onForget: () => void }) {
  const name = dateless(entry.name, 60) || "project";
  const ok = entry.status === "ok";
  const reason = ok ? null : dateless(entry.reason ?? "This folder cannot be opened.", 160);
  // "" when the entry has no time (stored before times were kept) or the time does not parse: then nothing shows.
  const ago = openedAgo(entry.openedAt);
  return (
    <li className="wc-recent" data-status={entry.status}>
      <button type="button" className="wc-recent-open" disabled={!ok || busy} aria-disabled={!ok || busy} onClick={onOpen} title={ok ? `Open ${name}` : (reason ?? undefined)}>
        <span className="wc-recent-icon" aria-hidden="true"><FolderIcon /></span>
        <span className="wc-recent-text">
          <span className="wc-recent-name">{name}</span>
          <span className="wc-recent-path" title={dateless(entry.root, 400)}>{dateless(entry.root, 300)}</span>
          {reason && <span className="wc-recent-reason" role="note">{reason}</span>}
        </span>
        {ago && <span className="wc-recent-ago" title={`Last opened ${ago}`}>{ago}</span>}
      </button>
      <button type="button" className="sh-button wc-forget" disabled={busy} aria-label={`Remove ${name} from the recent list. Your files are not deleted.`} title="Remove from this list. Your files are not deleted." onClick={onForget}>
        Forget
      </button>
    </li>
  );
}

export function WelcomeScreen({ project, recent, error, actions, focusNew = 0, guideOpen = false, guideSignal = 0, ssh, serverHome }: WelcomeProps) {
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"create" | "open" | "repo" | null>(null);
  // No project open: the first step is a GitHub/GitLab repository; "Other ways to start" shows the local options.
  const [otherWays, setOtherWays] = useState(false);
  const [provider, setProvider] = useState<RepoProvider>("github");
  const [repoUrl, setRepoUrl] = useState("");
  const [repoToken, setRepoToken] = useState("");
  const [repoError, setRepoError] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [guide, setGuide] = useState(guideOpen);
  const [resetDismissed, setResetDismissed] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  useEffect(() => {
    if (focusNew > 0) { setOtherWays(true); nameInput.current?.focus(); }
  }, [focusNew]);
  useEffect(() => {
    if (guideSignal > 0) setGuide(true);
  }, [guideSignal]);

  const run = async (kind: "create" | "open" | "repo", fn: () => Promise<boolean>) => {
    setBusy(kind);
    setLocalError(null);
    try {
      if (await fn()) actions.goHome();
    } catch (e) {
      if (alive.current) setLocalError(safeText(e instanceof Error ? e.message : String(e), 240));
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const onCreate = (e: FormEvent) => {
    e.preventDefault();
    const check = validateProjectName(name);
    if (!check.ok) {
      setNameError(check.error);
      nameInput.current?.focus();
      return;
    }
    setNameError(null);
    void run("create", async () => (await actions.createProject(check.name)) !== null);
  };

  // The local options live behind "other ways": open that view, then bring the asked-for card into reach.
  const startLocal = () => { setOtherWays(true); requestAnimationFrame(() => nameInput.current?.focus()); };
  const showServer = () => {
    setOtherWays(true);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(".wc-ssh-card")?.scrollIntoView({ behavior: "smooth", block: "center" }));
  };

  const onCreateFromRepo = (e: FormEvent) => {
    e.preventDefault();
    const check = repoProjectName(repoUrl, provider);
    if (!check.ok) { setRepoError(check.error); return; }
    setRepoError(null);
    const from = actions.createFromRepo;
    if (!from) return;
    void run("repo", async () => {
      const created = await from({ provider, url: repoUrl.trim(), token: repoToken.trim() });
      if (created) setRepoToken("");
      return created !== null;
    });
  };

  // Hooks are all above this point: the server page replaces the local content without changing the hook order.
  if (serverHome !== undefined) {
    return (
      <div className="wc" data-testid="welcome">
        <div className="wc-inner">{serverHome}</div>
      </div>
    );
  }

  const shownError = localError ?? (error ? safeText(error, 240) : null);
  const disabled = busy !== null;
  const missing = missingRecents(recent.entries);
  const forgetMissing = async () => {
    try {
      for (const e of missing) await actions.forgetRecent(e);
    } catch (err) {
      setLocalError(safeText(err instanceof Error ? err.message : String(err), 240));
    }
  };
  const recentsList = (
      <section className="wc-recents" aria-labelledby="wc-recent-title">
        <div className="wc-recents-head">
          <h2 id="wc-recent-title" className="wc-eyebrow">Recent projects</h2>
          <span className="wc-muted">{recent.entries.length}</span>
          {missing.length > 0 && (
            <button type="button" className="sh-button wc-forget-missing" disabled={disabled} title="Remove every project whose folder is gone from this list. No files are deleted." onClick={() => void forgetMissing()}>
              Remove missing ({missing.length})
            </button>
          )}
        </div>
        {recent.entries.length === 0 ? (
          <p className="wc-text wc-muted">No recent projects yet.</p>
        ) : (
          <ul className="wc-recent-list">
            {recent.entries.map((e) => (
              <RecentRow key={`${e.storedIndex}:${e.root}`} entry={e} busy={disabled}
                onOpen={() => e.openIndex !== null && void run("open", async () => (await actions.openRecent(e.openIndex!)) !== false)}
                onForget={() => void actions.forgetRecent(e).catch((err: unknown) => setLocalError(safeText(err instanceof Error ? err.message : String(err), 240)))} />
            ))}
          </ul>
        )}
      </section>
  );
  const repoFirst = !project && !otherWays && actions.createFromRepo !== undefined;
  return (
    <div className="wc" data-testid="welcome">
      <div className="wc-inner">
        <header className="wc-hero">
          <span className="wc-logo" aria-hidden="true"><ChatIcon /></span>
          <h1 className="wc-h1">LLM-IDE</h1>
          <p className="wc-lead">Meeting intelligence and project control. Each project lives in its own folder: meetings, notes, plans and code, side by side.</p>
          <div className="wc-hero-actions" role="group" aria-label="Ways to start">
            {repoFirst ? (
              <>
                <button type="button" className="wc-action" disabled={disabled} onClick={startLocal}><PlusIcon /><span>New local project</span></button>
                <button type="button" className="wc-action" disabled={disabled} onClick={() => void run("open", async () => (await actions.openFolder()) !== false)}><FolderIcon /><span>{busy === "open" ? "Opening…" : "Open a folder…"}</span></button>
                <button type="button" className="wc-action" disabled={disabled} onClick={showServer}><TerminalIcon /><span>Connect to a server</span></button>
              </>
            ) : !project && actions.createFromRepo ? (
              <button type="button" className="wc-action wc-action-primary" disabled={disabled} onClick={() => setOtherWays(false)}><CodeIcon /><span>From GitHub or GitLab</span></button>
            ) : null}
            <button type="button" className="wc-action wc-action-quiet" onClick={() => setGuide(true)}><InfoIcon /><span>Guide</span></button>
          </div>
        </header>

        {recent.reset && !resetDismissed && (
          <div className="wc-banner" role="status" data-kind="reset">
            <div>
              <strong>The recent-projects list was reset</strong>
              <p className="wc-text">The saved list could not be read, so it was ignored. Your project folders are untouched: reopen them with Open existing project.</p>
            </div>
            <button type="button" className="sh-button" onClick={() => setResetDismissed(true)}>Dismiss</button>
          </div>
        )}
        {shownError && <div className="wc-banner" role="alert" data-kind="error"><p className="wc-text">{shownError}</p></div>}

        {project && (
          <section className="wc-current" aria-label="Current project">
            <div className="wc-current-text">
              <span className="wc-eyebrow">Current project</span>
              <strong className="wc-recent-name">{safeText(project.name, 60)}</strong>
              <span className="wc-recent-path" title={safeText(project.root, 400)}>{safeText(project.root, 300)}</span>
            </div>
            <div className="wc-current-actions">
              <button type="button" className="sh-button sh-button-primary" onClick={() => actions.goHome()}>Continue</button>
              <button type="button" className="sh-button" disabled={disabled} title="Close the project. Nothing is deleted." onClick={() => void run("open", async () => { await actions.closeProject(); return false; })}>Close project</button>
            </div>
          </section>
        )}

        {repoFirst ? (
          <form className="wc-card wc-card-create wc-card-repo" onSubmit={onCreateFromRepo} aria-labelledby="wc-repo-title" aria-busy={busy === "repo"} noValidate>
            <span className="wc-card-kicker">Start from a repository</span>
            <h2 id="wc-repo-title" className="wc-h2">Add a project from GitHub or GitLab</h2>
            <p className="wc-text wc-muted">Choose where the project should live. LLM-IDE creates the folder, clones the repository into its code/ folder and opens it.</p>
            <div className="wc-provider" role="radiogroup" aria-label="Provider">
              {(["github", "gitlab"] as const).map((p) => (
                <label key={p} className="wc-provider-option">
                  <input type="radio" name="repoProvider" value={p} checked={provider === p} disabled={disabled} onChange={() => setProvider(p)} />
                  {p === "github" ? "GitHub" : "GitLab"}
                </label>
              ))}
            </div>
            <label className="sh-field">
              <span>Repository</span>
              <input name="repoUrl" type="text" value={repoUrl} maxLength={500} autoComplete="off" spellCheck={false} disabled={disabled}
                aria-invalid={repoError ? true : undefined} aria-describedby={repoError ? "wc-repo-error" : undefined}
                onChange={(e) => { setRepoUrl(e.target.value); if (repoError) setRepoError(null); }} placeholder={provider === "github" ? "owner/repo or https://github.com/owner/repo" : "group/project or https://gitlab.com/group/project"} />
            </label>
            <label className="sh-field">
              <span>Access token (private repositories only)</span>
              <input name="repoToken" type="password" value={repoToken} autoComplete="off" spellCheck={false} disabled={disabled} onChange={(e) => setRepoToken(e.target.value)} />
            </label>
            <p className="wc-open-hint">The token is used for this clone only. To keep it, save it in Settings → Repositories.</p>
            {repoError && <div id="wc-repo-error" role="alert" className="sh-form-error">{repoError}</div>}
            <button type="submit" className="sh-button sh-button-primary" disabled={disabled}>{busy === "repo" ? "Cloning…" : "Choose location and clone…"}</button>
          </form>
        ) : <>
        <div className="wc-cards wc-cards-three">
          <form className="wc-card wc-card-create" onSubmit={onCreate} aria-labelledby="wc-new-title" aria-busy={busy === "create"} noValidate>
            <span className="wc-card-kicker">Start fresh</span>
            <h2 id="wc-new-title" className="wc-h2">New project</h2>
            <p className="wc-text wc-muted">Name it, then choose where it should live. LLM-IDE creates the folder and sets up the workspace in it.</p>
            <label className="sh-field">
              <span>Project name</span>
              <input ref={nameInput} name="projectName" type="text" value={name} maxLength={NAME_MAX + 20} autoComplete="off" spellCheck={false} disabled={disabled}
                aria-invalid={nameError ? true : undefined} aria-describedby={nameError ? "wc-name-error" : undefined}
                onChange={(e) => { setName(e.target.value); if (nameError) setNameError(null); }} placeholder="My project" />
            </label>
            {nameError && <div id="wc-name-error" role="alert" className="sh-form-error">{nameError}</div>}
            <button type="submit" className="sh-button sh-button-primary" disabled={disabled}>{busy === "create" ? "Creating…" : "Choose location…"}</button>
          </form>

          <section className="wc-card wc-card-open" aria-labelledby="wc-open-title">
            <span className="wc-card-kicker">Continue</span>
            <h2 id="wc-open-title" className="wc-h2">Open existing project</h2>
            <p className="wc-text wc-muted">Resume an LLM-IDE project, or adopt a folder you have already, such as a cloned repository.</p>
            <p className="wc-open-hint">Choose the project folder itself, not its parent.</p>
            <button type="button" className="sh-button sh-button-primary" disabled={disabled} onClick={() => void run("open", async () => (await actions.openFolder()) !== false)}>
              {busy === "open" ? "Opening…" : "Open folder…"}
            </button>
          </section>

          <SshWelcome ssh={ssh} />
        </div>

        <aside className="wc-explainer" aria-label="What is a project">
          <strong>What counts as a project folder?</strong>
          <p className="wc-text wc-muted">{PROJECT_EXPLAINER}</p>
        </aside>
        </>}

        {recentsList}

      </div>
      {guide && <GuideDialog onClose={() => setGuide(false)} />}
    </div>
  );
}
