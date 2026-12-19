import "./live.css";
import { lazy, Suspense, useCallback, useMemo } from "react";
import { core as shellCore, isSectionEnabled, shellBus, useFeatures, type SectionProps } from "@llmide/screens/shell";
import { LiveTabs, type AgentControl } from "./LiveTabs.tsx";
import { createCaptureHost } from "./host.ts";
import { LiveScreen, type LiveDeps } from "./LiveScreen.tsx";
import { setLiveRecording } from "../shell/live-status.ts";
import { createOfficeDeps } from "./office-host.ts";
import { registeredProjectId } from "../tasks/project.ts";
import type { MeetingRunDeps } from "../meeting/meeting-model.ts";
import type { MeetingCommandKind, MeetingStatus } from "../meeting/meeting-control.ts";
declare const __FEATURE_AUTO_TASKS__: boolean | undefined;
// The Agent tab's screen is its own chunk. Like the Auto Tasks screen (shell/screens.tsx) it is left out of a build
// compiled without the auto_tasks feature: the status meeting runs through that feature's task route.
const AgentMeeting = typeof __FEATURE_AUTO_TASKS__ === "undefined" || __FEATURE_AUTO_TASKS__ ? lazy(() => import("../meeting/index.tsx")) : null;
const AgentOffice = lazy(() => import("./Office.tsx"));
const HubAgent = lazy(() => import("./HubAgent.tsx"));
const HubSessions = lazy(() => import("./DuetSessions.tsx"));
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
  // The AI Office asks and starts through the same meeting task as the Agent meeting; it has no second model path.
  const run = useMemo<MeetingRunDeps>(() => ({ core: shellCore, projectId: (root) => registeredProjectId(shellCore, root) }), []);
  const officeDeps = useMemo(() => createOfficeDeps(run, shellCore), [run]);
  const agentPanel = (visible: boolean, { startRequest, command, onStatus }: AgentControl = {}) => AgentMeeting ? (
    <Suspense fallback={<p className="lv-loading" role="status">Loading Agent meeting…</p>}>
      <AgentMeeting active={active && visible} projectRoot={projectRoot} mode={mode} startRequest={startRequest} command={command} onStatus={onStatus} />
    </Suspense>
  ) : null;
  const officePanel = (visible: boolean, actions: { openAgent(): void; startAgent(): void; meeting: MeetingStatus | null; control(kind: MeetingCommandKind): void }) => (
    <Suspense fallback={<p className="lv-loading" role="status">Loading AI Office…</p>}>
      <AgentOffice
        active={active && visible}
        projectRoot={projectRoot}
        deps={officeDeps}
        onOpenAgentMeeting={actions.openAgent}
        onStartAgentMeeting={actions.startAgent}
        meeting={actions.meeting}
        onControlMeeting={actions.control}
      />
    </Suspense>
  );
  const hubPanel = (visible: boolean) => (
    <Suspense fallback={<p className="lv-loading" role="status">Loading Hub Agent…</p>}>
      <HubAgent
        active={active && visible}
        projectRoot={projectRoot}
        canSchedule={canSchedule}
        canInlineSchedule={canSchedule && mode === "local"}
      />
    </Suspense>
  );
  const sessionPanel = (openHub: () => void) => (
    <Suspense fallback={<p className="lv-session-note" role="status">Loading sessions…</p>}>
      <HubSessions onOpenHub={openHub} />
    </Suspense>
  );
  // NOTE: over SSH, Duet offers Agent meeting, AI Office and Hub Agent. Meeting capture reads this Mac's meeting apps
  // and writes notes locally, which has no server counterpart (capture_* stay local-only in ssh_parity.rs).
  if (mode === "ssh") {
    return <LiveTabs online={undefined} agent={agentOn ? agentPanel : null} office={agentOn ? officePanel : null} hub={hubPanel} sessions={sessionPanel} />;
  }
  return (
    <LiveTabs
      online={<LiveScreen active={active} deps={deps} />}
      agent={agentOn ? agentPanel : null}
      office={agentOn ? officePanel : null}
      hub={hubPanel}
      sessions={sessionPanel}
      onCaptureRequest={onCaptureRequest}
    />
  );
}
