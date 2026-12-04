// Pairing with the desktop app: the code shown in Settings → Chrome extension.
// Kept free of value imports so the Node test runner can load it directly.
import type { PostAuthLoginResponse200 } from '../lib/api-types';

const PAIR_TIMEOUT_MS = 15_000;

/** Trim, upper-case, drop spaces and dashes: `ab12-cd34` and ` AB12 CD34 ` both become `AB12CD34`. */
export function normalizePairCode(input: string): string {
  return input.trim().toUpperCase().replace(/[\s-]/g, '');
}

export function isCompletePairCode(code: string): boolean {
  return /^[A-Z0-9]{8}$/.test(code);
}

export class PairError extends Error {
  status: number;
  code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = 'PairError';
    this.status = status;
    this.code = code;
  }
}

/** POST {serverUrl}/auth/pair. Returns the same session body as /auth/login; throws PairError otherwise. */
export async function pairWithDesktop(
  serverUrl: string,
  code: string,
  signal?: AbortSignal,
): Promise<PostAuthLoginResponse200> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PAIR_TIMEOUT_MS);
  const onAbort = () => ctrl.abort();
  if (signal?.aborted) ctrl.abort();
  signal?.addEventListener('abort', onAbort);
  try {
    const r = await fetch(`${serverUrl}/auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
      signal: ctrl.signal,
    });
    let data: unknown = null;
    try {
      data = await r.json();
    } catch {
      data = null;
    }
    if (r.status === 200) {
      const s = data as { accessToken?: unknown; refreshToken?: unknown } | null;
      if (
        !s ||
        typeof s.accessToken !== 'string' ||
        !s.accessToken ||
        typeof s.refreshToken !== 'string' ||
        !s.refreshToken
      ) {
        throw new PairError('Unexpected answer from the desktop app.', r.status, 'BAD_RESPONSE');
      }
      return data as PostAuthLoginResponse200;
    }
    const env = (data as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    const errCode = typeof env?.code === 'string' ? env.code : 'UPSTREAM_ERROR';
    const message = typeof env?.message === 'string' ? env.message : `Server error ${r.status}`;
    throw new PairError(message, r.status, errCode);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** The line shown under the pairing field for any failure of pairWithDesktop. */
export function pairErrorMessage(err: unknown): string {
  if (err instanceof PairError) {
    if (err.code === 'PAIR_CODE_INVALID' || err.status === 401) {
      return 'That code is wrong or has expired. Show a new one in the desktop app: Settings → Chrome extension.';
    }
    if (err.status === 429) return 'Too many tries. Wait a minute and try again.';
    return err.message;
  }
  if (err instanceof DOMException && err.name === 'AbortError') {
    return 'Server not responding — check that it is running.';
  }
  // fetch() rejects with a TypeError when the connection itself fails.
  if (err instanceof TypeError) return 'Desktop app not running. Open LLM-IDE, then try again.';
  return err instanceof Error ? err.message : 'Pairing failed';
}
