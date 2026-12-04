import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { StatusBanner } from "@llmide/ui-kit";
import { CoreError, isAbortError, type CoreClient } from "./core";
import { describeCoreErrorFor } from "./core-explain";
import { canKeepLogin, host, type CoreStatus } from "./host";
import {
  clearSavedLoginRejected,
  savedLoginNote,
  savedLoginRejected,
  setSavedLoginNote,
  subscribeSavedLoginNote,
  subscribeSavedLoginRejected,
} from "./saved-login-state";
import type { StatusHint, StatusView } from "./status-view";
import type { TrustGate } from "./trust-gate";
import { copyText } from "../../kit/src/clipboard.ts";
import { hostErrorCode } from "../../kit/src/host-error.ts";

/** Shown when the core is not the one this app started: the login is used for this sign-in only, not saved. */
const NOTE_NOT_SAVED_ADOPTED = "This core is not the one the app started, so your login was not saved.";
/** Shown in ssh mode when the host could not verify the server through the forward just now. */
const NOTE_NOT_SAVED_SSH = "Signed in, but the login was not kept: the connection to the server could not be verified just now. Sign in again to keep it.";
/** Shown when an unticked sign-in could not clear a login saved earlier. */
const NOTE_FORGET_FAILED = "Could not remove the saved login; open Settings → Account to forget it.";

/** Text for a host command failure (the host sends `{code, message}`); anything else reads as a generic failure. */
function hostErrorText(e: unknown): string {
  const code = hostErrorCode(e);
  if (code === "keychain_unavailable") return "Could not save your login on this computer. Untick “Keep me signed in” to sign in without saving.";
  if (code === "login_rejected") return "The email or password is incorrect.";
  if (code === "untrusted_core") return NOTE_NOT_SAVED_ADOPTED;
  const message = (e as { message?: unknown })?.message;
  return code !== "" && typeof message === "string" ? message : "Sign-in failed.";
}

export const OWNER_EXPLAIN = "This app started its own LLM-IDE core, so you are its owner. No password needed.";
export const OWNER_EXPLAIN_SSH = "You are connected to your own LLM-IDE server over SSH, so you are its owner. No password needed.";
const NOTE_NO_OWNER = "This core has no owner account yet, or its owner is not on this computer. Sign in with an email and password.";

/** What a failed "Continue" shows. Only `no_owner` is expected; anything else is a short error and the form stays available. */
export function ownerContinueFailure(code: string): string {
  if (code === "no_owner") return NOTE_NO_OWNER;
  if (code === "untrusted_core") return "This core is not the one the app started, so it cannot sign you in. Use an email and password.";
  if (code === "owner_session_unavailable") return "This core cannot sign you in automatically. Use an email and password.";
  if (code === "unreachable") return "The core could not be reached. Try again, or use an email and password.";
  return "Could not sign you in automatically. Use an email and password.";
}

/** Names the unverified core and the risk; credentials are held back until the user agrees. */
export function UntrustedCoreNotice({ url, onConfirm }: { url: string | null; onConfirm: () => void }) {
  return (
    <div role="alertdialog" aria-labelledby="sh-untrusted-title" className="sh-form-error" data-testid="untrusted-core">
      <strong id="sh-untrusted-title">Unverified core at {url ?? "an unknown address"}</strong>
      <p>
        LLM-IDE did not start this core. Another program on this computer may be answering on that address, and it would receive your password and
        session tokens. Only continue if you started this core yourself.
      </p>
      <button type="button" className="sh-button" onClick={onConfirm}>
        I started it, trust this core for this session
      </button>
    </div>
  );
}

/** One explanation with a copyable command. Text only: there is deliberately no button that runs anything. */
export function HintNote({ hint }: { hint: StatusHint }) {
  return (
    <div className="sh-hint" role="note" data-hint={hint.id} data-level={hint.level}>
      <p className="sh-panel-text">{hint.text}</p>
      {hint.command && (
        <p className="sh-panel-text">
          <code>{hint.command}</code>{" "}
          <button type="button" className="sh-button" aria-label={`Copy command: ${hint.command}`} onClick={() => void copyText(hint.command ?? "")}>
            Copy
          </button>
        </p>
      )}
    </div>
  );
}

/** Full-area panel while the core is down. Never blank: always says what is happening. */
export function CoreDownPanel({ view, onRetry, onStart, onOpenSettings }: { view: StatusView; onRetry: () => void; onStart?: () => void; onOpenSettings?: () => void }) {
  const [busy, setBusy] = useState(false);
  const live = view.level === "error" ? "assertive" : "polite";
  return (
    <div className="sh-panel" role={view.level === "error" ? "alert" : "status"} aria-live={live} data-level={view.level}>
      {view.level === "busy" && <span className="sh-spinner" aria-hidden="true" />}
      <h2 className="sh-panel-title">{view.label}</h2>
      {view.detail && <p className="sh-panel-text">{view.detail}</p>}
      {view.fatal ? (
        <p className="sh-panel-text">
          The core crashed repeatedly and will not be restarted. Quit and reopen LLM-IDE. The reason is in <code>core.log</code> in the app data folder.
        </p>
      ) : (
        <p className="sh-panel-text sh-muted">Your windows and drafts are kept. This screen updates by itself.</p>
      )}
      {view.hints.map((h) => (
        <HintNote key={h.id} hint={h} />
      ))}
      {view.claudeNotice && <StatusBanner severity="warning" message={view.claudeNotice} />}
      <div className="sh-row">
        <button
          type="button"
          className="sh-button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            onRetry();
            setTimeout(() => setBusy(false), 600);
          }}
        >
          Check again
        </button>
        {onStart ? (
          <button
            type="button"
            className="sh-button"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              onStart();
              setTimeout(() => setBusy(false), 800);
            }}
          >
            Start core
          </button>
        ) : null}
        {/* Ssh mode: the server may need its password typed again, and signing in is not required to reach Settings. */}
        {onOpenSettings ? <button type="button" className="sh-button" onClick={onOpenSettings}>Open Settings</button> : null}
      </div>
    </div>
  );
}

/** Sign-in / create-account panel. Credentials go to the core only; nothing is stored here. */
export function LoginPanel({ client, gate, getStatus, initialForm }: { client: CoreClient; gate?: TrustGate; getStatus?: () => CoreStatus | null; initialForm?: boolean }) {
  const trust = useSyncExternalStore(
    (l) => (gate ? gate.subscribe(l) : () => undefined),
    () => (gate ? gate.view() : null),
    () => null,
  );
  const blocked = trust !== null && !trust.allowed;
  const [mode, setMode] = useState<"signin" | "create">("signin");
  const [showPassword, setShowPassword] = useState(false);
  const [canRegister, setCanRegister] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  // Local mode (any trust: an adopted core gets the "not saved" note) and a ready ssh forward offer to keep the login on
  // this computer. A hub login is never kept here.
  const status = getStatus?.() ?? null;
  const sshMode = status?.mode === "ssh";
  const localMode = status?.mode === "local";
  const keepOffered = localMode || (sshMode && canKeepLogin(status));
  // "Continue" (the owner session) is offered only where the host can vouch for the core: the one it started, or the verified ssh server.
  const ownerOffered = (localMode || sshMode) && canKeepLogin(status);
  const [showForm, setShowForm] = useState(!ownerOffered || initialForm === true);
  const [ownerNote, setOwnerNote] = useState<string | null>(null);
  const rejectedLogin = useSyncExternalStore(subscribeSavedLoginRejected, savedLoginRejected, () => false);
  const savedNote = useSyncExternalStore(subscribeSavedLoginNote, savedLoginNote, () => null);

  useEffect(() => {
    const ctl = new AbortController();
    void client.registrationOpen(ctl.signal).then((open) => {
      if (!ctl.signal.aborted) setCanRegister(open);
    });
    return () => {
      ctl.abort();
      abort.current?.abort();
    };
  }, [client]);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (blocked) return;
    const form = e.currentTarget;
    const data = new FormData(form);
    const email = String(data.get("email") ?? "").trim();
    const password = String(data.get("password") ?? "");
    const displayName = String(data.get("displayName") ?? "").trim();
    const invite = String(data.get("invite") ?? "").trim();
    if (!email || !password) {
      setError("Enter an email and a password.");
      return;
    }
    abort.current?.abort();
    const ctl = (abort.current = new AbortController());
    setPending(true);
    setError(null);
    setNotice(null);
    setSavedLoginNote(null);
    // Read before the reset below. The checkbox is absent (and so unchecked) outside local mode.
    const keepSignedIn = keepOffered && data.get("keepSignedIn") !== null;
    try {
      if (mode === "create") {
        await client.register(email, password, displayName || undefined, ctl.signal, invite || undefined);
        setNotice("Account created. Signing in…");
      }
      if (keepSignedIn) {
        // The host signs in with the core and stores the login only when the core accepts the password. This webview
        // then adopts the verified refresh token, so the password is sent once. A keychain failure stops the sign-in
        // here (the message says to untick the box), rather than signing in without the login being kept.
        let refresh: string | null = null;
        try {
          refresh = await host.localLoginSave(email, password);
        } catch (err) {
          if (hostErrorCode(err) !== "untrusted_core") throw err;
          // An adopted (dev) core, or an ssh server not verified just now, cannot hold the login: sign in normally,
          // and say the login was not kept.
          setSavedLoginNote(sshMode ? NOTE_NOT_SAVED_SSH : NOTE_NOT_SAVED_ADOPTED);
        }
        if (refresh) await client.restoreSession(refresh, ctl.signal);
        else await client.login(email, password, ctl.signal);
      } else {
        if (keepOffered) {
          // Unticked: a login saved earlier must not survive this sign-in. A failed forget is only a warning, and only
          // when the login is still saved; the sign-in itself goes on.
          let forgotten = true;
          try {
            await host.localLoginForget();
          } catch {
            forgotten = false;
          }
          if (!forgotten) {
            let stillSaved = true;
            try {
              stillSaved = (await host.localLoginStatus()).saved;
            } catch {
              stillSaved = true;
            }
            if (stillSaved) setSavedLoginNote(NOTE_FORGET_FAILED);
          }
        }
        await client.login(email, password, ctl.signal);
      }
      clearSavedLoginRejected();
      form.reset();
    } catch (err) {
      if (isAbortError(err)) return;
      setError(err instanceof CoreError ? describeCoreErrorFor(err, getStatus ? getStatus() : null) : hostErrorText(err));
      const pw = form.elements.namedItem("password");
      if (pw instanceof HTMLInputElement) pw.value = "";
    } finally {
      if (!ctl.signal.aborted) setPending(false);
    }
  };

  const continueAsOwner = async () => {
    if (blocked) return;
    abort.current?.abort();
    const ctl = (abort.current = new AbortController());
    setPending(true);
    setError(null);
    setOwnerNote(null);
    try {
      const token = await host.localOwnerSession();
      if (!token) throw { code: "owner_session_unavailable" };
      await client.restoreSession(token, ctl.signal);
      clearSavedLoginRejected();
    } catch (err) {
      if (isAbortError(err)) return;
      const code = err instanceof CoreError ? "" : hostErrorCode(err);
      const text = ownerContinueFailure(code);
      if (code === "no_owner") setOwnerNote(text); else setError(text);
      if (code === "no_owner") setShowForm(true);
    } finally {
      if (!ctl.signal.aborted) setPending(false);
    }
  };

  if (!showForm) {
    return (
      <div className="sh-panel">
        <h2 className="sh-panel-title">Welcome to LLM-IDE</h2>
        <p className="sh-panel-text sh-muted">{sshMode ? OWNER_EXPLAIN_SSH : OWNER_EXPLAIN}</p>
        {getStatus?.()?.url ? <p className="sh-panel-text sh-muted">Server: <code>{getStatus()!.url}</code></p> : null}
        {error && <div role="alert" className="sh-form-error">{error}</div>}
        <div className="sh-form-actions">
          <button type="button" className="sh-button sh-button-primary" disabled={pending || blocked} autoFocus onClick={() => void continueAsOwner()}>
            {pending ? "Please wait…" : "Continue"}
          </button>
          <button type="button" className="sh-button" disabled={pending} onClick={() => setShowForm(true)}>
            Sign in with an email and password
          </button>
        </div>
      </div>
    );
  }

  const create = mode === "create";
  return (
    <div className="sh-panel">
      <h2 className="sh-panel-title">{create ? "Create your account" : "Sign in to LLM-IDE"}</h2>
      <p className="sh-panel-text sh-muted">
        The account lives on the LLM-IDE core you connect to.{" "}
        {localMode
          ? "With “Keep me signed in” ticked, the email, password and session are kept in this computer's keychain and reused at every start. Untick it to sign in again each time the app starts. Signing out forgets the saved login."
          : keepOffered
            ? "With “Keep me signed in” ticked, the email, password and session are kept in this computer's keychain for this server and reused each time you connect to it. Untick it to sign in again each time. Signing out forgets the saved login."
            : "You sign in again each time the app starts."}
      </p>
      {ownerNote ? <div role="status" className="sh-panel-text">{ownerNote}</div> : null}
      {savedNote ? <div role="status" className="sh-panel-text">{savedNote}</div> : null}
      {rejectedLogin && !error ? (
        <div role="status" className="sh-panel-text">Your saved login was rejected. Sign in again to update it.</div>
      ) : null}
      {getStatus?.()?.url ? <p className="sh-panel-text sh-muted">Server: <code>{getStatus()!.url}</code></p> : null}
      {trust?.needsConfirm && gate && <UntrustedCoreNotice url={trust.url} onConfirm={() => gate.confirm()} />}
      <form className="sh-form" onSubmit={submit} aria-busy={pending}>
        <label className="sh-field">
          <span>Email</span>
          <input name="email" type="email" autoComplete="username" required autoFocus disabled={pending} />
        </label>
        {create && (
          <label className="sh-field">
            <span>Display name (optional)</span>
            <input name="displayName" type="text" autoComplete="name" disabled={pending} maxLength={80} />
          </label>
        )}
        {create && (
          <label className="sh-field">
            <span>Invite token (hub members only)</span>
            <input name="invite" type="text" autoComplete="off" spellCheck={false} disabled={pending} maxLength={512}
              placeholder="Paste the token from Settings → Team" />
            <span className="sh-muted">Not needed on a solo install or when the core allows open registration.</span>
          </label>
        )}
        <label className="sh-field">
          <span>Password</span>
          <div className="sh-password">
            <input name="password" type={showPassword ? "text" : "password"} autoComplete={create ? "new-password" : "current-password"} required disabled={pending} />
            <button type="button" className="sh-password-toggle" aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword} onClick={() => setShowPassword((v) => !v)}>
              {showPassword ? "Hide" : "Show"}
            </button>
          </div>
        </label>
        {keepOffered && (
          <label className="sh-field">
            <input name="keepSignedIn" type="checkbox" defaultChecked disabled={pending} />
            <span>{localMode ? "Keep me signed in on this computer" : "Keep me signed in on this computer for this server"}</span>
          </label>
        )}
        {error && (
          <div role="alert" className="sh-form-error">
            {error}
          </div>
        )}
        {notice && <div role="status">{notice}</div>}
        <div className="sh-form-actions">
          <button type="submit" className="sh-button sh-button-primary" disabled={pending || blocked}>
            {pending ? "Please wait…" : create ? "Create account" : "Sign in"}
          </button>
          <button
            type="button"
            className="sh-button"
            disabled={pending}
            onClick={() => {
              setMode(create ? "signin" : "create");
              setError(null);
            }}
          >
            {create ? "I have an account" : canRegister ? "Create account" : "I have an invite"}
          </button>
        </div>
      </form>
    </div>
  );
}
