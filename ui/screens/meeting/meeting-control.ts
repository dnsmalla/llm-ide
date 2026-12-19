// The AI Office's control channel for the Agent meeting. The office sends one command; the mounted meeting runs it only
// when it is valid now, and reports its status back. The office never runs a meeting engine of its own.

export type MeetingCommandKind = "end" | "askEveryone" | "save";
/** One office click. `seq` grows per click, so the same kind sent twice is two commands. */
export interface MeetingCommand { seq: number; kind: MeetingCommandKind }
/** What the office can see of the meeting. `busy`: an agent is answering or agents are working together (agent-to-agent). `saved`: already filed in the Library. */
export interface MeetingStatus { phase: "idle" | "open" | "ended"; busy: boolean; canSave: boolean; saving: boolean; saved: boolean }

function allowed(kind: MeetingCommandKind, status: MeetingStatus): boolean {
  if (kind === "end") return status.phase === "open";
  if (kind === "askEveryone") return status.phase === "open" && !status.busy;
  return status.phase === "ended" && status.canSave && !status.saving && !status.saved;
}

/** A command is consumed once, valid or not; it runs only when the meeting is in the right state and a project is open. */
export function takeCommand(seen: number, cmd: MeetingCommand | undefined, status: MeetingStatus, projectRoot: string | null): { seen: number; run: MeetingCommandKind | null } {
  if (!cmd || cmd.seq <= seen) return { seen, run: null };
  return { seen: cmd.seq, run: projectRoot && allowed(cmd.kind, status) ? cmd.kind : null };
}

export interface OfficeMeetingActions { label: string; start: boolean; end: boolean; askEveryone: boolean; save: boolean }

/** The office's buttons and status line for a meeting, with the same validity rules as takeCommand. */
export function officeMeetingActions(status: MeetingStatus | null): OfficeMeetingActions {
  if (!status) return { label: "Meeting not opened yet", start: true, end: false, askEveryone: false, save: false };
  const label = status.phase === "idle" ? "Not started"
    : status.phase === "ended" ? "Ended"
      : status.busy ? "In progress, agents are working" : "In progress";
  // Starting an open meeting would replace nothing and say nothing; it is off until the meeting ends or is not yet started.
  // A start while a save is in flight would let the old save mark the new meeting as filed, so it waits for the save.
  return { label, start: status.phase !== "open" && !status.saving, end: allowed("end", status), askEveryone: allowed("askEveryone", status), save: allowed("save", status) };
}
