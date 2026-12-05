import "@llmide/ui-kit/styles.css";
import "../settings/settings.css"; // the kit's Button styles (as the Explorer's memory view and the SSH dialog do)
import "./meeting.css";
import { useMemo } from "react";
import { core, shellBus, type SectionProps } from "@llmide/screens/shell";
import { registeredProjectId } from "../tasks/project.ts";
import { MeetingScreen, type MeetingDeps } from "./MeetingScreen.tsx";
import { allowProjectFolder, askAgent, meetingModelLabel, saveChat, type MeetingRunDeps } from "./meeting-model.ts";
import { readAgents, writeAgents } from "./agents.ts";
import { createVoice, readSound, readVoices, writeSound } from "./speech.ts";

const run: MeetingRunDeps = { core, projectId: (root) => registeredProjectId(core, root) };

export default function Meeting({ active, projectRoot }: SectionProps) {
  const deps = useMemo<MeetingDeps>(() => ({
    ask: (root, question, to, args, signal) => askAgent(run, root, question, to, args, signal),
    save: (root, lines) => saveChat(run, root, lines),
    modelLabel: () => meetingModelLabel(core),
    openLibrary: () => shellBus.publish({ type: "goto-section", section: "library" }),
    // "model-routing" and "general" are Settings group ids (ui/screens/settings/groups.ts).
    openModelSettings: () => shellBus.publish({ type: "goto-section", section: "settings", anchor: "model-routing" }),
    openVoiceSettings: () => shellBus.publish({ type: "goto-section", section: "settings", anchor: "general" }),
    allowProject: (root) => allowProjectFolder(core, root),
    readAgents: (root) => readAgents(root),
    writeAgents: (root, agents) => writeAgents(root, agents),
    voice: createVoice(),
    readSound: () => readSound(),
    writeSound: (prefs) => writeSound(prefs),
    readVoices: () => readVoices(),
  }), []);
  return <MeetingScreen active={active} projectRoot={projectRoot} deps={deps} />;
}
