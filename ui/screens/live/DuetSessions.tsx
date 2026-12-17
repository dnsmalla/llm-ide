// Hub Agent sessions for the Duet sidebar. It reads the same "hub" chat runtime and the same shared session-list
// store as HubAgent's ChatScreen, so ordering, selection and New chat stay in sync without a second fetch.
import { useRef } from "react";
import { chatRuntime } from "../chat/surface.tsx";
import { useSessionList } from "../chat/session-list.ts";
import { claimSession } from "../chat/surface-sessions.ts";
import { remoteProjectId } from "../shell/remote-selection.ts";
import { DuetSessionsView, type DuetSessionRow } from "./DuetSessionsView";

export default function DuetSessions({ onOpenHub }: { onOpenHub: () => void }) {
  const runtime = chatRuntime("hub");
  const sessionList = useSessionList(runtime.ui, runtime.store, "hub");

  const open = (id: string) => { runtime.ui.setActiveId(id); onOpenHub(); };

  const creating = useRef(false);
  const create = async () => {
    // A double click must not create two chats.
    if (creating.current) return;
    creating.current = true;
    try {
      const s = await runtime.store.createSession({ projectId: remoteProjectId() ?? undefined });
      claimSession("hub", s.id);
      sessionList.list.setSessions((cur) => [s, ...cur]);
      runtime.ui.setActiveId(s.id);
      runtime.ui.bumpSessions();
      onOpenHub();
    } catch (e) {
      sessionList.list.setError(e instanceof Error ? e.message : "A new Hub Agent chat could not be created.");
    } finally {
      creating.current = false;
    }
  };

  const rows: DuetSessionRow[] = sessionList.sessions.map((s) => ({ id: s.id, title: s.title, mode: s.mode }));
  return <DuetSessionsView sessions={rows} activeId={sessionList.activeId} loading={sessionList.loading} error={sessionList.error} onSelect={open} onNew={() => void create()} />;
}
