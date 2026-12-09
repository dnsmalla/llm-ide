import type { LoopDefinition } from "./model.ts";
import { applyTemplate, type LoopTemplate } from "./templates.ts";
import type { LoopSpec } from "../../../../loop-kit/packages/generator/src/index.ts";

/** Materialise a host-neutral generated spec onto a runnable recipe's stage machinery. */
export function loopFromGeneratedSpec(spec: LoopSpec, base: LoopTemplate, testCommand: string | null): LoopDefinition {
  const template = applyTemplate(base, testCommand);
  const sources = template.stages;
  const skillSource = sources.find((s) => s.kind === "skill") ?? sources[0];
  const testSource = sources.find((s) => s.kind === "shellCommand" || s.kind === "regressionSweep") ?? sources[sources.length - 1];
  const stages = spec.stages.map((stage, i) => {
    const source = stage.kind === "test" ? testSource : skillSource;
    if (!source) return null;
    return { ...structuredClone(source), id: crypto.randomUUID(), name: stage.name, prompt: stage.prompt, order: i, isDefault: false, defaultKey: null, command: stage.verify ?? source.command };
  }).filter((s): s is NonNullable<typeof s> => s !== null);
  return {
    id: crypto.randomUUID(),
    name: spec.name,
    isPrimary: false,
    goal: spec.goal,
    acceptanceCriteria: spec.acceptanceCriteria.join("\n"),
    scopeGlobs: [],
    inputPath: "",
    defaultKey: null,
    runsOnSchedule: false,
    config: {
      ...template,
      stages,
      maxIterations: spec.limits.maxIterations,
      maxRepairsPerStage: spec.limits.maxRepairsPerStage,
      wallClockBudgetSeconds: spec.limits.wallClockMinutes > 0 ? spec.limits.wallClockMinutes * 60 : null,
    },
  };
}
