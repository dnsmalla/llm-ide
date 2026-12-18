// What the AI Office needs from the shell: the same meeting answer task the Agent tab runs, the
// project-folder allow call, the agent-kit skill list, the per-project roster, and one error sentence.
import { askAgent, allowProjectFolder, type AskArgs, type MeetingRunDeps } from "../meeting/meeting-model.ts";
import type { AgentReply } from "../meeting/chat.ts";
import { readAgents, writeAgents, type MeetingAgents } from "../meeting/agents.ts";
import { describeCoreError } from "../shell/core-error.ts";
import type { CoreClient } from "../shell/core";

export interface OfficeDeps {
  ask(projectRoot: string, question: string, to: string, args: AskArgs, signal?: AbortSignal): Promise<AgentReply>;
  allowProject(projectRoot: string): Promise<void>;
  listSkills(): Promise<Array<{ id: string; name: string }>>;
  readAgents(projectRoot: string): MeetingAgents;
  writeAgents(projectRoot: string, agents: MeetingAgents): void;
  describeError(error: unknown): string;
}

export function createOfficeDeps(run: MeetingRunDeps, core: Pick<CoreClient, "request">): OfficeDeps {
  return {
    ask: (root, question, to, args, signal) => askAgent(run, root, question, to, args, signal),
    allowProject: (root) => allowProjectFolder(core, root),
    listSkills: async () => {
      const body = await core.request<{ skills?: Array<{ id?: unknown; name?: unknown }> } | null>("/kb/agent/skill-library", { timeoutMs: 5000 });
      const list = Array.isArray(body?.skills) ? body.skills : [];
      return list.flatMap((s) => (typeof s?.id === "string" && s.id ? [{ id: s.id, name: typeof s.name === "string" ? s.name : s.id }] : []));
    },
    readAgents: (root) => readAgents(root),
    writeAgents: (root, agents) => writeAgents(root, agents),
    describeError: (error) => describeCoreError(error),
  };
}
