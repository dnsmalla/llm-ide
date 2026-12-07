// The structure check: is this loop's list of steps one that runs correctly? Every rule is read from the process
// catalog (needs, requirements), never written per loop, so a new process or loop is covered without a code change here.
// Errors block ▶ Run; warnings are shown. The Factory has its own validator and returns nothing here.
import { isCheckOnlyLoop } from "./check-only.ts";
import { insertStageAt, removeStage } from "./compose.ts";
import { isNativeRunnable, type LoopDefinition, type LoopStage } from "./model.ts";
import { PROCESS_BY_ID, procOf, processDef, type ProcessId } from "./processes.ts";

export interface Issue {
  stepId?: string;
  /** One plain sentence naming the steps. */
  text: string;
  fix?: { label: string; apply(loop: LoopDefinition): LoopDefinition };
}
export interface StructureEnv {
  testCommand: string | null;
  isFactory: boolean;
  /** True while the project's test command is still being detected: the "no test command" rule waits instead of flashing an error. */
  commandPending?: boolean;
}
export interface Structure { errors: Issue[]; warnings: Issue[] }

const q = (s: LoopStage): string => `“${s.name || "Untitled step"}”`;
const nameOf = (id: ProcessId): string => PROCESS_BY_ID[id].name;
const TEST_SHELLS: readonly ProcessId[] = ["shell.test", "shell.test-baseline"];
const SHELLS: readonly ProcessId[] = [...TEST_SHELLS, "shell.command"];
const blank = (v: string | null | undefined): boolean => (v ?? "").trim() === "";
const checkIsEmpty = (c: unknown): boolean => {
  const k = (typeof c === "object" && c !== null ? c : {}) as Record<string, unknown>;
  const list = (x: unknown) => Array.isArray(x) && x.length > 0;
  return !(list(k.requiredPaths) || list(k.outputRules) || list(k.lineLimits) || list(k.sectionRules) || list(k.citationGlobs) || k.verdict !== undefined);
};

export function checkLoopStructure(loop: LoopDefinition, env: StructureEnv): Structure {
  const out: Structure = { errors: [], warnings: [] };
  if (env.isFactory) return out;
  const stages = loop.config.stages;
  const on = stages.filter((s) => s.enabled !== false);
  if (on.length === 0) {
    out.errors.push({ text: "This loop has no enabled step. Add a process or turn a step on." });
    return out;
  }
  const insertBefore = (id: ProcessId, stepId: string) => (l: LoopDefinition) => insertStageAt(l, Math.max(0, l.config.stages.findIndex((s) => s.id === stepId)), PROCESS_BY_ID[id].template(env.testCommand));
  const insertAfter = (id: ProcessId, stepId: string) => (l: LoopDefinition) => insertStageAt(l, l.config.stages.findIndex((s) => s.id === stepId) + 1, PROCESS_BY_ID[id].template(env.testCommand));
  const seen = new Map<ProcessId, number>();
  let worktreeDone = false;
  let commandDone = false;
  // Only a step's own non-empty command counts: the project having a detected command does not make an empty Run tests step run.
  const testShells = on.filter((s) => { const p = procOf(s); return p !== undefined && TEST_SHELLS.includes(p); });
  const hasCommand = testShells.some((s) => !blank(s.command));

  on.forEach((s, i) => {
    if (!isNativeRunnable(s)) out.errors.push({ stepId: s.id, text: `${q(s)} is a ${s.kind} step, which this app cannot run yet. Remove it or turn it off.`, fix: { label: "Remove it", apply: (l) => removeStage(l, s.id) } });
    if (s.kind === "skill" && blank(s.skillId)) out.errors.push({ stepId: s.id, text: `${q(s)} has no skill chosen. Pick the skill it runs.` });
    if (s.kind === "artifactCheck" && checkIsEmpty(s.check)) out.errors.push({ stepId: s.id, text: `${q(s)} checks nothing: add the files it must find (required paths) or a rule in its Check JSON.` });
    const p = procOf(s);
    if (!p) return;
    if (SHELLS.includes(p) && blank(s.command)) {
      const isTest = TEST_SHELLS.includes(p);
      const text = isTest ? `${q(s)} has no test command. Set the command the tests run with.` : `${q(s)} has no command. Set the command it runs.`;
      const cmd = env.testCommand;
      out.errors.push({ stepId: s.id, text, ...(isTest && cmd ? { fix: { label: `Use detected command: ${cmd}`, apply: (l: LoopDefinition) => ({ ...l, config: { ...l.config, stages: l.config.stages.map((x) => (x.id === s.id ? { ...x, command: cmd } : x)) } }) } } : {}) });
    }
    const def = processDef(p);
    if (!def) return;
    const earlier = on.slice(0, i).map(procOf);
    const later = on.slice(i + 1);

    for (const need of def.needs) {
      if (need.from.some((f) => earlier.includes(f))) continue;
      const producer = need.from.find((f) => PROCESS_BY_ID[f].produces.includes(need.artifact)) ?? need.from[0];
      const text = `${q(s)} needs ${need.artifact.toLowerCase()} from an earlier step (${need.from.map(nameOf).join(" or ")}), and none comes before it.`;
      (need.hard ? out.errors : out.warnings).push({ stepId: s.id, text: need.hard ? text : text.replace(/ needs /, " works better with "), fix: { label: `Add ${nameOf(producer)} before it`, apply: insertBefore(producer, s.id) } });
    }

    const follow = def.requires.mustBeFollowedBy;
    if (follow && !later.some((t) => { const tp = procOf(t); return tp !== undefined && follow.includes(tp) && t.severity === "blocking"; })) {
      out.errors.push({ stepId: s.id, text: `${q(s)} changes code but no blocking ${follow.map((f) => nameOf(f).toLowerCase()).join(" or ")} step comes after it, so nothing would check the change.`, fix: { label: `Add ${nameOf(follow[0])} after it`, apply: insertAfter(follow[0], s.id) } });
    }

    if (def.requires.worktree && !loop.config.alwaysUseWorktree && !worktreeDone) {
      worktreeDone = true;
      const text = `${q(s)} edits code, so the loop must run in an isolated worktree.`;
      out.errors.push(isCheckOnlyLoop(loop) ? { stepId: s.id, text } : { stepId: s.id, text, fix: { label: "Run in an isolated worktree", apply: (l) => ({ ...l, config: { ...l.config, alwaysUseWorktree: true } }) } });
    }

    // With no test step at all the need / followed-by rules already say what to add; an empty test step has its own error.
    if (def.requires.testCommand && !hasCommand && testShells.length === 0 && !env.testCommand && !env.commandPending && !commandDone) {
      commandDone = true;
      out.errors.push({ stepId: s.id, text: `${q(s)} needs a test command, and none was detected or set. Set one in a Run tests step (or add a test script to the project).` });
    }

    const count = (seen.get(p) ?? 0) + 1;
    seen.set(p, count);
    if (def.requires.unique && count > 1) out.errors.push({ stepId: s.id, text: `${q(s)} is a second ${def.name} step; a loop can have only one.`, fix: { label: "Remove this one", apply: (l) => removeStage(l, s.id) } });
  });

  if (!on.some((s) => s.severity === "blocking")) out.warnings.push({ text: "No step is a blocking gate, so this loop can never fail a run; it only reports." });
  return out;
}

/** The first error's text, or null: what ▶ Run refuses with. */
export const structureRefusal = (loop: LoopDefinition, env: StructureEnv): string | null => {
  const e = checkLoopStructure(loop, env).errors[0];
  return e ? `“${loop.name}” is not set up to run: ${e.text}` : null;
};
