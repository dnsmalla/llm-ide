// The one-line note under the token field after Save / Clear token: whether the core also signed the glab / gh
// command-line tool in (or out). The core writes the sentence; this only checks its shape and picks the notice style.
// The note never carries the token, and the text is capped so a bad response cannot fill the settings card.

export type CliLoginNote = {
  /** The notice style: a success line, or a hint for a step that did not happen. */
  readonly tone: "ok" | "hint";
  readonly text: string;
};

const MAX_TEXT = 300;
const TONE_BY_STATUS: Readonly<Record<string, CliLoginNote["tone"]>> = {
  signed_in: "ok",
  signed_out: "ok",
  already_signed_in: "ok",
  not_installed: "hint",
  shared_server: "hint",
  failed: "hint",
};

/**
 * Reads the optional `cliLogin` field of a POST /auth/me/secrets response.
 * @param body the decoded response body (any shape; an unexpected one yields null)
 * @returns the note to show, or null when the response carries none
 */
export function cliLoginNoteOf(body: unknown): CliLoginNote | null {
  if (!body || typeof body !== "object") return null;
  const raw = (body as { cliLogin?: unknown }).cliLogin;
  if (!raw || typeof raw !== "object") return null;
  const { status, message } = raw as { status?: unknown; message?: unknown };
  if (typeof status !== "string" || typeof message !== "string") return null;
  const tone = TONE_BY_STATUS[status];
  const text = message.trim();
  if (!tone || !text) return null;
  return { tone, text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text };
}
