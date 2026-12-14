// SSH server home: what the app shows in ssh mode instead of the local Welcome page. It names the server and its link
// state, offers Open folder…, lists the recent folders on the server and holds Disconnect and Stop server. The view is
// a plain function over props (tested to markup); the container owns the models and reads the live link from the core
// status, as the toolbar does. The password lives in the container's state only, so it goes when the page unmounts.
import { useEffect, useState, type ReactNode } from "react";
import { Button, ErrorText, Field, Form, InlineConfirm, StatusBanner } from "@llmide/ui-kit";
import "./server-home.css";
import { useModel, useStore } from "../settings/context.tsx";
import { SshServerModel, SSH_FOREIGN_TEXT, sshLinkPresentation, sshServerErrorText, type SshServerIo } from "../settings/ssh-server-model.ts";
import { StopConfirm } from "../settings/sections/SshServerParts.tsx";
import { safeText } from "../shell/safe-text.ts";
import { useStoreSelector } from "../shell/hooks.ts";
import { coreStatusStore } from "../shell/runtime.ts";
import type { RemoteProject, WorkspaceIo, OpenFlowDeps } from "../remote-folder/model.ts";
import { ServerRecentModel } from "../remote-folder/model.ts";
import { lastSegment } from "../../kit/src/paths.ts";
import { closeServerConnection } from "../shell/close-server.ts";

/** The same sentence the dialog gives under the password field: the password is not kept. */
export const SERVER_PASSWORD_HINT = "Used only for this connection. It is never saved.";

/** The header's first line: "Connected to <host>" only while the link is up, "SSH server <host>" otherwise. */
export function headerText(link: string | null, host: string): string {
  return link === "connected" || link === "reconnecting" ? `Connected to ${host}` : `SSH server ${host}`;
}

/** One recent folder as a row shows it. */
export interface RecentRow {
  path: string;
  name: string;
  missing: boolean;
}

export interface ServerHomeViewProps {
  /** The live link state (`connected`, `needs_password`, ...); null before the first answer. */
  link: string | null;
  host: string;
  /** `<user> · LLM-IDE server <version> · Claude <version>`, already joined; empty parts are not in it. */
  identity: string;
  /** Text the server answered for the link (a failed connection), shown under the state. */
  statusError: string | null;
  busy: boolean;
  /** Error of the last action on this page (host text, already a sentence). */
  error: string | null;
  password: string;
  onPassword(value: string): void;
  onConnectPassword(): void;
  onDisconnect(): void;
  stopConfirm: boolean;
  onAskStop(): void;
  onConfirmStop(): void;
  onCancelStop(): void;
  /** Close server: the question is open, and its two answers. Closing does not stop the server core. */
  closeConfirm: boolean;
  onAskClose(): void;
  onConfirmClose(): void;
  onCancelClose(): void;
  /** Error of the last Close server attempt (host text, already a sentence). */
  closeError: string | null;
  /** Another computer started the server: only an explicit "anyway" repeats the stop. */
  foreign: boolean;
  onStopAnyway(): void;
  onDismissForeign(): void;
  /** The open server folder, if any. */
  folder: { name: string } | null;
  onContinue(): void;
  onOpenPicker(): void;
  recent: RecentRow[];
  onOpenRecent(path: string): void;
  onRemoveRecent(path: string): void;
  /** Removes every row marked missing at once. */
  onRemoveMissing(): void;
}

export function ServerHomeView(p: ServerHomeViewProps): ReactNode {
  const label = sshLinkPresentation(p.link);
  const linkUp = p.link === "connected" || p.link === "connecting" || p.link === "reconnecting";
  const connected = p.link === "connected";
  const missingCount = p.recent.filter((r) => r.missing).length;
  return (
    <div className="sh-home st-root" aria-label="SSH server">
      <header className="sh-home-head">
        <div className="sh-home-title">
          {/* "Connected to" only when the link is up; otherwise the header names the server and the state label says the rest. */}
          <h2 className="wc-h2">{headerText(p.link, p.host)}</h2>
          <p className="sh-home-state" data-tone={label.tone}>
            <span className="sh-home-dot" aria-hidden="true" />
            <span role="status">{label.text}</span>
          </p>
        </div>
        <div className="sh-home-actions">
          {linkUp ? <Button disabled={p.busy} onClick={p.onDisconnect}>Disconnect</Button> : null}
          <Button disabled={p.busy} onClick={p.onAskClose}>Close server</Button>
          <Button tone="danger" disabled={p.busy} onClick={p.onAskStop}>Stop server</Button>
        </div>
      </header>
      {p.identity ? <p className="sh-home-identity">{p.identity}</p> : null}
      {p.statusError && p.link === "failed" ? <p className="wc-text wc-muted">{p.statusError}</p> : null}
      <ErrorText text={p.error} />
      <ErrorText text={p.closeError} />

      {p.closeConfirm ? (
        <InlineConfirm label="Close the connection">
          <p>{`Close the connection to ${p.host} and return to the Welcome page? The server keeps running.`}</p>
          <div className="st-row">
            <Button tone="primary" disabled={p.busy} onClick={p.onConfirmClose}>Close</Button>
            <Button disabled={p.busy} onClick={p.onCancelClose}>Cancel</Button>
          </div>
        </InlineConfirm>
      ) : null}
      {p.stopConfirm ? (
        <StopConfirm host={p.host} busy={p.busy} onConfirm={p.onConfirmStop} onCancel={p.onCancelStop} />
      ) : null}
      {p.foreign ? (
        <InlineConfirm label="Another computer started the server">
          <StatusBanner severity="warning" message={SSH_FOREIGN_TEXT} />
          <div className="st-row">
            <Button tone="danger" disabled={p.busy} onClick={p.onStopAnyway}>Stop it anyway</Button>
            <Button disabled={p.busy} onClick={p.onDismissForeign}>Cancel</Button>
          </div>
        </InlineConfirm>
      ) : null}

      {p.link === "needs_password" ? (
        <section className="sh-home-section" aria-label="Server password">
          <div className="sh-home-password-body">
            <Form onSubmit={() => p.onConnectPassword()}>
              <Field label="Password" hint={SERVER_PASSWORD_HINT}>
                <input
                  className="st-input"
                  type="password"
                  value={p.password}
                  onChange={(e) => p.onPassword(e.currentTarget.value)}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                />
              </Field>
              <div className="st-row">
                <Button tone="primary" type="submit" disabled={p.busy || p.password.length === 0}>Connect</Button>
              </div>
            </Form>
          </div>
        </section>
      ) : null}

      <section className="sh-home-section" aria-labelledby="sh-home-open-title">
        <h3 id="sh-home-open-title" className="wc-eyebrow">{p.folder ? "Open folder" : "Folder"}</h3>
        {p.folder ? (
          <p className="wc-text">
            <span className="wc-muted">Current folder: </span>
            <strong>{p.folder.name}</strong>
          </p>
        ) : null}
        <div className="st-row">
          <Button tone="primary" disabled={p.busy || !connected} onClick={p.onOpenPicker}>Open folder…</Button>
          {p.folder ? <Button disabled={p.busy} onClick={p.onContinue}>Continue</Button> : null}
        </div>
        {!connected ? <p className="wc-text wc-muted">Connect to the server to open a folder.</p> : null}
      </section>

      <section className="sh-home-section" aria-labelledby="sh-home-recent-title">
        <div className="wc-recents-head">
          <h3 id="sh-home-recent-title" className="wc-eyebrow">Recent folders on this server</h3>
          {missingCount > 0 ? (
            <Button disabled={p.busy} label={`Remove ${missingCount} missing folders from this list. Nothing on the server is changed.`} onClick={p.onRemoveMissing}>
              Remove missing ({missingCount})
            </Button>
          ) : null}
        </div>
        {p.recent.length === 0 ? (
          <p className="wc-text wc-muted">No folders opened on this server yet.</p>
        ) : (
          <ul className="sh-home-recent">
            {p.recent.map((r) => (
              <li key={r.path} className="sh-home-row" data-missing={r.missing ? "true" : undefined}>
                <button type="button" className="sh-home-open" disabled={p.busy || r.missing} title={safeText(r.path, 400)} onClick={() => p.onOpenRecent(r.path)}>
                  <span className="sh-home-name">{safeText(r.name, 60)}</span>
                  <span className="sh-home-path">{safeText(r.path, 300)}</span>
                  {r.missing ? <span className="sh-home-note">This folder is no longer on the server.</span> : null}
                </button>
                {r.missing ? <Button disabled={p.busy} onClick={() => p.onRemoveRecent(r.path)}>Remove</Button> : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/** Close server lives in the shell so the Settings server card shares it. */
export { closeServerConnection };

export interface ServerHomeProps {
  io: SshServerIo;
  workspace: WorkspaceIo;
  deps: OpenFlowDeps;
  /** The open server folder (the project), or null. */
  folder: { name: string } | null;
  onOpenPicker(): void;
  /** Goes to the project's sections (Continue, or a folder opened from the recent list). */
  onOpened(project: RemoteProject): void;
  onContinue(): void;
  /**
   * Close server: runs the unsaved-work guard and restarts the app into the local Welcome. It must never stop the
   * server core; the caller owns the guard and the restart, so this page only asks and shows a failure.
   */
  onCloseServer(): Promise<unknown>;
}

/** The server home page: the models and the live link. Its state is the page's own, so a fresh mount starts clean. */
export function ServerHome({ io, workspace, deps, folder, onOpenPicker, onOpened, onContinue, onCloseServer }: ServerHomeProps): ReactNode {
  const m = useModel(() => new SshServerModel(io));
  const s = useStore(m);
  const recentModel = useModel(() => new ServerRecentModel(workspace, deps));
  const rs = useStore(recentModel);
  const coreLink = useStoreSelector(coreStatusStore, (x) => x.status?.link ?? null);
  const [password, setPassword] = useState("");
  const [stopConfirm, setStopConfirm] = useState(false);
  const [closeConfirm, setCloseConfirm] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);

  useEffect(() => {
    void m.load();
    void recentModel.load();
  }, [m, recentModel]);
  // Once the link is up, folders the server no longer has are marked, so they can be removed before a click.
  // The check ends when the link leaves "connected": a link flap or unmount must not write to the store afterwards.
  useEffect(() => {
    if (coreLink !== "connected") return undefined;
    const ac = new AbortController();
    void recentModel.load().then(() => recentModel.checkMissing(ac.signal));
    return () => ac.abort();
  }, [coreLink, recentModel]);
  // The link changes on its own (reconnects); the server's identity is read again when it does.
  useEffect(() => {
    if (coreLink !== null) void m.refreshStatus();
  }, [coreLink, m]);
  // The password is for the prompt it answered: it goes when the server no longer asks for it.
  useEffect(() => {
    if (coreLink !== "needs_password") setPassword("");
  }, [coreLink]);

  const pw = password.length > 0 ? password : undefined;
  const link: string | null = coreLink ?? s.status?.link ?? null;
  const status = s.status;
  const host = (status?.host || s.host).trim();
  const identity = [status?.user, status?.version ? `LLM-IDE server ${status.version}` : "", status?.claude ? `Claude ${status.claude}` : ""]
    .filter((part) => part !== undefined && part.length > 0)
    .join(" · ");
  const busy = s.busy !== null || rs.busy;

  const connectPassword = async () => {
    const answer = await m.connectWithTest(pw);
    if (answer?.link === "connected") setPassword("");
  };
  const closeServer = async () => {
    setCloseConfirm(false);
    setCloseError(null);
    try {
      await onCloseServer();
    } catch (e) {
      setCloseError(sshServerErrorText(e));
    }
  };
  const openRecent = (path: string) => {
    void recentModel.open(path).then((project) => {
      if (project) onOpened(project);
    });
  };

  return (
    <ServerHomeView
      link={link}
      host={host}
      identity={identity}
      statusError={status?.error ?? null}
      busy={busy}
      error={s.error ?? rs.error}
      password={password}
      onPassword={setPassword}
      onConnectPassword={() => void connectPassword()}
      onDisconnect={() => void m.disconnect()}
      stopConfirm={stopConfirm}
      onAskStop={() => setStopConfirm(true)}
      onConfirmStop={() => { setStopConfirm(false); void m.stopServer(pw); }}
      onCancelStop={() => setStopConfirm(false)}
      closeConfirm={closeConfirm}
      onAskClose={() => setCloseConfirm(true)}
      onConfirmClose={() => void closeServer()}
      onCancelClose={() => setCloseConfirm(false)}
      closeError={closeError}
      foreign={s.foreign !== null}
      onStopAnyway={() => void m.stopServer(pw, { force: true })}
      onDismissForeign={() => m.dismissForeign()}
      folder={folder}
      onContinue={onContinue}
      onOpenPicker={onOpenPicker}
      recent={rs.paths.map((path) => ({ path, name: lastSegment(path, "posix"), missing: rs.missing.includes(path) }))}
      onOpenRecent={openRecent}
      onRemoveRecent={(path) => void recentModel.forget(path)}
      onRemoveMissing={() => void recentModel.forgetMissing()}
    />
  );
}
