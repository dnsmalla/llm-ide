// The Live section's tabs. Online is the capture of a live online meeting; Agent is a status meeting the app's
// agents hold about the open project; Hub is the always-on hub agent. All panels stay mounted and the hidden ones
// are only hidden: a capture keeps running while another tab shows, and a running meeting is not cancelled.
import { useEffect, useState, type ReactNode } from "react";

export type LiveTab = "online" | "agent" | "hub";
export interface LiveTabControls { openTab(tab: LiveTab): void }

export interface LiveTabsProps {
  /** The Online panel. Always mounted. Absent over SSH, where capture has no server counterpart. */
  online?: ReactNode;
  /** The Agent panel for its current visibility, or null when this build or feature set has no agent meeting. Mounted on first open, then kept. */
  agent: ((visible: boolean, controls: LiveTabControls) => ReactNode) | null;
  /** The Hub panel. Mounted on first open, then kept. */
  hub?: ((visible: boolean, controls: LiveTabControls) => ReactNode) | null;
  /** Subscribes to "start capture" requests (tray, notification): `show` switches to Online so the capture is seen. Returns the unsubscribe function. */
  onCaptureRequest?(show: () => void): () => void;
  initialTab?: LiveTab;
}

export function LiveTabs({ online, agent, hub, onCaptureRequest, initialTab = "online" }: LiveTabsProps) {
  const [tab, setTab] = useState<LiveTab>(initialTab);
  const [agentOpened, setAgentOpened] = useState(initialTab === "agent" || (online === undefined && agent !== null && hub === undefined));
  const [hubOpened, setHubOpened] = useState(initialTab === "hub" || (online === undefined && agent === null && hub !== undefined));
  useEffect(() => onCaptureRequest?.(() => setTab("online")), [onCaptureRequest]);
  const tabs: LiveTab[] = [
    ...(online !== undefined ? ["online" as const] : []),
    ...(agent ? ["agent" as const] : []),
    ...(hub ? ["hub" as const] : []),
  ];
  const shown: LiveTab = tabs.includes(tab) ? tab : (tabs[0] ?? "online");
  useEffect(() => {
    if (shown === "agent") setAgentOpened(true);
    if (shown === "hub") setHubOpened(true);
  }, [shown]);
  function choose(next: LiveTab) {
    if (!tabs.includes(next)) return;
    setTab(next);
    if (next === "agent") setAgentOpened(true);
    if (next === "hub") setHubOpened(true);
  }
  const controls: LiveTabControls = { openTab: choose };
  return (
    <div className="lv-section">
      <div className="lv-tabs" role="tablist" aria-label="Kind of meeting">
        {online !== undefined && <button type="button" role="tab" id="lv-tab-online" aria-selected={shown === "online"} aria-controls="lv-panel-online" className="lv-tab" title="Capture a live online meeting" onClick={() => choose("online")}>Online</button>}
        {agent && <button type="button" role="tab" id="lv-tab-agent" aria-selected={shown === "agent"} aria-controls="lv-panel-agent" className="lv-tab" title="A status meeting held by the app's agents about the open project" onClick={() => choose("agent")}>Agent</button>}
        {hub && <button type="button" role="tab" id="lv-tab-hub" aria-selected={shown === "hub"} aria-controls="lv-panel-hub" className="lv-tab" title="The always-on Hub Agent for this project" onClick={() => choose("hub")}>Hub</button>}
      </div>
      {online !== undefined && <div id="lv-panel-online" role="tabpanel" aria-labelledby="lv-tab-online" className="lv-panel" hidden={shown !== "online"}>{online}</div>}
      {agent && (
        <div id="lv-panel-agent" role="tabpanel" aria-labelledby="lv-tab-agent" className="lv-panel" hidden={shown !== "agent"}>
          {agentOpened && agent(shown === "agent", controls)}
        </div>
      )}
      {hub && (
        <div id="lv-panel-hub" role="tabpanel" aria-labelledby="lv-tab-hub" className="lv-panel" hidden={shown !== "hub"}>
          {hubOpened && hub(shown === "hub", controls)}
        </div>
      )}
    </div>
  );
}
