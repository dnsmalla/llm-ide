// The Duet section's workspace. Meeting capture records a live meeting; Agent meeting is the project status meeting;
// AI Office shows the same agents at desks; Hub Agent is the always-on assistant. All panels stay mounted and the
// hidden ones are only hidden: a capture keeps running while another tab shows, and a running meeting is not cancelled.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { MeetingCommand, MeetingCommandKind, MeetingStatus } from "../meeting/meeting-control.ts";

/** What the Agent meeting panel is told: a start request, the office's command, and where it reports its status. */
export interface AgentControl { startRequest?: number; command?: MeetingCommand; onStatus?(status: MeetingStatus): void }

export type LiveTab = "online" | "agent" | "office" | "hub";

export interface LiveTabsProps {
  /** The Meeting capture panel. Always mounted. Absent over SSH, where capture has no server counterpart. */
  online?: ReactNode;
  /** The Agent meeting panel for its current visibility, the AI Office's start request and control command. Mounted on first open, then kept. */
  agent: ((visible: boolean, control?: AgentControl) => ReactNode) | null;
  /** The AI Office panel, beside its Agent meeting. Receives the tab actions and the meeting's status and control; it is shown only when Agent meeting is available. Mounted on first open, then kept. */
  office?: ((visible: boolean, actions: { openAgent(): void; startAgent(): void; meeting: MeetingStatus | null; control(kind: MeetingCommandKind): void }) => ReactNode) | null;
  /** The Hub Agent panel. Mounted on first open, then kept. */
  hub?: ((visible: boolean) => ReactNode) | null;
  /** Optional Hub session list for the workspace sidebar. `openHub` switches the main window to the Hub tab. */
  sessions?: (openHub: () => void) => ReactNode;
  /** Subscribes to "start capture" requests (tray, notification): `show` switches to Meeting capture so the capture is seen. Returns the unsubscribe function. */
  onCaptureRequest?(show: () => void): () => void;
  initialTab?: LiveTab;
}

/** Small inline glyphs for the three modes. The labels carry the meaning; these only help scanning. */
function TabIcon({ tab }: { tab: LiveTab }) {
  if (tab === "online") {
    return (
      <svg className="lv-tab-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <rect x="1.5" y="3.5" width="9" height="9" rx="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
        <path d="M10.5 6.5 14 4.8v6.4l-3.5-1.7" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      </svg>
    );
  }
  if (tab === "agent") {
    return (
      <svg className="lv-tab-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <circle cx="5.5" cy="5.5" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="10.7" cy="6.2" r="1.8" fill="none" stroke="currentColor" strokeWidth="1.3" />
        <path d="M1.8 13.2c.1-2.3 1.5-3.5 3.7-3.5s3.6 1.2 3.7 3.5M9 11.1c.6-.9 1.5-1.4 2.8-1.4 1.9 0 3 1 3.1 3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      </svg>
    );
  }
  if (tab === "office") {
    return (
      <svg className="lv-tab-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <rect x="1.5" y="2.5" width="5" height="4" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
        <rect x="9.5" y="2.5" width="5" height="4" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
        <rect x="1.5" y="9.5" width="5" height="4" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
        <rect x="9.5" y="9.5" width="5" height="4" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
      </svg>
    );
  }
  return (
    <svg className="lv-tab-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M8 1.7 9.6 5l3.7.5-2.7 2.6.6 3.7L8 10.1l-3.2 1.7.6-3.7L2.7 5.5 6.4 5 8 1.7Z" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
    </svg>
  );
}

export function LiveTabs({ online, agent, office, hub, sessions, onCaptureRequest, initialTab = "online" }: LiveTabsProps) {
  const [tab, setTab] = useState<LiveTab>(initialTab);
  const [agentOpened, setAgentOpened] = useState(initialTab === "agent" || (online === undefined && agent !== null && hub === undefined));
  const [officeOpened, setOfficeOpened] = useState(initialTab === "office");
  const [hubOpened, setHubOpened] = useState(initialTab === "hub" || (online === undefined && agent === null && hub !== undefined));
  // The AI Office's start button only carries a request; the Agent meeting tab consumes it. Opening the tab never starts.
  const [startRequest, setStartRequest] = useState(0);
  // The office's control of a mounted meeting: a command per click (it never switches tabs), and the meeting's status back.
  const [command, setCommand] = useState<MeetingCommand | undefined>(undefined);
  const [meetingStatus, setMeetingStatus] = useState<MeetingStatus | null>(null);
  const reportMeeting = useCallback((status: MeetingStatus) => setMeetingStatus(status), []);
  const control = (kind: MeetingCommandKind) => setCommand((prev) => ({ seq: (prev?.seq ?? 0) + 1, kind }));
  useEffect(() => onCaptureRequest?.(() => setTab("online")), [onCaptureRequest]);
  const officeView = agent && office ? office : null;
  const tabs: LiveTab[] = [
    ...(online !== undefined ? ["online" as const] : []),
    ...(agent ? ["agent" as const] : []),
    ...(officeView ? ["office" as const] : []),
    ...(hub ? ["hub" as const] : []),
  ];
  const shown: LiveTab = tabs.includes(tab) ? tab : (tabs[0] ?? "online");
  useEffect(() => {
    if (shown === "agent") setAgentOpened(true);
    if (shown === "office") setOfficeOpened(true);
    if (shown === "hub") setHubOpened(true);
  }, [shown]);
  function choose(next: LiveTab) {
    if (!tabs.includes(next)) return;
    setTab(next);
    if (next === "agent") setAgentOpened(true);
    if (next === "office") setOfficeOpened(true);
    if (next === "hub") setHubOpened(true);
  }
  const openAgent = () => choose("agent");
  const startAgent = () => {
    choose("agent");
    setStartRequest((n) => n + 1);
  };
  return (
    <div className="lv-section lv-shell">
      <aside className="lv-sidebar" aria-label="Duet workspace">
        <div className="lv-sidebar-brand">
          <span className="lv-duet-mark" aria-hidden="true">D</span>
          <div>
            <h1 className="lv-duet-title">Duet</h1>
            <p className="lv-duet-subtitle">Meetings &amp; agents</p>
          </div>
        </div>
        <nav className="lv-side-nav" aria-label="Duet modes">
          <div className="lv-tabs" role="tablist" aria-label="Duet mode" aria-orientation="vertical">
            {online !== undefined && (
              <button type="button" role="tab" id="lv-tab-online" aria-selected={shown === "online"} aria-controls="lv-panel-online" className="lv-tab" title="Capture and transcribe a live meeting" onClick={() => choose("online")}>
                <TabIcon tab="online" />Meeting capture
              </button>
            )}
            {agent && (
              <button type="button" role="tab" id="lv-tab-agent" aria-selected={shown === "agent"} aria-controls="lv-panel-agent" className="lv-tab" title="Run an agent meeting about the open project" onClick={() => choose("agent")}>
                <TabIcon tab="agent" />Agent meeting
              </button>
            )}
            {officeView && (
              <button type="button" role="tab" id="lv-tab-office" aria-selected={shown === "office"} aria-controls="lv-panel-office" className="lv-tab" title="See the project's agents at their desks" onClick={() => choose("office")}>
                <TabIcon tab="office" />AI Office
              </button>
            )}
            {hub && (
              <button type="button" role="tab" id="lv-tab-hub" aria-selected={shown === "hub"} aria-controls="lv-panel-hub" className="lv-tab" title="Open the always-on Hub Agent for this project" onClick={() => choose("hub")}>
                <TabIcon tab="hub" />Hub Agent
              </button>
            )}
          </div>
        </nav>
        {hub ? sessions?.(() => choose("hub")) : null}
        <div className="lv-side-foot"><span className="lv-duet-tagline">{online !== undefined ? "Capture · Collaborate · Ask" : "Collaborate · Ask"}</span></div>
      </aside>
      <div className="lv-main">
        {online !== undefined && <div id="lv-panel-online" role="tabpanel" aria-labelledby="lv-tab-online" className="lv-panel" hidden={shown !== "online"}>{online}</div>}
        {agent && (
          <div id="lv-panel-agent" role="tabpanel" aria-labelledby="lv-tab-agent" className="lv-panel" hidden={shown !== "agent"}>
            {agentOpened && agent(shown === "agent", { startRequest, command, onStatus: reportMeeting })}
          </div>
        )}
        {officeView && (
          <div id="lv-panel-office" role="tabpanel" aria-labelledby="lv-tab-office" className="lv-panel" hidden={shown !== "office"}>
            {officeOpened && officeView(shown === "office", { openAgent, startAgent, meeting: meetingStatus, control })}
          </div>
        )}
        {hub && (
          <div id="lv-panel-hub" role="tabpanel" aria-labelledby="lv-tab-hub" className="lv-panel" hidden={shown !== "hub"}>
            {hubOpened && hub(shown === "hub")}
          </div>
        )}
      </div>
    </div>
  );
}
