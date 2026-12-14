import { useEffect, useState, useCallback } from 'react';
import type { LiveSession } from '../../lib/api-types';
import { authFetch, getServerUrl } from '../../lib/config';

export function useRemoteSessions() {
  const [sessions, setSessions] = useState<LiveSession[]>([]);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const url = await getServerUrl();
      const res = await authFetch(`${url}/kb/live/sessions`);
      if (res.ok) {
        const data = await res.json();
        // A malformed answer must not reach render as a non-array.
        setSessions(Array.isArray(data?.sessions) ? data.sessions : []);
      }
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;

    // Poll the JSON list endpoint on a short cadence. An SSE stream at
    // /kb/live/sessions/stream was attempted, but the server never implemented
    // one — its GET /kb/live/sessions prefix-match returned one-shot JSON, so
    // the reader parsed JSON as SSE, never saw a `data:` frame, and reconnected
    // forever (RemoteSessionBanner never got data). Polling is simpler and
    // fully covers a discovery banner's needs.
    // Each chain carries the generation it started under. A restart bumps the
    // counter, so an in-flight iteration of the old chain sees a stale run and
    // does not re-arm; without this every visibility change adds a poller.
    let generation = 0;
    const loop = async (run: number) => {
      if (!active || run !== generation) return;
      await refresh();
      if (active && run === generation) timer = setTimeout(() => loop(run), 4000);
    };

    const restart = () => {
      generation += 1;
      if (timer) clearTimeout(timer);
      timer = null;
      loop(generation);
    };

    restart();

    // Refresh immediately when the panel becomes visible again.
    const onVisible = () => {
      if (document.visibilityState === 'visible') restart();
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      active = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  return { sessions, loading, refresh };
}
