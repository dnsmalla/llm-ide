// The Settings CoreClient for SSH server mode: phone pairing (POST /host-api/pin, GET /host-api/devices,
// DELETE /host-api/devices/:id) goes through the host command `ssh_host_api_request`, which forwards one allowed request
// to the verified server core with the session the host has bound (chat_bind_session). The webview sends no token. The
// host answers {status, body} for any HTTP status, or rejects with a coded error (bad_request, no_session, not_ssh,
// owner_session_unavailable, unreachable, bad_core_response).
import { invokeHost } from "../shell/host.ts";
import { ApiError, type CoreClient, type CoreResponse } from "./core-api.ts";

export interface SshPairingClientDeps {
  invoke?: (command: string, args: Record<string, unknown>) => Promise<unknown>;
}

/** A host rejection carries a lowercase code; the UI maps UPPER_CASE codes (errors.ts). */
function hostRejection(e: unknown): ApiError {
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^[a-z_]{3,32}$/.test(code)) return new ApiError(0, code.toUpperCase());
  return new ApiError(0, "UNREACHABLE");
}

/** The host's {status, body} as the CoreResponse `call` expects; a body that is not JSON reads as null (BAD_RESPONSE
 *  on a 2xx from the decoders, HTTP_<status> on a refusal). */
function toCoreResponse(raw: unknown): CoreResponse {
  const r = typeof raw === "object" && raw !== null ? (raw as { status?: unknown; body?: unknown }) : {};
  if (!Number.isInteger(r.status) || (r.status as number) < 100 || (r.status as number) > 599 || typeof r.body !== "string") {
    throw new ApiError(0, "BAD_RESPONSE");
  }
  let body: unknown = null;
  try { body = JSON.parse(r.body); } catch { body = null; }
  return { status: r.status as number, body };
}

export function sshPairingClient({ invoke = invokeHost }: SshPairingClientDeps = {}): CoreClient {
  return {
    async request(method, path, body, signal) {
      if (body !== undefined) throw new ApiError(0, "BAD_REQUEST"); // the host command carries no body (pairing needs none)
      if (signal?.aborted) throw new ApiError(0, "ABORTED");
      let raw: unknown;
      try {
        raw = await invoke("ssh_host_api_request", { method, path });
      } catch (e) {
        if (e instanceof ApiError) throw e;
        if (signal?.aborted) throw new ApiError(0, "ABORTED");
        throw hostRejection(e);
      }
      if (signal?.aborted) throw new ApiError(0, "ABORTED");
      return toCoreResponse(raw);
    },
  };
}
