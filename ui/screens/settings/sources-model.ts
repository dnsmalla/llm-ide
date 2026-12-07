import { hostErrorCode, hostErrorMessage } from "../../kit/src/host-error.ts";
// Pure parts of the "Repositories" group: its fixed texts, and error codes turned into plain sentences.

export const REPOS_TEXT = {
  removeConfirm: "Remove this folder from the allow-list? Its files and history are untouched.",
  saveOnly:
    "Check token verifies the saved token against the provider without storing or showing it again.",
  cloneGap:
    "Clone repository copies it into the active project's code/ folder and registers that folder with the core. A private repository needs a token: the one saved in this session is used, or paste one for this clone; it is not stored.",
} as const;

/** A plain sentence for a failed catalog or repo call; never the server's raw text. */
export function sourcesError(e: unknown): string {
  const code = hostErrorCode(e);
  switch (code) {
    case "VALIDATION_FAILED":
    case "INVALID_PATH":
      return "The core refused that path or value.";
    case "NOT_FOUND":
      return "The core does not know that entry.";
    case "TOO_MANY_REPOS":
    case "TOO_MANY_PROJECTS":
      return "The allow-list is full; remove an entry first.";
    case "SESSION_EXPIRED":
    case "NO_SESSION":
      return "Sign in again to manage sources.";
    case "UNREACHABLE":
    case "NETWORK":
      return "The core is not reachable right now.";
    case "TOKEN_UNAUTHORIZED":
      return "The saved token is invalid or has expired. Paste a new token and save it.";
    case "TOKEN_FORBIDDEN":
      return "The provider denied this request. Check the token's scopes, SSO or rate limit and try again.";
    case "PROVIDER_ERROR":
      return "The provider answered with an error. Check the instance URL; this does not necessarily mean the token is invalid.";
    case "TOKEN_REFUSED":
      return "The provider refused that token.";
    case "INVALID_BASE_URL":
      return "Enter a valid HTTPS GitLab instance URL without credentials, query or fragment.";
    case "PROVIDER_UNREACHABLE":
      return "The provider could not be reached. Check the URL and network; a LAN/VPN GitLab instance is not supported here.";
    case "TOKEN_RESPONSE_INVALID":
      return "The provider answered, but without a user for this token.";
    default:
      return hostErrorMessage(e) ? hostErrorMessage(e).slice(0, 200) : "The action failed.";
  }
}
