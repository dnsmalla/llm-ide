// Plain-language tool steps: "Read src/app.ts", "Ran npm test". Pure over the tool's name and its raw args JSON,
// so a step reads the same live and from history. Unknown tools keep their own name.
import type { Part, ToolPart } from "./state";

export type StepState = "running" | "done" | "failed" | "stopped";
export type StepIcon = "file-code" | "terminal" | "search" | "globe" | "list-checks" | "wand-sparkles" | "plug" | "code";

export interface StepSummary { verb: string; target: string; icon: StepIcon }

/** The longest target shown on a step line; the full args stay in the step's body. */
export const STEP_TARGET_MAX = 80;

function argsOf(args: string): Record<string, unknown> {
  if (!args || args.length > 20_000) return {};
  try {
    const o: unknown = JSON.parse(args);
    return o && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, unknown>) : {};
  } catch { return {}; } // partial args while streaming
}

const pick = (o: Record<string, unknown>, ...keys: string[]): string => {
  for (const k of keys) { const v = o[k]; if (typeof v === "string" && v.trim()) return v.trim(); }
  return "";
};

function clip(s: string): string {
  const one = s.split("\n")[0]!.trim();
  return one.length > STEP_TARGET_MAX ? `${one.slice(0, STEP_TARGET_MAX - 1)}…` : one;
}

/** The last two path segments: enough to recognise a file without a long absolute path. */
function shortPath(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length <= 2 ? p : `…/${parts.slice(-2).join("/")}`;
}

// [running verb, finished verb, icon]
const KNOWN: Record<string, [string, string, StepIcon]> = {
  Read: ["Reading", "Read", "file-code"],
  Write: ["Writing", "Wrote", "file-code"],
  Edit: ["Editing", "Edited", "file-code"],
  MultiEdit: ["Editing", "Edited", "file-code"],
  NotebookEdit: ["Editing", "Edited", "file-code"],
  Bash: ["Running", "Ran", "terminal"],
  BashOutput: ["Reading output", "Read output", "terminal"],
  Grep: ["Searching", "Searched", "search"],
  Glob: ["Finding files", "Found files", "search"],
  LS: ["Listing", "Listed", "search"],
  WebFetch: ["Fetching", "Fetched", "globe"],
  WebSearch: ["Searching the web", "Searched the web", "globe"],
  TodoWrite: ["Updating tasks", "Updated tasks", "list-checks"],
  Task: ["Running agent", "Ran agent", "wand-sparkles"],
  Agent: ["Running agent", "Ran agent", "wand-sparkles"],
};

export function stepSummary(name: string, rawArgs: string, state: StepState): StepSummary {
  const a = argsOf(rawArgs);
  const live = state === "running";
  const known = Object.hasOwn(KNOWN, name) ? KNOWN[name] : undefined;
  if (known) {
    const [runVerb, doneVerb, icon] = known;
    const target = icon === "file-code" ? shortPath(pick(a, "file_path", "notebook_path", "path"))
      : name === "Bash" ? pick(a, "description", "command")
      : name === "Grep" || name === "Glob" ? pick(a, "pattern")
      : name === "LS" ? shortPath(pick(a, "path"))
      : name === "WebFetch" ? pick(a, "url")
      : name === "WebSearch" ? pick(a, "query")
      : name === "Task" || name === "Agent" ? pick(a, "description", "subagent_type")
      : "";
    return { verb: live ? runVerb : doneVerb, target: clip(target), icon };
  }
  // mcp__<server>__<tool>: show "server · tool" instead of the raw id.
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return { verb: `${mcp[1]} · ${mcp[2]!.replace(/_/g, " ")}`, target: "", icon: "plug" };
  return { verb: name || "Tool", target: "", icon: "code" };
}

export function stepState(tool: ToolPart, settled?: "stopped" | "failed"): StepState {
  return tool.result === null ? (settled ?? "running") : tool.result.isError ? "failed" : "done";
}

/** A run of consecutive tool steps this long or longer folds into one "N steps" row. */
export const GROUP_MIN = 3;

export type Segment<P extends Part = Part> =
  | { kind: "part"; part: P; index: number }
  | { kind: "group"; tools: Array<{ part: ToolPart; index: number }> };

/** Keeps text parts and short tool runs as they are; folds runs of GROUP_MIN+ consecutive tools into a group. */
export function segmentParts(parts: readonly Part[]): Segment[] {
  const out: Segment[] = [];
  let run: Array<{ part: ToolPart; index: number }> = [];
  const flush = () => {
    if (run.length >= GROUP_MIN) out.push({ kind: "group", tools: run });
    else for (const t of run) out.push({ kind: "part", part: t.part, index: t.index });
    run = [];
  };
  parts.forEach((p, i) => {
    if (p.kind === "tool") { run.push({ part: p, index: i }); return; }
    // Whitespace-only text between two tool calls does not break a run.
    if (p.kind === "text" && run.length > 0 && !(p.sealed.join("") + p.open + p.line).trim()) return;
    flush();
    out.push({ kind: "part", part: p, index: i });
  });
  flush();
  return out;
}

/** The line a folded group shows: the running step while live, else a count with any failures. */
export function stepGroupLabel(states: readonly StepState[]): string {
  const failed = states.filter((s) => s === "failed").length;
  const n = states.length;
  const base = `${n} steps`;
  return failed ? `${base} · ${failed} failed` : base;
}
