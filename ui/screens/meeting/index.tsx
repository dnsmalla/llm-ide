import "@llmide/ui-kit/styles.css";
import "../settings/settings.css"; // the kit's Button styles (as the Explorer's memory view and the SSH dialog do)
import "./meeting.css";
import { useMemo } from "react";
import { core, describeCoreError, shellBus, type SectionProps } from "@llmide/screens/shell";
import { registeredProjectId } from "../tasks/project.ts";
import { MeetingScreen, type MeetingDeps } from "./MeetingScreen.tsx";
import { allowProjectFolder, askAgent, meetingModelLabel, runAgentMeeting, saveChat, type MeetingRunDeps } from "./meeting-model.ts";
import { readAgents, readModerator, writeAgents, writeModerator } from "./agents.ts";
import { invokeHost, isHostAvailable } from "../shell/host.ts";
import { isMacPlatform } from "../chat/Composer.tsx";
import { createVoice, readSound, readVoices, writeSound } from "./speech.ts";
import type { MeetingCommand, MeetingStatus } from "./meeting-control.ts";

const run: MeetingRunDeps = { core, projectId: (root) => registeredProjectId(core, root) };

export default function Meeting({ active, projectRoot, mode, startRequest, command, onStatus }: SectionProps & { startRequest?: number; command?: MeetingCommand; onStatus?(status: MeetingStatus): void }) {
  const deps = useMemo<MeetingDeps>(() => ({
    ask: (root, question, to, args, signal) => askAgent(run, root, question, to, args, signal),
    runAgents: (root, args, signal) => runAgentMeeting(run, root, args, signal),
    save: (root, lines, signal) => saveChat(run, root, lines, signal),
    modelLabel: (signal) => meetingModelLabel(core, signal),
    openLibrary: () => shellBus.publish({ type: "goto-section", section: "library" }),
    // "model-routing" and "general" are Settings group ids (ui/screens/settings/groups.ts).
    openModelSettings: () => shellBus.publish({ type: "goto-section", section: "settings", anchor: "model-routing" }),
    openVoiceSettings: () => shellBus.publish({ type: "goto-section", section: "settings", anchor: "general" }),
    allowProject: (root) => allowProjectFolder(core, root),
    readAgents: (root) => readAgents(root),
    writeAgents: (root, agents) => writeAgents(root, agents),
    listSkills: async () => {
      const body = await core.request<{ skills?: Array<{ id?: unknown; name?: unknown }> } | null>("/kb/agent/skill-library", { timeoutMs: 5000 });
      const list = Array.isArray(body?.skills) ? body.skills : [];
      return list.flatMap((s) => (typeof s?.id === "string" && s.id ? [{ id: s.id, name: typeof s.name === "string" ? s.name : s.id }] : []));
    },
    voice: createVoice(),
    readSound: () => readSound(),
    writeSound: (prefs) => writeSound(prefs),
    readVoices: () => readVoices(),
    readModerator: () => readModerator(),
    writeModerator: (kind) => writeModerator(kind),
    // The Mac host starts the system's own Dictation in the focused box (as the Chat composer's mic does).
    // Not over SSH: the dictation commands are local-only there and the host would refuse them.
    explainError: (e) => describeCoreError(e),
    dictation: {
      available: isHostAvailable() && isMacPlatform() && mode !== "ssh",
      start: () => invokeHost<void>("start_system_dictation"),
      stop: () => invokeHost<void>("stop_system_dictation"),
    },
  }), [mode]);
  return <MeetingScreen active={active} projectRoot={projectRoot} deps={deps} startRequest={startRequest} command={command} onStatus={onStatus} />;
}
