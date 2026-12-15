// One session list per chat runtime/UI store. ChatScreen and the Duet sidebar both read this store, so they share the
// same fetch, ordering and active session; sending a message moves the chat to the top once, for both readers.
import { useEffect, useSyncExternalStore } from "react";
import type { ChatStore, SessionSummary } from "./store";
import type { ChatUiStore } from "./ui-state";
import { sessionVisible } from "./surface-sessions";
import { coreStatusStore } from "../shell/runtime";

export interface SessionListState {
  sessions: SessionSummary[];
  loading: boolean;
  error: string | null;
}

export interface SessionListStore {
  getSnapshot(): SessionListState;
  subscribe(listener: () => void): () => void;
  setSessions(update: SessionSummary[] | ((current: SessionSummary[]) => SessionSummary[])): void;
  touch(id: string): void;
  setError(error: string | null): void;
  clearError(): void;
  refresh(key: string): void;
}

const byUi = new WeakMap<ChatUiStore, Map<string, SessionListStore>>();

interface InFlight { key: string; ac: AbortController; }

function makeStore(store: ChatStore, surface: string): SessionListStore {
  let state: SessionListState = { sessions: [], loading: true, error: null };
  const listeners = new Set<() => void>();
  let inFlight: InFlight | null = null;
  let lastKey: string | null = null;
  // A send may land while the first list is still in flight. Keep that local updatedAt/order across the response so a
  // stale server page cannot move the conversation back down the sidebar.
  const touched = new Map<string, number>();

  const emit = (next: SessionListState) => {
    if (next === state) return;
    state = next;
    for (const listener of [...listeners]) listener();
  };
  const patch = (part: Partial<SessionListState>) => emit({ ...state, ...part });

  const finish = (key: string, list: SessionSummary[]) => {
    lastKey = key;
    const sessions = list.filter((s) => sessionVisible(surface, s.id)).map((s) => {
      const local = touched.get(s.id);
      return local !== undefined && local > s.updatedAt ? { ...s, updatedAt: local } : s;
    }).sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
    emit({ sessions, loading: false, error: null });
  };

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setSessions(update) {
      const next = typeof update === "function" ? update(state.sessions) : update;
      if (next === state.sessions) return;
      emit({ ...state, sessions: next, error: null });
    },
    touch(id) {
      const i = state.sessions.findIndex((s) => s.id === id);
      if (i <= 0) return;
      const updatedAt = Date.now() / 1000;
      const s = { ...state.sessions[i]!, updatedAt };
      touched.set(id, updatedAt);
      emit({ ...state, sessions: [s, ...state.sessions.slice(0, i), ...state.sessions.slice(i + 1)] });
    },
    setError(error) { if (error !== state.error) patch({ error }); },
    clearError() { if (state.error !== null) patch({ error: null }); },
    refresh(key) {
      if (!key) return;
      if (lastKey === key && !inFlight) return;
      if (inFlight?.key === key) return;
      if (inFlight) inFlight.ac.abort();
      const ac = new AbortController();
      inFlight = { key, ac };
      patch({ loading: state.sessions.length === 0, error: null });
      store.listSessions({ limit: 100, offset: 0 }, ac.signal)
        .then((list) => { if (!ac.signal.aborted) finish(key, list); })
        .catch((e) => { if (!ac.signal.aborted) { lastKey = key; patch({ loading: false, error: e instanceof Error ? e.message : "Sessions could not be loaded." }); } })
        .finally(() => { if (inFlight?.ac === ac) inFlight = null; });
    },
  };
}

/** The shared session list for a chat runtime/UI store and surface. */
export function sessionListStore(ui: ChatUiStore, store: ChatStore, surface = "chat"): SessionListStore {
  let forSurface = byUi.get(ui);
  if (!forSurface) { forSurface = new Map(); byUi.set(ui, forSurface); }
  let existing = forSurface.get(surface);
  if (!existing) { existing = makeStore(store, surface); forSurface.set(surface, existing); }
  return existing;
}

/** Load and subscribe to the shared session list. List responses are deduplicated per revision. */
export function useSessionList(ui: ChatUiStore, store: ChatStore, surface = "chat") {
  const list = sessionListStore(ui, store, surface);
  const state = useSyncExternalStore(list.subscribe, list.getSnapshot, list.getSnapshot);
  const sessionsRev = useSyncExternalStore(ui.subscribe, () => ui.getSnapshot().sessionsRev, () => ui.getSnapshot().sessionsRev);
  const activeId = useSyncExternalStore(ui.subscribe, () => ui.getSnapshot().activeId, () => ui.getSnapshot().activeId);
  const restarts = useSyncExternalStore(coreStatusStore.subscribe, () => coreStatusStore.getSnapshot().status?.restarts ?? 0, () => 0);
  const coreState = useSyncExternalStore(coreStatusStore.subscribe, () => coreStatusStore.getSnapshot().status?.state ?? "unknown", () => "unknown");
  useEffect(() => {
    list.refresh(`${surface}:${sessionsRev}:${restarts}:${coreState}`);
  }, [list, surface, sessionsRev, restarts, coreState]);
  return { ...state, activeId, list };
}
