// The screen's door to the core's Extensions routes. A request function is injected (the shell's core
// client owns the base URL, the token and the nonce check); this module builds only fixed paths and
// JSON bodies, decodes every answer, and never sees a token. Routes that reach GitHub or the MCP
// registry are POSTs the user started; the GETs read the core's cache only.
import { ExtApiError, shellCode, toExtApiError, type ExtResponse } from "./errors.ts";
import {
  DecodeError,
  decodeActive,
  decodeCatalog,
  decodeCheck,
  decodeHealth,
  decodeInstalled,
  decodeItemResult,
  decodeOk,
  decodePreview,
  decodeRefresh,
  decodeRepair,
  decodeRollback,
  decodeUpdateApplied,
  type ActiveSummary,
  type CatalogPage,
  type CheckResult,
  type HealthResult,
  type InstalledList,
  type ItemResult,
  type RefreshResult,
  type RepairResult,
  type UpdateApplied,
  type UpdatePreview,
} from "./decoders.ts";

export interface ExtRequestOptions {
  signal?: AbortSignal;
  /** Routes that download from GitHub can take longer than the default request deadline. */
  slow?: boolean;
}

export interface ExtCore {
  request(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body: unknown, opts: ExtRequestOptions): Promise<ExtResponse>;
}

export interface ExtensionsApi {
  installed(signal?: AbortSignal): Promise<InstalledList>;
  active(signal?: AbortSignal): Promise<ActiveSummary>;
  catalog(q: { query: string; kind: string | null; limit: number; offset: number }, signal?: AbortSignal): Promise<CatalogPage>;
  refreshCatalog(signal?: AbortSignal): Promise<RefreshResult>;
  install(req: { url: string; path: string | null }, signal?: AbortSignal): Promise<ItemResult>;
  /** Add one exact owner/repo to this user's extension-source additions (Settings does the same). */
  allowSource(entry: string, signal?: AbortSignal): Promise<void>;
  toggle(req: { id: string; enabled: boolean; consents?: readonly string[]; commit?: string }, signal?: AbortSignal): Promise<ItemResult>;
  toggleMember(req: { id: string; memberId: string; enabled: boolean }, signal?: AbortSignal): Promise<ItemResult>;
  uninstall(id: string, signal?: AbortSignal): Promise<void>;
  checkUpdates(id: string | null, signal?: AbortSignal): Promise<CheckResult>;
  previewUpdate(req: { id: string; commit: string | null }, signal?: AbortSignal): Promise<UpdatePreview>;
  applyUpdate(req: { id: string; commit: string; consents: readonly string[] | null }, signal?: AbortSignal): Promise<UpdateApplied>;
  rollback(id: string, signal?: AbortSignal): Promise<UpdateApplied>;
  repair(id: string, signal?: AbortSignal): Promise<RepairResult>;
  check(kind: HealthKind, id: string, force: boolean, signal?: AbortSignal): Promise<HealthResult>;
}

const BASE = "/auth/me/extensions";
export type HealthKind = "mcp" | "plugin" | "skill-kit" | "catalog";

/** The one health-check call, shared by the catalog API and the older panes (one decoder, one path). */
export const checkHealth = async (core: ExtCore, kind: HealthKind, id: string, force: boolean, signal?: AbortSignal): Promise<HealthResult> => {
  let res: ExtResponse;
  try {
    res = await core.request("POST", `${BASE}/check`, force ? { kind, id, force: true } : { kind, id }, { signal, slow: true });
  } catch (e) {
    throw new ExtApiError(0, signal?.aborted ? "ABORTED" : shellCode(e));
  }
  if (res.status < 200 || res.status >= 300) throw toExtApiError(res);
  try {
    return decodeHealth(res.body);
  } catch (e) {
    if (e instanceof DecodeError) throw new ExtApiError(res.status, "BAD_RESPONSE");
    throw e;
  }
};

export function createExtensionsApi(core: ExtCore): ExtensionsApi {
  async function call<T>(method: "GET" | "POST" | "PUT", path: string, body: unknown, decode: (b: unknown) => T, opts: ExtRequestOptions = {}): Promise<T> {
    let res: ExtResponse;
    try {
      res = await core.request(method, path, body, opts);
    } catch (e) {
      if (e instanceof ExtApiError) throw e;
      if (opts.signal?.aborted) throw new ExtApiError(0, "ABORTED");
      throw new ExtApiError(0, shellCode(e));
    }
    if (res.status < 200 || res.status >= 300) throw toExtApiError(res);
    try {
      return decode(res.body);
    } catch (e) {
      if (e instanceof DecodeError) throw new ExtApiError(res.status, "BAD_RESPONSE");
      throw e;
    }
  }
  const post = <T>(path: string, body: unknown, decode: (b: unknown) => T, signal?: AbortSignal, slow = false): Promise<T> => call("POST", path, body, decode, { signal, slow });
  const put = <T>(path: string, body: unknown, decode: (b: unknown) => T, signal?: AbortSignal): Promise<T> => call("PUT", path, body, decode, { signal });
  const qs = (q: { query: string; kind: string | null; limit: number; offset: number }): string => {
    const p = new URLSearchParams();
    if (q.query !== "") p.set("q", q.query.slice(0, 200));
    if (q.kind) p.set("kind", q.kind);
    p.set("limit", String(Math.min(100, Math.max(1, Math.trunc(q.limit)))));
    p.set("offset", String(Math.max(0, Math.trunc(q.offset))));
    return p.toString();
  };
  return {
    installed: (signal) => call("GET", `${BASE}/installed`, undefined, decodeInstalled, { signal }),
    active: (signal) => call("GET", `${BASE}/active`, undefined, decodeActive, { signal }),
    catalog: (q, signal) => call("GET", `${BASE}/catalog?${qs(q)}`, undefined, decodeCatalog, { signal }),
    refreshCatalog: (signal) => post(`${BASE}/catalog/refresh`, {}, decodeRefresh, signal, true),
    install: (req, signal) => post(`${BASE}/install`, req.path ? { url: req.url, path: req.path } : { url: req.url }, decodeItemResult, signal, true),
    allowSource: async (entry, signal) => {
      // PUT replaces the whole user list: read it first. Only the exact owner/repo the model derived from the URL is added.
      const current = await call("GET", `${BASE}/allowlist`, undefined, (body) => {
        const raw = typeof body === "object" && body !== null ? (body as { user?: unknown }).user : undefined;
        return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
      }, { signal });
      await put(`${BASE}/allowlist`, { sources: current.includes(entry) ? current : [...current, entry] }, () => undefined, signal);
    },
    toggle: (req, signal) => post(`${BASE}/toggle`, { id: req.id, enabled: req.enabled, ...(req.consents && req.consents.length > 0 ? { consents: [...req.consents] } : {}), ...(req.enabled && req.commit ? { commit: req.commit } : {}) }, decodeItemResult, signal),
    toggleMember: (req, signal) => post(`${BASE}/toggle`, { id: req.id, members: [req.memberId], enabled: req.enabled }, decodeItemResult, signal),
    uninstall: (id, signal) => post(`${BASE}/uninstall`, { id }, decodeOk, signal),
    checkUpdates: (id, signal) => post(`${BASE}/updates/check`, id ? { id } : {}, decodeCheck, signal, true),
    previewUpdate: (req, signal) => post(`${BASE}/update/preview`, req.commit ? { id: req.id, commit: req.commit } : { id: req.id }, decodePreview, signal, true),
    applyUpdate: (req, signal) => post(`${BASE}/update`, req.consents && req.consents.length > 0 ? { id: req.id, commit: req.commit, consents: [...req.consents] } : { id: req.id, commit: req.commit }, decodeUpdateApplied, signal, true),
    rollback: (id, signal) => post(`${BASE}/rollback`, { id }, decodeRollback, signal),
    check: (kind, id, force, signal) => checkHealth(core, kind, id, force, signal),
    repair: (id, signal) => post(`${BASE}/repair`, { id }, decodeRepair, signal, true),
  };
}
