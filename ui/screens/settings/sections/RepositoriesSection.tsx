import { useCallback, useEffect, useRef, useState } from "react";
import { shellBus } from "../../shell/bus";
import { inRemoteMode, inSshMode, invokeHost, isHostAvailable } from "../../shell/host.ts";
import { decodePrefsView } from "../../shell/host-prefs.ts";
import { call } from "../core-api.ts";
import { decodeSecretNames } from "../decoders.ts";
import { cloneError, codeDirOf } from "../project-model.ts";
import { useEnv, useRefreshOnFocus } from "../context.tsx";
import {
  REPO_OP_GROUPS,
  REPO_PROVIDERS,
  addSavedRepo,
  applyCloneResult,
  cloneDestinationOf,
  credentialHostOf,
  gitCredentialStatus,
  type GitCredentialOutcome,
  normalizeBase,
  pushOffOf,
  reconcilePushOff,
  withPushOff,
  readRepoConfig,
  removeSavedRepo,
  repoTitle,
  resolveCloneGrant,
  setActiveRepo,
  setPrimary,
  shouldProvision,
  toggleAllowedOp,
  updateSavedRepo,
  validateRepoUrl,
  writeRepoConfig,
  type RepoConfig,
  type RepoProvider,
  type SavedRepo,
} from "../repo-config.ts";
import { REPOS_TEXT, sourcesError } from "../sources-model.ts";
import { repoKeyOf } from "../../../kit/src/repo.ts";
import { cliLoginNoteOf, type CliLoginNote } from "../cli-login-note.ts";
import { forgetFacts, sshServerName, tokenPageUrl, type TokenFacts } from "../repo-token-help.ts";
import { Button, ErrorText, Form, Panels } from "../ui.tsx";
import { CliSetupRow } from "./CliSetupRow.tsx";
import { SshTokenNote, TokenCheckResult, TokenPermissionsBox } from "./TokenHelp.tsx";
import { plural } from "../../../kit/src/format.ts";

// "Pull / Re-sync" is hidden: nothing reads the "sync" operation yet. Stored configs still decode it.
const CHECK_URL_HINT = "Enter a valid GitLab instance URL first";
const VISIBLE_OP_GROUPS = REPO_OP_GROUPS.map((g) => ({ ...g, ops: g.ops.filter((o) => o.id !== "sync") })).filter((g) => g.ops.length > 0);

/**
 * The Mac's Repositories settings card: GitLab / GitHub tabs, a write-only access token per provider, the
 * per-provider automation allow-list, and the saved repositories. Everything except the token is local app config
 * (the Mac uses AppConfig); tokens go to the core vault and are never rendered back, only their names.
 *
 * Tokens are stored write-only in the core vault; Check token verifies the saved one through the core. In local mode
 * Save / Clear token also write / erase the machine's git credential (via the host), so git clone, pull and push work
 * after a restart. Clone goes through the host.
 * The remaining gaps (pull/re-sync, the Mac's resolve step) are stated in the card.
 */
export default function RepositoriesSection() {
  const { client, host } = useEnv();
  const [cfg, setCfg] = useState<RepoConfig>(() => readRepoConfig());
  const [tab, setTab] = useState<RepoProvider>("gitlab");
  const [secrets, setSecrets] = useState<Set<string> | null>(null);
  // A failed token-name read is not "no token": say so instead of showing an empty state.
  const [secretsError, setSecretsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  // What the core did with the command-line tool on the last Save / Clear token (null: nothing to say).
  const [cliNote, setCliNote] = useState<CliLoginNote | null>(null);
  // Bumped after a token save or clear: the glab / gh row reads its status again.
  const [cliRefresh, setCliRefresh] = useState(0);
  const [draft, setDraft] = useState("");
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  // What the last Check token said, per provider. Kept while switching tabs; forgotten when that provider's token is
  // saved or cleared, or its GitLab instance URL changes, because then it no longer describes the saved token.
  const [facts, setFacts] = useState<Record<RepoProvider, TokenFacts | null>>({ gitlab: null, github: null });
  // Tokens saved in this session are also kept in memory because the vault never returns them; they make Clone one
  // click even where git has no stored credential (SSH mode, no credential helper).
  const [memoryTokens, setMemoryTokens] = useState<Record<RepoProvider, string | null>>({ gitlab: null, github: null });
  const [cloneFor, setCloneFor] = useState<string | null>(null);
  const [cloneToken, setCloneToken] = useState("");
  const [cloning, setCloning] = useState<string | null>(null);
  const [cloneNotice, setCloneNotice] = useState<string | null>(null);
  // Keyed by owner/repo, not by saved-repo id: a corrected URL is a new repository and must still import.
  const imported = useRef(new Set<string>());

  // The project's own code/ path (Settings → Paths); saved repos default their clone destination here.
  const [codeDir, setCodeDir] = useState<string | null>(null);
  const [projectOpen, setProjectOpen] = useState(false);

  // The latest config, so edits after an await (clone, retry) build on it, and side effects stay out of setState.
  const cfgRef = useRef(cfg);
  const pushQueue = useRef<Promise<unknown>>(Promise.resolve());
  const apply = (next: RepoConfig) => {
    cfgRef.current = next;
    writeRepoConfig(next);
    setCfg(next);
  };
  const edit = (fn: (c: RepoConfig) => RepoConfig) => {
    const prev = cfgRef.current;
    const next = fn(prev);
    if (next === prev) return;
    apply(next);
    const pushOff = pushOffOf(next);
    const before = pushOffOf(prev);
    if (pushOff.join() === before.join()) return;
    // The core enforces Push, so its answer decides: sent in order, and a refused change is put back on the screen.
    pushQueue.current = pushQueue.current.then(
      () => call(client, "PUT", "/auth/me/prefs", { pushOff }),
    ).catch((e) => {
      apply(withPushOff(cfgRef.current, before));
      setError(`Push setting not applied: ${sourcesError(e)}`);
    });
  };
  // Opening the card merges this copy with the core's push-off list (add-only), so the boxes show what is enforced.
  useEffect(() => {
    let live = true;
    void reconcilePushOff(() => call(client, "GET", "/auth/me/prefs"), (body) => call(client, "PUT", "/auth/me/prefs", body)).then(
      (off) => { if (live && off.join() !== pushOffOf(cfgRef.current).join()) apply(withPushOff(cfgRef.current, off)); },
      () => undefined,
    );
    return () => { live = false; };
  }, [client]);

  const loadSecrets = useCallback(() => {
    call(client, "GET", "/auth/me/secrets").then(
      (b) => {
        try {
          setSecrets(new Set(decodeSecretNames(b)));
          setSecretsError(null);
          setError(null);
        } catch (e) {
          setSecretsError(`Could not read saved tokens: ${sourcesError(e)}`);
        }
      },
      (e) => {
        setSecretsError(`Could not read saved tokens: ${sourcesError(e)}`);
      },
    );
  }, [client]);
  useRefreshOnFocus(loadSecrets);

  useEffect(() => {
    host.projectPaths?.().then(
      (p) => { setCodeDir(codeDirOf(p)); setProjectOpen(true); },
      () => { setCodeDir(null); setProjectOpen(false); },
    );
  }, [host]);

  const provider = REPO_PROVIDERS.find((p) => p.id === tab)!;
  const connected = secrets?.has(provider.tokenKey) ?? false;
  const gitlabHost = hostOf(cfg.gitlabBaseUrl);
  const checkSupported = provider.id === "github" || (gitlabHost !== "" && /^https:\/\//i.test(normalizeBase(cfg.gitlabBaseUrl)));
  const both = (secrets?.has("gitlab.token") ?? false) && (secrets?.has("github.token") ?? false);
  const saved = cfg.saved[provider.id];
  const ops = cfg.operations[provider.id];

  const tokenHost = provider.id === "gitlab" ? credentialHostOf(normalizeBase(cfg.gitlabBaseUrl)) ?? "your GitLab server" : "github.com";
  const gitArgs = { provider: provider.id, ...(provider.id === "gitlab" ? { baseUrl: normalizeBase(cfg.gitlabBaseUrl) } : {}) };

  // Best effort: the vault save already succeeded, so a git failure is reported as a warning, never thrown.
  const storeGitCredential = async (token: string): Promise<GitCredentialOutcome> => {
    if (!host.saveGitCredential || inRemoteMode()) return null;
    try {
      return await host.saveGitCredential({ ...gitArgs, token });
    } catch (e) {
      return new Error(sourcesError(e));
    }
  };
  const eraseGitCredential = async (): Promise<GitCredentialOutcome> => {
    if (!host.eraseGitCredential || inRemoteMode()) return null;
    try {
      return await host.eraseGitCredential(gitArgs);
    } catch (e) {
      return new Error(sourcesError(e));
    }
  };

  const saveToken = async () => {
    const value = draft.trim();
    if (!value) return;
    setBusy(true);
    setError(null);
    setStatus(null);
    setCliNote(null);
    try {
      // The core signs glab in for this instance; gh is always github.com, so it needs no URL.
      const body = await call(client, "POST", "/auth/me/secrets", {
        key: provider.tokenKey,
        value,
        ...(provider.id === "gitlab" ? { gitlabBaseUrl: normalizeBase(cfg.gitlabBaseUrl) } : {}),
      });
      loadSecrets();
      edit((c) => ({ ...c, gitlabBaseUrl: normalizeBase(c.gitlabBaseUrl) }));
      setMemoryTokens((m) => ({ ...m, [provider.id]: value }));
      setFacts((f) => forgetFacts(f, provider.id));
      setDraft("");
      setVisible(false);
      setCliNote(cliLoginNoteOf(body));
      setCliRefresh((n) => n + 1);
      setStatus(gitCredentialStatus(true, await storeGitCredential(value), provider.id, tokenHost));
      // Kept on this Mac too, so the next core this app connects to (local or SSH) gets it without pasting again.
      // A failure is shown: a stale keychain copy would later be restored into a fresh core.
      await host.rememberRepoToken?.({ ...gitArgs, token: value }).catch((e: unknown) =>
        setError(`Saved, but not kept on this Mac for other servers: ${sourcesError(e)}`));
    } catch (e) {
      setError(sourcesError(e));
    } finally {
      setBusy(false);
    }
  };

  const checkToken = async () => {
    setChecking(true);
    setError(null);
    setStatus(null);
    try {
      const body = await call(client, "POST", "/kb/repos/check-token", {
        provider: provider.id,
        ...(provider.id === "gitlab" ? { baseUrl: normalizeBase(cfg.gitlabBaseUrl) } : {}),
      });
      const b = body && typeof body === "object" ? body as { login?: unknown; kind?: unknown; scopes?: unknown; expiresAt?: unknown } : {};
      const login = typeof b.login === "string" ? b.login : "";
      const scopes = Array.isArray(b.scopes) ? b.scopes.filter((x): x is string => typeof x === "string") : undefined;
      const kind = b.kind === "classic" || b.kind === "fine-grained" ? b.kind : undefined;
      // An absent expiresAt means the answer did not say; null means "does not expire" (see expiryLine).
      const expiresAt = b.expiresAt === null ? null : typeof b.expiresAt === "string" ? b.expiresAt : undefined;
      setFacts((f) => ({ ...f, [provider.id]: { kind, scopes, expiresAt } }));
      setStatus(`Token works${login ? ` for @${login}` : ""}.`);
    } catch (e) {
      setError(sourcesError(e));
    } finally {
      setChecking(false);
    }
  };

  const clearToken = async () => {
    setBusy(true);
    setError(null);
    setStatus(null);
    setCliNote(null);
    try {
      // Forgotten on this Mac first: if that fails, the core keeps its token too, so a later restore cannot bring
      // a cleared token back.
      await host.forgetRepoToken?.({ provider: provider.id });
      const body = await call(client, "POST", "/auth/me/secrets", { key: provider.tokenKey, value: null });
      loadSecrets();
      setMemoryTokens((m) => ({ ...m, [provider.id]: null }));
      setFacts((f) => forgetFacts(f, provider.id));
      setDraft("");
      setCliNote(cliLoginNoteOf(body));
      setCliRefresh((n) => n + 1);
      setStatus(gitCredentialStatus("cleared", await eraseGitCredential(), provider.id, tokenHost));
    } catch (e) {
      setError(sourcesError(e));
    } finally {
      setBusy(false);
    }
  };

  const ssh = inSshMode();
  // The server's own name (its label, else host) from the saved SSH settings; the generic phrase until it is read.
  const [sshServer, setSshServer] = useState("the SSH server");
  useEffect(() => {
    if (!ssh) return;
    invokeHost<unknown>("get_prefs").then(
      (raw) => setSshServer(sshServerName(decodePrefsView(raw)?.stored.remoteServer)),
      () => setSshServer("the SSH server"),
    );
  }, [ssh]);
  const tokenUrl = tokenPageUrl(provider.id, normalizeBase(cfg.gitlabBaseUrl));
  const openTokenPage = async () => {
    if (!tokenUrl) return;
    if (isHostAvailable()) {
      await invokeHost("open_external_url", { url: tokenUrl }).catch((e) => setError(sourcesError(e)));
    } else {
      window.open(tokenUrl, "_blank", "noopener");
    }
  };
  const cloneDestination = (r: SavedRepo): string | null => cloneDestinationOf(r, codeDir, ssh);
  const noCodeReason = projectOpen
    ? "This project has no code/ folder; create it in Settings → Paths."
    : "Open a project to use its code/ folder as the clone destination.";
  // Shown per repository only when it differs from the group-level destination.
  const elsewhere = (r: SavedRepo): string | null => {
    const d = cloneDestination(r);
    return d !== null && codeDir !== null && !d.startsWith(`${codeDir}/`) ? d : null;
  };
  const addRepo = () => edit((c) => addSavedRepo(c, provider.id));

  /** Import a repository's open issues into the core cache, so Issues and Gantt show them with no extra step. */
  const importIssuesFor = async (r: SavedRepo, quiet: boolean): Promise<number | null> => {
    // GitLab projects can sit in nested groups, so they keep their full path; GitHub is owner/name.
    const slug = repoKeyOf(provider.id, r.url);
    const key = `${provider.id}:${slug}`;
    if (!slug || imported.current.has(key) || !connected) return null;
    imported.current.add(key);
    try {
      const body = await call(client, "POST", "/kb/connect-github-issues", { provider: provider.id, repo: slug, state: "open" });
      const n = body && typeof body === "object" && typeof (body as { count?: unknown }).count === "number" ? (body as { count: number }).count : null;
      shellBus.publish({ type: "project-changed" });
      if (!quiet) setStatus(n === null ? `Imported ${slug} issues.` : `Imported ${n} issue${plural(n)} from ${slug}.`);
      return n;
    } catch (e) {
      imported.current.delete(key);
      if (!quiet) setError(sourcesError(e));
      return null;
    }
  };

  /**
   * Clones one repository. `quiet`: an existing folder counts as success. `silent`: a failure is not shown in the banner
   * (an automatic attempt on blur); the explicit Clone action still reports it.
   */
  const doClone = async (r: SavedRepo, token: string, opts: { quiet?: boolean; silent?: boolean } = {}): Promise<boolean> => {
    if (!host.cloneRepository) return false;
    const dest = cloneDestination(r);
    if (!dest) {
      setError(codeDir ? "Save a repository URL first." : noCodeReason);
      return false;
    }
    setCloning(r.id);
    setError(null);
    setCloneNotice(null);
    try {
      // SSH mode with no token typed or remembered: the server redeems a grant for the saved token (null: none saved).
      const grant = await resolveCloneGrant({ ssh, token, provider: provider.id, gitlabBaseUrl: cfg.gitlabBaseUrl }, (p) => call(client, "POST", "/kb/repos/clone-grant", { provider: p }));
      const result = await host.cloneRepository({ provider: provider.id, url: r.url, token: token.trim() || undefined, grant: grant ?? undefined });
      edit((c) => applyCloneResult(c, provider.id, r.id, result.path, ssh));
      // Register the clone with the core so issues/graph may read it; Library → Sources owns this allow-list.
      let registered = true;
      await call(client, "POST", "/auth/me/repos", { path: result.path }).catch(() => { registered = false; });
      setCloneFor(null);
      setCloneToken("");
      setCloneNotice(`Cloned ${result.name} into code/. Open Library or Explorer to browse it.${registered ? "" : " Issues and the graph may not see it until you add it under Library → Sources."}`);
      // Make the same repository visible in Issues/Gantt: import its open issues into the core cache.
      await importIssuesFor(r, true);
      return true;
    } catch (e) {
      const msg = cloneError(e, provider.id, ssh);
      if (opts.quiet && /already exists/i.test(msg)) return true;
      if (!opts.silent) setError(msg);
      return false;
    } finally {
      setCloning(null);
      // The host removes code/<name> when a clone fails, so the Explorer must refresh on failure too, not only on success.
      shellBus.publish({ type: "project-changed" });
    }
  };

  /**
   * Adding/finishing a repository URL makes its code and issues appear without another trip to Settings. Only a
   * finished, valid URL triggers it (on blur): while typing, "owner/re" is a valid-looking partial name.
   */
  const autoProvision = (r: SavedRepo) => {
    void importIssuesFor(r, true);
    // Attempt the clone even without a session token: public repositories clone that way; a private one
    // reports the auth failure and the explicit Clone prompt still accepts a token.
    if (host.cloneRepository && codeDir && !cloning) void doClone(r, memoryTokens[provider.id] ?? "", { quiet: true, silent: true });
  };
  const startClone = (r: SavedRepo) => {
    // A clone already running (blur-triggered, or a double click) owns the attempt; a second one would race it.
    if (cloning) return;
    setError(null);
    // Public repositories clone on the first click; only an auth failure reveals the token prompt.
    void doClone(r, memoryTokens[provider.id] ?? "", { quiet: true }).then((ok) => {
      if (!ok) { setCloneFor(r.id); setCloneToken(""); }
    });
  };
  const patchRepo = (r: SavedRepo, patch: Partial<SavedRepo>) => edit((c) => updateSavedRepo(c, provider.id, r.id, patch));
  const urlError = (r: SavedRepo): string | null => (r.url.trim() ? validateRepoUrl(r.url, provider.id) : null);

  const savedCount = cfg.saved.gitlab.length + cfg.saved.github.length;
  const clonedCount = [...cfg.saved.gitlab, ...cfg.saved.github].filter((r) => r.clonePath.trim() !== "").length;

  return (
    <div className="st-stack">
      <p className="st-note" role="status">{savedCount} saved repositor{savedCount === 1 ? "y" : "ies"} · {clonedCount} cloned locally{cfg.primary ? ` · primary: ${cfg.primary === "gitlab" ? "GitLab" : "GitHub"}` : " · no primary provider"}.</p>
      <div className="st-tabs" role="tablist" aria-label="Repository provider">
        {REPO_PROVIDERS.map((p) => (
          <button
            key={p.id}
            type="button"
            role="tab"
            id={`repos-tab-${p.id}`}
            aria-selected={tab === p.id}
            aria-controls={`repos-pane-${p.id}`}
            className="st-tab"
            onClick={() => { setTab(p.id); setStatus(null); setCliNote(null); setError(null); setDraft(""); setVisible(false); }}
          >
            {p.label}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`repos-pane-${tab}`} aria-labelledby={`repos-tab-${tab}`} className="st-stack">
        {/* Credentials beside the operations they allow: two columns when the group is wide enough. */}
        <Panels>
        <div className="st-stack">
        <span className="st-label">Connection &amp; credentials</span>
        {both ? (
          <div className="st-note">
            <label className="st-row">
              <input
                type="checkbox"
                checked={cfg.primary === provider.id}
                disabled={busy}
                onChange={(e) => edit((c) => setPrimary(c, e.target.checked ? provider.id : null))}
              />
              <span>Set as primary provider</span>
            </label>
            {cfg.primary === provider.id ? (
              <p className="st-hint" role="status">
                Issues, Gantt, and code workflows will use {provider.label} as the primary provider.
              </p>
            ) : null}
          </div>
        ) : null}

        {provider.id === "gitlab" ? (
          <label className="st-field">
            <span className="st-label">Instance URL</span>
            <input
              className="st-input"
              value={cfg.gitlabBaseUrl}
              spellCheck={false}
              onChange={(e) => {
                edit((c) => ({ ...c, gitlabBaseUrl: e.target.value }));
                setFacts((f) => forgetFacts(f, "gitlab"));
              }}
              onBlur={() => edit((c) => ({ ...c, gitlabBaseUrl: normalizeBase(c.gitlabBaseUrl) }))}
              placeholder="https://gitlab.com"
              aria-label="GitLab instance URL"
            />
            <span className="st-hint">The host this token is for. The path is kept, so a GitLab under /gitlab works.</span>
          </label>
        ) : null}

        <Form onSubmit={() => void saveToken()}>
          <label className="st-field">
            <span className="st-label">Access Token</span>
            <div className="st-row">
              <input
                className="st-input"
                type={visible ? "text" : "password"}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={connected ? "Saved — paste a new token to replace it" : provider.placeholder}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                aria-label={`${provider.label} access token`}
              />
              {draft ? (
                <Button onClick={() => setVisible((v) => !v)}>{visible ? "Hide" : "Show"}</Button>
              ) : null}
              <Button type="submit" tone="primary" disabled={busy || draft.trim() === ""}>{busy ? "Saving…" : "Save token"}</Button>
              {connected ? <Button disabled={busy || checking || !checkSupported} label={checkSupported ? "Check token" : CHECK_URL_HINT} onClick={() => void checkToken()}>{checking ? "Checking…" : "Check token"}</Button> : null}
              {connected ? <Button tone="danger" disabled={busy || checking} onClick={() => void clearToken()}>Clear token</Button> : null}
            </div>
            {connected && !checkSupported ? <span className="st-hint">{CHECK_URL_HINT}</span> : null}
            <CliSetupRow provider={provider.id} hasToken={connected} refreshKey={cliRefresh} />
            {ssh ? <SshTokenNote server={sshServer} /> : null}
            <span className="st-hint">
              Stored write-only in the core vault; the saved value is never shown again. {REPOS_TEXT.saveOnly}
            </span>
            {/* Owner decision 2026-12-15: the glab button took this button's place; the token page stays one click away. */}
            {tokenUrl ? <span className="st-aside">No token yet? <button type="button" className="st-link" onClick={() => void openTokenPage()}>Create a token</button></span> : null}
          </label>
        </Form>
        {secretsError ? <p className="st-error" role="alert">{secretsError}</p> : null}
        {connected ? <p className="st-ok" role="status">Connected · {provider.id === "gitlab" ? hostOf(cfg.gitlabBaseUrl) || "custom instance" : "github.com"}</p> : null}
        {status ? <p className="st-ok" role="status">{status}</p> : null}
        {cliNote ? <p className={cliNote.tone === "ok" ? "st-ok" : "st-hint"} role="status">{cliNote.text}</p> : null}
        {connected && facts[provider.id] ? <TokenCheckResult provider={provider.id} facts={facts[provider.id]!} /> : null}
        <TokenPermissionsBox provider={provider.id} />
        {cloneNotice ? <p className="st-ok" role="status">{cloneNotice} <Button onClick={() => shellBus.publish({ type: "goto-section", section: "library" })}>Open Library</Button></p> : null}
        </div>

        <div className="st-stack">
          <span className="st-label">Automation &amp; actions</span>
          <p className="st-hint">Unchecked operations are skipped automatically and disabled in the UI.</p>
          {VISIBLE_OP_GROUPS.map((g) => (
            <fieldset key={g.title} className="st-op-group">
              <legend className="st-label">{g.title}</legend>
              {g.ops.map((op) => (
                <label key={op.id} className="st-row">
                  <input
                    type="checkbox"
                    checked={ops.includes(op.id)}
                    onChange={(e) => edit((c) => toggleAllowedOp(c, provider.id, op.id, e.target.checked))}
                  />
                  <span>{op.label}</span>
                </label>
              ))}
            </fieldset>
          ))}
        </div>
        </Panels>

        <div className="st-stack">
          <div className="st-row">
            <span className="st-label">Repositories</span>
            <Button disabled={!connected} onClick={addRepo}>Add repository</Button>
          </div>
          <p className="st-hint">
            {codeDir
              ? <>Clone destination: <code>{codeDir}/&lt;repo&gt;</code> — the <code>code/</code> path from Settings → Paths.</>
              : noCodeReason}
          </p>
          {saved.length === 0 ? (
            <p className="st-hint">No repositories added yet.{connected ? "" : ` Add a ${provider.label} token first.`}</p>
          ) : (
            <ul className="st-stack" aria-label={`${provider.label} repositories`}>
              {saved.map((r) => (
                <li key={r.id} className="st-note">
                  <div className="st-row">
                    <label className="st-row">
                      <input type="radio" name={`active-${provider.id}`} checked={r.active} onChange={() => edit((c) => setActiveRepo(c, provider.id, r.id))} />
                      <span>Active</span>
                    </label>
                    <span className="st-hint">{repoTitle(r)}</span>
                    <span className="st-spacer" />
                    <Button tone="danger" onClick={() => edit((c) => removeSavedRepo(c, provider.id, r.id))}>Remove</Button>
                  </div>
                  <label className="st-field">
                    <span className="st-label">Display name</span>
                    <input className="st-input" value={r.displayName} placeholder={repoTitle(r)} onChange={(e) => patchRepo(r, { displayName: e.target.value })} />
                  </label>
                  <label className="st-field">
                    <span className="st-label">Repository URL or owner/repo</span>
                    <input
                      className="st-input"
                      value={r.url}
                      placeholder={provider.id === "gitlab" ? "https://gitlab.com/owner/repo" : "https://github.com/owner/repo"}
                      spellCheck={false}
                      aria-invalid={urlError(r) !== null}
                      onChange={(e) => patchRepo(r, { url: e.target.value })}
                      onBlur={() => { if (shouldProvision(r, ssh, provider.id)) autoProvision(r); }}
                    />
                    {urlError(r) ? <span className="st-hint" role="alert">{urlError(r)}</span> : null}
                  </label>
                  {/* Ssh mode: the Mac's clone path is not a server path, so only the server's destination is shown. */}
                  {ssh ? null : (
                    <div className="st-field">
                      <span className="st-label">Local clone</span>
                      <span className="st-pre">{r.clonePath.trim() || "Not cloned"}</span>
                    </div>
                  )}
                  {elsewhere(r) ? <span className="st-hint">Clone destination: <code>{elsewhere(r)}</code></span> : null}
                  {host.cloneRepository && !codeDir ? <p className="st-hint">{noCodeReason}</p> : null}
                  {host.cloneRepository && codeDir && cloneDestination(r) ? (
                    cloneFor === r.id ? (
                      <Form onSubmit={() => void doClone(r, cloneToken || memoryTokens[provider.id] || "")}>
                        <div className="st-row">
                          <input
                            className="st-input st-grow"
                            type="password"
                            value={cloneToken}
                            placeholder={(memoryTokens[provider.id] || (ssh && secrets?.has(provider.tokenKey))) ? "Saved token will be used" : "Token (optional for public repositories)"}
                            onChange={(e) => setCloneToken(e.target.value)}
                            aria-label={`${provider.label} token for clone`}
                          />
                          <Button type="submit" tone="primary" disabled={cloning !== null}>
                            {cloning === r.id ? "Cloning…" : "Clone"}
                          </Button>
                          <Button disabled={cloning !== null} onClick={() => setCloneFor(null)}>Cancel</Button>
                        </div>
                      </Form>
                    ) : (
                      <div className="st-row">
                        <Button disabled={cloning !== null || !r.url.trim()} onClick={() => startClone(r)}>{cloning === r.id ? "Cloning…" : "Clone repository"}</Button>
                        {memoryTokens[provider.id] ? <span className="st-hint">Uses the token saved in this session.</span> : null}
                      </div>
                    )
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          <p className="st-hint">{REPOS_TEXT.cloneGap}</p>
        </div>

      </div>

      <ErrorText text={error} />
    </div>
  );
}

/** The host of a GitLab instance URL, for the "Connected · host" row; never throws. */
function hostOf(raw: string): string {
  try {
    return new URL(normalizeBase(raw)).host || "";
  } catch {
    return "";
  }
}
