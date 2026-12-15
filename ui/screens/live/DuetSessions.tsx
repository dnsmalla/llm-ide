// Hub Agent sessions for the Duet sidebar. It reads the same "hub" chat runtime as HubAgent's ChatScreen, so selecting
// a row changes the open conversation and a new chat appears in both places without a second chat process.
import { useEffect, useState, useSyncExternalStore } from "react";
import { chatRuntime } from "../chat/surface.tsx";
import { claimSession, sessionVisible } from "../chat/surface-sessions.ts";
import { remoteProjectId } from "../shell/remote-selection.ts";
import { coreStatusStore } from "../shell/runtime";
import type { SessionSummary } from "../chat/store.ts";
import { DuetSessionsView, type DuetSessionRow } from "./DuetSessionsView";

export default function DuetSessions({ onOpenHub }: { onOpenHub: () => void }) {
  const runtime = chatRuntime("hub");
  const uiState = useSyncExternalStore(runtime.ui.subscribe, runtime.ui.getSnapshot, runtime.ui.getSnapshot);
  const restarts = useSyncExternalStore(coreStatusStore.subscribe, () => coreStatusStore.getSnapshot().status?.restarts ?? 0, () => 0);
  const coreState = useSyncExternalStore(coreStatusStore.subscribe, () => coreStatusStore.getSnapshot().status?.state ?? "unknown", () => "unknown");
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    runtime.store.listSessions({ limit: 100, offset: 0 }, ac.signal)
      .then((list) => { setSessions(list.filter((s) => sessionVisible("hub", s.id))); setError(null); })
      .catch((e) => { if (!ac.signal.aborted) setError(e instanceof Error ? e.message : "Hub Agent sessions could not be loaded."); })
      .finally(() => { if (!ac.signal.aborted) setLoading(false); });
    return () => ac.abort();
  }, [runtime, uiState.sessionsRev, restarts, coreState]);

  const open = (id: string) => { runtime.ui.setActiveId(id); onOpenHub(); };

  const create = async () => {
    try {
      const s = await runtime.store.createSession({ projectId: remoteProjectId() ?? undefined });
      claimSession("hub", s.id);
      runtime.ui.setActiveId(s.id);
      runtime.ui.bumpSessions();
      onOpenHub();
    } catch (e) {
      setError(e instanceof Error ? e.message : "A new Hub Agent chat could not be created.");
    }
  };

  const rows: DuetSessionRow[] = sessions.map((s) => ({ id: s.id, title: s.title, mode: s.mode }));
  return <DuetSessionsView sessions={rows} activeId={uiState.activeId} loading={loading} error={error} onSelect={open} onNew={() => void create()} />;
}
