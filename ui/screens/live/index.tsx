import "./live.css";
import { lazy, Suspense, useCallback, useMemo } from "react";
import { core as shellCore, isSectionEnabled, shellBus, useFeatures, type SectionProps } from "@llmide/screens/shell";
import { LiveTabs } from "./LiveTabs.tsx";
import type { LiveTabControls } from "./LiveTabs.tsx";
import { createCaptureHost } from "./host.ts";
import { LiveScreen, type LiveDeps } from "./LiveScreen.tsx";
import { setLiveRecording } from "../shell/live-status.ts";
declare const __FEATURE_AUTO_TASKS__: boolean | undefined;
// The Agent tab's screen is its own chunk. Like the Auto Tasks screen (shell/screens.tsx) it is left out of a build
// compiled without the auto_tasks feature: the status meeting runs through that feature's task route.
const AgentMeeting = typeof __FEATURE_AUTO_TASKS__ === "undefined" || __FEATURE_AUTO_TASKS__ ? lazy(() => import("../meeting/index.tsx")) : null;
const HubAgent = lazy(() => import("./HubAgent.tsx"));
export default function Live({ active, projectRoot, mode }: SectionProps) {
  const deps = useMemo<LiveDeps>(() => ({ capture: createCaptureHost(), language: () => (globalThis.navigator?.language ?? "en").split("-")[0]!.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 35) || "en", openLibrary: () => shellBus.publish({ type: "goto-section", section: "library" }), onRecordingChange: setLiveRecording,
    onToggleRequest: (run) => {
      if (shellBus.takePending("live-capture")) run();
      return shellBus.subscribe("live-capture", () => { shellBus.takePending("live-capture"); run(); });
    },
    indexNote: async (note) => {
      if (!note.index) return "skipped";
      try { const r = await shellCore.requestRaw("/kb/index/notes", { method: "POST", body: { notes: [note.index] } }); return r.status >= 200 && r.status < 300 ? "indexed" : "failed"; } catch { return "failed"; }
    } }), []);
  const features = useFeatures();
  // "autotasks" is the section of the auto_tasks feature; the meeting is available exactly when that section is.
  const agentOn = AgentMeeting !== null && isSectionEnabled("task", features.usable);
  const canSchedule = isSectionEnabled("task", features.usable);
  const onCaptureRequest = useCallback((show: () => void) => shellBus.subscribe("live-capture", show), []);
  const agentPanel = (visible: boolean) => AgentMeeting ? (
    <Suspense fallback={<p className="lv-loading" role="status">Loading the agent meeting…</p>}>
      <AgentMeeting active={active && visible} projectRoot={projectRoot} mode={mode} />
    </Suspense>
  ) : null;
  const hubPanel = (visible: boolean, controls: LiveTabControls) => (
    <Suspense fallback={<p className="lv-loading" role="status">Loading the Hub Agent…</p>}>
      <HubAgent
        active={active && visible}
        projectRoot={projectRoot}
        controls={controls}
        canSchedule={canSchedule}
        canInlineSchedule={canSchedule && mode === "local"}
        canMeet={agentOn}
        canCapture={mode !== "ssh"}
      />
    </Suspense>
  );
  // NOTE: over SSH only the agent meeting is offered. Online capture reads this Mac's meeting apps and writes notes
  // locally, which has no server counterpart (capture_* stay local-only in ssh_parity.rs).
  if (mode === "ssh") {
    return <LiveTabs online={undefined} agent={agentOn ? agentPanel : null} hub={hubPanel} />;
  }
  return (
    <LiveTabs
      online={<LiveScreen active={active} deps={deps} />}
      agent={agentOn ? agentPanel : null}
      hub={hubPanel}
      onCaptureRequest={onCaptureRequest}
    />
  );
}
