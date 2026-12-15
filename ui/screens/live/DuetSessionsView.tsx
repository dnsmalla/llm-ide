// The presentational Hub session list in the Duet workspace sidebar. The host component below loads sessions from the
// same chat runtime the Hub Agent chat uses; keeping the view separate makes its selected/empty states testable.
import type { ReactNode } from "react";

export interface DuetSessionRow {
  id: string;
  title: string;
  mode?: string | null;
}

export interface DuetSessionsViewProps {
  sessions: readonly DuetSessionRow[];
  activeId: string | null;
  loading?: boolean;
  error?: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
}

function PlusIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function sessionLabel(mode: string | null | undefined): string {
  if (mode === "execute") return "Execute";
  if (mode === "ask") return "Ask";
  return "Hub Agent";
}

export function DuetSessionsView({ sessions, activeId, loading = false, error = null, onSelect, onNew }: DuetSessionsViewProps): ReactNode {
  return (
    <section className="lv-sessions" aria-label="Sessions">
      <div className="lv-sessions-head">
        <span className="lv-sessions-title">Sessions</span>
        <button type="button" className="lv-session-new" onClick={onNew} aria-label="New Hub Agent chat" title="New Hub Agent chat"><PlusIcon /></button>
      </div>
      {error ? <p className="lv-session-note" role="alert">{error}</p> : loading ? <p className="lv-session-note" role="status">Loading sessions…</p> : sessions.length === 0 ? <p className="lv-session-note">No sessions yet. Start a conversation with Hub Agent.</p> : (
        <ul className="lv-session-list" aria-label="Hub Agent sessions">
          {sessions.map((s) => (
            <li key={s.id}>
              <button type="button" className="lv-session" aria-current={activeId === s.id ? "true" : undefined} onClick={() => onSelect(s.id)} title={s.title || "New chat"}>
                <span className="lv-session-title">{s.title || "New chat"}</span>
                <span className="lv-session-meta">{sessionLabel(s.mode)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
