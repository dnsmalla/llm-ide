// One cancellable operation at a time, for a screen's buttons. The caller maps a thrown value to its own error type.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface CancellableTask<E extends { code: string }> {
  busy: boolean;
  error: E | null;
  /** Runs `fn` with a fresh abort signal; at most one at a time. Resolves undefined on failure or cancel. */
  run: <R>(fn: (signal: AbortSignal) => Promise<R>) => Promise<R | undefined>;
  stop: () => void;
  clear: () => void;
}

export function useCancellableTask<E extends { code: string }>(mapThrown: (e: unknown, signal?: AbortSignal) => E): CancellableTask<E> {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<E | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const run = useCallback(async <R,>(fn: (signal: AbortSignal) => Promise<R>): Promise<R | undefined> => {
    if (abort.current) return undefined;
    const ac = new AbortController();
    abort.current = ac;
    setBusy(true);
    setError(null);
    try {
      return await fn(ac.signal);
    } catch (e) {
      const err = mapThrown(e, ac.signal);
      if (err.code !== "cancelled") setError(err);
      return undefined;
    } finally {
      abort.current = null;
      setBusy(false);
    }
  }, [mapThrown]);
  return useMemo(() => ({ busy, error, run, stop: () => abort.current?.abort(), clear: () => setError(null) }), [busy, error, run]);
}
