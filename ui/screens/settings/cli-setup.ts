// Settings → Repositories: is glab / gh installed and signed in where the core runs (GET /auth/me/cli-status, core
// API 185), and the one button that installs it with Homebrew and signs it in with the saved token (POST
// /auth/me/cli-setup). The core does the work; this only decodes its answers and words the button.
import { ApiError, call, type CoreClient } from "./core-api.ts";
import { isRecord } from "../../kit/src/decode.ts";

export type CliProvider = "gitlab" | "github";

export interface CliStatus {
  readonly tool: string;
  readonly installed: boolean;
  readonly signedIn: boolean;
  readonly canInstall: boolean;
  readonly installHint: string;
  /** False on a shared core: it never installs or signs in a CLI, so the button is not shown. */
  readonly available: boolean;
}

export interface CliButton {
  readonly label: string;
  /** Red while something is missing (not installed, or not signed in). */
  readonly needsAction: boolean;
  /** Pressing it runs the setup (false: nothing the app can do here, the hint says what to do). */
  readonly actionable: boolean;
}

const MAX_TEXT = 300;
const text = (v: unknown): string | null => (typeof v === "string" ? v.slice(0, MAX_TEXT) : null);

export function decodeCliStatus(raw: unknown): CliStatus | null {
  if (!isRecord(raw)) return null;
  const tool = text(raw.tool);
  if (tool !== "glab" && tool !== "gh") return null;
  return {
    tool,
    installed: raw.installed === true,
    signedIn: raw.signedIn === true,
    canInstall: raw.canInstall === true,
    installHint: text(raw.installHint) ?? "",
    available: raw.available === true,
  };
}

/** What the button says and does for a status. */
export function cliButton(s: CliStatus, hasToken: boolean): CliButton {
  if (!s.installed) {
    return s.canInstall
      ? { label: `Install ${s.tool} and sign in`, needsAction: true, actionable: true }
      : { label: `${s.tool} is not installed`, needsAction: true, actionable: false };
  }
  if (!s.signedIn) return { label: `Sign in ${s.tool}`, needsAction: true, actionable: hasToken };
  return { label: `${s.tool} signed in`, needsAction: false, actionable: false };
}

/**
 * The status, or null when this core predates the route (404) or answered something else. Other errors throw.
 * No GitLab URL is sent: the core uses the host the saved token was saved for, never one the page names.
 */
export async function readCliStatus(client: CoreClient, provider: CliProvider): Promise<CliStatus | null> {
  try {
    return decodeCliStatus(await call(client, "GET", `/auth/me/cli-status?provider=${provider}`));
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

/** The core allows a Homebrew install 10 minutes, then signs in; the page must outwait it. */
export const CLI_SETUP_TIMEOUT_MS = 11 * 60_000;

/**
 * Runs the setup; answers the new status and the one line to show (install result, then sign-in note). A Homebrew
 * install can take minutes; it keeps running on the core if the page closes, bounded by the core's own time limit.
 */
export async function runCliSetup(client: CoreClient, provider: CliProvider): Promise<{ status: CliStatus | null; note: string | null }> {
  const body = await call(client, "POST", "/auth/me/cli-setup", { provider }, undefined, undefined, CLI_SETUP_TIMEOUT_MS);
  if (!isRecord(body)) return { status: null, note: null };
  const install = isRecord(body.install) ? text(body.install.message) : null;
  const login = isRecord(body.cliLogin) ? text(body.cliLogin.message) : null;
  const note = [install, login].filter((t): t is string => !!t).join(" ");
  return { status: decodeCliStatus(body.status), note: note || null };
}
