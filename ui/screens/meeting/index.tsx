import "@llmide/ui-kit/styles.css";
import "../settings/settings.css"; // the kit's Button styles (as the Explorer's memory view and the SSH dialog do)
import "./meeting.css";
import { useMemo } from "react";
import { core, shellBus, type SectionProps } from "@llmide/screens/shell";
import { registeredProjectId } from "../tasks/project.ts";
import { MeetingScreen, type MeetingDeps } from "./MeetingScreen.tsx";
import { runMeeting } from "./meeting-model.ts";

export default function Meeting({ active, projectRoot }: SectionProps) {
  const deps = useMemo<MeetingDeps>(() => ({
    run: (root, signal) => runMeeting({ core, projectId: (r) => registeredProjectId(core, r) }, root, signal),
    openLibrary: () => shellBus.publish({ type: "goto-section", section: "library" }),
    // "model-routing" is the Settings group id (ui/screens/settings/groups.ts).
    openModelSettings: () => shellBus.publish({ type: "goto-section", section: "settings", anchor: "model-routing" }),
  }), []);
  return <MeetingScreen active={active} projectRoot={projectRoot} deps={deps} />;
}
