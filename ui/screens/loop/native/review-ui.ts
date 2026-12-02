// Pure view helpers for the review switches, kept out of the screen so the rules are testable without React.
import type { LoopDefinition, LoopEngineConfig, LoopStage } from "./model.ts";
import { effectiveReviewAfter } from "./review.ts";
import { isCheckOnlyLoop, opensMergeRequest } from "./check-only.ts";
import { loopRunsInWorktree } from "./worktree-run.ts";

export function reviewSwitch(stage: Pick<LoopStage, "kind" | "skillId" | "reviewAfter">): { eligible: boolean; on: boolean; isDefault: boolean } {
  return { eligible: stage.kind === "skill", on: effectiveReviewAfter(stage), isDefault: stage.reviewAfter == null };
}

/** Writes the key only when it differs from the default, so loop.json stays minimal and a later default change still applies. */
export function setReviewAfter(stage: LoopStage, on: boolean): void {
  const defaultOn = effectiveReviewAfter({ kind: stage.kind, skillId: stage.skillId, reviewAfter: undefined });
  if (on === defaultOn) delete stage.reviewAfter;
  else stage.reviewAfter = on;
}

export const REVIEW_MODE_OPTIONS: readonly { value: "auto" | "human"; label: string }[] = [
  { value: "auto", label: "Auto (AI reviews the change, then it ships)" },
  { value: "human", label: "Human (the run waits for your approval)" },
];

/** "auto" is the default and is stored as an absent key, matching how the engine and the template write it. */
export function setReviewMode(config: LoopEngineConfig, mode: "auto" | "human"): void {
  if (mode === "human") config.reviewMode = "human";
  else delete config.reviewMode;
}

/**
 * Why Final review "Human" cannot hold a passed run of this non-Factory loop, or null when it can. Human holds only a run
 * that is in its own worktree AND opens a merge request (worktree-run.ts, run-finish.ts), so a Human choice on any other
 * loop does nothing. Read-only: the stored choice is left as it is, only the control says so.
 */
export function finalReviewUnavailableReason(loop: Pick<LoopDefinition, "defaultKey" | "config">): string | null {
  if (isCheckOnlyLoop(loop)) {
    return "Check-only loops (Regression, Plan) never hold a run: their repairs stay in your working tree.";
  }
  if (!loopRunsInWorktree(loop, false)) {
    return "Human applies only to runs in their own worktree: turn on “Always run in an isolated worktree” in this loop's options.";
  }
  if (!opensMergeRequest(loop)) {
    return "Human applies only when this loop opens a merge request: turn on “Open a draft merge request automatically” in this loop's options.";
  }
  return null;
}
