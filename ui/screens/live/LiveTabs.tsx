// The Live section's two tabs. Online is the capture of a live online meeting; Agent is a status meeting the app's
// agents hold about the open project. Both panels stay mounted and the hidden one is only hidden: a capture keeps
// running while the Agent tab shows, and a running agent meeting is not cancelled by a tab switch.
import { useEffect, useState, type ReactNode } from "react";

export type LiveTab = "online" | "agent";

export interface LiveTabsProps {
  /** The Online panel. Always mounted. */
  online: ReactNode;
  /** The Agent panel for its current visibility, or null when this build or feature set has no agent meeting. Mounted on first open, then kept. */
  agent: ((visible: boolean) => ReactNode) | null;
  /** Subscribes to "start capture" requests (tray, notification): `show` switches to Online so the capture is seen. Returns the unsubscribe function. */
  onCaptureRequest?(show: () => void): () => void;
  initialTab?: LiveTab;
}

export function LiveTabs({ online, agent, onCaptureRequest, initialTab = "online" }: LiveTabsProps) {
  const [tab, setTab] = useState<LiveTab>(initialTab);
  const [agentOpened, setAgentOpened] = useState(initialTab === "agent");
  useEffect(() => onCaptureRequest?.(() => setTab("online")), [onCaptureRequest]);
  // Without an agent meeting (the feature is off) only Online exists, whatever tab was chosen before.
  const shown: LiveTab = agent ? tab : "online";
  const choose = (next: LiveTab) => {
    setTab(next);
    if (next === "agent") setAgentOpened(true);
  };
  return (
    <div className="lv-section">
      <div className="lv-tabs" role="tablist" aria-label="Kind of meeting">
        <button type="button" role="tab" id="lv-tab-online" aria-selected={shown === "online"} aria-controls="lv-panel-online" className="lv-tab" title="Capture a live online meeting" onClick={() => choose("online")}>Online</button>
        {agent && <button type="button" role="tab" id="lv-tab-agent" aria-selected={shown === "agent"} aria-controls="lv-panel-agent" className="lv-tab" title="A status meeting held by the app's agents about the open project" onClick={() => choose("agent")}>Agent</button>}
      </div>
      <div id="lv-panel-online" role="tabpanel" aria-labelledby="lv-tab-online" className="lv-panel" hidden={shown !== "online"}>{online}</div>
      {agent && (
        <div id="lv-panel-agent" role="tabpanel" aria-labelledby="lv-tab-agent" className="lv-panel" hidden={shown !== "agent"}>
          {agentOpened && agent(shown === "agent")}
        </div>
      )}
    </div>
  );
}
